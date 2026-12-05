import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import c from 'compact-encoding';
import sodium from 'sodium-native';

export const PROTOCOL = 'rocket-relay-media/1';
export const HEADER_BYTES = 12;
export const MAX_FRAME_BYTES = 192 * 1024;
export const AUDIO = 0;
export const LOW = 1;
export const HIGH = 2;
export const STREAM_MAP = 255;
export const KEY = 1;
export const MAX_STREAMS = 16;
export const MAX_BATCH = 32;
const PREFIX_BYTES = 16;
const TAG_BYTES = sodium.crypto_aead_xchacha20poly1305_ietf_ABYTES;
const DIGEST_BYTES = 16;
const SIGNATURE_BYTES = sodium.crypto_sign_BYTES;

const headerFields = [
  ['version', c.uint8], ['stream', c.uint8], ['layer', c.uint8], ['flags', c.uint8],
  ['seq', c.uint32], ['tsMs', c.uint32],
];
const header = {
  preencode(state) { state.end += HEADER_BYTES; },
  encode(state, frame) {
    for (const [field, encoding] of headerFields) encoding.encode(state, frame[field]);
  },
  decode(state) {
    const frame = {};
    for (const [field, encoding] of headerFields) frame[field] = encoding.decode(state);
    return frame;
  },
};

function valid(frame) {
  return frame.version === 1 && (frame.stream < MAX_STREAMS && frame.layer <= HIGH ||
    frame.stream === STREAM_MAP && frame.layer === STREAM_MAP) && (frame.flags & ~KEY) === 0;
}

export function encodeFrame({ stream, layer, seq, tsMs, flags = 0, payload }) {
  const values = { version: 1, stream, layer, seq, tsMs, flags };
  if (![stream, layer, seq, tsMs, flags].every(n => Number.isInteger(n) && n >= 0) ||
      !valid(values) || seq > 0xffffffff || tsMs > 0xffffffff ||
      !payload?.byteLength || payload.byteLength + HEADER_BYTES > MAX_FRAME_BYTES) {
    throw new RangeError('Invalid Relay frame');
  }
  return Buffer.concat([c.encode(header, values), payload]);
}

export function decodeFrame(wire) {
  if (wire?.length <= HEADER_BYTES || wire?.length > MAX_FRAME_BYTES || !Buffer.isBuffer(wire)) return null;
  const frame = c.decode(header, wire.subarray(0, HEADER_BYTES));
  if (!valid(frame)) return null;
  return { ...frame, payload: wire.subarray(HEADER_BYTES) };
}

export function channelId(relayId, key) {
  return key ? createHmac('sha256', key).update(PROTOCOL + '/private/' + relayId).digest()
    : createHash('sha256').update(PROTOCOL + '/public/' + relayId).digest();
}

// Direction and both Noise keys bind each proof to the connection identities.
export function channelProof(relayId, epoch, key, sender, recipient) {
  return createHmac('sha256', key).update(JSON.stringify([PROTOCOL, relayId, epoch, sender, recipient])).digest();
}

export function checkProof(actual, expected) {
  return actual?.length === expected.length && timingSafeEqual(actual, expected);
}

export const newNoncePrefix = () => randomBytes(PREFIX_BYTES);

function nonce(frame, epoch, prefix) {
  const nonce = Buffer.alloc(sodium.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES);
  prefix.copy(nonce);
  nonce.writeUInt32LE(frame.seq, 16);
  nonce[20] = frame.stream;
  nonce[21] = frame.layer;
  // The full epoch is authenticated and selects the encryption key.
  nonce.writeUInt16LE(epoch & 0xffff, 22);
  return nonce;
}

export function sealFrame(wire, frame, epoch, key, prefix) {
  const epochBytes = Buffer.alloc(4);
  epochBytes.writeUInt32LE(epoch);
  const aad = Buffer.concat([wire.subarray(0, HEADER_BYTES), epochBytes]);
  const ciphertext = Buffer.alloc(frame.payload.length + TAG_BYTES);
  sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(ciphertext, frame.payload, aad, null, nonce(frame, epoch, prefix), key);
  return Buffer.concat([aad, prefix, ciphertext]);
}

export function openFrame(wire, frame, keyFor) {
  if (frame.payload.length <= 4 + PREFIX_BYTES + TAG_BYTES) return null;
  const epoch = frame.payload.readUInt32LE(0);
  const key = keyFor(epoch);
  if (!Buffer.isBuffer(key) || key.length !== 32) return null;
  const prefix = frame.payload.subarray(4, 4 + PREFIX_BYTES);
  const ciphertext = frame.payload.subarray(4 + PREFIX_BYTES);
  const payload = Buffer.alloc(ciphertext.length - TAG_BYTES);
  const aad = wire.subarray(0, HEADER_BYTES + 4);
  try {
    sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(payload, null, ciphertext, aad, nonce(frame, epoch, prefix), key);
  } catch {
    return null;
  }
  return Buffer.concat([wire.subarray(0, HEADER_BYTES), payload]);
}

const digest = wire => createHash('sha256').update(wire).digest().subarray(0, DIGEST_BYTES);
const signedBytes = (relayId, proof) => Buffer.concat([Buffer.from(PROTOCOL + '/batch/' + relayId + '\0'), proof]);

// A signed vector commits to the ordered batch. Each entry can be verified
// independently after a child skips a layer or a congested link drops packets.
export function signBatch(relayId, entries, sign) {
  const { stream, seq } = entries[0].frame;
  const bytes = Buffer.alloc(6 + entries.length * DIGEST_BYTES);
  bytes[0] = stream;
  bytes.writeUInt32LE(seq, 1);
  bytes[5] = entries.length;
  for (const [i, entry] of entries.entries()) digest(entry.wire).copy(bytes, 6 + i * DIGEST_BYTES);
  return Buffer.concat([bytes, sign(signedBytes(relayId, bytes))]);
}

export function verifyBatch(relayId, proof, key) {
  if (!proof || proof.length < 6 + DIGEST_BYTES + SIGNATURE_BYTES) return null;
  const stream = proof[0];
  const seq = proof.readUInt32LE(1);
  const count = proof[5];
  const end = 6 + count * DIGEST_BYTES;
  if (stream >= MAX_STREAMS || !count || count > MAX_BATCH || proof.length !== end + SIGNATURE_BYTES ||
      !key || seq + count - 1 > 0xffffffff) return null;
  if (!sodium.crypto_sign_verify_detached(proof.subarray(end), signedBytes(relayId, proof.subarray(0, end)), key)) return null;
  return { stream, seq, count, proof };
}

export function batchContains(batch, wire, frame) {
  const index = frame.seq - batch?.seq;
  return batch?.stream === frame.stream && index >= 0 && index < batch.count &&
    checkProof(batch.proof.subarray(6 + index * DIGEST_BYTES, 6 + (index + 1) * DIGEST_BYTES), digest(wire));
}
