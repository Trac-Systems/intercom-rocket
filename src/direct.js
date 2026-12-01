import sodium from 'sodium-native';
import { randomUUID } from 'node:crypto';
import { GROUP_MESSAGE, GROUP_REMOVED, GROUP_STATE, groupId, groupRevision, joinedAt, signGroup,
  validGroupRoom, verifyGroup } from './direct-group.js';
import { DAY, digest, fields, id, iso, keys, nextRevision, requireThat, revisionValid, short, time } from './shared.js';

const CONVERSATION = /^[a-f0-9]{64}$/u;
const MAX_PLAIN = 2300;
const MAX_AGE = 30 * DAY;
const MAX_QUEUE = 2000;
const MAX_MESSAGES = 20_000;
const EDIT_WINDOW = 15 * 60_000;
const ACK = 'ack';
const DM = 'dm';
const EDIT = 'dm_edit';
const DELETE = 'dm_delete';
const ROUTE = ['kind', 'sender', 'recipient', 'conversation', 'id'];
const packetFits = value => Buffer.byteLength(JSON.stringify(value)) <= MAX_PLAIN;
const validText = ({ text, payload }) => (text === undefined || short(text, 1000)) && (text !== undefined || payload !== undefined);

function curvePublic(hex) {
  const publicKey = Buffer.alloc(sodium.crypto_box_PUBLICKEYBYTES);
  sodium.crypto_sign_ed25519_pk_to_curve25519(publicKey, Buffer.from(hex, 'hex'));
  return publicKey;
}

function sealed(value, to) {
  const message = Buffer.from(JSON.stringify(value));
  requireThat(message.length <= MAX_PLAIN, 'too_large', 'Direct message exceeds the encrypted payload limit');
  const packet = Buffer.alloc(message.length + sodium.crypto_box_SEALBYTES);
  try {
    sodium.crypto_box_seal(packet, message, curvePublic(to));
    return packet.toString('base64url');
  } catch {
    requireThat(false, 'invalid_argument', 'Recipient key cannot receive encrypted messages');
  } finally {
    message.fill(0);
  }
}

function opened(encoded, publicKey, secretKey) {
  if (typeof encoded !== 'string' || !/^[A-Za-z0-9_-]{65,3132}$/u.test(encoded)) return null;
  const packet = Buffer.from(encoded, 'base64url');
  const size = packet.length - sodium.crypto_box_SEALBYTES;
  if (size < 1 || size > MAX_PLAIN) return null;
  const message = Buffer.alloc(size);
  try {
    if (!sodium.crypto_box_seal_open(message, packet, publicKey, secretKey)) return null;
    return JSON.parse(message.toString());
  } catch {
    return null;
  } finally {
    message.fill(0);
  }
}

function shape(members, group, title) {
  return { members: [...members].sort(), ...(group && { group }), ...(title && { title }) };
}

function conversationId({ members, group }) {
  return digest(JSON.stringify(['rocket-dm-v1', members, group ?? null]));
}

const roomId = room => room.creator ? groupId(room) : conversationId(room);

function validShape(value, from, to) {
  if (!fields(value, ['members', 'group', 'title']) || !keys(value.members, 6) ||
    value.members.length < 2 || !value.members.includes(from) || !value.members.includes(to) ||
    value.members.join() !== [...value.members].sort().join()) return false;
  if (value.group === undefined) return value.members.length === 2 && value.title === undefined;
  return id(value.group) && (value.title === undefined || short(value.title, 80));
}

function validChange(value, now) {
  return id(value.target) && time(value.originalAt) && time(value.at) && value.at >= value.originalAt &&
    value.at <= now + 5 * 60_000 && value.at >= now - MAX_AGE && time(value.revision) && revisionValid(value.revision, value.at) &&
    (value.kind === DELETE ? value.text === undefined :
      value.at - value.originalAt <= EDIT_WINDOW && short(value.text, 1000));
}

function validMessage(value, from, me, now) {
  if (!value || value.sender !== from || value.recipient !== me || !id(value.id) ||
    typeof value.conversation !== 'string' || !CONVERSATION.test(value.conversation)) return false;
  if (value.kind === ACK) return fields(value, ROUTE);
  if (value.kind === EDIT || value.kind === DELETE) {
    return fields(value, [...ROUTE, 'target', 'originalAt', 'at', 'revision', 'text']) && validChange(value, now);
  }
  if (value.kind === GROUP_STATE) {
    return fields(value, [...ROUTE, 'room']) && validGroupRoom(value.room, from, me) && groupId(value.room) === value.conversation;
  }
  if (value.kind === GROUP_REMOVED) {
    return fields(value, [...ROUTE, 'group', 'revision']) && id(value.group) && groupRevision(value.revision) &&
      groupId({ creator: from, group: value.group }) === value.conversation;
  }
  if (value.kind === GROUP_MESSAGE) {
    const common = [...ROUTE, 'action', 'author', 'epoch', 'roster', 'at', 'signature', 'joined', 'text'];
    if (!groupRevision(value.epoch) || !groupRevision(value.roster) || value.epoch > value.roster ||
      value.joined !== undefined && (!groupRevision(value.joined) || value.joined > value.roster)) return false;
    if (value.action === DM) {
      return fields(value, [...common, 'payload']) && time(value.at) &&
        value.at >= now - MAX_AGE && value.at <= now + 5 * 60_000 && validText(value);
    }
    return (value.action === EDIT || value.action === DELETE) &&
      fields(value, [...common, 'target', 'originalAt', 'revision']) && validChange({ ...value, kind: value.action }, now);
  }
  return value.kind === DM && fields(value, [...ROUTE, 'at', 'text', 'payload', 'room']) &&
    time(value.at) && value.at <= now + 5 * 60_000 && validText(value) &&
    validShape(value.room, from, me) && conversationId(value.room) === value.conversation;
}

export class DirectMessages {
  #secretKey;
  #sign;
  #publicKey;
  #acks = new Map();
  #running;
  #timer;

  constructor({ wallet, me, sql, transaction, onCommit, followed, blocked, receiveBlocked = blocked, notify, network, now, changed, log }) {
    this.me = me;
    this.sql = sql;
    this.transaction = transaction;
    this.onCommit = onCommit;
    this.followed = followed;
    this.blocked = blocked;
    this.receiveBlocked = receiveBlocked;
    this.notify = notify;
    this.network = network;
    this.now = now;
    this.changed = changed;
    this.log = log;
    this.channel = 'soc/d/' + me;
    this.#publicKey = curvePublic(me);
    this.#secretKey = Buffer.alloc(sodium.crypto_box_SECRETKEYBYTES);
    sodium.crypto_sign_ed25519_sk_to_curve25519(this.#secretKey, wallet.secretKey);
    this.#sign = wallet.sign.bind(wallet);
  }

  start() {
    this.#timer = setInterval(() => this.kick(), 2_000).unref();
    this.kick();
  }

  async close() {
    clearInterval(this.#timer);
    await this.#running;
    this.#secretKey.fill(0);
  }

  #row(conversation) {
    return this.sql('SELECT * FROM rocket_dm_conversations WHERE id=?').get(conversation);
  }

  #room(row) {
    return opened(row.members, this.#publicKey, this.#secretKey);
  }

  #allowed(room, blocked = this.blocked) {
    return room && room.members.every(member => !blocked(member));
  }

  #view(row, room = this.#room(row)) {
    return { id: row.id, members: room.members, ...(room.title && { untrustedTitle: room.title }),
      ...(room.group && { group: true, ...(room.creator && { creator: room.creator, active: !room.removed }) }),
      request: !!row.request, unread: row.unread, lastAt: iso(row.last_at) };
  }

  #get(conversation) {
    const row = this.#row(conversation);
    const room = row && this.#room(row);
    requireThat(row && !row.rejected && this.#allowed(room), 'not_found', 'Unknown conversation');
    return { row, room };
  }

  #create(room, request) {
    const conversation = roomId(room);
    requireThat(!this.sql('SELECT 1 FROM rocket_dm_conversations LIMIT 1 OFFSET 999').get(),
      'rate_limited', 'Conversation storage is full');
    this.sql('INSERT INTO rocket_dm_conversations(id,members,request,last_at) VALUES(?,?,?,?)')
      .run(conversation, sealed(room, this.me), +request, this.now());
    return this.#row(conversation);
  }

  conversations({ limit = 20, requests = false }, mutedKeys) {
    const rows = this.sql('SELECT * FROM rocket_dm_conversations WHERE rejected=0 AND request=? ORDER BY last_at DESC,id DESC LIMIT 1000')
      .all(+requests);
    const conversations = rows.flatMap(row => {
      const room = this.#room(row);
      return this.#allowed(room) && room.members.length &&
        !(requests && room.members.some(key => mutedKeys?.has(key))) ? [this.#view(row, room)] : [];
    });
    return { conversations: conversations.slice(0, limit), unread: conversations.reduce((sum, row) => sum + row.unread, 0) };
  }

  messages({ conversation, before = Number.MAX_SAFE_INTEGER, limit = 20 }, mutedKeys) {
    const { row, room } = this.#get(conversation);
    requireThat(!row.request || !room.members.some(key => mutedKeys?.has(key)), 'not_found', 'Unknown conversation');
    const messages = this.sql(`SELECT m.*,EXISTS(SELECT 1 FROM rocket_dm_outbox o
      WHERE o.conversation=m.conversation AND o.id=m.id) OR EXISTS(SELECT 1 FROM rocket_dm_dispatch d
      WHERE d.conversation=m.conversation AND d.id=m.id AND d.kind='group_message') AS queued FROM rocket_dm_messages m
      WHERE m.conversation=? AND m.ts<? ORDER BY m.ts DESC,m.id DESC LIMIT ?`).all(conversation, before, limit);
    return { messages: messages.flatMap(row => {
      const m = opened(row.ciphertext, this.#publicKey, this.#secretKey);
      if (!m) return [];
      return [{ id: row.id, conversation, key: row.key, at: iso(row.ts),
        ...(row.deleted ? { deleted: true } : {
          ...(row.edited_at !== null && { editedAt: iso(row.edited_at) }),
          ...(m.text !== undefined && { untrustedText: m.text }),
          ...(m.payload !== undefined && { untrustedPayload: m.payload }),
        }),
        ...(row.key === this.me && { delivery: row.queued ? 'queued' : 'delivered' }) }];
    }) };
  }

  filterRequestMessage(conversation, id, { mutedKeys }) {
    const row = this.#row(conversation);
    if (!row?.request || row.rejected) return null;
    const room = this.#room(row);
    if (!this.#allowed(room) || room.members.some(key => mutedKeys.has(key))) return null;
    const message = this.#message(conversation, id);
    return message && !message.deleted ? opened(message.ciphertext, this.#publicKey, this.#secretKey) : null;
  }

  activityDetails(conversation, id, includeText) {
    const row = this.#row(conversation);
    const message = this.#message(conversation, id);
    const recipients = message?.audience ? this.#audience(message).map(([member]) => member) :
      row && this.#room(row)?.members.filter(member => member !== this.me);
    const text = includeText && message?.key === this.me && opened(message.ciphertext, this.#publicKey, this.#secretKey)?.text;
    return { ...(recipients && { recipients }), ...(typeof text === 'string' && { untrustedText: text }) };
  }

  group({ members, title }) {
    requireThat(keys(members, 5) && members.length >= 2 && !members.includes(this.me),
      'invalid_argument', 'A group needs two to five distinct recipients');
    requireThat(title === undefined || short(title, 80), 'invalid_argument', 'Invalid group title');
    const room = { ...shape([...members, this.me], randomUUID(), title), creator: this.me, revision: 1, joined: [1, ...members.map(() => 1)] };
    requireThat(this.#allowed(room), 'forbidden', 'A group member is blocked');
    const row = this.transaction(() => {
      const row = this.#create(room, false);
      this.#publishRoster(row.id, room, members, []);
      return row;
    });
    this.changed('dm');
    this.kick();
    return { conversation: this.#view(row, room) };
  }

  updateGroup({ id, title, add = [], remove = [] }) {
    const row = this.#row(id);
    const room = row && this.#room(row);
    requireThat(room && !row.rejected, 'not_found', 'Unknown conversation');
    requireThat(room.group, 'invalid_argument', 'Choose a group conversation');
    requireThat(room.creator, 'conflict', 'This legacy group has no verifiable creator');
    requireThat(room.creator === this.me, 'forbidden', 'Only the creator may update the group');
    requireThat(title === undefined || short(title, 80), 'invalid_argument', 'Invalid group title');
    requireThat(keys(add, 5) && keys(remove, 5) && !add.includes(this.me) && !remove.includes(this.me) &&
      add.every(member => !remove.includes(member)), 'invalid_argument', 'Choose distinct members to add or remove');
    const removed = remove.filter(member => room.members.includes(member));
    const members = [...new Set([...room.members, ...add])].filter(member => !removed.includes(member)).sort();
    requireThat(members.length <= 6, 'invalid_argument', 'A group can have at most six members');
    const revision = room.revision + 1;
    const updated = { ...room, members, revision, joined: members.map(member => joinedAt(room, member) ?? revision),
      ...(title !== undefined && { title }) };
    requireThat(this.#allowed(updated), 'forbidden', 'A group member is blocked');
    if (members.join() === room.members.join() && updated.title === room.title) return { conversation: this.#view(row, room) };
    this.transaction(() => {
      this.sql('UPDATE rocket_dm_conversations SET members=? WHERE id=?').run(sealed(updated, this.me), id);
      this.#publishRoster(id, updated, members.filter(member => member !== this.me), removed);
    });
    this.changed('dm');
    this.kick();
    return { conversation: this.#view(row, updated) };
  }

  #publishRoster(conversation, room, active, removed) {
    const cancelState = this.sql(`DELETE FROM rocket_dm_dispatch WHERE conversation=? AND recipient=?
      AND kind IN ('group_state','group_removed')`);
    const cancelMessages = this.sql(`DELETE FROM rocket_dm_dispatch WHERE conversation=? AND recipient=?
      AND kind IN ('group_message','dm_edit')`);
    for (const recipient of [...active, ...removed]) cancelState.run(conversation, recipient);
    for (const recipient of removed) cancelMessages.run(conversation, recipient);
    requireThat(this.#canQueue(active.length + removed.length), 'rate_limited', 'Direct message outbox is full');
    for (const recipient of active) this.#dispatch({ kind: GROUP_STATE, conversation, id: randomUUID(), room }, recipient);
    for (const recipient of removed) this.#dispatch({ kind: GROUP_REMOVED, conversation, id: randomUUID(),
      group: room.group, revision: room.revision }, recipient);
  }

  #canQueue(n) {
    return !n || !this.sql(`SELECT 1 FROM (SELECT id FROM rocket_dm_outbox UNION ALL SELECT id FROM rocket_dm_dispatch)
      LIMIT 1 OFFSET ?`).get(MAX_QUEUE - n);
  }

  #messageRoom() {
    return !this.sql('SELECT 1 FROM rocket_dm_messages LIMIT 1 OFFSET ?').get(MAX_MESSAGES - 1);
  }

  #insertMessage({ conversation, id, author, at, ciphertext, read = false, audience = null }) {
    this.sql('INSERT INTO rocket_dm_messages(conversation,id,key,ts,ciphertext,read,sent_at,audience) VALUES(?,?,?,?,?,?,?,?)')
      .run(conversation, id, author, Math.min(at, this.now()), ciphertext, +read, at, audience && sealed(audience, this.me));
  }

  #message(conversation, id) {
    return this.sql('SELECT * FROM rocket_dm_messages WHERE conversation=? AND id=?').get(conversation, id);
  }

  #dispatch(value, recipient) {
    const now = this.now();
    const kind = value.kind === GROUP_MESSAGE && value.action !== DM ? value.action : value.kind;
    this.sql('INSERT INTO rocket_dm_dispatch(conversation,id,recipient,ciphertext,kind,target,due,expires) VALUES(?,?,?,?,?,?,?,?)')
      .run(value.conversation, value.id, recipient, sealed({ ...value, sender: this.me, recipient }, recipient),
        kind, value.target ?? null, now, now + MAX_AGE);
  }

  #audience(row) {
    return row.audience ? opened(row.audience, this.#publicKey, this.#secretKey) ?? [] : [];
  }

  #groupAudience(room, author, revision) {
    return room.members.flatMap((member, index) => member !== this.me && member !== author && room.joined[index] <= revision ?
      [[member, room.joined[index]]] : []);
  }

  #signedGroup(room, value) {
    const epoch = joinedAt(room, this.me);
    requireThat(epoch, 'forbidden', 'You are no longer in this group');
    const signed = { ...value, kind: GROUP_MESSAGE, action: value.kind, author: this.me, epoch, roster: room.revision };
    signed.signature = signGroup(signed, this.#sign);
    // Reserve room for the forwarding coordinator to add a recipient membership epoch.
    requireThat(packetFits({ ...signed, sender: this.me, recipient: this.me, joined: Number.MAX_SAFE_INTEGER }),
      'too_large', 'Direct message exceeds the encrypted payload limit');
    return signed;
  }

  #fanOut(value, recipients) {
    for (const [recipient, joined] of recipients) this.#dispatch({ ...value, joined }, recipient);
  }

  #sendGroup(room, body, onQueued) {
    const conversation = groupId(room);
    requireThat(!room.removed, 'forbidden', 'You are no longer in this group');
    const row = this.#row(conversation);
    requireThat(!row.request && !row.rejected, 'forbidden', 'Accept the conversation before sending');
    const value = this.#signedGroup(room, { kind: DM, conversation, id: randomUUID(), at: this.now(), ...body });
    const audience = this.#groupAudience(room, this.me, room.revision);
    const creator = room.creator === this.me;
    this.transaction(() => {
      requireThat(this.#canQueue(creator ? audience.length : 1), 'rate_limited', 'Direct message outbox is full');
      requireThat(this.#messageRoom(), 'rate_limited', 'Direct message storage is full');
      this.#insertMessage({ ...value, ciphertext: sealed(body, this.me), read: true, audience });
      this.sql('UPDATE rocket_dm_conversations SET last_at=? WHERE id=?').run(value.at, conversation);
      // Only the creator addresses recipients. A member with a stale roster cannot encrypt to a removed peer.
      if (creator) this.#fanOut(value, audience);
      else this.#dispatch(value, room.creator);
      onQueued?.({ conversation, id: value.id });
    });
    this.changed('dm');
    this.kick();
    return { conversation, id: value.id, delivery: creator && !audience.length ? 'delivered' : 'queued' };
  }

  #groupChangeAudience(room, row, kind) {
    const audience = this.#audience(row);
    return kind === DELETE ? audience : audience.filter(([key, joined]) => joinedAt(room, key) === joined);
  }

  #queueGroupChange(room, row, value) {
    const signed = this.#signedGroup(room, value);
    if (room.creator !== this.me) {
      requireThat(this.#canQueue(1), 'rate_limited', 'Direct message outbox is full');
      this.#dispatch(signed, room.creator);
      return;
    }
    const recipients = this.#groupChangeAudience(room, row, value.kind);
    requireThat(this.#canQueue(recipients.length), 'rate_limited', 'Direct message outbox is full');
    this.#fanOut(signed, recipients);
  }

  send({ conversation, key: to, text, payload }, onQueued) {
    requireThat(Boolean(conversation) !== Boolean(to), 'invalid_argument', 'Give one conversation or recipient key');
    requireThat(validText({ text, payload }), 'invalid_argument', 'A direct message needs text or a JSON payload');
    const room = to ? shape([to, this.me]) : this.#get(conversation).room;
    requireThat(!to || to !== this.me, 'invalid_argument', 'Choose a different recipient');
    requireThat(this.#allowed(room), 'forbidden', 'A recipient is blocked');
    if (room.creator) return this.#sendGroup(room, { text, payload }, onQueued);
    const roomId = conversationId(room);
    const messageId = randomUUID();
    const now = this.now();
    const value = { kind: DM, sender: this.me, conversation: roomId, id: messageId, at: now, room,
      ...(text !== undefined && { text }), ...(payload !== undefined && { payload }) };
    const own = sealed({ text, payload }, this.me);
    const recipients = room.members.filter(member => member !== this.me)
      .map(recipient => [recipient, sealed({ ...value, recipient }, recipient)]);
    this.transaction(() => {
      requireThat(this.#canQueue(recipients.length), 'rate_limited', 'Direct message outbox is full');
      requireThat(this.#messageRoom(), 'rate_limited', 'Direct message storage is full');
      const row = this.#row(roomId) ?? this.#create(room, false);
      requireThat(!row.request && !row.rejected, 'forbidden', 'Accept the conversation before sending');
      this.#insertMessage({ conversation: roomId, id: messageId, author: this.me, at: now, ciphertext: own, read: true });
      this.sql('UPDATE rocket_dm_conversations SET last_at=? WHERE id=?').run(now, roomId);
      for (const [recipient, packet] of recipients) {
        this.sql('INSERT INTO rocket_dm_outbox(conversation,id,recipient,ciphertext,due) VALUES(?,?,?,?,?)')
          .run(roomId, messageId, recipient, packet, now);
      }
      onQueued?.({ conversation: roomId, id: messageId });
    });
    this.changed('dm');
    this.kick();
    return { conversation: roomId, id: messageId, delivery: 'queued' };
  }

  edit({ conversation, id: target, text }) {
    const { room } = this.#get(conversation);
    const row = this.#message(conversation, target);
    requireThat(row, 'not_found', 'Unknown direct message');
    requireThat(row.key === this.me, 'forbidden', 'Only the sender may change a direct message');
    const deleted = text === null;
    if (row.deleted) {
      requireThat(deleted, 'conflict', 'The message was deleted');
      return { conversation, id: target, deleted: true };
    }
    const at = this.now();
    const originalAt = row.sent_at ?? row.ts;
    requireThat(deleted || at - originalAt <= EDIT_WINDOW, 'conflict', 'The direct message edit window ended');
    requireThat(deleted || short(text, 1000), 'invalid_argument', 'Invalid direct message text');
    const value = { kind: deleted ? DELETE : EDIT, conversation, id: randomUUID(), target, at: Math.max(at, originalAt),
      originalAt, revision: nextRevision(Math.max(at, originalAt), { revision: row.edit_revision }),
      ...(!deleted && { text }) };
    this.transaction(() => {
      if (deleted) this.#dropQueuedEdits(conversation, target);
      if (room.creator) {
        this.#queueGroupChange(room, row, value);
        requireThat(this.#applyChange(value, row, this.me), 'too_large', 'Edited text and payload exceed the encrypted limit');
        return;
      }
      const recipients = room.members.filter(member => member !== this.me);
      requireThat(this.#canQueue(recipients.length), 'rate_limited', 'Direct message outbox is full');
      requireThat(this.#applyChange(value, row, this.me), 'too_large', 'Edited text and payload exceed the encrypted limit');
      for (const recipient of recipients) this.#dispatch(value, recipient);
    });
    this.changed('dm');
    this.kick();
    return { conversation, id: target, ...(deleted ? { deleted: true } : { editedAt: iso(value.at) }) };
  }

  #dropQueuedEdits(conversation, target) {
    this.sql("DELETE FROM rocket_dm_dispatch WHERE conversation=? AND target=? AND kind='dm_edit'").run(conversation, target);
  }

  #applyChange(value, row, author, beforeWrite = () => true) {
    if (row.key !== author) return false;
    const original = opened(row.ciphertext, this.#publicKey, this.#secretKey);
    if (!original || (row.sent_at ?? original.at ?? row.ts) !== value.originalAt) return false;
    if (row.deleted || value.kind === EDIT && (value.revision < row.edit_revision ||
        value.revision === row.edit_revision && value.id <= row.edit_event)) return true;
    const deleted = value.kind === DELETE;
    const body = deleted ? {} : { text: value.text, payload: original.payload };
    if (!packetFits(body) || !beforeWrite()) return false;
    const ciphertext = sealed(body, this.me);
    this.sql(`UPDATE rocket_dm_messages SET ciphertext=?,sent_at=?,edited_at=?,edit_revision=?,edit_event=?,deleted=?
      WHERE conversation=? AND id=?`).run(ciphertext, value.originalAt, deleted ? null : value.at,
      value.revision, value.id, +deleted, value.conversation, value.target);
    return true;
  }

  #pendingChange(value, author, box) {
    const { conversation, target, id, originalAt, at, revision, kind } = value;
    const prior = this.sql('SELECT 1 FROM rocket_dm_pending_changes WHERE conversation=? AND target=? AND author=?')
      .get(conversation, target, author);
    if (!prior && (this.sql('SELECT 1 FROM rocket_dm_pending_changes WHERE author=? LIMIT 1 OFFSET 31').get(author) ||
        this.sql('SELECT 1 FROM rocket_dm_pending_changes LIMIT 1 OFFSET 1999').get())) return false;
    this.sql(`INSERT INTO rocket_dm_pending_changes VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(conversation,target,author)
      DO UPDATE SET id=excluded.id,original_at=excluded.original_at,at=excluded.at,revision=excluded.revision,
        deleted=excluded.deleted,ciphertext=excluded.ciphertext WHERE (excluded.deleted,excluded.revision,excluded.id)>
        (rocket_dm_pending_changes.deleted,rocket_dm_pending_changes.revision,rocket_dm_pending_changes.id)`)
      .run(conversation, target, author, id, originalAt, at, revision, +(kind === DELETE), box);
    return true;
  }

  #applyPending(conversation, id, author) {
    const row = this.sql('DELETE FROM rocket_dm_pending_changes WHERE conversation=? AND target=? AND author=? RETURNING ciphertext')
      .get(conversation, id, author);
    if (!row) return;
    const value = opened(row.ciphertext, this.#publicKey, this.#secretKey);
    if (value) this.#applyChange(value, this.#message(conversation, id), author);
  }

  #receiveChange(value, box) {
    const { conversation, target, sender } = value;
    const row = this.#row(conversation);
    const room = row && this.#room(row);
    if (row ? row.rejected || room?.creator || !this.#allowed(room, this.receiveBlocked) || !room.members.includes(sender) :
      conversationId(shape([sender, this.me])) !== conversation) return false;
    const original = this.#message(conversation, target);
    return original ? this.#applyChange(value, original, sender) : this.#pendingChange(value, sender, box);
  }

  #receiveRoster(value) {
    const { conversation, sender, kind } = value;
    const row = this.#row(conversation);
    const previous = row && this.#room(row);
    const revision = kind === GROUP_STATE ? value.room.revision : value.revision;
    if (previous && (previous.creator !== sender || previous.revision >= revision)) return previous.creator === sender;
    const room = kind === GROUP_STATE ? value.room : {
      creator: sender, group: value.group, members: [], joined: [], ...previous, revision, removed: true,
    };
    if (!row) {
      if (kind === GROUP_STATE && !this.followed(sender) && !this.#requestRoom()) return false;
      this.#create(room, kind === GROUP_STATE && !this.followed(sender));
    } else {
      // An out-of-order removal can create a hidden record before the initial invitation.
      const request = previous.members.length ? row.request : !this.followed(sender);
      this.sql('UPDATE rocket_dm_conversations SET members=?,request=? WHERE id=?')
        .run(sealed(room, this.me), +request, conversation);
    }
    return true;
  }

  #receiveGroup(value) {
    const { conversation, author, sender, action, joined } = value;
    const row = this.#row(conversation);
    const room = row && this.#room(row);
    if (!room?.creator || row.rejected) return false;
    const coordinator = room.creator === this.me;
    if (coordinator ? sender !== author || joined !== undefined : sender !== room.creator || joined === undefined) return false;
    if (!verifyGroup(value) || (coordinator ? this.blocked(author) : this.receiveBlocked(author))) return false;
    if (action !== DM) return this.#receiveGroupChange(value, room, coordinator);
    if (!this.#allowed(room, this.receiveBlocked)) return false;
    const prior = this.#message(conversation, value.id);
    if (prior) return prior.key === author && prior.sent_at === value.at;
    if (coordinator ? joinedAt(room, author) !== value.epoch || value.roster > room.revision :
      room.removed || joinedAt(room, this.me) !== joined || room.revision < joined) return false;
    // An older queued submission never gains access to members added while it was waiting.
    const audience = coordinator ? this.#groupAudience(room, author, value.roster) : null;
    if (!this.#canQueue(audience?.length) || !this.#canReceive(row, conversation)) return false;
    if (audience?.length && !packetFits({ ...value, joined: Number.MAX_SAFE_INTEGER })) return false;
    const { text, payload } = value;
    this.#storeIncoming({ ...value, ciphertext: sealed({ text, payload }, this.me), audience });
    if (audience?.length) this.#fanOut(value, audience);
    return true;
  }

  #receiveGroupChange(value, room, coordinator) {
    const { conversation, target, action, author, joined } = value;
    const change = { ...value, kind: action };
    const original = this.#message(conversation, target);
    if (!coordinator) {
      if (action === EDIT && (room.removed || joinedAt(room, this.me) !== joined)) return false;
      if (original) return this.#applyChange(change, original, author);
      if (room.removed || joinedAt(room, this.me) !== joined) return action === DELETE;
      return this.#pendingChange(change, author, sealed(change, this.me));
    }
    // A submission that precedes its original stays in the sender's outbox. The coordinator needs the original
    // audience before it can store the change and forward it atomically.
    if (!original) return false;
    const recipients = this.#groupChangeAudience(room, original, action);
    return this.#applyChange(change, original, author, () => {
      if (action === DELETE) this.#dropQueuedEdits(conversation, target);
      if (!this.#canQueue(recipients.length)) return false;
      this.#fanOut(value, recipients);
      return true;
    });
  }

  #requestRoom() {
    return !this.sql('SELECT 1 FROM rocket_dm_conversations WHERE request=1 LIMIT 1 OFFSET 99').get();
  }

  #canReceive(row, conversation) {
    return (!row?.request || !this.sql('SELECT 1 FROM rocket_dm_messages WHERE conversation=? LIMIT 1 OFFSET 19').get(conversation)) &&
      this.#messageRoom();
  }

  #storeIncoming(value) {
    const { conversation, id, author } = value;
    const now = this.now();
    this.#insertMessage(value);
    this.#applyPending(conversation, id, author);
    this.sql('UPDATE rocket_dm_conversations SET last_at=max(last_at,?),unread=unread+1 WHERE id=?').run(now, conversation);
    this.notify({ id: 'dm/' + conversation + '/' + id, kind: DM, key: author, ts: now, conversation });
  }

  request({ conversation, accept }) {
    const { row } = this.#get(conversation);
    requireThat(row.request, 'conflict', 'Conversation is already accepted');
    this.transaction(() => {
      this.sql('UPDATE rocket_dm_conversations SET request=0,rejected=?,unread=CASE WHEN ? THEN unread ELSE 0 END WHERE id=?')
        .run(+!accept, +accept, conversation);
      if (!accept) {
        this.sql('DELETE FROM rocket_dm_messages WHERE conversation=?').run(conversation);
        this.sql('DELETE FROM rocket_dm_pending_changes WHERE conversation=?').run(conversation);
        this.sql('DELETE FROM rocket_notifications WHERE conversation=?').run(conversation);
      }
    });
    this.changed('dm', 'notifications');
    return { request: false };
  }

  read({ conversation }) {
    this.#get(conversation);
    const marked = this.transaction(() => {
      const { changes } = this.sql('UPDATE rocket_dm_messages SET read=1 WHERE conversation=? AND read=0').run(conversation);
      this.sql('UPDATE rocket_dm_conversations SET unread=0 WHERE id=? AND unread<>0').run(conversation);
      this.sql('UPDATE rocket_notifications SET read=1 WHERE conversation=? AND read=0').run(conversation);
      return changes;
    });
    if (marked) this.changed('dm', 'notifications');
    return { marked };
  }

  receive(envelope) {
    if (envelope.from === this.me || this.receiveBlocked(envelope.from) ||
      !fields(envelope.message, ['v', 't', 'box']) || envelope.message.t !== 'rocket_dm' || envelope.message.v !== 1) return;
    const value = opened(envelope.message.box, this.#publicKey, this.#secretKey);
    const now = this.now();
    if (!validMessage(value, envelope.from, this.me, now)) return;
    const { conversation, id: messageId, sender, room } = value;
    if (value.kind === ACK) {
      const original = this.sql('DELETE FROM rocket_dm_outbox WHERE conversation=? AND id=? AND recipient=?')
        .run(conversation, messageId, sender);
      const dispatch = this.sql('DELETE FROM rocket_dm_dispatch WHERE conversation=? AND id=? AND recipient=?')
        .run(conversation, messageId, sender);
      if (original.changes || dispatch.changes) this.changed('dm');
      return;
    }
    if (value.kind === EDIT || value.kind === DELETE) {
      if (this.#receiveChange(value, envelope.message.box)) {
        this.#ack(value);
        this.changed('dm');
      }
      return;
    }
    if (value.kind === GROUP_STATE || value.kind === GROUP_REMOVED || value.kind === GROUP_MESSAGE) {
      const accepted = value.kind === GROUP_MESSAGE ? this.#receiveGroup(value) : this.#receiveRoster(value);
      if (accepted) {
        this.#ack(value);
        this.changed('dm', ...(value.kind === GROUP_MESSAGE && value.action === DM ? ['notifications'] : []));
      }
      return;
    }
    if (!this.#allowed(room, this.receiveBlocked)) return;
    const prior = this.sql('SELECT key FROM rocket_dm_messages WHERE conversation=? AND id=?').get(conversation, messageId);
    if (prior && prior.key !== sender) return;
    if (!prior) {
      const row = this.#row(conversation);
      if (row?.rejected || (row && JSON.stringify(this.#room(row)) !== JSON.stringify(room))) return;
      if (!row && !this.#requestRoom() || !this.#canReceive(row, conversation)) return;
      this.transaction(() => {
        if (!row) this.#create(room, !this.followed(sender));
        this.#storeIncoming({ ...value, author: sender, ciphertext: envelope.message.box });
      });
      this.changed('dm', 'notifications');
    }
    this.#ack(value);
  }

  #ack({ conversation, id, sender }) {
    this.onCommit(() => {
      if (!this.blocked(sender) && this.#acks.size < 128) {
        this.#acks.set(conversation + '/' + id + '/' + sender, { kind: ACK, sender: this.me, recipient: sender, conversation, id });
      }
    });
  }

  kick() {
    this.#running ??= this.#flush().catch(this.log).finally(() => { this.#running = undefined; });
  }

  async #flush() {
    if (!this.network.peerCount()) return;
    for (const [name, ack] of [...this.#acks].slice(0, 8)) {
      this.#acks.delete(name);
      try {
        await this.network.sendDirect(ack.recipient, sealed(ack, ack.recipient), () => !this.blocked(ack.recipient));
      } catch {
        // The next delivery retry produces another acknowledgement.
      }
    }
    const now = this.now();
    await this.#flushQueue('rocket_dm_dispatch', now);
    await this.#flushQueue('rocket_dm_outbox', now);
  }

  async #flushQueue(table, now) {
    const dispatch = table === 'rocket_dm_dispatch';
    const pending = this.sql(`SELECT * FROM ${table} WHERE due<=? ${dispatch ? 'AND expires>?' : ''} ORDER BY due LIMIT 8`)
      .all(...(dispatch ? [now, now] : [now]));
    this.transaction(() => {
      for (const row of pending) {
        const delay = Math.min(300_000, 3_000 * 2 ** Math.min(row.attempt, 7));
        this.sql(`UPDATE ${table} SET due=?,attempt=attempt+1 WHERE conversation=? AND id=? AND recipient=?`)
          .run(now + delay, row.conversation, row.id, row.recipient);
      }
    });
    for (const row of pending) {
      if (this.blocked(row.recipient)) continue;
      try {
        await this.network.sendDirect(row.recipient, row.ciphertext, () => !this.blocked(row.recipient) &&
          !!this.sql(`SELECT 1 FROM ${table} WHERE conversation=? AND id=? AND recipient=?`).get(row.conversation, row.id, row.recipient));
      } catch {
        // The durable outbox owns retry timing.
      }
    }
  }

  expire(now) {
    this.sql(`DELETE FROM rocket_dm_dispatch WHERE (conversation,id,recipient) IN (
      SELECT conversation,id,recipient FROM rocket_dm_dispatch WHERE expires<=? ORDER BY expires LIMIT 1024)`).run(now);
    this.sql(`DELETE FROM rocket_dm_pending_changes WHERE (conversation,target,author) IN (
      SELECT conversation,target,author FROM rocket_dm_pending_changes WHERE at<? ORDER BY at LIMIT 1024)`).run(now - MAX_AGE);
    this.sql(`DELETE FROM rocket_dm_messages WHERE rowid IN (
      SELECT m.rowid FROM rocket_dm_messages m WHERE m.read=1 AND m.ts<? AND
      NOT EXISTS(SELECT 1 FROM rocket_dm_outbox o WHERE o.conversation=m.conversation AND o.id=m.id)
      AND NOT EXISTS(SELECT 1 FROM rocket_dm_dispatch d WHERE d.conversation=m.conversation AND d.id=m.id)
      LIMIT 1024)`).run(now - MAX_AGE);
  }
}
