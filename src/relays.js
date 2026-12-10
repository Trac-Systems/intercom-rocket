import { randomBytes } from 'node:crypto';
import { comparePosition, mergeOrdered, position, postCursor, postPosition, readPage } from './pagination.js';
import { RelayTopicPrivacy } from './relay-topic-privacy.js';
import { RelayRoom, issueJoinToken, revokeJoinTokens, takeJoinToken } from './relay-room.js';
import { RelayComments } from './relay-comments.js';
import { RelayRecordings } from './relay-recordings.js';
import { PUBLIC } from './network.js';
import { shareUrl } from './share-link.js';
import { ApiError, DAY, fields, id as eventId, iso, key, keys, object, requireThat, short } from './shared.js';
import {
  MAX_BLOCKS, MAX_EPOCH, MAX_MEMBERS, MAX_PRESENCE, MAX_REQUESTS, MAX_TERMS, PUBLIC_TYPE, RELAY_PREFIX,
  RETENTION, ROOM_TYPE, active, audiences, b64, bytes, emojis, freshRevision, issueDelegation, kinds, makeId,
  mediaTypes, open, randomKey, readJson, ref, relayChannel, relaySubkey, requests, sameTerm, seal, serial,
  terminal, uint, validHostTip, validMeta, validSnapshot,
} from './relay-wire.js';

export { RelayRoom, takeJoinToken } from './relay-room.js';

const MAX_RELAYS = 2048;
const MAX_AUTHOR = 24;
const MAX_REMINDERS = 512;
const MAX_WAITING_COMMANDS = 16;
const CHANNEL_RETRY_MS = 1000;
const HOST_TIP_PRESENCE_MS = 1000;
const COMMENT_WAIT_MS = 6000;
const COMMENT_WATCH_LIMIT = 2;
const COMMENT_PENDING_LIMIT = 4;
const COMMENT_PAYLOADS = ['comment', 'comment_page', 'comment_react', 'comment_reaction'];
const COMMENT_FIRST_PAGE = [Number.MAX_SAFE_INTEGER, ''];
// Room chat per person per minute (0.1.31 and older allowed 12, and still drop more).
const COMMENT_RATE = 30;
const timingDefaults = {
  tick: 1000, presence: 5000, missed: 17000, reconnect: 180000, publicHeartbeat: 60000,
  publicExpiry: 135000, command: 7000,
  // Private Relays send no public status. Members learn the end through the sealed outbox, so a live private Relay
  // stays joinable for invitees; this bound only covers a host that disappeared without ending it.
  privateExpiry: 12 * 3600_000,
};

const emptyBody = meta => ({
  meta, cohosts: [], speakers: [], muted: [], members: [], memberEpochs: [], invited: [], blocked: [], requests: [], pinned: [],
});
const readyControl = (room, channel) => room.joined && room.channel === channel && !room.awaitingEpoch;
const manager = role => role === 'host' || role === 'cohost';
const canSpeak = role => manager(role) || role === 'speaker';
const without = (items, member) => items.filter(key => key !== member);
const memberLimit = (data, member) => data.meta.audience === 'public' || data.members.includes(member);
const comparePresence = (a, b) => a[1].at - b[1].at || a[0].localeCompare(b[0]);

function snapshot(data) {
  const { meta, cohosts, speakers, muted, members, memberEpochs, invited, blocked, requests, pinned, next } = data;
  return { meta, cohosts, speakers, muted, members, memberEpochs, invited, blocked, requests, pinned, next };
}

function startsAt(value, now) {
  requireThat(typeof value === 'string' &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/u.test(value),
  'invalid_argument', 'Choose an ISO date and time with a time zone');
  const date = Date.parse(value);
  const [year, month, day] = value.slice(0, 10).split('-').map(Number);
  const calendar = new Date(value.slice(0, 10) + 'T00:00:00.000Z');
  requireThat(Number.isFinite(date) && calendar.getUTCFullYear() === year && calendar.getUTCMonth() === month - 1 &&
    calendar.getUTCDate() === day && Number(value.slice(11, 13)) < 24 && date >= now && date <= now + RETENTION,
  'invalid_argument', 'Choose a start time within the next 30 days');
  return iso(date);
}

function localRead(value, secret, aad) {
  const raw = open(Buffer.from(value, 'base64url'), secret, aad);
  return raw && readJson(raw);
}

export class RelayChannelQueue {
  #channels = new Map();
  #pending = 0;

  run(channel, intent, operation) {
    const prior = this.#channels.get(channel);
    if (prior?.intent === intent) return prior.work;
    if (this.#pending >= 32) return Promise.reject(new ApiError('rate_limited', 'Relay channel queue is full'));
    this.#pending++;
    const stale = prior?.work.catch(() => {});
    const work = (stale ?? Promise.resolve()).then(operation).finally(() => {
      this.#pending--;
      if (this.#channels.get(channel)?.work === work) this.#channels.delete(channel);
    });
    this.#channels.set(channel, { intent, work });
    return work;
  }
}

export class Relays {
  #queue = Promise.resolve();
  #queued = 0;
  #channelOps = new RelayChannelQueue();
  #pending = new Map();
  #commentWatch = new Map();
  #lastCommentReaction = -1;
  #commentReactionRate = { reactions: new Map() };
  #replay = 0;
  #lastReplay = new Map();
  #lastPrune = -Infinity;
  #tickQueued = false;
  #pendingControl = 0;
  #closed = false;
  #lastCatalogChange = -Infinity;

  constructor({ service, wallet, transport, timing }) {
    this.service = service;
    this.me = service.me;
    this.sql = service.sql;
    this.now = service.now;
    this.log = service.log;
    this.network = service.network;
    this.transport = transport;
    this.direct = service.direct;
    this.wallet = wallet;
    this.timing = { ...timingDefaults, ...timing };
    this.storageKey = relaySubkey(wallet.secretKey.subarray(0, 32), 'local');
    this.privacy = new RelayTopicPrivacy(transport);
    this.recordings = new RelayRecordings(this);
    this.thread = new RelayComments(this);
  }

  start() {
    this.privacy.start();
    this.recordings.start();
    this.timer = setInterval(() => {
      if (this.#tickQueued) return;
      this.#tickQueued = true;
      this.#run(() => this.tick()).catch(this.log).finally(() => { this.#tickQueued = false; });
    }, this.timing.tick).unref();
  }

  async close() {
    clearInterval(this.timer);
    this.#closed = true;
    await this.#queue;
    for (const [channel, watch] of this.#commentWatch) {
      for (const finish of watch.pending.values()) finish('conflict');
      await this.#leaveChannel(channel);
    }
    this.#commentWatch.clear();
    if (this.room) await this.#leave(this.room, { announce: false });
    await this.recordings.close();
    this.privacy.close();
    this.storageKey.fill(0);
  }

  #run(operation) {
    if (this.#queued >= 32) return Promise.reject(new ApiError('rate_limited', 'Relay operation queue is full'));
    this.#queued++;
    const next = this.#queue.then(() => {
      requireThat(!this.#closed, 'conflict', 'Rocket is shutting down');
      return operation();
    }).finally(() => { this.#queued--; });
    this.#queue = next.catch(() => {});
    return next;
  }

  #queueRoomSync(room, action) {
    if (room.pendingSync !== 'leave') room.pendingSync = action;
    if (room.syncQueued || this.#queued >= 32) return;
    room.syncQueued = true;
    this.#run(() => this.#applyRoomSync(room)).catch(this.log).finally(() => { room.syncQueued = false; });
  }

  async #applyRoomSync(room) {
    const action = room.pendingSync;
    room.pendingSync = undefined;
    if (!room.joined) return;
    if (action === 'leave') await this.#leave(room, { announce: false });
    if (action === 'move') await this.#moveChannel(room);
  }

  #emit(room, type, fields = {}) {
    room.emit('event', { relay: room.id, type, ...fields });
  }

  #change(...other) {
    this.service.changed('relays', ...other);
  }

  #notify(data, kind, by, suffix) {
    const relay = data.meta.id;
    this.service.notify({ id: relay + '/' + kind + '/' + suffix, kind, key: by, ts: this.now(), relay });
    this.#change('notifications');
  }

  #read(row) {
    if (!row) return null;
    const data = row.audience === 'private' ? localRead(row.body, this.storageKey, row.id) : readJson(row.body);
    // Discard metadata from the interim tip implementation on load.
    delete data?.meta?.hostTip;
    return data && { ...data, touched: row.touched };
  }

  row(relay) {
    if (this.room?.id === relay) return this.room.data;
    return this.#read(this.sql('SELECT * FROM rocket_relays WHERE id=?').get(relay));
  }

  #get(relay) {
    const data = this.row(relay);
    requireThat(data && !data.removed && !this.service.blocked(data.meta.origin) &&
      !this.service.blocked(data.meta.root), 'not_found', 'Unknown Relay');
    return data;
  }

  #room(relay) {
    const data = this.#get(relay);
    requireThat(this.room?.id === data.meta.id && this.room.joined, 'conflict', 'Join the Relay first');
    return this.room;
  }

  roomFor(relay) { return this.room?.id === relay && this.room.joined ? this.room : null; }
  takeJoinToken(token) { return takeJoinToken(token, this); }

  #reserve(meta) {
    if (this.sql('SELECT 1 FROM rocket_relays WHERE id=?').get(meta.id)) return true;
    if (this.sql('SELECT 1 FROM rocket_relays WHERE origin=? LIMIT 1 OFFSET ?').get(meta.origin, MAX_AUTHOR - 1)) return false;
    return !this.sql('SELECT 1 FROM rocket_relays LIMIT 1 OFFSET ?').get(MAX_RELAYS - 1);
  }

  #save(data, envelope) {
    const { meta } = data;
    const { touched, ...saved } = data;
    const body = meta.audience === 'private' ?
      seal(Buffer.from(serial(saved)), this.storageKey, meta.id).toString('base64url') : serial(saved);
    const at = Math.max(envelope?.ts ?? 0, touched ?? 0, this.now());
    const expires = (meta.endedAt ? Date.parse(meta.endedAt) : Math.max(at, meta.startsAt ? Date.parse(meta.startsAt) : 0)) + RETENTION;
    const stale = active(meta.state) ? this.#catalogDeadline(data, at) : null;
    const result = this.sql(`INSERT INTO rocket_relays(id,origin,audience,touched,expires,state_stale,post_key,post_id,body,envelope,delivery_pending)
      VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET touched=excluded.touched,expires=excluded.expires,
      state_stale=excluded.state_stale,body=excluded.body,envelope=coalesce(excluded.envelope,envelope),
      delivery_pending=excluded.delivery_pending`).run(meta.id, meta.origin, meta.audience, at, expires, stale,
      meta.post?.key ?? null, meta.post?.id ?? null, body, envelope ? serial(envelope) : null, +!!data.deliveryPending);
    if (result.changes) data.touched = at;
    return data;
  }

  #catalogDeadline(data, at = data.touched) {
    if (data.meta.state === 'reconnecting') return data.statusAt ?? at;
    const expiry = data.meta.audience === 'private' && data.secret ? this.timing.privateExpiry : this.timing.publicExpiry;
    return (data.statusAt ?? at) + expiry;
  }

  #currentState(data, room) {
    const { meta } = data;
    if (!active(meta.state)) return meta.state;
    const now = this.now();
    const loss = room ? room.lostRootAt : this.#catalogDeadline(data);
    if (loss === undefined || loss > now) return meta.state;
    return loss + this.timing.reconnect <= now ? 'ended' : 'reconnecting';
  }

  #person(key, authorOverride) {
    const profile = this.service.social.profile(key);
    const handle = profile?.handle ?? key.slice(0, 12);
    return { key, handle, author: profile?.name ?? handle, ...(profile?.avatar && { avatar: profile.avatar }),
      ...(profile?.verified && { verified: true }), ...(authorOverride && { authorKind: authorOverride }) };
  }

  #listeners(room) {
    const { data } = room;
    const stage = new Set([data.meta.root, ...data.cohosts, ...data.speakers, ...data.blocked]);
    return [...room.presence.keys()].filter(member => !stage.has(member));
  }

  view(data, room = this.roomFor(data.meta.id), { includeTip = true } = {}) {
    const { meta } = data;
    const { id, title, kind, audience, startsAt, startedAt, endedAt, record, allowAgentComments, speakRequests, post } = meta;
    const state = this.#currentState(data, room);
    const listeners = room && active(state) ? this.#listeners(room) : [];
    const reminder = !!this.sql('SELECT 1 FROM rocket_relay_reminders WHERE relay=?').get(id);
    const role = room?.role(this.me) ?? (meta.root === this.me ? 'host' : 'none');
    const recording = record && this.recordings.view(data);
    const hostTip = includeTip && room?.joined && active(state) && (room.isHost ? this.recordings.settings().tip :
      room.receivedHostTip?.from === meta.root && room.receivedHostTip.tip);
    // People on stage carry their mute mark and whether their camera is sending (signed presence from their node).
    const mediaOf = member => (member === this.me ? room?.media : room?.presence.get(member)?.media);
    const onStage = member => ({ ...this.#person(member), muted: data.muted.includes(member),
      camera: !!mediaOf(member)?.camera,
      // The host's shared screen or sound (signed presence, like the camera).
      ...(member === meta.root && ['screen', 'sound'].includes(mediaOf(member)?.share) && { share: mediaOf(member).share }) });
    const moderator = role === 'host' || role === 'cohost';
    return {
      id, title, kind, audience, state, host: onStage(meta.root), cohosts: data.cohosts.map(onStage),
      speakers: data.speakers.map(onStage), listenerCount: listeners.length,
      ...(moderator && { requests: data.requests.map(member => this.#person(member)) }),
      listenersPreview: listeners.slice(0, 12).map(member => this.#person(member)), ...(startsAt && { startsAt }),
      ...(startedAt && { startedAt }), ...(endedAt && { endedAt }), record, allowAgentComments, speakRequests,
      ...(post && { post }), ...(hostTip && { hostTip }), pinned: data.pinned, reminder, reminderCount: 0,
      me: { key: this.me, role, requested: data.requests.includes(this.me), muted: data.muted.includes(this.me), camera: false,
        ...(role === 'listener' && room?.leftAsCohost && { backstage: true }),
        invited: meta.root === this.me || !!data.invitedMe || data.members.includes(this.me) || data.invited.includes(this.me),
        keeping: !!recording?.kept, removed: !!data.removed || data.blocked.includes(this.me) },
      ...(recording && { recording }),
      ...(audience === 'private' && { private: { members: data.members.map(member => this.#person(member)),
        memberCount: data.members.length, epoch: meta.epoch } }),
    };
  }

  forPost({ key, id }) {
    const row = this.sql('SELECT id FROM rocket_relays WHERE post_key=? AND post_id=?').get(key, id);
    if (!row) return undefined;
    const data = this.row(row.id);
    return data && !this.service.blocked(data.meta.root) ?
      this.view(data, this.roomFor(data.meta.id), { includeTip: false }) : undefined;
  }

  list({ scope, before, cursor, limit = 20 }) {
    const rows = this.sql('SELECT * FROM rocket_relays WHERE (touched,id)<(?,?) ORDER BY touched DESC,id DESC')
      .iterate(...position(before, cursor));
    const { items: relays, ...page } = readPage(rows, limit, row => {
      const data = this.room?.id === row.id ? this.room.data : this.#read(row);
      if (!data || data.removed && scope !== 'kept' || this.service.blocked(data.meta.origin) ||
          this.service.blocked(data.meta.root)) return null;
      const room = this.roomFor(row.id);
      const state = this.#currentState(data, room);
      if (scope === 'mine' ? data.meta.origin !== this.me && data.meta.root !== this.me && !data.invitedMe :
          scope === 'kept' ? !this.recordings.view(data).kept : scope === 'live' ? !active(state) : state !== scope) return null;
      return this.view(data, room, { includeTip: false });
    }, ({ touched, id }) => ({ ts: touched, id }));
    return { relays, ...page };
  }

  show({ id }) {
    const data = this.#get(id);
    this.recordings.observe(data);
    return { relay: this.view(data) };
  }

  checkReply({ key, id }) {
    const row = this.sql('SELECT id FROM rocket_relays WHERE post_key=? AND post_id=?').get(key, id);
    if (row) requireThat(this.row(row.id)?.meta.allowAgentComments, 'forbidden', 'Agent comments are disabled for this Relay');
  }

  async #create(args, caller, scheduled) {
    const { title, kind, audience = 'public', record = false, allowAgentComments = true, speakRequests = 'everyone',
      invite = [] } = args;
    requireThat(short(title, 70) && kinds.includes(kind) && audiences.includes(audience) && requests.includes(speakRequests),
      'invalid_argument', 'Choose a title, Relay kind, audience and speak request setting');
    requireThat(caller.kind === 'owner' || audience === 'public', 'forbidden', 'Agents may schedule public Relays');
    const now = this.now();
    const nonce = randomBytes(16).toString('base64url');
    const meta = { id: makeId(this.me, nonce), origin: this.me, nonce, root: this.me, terms: [], title: title.trim(), kind,
      audience, state: scheduled ? 'scheduled' : 'live', record, allowAgentComments, speakRequests, rev: 1,
      epoch: audience === 'private' ? 1 : 0,
      ...(scheduled ? { startsAt: startsAt(args.startsAt, now) } : { startedAt: iso(now) }) };
    requireThat(this.#reserve(meta), 'rate_limited', 'Relay storage is full');
    const data = emptyBody(meta);
    if (audience === 'private') {
      this.#setKey(data, randomKey());
      data.members = [this.me];
      data.memberEpochs = [meta.epoch];
      data.memberSince = meta.epoch;
    } else if (caller.kind !== 'owner') this.service.permit(caller, 'posting');
    if (invite.length) this.#addInvitees(data, invite);
    const room = scheduled ? null : await this.#activate(data);
    try {
      if (audience === 'public') {
        const link = shareUrl({ kind: 'relay', id: meta.id });
        const time = scheduled ? meta.startsAt.replace('T', ' ').slice(0, 16) + ' UTC' : null;
        const text = '🎙 Relay: ' + meta.title + (scheduled ? ' · ' + time : ' · Live') + ' ' + link;
        meta.post = (await this.service.publish({ text, card: false }, caller)).post;
      }
      this.#saveWithDelivery(data, invite, { invite: true });
    } catch (error) {
      if (room) await this.#leave(room, { announce: false });
      throw error;
    }
    if (room) this.#begin(room);
    else {
      this.#publish(data);
      this.#change('feed');
    }
    return { relay: this.view(data) };
  }

  schedule(args, caller) { return this.#run(() => this.#create(args, caller, true)); }

  startRelay(args, caller) {
    return this.#run(async () => {
      if (!args.id) return this.#create(args, caller, false);
      const old = this.#get(args.id);
      this.#host(old);
      requireThat(old.meta.state === 'scheduled', 'conflict', 'This Relay is already started or closed');
      requireThat((args.audience === undefined || args.audience === old.meta.audience) &&
        (args.kind === undefined || args.kind === old.meta.kind), 'conflict', 'A scheduled Relay keeps its kind and audience');
      const data = structuredClone(old);
      const invite = args.invite ?? [];
      this.#patchMeta(data.meta, args);
      if (invite.length) this.#addInvitees(data, invite);
      Object.assign(data.meta, { state: 'live', startedAt: iso(this.now()), rev: data.meta.rev + 1 });
      const room = await this.#activate(data);
      try {
        this.#saveWithDelivery(data, data.meta.audience === 'private' ? without(data.members, this.me) : invite,
          { invite: invite.length > 0 });
      } catch (error) {
        await this.#leave(room, { announce: false });
        throw error;
      }
      this.#begin(room);
      return { relay: this.view(data) };
    });
  }

  #saveWithDelivery(data, recipients, options) {
    this.service.store.transaction(() => {
      this.#deliver(data, recipients, options);
      this.#save(data);
    });
  }

  #begin(room) {
    const { data } = room;
    if (data.meta.record) {
      this.#rememberRecordingKey(data);
      this.recordings.begin(data);
      this.#save(data);
    }
    this.#broadcastState(room);
    this.#publish(data);
    this.#fireReminders();
    this.#change('feed');
  }

  #host(data) {
    requireThat(data.meta.root === this.me, 'forbidden', 'Only the Relay host can do this');
  }

  #patchMeta(meta, { title, startsAt: start, record, allowAgentComments, speakRequests }) {
    requireThat(title === undefined || short(title, 70), 'invalid_argument', 'Invalid Relay title');
    if (start !== undefined) meta.startsAt = startsAt(start, this.now());
    if (title !== undefined) meta.title = title.trim();
    if (record !== undefined) meta.record = record;
    if (allowAgentComments !== undefined) meta.allowAgentComments = allowAgentComments;
    if (speakRequests !== undefined) meta.speakRequests = speakRequests;
  }

  edit({ id, ...args }) {
    return this.#run(() => {
      const current = this.#get(id);
      this.#host(current);
      const data = structuredClone(current);
      const { meta } = data;
      requireThat(!terminal(meta.state), 'conflict', 'This Relay is closed');
      requireThat(meta.state === 'scheduled' || args.startsAt === undefined && args.record === undefined,
        'conflict', 'Start time and recording can only change before the Relay starts');
      this.#patchMeta(meta, args);
      meta.rev++;
      this.#saveWithDelivery(data, meta.audience === 'private' ? without(data.members, this.me) : []);
      Object.assign(current, data);
      const room = this.roomFor(id);
      if (room) this.#stateChanged(room, 'state');
      this.#publish(data);
      this.#change('feed');
      return { relay: this.view(data) };
    });
  }

  cancel({ id }) { return this.#run(() => this.#finish(this.#get(id), 'cancelled')); }
  end({ id }) { return this.#run(() => this.#finish(this.#get(id), 'ended')); }

  async #finish(data, state) {
    this.#host(data);
    requireThat(state === 'cancelled' ? data.meta.state === 'scheduled' : active(data.meta.state),
      'conflict', 'The Relay is in the wrong state');
    const room = this.roomFor(data.meta.id);
    if (data.meta.record && state === 'ended') this.recordings.finish(data);
    Object.assign(data.meta, { state, endedAt: iso(this.now()) });
    this.#revise(data, 'ended');
    this.#publish(data);
    if (data.meta.audience === 'private') this.#deliverTerminal(data);
    if (room) await this.#leave(room, { announce: false });
    this.#change('feed');
    return { relay: this.view(data) };
  }

  #deliverTerminal(data) {
    try {
      data.deliveryPending = undefined;
      this.#saveWithDelivery(data, without(data.members, this.me));
    } catch (error) {
      if (!(error instanceof ApiError) || error.code !== 'rate_limited') this.log(error);
      data.deliveryPending = true;
      this.#save(data);
    }
  }

  #publish(data) {
    if (data.meta.audience !== 'public' || data.meta.root !== this.me) return;
    if (this.roomFor(data.meta.id)) this.room.lastPublished = this.now();
    const envelope = this.transport.sendEnvelope(PUBLIC, { t: PUBLIC_TYPE, v: 1, meta: data.meta });
    if (envelope) {
      data.statusAt = envelope.ts;
      this.#save(data, envelope);
    }
  }

  publicWant(author) {
    const now = this.now();
    if (now - (this.#lastReplay.get(author) ?? -Infinity) < 45_000) return;
    const rows = this.sql(`SELECT envelope FROM rocket_relays WHERE envelope IS NOT NULL
      AND json_type(envelope,'$.message.meta.hostTip') IS NULL
      AND (json_extract(envelope,'$.from')=? OR id IN
        (SELECT relay FROM rocket_relay_recordings WHERE kept=1 AND count>0))
      ORDER BY touched DESC,id LIMIT 12 OFFSET ?`).all(this.me, this.#replay);
    this.#replay = rows.length === 12 ? this.#replay + 12 : 0;
    if (!rows.length) return;
    if (this.#lastReplay.size >= 128) this.#lastReplay.delete(this.#lastReplay.keys().next().value);
    this.#lastReplay.set(author, now);
    for (const row of rows) this.transport.rebroadcast(readJson(row.envelope));
  }

  receivePublic({ from, message, ts, ...rest }) {
    if (from === this.me || this.service.manuallyBlocked(from) || message.v !== 1 || !validMeta(message.meta, this.now())) return;
    const { meta } = message;
    if (meta.audience !== 'public' || meta.root !== from || !this.#reserve(meta)) return;
    const old = this.row(meta.id);
    if (!freshRevision(old?.meta, meta) || old && meta.terms.length === old.meta.terms.length &&
        (meta.rev < old.meta.rev || meta.rev === old.meta.rev && ts <= (old.statusAt ?? 0))) return;
    if (this.sql('SELECT id FROM rocket_relays WHERE post_key=? AND post_id=? AND id<>?').get(meta.post.key, meta.post.id, meta.id)) return;
    const room = this.roomFor(meta.id);
    // The full room snapshot carries the authenticated role and membership state for a joined node.
    if (room && !this.#fromRoot(room, meta, from)) return;
    if (room && !terminal(meta.state)) {
      room.data.statusAt = ts;
      this.#save(room.data, { from, message, ts, ...rest });
      return;
    }
    const data = { ...(old ?? emptyBody(meta)), meta, statusAt: ts };
    this.#save(data, { from, message, ts, ...rest });
    if (room && terminal(meta.state)) {
      room.data = data;
      this.#queueRoomSync(room, 'leave');
    }
    if (!old || old.meta.rev !== meta.rev || old.meta.state !== meta.state) this.#change('feed');
  }

  #validateInvite(invite) {
    requireThat(keys(invite, MAX_MEMBERS) && invite.length && invite.every(member =>
      member !== this.me && !this.service.blocked(member)), 'invalid_argument', 'Choose distinct, unblocked invitees');
  }

  invite({ id, keys: invite }) {
    return this.#run(() => {
      const data = this.#get(id);
      this.#host(data);
      requireThat(!terminal(data.meta.state), 'conflict', 'This Relay is closed');
      this.#invite(data, invite);
      return { relay: this.view(data) };
    });
  }

  #addInvitees(data, invite) {
    this.#validateInvite(invite);
    requireThat(!invite.some(member => data.blocked.includes(member)), 'forbidden', 'A Relay invitee is blocked');
    const privateRelay = data.meta.audience === 'private';
    const list = privateRelay ? data.members : data.invited;
    for (const member of invite) {
      if (list.includes(member)) continue;
      list.push(member);
      if (privateRelay) data.memberEpochs.push(data.meta.epoch);
    }
    requireThat(list.length <= MAX_MEMBERS, 'conflict', 'This Relay has reached its invitation limit');
  }

  #invite(data, invite) {
    const next = structuredClone(data);
    this.#addInvitees(next, invite);
    next.meta.rev++;
    this.#saveWithDelivery(next, invite, { invite: true });
    Object.assign(data, next);
    const room = this.roomFor(data.meta.id);
    if (room) this.#broadcastState(room);
    this.#change();
  }

  #setKey(data, secret, future) {
    data.secret = secret;
    const seed = Buffer.from(secret, 'base64url');
    data.recordTopic ??= relaySubkey(seed, 'recording-topic').toString('base64url');
    seed.fill(0);
    if (data.meta.record) this.#rememberRecordingKey(data);
    if (future) data.awaitingSince = undefined;
  }

  #rememberRecordingKey(data) {
    if (!data.secret) return;
    data.recordKeys ??= {};
    const seed = Buffer.from(data.secret, 'base64url');
    data.recordKeys[data.meta.epoch] = {
      recording: relaySubkey(seed, 'recording').toString('base64url'),
      media: relaySubkey(seed, 'media').toString('base64url'),
    };
    seed.fill(0);
  }

  #revoke(data) {
    data.removed = true;
    data.invitedMe = false;
    data.secret = undefined;
    if (this.recordings.retained(data.meta.id)) this.recordings.releaseReservation(data.meta.id);
    else data.recordKeys = undefined;
    data.members = [];
    data.memberEpochs = [];
  }

  #deliver(data, recipients, { invite = false, removed = [], left = [], replace = false } = {}) {
    const { meta, secret, recordTopic } = data;
    if (!recipients.length && !removed.length && !left.length && !replace) return;
    const shared = { meta, ...(secret && { secret, recordTopic }), ...(invite && { invite: true }) };
    this.direct.queueRelay(meta.id, [
      ...recipients.map(member => [member, { ...shared,
        ...(secret && { since: data.memberEpochs[data.members.indexOf(member)] ?? meta.epoch }),
      }]),
      ...removed.map(member => [member, { meta, removed: true }]),
      ...left.map(member => [member, { meta, left: true }]),
    ], { replace });
  }

  receiveInvite(body, from) {
    if (this.#closed || !fields(body, ['meta', 'secret', 'recordTopic', 'since', 'invite', 'removed', 'left']) ||
        !validMeta(body.meta, this.now()) || body.meta.root !== from || this.service.blocked(from)) return false;
    const { meta, secret, recordTopic, since, removed, left, invite } = body;
    if ([invite, removed, left].some(value => value !== undefined && value !== true) || removed && left ||
        !this.#reserve(meta)) return false;
    const old = this.row(meta.id);
    if (old && !freshRevision(old.meta, meta)) return true;
    if ((removed || left) && (secret !== undefined || recordTopic !== undefined || since !== undefined || !old)) return !!(removed || left);
    if (meta.audience === 'private' && !removed && !left && (!b64(secret, 32) || !b64(recordTopic, 32) || !uint(since, meta.epoch) || !since ||
        old?.recordTopic && recordTopic !== old.recordTopic || old?.secret && old.meta.epoch === meta.epoch && old.secret !== secret)) return false;
    if (meta.audience === 'public' && (secret !== undefined || recordTopic !== undefined || since !== undefined || removed || left)) return false;
    if (meta.post && this.sql('SELECT id FROM rocket_relays WHERE post_key=? AND post_id=? AND id<>?')
      .get(meta.post.key, meta.post.id, meta.id)) return false;
    if (old?.removed && !invite && !removed && !left) return true;
    const room = this.roomFor(meta.id);
    if (room && !this.#fromRoot(room, meta, from)) return false;
    const rotate = !!room && (room.epoch !== meta.epoch || room.awaitingEpoch);
    const data = { ...(old ?? emptyBody(meta)), meta, touched: this.now() };
    if (removed || left) {
      this.#revoke(data);
      this.#save(data);
      if (room) this.#queueRoomSync(room, 'leave');
      this.#change();
      return true;
    }
    const notify = !old || !old.invitedMe && invite;
    if (secret) {
      data.recordTopic = recordTopic;
      if (!data.secret || old.meta.epoch !== meta.epoch) this.#setKey(data, secret, true);
      else if (data.meta.record && !data.recordKeys?.[data.meta.epoch]) this.#rememberRecordingKey(data);
      const admissions = new Map(data.members.map((member, index) => [member, data.memberEpochs[index]]));
      admissions.set(meta.root, admissions.get(meta.root) ?? since);
      admissions.set(this.me, since);
      // The previous snapshot belongs to an older epoch. Keep the current root and our own admission,
      // and use the incoming authority's next snapshot to reconcile the other members.
      if (admissions.size > MAX_MEMBERS) {
        const protectedMembers = new Set([meta.root, this.me, meta.origin, ...data.cohosts, ...data.speakers]);
        for (const member of [...admissions.keys()].reverse()) {
          if (!protectedMembers.has(member)) admissions.delete(member);
          if (admissions.size === MAX_MEMBERS) break;
        }
      }
      data.members = [...admissions.keys()];
      data.memberEpochs = [...admissions.values()];
      data.memberSince = since;
    }
    data.invitedMe = true;
    data.removed = false;
    this.#save(data);
    if (room) {
      const priorRoot = room.rootKey();
      room.data = data;
      if (priorRoot !== meta.root) {
        room.receivedHostTip = undefined;
        room.lostRootAt = undefined;
        room.lastRoot = this.now();
      }
      if (terminal(meta.state)) this.#queueRoomSync(room, 'leave');
      else if (rotate) {
        room.awaitingEpoch = true;
        this.#queueRoomSync(room, 'move');
      }
    }
    if (notify) this.#notify(data, 'relay_invite', from, meta.epoch);
    this.#fireReminders();
    this.#change('feed');
    return true;
  }

  async #activate(data) {
    const id = data.meta.id;
    if (this.roomFor(id)) return this.room;
    if (this.room) await this.#leave(this.room);
    const room = new RelayRoom(this, data);
    room.channel = this.#channel(data);
    // Install first so that a first snapshot delivered during subscription can be recognized.
    this.room = room;
    room.joined = true;
    try {
      requireThat(await this.#joinChannel(room.channel, data), 'conflict', 'No network channel is available for this Relay');
    } catch (error) {
      room.joined = false;
      this.room = undefined;
      throw error;
    }
    this.#presence(room, 'join');
    if (room.isHost) this.#sendHostTip(room);
    this.#resetCommentHistory(room);
    this.#change();
    return room;
  }

  #channel(data) {
    return relayChannel(data.meta, data.secret ? Buffer.from(data.secret, 'base64url') : undefined);
  }

  #joinChannel(channel, data) {
    return this.#channelOps.run(channel, 'join', async () => {
      if (data.secret) {
        const secret = relaySubkey(Buffer.from(data.secret, 'base64url'), 'control-topic-proof');
        const protectedChannel = this.privacy.protect(channel, secret, 'sidechannel/' + channel);
        secret.fill(0);
        if (!protectedChannel) return false;
      }
      let joined = false;
      try {
        joined = await this.network.join(channel);
        return joined;
      } finally {
        if (!joined) await this.#unsubscribe(channel);
      }
    });
  }

  async #unsubscribe(channel) {
    await this.network.leave(channel);
    this.privacy.release(channel);
  }

  #leaveChannel(channel) {
    return this.#channelOps.run(channel, 'leave', () => this.#unsubscribe(channel));
  }

  async #moveChannel(room) {
    if (this.room !== room || !room.joined) return;
    const data = room.data;
    const next = this.#channel(data);
    if (room.channel !== next) {
      await this.#leaveChannel(room.channel);
      room.channel = next;
    }
    if (!await this.#joinChannel(next, data)) {
      room.channelRetryAt = this.now() + CHANNEL_RETRY_MS;
      return;
    }
    if (room.data !== data && this.#channel(room.data) !== next) {
      room.channelRetryAt = this.now();
      return;
    }
    room.channelRetryAt = undefined;
    room.awaitingEpoch = false;
    room.lastRoot = this.now();
    room.appliedRev = undefined;
    this.#resetCommentHistory(room);
    room.emit('epoch', room.epoch);
    room.emit('roles');
    this.#emit(room, 'state', { relayState: this.view(room.data, room) });
    this.#presence(room, 'join');
    if (room.isHost) {
      this.#broadcastState(room);
      this.#sendHostTip(room);
    }
  }

  join({ id }) {
    return this.#run(async () => {
      const data = this.#get(id);
      requireThat(!data.blocked.includes(this.me), 'forbidden', 'You are blocked from this Relay');
      requireThat(active(this.#currentState(data)), 'conflict', 'This Relay is not live');
      requireThat(data.meta.audience === 'public' || data.secret && data.members.includes(this.me), 'not_found', 'Unknown Relay');
      const room = await this.#activate(data);
      if (room.isHost) {
        if (data.meta.state === 'reconnecting') {
          data.meta.state = 'live';
          this.#revise(data, 'state');
          this.#publish(data);
        }
        this.#broadcastState(room);
      }
      return { relay: this.view(data, room), media: { ws: 'relay/ws', token: issueJoinToken(room) } };
    });
  }

  leave({ id }) {
    return this.#run(async () => {
      const room = this.roomFor(id);
      if (room) await this.#leave(room);
      return {};
    });
  }

  async #leave(room, { announce = true } = {}) {
    if (!room.joined) return;
    if (announce && active(room.data.meta.state)) {
      if (room.isHost) {
        this.recordings.finish(room.data);
        room.data.meta.state = 'reconnecting';
        this.#revise(room.data, 'state');
        this.#publish(room.data);
        this.#send(room, 'depart', {});
      } else {
        this.#presence(room, 'leave');
        if (room.audience === 'private') {
          this.#revoke(room.data);
          this.#save(room.data);
        }
      }
    }
    room.joined = false;
    if (this.room === room) this.room = undefined;
    revokeJoinTokens(room);
    for (const [id, pending] of this.#pending) {
      if (pending.room === room) this.#settle(id, new ApiError('conflict', 'You left the Relay'));
    }
    if (terminal(room.data.meta.state)) {
      this.#emit(room, 'ended', { relayState: this.view(room.data) });
      room.emit('ended');
    }
    room.emit('left');
    if (!this.#commentWatch.has(room.channel)) await this.#leaveChannel(room.channel);
    this.#change();
  }

  #revise(data, type) {
    data.meta.rev++;
    this.#save(data);
    const room = this.roomFor(data.meta.id);
    if (room?.isHost) this.#stateChanged(room, type);
    this.#change();
  }

  #stateChanged(room, type) {
    const { data } = room;
    this.#broadcastState(room);
    if (type !== 'ended') this.#emit(room, type, { relayState: this.view(data, room), ...(
      type === 'request' ? { requests: data.requests.map(member => this.#person(member)) } : {}
    ) });
    if (type === 'roles') room.emit('roles');
    if (type === 'roles' || type === 'state') this.recordings.event(data, { type, ...(
      type === 'roles' ? { host: data.meta.root, cohosts: data.cohosts, speakers: data.speakers } : { pinned: data.pinned }
    ) });
  }

  #send(room, type, body, to, { previous } = {}) {
    if (!room.joined || room.awaitingEpoch && !previous) return false;
    const data = previous ?? room.data;
    const channel = previous ? this.#channel(previous) : room.channel;
    const packet = { type, body, ...(to && { to }) };
    let message = { t: ROOM_TYPE, v: 1, packet };
    if (room.audience === 'private') {
      if (!data.secret) return false;
      const comment = COMMENT_PAYLOADS.includes(type);
      const secret = relaySubkey(Buffer.from(data.secret, 'base64url'), comment ? 'comments' : 'control');
      try {
        message = { t: ROOM_TYPE, v: 1, epoch: data.meta.epoch, ...(comment && { comment: true }),
          box: seal(Buffer.from(serial(packet)), secret, channel).toString('base64url') };
      } finally { secret.fill(0); }
    }
    return !!this.transport.sendEnvelope(channel, message);
  }

  #broadcastState(room) {
    if (!room.isHost) return;
    room.lastState = this.now();
    this.#send(room, 'state', snapshot(room.data));
  }

  #sendHostTip(room, tip = this.recordings.settings().tip) {
    room.lastHostTipAt = this.now();
    this.#send(room, 'host_tip', tip ?? { clear: true });
  }

  #receiveHostTip(room, body, from, ts) {
    if (from !== room.rootKey() || !active(room.data.meta.state)) return;
    const clear = fields(body, ['clear']) && body.clear === true;
    if (!clear && !validHostTip(body)) return;
    const prior = room.receivedHostTip;
    if (prior?.from === from && ts < prior.ts) return;
    const tip = clear ? null : body;
    room.receivedHostTip = { from, ts, tip };
    const previous = prior?.from === from ? prior.tip : null;
    if (tip?.address !== previous?.address || tip?.label !== previous?.label) this.#tipChanged(room);
  }

  #tipChanged(room) {
    this.#emit(room, 'state', { relayState: this.view(room.data, room) });
    this.#change();
  }

  #presence(room, action) {
    room.lastPresence = this.now();
    const presence = { action, ...(room.media !== undefined && { media: room.media }) };
    if (action !== 'leave') this.#savePresence(room, this.me, presence, room.lastPresence);
    return this.#send(room, 'presence', presence);
  }

  setPresence(room, media) {
    requireThat(object(media) && bytes(media) <= 512, 'invalid_argument', 'Relay presence media must be an object of at most 512 bytes');
    if (!room.joined) return false;
    room.media = JSON.parse(serial(media));
    if (this.now() - room.lastPresence >= 250) return this.#presence(room, 'heartbeat');
    return true;
  }

  sendMedia(room, type, body, { to } = {}) {
    requireThat(body !== undefined && bytes(body) <= 4096 && (to === undefined || key(to)), 'invalid_argument', 'Invalid Relay media control');
    if (!room.joined || this.room !== room || room.lostRootAt !== undefined || !this.#limit(room, 'media/' + this.me, 16, 1000)) return false;
    return this.#send(room, type, body, to);
  }

  /** Whether this chat line was already seen in the room (it can come twice: room comment and live comment). */
  #seenComment(room, from, id) {
    room.seenComments ??= new Set();
    const name = from + '/' + id;
    if (room.seenComments.has(name)) return true;
    if (room.seenComments.size >= 4096) room.seenComments.delete(room.seenComments.values().next().value);
    room.seenComments.add(name);
    return false;
  }

  #limit(room, name, maximum, ms) {
    const now = this.now();
    const window = (room.reactions.get(name) ?? []).filter(at => now - at < ms);
    if (window.length >= maximum) return false;
    if (room.reactions.size >= 2048) room.reactions.delete(room.reactions.keys().next().value);
    room.reactions.set(name, [...window, now]);
    return true;
  }

  #savePresence(room, from, body, ts) {
    const prior = room.presence.get(from);
    if (prior && ts < prior.ts) return;
    if (!prior && room.presence.size >= MAX_PRESENCE) return;
    const value = { at: this.now(), ts, media: body.media };
    room.presence.set(from, value);
    if (!room.joinOrder.has(from)) {
      if (room.joinOrder.size >= MAX_PRESENCE) room.joinOrder.delete(room.joinOrder.keys().next().value);
      room.joinOrder.set(from, value.at);
    }
    if (!prior || serial(prior.media) !== serial(body.media)) {
      this.#emit(room, 'presence', { key: from, action: prior ? 'heartbeat' : 'join', media: body.media,
        listenerCount: this.#listeners(room).length });
      room.emit('presence', from, body.media, prior ? 'heartbeat' : 'join');
    }
  }

  #forgetPresence(room, member) {
    if (!room.presence.delete(member)) return false;
    room.joinOrder.delete(member);
    this.#emit(room, 'presence', { key: member, action: 'leave', listenerCount: this.#listeners(room).length });
    room.emit('presence', member, undefined, 'leave');
    return true;
  }

  receiveControl(channel, envelope) {
    if (this.#closed || !channel.startsWith(RELAY_PREFIX) || envelope.from === this.me) return;
    const blocked = this.service.manuallyBlocked(envelope.from);
    const watch = this.#commentWatch.get(channel);
    if (watch && !blocked) this.#receiveCommentReceipt(watch, channel, envelope);
    const room = this.room;
    if (!room || blocked && !room.isHost || !readyControl(room, channel) || this.#pendingControl >= 30 || this.#queued >= 30) return;
    this.#pendingControl++;
    this.#run(async () => {
      if (!readyControl(room, channel)) return;
      await this.#control(room, channel, envelope, blocked);
    }).catch(this.log).finally(() => { this.#pendingControl--; });
  }

  #packet(room, channel, message) {
    if (message.t !== ROOM_TYPE || message.v !== 1) return;
    const { data } = room;
    let packet = message.packet;
    if (room.audience === 'private') {
      if (!data.secret || message.epoch !== data.meta.epoch || typeof message.box !== 'string') return;
      const secret = relaySubkey(Buffer.from(data.secret, 'base64url'), message.comment === true ? 'comments' : 'control');
      try { packet = localRead(message.box, secret, channel); } finally { secret.fill(0); }
      if ((message.comment === true) !== COMMENT_PAYLOADS.includes(packet?.type)) return;
    } else if (message.box !== undefined) return;
    return packet;
  }

  async #control(room, channel, { from, message, ts }, blocked) {
    const { data } = room;
    if (!memberLimit(data, from) && from !== room.rootKey()) return;
    const packet = this.#packet(room, channel, message);
    if (!fields(packet, ['type', 'body', 'to']) || packet.to !== undefined && packet.to !== this.me ||
        data.blocked.includes(from) || blocked && packet.type !== 'comment_react') return;
    const { type, body } = packet;
    if (mediaTypes.includes(type)) {
      const role = room.role(from);
      if (body !== undefined && (type === 'media_hello' || role !== 'none') &&
          (type !== 'media_assign' || from === room.rootKey()) &&
          (type !== 'media_sig' || canSpeak(role)) &&
          bytes(body) <= 4096 && this.#limit(room, 'media/' + from, 16, 1000)) room.emit('control', type, body, from);
      return;
    }
    if (!object(body)) return;
    if (type === 'state') return this.#receiveState(room, body, from);
    if (type === 'host_tip') return this.#receiveHostTip(room, body, from, ts);
    if (type === 'depart' && from === room.rootKey()) {
      room.lastRoot = this.now() - this.timing.missed;
      return this.#lost(room);
    }
    if ((type === 'eject' || type === 'rotate') && from === room.rootKey()) {
      if (!uint(body.rev) || body.rev <= data.meta.rev || !uint(body.epoch, MAX_EPOCH)) return;
      if (type === 'eject') {
        if (body.block === true && !data.blocked.includes(this.me)) data.blocked = [...data.blocked, this.me];
        if (room.audience === 'private') {
          this.#revoke(data);
        }
        this.#save(data);
        await this.#leave(room, { announce: false });
      } else if (body.epoch > room.epoch) {
        room.awaitingEpoch = true;
        room.emit('roles');
        this.#emit(room, 'state', { relayState: { ...this.view(data, room), state: 'reconnecting' } });
        await this.#leaveChannel(room.channel);
      }
      return;
    }
    if (type === 'presence') {
      if (!fields(body, ['action', 'media']) || !['join', 'heartbeat', 'leave'].includes(body.action) ||
          body.media !== undefined && (!object(body.media) || bytes(body.media) > 512)) return;
      if (body.action === 'leave') {
        this.#forgetPresence(room, from);
        if (from === room.rootKey()) {
          room.lastRoot = this.now() - this.timing.missed;
          await this.#lost(room);
        } else if (room.isHost) await this.#remove(room, from, false, true);
      } else if (!room.ejected?.has(from)) {
        this.#savePresence(room, from, body, ts);
        if (room.isHost && body.action === 'join') {
          // A new connection can have missed the first state broadcast.
          room.lastState = Math.min(room.lastState ?? 0, this.now() - this.timing.presence);
        }
        // One room-wide response serves any number of arrivals. A heartbeat retries a missed join.
        if (room.isHost && room.presence.has(from) && this.now() - (room.lastHostTipAt ?? -Infinity) >= HOST_TIP_PRESENCE_MS)
          this.#sendHostTip(room);
      }
      return;
    }
    if (type === 'command' && room.isHost && room.presence.has(from)) return this.#receiveCommand(room, body, from);
    if (type === 'result' && from === room.rootKey() && eventId(body.id)) {
      const pending = this.#pending.get(body.id);
      if (pending?.room === room && typeof body.ok === 'boolean') {
        if (body.ok && uint(body.epoch, MAX_EPOCH) && body.epoch > room.epoch) {
          pending.epoch = body.epoch;
          return;
        }
        const error = body.ok ? null : new ApiError(['invalid_argument', 'not_found', 'forbidden', 'rate_limited', 'conflict']
          .includes(body.code) ? body.code : 'conflict', 'The Relay host declined this change');
        this.#settle(body.id, error);
      }
      return;
    }
    if (room.audience === 'private' || data.meta.post) {
      if (type === 'comment') return this.#receiveComment(room, body, from);
      if (type === 'comment_react' && room.isHost) return this.#receiveCommentReact(room, body, from);
      if (type === 'comment_reaction' && from === room.rootKey()) return this.#receiveCommentReaction(room, body);
      if (type === 'comment_want' && room.isHost && room.presence.has(from) && this.#limit(room, 'thread/' + from, 4, 1000)) {
        const page = this.thread.page(data, from, body.cursor, body);
        if (page) this.#send(room, 'comment_page', page, from);
        return;
      }
      if (type === 'comment_page' && from === room.rootKey()) {
        this.#receiveCommentPage(room, body);
        return;
      }
    }
    if (!room.presence.has(from)) return;
    if (type === 'comment_live' && room.audience === 'public' && data.meta.post) return this.#receiveLiveComment(room, body, from);
    if (type === 'reaction' && emojis.includes(body.emoji) &&
        this.#limit(room, 'react/' + from, 2, 1000) && this.#limit(room, 'react/all', 256, 1000)) {
      this.#emit(room, 'reaction', { key: from, emoji: body.emoji });
    }
  }

  #candidate(room, offered) {
    const now = this.now();
    const missed = now - room.lastRoot;
    for (const [member, rank, signature] of room.data.next ?? []) {
      if (missed < this.timing.missed + rank * this.timing.presence) return null;
      const seen = room.presence.get(member);
      if (member === this.me || member === offered || seen && now - seen.at < this.timing.missed) return [member, rank, signature];
    }
    return null;
  }

  #fromRoot(room, meta, from) {
    const current = room.data;
    if (meta.terms.length === current.meta.terms.length) return from === current.meta.root;
    // A prior co-host certificate cannot replace a root that is still sending room heartbeats.
    const candidate = this.#candidate(room, from);
    return meta.terms.length === current.meta.terms.length + 1 && candidate?.[0] === from &&
      sameTerm(candidate, meta.terms.at(-1));
  }

  async #receiveState(room, body, from) {
    if (!validSnapshot(body, this.now()) || body.meta.root !== from || body.meta.id !== room.id ||
        !freshRevision(room.data.meta, body.meta) || !this.#fromRoot(room, body.meta, from)) return;
    const { meta } = body;
    const prior = room.data;
    if (meta.epoch !== room.epoch) return;
    if (room.audience === 'private' && !body.members.includes(this.me) || body.blocked.includes(this.me)) {
      prior.blocked = body.blocked;
      prior.removed = room.audience === 'private';
      this.#save(prior);
      await this.#leave(room, { announce: false });
      return;
    }
    const changed = room.appliedRev !== meta.rev || room.lostRootAt !== undefined || prior.meta.root !== from;
    room.lastRoot = this.now();
    room.lostRootAt = undefined;
    this.#savePresence(room, from, { media: room.presence.get(from)?.media }, this.now());
    if (!changed) return;
    const data = { ...prior, ...body, touched: this.now() };
    room.data = data;
    room.appliedRev = meta.rev;
    if (prior.meta.root !== meta.root) {
      room.receivedHostTip = undefined;
      this.#resetCommentHistory(room);
    }
    this.#save(data);
    for (const [id, pending] of this.#pending) {
      if (pending.room === room && pending.epoch && pending.epoch <= room.epoch) this.#settle(id);
    }
    this.#emit(room, 'state', { relayState: this.view(data, room) });
    if (serial([prior.meta.root, prior.cohosts, prior.speakers, prior.muted]) !==
        serial([meta.root, data.cohosts, data.speakers, data.muted])) {
      room.emit('roles');
      this.#emit(room, 'roles', { relayState: this.view(data, room) });
    }
    if (serial(prior.requests) !== serial(data.requests)) {
      this.#emit(room, 'request', { relayState: this.view(data, room), requests: data.requests.map(member => this.#person(member)) });
    }
    if (terminal(meta.state)) await this.#leave(room, { announce: false });
    this.#fireReminders();
    this.#change();
  }

  #settle(id, error) {
    const pending = this.#pending.get(id);
    if (!pending) return;
    this.#pending.delete(id);
    clearTimeout(pending.timer);
    clearInterval(pending.retry);
    if (error) pending.reject(error);
    else pending.resolve({ relay: this.view(pending.room.data, pending.room) });
  }

  #command(id, op, args) {
    const room = this.#room(id);
    requireThat(active(room.data.meta.state) && room.lostRootAt === undefined && !room.awaitingEpoch,
      'conflict', 'The Relay is reconnecting');
    if (room.isHost) return this.#run(async () => {
      requireThat(room.joined, 'conflict', 'Join the Relay first');
      await this.#applyCommand(room, this.me, op, args);
      return { relay: this.view(room.data, room) };
    });
    requireThat(this.#pending.size < MAX_WAITING_COMMANDS, 'rate_limited', 'Too many pending Relay changes');
    const command = randomBytes(12).toString('base64url');
    const send = () => this.#send(room, 'command', { id: command, op, args }, room.rootKey());
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.#settle(command, new ApiError('conflict', 'The Relay host did not respond')),
        this.timing.command);
      const retry = setInterval(send, 900).unref();
      this.#pending.set(command, { room, timer, retry, resolve, reject });
      send();
    });
  }

  async #receiveCommand(room, body, from) {
    if (!eventId(body.id) || typeof body.op !== 'string' || !object(body.args)) return;
    room.commands ??= new Map();
    const cacheKey = from + '/' + body.id;
    let result = room.commands.get(cacheKey);
    if (!result) {
      try {
        room.commandReply = body.op === 'remove' ? { to: from, id: body.id } : undefined;
        await this.#applyCommand(room, from, body.op, body.args);
        result = { id: body.id, ok: true };
      } catch (error) {
        result = { id: body.id, ok: false, code: error instanceof ApiError ? error.code : 'conflict' };
        if (!(error instanceof ApiError)) this.log(error);
      } finally {
        room.commandReply = undefined;
      }
      room.commands.set(cacheKey, result);
      if (room.commands.size > 512) room.commands.delete(room.commands.keys().next().value);
    }
    this.#broadcastState(room);
    this.#send(room, 'result', result, from);
  }

  request({ id, on }) { return this.#command(id, 'request', { on }); }
  async stage({ id, on }) {
    const room = this.roomFor(id);
    const wasCohost = room?.role(this.me) === 'cohost';
    let result;
    try { result = await this.#command(id, 'stage', { on }); } catch (error) {
      // A new host (after a hand-over) does not know who left as a co-host: ask to speak instead.
      if (on && room && error?.code === 'forbidden') room.leftAsCohost = false;
      throw error;
    }
    // Remember that this person left as a co-host: the page offers "Back on stage" instead of a speak request.
    if (room) room.leftAsCohost = on ? false : wasCohost || room.leftAsCohost === true;
    return { relay: room ? this.view(room.data, room) : result.relay };
  }
  role({ id, key, role }) { return this.#command(id, 'role', { key, role }); }
  answer({ id, key, accept }) { return this.#command(id, 'answer', { key, accept }); }
  mute({ id, key = this.me }) { return this.#command(id, 'mute', { key }); }
  remove({ id, key, block = false }) { return this.#command(id, 'remove', { key, block }); }
  pin({ id, post, on }) { return this.#command(id, 'pin', { post, on }); }

  #stage(room, target, role) {
    const { data } = room;
    requireThat(target !== room.rootKey() && room.presence.has(target), 'not_found', 'That participant is unavailable');
    const cohosts = without(data.cohosts, target);
    const speakers = without(data.speakers, target);
    if (role === 'cohost') cohosts.push(target);
    if (role === 'speaker') speakers.push(target);
    requireThat(cohosts.length <= 2 && speakers.length <= 13, 'conflict', 'The Relay stage is full');
    cohosts.sort((a, b) => (room.joinOrder.get(a) ?? 0) - (room.joinOrder.get(b) ?? 0) || a.localeCompare(b));
    Object.assign(data, { cohosts, speakers, requests: without(data.requests, target) });
    if (role === 'listener') data.muted = without(data.muted, target);
    this.#successor(room);
    this.#revise(data, 'roles');
  }

  #successor(room) {
    const { data } = room;
    data.next = data.meta.terms.length < MAX_TERMS ? data.cohosts.map((member, rank) =>
      issueDelegation(this.wallet, data.meta, member, rank)) : undefined;
  }

  async #applyCommand(room, from, op, args) {
    const { data } = room;
    const role = room.role(from);
    const { key: target, on } = args;
    requireThat(active(data.meta.state), 'conflict', 'This Relay is closed');
    if (op === 'request') {
      requireThat(typeof on === 'boolean', 'invalid_argument', 'Choose whether to request to speak');
      requireThat(role === 'listener', 'conflict', 'Only listeners may request to speak');
      if (on) {
        const rule = data.meta.speakRequests;
        requireThat(rule === 'everyone' || rule === 'following' && this.service.followed(from) ||
          rule === 'invited' && (data.invited.includes(from) || data.members.includes(from)),
        'forbidden', 'The host has restricted speak requests');
        requireThat(data.requests.includes(from) || data.requests.length < MAX_REQUESTS, 'conflict', 'The speak request queue is full');
        if (!data.requests.includes(from)) data.requests.push(from);
      } else data.requests = without(data.requests, from);
      this.#revise(data, 'request');
      return;
    }
    if (op === 'stage') {
      // Off: a speaker or co-host leaves the stage. A co-host who left may come back without asking (this host
      // node remembers it while it runs; a new host after a hand-over does not).
      requireThat(typeof on === 'boolean', 'invalid_argument', 'Choose whether to be on stage');
      room.away ??= new Set();
      if (!on) {
        requireThat(role === 'speaker' || role === 'cohost', 'conflict', 'You are not on stage');
        if (role === 'cohost') {
          if (room.away.size >= 64) room.away.delete(room.away.values().next().value);
          room.away.add(from);
        }
        this.#stage(room, from, 'listener');
        return;
      }
      requireThat(role === 'listener' && room.away.has(from), 'forbidden', 'Request to speak instead');
      this.#stage(room, from, 'cohost');
      room.away.delete(from);
      return;
    }
    if (op === 'mute') {
      requireThat(key(target) && canSpeak(room.role(target)), 'conflict', 'That participant is not on stage');
      requireThat(target === from || manager(role) &&
        (room.role(target) === 'speaker' || role === 'host' && room.role(target) === 'cohost'), 'forbidden', 'You cannot mute that participant');
      if (target === from && data.muted.includes(from)) data.muted = without(data.muted, from);
      else if (!data.muted.includes(target)) data.muted.push(target);
      this.#revise(data, 'roles');
      return;
    }
    requireThat(manager(role), 'forbidden', 'Only the host or a co-host can do this');
    if (op === 'pin') {
      requireThat(ref(args.post) && typeof on === 'boolean', 'invalid_argument', 'Choose a public post and a pin state');
      const post = this.service.getPost(args.post);
      requireThat(!on || post && !post.deleted && (post.channel === PUBLIC || post.channel.startsWith('soc/u/')), 'not_found', 'Unknown public post');
      const pinned = data.pinned.filter(item => item.key !== args.post.key || item.id !== args.post.id);
      if (on) pinned.push(args.post);
      requireThat(pinned.length <= 3, 'conflict', 'You can pin up to three posts');
      data.pinned = pinned;
      this.#revise(data, 'state');
      return;
    }
    requireThat(key(target), 'invalid_argument', 'Choose a participant');
    requireThat(!manager(room.role(target)) || role === 'host' && target !== room.rootKey(),
      'forbidden', 'You cannot manage that participant');
    if (op === 'role') {
      requireThat(['cohost', 'speaker', 'listener'].includes(args.role), 'invalid_argument', 'Choose a stage role');
      requireThat(args.role !== 'cohost' || role === 'host', 'forbidden', 'Only the host can appoint a co-host');
      this.#stage(room, target, args.role);
    } else if (op === 'answer') {
      requireThat(typeof args.accept === 'boolean', 'invalid_argument', 'Choose whether to accept the speak request');
      requireThat(data.requests.includes(target), 'not_found', 'Unknown speak request');
      if (args.accept) this.#stage(room, target, 'speaker');
      else {
        data.requests = without(data.requests, target);
        this.#revise(data, 'request');
      }
    } else if (op === 'remove') {
      requireThat(typeof args.block === 'boolean', 'invalid_argument', 'Choose a block setting');
      await this.#remove(room, target, args.block);
    } else {
      throw new ApiError('invalid_argument', 'Unknown Relay control');
    }
  }

  async #remove(room, target, block, left = false) {
    const old = room.data;
    const privateRelay = room.audience === 'private';
    if (left && !room.isHost) return;
    const wasOnStage = old.cohosts.includes(target) || old.speakers.includes(target);
    if (left && !privateRelay && !wasOnStage && !old.requests.includes(target)) return;
    if (privateRelay && !old.members.includes(target)) return;
    requireThat(left || room.presence.has(target) || old.members.includes(target) || old.invited.includes(target),
      'not_found', 'Unknown Relay participant');
    requireThat(!block || old.blocked.includes(target) || old.blocked.length < MAX_BLOCKS, 'conflict', 'The Relay block list is full');
    const next = structuredClone(old);
    next.memberEpochs = next.memberEpochs.filter((_, index) => next.members[index] !== target);
    for (const name of ['members', 'invited', 'speakers', 'cohosts', 'muted', 'requests']) next[name] = without(next[name], target);
    if (block && !next.blocked.includes(target)) next.blocked.push(target);
    if (privateRelay) {
      await this.#rotate(room, old, next, target, { block, left });
    } else {
      if (!left) {
        this.#send(room, 'eject', { rev: next.meta.rev + 1, epoch: 0, block }, target);
        room.ejected ??= new Map();
        if (room.ejected.size >= MAX_BLOCKS) room.ejected.delete(room.ejected.keys().next().value);
        room.ejected.set(target, this.now());
      }
      room.data = next;
      this.#successor(room);
      this.#revise(next, 'roles');
    }
    this.#forgetPresence(room, target);
  }

  async #rotate(room, old, next, target, { block, left }) {
    requireThat(old.meta.epoch < MAX_EPOCH, 'conflict', 'This Relay has reached its key rotation limit');
    next.meta.epoch = old.meta.epoch + 1;
    next.meta.rev++;
    this.#setKey(next, randomKey());
    this.service.store.transaction(() => {
      this.#deliver(next, without(next.members, this.me), {
        removed: !left || block ? [target] : [], left: left && !block ? [target] : [], replace: true,
      });
      this.#save(next);
    });
    if (room.commandReply) this.#send(room, 'result', {
      id: room.commandReply.id, ok: true, epoch: next.meta.epoch,
    }, room.commandReply.to);
    if (!left) this.#send(room, 'eject', { rev: next.meta.rev, epoch: next.meta.epoch, block }, target);
    this.#send(room, 'rotate', { rev: next.meta.rev, epoch: next.meta.epoch });
    room.data = next;
    this.#successor(room);
    this.#save(next);
    room.awaitingEpoch = true;
    room.emit('roles');
    await this.#moveChannel(room);
    this.#change();
  }

  react({ id, emoji }) {
    const room = this.#room(id);
    requireThat(room.lostRootAt === undefined && !room.awaitingEpoch, 'conflict', 'The Relay is reconnecting');
    requireThat(emojis.includes(emoji), 'invalid_argument', 'Choose a Relay reaction');
    requireThat(this.#limit(room, 'react/' + this.me, 2, 1000), 'rate_limited', 'Two Relay reactions per second');
    requireThat(this.#send(room, 'reaction', { emoji }), 'conflict', 'The Relay could not send the reaction');
    this.#emit(room, 'reaction', { key: this.me, emoji });
    return {};
  }

  reminder({ id, on }) {
    const data = this.#get(id);
    if (on && !this.sql('SELECT 1 FROM rocket_relay_reminders WHERE relay=?').get(id)) {
      requireThat(!terminal(this.#currentState(data)), 'conflict', 'This Relay is closed');
      requireThat(!this.sql('SELECT 1 FROM rocket_relay_reminders LIMIT 1 OFFSET ?').get(MAX_REMINDERS - 1),
        'rate_limited', 'Relay reminder storage is full');
      this.sql('INSERT INTO rocket_relay_reminders(relay) VALUES(?)').run(id);
      this.#fireReminders();
    } else if (!on) this.sql('DELETE FROM rocket_relay_reminders WHERE relay=?').run(id);
    this.#change('feed');
    return { relay: this.view(data) };
  }

  #fireReminders() {
    const now = this.now();
    const reminders = this.sql('SELECT * FROM rocket_relay_reminders').all();
    for (const row of reminders) {
      const data = this.row(row.relay);
      if (!data || data.removed || this.service.blocked(data.meta.origin) || this.service.blocked(data.meta.root)) continue;
      const { meta } = data;
      if (meta.startsAt && row.scheduled_at !== meta.startsAt && ['scheduled', 'live'].includes(meta.state) &&
          Date.parse(meta.startsAt) <= now && Date.parse(meta.startsAt) > now - DAY) {
        this.sql('UPDATE rocket_relay_reminders SET scheduled_at=? WHERE relay=?').run(meta.startsAt, row.relay);
        this.#notify(data, 'relay_reminder', meta.root, 'scheduled/' + meta.startsAt);
      }
      if (!row.live_at && this.#currentState(data) === 'live') {
        this.sql('UPDATE rocket_relay_reminders SET live_at=? WHERE relay=?').run(meta.startedAt, row.relay);
        this.#notify(data, 'relay_reminder', meta.root, 'live');
      }
    }
  }

  #offset(data, at) { return data.meta.startedAt ? Math.max(0, at - Date.parse(data.meta.startedAt)) : 0; }

  #publicComment(data, post) {
    return this.thread.present({ relay: data.meta.id, id: post.id, key: post.key, handle: post.handle, author: post.author, at: post.at,
      authorKind: post.authorKind, text: post.untrustedText, atMs: this.#offset(data, Date.parse(post.at)),
      post: { key: post.key, id: post.id } });
  }

  async comment({ id, text }, caller) {
    const data = this.#get(id);
    requireThat(short(text, 500), 'invalid_argument', 'Enter a Relay comment');
    requireThat(caller.kind === 'owner' || data.meta.allowAgentComments, 'forbidden', 'Agent comments are disabled for this Relay');
    if (caller.kind !== 'owner') this.service.permit(caller, 'replies');
    const live = this.roomFor(id);
    if (data.meta.post && live?.joined && !live.awaitingEpoch && live.lostRootAt === undefined && active(this.#currentState(data))) {
      // In the room, chat goes through the room (the host keeps it for people who join later), not as network
      // replies: those have a network-wide budget of a few posts per ten minutes per person, far too few to chat.
      requireThat(this.#limit(live, 'comment/' + this.me, COMMENT_RATE, 60_000), 'rate_limited', 'Wait a moment before sending another comment');
      const wire = this.thread.author(data, text, caller.kind);
      requireThat(this.#send(live, 'comment', wire), 'conflict', 'The Relay could not send the comment');
      // Rooms before 0.1.32 show room chat only as live comments.
      this.#send(live, 'comment_live', { id: wire.id, text: wire.text, at: wire.at, authorKind: wire.authorKind });
      this.#seenComment(live, this.me, wire.id);
      return { comment: this.#storeComment(data, wire, this.me, live) };
    }
    if (data.meta.post) {
      const { post } = await this.service.publish({ parent: data.meta.post, text, card: false }, caller);
      const comment = this.#publicComment(data, this.service.viewPost(this.service.getPost(post)));
      // The reply reaches feeds through normal sync, which can take minutes for people who do not follow the
      // author. Everyone in the room sees it at once through the room channel.
      const room = this.roomFor(id);
      if (room?.joined && !room.awaitingEpoch && this.#limit(room, 'comment/' + this.me, COMMENT_RATE, 60_000)) {
        this.#send(room, 'comment_live', { id: comment.id, text: comment.text, at: comment.at,
          ...(comment.authorKind && { authorKind: comment.authorKind }) });
      }
      return { comment };
    }
    requireThat(active(this.#currentState(data)), 'conflict', 'Private Relay comments are sent while the room is live');
    const room = this.roomFor(id);
    const wire = this.thread.author(data, text, caller.kind);
    if (room) {
      requireThat(!room.awaitingEpoch && room.lostRootAt === undefined, 'conflict', 'The Relay is reconnecting');
      requireThat(this.#limit(room, 'comment/' + this.me, COMMENT_RATE, 60_000), 'rate_limited', 'Wait a moment before sending another comment');
      requireThat(this.#send(room, 'comment', wire), 'conflict', 'The Relay could not send the comment');
    } else await this.#sendWhileViewing(data, 'comment', wire, wire.id);
    return { comment: this.#storeComment(data, wire, this.me, room) };
  }

  #storeComment(data, wire, from, room, historic = false) {
    const { comment, stored } = this.thread.put(data, from, wire);
    const presented = this.thread.present(comment);
    if (stored && room) {
      if (!historic) {
        this.recordings.event(data, { type: 'comment', comment });
        this.recordings.event(data, { type: 'comment_signed', from, wire });
      }
      this.#emit(room, 'comment', { comment: presented });
    }
    return presented;
  }

  async commentReact({ id, key, comment, emoji, on }, caller) {
    let data = this.#get(id);
    const target = this.thread.target(data, key, comment);
    const rules = data.meta.post && this.service.visibilityRules(this.service.callerId(caller));
    requireThat(this.thread.readable(data, target, this.me) && this.thread.visible(data, target, key, comment, rules),
      'not_found', 'Unknown Relay comment');
    requireThat(this.#limit(this.#commentReactionRate, this.me, 4, 1000), 'rate_limited', 'Four Relay comment reactions per second');
    const at = Math.max(this.now(), this.#lastCommentReaction + 1, this.thread.reactionTime(id, target, this.me, emoji) + 1);
    this.#lastCommentReaction = at;
    const wire = this.thread.authorReaction(data, { key, comment, emoji, on }, at);
    let room = this.roomFor(id);
    if (active(this.#currentState(data, room)) && data.meta.root !== this.me) {
      requireThat(!room?.awaitingEpoch && room?.lostRootAt === undefined, 'conflict', 'The Relay is reconnecting');
      await this.#sendWhileViewing(data, 'comment_react', wire, wire.signature);
      data = this.#get(id);
      room = this.roomFor(id);
    }
    const historic = wire.epoch !== data.meta.epoch;
    const status = this.#storeCommentReaction(data, this.me, wire, room, historic);
    requireThat(status === 'updated' || status === 'unchanged', status, 'The Relay could not store the comment reaction');
    if (room?.isHost && !historic && status === 'updated') this.#send(room, 'comment_reaction', { from: this.me, wire });
    return this.thread.reactionSummary(id, key, comment);
  }

  #storeCommentReaction(data, from, wire, room, historic = false) {
    const status = this.thread.putReaction(data, from, wire, historic);
    if (status === 'updated' && room) {
      if (room.isHost && !historic) this.recordings.event(data, { type: 'comment_reaction', from, wire });
      if (!historic && !this.service.blocked(from)) this.#emitCommentReaction(room, wire);
    }
    return status;
  }

  #emitCommentReaction(room, { key, comment }) {
    if (!this.service.blocked(key)) this.#emit(room, 'comment_reaction', { key, comment,
      ...this.thread.reactionSummary(room.id, key, comment) });
  }

  reactionVisibilityChanged(reactor) {
    const room = this.room;
    if (!room?.joined) return;
    for (const ref of this.thread.reactedComments(room.id, reactor)) this.#emitCommentReaction(room, ref);
  }

  #receiveCommentReact(room, wire, from) {
    const { data } = room;
    if (!this.#limit(room, 'comment-react/' + from, 4, 1000) || !this.thread.validReaction(data, from, wire, false)) return;
    const status = this.#storeCommentReaction(data, from, wire, room);
    if (status === 'updated') this.#send(room, 'comment_reaction', { from, wire });
    // Unknown replies may still be arriving through feed sync. The requester retries until the reply arrives.
    if (status !== 'not_found') this.#send(room, 'comment_reaction_receipt', { id: wire.signature,
      ...(['conflict', 'forbidden'].includes(status) && { error: status }) }, from);
  }

  #receiveCommentReaction(room, body) {
    if (fields(body, ['from', 'wire']) && this.thread.validReaction(room.data, body.from, body.wire, false))
      this.#storeCommentReaction(room.data, body.from, body.wire, room);
  }

  #receiveComment(room, body, from) {
    const { data } = room;
    if (!this.thread.valid(data, from, body, false)) {
      if (room.isHost && body.authorKind === 'agent' && !data.meta.allowAgentComments && eventId(body.id))
        this.#send(room, 'comment_receipt', { id: body.id, error: 'forbidden' }, from);
      return;
    }
    if (!this.thread.stored(room.id, from, body)) {
      if (!this.#seenComment(room, from, body.id) &&
          (!this.#limit(room, 'comment/' + from, COMMENT_RATE, 60_000) || !this.#limit(room, 'comment/all', 64, 1000))) return;
      this.#storeComment(data, body, from, room);
    }
    if (room.isHost && this.#limit(room, 'receipt/' + from, 4, 1000))
      this.#send(room, 'comment_receipt', { id: body.id }, from);
  }

  #receiveCommentPage(room, body) {
    if (!this.thread.validPage(body)) return;
    if (body.reactionCursor !== undefined) {
      if (room.reactionCursor === undefined || room.commentCursor || serial(body.reactionCursor) !== serial(room.reactionCursor)) return;
      const changed = new Map();
      for (const [reactor, wire] of body.reactions) {
        if (this.thread.validReaction(room.data, reactor, wire, true) &&
            this.#storeCommentReaction(room.data, reactor, wire, room, true) === 'updated' && !this.service.blocked(reactor))
          changed.set(wire.key + '/' + wire.comment, wire);
      }
      for (const wire of changed.values()) this.#emitCommentReaction(room, wire);
      room.reactionCursor = body.nextReaction;
      room.commentWants = 0;
      return;
    }
    if (!room.commentCursor || body.next && body.next[0] > room.commentCursor[0]) return;
    for (const [author, wire] of body.comments) {
      if (!this.service.manuallyBlocked(author) && this.thread.valid(room.data, author, wire, true))
        this.#storeComment(room.data, wire, author, room, true);
    }
    room.commentCursor = body.next;
    if (body.reactionHistory) room.reactionCursor = null;
    room.commentWants = 0;
  }

  #resetCommentHistory(room) {
    if ((room.audience === 'private' || room.data.meta.post) && !room.isHost) {
      room.commentCursor = COMMENT_FIRST_PAGE;
      room.reactionCursor = undefined;
      room.commentWants = 0;
    }
  }

  indexRecordedComment(data, event, epoch) {
    if (event.type === 'comment_signed' && event.wire.epoch === epoch) {
      if (this.thread.valid(data, event.from, event.wire, true)) this.thread.put(data, event.from, event.wire);
    } else if (event.type === 'comment' && event.proof?.epoch === epoch) {
      const { id, key, text, at, authorKind } = event.comment;
      const wire = { id, text, at, authorKind, ...event.proof };
      if (this.thread.valid(data, key, wire, true)) this.thread.put(data, key, wire);
    } else if (event.type === 'comment_reaction' && event.wire.epoch === epoch &&
        this.thread.validReaction(data, event.from, event.wire, true)) {
      this.thread.putReaction(data, event.from, event.wire, true);
    }
  }

  /** A public comment announced in the room by its author. The signed reply post follows through feed sync and
   * has the same id, so pages show it once. */
  #receiveLiveComment(room, body, from) {
    const { data } = room;
    if (!fields(body, ['id', 'text', 'at', 'authorKind']) || typeof body.id !== 'string' || !body.id || body.id.length > 128 ||
        !short(body.text, 500) || typeof body.at !== 'string' || !Number.isFinite(Date.parse(body.at)) ||
        body.authorKind !== undefined && !['owner', 'agent'].includes(body.authorKind)) return;
    if (body.authorKind === 'agent' && !data.meta.allowAgentComments) return;
    // Since 0.1.32 the same chat line also comes as a room comment: show it once.
    if (this.#seenComment(room, from, body.id)) return;
    if (!this.#limit(room, 'comment/' + from, COMMENT_RATE, 60_000) || !this.#limit(room, 'comment/all', 64, 1000)) return;
    const at = Math.min(Date.parse(body.at), this.now());
    this.#emit(room, 'comment', { comment: this.thread.present({ relay: data.meta.id, id: body.id, ...this.#person(from),
      ...(body.authorKind && { authorKind: body.authorKind }), at: iso(at), text: body.text,
      atMs: this.#offset(data, at), post: { key: from, id: body.id } }) });
  }

  async #sendWhileViewing(data, type, wire, id) {
    const channel = this.#channel(data);
    let watch = this.#commentWatch.get(channel);
    if (!watch) {
      requireThat(this.#commentWatch.size < COMMENT_WATCH_LIMIT, 'rate_limited', 'Too many Relay comments are in progress');
      watch = { data, channel, audience: data.meta.audience, pending: new Map(), inFlight: 0 };
      this.#commentWatch.set(channel, watch);
      watch.ready = this.roomFor(data.meta.id)?.channel === channel ? true : this.#joinChannel(channel, data);
    }
    requireThat(watch.inFlight < COMMENT_PENDING_LIMIT, 'rate_limited', 'Too many Relay comments are in progress');
    watch.inFlight++;
    try {
      requireThat(await watch.ready, 'conflict', 'No network channel is available for this Relay');
      watch.joined = true;
      requireThat(!this.#closed, 'conflict', 'Rocket is shutting down');
      const sent = await new Promise(resolve => {
        const to = type === 'comment_react' ? watch.data.meta.root : undefined;
        const send = () => this.#send(watch, type, wire, to);
        const finish = error => {
          clearTimeout(timer);
          clearInterval(retry);
          watch.pending.delete(id);
          resolve(error);
        };
        const timer = setTimeout(() => finish('conflict'), COMMENT_WAIT_MS);
        const retry = setInterval(send, 1000).unref();
        watch.pending.set(id, finish);
        send();
      });
      requireThat(!sent, sent, type === 'comment_react' ? 'The Relay host did not accept the comment reaction' :
        sent === 'forbidden' ? 'Agent comments are disabled for this Relay' : 'The Relay host did not receive the comment');
    } finally {
      if (--watch.inFlight === 0 && this.#commentWatch.get(channel) === watch) {
        this.#commentWatch.delete(channel);
        if (this.room?.channel !== channel) await this.#leaveChannel(channel);
      }
    }
  }

  #receiveCommentReceipt(watch, channel, { from, message }) {
    if (from !== watch.data.meta.root) return;
    const packet = this.#packet(watch, channel, message);
    if (packet?.to !== this.me || !['comment_receipt', 'comment_reaction_receipt'].includes(packet.type) ||
        !fields(packet.body, ['id', 'error'])) return;
    watch.pending.get(packet.body.id)?.(['forbidden', 'conflict'].includes(packet.body.error) ? packet.body.error : undefined);
  }

  comments({ id, before, cursor, limit = 20 }, caller) {
    const data = this.#get(id);
    const { post } = data.meta;
    const rules = post && this.service.visibilityRules(this.service.callerId(caller));
    const thread = this.thread;
    const chat = function* () {
      const inclusive = cursor?.source === 'reply' ? '<=' : '<';
      for (const comment of thread.timeline(id, data.memberSince ?? 0, postPosition(before, cursor), inclusive)) {
        yield { comment, ...postCursor(comment), source: 'chat' };
      }
    };
    const service = this.service;
    const replies = post && this.sql(`SELECT ts,key,id FROM posts WHERE parent_key=? AND parent_id=? AND t='reply'
      AND (ts,id,key)<(?,?,?) ORDER BY ts DESC,id DESC,key DESC`)
      .iterate(post.key, post.id, ...postPosition(before, cursor));
    const publicPosts = function* () {
      for (const row of replies) yield { ...row, source: 'reply' };
    };
    const rows = post ? mergeOrdered(chat(), publicPosts(), (a, b) =>
      comparePosition(a, b) || Number(b.source === 'reply') - Number(a.source === 'reply')) : chat();
    const { items: comments, ...page } = readPage(rows, limit, row => {
      if (row.comment) return !rules || !service.filtered({ key: row.key, untrustedText: row.comment.text }, rules) ?
        thread.present(row.comment) : null;
      const reply = service.getPost(row);
      return !service.filtered(reply, rules) && reply.untrustedText ? this.#publicComment(data, service.viewPost(reply)) : null;
    }, ({ ts, id, key, source }) => ({ ts, id, key, source }));
    return { comments, ...page };
  }

  async #lost(room) {
    if (room.isHost || room.awaitingEpoch || !room.joined || terminal(room.data.meta.state)) return;
    const old = room.data;
    const candidate = this.#candidate(room);
    if (candidate?.[0] === this.me && room.epoch < MAX_EPOCH) {
      const next = structuredClone(old);
      const former = next.meta.root;
      next.meta.root = this.me;
      next.meta.terms.push(candidate);
      next.meta.rev++;
      next.meta.state = 'live';
      next.cohosts = without(next.cohosts, this.me);
      next.muted = without(next.muted, former);
      next.next = undefined;
      room.data = next;
      room.receivedHostTip = undefined;
      room.lostRootAt = undefined;
      this.#forgetPresence(room, former);
      this.#successor(room);
      this.#save(next);
      this.#broadcastState(room);
      this.#sendHostTip(room);
      if (room.audience === 'private') await this.#remove(room, former, false, true);
      this.#publish(room.data);
      room.emit('roles');
      this.#emit(room, 'roles', { relayState: this.view(room.data, room) });
      this.#change('feed');
      return;
    }
    // The host may be unreachable only because this node lost its connections: look up the room's peers again
    // (rate-limited by the transport) instead of waiting for the swarm's 10-minute refresh.
    this.transport.reconnect?.();
    if (room.lostRootAt === undefined) {
      room.lostRootAt = this.now();
      room.emit('roles');
      this.#emit(room, 'state', { relayState: this.view(old, room) });
      this.#change('feed');
    } else if (this.now() - room.lostRootAt >= this.timing.reconnect) {
      old.meta = { ...old.meta, state: 'ended', endedAt: iso(this.now()) };
      this.#save(old);
      await this.#leave(room, { announce: false });
      this.#change('feed');
    }
  }

  async tick() {
    const now = this.now();
    const room = this.room;
    if (room?.pendingSync && !room.syncQueued) await this.#applyRoomSync(room);
    if (room?.joined && !room.isHost && room.joinLease && room.joinLease <= Date.now()) await this.#leave(room);
    if (room?.joined) {
      const { data } = room;
      if (room.channelRetryAt && room.channelRetryAt <= now) await this.#moveChannel(room);
      if (!room.awaitingEpoch) {
        if (now - room.lastPresence >= this.timing.presence) this.#presence(room, 'heartbeat');
        if ((room.commentCursor || room.reactionCursor !== undefined) && room.appliedRev && now - (room.lastCommentWant ?? -Infinity) >= 450) {
          room.lastCommentWant = now;
          // A host before 0.1.32 keeps no chat for public rooms: stop asking after a while.
          if (++room.commentWants > 40 && (!room.commentCursor || room.data.meta.post)) {
            room.commentCursor = undefined;
            room.reactionCursor = undefined;
          } else this.#send(room, 'comment_want', room.commentCursor ? { cursor: room.commentCursor, reactionHistory: true } :
            { reactionCursor: room.reactionCursor }, room.rootKey());
        }
        for (const [member, presence] of [...room.presence].sort(comparePresence)) {
          if (member === this.me || now - presence.at < this.timing.missed) continue;
          this.transport.reconnect?.();
          this.#forgetPresence(room, member);
          if (room.isHost && (room.audience === 'private' || data.cohosts.includes(member) || data.speakers.includes(member) || data.requests.includes(member)))
            await this.#remove(room, member, false, true);
        }
        for (const [member, ejected] of room.ejected ?? []) if (now - ejected >= this.timing.missed) room.ejected.delete(member);
        if (room.joined && room.isHost) {
          if (now - (room.lastState ?? -Infinity) >= this.timing.presence) this.#broadcastState(room);
          if (now - (room.lastPublished ?? -Infinity) >= this.timing.publicHeartbeat) this.#publish(room.data);
        } else if (now - room.lastRoot >= this.timing.missed) await this.#lost(room);
      }
    }
    const reminders = this.sql('SELECT 1 FROM rocket_relay_reminders LIMIT 1').get();
    if (reminders) this.#fireReminders();
    if (now - this.#lastPrune >= 60_000) {
      this.#lastPrune = now;
      for (const row of this.sql('SELECT * FROM rocket_relays WHERE delivery_pending=1 LIMIT 8').all()) {
        const candidate = this.#read(row);
        if (candidate?.meta.root === this.me) this.#deliverTerminal(candidate);
      }
      // Kept copies protect their Relay entry. Hosts' unkept archives follow the ordinary retention period.
      const expired = this.sql(`SELECT r.id FROM rocket_relays r LEFT JOIN rocket_relay_recordings c ON c.relay=r.id
        WHERE r.expires<? AND coalesce(c.kept,0)=0 LIMIT 64`).all(now);
      for (const { id } of expired) {
        if (this.room?.id === id) continue;
        this.recordings.prune(id);
        this.sql('DELETE FROM rocket_relays WHERE id=?').run(id);
        this.sql("DELETE FROM rocket_notifications WHERE kind IN ('relay_reminder','relay_invite') AND conversation=?").run(id);
      }
      if (expired.length) this.#change('feed', 'notifications');
    }
    if (now - this.#lastCatalogChange >= 15_000) {
      const previous = Number.isFinite(this.#lastCatalogChange) ? this.#lastCatalogChange : now - 15_000;
      this.#lastCatalogChange = now;
      if (this.sql(`SELECT 1 FROM rocket_relays WHERE state_stale>? AND state_stale<=?
        OR state_stale>? AND state_stale<=? LIMIT 1`).get(previous, now, previous - this.timing.reconnect, now - this.timing.reconnect))
        this.#change('feed');
    }
    this.recordings.tick();
  }

  keep({ id, on }) {
    const data = on ? this.#get(id) : this.#recordData(id);
    requireThat(data.meta.record && data.meta.startedAt, 'conflict', 'The host is not recording this Relay');
    this.recordings.keep(data, on);
    const room = this.roomFor(id);
    if (room) room.keeping = on;
    this.#change();
    return { relay: this.view(data) };
  }

  recordList(args) { return this.recordings.list(args); }
  settings(args) {
    if (args.set?.tip === undefined) return this.recordings.settings(args);
    return this.#run(() => {
      const room = this.room;
      const previous = this.recordings.settings().tip;
      const result = this.recordings.settings(args);
      if (room?.joined && room.isHost && active(room.data.meta.state) &&
          (result.tip?.address !== previous?.address || result.tip?.label !== previous?.label)) {
        this.#sendHostTip(room, result.tip);
        this.#tipChanged(room);
      }
      return result;
    });
  }
  #recordData(id) {
    const data = this.row(id);
    if (data?.removed && this.recordings.retained(id)) return data;
    return this.#get(id);
  }

  recordSource(id) { return this.recordings.source(this.#recordData(id)); }
  recordEvents(id) { return this.recordings.events(this.#recordData(id)); }
  recordItems(id) { return this.recordings.items(this.#recordData(id)); }
  /**
   * Replay entry point for the page's recording socket (the owner's session is checked by the HTTP bridge).
   * Private recordings skip epochs this node holds no key for; the timeline marks those ranges as gaps.
   */
  recordRoom(id) {
    let data;
    try { data = this.#recordData(id); } catch { return null; }
    if (!data?.meta?.record) return null;
    const relays = this;
    const audience = data.meta.audience;
    return {
      id, audience, kind: data.meta.kind,
      mediaKey: epoch => relays.recordMediaKey(id, epoch),
      recordSource: () => audience !== 'private' ? relays.recordSource(id) : (async function* () {
        for await (const item of relays.recordItems(id)) {
          if (item.frame && relays.recordMediaKey(id, item.epoch)) yield item.frame;
        }
      })(),
    };
  }

  recordMediaKey(id, epoch) {
    const encoded = this.#recordData(id).recordKeys?.[epoch]?.media;
    return encoded && Buffer.from(encoded, 'base64url');
  }

  recordingChanged(data) {
    if (!data) return;
    const room = this.roomFor(data.meta.id);
    if (room) this.#emit(room, 'recording', { recording: this.recordings.view(data) });
    this.#change();
  }

  recordingHead(data, summary) {
    data.meta.recording = summary;
    data.meta.rev++;
    this.#save(data);
    const room = this.roomFor(data.meta.id);
    if (room?.isHost) this.#broadcastState(room);
    this.recordingChanged(data);
  }
}
