import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import { active, mediaTypes, relaySubkey } from './relay-wire.js';
import { requireThat } from './shared.js';

const TOKEN_MS = 30_000;
const tokens = new Map();

export function takeJoinToken(token, relays) {
  const grant = tokens.get(token);
  if (!grant || relays && grant.room.relays !== relays) return null;
  tokens.delete(token);
  if (grant.expires <= Date.now() || !grant.room.joined) return null;
  grant.room.joinLease = undefined;
  grant.room.mediaClaimed = true;
  return grant.room;
}

export function issueJoinToken(room) {
  for (const [token, grant] of tokens) {
    if (grant.room === room || grant.expires <= Date.now()) tokens.delete(token);
  }
  while (tokens.size >= 128) tokens.delete(tokens.keys().next().value);
  const token = randomBytes(32).toString('base64url');
  const expires = Date.now() + TOKEN_MS;
  tokens.set(token, { room, expires });
  if (!room.mediaClaimed) room.joinLease = expires;
  return token;
}

export function revokeJoinTokens(room) {
  for (const [token, grant] of tokens) if (grant.room === room) tokens.delete(token);
}

export class RelayRoom extends EventEmitter {
  constructor(relays, data) {
    super();
    this.relays = relays;
    this.data = data;
    this.id = data.meta.id;
    this.me = relays.me;
    this.presence = new Map();
    this.joinOrder = new Map();
    this.reactions = new Map();
    this.media = undefined;
    this.joined = false;
    this.keeping = relays.recordings.retained(this.id);
    this.keepSink = { write: frame => relays.recordings.copyFrame(this, frame) };
    this.lastRoot = relays.now();
  }

  get kind() { return this.data.meta.kind; }
  get audience() { return this.data.meta.audience; }
  get epoch() { return this.data.meta.epoch; }
  get isHost() { return this.rootKey() === this.me; }
  get hostKey() { return this.rootKey(); }
  rootKey() { return this.data.meta.root; }

  role(key) {
    if (this.data.removed && key === this.me || this.data.blocked.includes(key)) return 'none';
    if (this.rootKey() === key) return 'host';
    if (this.data.cohosts.includes(key)) return 'cohost';
    if (this.data.speakers.includes(key)) return 'speaker';
    return this.presence.has(key) || key === this.me && this.joined ? 'listener' : 'none';
  }

  /** Everyone on stage (host, co-hosts, speakers), muted or not: muting the microphone stops only the voice. */
  stage() {
    if (!this.joined || !active(this.data.meta.state) || this.lostRootAt !== undefined || this.awaitingEpoch) return [];
    return [this.rootKey(), ...this.data.cohosts, ...this.data.speakers];
  }

  speakers() {
    if (!this.joined || !active(this.data.meta.state) || this.lostRootAt !== undefined || this.awaitingEpoch) return [];
    return [this.rootKey(), ...this.data.cohosts, ...this.data.speakers].filter(key => !this.data.muted.includes(key));
  }

  mediaKey(epoch = this.epoch) {
    if (!this.joined || this.awaitingEpoch || epoch !== this.epoch || !this.data.secret) return undefined;
    return relaySubkey(Buffer.from(this.data.secret, 'base64url'), 'media');
  }

  sendControl(type, body, options) {
    requireThat(mediaTypes.includes(type), 'invalid_argument', 'Unknown Relay media control');
    return this.relays.sendMedia(this, type, body, options);
  }

  /** G2 can refresh its signed presence without interpreting the rest of the room state. */
  setPresence(media) { return this.relays.setPresence(this, media); }

  get recordSink() { return this.joined && this.isHost ? this.relays.recordings.sink(this.id) : undefined; }
  get copySink() { return this.joined && this.keeping && !this.isHost ? this.keepSink : undefined; }
  recordSource(relayId = this.id) { return this.relays.recordSource(relayId); }
  view() { return this.relays.view(this.data, this); }
  recordEvents(relayId = this.id) { return this.relays.recordEvents(relayId); }
}
