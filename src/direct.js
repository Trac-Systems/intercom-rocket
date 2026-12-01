import sodium from 'sodium-native';
import { randomUUID } from 'node:crypto';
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
  return value.kind === DM && fields(value, [...ROUTE, 'at', 'text', 'payload', 'room']) &&
    time(value.at) && value.at <= now + 5 * 60_000 &&
    (value.text === undefined || short(value.text, 1000)) && (value.text !== undefined || value.payload !== undefined) &&
    validShape(value.room, from, me) && conversationId(value.room) === value.conversation;
}

export class DirectMessages {
  #secretKey;
  #publicKey;
  #acks = new Map();
  #running;
  #timer;

  constructor({ wallet, me, sql, transaction, onCommit, followed, blocked, notify, network, now, changed, log }) {
    this.me = me;
    this.sql = sql;
    this.transaction = transaction;
    this.onCommit = onCommit;
    this.followed = followed;
    this.blocked = blocked;
    this.notify = notify;
    this.network = network;
    this.now = now;
    this.changed = changed;
    this.log = log;
    this.channel = 'soc/d/' + me;
    this.#publicKey = curvePublic(me);
    this.#secretKey = Buffer.alloc(sodium.crypto_box_SECRETKEYBYTES);
    sodium.crypto_sign_ed25519_sk_to_curve25519(this.#secretKey, wallet.secretKey);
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

  #allowed(room) {
    return room && room.members.every(member => !this.blocked(member));
  }

  #view(row, room = this.#room(row)) {
    return { id: row.id, members: room.members, ...(room.title && { untrustedTitle: room.title }),
      request: !!row.request, unread: row.unread, lastAt: iso(row.last_at) };
  }

  #get(conversation) {
    const row = this.#row(conversation);
    const room = row && this.#room(row);
    requireThat(row && !row.rejected && this.#allowed(room), 'not_found', 'Unknown conversation');
    return { row, room };
  }

  #create(room, request) {
    const conversation = conversationId(room);
    requireThat(!this.sql('SELECT 1 FROM rocket_dm_conversations LIMIT 1 OFFSET 999').get(),
      'rate_limited', 'Conversation storage is full');
    this.sql('INSERT INTO rocket_dm_conversations(id,members,request,last_at) VALUES(?,?,?,?)')
      .run(conversation, sealed(room, this.me), +request, this.now());
    return this.#row(conversation);
  }

  conversations({ limit = 20, requests = false }) {
    const rows = this.sql('SELECT * FROM rocket_dm_conversations WHERE rejected=0 AND request=? ORDER BY last_at DESC,id DESC LIMIT 1000')
      .all(+requests);
    const conversations = rows.flatMap(row => {
      const room = this.#room(row);
      return this.#allowed(room) ? [this.#view(row, room)] : [];
    });
    return { conversations: conversations.slice(0, limit), unread: conversations.reduce((sum, row) => sum + row.unread, 0) };
  }

  messages({ conversation, before = Number.MAX_SAFE_INTEGER, limit = 20 }) {
    this.#get(conversation);
    const messages = this.sql(`SELECT m.*,EXISTS(SELECT 1 FROM rocket_dm_outbox o
      WHERE o.conversation=m.conversation AND o.id=m.id) AS queued FROM rocket_dm_messages m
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

  activityDetails(conversation, id, includeText) {
    const row = this.#row(conversation);
    const recipients = row && this.#room(row)?.members.filter(member => member !== this.me);
    const message = includeText && this.sql('SELECT ciphertext FROM rocket_dm_messages WHERE conversation=? AND id=? AND key=?')
      .get(conversation, id, this.me);
    const text = message && opened(message.ciphertext, this.#publicKey, this.#secretKey)?.text;
    return { ...(recipients && { recipients }), ...(typeof text === 'string' && { untrustedText: text }) };
  }

  group({ members, title }) {
    requireThat(keys(members, 5) && members.length >= 2 && !members.includes(this.me),
      'invalid_argument', 'A group needs two to five distinct recipients');
    const room = shape([...members, this.me], randomUUID(), title);
    requireThat(this.#allowed(room), 'forbidden', 'A group member is blocked');
    const row = this.transaction(() => this.#create(room, false));
    this.changed('dm');
    return { conversation: this.#view(row, room) };
  }

  #canQueue(n) {
    return !n || !this.sql(`SELECT 1 FROM (SELECT id FROM rocket_dm_outbox UNION ALL SELECT id FROM rocket_dm_dispatch)
      LIMIT 1 OFFSET ?`).get(MAX_QUEUE - n);
  }

  #messageRoom() {
    return !this.sql('SELECT 1 FROM rocket_dm_messages LIMIT 1 OFFSET ?').get(MAX_MESSAGES - 1);
  }

  #insertMessage({ conversation, id, author, at, ciphertext, read = false }) {
    this.sql('INSERT INTO rocket_dm_messages(conversation,id,key,ts,ciphertext,read,sent_at) VALUES(?,?,?,?,?,?,?)')
      .run(conversation, id, author, Math.min(at, this.now()), ciphertext, +read, at);
  }

  #message(conversation, id) {
    return this.sql('SELECT * FROM rocket_dm_messages WHERE conversation=? AND id=?').get(conversation, id);
  }

  #dispatch(value, recipient) {
    const now = this.now();
    this.sql('INSERT INTO rocket_dm_dispatch(conversation,id,recipient,ciphertext,kind,target,due,expires) VALUES(?,?,?,?,?,?,?,?)')
      .run(value.conversation, value.id, recipient, sealed({ ...value, sender: this.me, recipient }, recipient),
        value.kind, value.target ?? null, now, now + MAX_AGE);
  }

  send({ conversation, key: to, text, payload }, onQueued) {
    requireThat(Boolean(conversation) !== Boolean(to), 'invalid_argument', 'Give one conversation or recipient key');
    requireThat((text === undefined || short(text, 1000)) && (text !== undefined || payload !== undefined),
      'invalid_argument', 'A direct message needs text or a JSON payload');
    const room = to ? shape([to, this.me]) : this.#get(conversation).room;
    requireThat(!to || to !== this.me, 'invalid_argument', 'Choose a different recipient');
    requireThat(this.#allowed(room), 'forbidden', 'A recipient is blocked');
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
    const recipients = room.members.filter(member => member !== this.me);
    this.transaction(() => {
      if (deleted) this.#dropQueuedEdits(conversation, target);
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

  #applyChange(value, row, author) {
    if (row.key !== author) return false;
    const original = opened(row.ciphertext, this.#publicKey, this.#secretKey);
    if (!original || (row.sent_at ?? original.at ?? row.ts) !== value.originalAt) return false;
    if (row.deleted || value.kind === EDIT && (value.revision < row.edit_revision ||
        value.revision === row.edit_revision && value.id <= row.edit_event)) return true;
    const deleted = value.kind === DELETE;
    const body = deleted ? {} : { text: value.text, payload: original.payload };
    if (Buffer.byteLength(JSON.stringify(body)) > MAX_PLAIN) return false;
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
    if (row ? row.rejected || !this.#allowed(room) || !room.members.includes(sender) :
      conversationId(shape([sender, this.me])) !== conversation) return false;
    const original = this.#message(conversation, target);
    return original ? this.#applyChange(value, original, sender) : this.#pendingChange(value, sender, box);
  }

  request({ conversation, accept }) {
    const { row } = this.#get(conversation);
    requireThat(row.request, 'conflict', 'Conversation is already accepted');
    this.transaction(() => {
      this.sql('UPDATE rocket_dm_conversations SET request=0,rejected=?,unread=CASE WHEN ? THEN unread ELSE 0 END WHERE id=?')
        .run(+!accept, +accept, conversation);
      if (!accept) {
        this.sql('DELETE FROM rocket_dm_messages WHERE conversation=?').run(conversation);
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
    if (envelope.from === this.me || this.blocked(envelope.from) ||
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
    if (!this.#allowed(room)) return;
    const prior = this.sql('SELECT key FROM rocket_dm_messages WHERE conversation=? AND id=?').get(conversation, messageId);
    if (prior && prior.key !== sender) return;
    if (!prior) {
      const row = this.#row(conversation);
      if (row?.rejected || (row && JSON.stringify(this.#room(row)) !== JSON.stringify(room))) return;
      if (!row && this.sql('SELECT 1 FROM rocket_dm_conversations WHERE request=1 LIMIT 1 OFFSET 99').get()) return;
      if (row?.request && this.sql('SELECT 1 FROM rocket_dm_messages WHERE conversation=? LIMIT 1 OFFSET 19').get(conversation)) return;
      if (!this.#messageRoom()) return;
      this.transaction(() => {
        if (!row) this.#create(room, !this.followed(sender));
        this.#insertMessage({ conversation, id: messageId, author: sender, at: value.at, ciphertext: envelope.message.box });
        this.#applyPending(conversation, messageId, sender);
        this.sql('UPDATE rocket_dm_conversations SET last_at=max(last_at,?),unread=unread+1 WHERE id=?').run(now, conversation);
        this.notify({ id: 'dm/' + conversation + '/' + messageId, kind: DM, key: sender, ts: now, conversation });
      });
      this.changed('dm', 'notifications');
    }
    this.#ack(value);
  }

  #ack({ conversation, id, sender }) {
    this.onCommit(() => {
      if (this.#acks.size < 128) {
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
        await this.network.sendDirect(ack.recipient, sealed(ack, ack.recipient));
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
      NOT EXISTS(SELECT 1 FROM rocket_dm_outbox o WHERE o.conversation=m.conversation AND o.id=m.id) LIMIT 1024)`).run(now - MAX_AGE);
  }
}
