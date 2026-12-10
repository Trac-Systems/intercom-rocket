import { randomUUID } from 'node:crypto';
import { position, readPage } from './pagination.js';
import { checkClassicRecipient, DirectCrypto, HYBRID_PREFIX, LOCAL_PREFIX, MAX_PLAIN, readKeyAdvertisement, usableHybridKey } from './direct-crypto.js';
import { GROUP_MESSAGE, GROUP_REMOVED, GROUP_STATE, groupId, groupRevision, joinedAt, signGroup,
  validGroupRoom, verifyGroup } from './direct-group.js';
import { DAY, digest, fields, id, iso, keys, nextRevision, requireThat, revisionValid, short, time } from './shared.js';

const CONVERSATION = /^[a-f0-9]{64}$/u;
const MAX_AGE = 30 * DAY;
const MAX_QUEUE = 2000;
const MAX_MESSAGES = 20_000;
const MAX_KEY_PINS = 20_000;
const KEY_REPLY_INTERVAL = 10_000;
const EDIT_WINDOW = 15 * 60_000;
const ACK = 'ack';
const RELAY_INVITE = 'relay_invite';
const DM = 'dm';
const EDIT = 'dm_edit';
const DELETE = 'dm_delete';
const ROUTE = ['kind', 'sender', 'recipient', 'conversation', 'id'];
const packetFits = value => Buffer.byteLength(JSON.stringify(value)) <= MAX_PLAIN;
const PAYLOAD_ITEMS = 64;
const PAYLOAD_DEPTH = 8;
function payloadProblem(value) {
  // Bound work before serializing or visiting the strings in the payload.
  let remaining = MAX_PLAIN;
  const walk = (item, depth) => {
    if (--remaining < 0) return 'too_large';
    if (typeof item === 'string') {
      remaining -= item.length;
      return remaining < 0 ? 'too_large' : null;
    }
    if (item === null || typeof item === 'boolean' || Number.isFinite(item)) return null;
    if (!item || typeof item !== 'object' || depth >= PAYLOAD_DEPTH || typeof item.toJSON === 'function') {
      return 'invalid_argument';
    }
    if (Array.isArray(item)) {
      if (item.length > PAYLOAD_ITEMS) return 'invalid_argument';
      for (const child of item) {
        const problem = walk(child, depth + 1);
        if (problem) return problem;
      }
    } else {
      const prototype = Object.getPrototypeOf(item);
      if (prototype !== Object.prototype && prototype !== null) return 'invalid_argument';
      let fields = 0;
      for (const name in item) {
        if (!Object.hasOwn(item, name)) continue;
        if (++fields > PAYLOAD_ITEMS) return 'invalid_argument';
        const problem = walk(name, depth + 1) ?? walk(item[name], depth + 1);
        if (problem) return problem;
      }
    }
    return null;
  };
  return walk(value, 0) ?? (Buffer.byteLength(JSON.stringify(value)) > MAX_PLAIN ? 'too_large' : null);
}

export function checkDirectPayload(payload) {
  if (payload === undefined) return;
  const problem = payloadProblem(payload);
  requireThat(problem !== 'too_large', 'too_large', 'Direct message exceeds the encrypted payload limit');
  requireThat(!problem, 'invalid_argument',
    'A direct message payload supports at most 64 items per collection and eight levels of nesting');
}

// Older retained messages can contain larger collections. Page views get an explicit truncation signal.
function viewPayload(value) {
  let payloadMore = false;
  const trim = (item, depth) => {
    if (item === null || typeof item !== 'object') return item;
    if (depth >= PAYLOAD_DEPTH) { payloadMore = true; return null; }
    const array = Array.isArray(item);
    const entries = array ? item : Object.entries(item);
    if (entries.length > PAYLOAD_ITEMS) payloadMore = true;
    const visible = entries.slice(0, PAYLOAD_ITEMS);
    return array ? visible.map(value => trim(value, depth + 1)) :
      Object.fromEntries(visible.map(([key, value]) => [key, trim(value, depth + 1)]));
  };
  return { untrustedPayload: trim(value, 0), ...(payloadMore && { payloadMore }) };
}
const validText = ({ text, payload }) => (text === undefined || short(text, 1000)) && (text !== undefined || payload !== undefined);
const validContent = value => validText(value) && (value.payload === undefined || !payloadProblem(value.payload));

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
        value.at >= now - MAX_AGE && value.at <= now + 5 * 60_000 && validContent(value);
    }
    return (value.action === EDIT || value.action === DELETE) &&
      fields(value, [...common, 'target', 'originalAt', 'revision']) && validChange({ ...value, kind: value.action }, now);
  }
  return value.kind === DM && fields(value, [...ROUTE, 'at', 'text', 'payload', 'room']) &&
    time(value.at) && value.at <= now + 5 * 60_000 && validContent(value) &&
    validShape(value.room, from, me) && conversationId(value.room) === value.conversation;
}

export class DirectMessages {
  #crypto;
  #advertisement;
  #lastAnnouncement;
  #announceTimer;
  #sign;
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
    this.#crypto = new DirectCrypto(wallet);
    this.#sign = wallet.sign.bind(wallet);
    this.#advertisement = this.#crypto.advertisement(this.#sign);
    this.#lastAnnouncement = -Infinity;
  }

  start() {
    this.#timer = setInterval(() => this.kick(), 2_000).unref();
    this.kick();
  }

  async close() {
    clearInterval(this.#timer);
    clearTimeout(this.#announceTimer);
    await this.#running;
    this.#crypto.close();
  }

  announceKey() {
    clearTimeout(this.#announceTimer);
    this.#announceTimer = undefined;
    this.#lastAnnouncement = this.now();
    this.network.announceDirectKey(this.#advertisement);
  }

  scheduleKeyAnnouncement() {
    if (this.#announceTimer) return;
    const delay = Math.max(1000, this.#lastAnnouncement + KEY_REPLY_INTERVAL - this.now());
    this.#announceTimer = setTimeout(() => {
      this.#announceTimer = undefined;
      if (this.network.peerCount()) this.announceKey();
    }, delay).unref();
  }

  receiveKey({ from, message }) {
    if (from === this.me || this.receiveBlocked(from) || !Number.isSafeInteger(message.generation)) return;
    const prior = this.#pin(from);
    if (prior && message.generation <= prior.generation) return;
    const candidate = readKeyAdvertisement(message, from);
    if (!candidate || !usableHybridKey(candidate.publicKey) || !prior && !this.#makeRoom()) return;
    this.sql(`INSERT INTO rocket_dm_keys(author,generation,public_key,learned) VALUES(?,?,?,?)
      ON CONFLICT(author) DO UPDATE SET generation=excluded.generation,public_key=excluded.public_key
      WHERE excluded.generation>rocket_dm_keys.generation`).run(from, candidate.generation, candidate.publicKey, this.now());
    this.onCommit(() => this.changed('dm'));
  }

  #pin(recipient) {
    return this.sql('SELECT generation,public_key FROM rocket_dm_keys WHERE author=?').get(recipient);
  }

  #pinsFull() {
    return this.sql('SELECT count(*) AS n FROM rocket_dm_keys').get().n >= MAX_KEY_PINS;
  }

  // A full key store must not stop the owner from messaging new people, and many fresh identities must not push out
  // the keys of people the owner actually talks to: evict the oldest key of an account with no messages either way.
  #makeRoom() {
    if (!this.#pinsFull()) return true;
    return this.sql(`DELETE FROM rocket_dm_keys WHERE author=(SELECT author FROM rocket_dm_keys WHERE contact=0
      ORDER BY learned LIMIT 1)`).run().changes > 0;
  }

  // Only when every stored key belongs to a contact can a new key not be stored; then an unknown recipient might be one
  // whose key we could not keep, so nothing classic is sent to them.
  #keysStuck() {
    return this.#pinsFull() && !this.sql('SELECT 1 FROM rocket_dm_keys WHERE contact=0 LIMIT 1').get();
  }

  #contact(author) {
    this.sql('UPDATE rocket_dm_keys SET contact=1 WHERE author=? AND contact=0').run(author);
  }

  #encryption(room) {
    return room.members.every(member => member === this.me || this.#pin(member)) ? 'post-quantum' : 'classic';
  }

  #checkRecipient(recipient) {
    if (this.#pin(recipient)) return;
    requireThat(!this.#keysStuck(), 'rate_limited', 'Direct message key storage is full');
    checkClassicRecipient(recipient);
  }

  #wire(value, recipient) {
    const pin = this.#pin(recipient);
    if (!pin && (value.kind === RELAY_INVITE || this.#keysStuck())) return null;
    if (pin) this.#contact(recipient);
    return this.#crypto.sealWire(value, recipient, pin?.public_key);
  }

  #row(conversation) {
    return this.sql('SELECT * FROM rocket_dm_conversations WHERE id=?').get(conversation);
  }

  #room(row) {
    return this.#crypto.openLocal(row.members);
  }

  #allowed(room, blocked = this.blocked) {
    return room && room.members.every(member => !blocked(member));
  }

  #view(row, room = this.#room(row)) {
    return { id: row.id, members: room.members, ...(room.title && { untrustedTitle: room.title }),
      ...(room.group && { group: true, ...(room.creator && { creator: room.creator, active: !room.removed }) }),
      encryption: this.#encryption(room), request: !!row.request, unread: row.unread, lastAt: iso(row.last_at) };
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
      .run(conversation, this.#crypto.sealLocal(room), +request, this.now());
    return this.#row(conversation);
  }

  conversations({ limit = 30, cursor, requests = false }, mutedKeys) {
    const rows = this.sql('SELECT * FROM rocket_dm_conversations WHERE rejected=0 AND request=? ORDER BY last_at DESC,id DESC');
    const [ts, id] = position(undefined, cursor);
    const conversations = [];
    let unread = 0;
    let more = false;
    let next = null;
    for (const row of rows.iterate(+requests)) {
      const room = this.#room(row);
      if (!this.#allowed(room) || !room.members.length ||
          requests && room.members.some(key => mutedKeys?.has(key))) continue;
      unread += row.unread;
      if (row.last_at > ts || row.last_at === ts && row.id >= id) continue;
      if (conversations.length === limit) { more = true; continue; }
      conversations.push(this.#view(row, room));
      next = { ts: row.last_at, id: row.id };
    }
    return { conversations, unread, more, next: more ? next : null };
  }

  messages({ conversation, before, cursor, limit = 50 }, mutedKeys) {
    const { row, room } = this.#get(conversation);
    requireThat(!row.request || !room.members.some(key => mutedKeys?.has(key)), 'not_found', 'Unknown conversation');
    const rows = this.sql(`SELECT m.*,EXISTS(SELECT 1 FROM rocket_dm_outbox o
      WHERE o.conversation=m.conversation AND o.id=m.id) OR EXISTS(SELECT 1 FROM rocket_dm_dispatch d
      WHERE d.conversation=m.conversation AND d.id=m.id AND d.kind='group_message') AS queued FROM rocket_dm_messages m
      WHERE m.conversation=? AND (m.ts,m.id)<(?,?) ORDER BY m.ts DESC,m.id DESC`)
      .iterate(conversation, ...position(before, cursor));
    const { items: messages, ...page } = readPage(rows, limit, row => {
      const m = this.#crypto.openLocal(row.ciphertext);
      if (!m) return null;
      return { id: row.id, conversation, key: row.key, at: iso(row.ts),
        ...(row.deleted ? { deleted: true } : {
          ...(row.edited_at !== null && { editedAt: iso(row.edited_at) }),
          ...(m.text !== undefined && { untrustedText: m.text }),
          ...(m.payload !== undefined && viewPayload(m.payload)),
        }),
        ...(row.key === this.me && { delivery: row.queued ? 'queued' : 'delivered' }) };
    }, ({ ts, id }) => ({ ts, id }));
    return { encryption: this.#encryption(room), messages, ...page };
  }

  filterRequestMessage(conversation, id, { mutedKeys }) {
    const row = this.#row(conversation);
    if (!row?.request || row.rejected) return null;
    const room = this.#room(row);
    if (!this.#allowed(room) || room.members.some(key => mutedKeys.has(key))) return null;
    const message = this.#message(conversation, id);
    return message && !message.deleted ? this.#crypto.openLocal(message.ciphertext) : null;
  }

  activityDetails(conversation, id, includeText) {
    const row = this.#row(conversation);
    const message = this.#message(conversation, id);
    const recipients = message?.audience ? this.#audience(message).map(([member]) => member) :
      row && this.#room(row)?.members.filter(member => member !== this.me);
    const text = includeText && message?.key === this.me && this.#crypto.openLocal(message.ciphertext)?.text;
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
      this.sql('UPDATE rocket_dm_conversations SET members=? WHERE id=?').run(this.#crypto.sealLocal(updated), id);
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
      .run(conversation, id, author, Math.min(at, this.now()), ciphertext, +read, at, audience && this.#crypto.sealLocal(audience));
  }

  #message(conversation, id) {
    return this.sql('SELECT * FROM rocket_dm_messages WHERE conversation=? AND id=?').get(conversation, id);
  }

  #dispatch(value, recipient) {
    const now = this.now();
    const kind = value.kind === GROUP_MESSAGE && value.action !== DM ? value.action : value.kind;
    this.#checkRecipient(recipient);
    this.sql('INSERT INTO rocket_dm_dispatch(conversation,id,recipient,ciphertext,kind,target,due,expires) VALUES(?,?,?,?,?,?,?,?)')
      .run(value.conversation, value.id, recipient, this.#crypto.sealLocal({ ...value, sender: this.me, recipient }),
        kind, value.target ?? null, now, now + MAX_AGE);
  }

  /** Queue sealed Relay deliveries without creating a chat or falling back to classic encryption. */
  queueRelay(relay, deliveries, { replace = false } = {}) {
    const conversation = digest('rocket-relay-inbox/1/' + relay);
    this.transaction(() => {
      const clear = this.sql("DELETE FROM rocket_dm_dispatch WHERE conversation=? AND kind='relay_invite'");
      if (replace) clear.run(conversation);
      const replaceRecipient = this.sql("DELETE FROM rocket_dm_dispatch WHERE conversation=? AND recipient=? AND kind='relay_invite'");
      const packets = deliveries.map(([recipient, body]) => {
        if (!replace) replaceRecipient.run(conversation, recipient);
        const value = { kind: RELAY_INVITE, conversation, id: randomUUID(), body };
        requireThat(packetFits({ ...value, sender: this.me, recipient }), 'too_large', 'Relay invite exceeds the encrypted payload limit');
        return [recipient, value];
      });
      requireThat(this.#canQueue(packets.length), 'rate_limited', 'Direct message outbox is full');
      for (const [recipient, value] of packets) {
        this.sql('INSERT INTO rocket_dm_dispatch(conversation,id,recipient,ciphertext,kind,due,expires) VALUES(?,?,?,?,?,?,?)')
          .run(conversation, value.id, recipient, this.#crypto.sealLocal({ ...value, sender: this.me, recipient }),
            RELAY_INVITE, this.now(), this.now() + MAX_AGE);
      }
    });
    this.onCommit(() => this.kick());
  }

  #audience(row) {
    return row.audience ? this.#crypto.openLocal(row.audience) ?? [] : [];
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
      this.#insertMessage({ ...value, ciphertext: this.#crypto.sealLocal(body), read: true, audience });
      this.sql('UPDATE rocket_dm_conversations SET last_at=? WHERE id=?').run(value.at, conversation);
      // Only the creator addresses recipients. A member with a stale roster cannot encrypt to a removed peer.
      if (creator) this.#fanOut(value, audience);
      else this.#dispatch(value, room.creator);
      onQueued?.({ conversation, id: value.id });
    });
    this.changed('dm');
    this.kick();
    return { conversation, id: value.id, encryption: this.#encryption(room), delivery: creator && !audience.length ? 'delivered' : 'queued' };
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
    checkDirectPayload(payload);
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
    const own = this.#crypto.sealLocal({ text, payload });
    const recipients = room.members.filter(member => member !== this.me);
    this.transaction(() => {
      requireThat(this.#canQueue(recipients.length), 'rate_limited', 'Direct message outbox is full');
      requireThat(this.#messageRoom(), 'rate_limited', 'Direct message storage is full');
      const row = this.#row(roomId) ?? this.#create(room, false);
      requireThat(!row.request && !row.rejected, 'forbidden', 'Accept the conversation before sending');
      this.#insertMessage({ conversation: roomId, id: messageId, author: this.me, at: now, ciphertext: own, read: true });
      this.sql('UPDATE rocket_dm_conversations SET last_at=? WHERE id=?').run(now, roomId);
      for (const recipient of recipients) {
        this.#checkRecipient(recipient);
        this.sql('INSERT INTO rocket_dm_outbox(conversation,id,recipient,ciphertext,due) VALUES(?,?,?,?,?)')
          .run(roomId, messageId, recipient, this.#crypto.sealLocal({ ...value, recipient }), now);
      }
      onQueued?.({ conversation: roomId, id: messageId });
    });
    this.changed('dm');
    this.kick();
    return { conversation: roomId, id: messageId, encryption: this.#encryption(room), delivery: 'queued' };
  }

  edit({ conversation, id: target, text }) {
    const { room } = this.#get(conversation);
    const row = this.#message(conversation, target);
    requireThat(row, 'not_found', 'Unknown direct message');
    requireThat(row.key === this.me, 'forbidden', 'Only the sender may change a direct message');
    const deleted = text === null;
    if (row.deleted) {
      requireThat(deleted, 'conflict', 'The message was deleted');
      return { conversation, id: target, encryption: this.#encryption(room), deleted: true };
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
    return { conversation, id: target, encryption: this.#encryption(room), ...(deleted ? { deleted: true } : { editedAt: iso(value.at) }) };
  }

  #dropQueuedEdits(conversation, target) {
    this.sql("DELETE FROM rocket_dm_dispatch WHERE conversation=? AND target=? AND kind='dm_edit'").run(conversation, target);
  }

  #applyChange(value, row, author, beforeWrite = () => true) {
    if (row.key !== author) return false;
    const original = this.#crypto.openLocal(row.ciphertext);
    if (!original || (row.sent_at ?? original.at ?? row.ts) !== value.originalAt) return false;
    if (row.deleted || value.kind === EDIT && (value.revision < row.edit_revision ||
        value.revision === row.edit_revision && value.id <= row.edit_event)) return true;
    const deleted = value.kind === DELETE;
    const body = deleted ? {} : { text: value.text, payload: original.payload };
    if (!packetFits(body) || !beforeWrite()) return false;
    const ciphertext = this.#crypto.sealLocal(body);
    this.sql(`UPDATE rocket_dm_messages SET ciphertext=?,sent_at=?,edited_at=?,edit_revision=?,edit_event=?,deleted=?
      WHERE conversation=? AND id=?`).run(ciphertext, value.originalAt, deleted ? null : value.at,
      value.revision, value.id, +deleted, value.conversation, value.target);
    return true;
  }

  #pendingChange(value, author) {
    const { conversation, target, id, originalAt, at, revision, kind } = value;
    const prior = this.sql('SELECT 1 FROM rocket_dm_pending_changes WHERE conversation=? AND target=? AND author=?')
      .get(conversation, target, author);
    if (!prior && (this.sql('SELECT 1 FROM rocket_dm_pending_changes WHERE author=? LIMIT 1 OFFSET 31').get(author) ||
        this.sql('SELECT 1 FROM rocket_dm_pending_changes LIMIT 1 OFFSET 1999').get())) return false;
    this.sql(`INSERT INTO rocket_dm_pending_changes VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(conversation,target,author)
      DO UPDATE SET id=excluded.id,original_at=excluded.original_at,at=excluded.at,revision=excluded.revision,
        deleted=excluded.deleted,ciphertext=excluded.ciphertext WHERE (excluded.deleted,excluded.revision,excluded.id)>
        (rocket_dm_pending_changes.deleted,rocket_dm_pending_changes.revision,rocket_dm_pending_changes.id)`)
      .run(conversation, target, author, id, originalAt, at, revision, +(kind === DELETE), this.#crypto.sealLocal(value));
    return true;
  }

  #applyPending(conversation, id, author) {
    const row = this.sql('DELETE FROM rocket_dm_pending_changes WHERE conversation=? AND target=? AND author=? RETURNING ciphertext')
      .get(conversation, id, author);
    if (!row) return;
    const value = this.#crypto.openLocal(row.ciphertext);
    if (value) this.#applyChange(value, this.#message(conversation, id), author);
  }

  #receiveChange(value) {
    const { conversation, target, sender } = value;
    const row = this.#row(conversation);
    const room = row && this.#room(row);
    if (row ? row.rejected || room?.creator || !this.#allowed(room, this.receiveBlocked) || !room.members.includes(sender) :
      conversationId(shape([sender, this.me])) !== conversation) return false;
    const original = this.#message(conversation, target);
    return original ? this.#applyChange(value, original, sender) : this.#pendingChange(value, sender);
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
        .run(this.#crypto.sealLocal(room), +request, conversation);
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
    this.#storeIncoming({ ...value, ciphertext: this.#crypto.sealLocal({ text, payload }), audience });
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
      return this.#pendingChange(change, author);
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
    const { row, room } = this.#get(conversation);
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
    return { request: false, encryption: this.#encryption(room) };
  }

  read({ conversation }) {
    const { room } = this.#get(conversation);
    const marked = this.transaction(() => {
      const { changes } = this.sql('UPDATE rocket_dm_messages SET read=1 WHERE conversation=? AND read=0').run(conversation);
      this.sql('UPDATE rocket_dm_conversations SET unread=0 WHERE id=? AND unread<>0').run(conversation);
      this.sql('UPDATE rocket_notifications SET read=1 WHERE conversation=? AND read=0').run(conversation);
      return changes;
    });
    if (marked) this.changed('dm', 'notifications');
    return { marked, encryption: this.#encryption(room) };
  }

  receive(envelope) {
    if (envelope.from === this.me || this.receiveBlocked(envelope.from) ||
      !fields(envelope.message, ['v', 't', 'box']) || envelope.message.t !== 'rocket_dm' || envelope.message.v !== 1) return;
    const value = this.#crypto.openWire(envelope.message.box);
    const now = this.now();
    if (value?.kind === RELAY_INVITE) {
      if (envelope.message.box.startsWith(HYBRID_PREFIX) && fields(value, [...ROUTE, 'body']) && id(value.id) &&
          value.sender === envelope.from && value.recipient === this.me && typeof value.body?.meta?.id === 'string' &&
          value.conversation === digest('rocket-relay-inbox/1/' + value.body.meta.id) &&
          this.receiveRelay?.(value.body, envelope.from)) this.#ack(value);
      return;
    }
    if (!validMessage(value, envelope.from, this.me, now)) return;
    this.#contact(envelope.from);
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
      if (this.#receiveChange(value)) {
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
        const { text, payload } = value;
        this.#storeIncoming({ ...value, author: sender, ciphertext: this.#crypto.sealLocal({ text, payload }) });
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
    if (Number.isFinite(this.#lastAnnouncement) && this.now() - this.#lastAnnouncement >= 60_000) this.announceKey();
    for (const [name, ack] of [...this.#acks].slice(0, 8)) {
      this.#acks.delete(name);
      try {
        await this.network.sendDirect(ack.recipient, () => this.#wire(ack, ack.recipient), () => !this.blocked(ack.recipient));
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
        await this.network.sendDirect(row.recipient, () => this.#queuedWire(row, dispatch), () => !this.blocked(row.recipient) &&
          !!this.sql(`SELECT 1 FROM ${table} WHERE conversation=? AND id=? AND recipient=?`).get(row.conversation, row.id, row.recipient));
      } catch {
        // The durable outbox owns retry timing.
      }
    }
  }

  #queuedWire({ conversation, id, recipient, ciphertext }, dispatch) {
    if (ciphertext.startsWith(LOCAL_PREFIX)) {
      const value = this.#crypto.openLocal(ciphertext);
      // An invite queued by the interim implementation may still carry the tip.
      if (value?.kind === RELAY_INVITE) delete value.body?.meta?.hostTip;
      return value && this.#wire(value, recipient);
    }
    // Pre-upgrade queues contain recipient-only boxes. The ordinary outbox can rebuild
    // an unchanged original from its local copy. A pinned recipient must never get the old box.
    if (!this.#pin(recipient)) return this.#keysStuck() ? null : ciphertext;
    if (dispatch) return null;
    const original = this.#message(conversation, id);
    if (!original || original.edited_at !== null || original.deleted) return null;
    const room = this.#room(this.#row(conversation));
    const body = this.#crypto.openLocal(original.ciphertext);
    return room && body && this.#wire({ kind: DM, conversation, id, sender: this.me, recipient,
      at: original.sent_at ?? original.ts, room, text: body.text, payload: body.payload }, recipient);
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
