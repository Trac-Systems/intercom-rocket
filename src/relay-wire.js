import { hkdfSync, randomBytes } from 'node:crypto';
import sodium from 'sodium-native';
import { DAY, authorKind, digest, fields, id, key, keys, object, short, time } from './shared.js';

export const RELAY_PREFIX = 'soc/v/';
export const PUBLIC_TYPE = 'rocket_relay';
export const ROOM_TYPE = 'rocket_relay_control';
export const kinds = ['voice', 'video'];
export const states = ['scheduled', 'live', 'reconnecting', 'ended', 'cancelled'];
export const audiences = ['public', 'private'];
export const requests = ['everyone', 'following', 'invited'];
export const emojis = ['💜', '😂', '👏', '👍', '👀', '👋', '💯', '🔥', '😢', '🙏'];
export const tipLabels = ['tip', 'coffee', 'support', 'tnk'];
export const tipAddress = '^trac1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{58}$';
const tipAddressPattern = new RegExp(tipAddress, 'u');
export const mediaTypes = ['media_hello', 'media_assign', 'media_sig', 'media_keyreq'];
export const MAX_MEMBERS = 100;
export const MAX_REQUESTS = 64;
export const MAX_BLOCKS = 100;
export const MAX_EPOCH = 512;
export const MAX_TERMS = 5;
export const MAX_CONTROL = 32 * 1024;
export const MAX_PRESENCE = 512;
export const RETENTION = 30 * DAY;

export const relayId = value => typeof value === 'string' && /^r_[A-Za-z0-9_-]{32}$/u.test(value);
export const ref = value => fields(value, ['key', 'id']) && key(value.key) && id(value.id);
export const bytes = value => Buffer.byteLength(JSON.stringify(value) ?? '');
export const serial = value => JSON.stringify(value);
export const active = state => state === 'live' || state === 'reconnecting';
export const terminal = state => state === 'ended' || state === 'cancelled';
export const uint = (value, max = Number.MAX_SAFE_INTEGER) => time(value) && value <= max;
export const b64 = (value, size) => typeof value === 'string' && value.length === Math.ceil(size * 4 / 3) &&
  /^[A-Za-z0-9_-]+$/u.test(value) && Buffer.from(value, 'base64url').toString('base64url') === value;

export function makeId(origin, nonce) {
  const hash = Buffer.from(digest(serial(['rocket-relay-id/1', origin, nonce])), 'hex');
  return 'r_' + hash.subarray(0, 24).toString('base64url');
}

export function relaySubkey(secret, purpose) {
  return Buffer.from(hkdfSync('sha256', secret, Buffer.alloc(0), 'rocket-relays/1/' + purpose, 32));
}

export function relayChannel(meta, secret) {
  return RELAY_PREFIX + (secret ? relaySubkey(secret, 'topic').toString('hex') : digest(meta.id));
}

const NONCE = sodium.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES;
const TAG = sodium.crypto_aead_xchacha20poly1305_ietf_ABYTES;

export function seal(plain, secret, aad, nonce) {
  const packet = Buffer.alloc(NONCE + TAG + plain.length);
  if (nonce) {
    if (nonce.length !== NONCE) throw new RangeError('Invalid Relay nonce');
    nonce.copy(packet);
  } else sodium.randombytes_buf(packet.subarray(0, NONCE));
  sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(packet.subarray(NONCE), plain, Buffer.from(aad), null,
    packet.subarray(0, NONCE), secret);
  return packet;
}

export function open(packet, secret, aad) {
  if (!secret || packet.length < NONCE + TAG) return null;
  const plain = Buffer.alloc(packet.length - NONCE - TAG);
  try {
    sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(plain, null, packet.subarray(NONCE), Buffer.from(aad),
      packet.subarray(0, NONCE), secret);
    return plain;
  } catch {
    return null;
  }
}

export function readJson(value) {
  try { return JSON.parse(value.toString()); } catch { return null; }
}

export const randomKey = () => randomBytes(32).toString('base64url');

export function signValue(wallet, value) {
  return wallet.sign(Buffer.from(serial(value))).toString('base64url');
}

export function verifyValue(author, signature, value) {
  return key(author) && b64(signature, sodium.crypto_sign_BYTES) &&
    sodium.crypto_sign_verify_detached(Buffer.from(signature, 'base64url'), Buffer.from(serial(value)), Buffer.from(author, 'hex'));
}

const delegation = (relay, term, successor, rank) => ['rocket-relay-handoff/1', relay, term, successor, rank];
const validTerm = (term, id, index, author) => Array.isArray(term) && term.length === 3 && key(term[0]) &&
  term[0] !== author && uint(term[1], 1) && verifyValue(author, term[2], delegation(id, index, term[0], term[1]));

export const issueDelegation = (wallet, meta, successor, rank) =>
  [successor, rank, signValue(wallet, delegation(meta.id, meta.terms.length + 1, successor, rank))];

export function verifyAuthority(meta) {
  if (!key(meta.origin) || !b64(meta.nonce, 16) || !relayId(meta.id) || makeId(meta.origin, meta.nonce) !== meta.id ||
      !Array.isArray(meta.terms) || meta.terms.length > MAX_TERMS) return false;
  let previous = meta.origin;
  for (const [index, term] of meta.terms.entries()) {
    if (!validTerm(term, meta.id, index + 1, previous)) return false;
    previous = term[0];
  }
  return previous === meta.root;
}

export const sameTerm = (term, other) => term?.[0] === other?.[0] && term?.[1] === other?.[1] && term?.[2] === other?.[2];

export function matchesAuthority(old, next) {
  return old.origin === next.origin && old.nonce === next.nonce && old.audience === next.audience &&
    old.kind === next.kind && old.terms.every((term, i) => sameTerm(term, next.terms[i])) &&
    (!old.post || old.post.key === next.post?.key && old.post.id === next.post?.id) &&
    (!old.startedAt || next.startedAt === old.startedAt && old.record === next.record);
}

export const utc = value => typeof value === 'string' && value.length === 24 && Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString() === value;
const optionalUtc = value => value === undefined || utc(value);

export function validCommentWire(wire) {
  return fields(wire, ['id', 'text', 'at', 'authorKind', 'epoch', 'signature']) && id(wire.id) && short(wire.text, 500) &&
    utc(wire.at) && authorKind(wire.authorKind) && uint(wire.epoch, MAX_EPOCH) && b64(wire.signature, sodium.crypto_sign_BYTES);
}

export const commentReactionValue = (relayId, from, wire) =>
  ['rocket-relay-comment-reaction/1', relayId, from, wire.key, wire.comment, wire.emoji, wire.on, wire.at, wire.epoch, wire.authorKind];

export function validReactionWire(wire) {
  return fields(wire, ['key', 'comment', 'emoji', 'on', 'at', 'epoch', 'authorKind', 'signature']) &&
    key(wire.key) && id(wire.comment) && emojis.includes(wire.emoji) && typeof wire.on === 'boolean' &&
    utc(wire.at) && uint(wire.epoch, MAX_EPOCH) && authorKind(wire.authorKind) && b64(wire.signature, sodium.crypto_sign_BYTES);
}

// A Trac mainnet address: bech32m (BIP-350), HRP "trac", a 32-byte key. Checked here so Rocket does not import a
// transitive package's internals.
const BECH32 = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
function bech32Polymod(values) {
  const gen = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= gen[i];
  }
  return chk >>> 0;
}
export function tracAddressOk(address) {
  if (typeof address !== 'string' || !address.startsWith('trac1') || address !== address.toLowerCase()) return false;
  const data = [...address.slice(5)].map(c => BECH32.indexOf(c));
  if (data.length < 7 || data.some(v => v < 0)) return false;
  const hrp = [...'trac'].map(c => c.charCodeAt(0));
  const expanded = [...hrp.map(c => c >> 5), 0, ...hrp.map(c => c & 31), ...data];
  if (bech32Polymod(expanded) !== 0x2bc830a3) return false;
  // 5-bit groups to bytes: exactly 32 bytes, padding bits zero.
  let acc = 0, bits = 0, bytes = 0;
  for (const v of data.slice(0, -6)) {
    acc = (acc << 5) | v; bits += 5;
    while (bits >= 8) { bits -= 8; bytes++; acc &= (1 << bits) - 1; }
  }
  return bytes === 32 && bits < 5 && acc === 0;
}

export function validHostTip(tip) {
  return fields(tip, ['address', 'label']) && tipLabels.includes(tip.label) &&
    typeof tip.address === 'string' && tip.address.length === 63 &&
    tipAddressPattern.test(tip.address) && tracAddressOk(tip.address);
}

export function validMeta(meta, now) {
  return fields(meta, ['id', 'nonce', 'origin', 'root', 'terms', 'title', 'kind', 'audience', 'state', 'startsAt',
    'startedAt', 'endedAt', 'record', 'allowAgentComments', 'speakRequests', 'post', 'rev', 'epoch', 'recording']) &&
    verifyAuthority(meta) && short(meta.title, 70) && kinds.includes(meta.kind) && audiences.includes(meta.audience) &&
    states.includes(meta.state) && typeof meta.record === 'boolean' && typeof meta.allowAgentComments === 'boolean' &&
    requests.includes(meta.speakRequests) && uint(meta.rev) && uint(meta.epoch, MAX_EPOCH) &&
    optionalUtc(meta.startsAt) && (!meta.startsAt || Date.parse(meta.startsAt) <= now + RETENTION + 300_000) &&
    optionalUtc(meta.startedAt) && (!meta.startedAt || Date.parse(meta.startedAt) <= now + 300_000) &&
    optionalUtc(meta.endedAt) && (!meta.endedAt || Date.parse(meta.endedAt) <= now + 300_000) &&
    (meta.state !== 'scheduled' || !!meta.startsAt) &&
    (active(meta.state) || meta.state === 'ended' ? !!meta.startedAt : meta.startedAt === undefined) &&
    (terminal(meta.state) ? !!meta.endedAt : meta.endedAt === undefined) &&
    (meta.audience === 'private' ? meta.epoch > 0 && meta.post === undefined : meta.epoch === 0 &&
      ref(meta.post) && meta.post.key === meta.origin) &&
    (meta.recording === undefined || meta.record && fields(meta.recording, ['bytes', 'durationMs', 'count']) &&
      uint(meta.recording.bytes) && uint(meta.recording.durationMs) && uint(meta.recording.count));
}

export const freshRevision = (old, meta) => !old || (
  matchesAuthority(old, meta) && (!terminal(old.state) || old.state === meta.state) &&
  meta.epoch >= old.epoch && (meta.terms.length > old.terms.length || meta.rev >= old.rev)
);

export function validSnapshot(body, now) {
  if (!fields(body, ['meta', 'cohosts', 'speakers', 'muted', 'members', 'memberEpochs', 'invited', 'blocked', 'requests', 'pinned', 'next']) ||
      !validMeta(body.meta, now) || !keys(body.cohosts, 2) || !keys(body.speakers, 13) ||
      !keys(body.muted, 16) || !keys(body.members, MAX_MEMBERS) || !Array.isArray(body.memberEpochs) ||
      body.memberEpochs.length !== body.members.length || !body.memberEpochs.every(epoch => uint(epoch, body.meta.epoch) && epoch > 0) ||
      !keys(body.invited, MAX_MEMBERS) ||
      !keys(body.blocked, MAX_BLOCKS) || !keys(body.requests, MAX_REQUESTS) ||
      !Array.isArray(body.pinned) || body.pinned.length > 3 || !body.pinned.every(ref)) return false;
  const stage = [body.meta.root, ...body.cohosts, ...body.speakers];
  return new Set(stage).size === stage.length && body.muted.every(member => stage.includes(member)) &&
    (body.meta.audience === 'private' ? stage.every(member => body.members.includes(member)) &&
      body.members.every(member => !body.blocked.includes(member)) : body.members.length === 0) &&
    (body.next === undefined || Array.isArray(body.next) && body.next.length <= body.cohosts.length &&
      body.next.every((entry, rank) => validTerm(entry, body.meta.id, body.meta.terms.length + 1, body.meta.root) &&
        entry[0] === body.cohosts[rank] && entry[1] === rank));
}
