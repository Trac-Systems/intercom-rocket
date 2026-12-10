import { authorKind, digest, fields, id, key, keys, short } from './shared.js';
import { MAX_EPOCH, b64, open, readJson, ref, seal, serial, uint, utc, validCommentWire, validReactionWire } from './relay-wire.js';

export const FRAME_HEADER = 12;
export const MAX_FRAME = 256 * 1024;
export const MAX_CHUNK = 8 * 1024 ** 2;
export const MAX_CHUNK_ITEMS = 24_000;
const EVENT_BYTES = 4096;
const CHUNK_HEADER = 4;
const ENTRY_HEADER = 5;
const NONCE = 24;
const TAG = 16;

const aad = (relayId, index, use) => serial(['rocket-relay-record/1', relayId, index, use]);
const epochKey = (data, epoch) => {
  const encoded = data.recordKeys?.[epoch]?.recording;
  return encoded ? Buffer.from(encoded, 'base64url') : undefined;
};

function prefix(epoch) {
  const header = Buffer.alloc(CHUNK_HEADER);
  header[0] = 1;
  header.writeUInt16BE(epoch, 1);
  return header;
}

function readPrefix(packet, data) {
  if (packet.length < CHUNK_HEADER || packet[0] !== 1 || packet[3] !== 0) return null;
  const epoch = packet.readUInt16BE(1);
  return (epoch === 0) === (data.meta.audience === 'public') ? { epoch, body: packet.subarray(CHUNK_HEADER) } : null;
}

function wrap(data, epoch, index, use, content, nonce) {
  const header = prefix(epoch);
  if (!epoch) return Buffer.concat([header, content]);
  const secret = epochKey(data, epoch);
  if (!secret) return null;
  try {
    return Buffer.concat([header, seal(content, secret, aad(data.meta.id, index, use), nonce)]);
  } finally { secret.fill(0); }
}

function unwrap(packet, data, index, use) {
  const parsed = readPrefix(packet, data);
  if (!parsed || !parsed.epoch) return parsed;
  const secret = epochKey(data, parsed.epoch);
  if (!secret) return null;
  try {
    const body = open(parsed.body, secret, aad(data.meta.id, index, use));
    return body && { epoch: parsed.epoch, body };
  } finally { secret.fill(0); }
}

export function packChunk(parts, length, data, epoch, index) {
  return wrap(data, epoch, index, 'chunk', Buffer.concat(parts, length));
}

export function chunkEpoch(chunk, data) { return readPrefix(chunk, data)?.epoch; }

function validEvent(event, relay) {
  if (!event || !uint(event.atMs)) return false;
  const base = ['type', 'atMs'];
  switch (event.type) {
    case 'roles':
      return fields(event, [...base, 'host', 'cohosts', 'speakers']) &&
        (event.host === undefined || key(event.host)) && (event.cohosts === undefined || keys(event.cohosts, 2)) &&
        (event.speakers === undefined || keys(event.speakers, 13));
    case 'state':
      return fields(event, [...base, 'pinned']) && Array.isArray(event.pinned) &&
        event.pinned.length <= 3 && event.pinned.every(ref);
    case 'comment': {
      const comment = event.comment;
      // The interim format put the proof here. New writers use a separate event so old readers keep the comment.
      return fields(event, [...base, 'comment', 'proof']) &&
        (event.proof === undefined || fields(event.proof, ['epoch', 'signature']) &&
          uint(event.proof.epoch, MAX_EPOCH) && b64(event.proof.signature, 64)) &&
        fields(comment, ['id', 'relay', 'key', 'handle', 'author', 'at', 'text', 'authorKind', 'atMs', 'post']) &&
        comment.relay === relay && id(comment.id) && key(comment.key) && utc(comment.at) && uint(comment.atMs) &&
        short(comment.text, 500) && authorKind(comment.authorKind) &&
        (comment.handle === undefined || comment.handle === null || short(comment.handle, 64)) &&
        (comment.author === undefined || short(comment.author, 80)) && (comment.post === undefined || ref(comment.post));
    }
    case 'comment_signed':
      return fields(event, [...base, 'from', 'wire']) && key(event.from) && validCommentWire(event.wire);
    case 'comment_reaction':
      return fields(event, [...base, 'from', 'wire']) && key(event.from) && validReactionWire(event.wire);
    default:
      return false;
  }
}

export function unpackChunk(chunk, data, index) {
  if (chunk.length > MAX_CHUNK + CHUNK_HEADER + NONCE + TAG) return null;
  const parsed = unwrap(chunk, data, index, 'chunk');
  if (!parsed) return null;
  const { epoch, body } = parsed;
  const items = [];
  for (let cursor = 0, entries = 0; cursor < body.length; entries++) {
    if (entries >= MAX_CHUNK_ITEMS || cursor + ENTRY_HEADER > body.length) return null;
    const type = body[cursor];
    const length = body.readUInt32BE(cursor + 1);
    const end = cursor + ENTRY_HEADER + length;
    if (end > body.length || type > 1 || type === 0 && (length < FRAME_HEADER || length > MAX_FRAME)) return null;
    const value = body.subarray(cursor + ENTRY_HEADER, end);
    if (type === 1) {
      const event = length <= EVENT_BYTES && readJson(value);
      if (validEvent(event, data.meta.id)) items.push({ event, epoch });
    } else items.push({ frame: value, epoch });
    cursor = end;
  }
  return items;
}

/** Clients that already have matching frames can rebuild the host's exact bytes. */
export function packRecipe(parts, chunk, data, epoch, index, limit) {
  const recipe = epoch ? [chunk.subarray(CHUNK_HEADER, CHUNK_HEADER + NONCE)] : [];
  let size = CHUNK_HEADER + (epoch ? NONCE * 2 + TAG : 0);
  for (let i = 0; i < parts.length; i += 2) {
    const [header, value] = [parts[i], parts[i + 1]];
    const selected = header[0] === 0 ? value.subarray(0, FRAME_HEADER) : value;
    size += header.length + selected.length;
    if (size > limit) return null;
    recipe.push(header, selected);
  }
  return wrap(data, epoch, index, 'recipe', Buffer.concat(recipe));
}

export function restoreRecipe(recipe, data, index, hash, size, lookup) {
  const parsed = unwrap(recipe, data, index, 'recipe');
  if (!parsed) return null;
  const { epoch, body } = parsed;
  const nonce = epoch ? body.subarray(0, NONCE) : undefined;
  if (epoch && nonce.length !== NONCE) return null;
  const expected = size - CHUNK_HEADER - (epoch ? NONCE + TAG : 0);
  const parts = [];
  let total = 0;
  for (let cursor = epoch ? NONCE : 0; cursor < body.length;) {
    if (parts.length >= MAX_CHUNK_ITEMS * 2 || cursor + ENTRY_HEADER > body.length) return null;
    const header = body.subarray(cursor, cursor + ENTRY_HEADER);
    const length = header.readUInt32BE(1);
    const type = header[0];
    const end = cursor + ENTRY_HEADER + (type === 0 ? FRAME_HEADER : length);
    total += ENTRY_HEADER + length;
    if (type > 1 || end > body.length || total > expected || type === 0 && (length < FRAME_HEADER || length > MAX_FRAME)) return null;
    const selected = body.subarray(cursor + ENTRY_HEADER, end);
    const value = type === 0 ? lookup(epoch, selected) : selected;
    if (!value || value.length !== length) return null;
    parts.push(header, value);
    cursor = end;
  }
  if (total !== expected) return null;
  const chunk = wrap(data, epoch, index, 'chunk', Buffer.concat(parts, total), nonce);
  return chunk && digest(chunk) === hash ? chunk : null;
}
