import sodium from 'sodium-native';
import { digest, fields, id, key, keys, requireThat, short } from './shared.js';

export const GROUP_STATE = 'group_state';
export const GROUP_REMOVED = 'group_removed';
export const GROUP_MESSAGE = 'group_message';
export const groupId = ({ creator, group }) => digest(JSON.stringify(['rocket-dm-group-v1', creator, group]));
export const groupRevision = value => Number.isSafeInteger(value) && value >= 1;
export const joinedAt = (room, member) => room.joined[room.members.indexOf(member)];

export function validGroupRoom(room, creator, recipient) {
  return fields(room, ['creator', 'group', 'revision', 'members', 'joined', 'title']) &&
    room.creator === creator && id(room.group) && groupRevision(room.revision) &&
    keys(room.members, 6) && room.members.every((member, index) => !index || room.members[index - 1] < member) &&
    Array.isArray(room.joined) && room.members.length === room.joined.length &&
    room.joined.every(value => groupRevision(value) && value <= room.revision) &&
    joinedAt(room, creator) === 1 && joinedAt(room, recipient) !== undefined &&
    (room.title === undefined || short(room.title, 80));
}

// The coordinator can re-encrypt an authored event for several recipients, but cannot change its contents.
// The sender, recipient and recipient's membership epoch belong to the outer signed delivery envelope.
function signingBytes(value) {
  const { action, conversation, id, author, epoch, roster, at, target, originalAt, revision, text, payload } = value;
  return Buffer.from(JSON.stringify(['rocket-group-message-v1', action, conversation, id, author, epoch, roster, at,
    target, originalAt, revision, text, payload === undefined ? [] : [payload]]));
}

export function signGroup(value, sign) {
  const body = signingBytes(value);
  try {
    const signature = sign(body);
    requireThat(signature.length === sodium.crypto_sign_BYTES, 'internal', 'Could not sign group message');
    return signature.toString('base64url');
  } finally {
    body.fill(0);
  }
}

export function verifyGroup(value) {
  if (!key(value.author) || typeof value.signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/u.test(value.signature)) return false;
  const body = signingBytes(value);
  try {
    return sodium.crypto_sign_verify_detached(Buffer.from(value.signature, 'base64url'), body, Buffer.from(value.author, 'hex'));
  } finally {
    body.fill(0);
  }
}
