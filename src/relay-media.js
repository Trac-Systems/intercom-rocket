import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { RelayLink, LINK_TIMEOUT, OPEN_TIMEOUT } from './relay-media-link.js';
import { assignTree, maxFanout, startFanout } from './relay-media-tree.js';
import {
  ALL_LAYERS, AUDIO, CAMERA_LAYERS, FULL, HIGH, LAYERS, LEGACY_FRAME_BYTES, LEGACY_LAYERS, LOW, KEY, MAX_FRAME_BYTES,
  MAX_STREAMS, MAX_BATCH, PROTOCOL, SHARE_AUDIO, SHARE_FULL, SHARE_HIGH, SHARE_LOW, SHARE_VIDEO_LAYERS, STREAM_MAP,
  isLegacy, isShare, isVideo, legacyLayers, trackOf, batchContains, channelId, channelProof, checkProof, decodeFrame, encodeFrame, newNoncePrefix, openFrame,
  sealFrame, signBatch, verifyBatch,
} from './relay-media-wire.js';

/** Picture sizes a page can ask for: the largest size its computer keeps up with. */
export const VIEW_TIERS = { full: 3, high: 2, low: 1 };
// ROCKET_MEDIA_DEBUG=1: one stderr line per parent change, lost parent (with the reason) and tree assignment.
const DEBUG = !!process.env.ROCKET_MEDIA_DEBUG;
const short = key => (typeof key === 'string' ? key.slice(0, 8) : String(key));
const debug = (...parts) => { if (DEBUG) console.error(new Date().toISOString().slice(11, 23), 'media', ...parts); };
// Always on, at most 30 lines a minute: a lost parent and its reason, time without a parent, viewers the tree cannot
// place. Rare events that tell why someone saw "Reconnecting" (the AgentHub log keeps them).
let noted = { minute: 0, n: 0 };
const note = (...parts) => {
  const minute = Math.floor(Date.now() / 60_000);
  if (noted.minute !== minute) noted = { minute, n: 0 };
  if (++noted.n <= 30) console.error(new Date().toISOString(), 'relay media', ...parts);
};
const keyPattern = /^[a-f0-9]{64}$/u;
const instancePattern = /^[a-f0-9]{32}$/u;
const relayPattern = /^r_[a-zA-Z0-9_-]{32}$/u;
const PRESENCE_MS = 8500;
const STALE_MS = 35_000;
const FAILURE_MS = 5000;
const CORRUPT_LINK_MS = 60_000;
const EXTENDED_LINK_TIMEOUT = 4000;
// A parent with no ready replacement (often the host itself, the only one there is) is given longer: dropping it
// costs seconds of silence until a new path is up, waiting costs nothing if it was only a slow moment.
const SOLE_LINK_TIMEOUT = 4000;
// Children are let go after this long without a word (their close can be lost with a dropped connection).
const CHILD_TIMEOUT = 6000;
// This node's 50 ms timer came this much late: the computer was busy or asleep. What the links sent meanwhile is
// still unread (timers run before the network is read), so their silence says nothing about them.
const SELF_STALL_MS = 300;
// Frames in a row without a usable proof before a link counts as corrupt (a few seconds of media).
const UNPROVEN_FRAMES = 400;
const MAX_CAMERAS = 8;
const BATCH_MS = 90;
const ASSIGN_BATCH = 5;
const PRIVATE_OVERHEAD = 36;
const MAX_MEMBERS = 1600;
const CHECKPOINT_PROOFS = 24;
const speakerRoles = new Set(['host', 'cohost', 'speaker']);
const isKey = key => typeof key === 'string' && keyPattern.test(key);
const isSpeaker = (room, key) => {
  const keys = room.speakers();
  return keys instanceof Set ? keys.has(key) : keys.includes(key);
};
// Muting the microphone stops only the voice: a muted person's camera, and the host's shared screen or sound, go on.
const onStage = (room, key) => (room.stage?.() ?? room.speakers()).includes(key);
const maySend = (room, key, layer) => layer === AUDIO ? isSpeaker(room, key)
  : isShare(layer) ? room.role(key) === 'host' && onStage(room, key) : onStage(room, key);
const maySendAny = (room, key) => onStage(room, key);
// Shared screen and sound in the recording: 720p, like the cameras.
const RECORDED = new Set([AUDIO, HIGH, SHARE_AUDIO, SHARE_HIGH]);
const SHARE_KBPS = 2000;
const encodeMap = slots => Buffer.from(JSON.stringify(slots));

export function readStreamMap(payload) {
  try {
    const slots = JSON.parse(payload.toString());
    if (Array.isArray(slots) && slots.length <= MAX_STREAMS && slots.every(key => key === null || isKey(key)) &&
        new Set(slots.filter(Boolean)).size === slots.filter(Boolean).length) return slots;
  } catch { /* invalid stream map */ }
  return null;
}

function control(plane, type, value, to) {
  try {
    Promise.resolve(plane.room.sendControl(type, value, to ? { to } : undefined)).catch(plane.log);
  } catch (error) { plane.log(error); }
}

class MediaRoom extends EventEmitter {
  members = new Map();
  edges = new Map();
  edgeRevisions = new Map();
  links = new Map();
  paired = new Map();
  leases = new Set();
  failures = new Map();
  nextDial = new Map();
  seen = new Map();
  progress = new Map();
  slots = [];
  seq = 0;
  mapSeq = 0;
  localVideo = 0;
  viewers = new Map();
  viewerCaps = new Map();
  cameras = new Map();
  batch = [];
  checkpoint = [];
  future = [];
  futureBytes = 0;
  prefix = newNoncePrefix();
  revision = 0;
  relayed = false;
  parent = null;
  recordedSlots = null;

  constructor(media, room) {
    super();
    this.media = media;
    this.room = room;
    this.log = media.log;
    this.private = room.audience === 'private';
    this.fanout = startFanout(room.kind);
    this.onControl = (type, body, from) => this.receiveControl(type, body, from);
    this.onRoles = () => this.updateRoles();
    this.onEpoch = () => this.retryEpoch();
    this.onEnded = event => {
      this.emit('event', { ...event, relay: room.id, type: 'ended' });
      this.close();
    };
    this.onRoomEvent = event => this.emit('event', event);
    this.onLeft = () => this.close();
    room.on('control', this.onControl);
    room.on('roles', this.onRoles);
    room.on('epoch', this.onEpoch);
    room.on('ended', this.onEnded);
    room.on('event', this.onRoomEvent);
    room.on('left', this.onLeft);
    this.timer = setInterval(() => this.tick(), 50).unref();
    this.announceAt = 0;
    this.probeAt = Date.now();
    this.joinedAt = this.probeAt;
    this.rootChanged();
    this.announce({ want: true });
    if (this.root) this.scheduleTree();
  }

  get root() { return this.rootKey === this.room.me; }
  get slot() { return this.slots.indexOf(this.room.me); }

  status() {
    return { state: this.root || this.parent ? 'live' : 'reconnecting',
      peers: [...this.links.values()].filter(link => link.ready).length, relayed: this.relayed };
  }

  hello({ audio, video, share, max }, viewer) {
    const caps = { audio: audio === true, video: video === true, share: share === true };
    this.viewerCaps.set(viewer, caps);
    this.viewers.set(viewer, this.wanted(caps, typeof max === 'string' && Object.hasOwn(VIEW_TIERS, max) ? VIEW_TIERS[max] : 3));
    this.updateViewers();
    this.emitStatus();
  }

  /**
   * A page that knows shared screens wants up to 1080p of everything (the best size each sender has, one size per
   * camera and screen); its node steps down when the link lags. tier: the largest size the page's computer keeps up
   * with (3 = 1080p, 2 = 720p, 1 = 360p); the page lowers it when its decoder falls behind.
   */
  wanted(caps, tier) {
    const video = this.room.kind === 'video' && caps?.video === true;
    if (caps?.share !== true) return video ? (tier >= 2 ? HIGH : LOW) : 0;
    const sizes = tier >= 3 ? FULL | SHARE_FULL : tier === 2 ? HIGH | SHARE_HIGH : LOW | SHARE_LOW;
    return (video ? sizes : 0) | SHARE_AUDIO;
  }

  /** The page asks for smaller pictures (its computer cannot keep up) or larger ones again. */
  viewerSize(viewer, tier) {
    const caps = this.viewerCaps.get(viewer);
    if (!caps || !this.viewers.has(viewer)) return;
    this.viewers.set(viewer, this.wanted(caps, tier));
    this.updateViewers();
  }

  detachViewer(viewer) {
    this.viewers.delete(viewer);
    this.viewerCaps.delete(viewer);
    this.updateViewers();
  }

  updateViewers() {
    this.localVideo = [...this.viewers.values()].reduce((layers, wanted) => layers | wanted, 0);
    this.updateSubscription();
  }

  emitStatus() {
    const status = this.status();
    const fingerprint = JSON.stringify(status);
    if (fingerprint === this.lastStatus) return;
    this.lastStatus = fingerprint;
    this.emit('status', status);
  }

  announce(extra = {}, to) {
    const { room, media } = this;
    const value = { swarmKey: media.swarmKey, fanout: this.fanout, relayed: this.relayed,
      upKbps: this.observedKbps ?? 0, uploadLimited: this.uploadLimited === true, natOpen: !this.relayed,
      instance: this.prefix.toString('hex'), caps: { protocol: 1, audio: true, video: room.kind === 'video',
        ...(media.layers && { layers: ALL_LAYERS }) } };
    this.members.set(room.me, { ...value, at: Date.now() });
    if (!to) {
      const now = Date.now();
      const awaitingAssignment = !this.root && extra.want && now - this.joinedAt < 5000;
      this.announceAt = now + (awaitingAssignment ? 800 + Math.random() * 500 : PRESENCE_MS + Math.random() * 8000);
    }
    control(this, 'media_hello', { media: value, ...extra }, to);
  }

  rootChanged() {
    const next = this.room.rootKey();
    if (this.rootKey === next) return false;
    this.rootKey = next;
    if (this.root) this.relayed = false;
    this.edges.clear();
    this.progress.clear();
    this.edgeRevisions.clear();
    this.revision = 0;
    this.parent = null;
    this.failedParent = null;
    this.failures.clear();
    this.recordedSlots = null;
    this.slotsReceived = false;
    return true;
  }

  updateRoles(rootChanged = this.rootChanged()) {
    if (rootChanged) this.announce({ want: true });
    if (this.root) this.scheduleTree();
    this.sync();
    this.emit('event', { relay: this.room.id, type: 'roles' });
  }

  receiveControl(type, body, from) {
    if (this.closed || !body || !isKey(from) || from === this.room.me) return;
    const role = this.room.role(from);
    if (!role || role === 'none') return;
    if (type === 'media_hello') {
      const { media, failed, want } = body;
      const own = this.edges.get(this.room.me);
      if (!this.root && this.room.role(this.room.me) !== 'cohost' && !speakerRoles.has(role) &&
          from !== own?.parent && from !== own?.standby && !this.edges.has(from)) return;
      if (!media || !isKey(media.swarmKey) || media.swarmKey === this.media.swarmKey || typeof media.instance !== 'string' || !instancePattern.test(media.instance) ||
          !this.members.has(from) && this.members.size >= MAX_MEMBERS) return;
      const before = this.members.get(from);
      const next = { swarmKey: media.swarmKey, upKbps: Number.isFinite(media.upKbps) && media.upKbps > 0
        ? Math.min(media.upKbps, 1_000_000) : 0, fanout: Number.isInteger(media.fanout) ? media.fanout : undefined,
      instance: media.instance, uploadLimited: media.uploadLimited !== false, relayed: media.relayed === true, weak: media.weak === true,
      layers: Number.isInteger(media.caps?.layers) && (media.caps.layers & ~LEGACY_LAYERS) !== 0, at: Date.now() };
      if (before?.instance && before.instance !== next.instance) {
        this.resetTrack(from);
        this.progress.delete(from);
        for (const link of this.links.values()) link.proofs.delete(this.slots.indexOf(from));
      }
      this.members.set(from, next);
      if (before?.instance !== next.instance && want === true && speakerRoles.has(this.room.role(this.room.me))) this.announce({}, from);
      if (this.root) {
        const edge = this.edges.get(from);
        if (isKey(failed) && (edge?.parent === failed || edge?.standby === failed)) {
          const ttl = body.integrity === true ? CORRUPT_LINK_MS : FAILURE_MS;
          this.failures.set(from, { key: failed, until: Date.now() + ttl, integrity: body.integrity === true });
        }
        if (want === true && edge && (!before || Date.now() - (before.resend ?? 0) > 500)) {
          next.resend = Date.now();
          for (const recipient of [from, edge.parent, edge.standby]) {
            if (recipient && recipient !== this.room.me) this.sendEdge(from, edge, recipient);
          }
          this.sendSlots(from);
        }
        next.resend ??= before?.resend;
        if (!before || next.swarmKey !== before.swarmKey || next.relayed !== before.relayed ||
            next.fanout !== before.fanout ||
            (next.uploadLimited || before.uploadLimited) && next.upKbps !== before.upKbps ||
            next.uploadLimited !== before.uploadLimited || next.weak !== before.weak || next.layers !== before.layers ||
            failed) this.scheduleTree();
      }
      this.sync();
    } else if (type === 'media_assign' && from === this.rootKey) {
      if (Array.isArray(body.edges) && body.edges.length <= ASSIGN_BATCH) {
        for (const edge of body.edges) if (edge) this.receiveAssignment({ ...edge, revision: body.revision });
      } else this.receiveAssignment(body);
    } else if (type === 'media_keyreq' && speakerRoles.has(this.room.role(this.room.me))) {
      if (body.key && body.key !== this.room.me) return;
      this.requestLocalKey();
    } else if (type === 'media_sig' && !this.private && onStage(this.room, from)) {
      this.verifyCheckpoint(from, body);
    }
  }

  resetTrack(key) {
    const slot = this.slots.indexOf(key);
    for (const layer of LAYERS) this.seen.delete(trackOf({ stream: slot, layer }));
  }

  scheduleTree() {
    this.treeTimer ??= setTimeout(() => {
      this.treeTimer = null;
      if (!this.closed && this.root) this.rebuild();
    }, 40).unref();
  }

  rebuild() {
    const now = Date.now();
    const members = new Map();
    const failed = new Map();
    const refused = new Set();
    for (const [key, member] of this.members) {
      const role = this.room.role(key);
      if (!role || role === 'none' || now - member.at > STALE_MS) continue;
      members.set(key, { ...member, direct: speakerRoles.has(role) });
      const failure = this.failures.get(key);
      if (failure?.until > now) failed.set(key, failure.key);
      if (failure?.until > now && failure.integrity) refused.add(key);
    }
    const slots = this.slots.map(key => key && speakerRoles.has(this.room.role(key)) ? key : null);
    // The host keeps a stream while muted: a shared screen or sound goes on.
    // Everyone on stage keeps a stream while muted: their camera, and the host's share, go on.
    for (const key of new Set(this.room.stage?.() ?? this.room.speakers())) {
      if (slots.includes(key) || !isKey(key)) continue;
      const hole = slots.indexOf(null);
      if (hole !== -1) slots[hole] = key;
      else if (slots.length < MAX_STREAMS) slots.push(key);
    }
    if (this.setSlots(slots) || !this.slotsReceived) this.sendSlots();
    const activeSpeakers = Math.max(1, [...this.room.speakers()].length);
    const sharing = Date.now() - (this.shareAt ?? -Infinity) < 5000 ? (this.room.kind === 'video' ? SHARE_KBPS : 0) + 128 : 0;
    const streamKbps = (this.room.kind === 'video' ? Math.min(activeSpeakers, 8) * 1600 + activeSpeakers * 32 : activeSpeakers * 32) + sharing;
    const edges = assignTree({ root: this.room.me, members, previous: this.edges, failed, refused, kind: this.room.kind, streamKbps });
    const homeless = [...members.keys()].filter(key => key !== this.room.me && !edges.get(key)?.parent);
    if (homeless.length && homeless.join() !== this.homeless) note('no parent for', homeless.map(short).join(','), 'stream', streamKbps, 'kbps');
    this.homeless = homeless.join();
    const old = this.edges;
    this.edges = edges;
    const changes = [];
    for (const [key, edge] of edges) {
      const before = old.get(key);
      if (before?.parent !== edge.parent || before?.standby !== edge.standby) changes.push(this.edgeMessage(key, edge));
    }
    for (const key of old.keys()) {
      if (!edges.has(key)) changes.push(this.edgeMessage(key, { parent: null, standby: null }));
    }
    for (let i = 0; i < changes.length; i += ASSIGN_BATCH) {
      control(this, 'media_assign', { edges: changes.slice(i, i + ASSIGN_BATCH), revision: ++this.revision });
    }
    this.sync();
  }

  edgeMessage(key, edge) {
    const peers = [key, edge.parent, edge.standby].filter(Boolean).map(peer => [peer, this.members.get(peer)?.swarmKey]);
    return { key, ...edge, peers };
  }

  sendEdge(key, edge, to) {
    control(this, 'media_assign', { ...this.edgeMessage(key, edge), revision: ++this.revision }, to);
  }

  sendSlots(to) {
    this.slotsReceived = true;
    control(this, 'media_assign', { streams: this.slots, revision: ++this.revision }, to);
  }

  setSlots(slots) {
    if (JSON.stringify(this.slots) === JSON.stringify(slots)) return false;
    this.flushBatch();
    for (let slot = 0; slot < MAX_STREAMS; slot++) {
      if (slots[slot] === this.slots[slot]) continue;
      for (const layer of LAYERS) this.seen.delete(trackOf({ stream: slot, layer }));
      this.cameras.delete(slot);
      for (const link of this.links.values()) link.proofs.delete(slot);
    }
    this.slots = slots;
    for (const key of this.progress.keys()) if (!slots.includes(key)) this.progress.delete(key);
    this.emit('event', this.streamEvent());
    return true;
  }

  streamEvent() {
    return { relay: this.room.id, type: 'state', media: { streams: this.slots, localStream: this.slot } };
  }

  receiveAssignment(body) {
    const { revision, key, parent, standby, streams } = body;
    if (!Number.isSafeInteger(revision) || revision <= 0) return;
    if (Array.isArray(streams)) {
      if (revision <= (this.slotsRevision ?? 0) && this.slotsReceived || streams.length > MAX_STREAMS) return;
      const slots = readStreamMap(encodeMap(streams));
      if (!slots) return;
      this.slotsRevision = revision;
      this.slotsReceived = true;
      this.setSlots(slots);
      return;
    }
    if (!isKey(key) || parent !== null && !isKey(parent) || standby !== null && !isKey(standby) ||
        parent === key || standby === key || parent && parent === standby) return;
    if ((this.edgeRevisions.get(key) ?? 0) >= revision) return;
    this.edgeRevisions.delete(key);
    if (this.edgeRevisions.size >= MAX_MEMBERS) this.edgeRevisions.delete(this.edgeRevisions.keys().next().value);
    this.edgeRevisions.set(key, revision);
    const before = this.edges.get(key);
    const me = this.room.me;
    const relevant = key === me || parent === me || standby === me;
    if (!relevant && !before || relevant && !before && this.edges.size >= MAX_MEMBERS) return;
    const now = Date.now();
    if (relevant && Array.isArray(body.peers) && body.peers.length <= 3) {
      for (const pair of body.peers) {
        if (!Array.isArray(pair) || pair.length !== 2) continue;
        const [peer, swarmKey] = pair;
        if (isKey(peer) && isKey(swarmKey) && [key, parent, standby].includes(peer) &&
            !this.members.has(peer) && this.members.size < MAX_MEMBERS) {
          this.members.set(peer, { swarmKey, at: now });
        }
      }
    }
    if (key === me) debug('assigned', 'parent', short(parent), 'standby', short(standby), 'rev', revision);
    if (relevant) this.edges.set(key, { parent, standby, assignedAt: now });
    else this.edges.delete(key);
    if (key === me && before?.parent !== parent) this.failedParent = null;
    this.sync();
  }

  connect(stream) {
    if (this.closed || !stream.userData?.isProtomux || !stream.remotePublicKey) return;
    const old = this.paired.get(stream);
    const key = this.private ? this.room.mediaKey() : null;
    if (this.private && !Buffer.isBuffer(key)) return;
    const id = channelId(this.room.id, key);
    if (!old?.equals(id)) {
      if (old) stream.userData.unpair({ protocol: PROTOCOL, id: old });
      stream.userData.pair({ protocol: PROTOCOL, id }, () => this.openLink(stream, id, key, true));
      this.paired.set(stream, id);
    }
    const keyHex = stream.remotePublicKey.toString('hex');
    const edge = this.edges.get(this.room.me);
    if ([edge?.parent, edge?.standby].some(peer => this.members.get(peer)?.swarmKey === keyHex) &&
        Date.now() >= (this.nextDial.get(keyHex) ?? 0)) this.openLink(stream, id, key);
  }

  openLink(stream, id, key, remote = false) {
    const remoteSwarm = stream.remotePublicKey.toString('hex');
    const me = this.room.me;
    const ownEdge = this.edges.get(me);
    let peer = [ownEdge?.parent, ownEdge?.standby].find(who => this.members.get(who)?.swarmKey === remoteSwarm);
    if (!peer) {
      for (const [child, edge] of this.edges) {
        if ((edge.parent === me || edge.standby === me) && this.members.get(child)?.swarmKey === remoteSwarm) {
          peer = child;
          break;
        }
      }
    }
    if (!peer || this.room.role(peer) === 'none') return;
    const existing = this.links.get(peer);
    if (existing) {
      // The peer opened a new channel: it gave up on the old one (its close can be lost with a dropped connection).
      if (!remote) return;
      this.links.delete(peer);
      existing.close();
      if (this.parent === peer) this.selectParent();
    }
    const epoch = this.room.epoch;
    const proof = key ? Buffer.alloc(36) : Buffer.alloc(0);
    if (key) {
      proof.writeUInt32LE(epoch);
      channelProof(this.room.id, epoch, key, this.media.swarmKey, remoteSwarm).copy(proof, 4);
    }
    const link = new RelayLink({
      mux: stream.userData, id, handshake: proof, layers: this.media.layers,
      verify: actual => key ? actual?.length === 36 && actual.readUInt32LE() === epoch &&
        checkProof(actual.subarray(4), channelProof(this.room.id, epoch, key, remoteSwarm, this.media.swarmKey)) : actual?.length === 0,
      open: connected => {
        // A new link is a new chance: the parent that failed before (a timeout) may be the only one there is.
        if (this.failedParent === peer) this.failedParent = null;
        connected.relayed = this.media.transport.isRelayed?.(stream) ?? false;
        if (speakerRoles.has(this.room.role(me)) && ownEdge?.parent === peer) connected.queue.setLayer(this.uploadLayers(connected));
        this.selectParent();
        this.emitStatus();
      },
      close: disconnected => {
        if (this.links.get(peer) !== disconnected) return;
        this.links.delete(peer);
        this.nextDial.set(remoteSwarm, Date.now() + 350);
        debug('link closed', short(peer), 'parent', this.parent === peer);
        if (this.parent === peer) this.loseParent(peer, false, 'link closed');
        this.emitStatus();
      },
      message: (type, wire) => this.receiveLink(peer, type, wire),
      keyframe: () => { this.updateSubscription(); this.requestKey(); },
    });
    if (!link.channel) return;
    link.swarmKey = remoteSwarm;
    link.stream = stream;
    this.links.set(peer, link);
  }

  sync() {
    const me = this.room.me;
    const edge = this.edges.get(me);
    const upstream = new Set([edge?.parent, edge?.standby].filter(Boolean));
    const needed = new Set(upstream);
    for (const [child, assignment] of this.edges) {
      if (assignment.parent === me || assignment.standby === me) needed.add(child);
    }
    const now = Date.now();
    for (const [key, link] of this.links) {
      // A link whose other side never answered the open is retried, so a lost open cannot leave the room
      // reconnecting for good.
      const stuck = !link.ready && now - link.createdAt > OPEN_TIMEOUT;
      if (!stuck && needed.has(key) && this.members.get(key)?.swarmKey === link.swarmKey && this.room.role(key) !== 'none') continue;
      this.links.delete(key);
      if (stuck) this.nextDial.set(link.swarmKey, now + 350);
      link.close();
    }
    const leases = new Set([...upstream].map(key => this.members.get(key)?.swarmKey).filter(Boolean));
    for (const key of this.leases) if (!leases.has(key)) this.media.release(key);
    for (const key of leases) if (!this.leases.has(key)) this.media.acquire(key);
    this.leases = leases;
    for (const stream of this.media.swarm?.connections ?? []) this.connect(stream);
    this.selectParent();
  }

  selectParent() {
    const edge = this.edges.get(this.room.me);
    const before = this.parent;
    this.parent = [edge?.parent, edge?.standby].find(key => key && key !== this.failedParent && this.links.get(key)?.ready) ?? null;
    if (before !== this.parent) {
      debug('parent', short(before), '->', short(this.parent), 'edge', short(edge?.parent), short(edge?.standby),
        'ready', [edge?.parent, edge?.standby].map(key => !!this.links.get(key)?.ready).join('/'), 'failed', short(this.failedParent));
      if (!this.parent && before) this.orphanAt = Date.now();
      if (this.parent && this.orphanAt) {
        note('parent', short(this.parent), 'after', Date.now() - this.orphanAt, 'ms without one');
        this.orphanAt = undefined;
      }
      this.links.get(before)?.subscribe(false, 0);
      this.subscription = undefined;
      this.updateSubscription();
      const relayed = this.parent ? this.links.get(this.parent).relayed : this.relayed;
      if (relayed !== this.relayed) {
        this.relayed = relayed;
        this.announce();
      }
      this.requestKey();
    }
    this.emitStatus();
  }

  loseParent(peer, integrity = false, reason = integrity ? 'integrity' : 'lost') {
    note('lost parent', short(peer), reason);
    this.failedParent = peer;
    this.selectParent();
    this.announce({ failed: peer, integrity, want: true });
  }

  updateSubscription() {
    const link = this.links.get(this.parent);
    if (!link?.ready) return;
    let layer = this.localVideo;
    for (const [key, child] of this.links) if (child.active && key !== this.parent) layer |= child.queue.layer;
    if (!link.extended) layer = legacyLayers(layer);
    if (layer === this.subscription) return;
    this.subscription = layer;
    link.subscribe(true, layer);
  }

  receiveLink(peer, type, wire) {
    const link = this.links.get(peer);
    if (!link?.ready || this.room.role(peer) === 'none') return;
    const child = this.edges.get(peer);
    const downstream = child?.parent === this.room.me || child?.standby === this.room.me;
    const directs = this.root && downstream && speakerRoles.has(this.room.role(peer));
    // A direct speaker can upload whether or not its browser is receiving.
    if (type === 'layers') {
      // The other side knows the newer layers: ask the parent again with them, upload them to it.
      if (peer === this.parent) {
        this.subscription = undefined;
        this.updateSubscription();
      }
      if (link.queue.preferred === LEGACY_LAYERS && speakerRoles.has(this.room.role(this.room.me)) &&
          this.edges.get(this.room.me)?.parent === peer) link.queue.setLayer(this.uploadLayers(link));
      return;
    }
    if (type === 'subscribe') {
      if (!downstream) return;
      const active = wire[0] === 1;
      if (active && !link.active && !directs) {
        const children = [...this.links].filter(([key, child]) =>
          child.active && !(this.root && speakerRoles.has(this.room.role(key))));
        if (this.relayed || children.length >= this.fanout) return link.close();
      }
      const activated = !link.active && active;
      link.active = active;
      link.queue.setLayer(wire[1]);
      if (activated) link.queue.resetVideo();
      this.updateSubscription();
      return;
    }
    if (!directs && peer !== this.parent) return;
    if (type === 'proof') {
      if (this.private) return;
      const key = this.slots[wire[0]];
      const instance = this.members.get(key)?.instance;
      if (!key || !instance || directs && key !== peer || !maySendAny(this.room, key)) {
        // Remember it: the frames this proof covers will look unproven, not forged.
        link.skippedProofAt = Date.now();
        return;
      }
      const batch = verifyBatch(this.room.id + '/' + instance, wire, Buffer.from(key, 'hex'));
      if (!batch) return this.badLink(peer, link, 'no batch (private)');
      // Keep a few recent batches: voice can be forwarded ahead of older queued video from the same speaker.
      const recent = (link.proofs.get(batch.stream) ?? []).filter(old => old.seq !== batch.seq).slice(-3);
      link.proofs.set(batch.stream, [...recent, batch]);
      if (!this.progress.has(key)) {
        if (this.progress.size >= MAX_STREAMS) return;
        this.progress.set(key, new Map());
      }
      const progress = this.progress.get(key);
      progress.set(batch.seq, wire);
      if (progress.size > CHECKPOINT_PROOFS) progress.delete(progress.keys().next().value);
      return;
    }
    const frame = decodeFrame(wire);
    if (!frame || frame.stream === STREAM_MAP || isVideo(frame.layer) && this.room.kind !== 'video') return;
    const source = this.slots[frame.stream];
    if (!source || !maySend(this.room, source, frame.layer) || directs && source !== peer) return;
    const track = trackOf(frame);
    if (frame.seq <= (this.seen.get(track) ?? -1)) return;
    const proofs = link.proofs.get(frame.stream);
    const batch = proofs?.findLast(candidate => batchContains(candidate, wire, frame));
    if (!this.private && !batch) {
      // A frame can come before its proof is usable: the proof arrived before this node knew the sender's instance
      // (its presence travels separately and can be a moment late on a real network), or newer proofs replaced it.
      // Such a frame is not passed on, and the link stays. A frame that a kept proof should cover but does not
      // match is forged: that parent is dropped at once. (Punishing every unproven frame locked new viewers of a
      // shared screen out for a minute.)
      // A frame newer than every kept proof is forged, unless this node just skipped a proof on this link (it did not
      // know the sender's instance yet): then it is only unproven (12-09: that banned the host for a minute).
      const covered = proofs?.some(candidate => frame.seq >= candidate.seq && frame.seq < candidate.seq + candidate.count);
      const newer = proofs?.length && frame.seq >= Math.max(...proofs.map(candidate => candidate.seq + candidate.count));
      const skipped = Date.now() - (link.skippedProofAt ?? -Infinity) < 10_000;
      if (covered || newer && !skipped) return this.badLink(peer, link, covered ? 'frame outside its batch' : 'frame newer than proofs');
      // Never played or passed on; a parent that keeps sending them is given up like a silent one (no ban).
      if (++link.unproven > UNPROVEN_FRAMES) return this.badLink(peer, link, 'too many unproven', false);
      return;
    }
    link.unproven = 0;
    const plain = this.private ? openFrame(wire, frame, epoch => this.room.mediaKey(epoch)) : wire;
    if (!plain) {
      // A frame from an unavailable epoch may precede the sealed epoch update.
      const epoch = frame.payload.length >= 4 ? frame.payload.readUInt32LE() : -1;
      if (epoch === this.room.epoch + 1) {
        if (this.futureBytes + wire.length <= 512 * 1024) {
          this.future.push({ peer, wire, at: Date.now() });
          this.futureBytes += wire.length;
        }
        return;
      }
      if (epoch >= 0 && !this.room.mediaKey(epoch)) return;
      return this.badLink(peer, link, 'private frame did not open');
    }
    this.seen.set(track, frame.seq);
    this.distribute({ frame, wire, proof: batch?.proof }, plain, peer);
  }

  retryEpoch() {
    this.sync();
    const waiting = this.future.splice(0);
    this.futureBytes = 0;
    for (const { peer, wire, at } of waiting) {
      if (Date.now() - at <= 500) this.receiveLink(peer, 'frame', wire);
    }
  }

  badLink(peer, link, reason = 'bad', integrity = true) {
    note('refused link', short(peer), reason, this.parent === peer ? '(parent)' : '(child)');
    if (this.parent === peer) this.loseParent(peer, integrity, reason);
    link.close();
  }

  publish(wire) {
    const frame = decodeFrame(wire);
    if (!frame || frame.stream !== this.slot || this.slot === -1 ||
        !maySend(this.room, this.room.me, frame.layer) ||
        isVideo(frame.layer) && this.room.kind !== 'video' || this.seq > 0xffffffff ||
        this.private && wire.length + PRIVATE_OVERHEAD > (isLegacy(frame.layer) ? LEGACY_FRAME_BYTES : MAX_FRAME_BYTES)) return false;
    const now = Date.now();
    if (this.acceptSecond !== Math.floor(now / 1000)) {
      this.acceptSecond = Math.floor(now / 1000);
      this.accepted = 0;
      this.acceptedBytes = 0;
    }
    // Voice and camera, plus the host's shared screen (three layers up to 1080p) and sound.
    if (++this.accepted > 400 || (this.acceptedBytes += wire.length) > 3 * 1024 * 1024) return false;
    // The browser is on this node. Keep a malformed timestamp from shifting the recording timeline.
    if (Math.abs(((now >>> 0) - frame.tsMs) | 0) > 2500) frame.tsMs = now >>> 0;
    frame.seq = this.seq++;
    if (frame.layer & CAMERA_LAYERS) this.mediaSeen('camera', now);
    else if (frame.layer & SHARE_VIDEO_LAYERS) this.mediaSeen('screen', now);
    else if (frame.layer === SHARE_AUDIO) this.mediaSeen('sound', now);
    const plain = encodeFrame(frame);
    if (this.private) {
      const key = this.room.mediaKey();
      if (!key) return false;
      const sealed = sealFrame(plain, frame, this.room.epoch, key, this.prefix);
      this.sendPublished({ frame, wire: sealed }, plain);
    } else {
      this.batch.push({ frame, wire: plain });
      if (this.batch.length >= MAX_BATCH) this.flushBatch();
      else this.batchTimer ??= setTimeout(() => this.flushBatch(), BATCH_MS).unref();
    }
    return true;
  }

  /** Tell the room (signed presence) whether this node's camera and shared screen or sound are sending, so other
   * pages show the video tile and the shared screen. */
  mediaSeen(what, now) {
    this.sendingAt = { ...this.sendingAt, [what]: now };
    this.updateSending(now);
    this.cameraTimer ??= setInterval(() => this.updateSending(Date.now()), 1000).unref();
  }

  updateSending(now) {
    const recent = what => now - (this.sendingAt?.[what] ?? -Infinity) <= 2500;
    const camera = recent('camera');
    const share = recent('screen') ? 'screen' : recent('sound') ? 'sound' : null;
    if (camera === !!this.cameraOn && share === (this.shareOn ?? null)) return;
    this.cameraOn = camera;
    this.shareOn = share;
    if (!camera && !share) { clearInterval(this.cameraTimer); this.cameraTimer = undefined; }
    const media = { ...(this.room.media ?? {}), camera };
    if (share) media.share = share;
    else delete media.share;
    try { this.room.setPresence?.(media); } catch (error) { this.media.log(error); }
  }

  flushBatch() {
    clearTimeout(this.batchTimer);
    this.batchTimer = null;
    if (!this.batch.length) return;
    const entries = this.batch.splice(0);
    const proof = signBatch(this.room.id + '/' + this.prefix.toString('hex'), entries,
      bytes => this.media.transport.sign(bytes));
    this.checkpoint.push(proof);
    for (const entry of entries) this.sendPublished({ ...entry, proof }, entry.wire);
    if (this.checkpoint.length === CHECKPOINT_PROOFS) this.flushCheckpoint(Date.now());
  }

  sendPublished(entry, plain) {
    if (!maySend(this.room, this.room.me, entry.frame.layer) || this.slots[entry.frame.stream] !== this.room.me) return;
    if (this.root) this.distribute(entry, plain);
    else this.enqueue(this.links.get(this.parent), entry);
  }

  /** A speaker uploads every layer it makes; only the first ones to a parent that does not know the newer layers. */
  uploadLayers(link) { return link.extended ? ALL_LAYERS : LEGACY_LAYERS; }

  enqueue(link, entry) {
    if (!link?.ready) return;
    if (this.parent && link === this.links.get(this.parent) && link.queue.preferred !== this.uploadLayers(link)) {
      link.queue.setLayer(this.uploadLayers(link));
    }
    link.queue.push(entry, Date.now());
    link.pump();
  }

  distribute(entry, plain, peer) {
    if (this.root && entry.frame.layer & CAMERA_LAYERS && !this.acceptCamera(entry.frame.stream)) return;
    if (this.root && isShare(entry.frame.layer) && entry.frame.layer !== SHARE_AUDIO) this.shareAt = Date.now();
    if (peer && this.slots[entry.frame.stream] !== this.room.me) this.emit('frame', plain);
    if (this.root || !this.relayed) {
      for (const [key, link] of this.links) {
        if (link.active && key !== this.parent && (this.root || key !== peer)) this.enqueue(link, entry);
      }
    }
    if (!this.root || !this.room.recordSink || !RECORDED.has(entry.frame.layer)) return;
    this.record(entry);
  }

  acceptCamera(stream) {
    const now = Date.now();
    if (!this.cameras.has(stream)) {
      for (const [slot, at] of this.cameras) if (now - at > 2400) this.cameras.delete(slot);
      if (this.cameras.size >= MAX_CAMERAS) return false;
    }
    this.cameras.set(stream, now);
    return true;
  }

  record(entry) {
    const sink = this.room.recordSink;
    if (this.recordedSlots !== this.slots || this.recordedSink !== sink) {
      const frame = { stream: STREAM_MAP, layer: STREAM_MAP, seq: this.mapSeq++, tsMs: entry.frame.tsMs, payload: encodeMap(this.slots) };
      let map = encodeFrame(frame);
      if (this.private) {
        const key = this.room.mediaKey();
        if (!key) return;
        map = sealFrame(map, frame, this.room.epoch, key, this.prefix);
      }
      this.writeRecording(sink, map);
      this.recordedSlots = this.slots;
      this.recordedSink = sink;
    }
    this.writeRecording(sink, entry.wire);
  }

  writeRecording(sink, wire) {
    try {
      Promise.resolve(sink.write(wire)).catch(this.log);
    } catch (error) { this.log(error); }
  }

  requestLocalKey() {
    const now = Date.now();
    if (now - (this.lastLocalKey ?? 0) < 400) return;
    this.lastLocalKey = now;
    this.emit('keyreq');
  }

  requestKey() {
    if (this.room.kind !== 'video' || Date.now() - (this.lastKey ?? 0) < 500) return;
    this.lastKey = Date.now();
    this.requestLocalKey();
    control(this, 'media_keyreq', {});
  }

  verifyCheckpoint(from, body) {
    const { first, last, count, hash } = body;
    const progress = this.progress.get(from);
    if (!progress?.has(first) || !progress.has(last) || !Number.isInteger(count) || count < 1 || count > CHECKPOINT_PROOFS ||
        !/^[a-f0-9]{64}$/u.test(hash)) return;
    const proofs = [...progress].filter(([seq]) => first <= seq && seq <= last).sort((a, b) => a[0] - b[0]);
    if (proofs.length !== count) return;
    if (createHash('sha256').update(Buffer.concat(proofs.map(([, proof]) => proof))).digest('hex') !== hash) {
      const link = this.links.get(this.parent);
      if (link) this.badLink(this.parent, link, 'checkpoint hash');
    }
  }

  flushCheckpoint(now) {
    if (!this.checkpoint.length) return;
    this.checkpointAt = now + 1000;
    const proofs = this.checkpoint.splice(0);
    control(this, 'media_sig', { first: proofs[0].readUInt32LE(1), last: proofs.at(-1).readUInt32LE(1),
      count: proofs.length, hash: createHash('sha256').update(Buffer.concat(proofs)).digest('hex') });
  }

  tick(now = Date.now()) {
    if (this.closed) return;
    const edge = this.edges.get(this.room.me);
    while (this.future.length && now - this.future[0].at > 500) this.futureBytes -= this.future.shift().wire.length;
    if (now >= this.announceAt) {
      const want = !this.root && (!this.links.get(edge?.parent)?.ready || !this.slotsReceived);
      this.announce({ want });
    }
    if (now >= (this.checkpointAt ?? 0)) this.flushCheckpoint(now);
    if (this.lastTick !== undefined && now - this.lastTick > SELF_STALL_MS) {
      note('this computer paused', now - this.lastTick, 'ms: links get a fresh timeout');
      for (const link of this.links.values()) link.lastHeard = Math.max(link.lastHeard, now);
    }
    this.lastTick = now;
    const upstream = this.links.get(this.parent);
    // A link that carries 1080p or a shared screen can bring a key frame (up to 512 KiB) that takes a home connection
    // more than a second; the parent's pings wait behind it. Give such a link longer before it counts as gone.
    const big = upstream?.extended && (this.subscription & (FULL | SHARE_VIDEO_LAYERS));
    // A warm standby takes over at once; without one, losing the parent means seconds of silence.
    const spare = [edge?.parent, edge?.standby].some(key => key && key !== this.parent && key !== this.failedParent &&
      this.links.get(key)?.ready);
    const limit = big ? EXTENDED_LINK_TIMEOUT : spare ? LINK_TIMEOUT : SOLE_LINK_TIMEOUT;
    if (upstream?.ready && now - upstream.lastHeard > limit) {
      this.loseParent(this.parent, false, 'silent ' + (now - upstream.lastHeard) + ' ms');
      upstream.close();
    }
    // Children ping every 200 ms too: a child that went silent frees its slot (its close may never arrive).
    for (const [key, link] of this.links) {
      if (key !== this.parent && link.ready && now - link.lastHeard > CHILD_TIMEOUT) {
        this.links.delete(key);
        link.close();
        this.updateSubscription();
      }
    }
    if (!this.root && !this.parent) {
      this.parentlessSince ??= now;
      // No path for a while: the swarm may have dropped this node's connections. Look peers up again and redial.
      if (now - this.parentlessSince > 3000) {
        this.media.transport?.reconnect?.();
        for (const key of this.leases) this.media.redial(key);
      }
    } else this.parentlessSince = undefined;
    for (const link of this.links.values()) {
      link.tick(now);
      // Lagging or below the top size: after each calm stretch one size up (it never climbed back after a step down).
      if (link.active && link.queue.limited && link.queue.items.length === 0 && link.mux.drained &&
          now - (link.recoveryAt ??= now) > 2500) {
        link.queue.recovered();
        link.recoveryAt = null;
        this.updateSubscription();
      } else if (link.queue.items.length) link.recoveryAt = null;
    }
    if (now - this.probeAt >= 6000) this.probe(now);
    if (this.rootChanged()) this.updateRoles(true);
    if (now >= (this.syncAt ?? 0)) {
      this.syncAt = now + 250;
      this.sync();
    }
  }

  probe(now) {
    const elapsed = now - this.probeAt;
    this.probeAt = now;
    const children = [...this.links].filter(([key, link]) => link.active && !speakerRoles.has(this.room.role(key)));
    const bytes = children.reduce((sum, [, link]) => {
      const bytes = (link.acked - (link.sampled ?? 0)) >>> 0;
      link.sampled = link.acked;
      return sum + bytes;
    }, 0);
    // Delivered traffic is a lower bound while all active children drain.
    const actualKbps = Math.round(bytes * 8 / elapsed);
    this.observedKbps = this.observedKbps === undefined ? actualKbps : Math.round((this.observedKbps + actualKbps) / 2);
    // A full upload slows every child at once. One child that lags alone has a slow connection or computer of its own:
    // taking a slot away for it pushed the next listener under that slow one, or left it with no parent at all.
    const lagging = children.filter(([, link]) => link.queue.lagged).length;
    const congested = lagging > 0 && (children.length === 1 ? !this.root : lagging >= Math.max(2, Math.ceil(children.length / 2)));
    let fanout = this.fanout;
    if (congested) fanout = Math.max(this.root ? 1 : 0, fanout - 1);
    else if (fanout === 0 || children.length >= fanout && actualKbps > 16) {
      fanout = Math.min(fanout + 1, maxFanout(this.room.kind));
    }
    const uploadLimited = !this.root && congested && actualKbps > 0;
    if (fanout !== this.fanout || uploadLimited !== this.uploadLimited) {
      this.fanout = fanout;
      this.uploadLimited = uploadLimited;
      this.announce();
      if (this.root) this.scheduleTree();
    }
    if (this.root && ([...this.members.values()].some(member => now - member.at > STALE_MS) ||
        [...this.failures.values()].some(failure => failure.until <= now))) this.scheduleTree();
    for (const [key, member] of this.members) {
      if (key === this.room.me || now - member.at <= STALE_MS) continue;
      this.members.delete(key);
      this.progress.delete(key);
      this.failures.delete(key);
    }
    if (!this.root) {
      for (const [key, edge] of this.edges) {
        if (key !== this.room.me && !this.members.has(key) && now - edge.assignedAt > STALE_MS) this.edges.delete(key);
      }
    }
    for (const [key, failure] of this.failures) if (failure.until <= now) this.failures.delete(key);
    for (const [key, next] of this.nextDial) if (next <= now) this.nextDial.delete(key);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.flushBatch();
    clearInterval(this.timer);
    clearInterval(this.cameraTimer);
    clearTimeout(this.treeTimer);
    for (const [name, listener] of [['control', this.onControl], ['roles', this.onRoles], ['epoch', this.onEpoch],
      ['ended', this.onEnded], ['event', this.onRoomEvent], ['left', this.onLeft]]) this.room.off(name, listener);
    for (const [stream, id] of this.paired) stream.userData.unpair({ protocol: PROTOCOL, id });
    this.paired.clear();
    const links = [...this.links.values()];
    this.links.clear();
    for (const link of links) link.close();
    for (const key of this.leases) this.media.release(key);
    this.leases.clear();
    this.media.rooms.delete(this.room.id);
    this.emit('close');
    this.removeAllListeners();
  }
}

export class RelayMedia {
  rooms = new Map();
  leases = new Map();
  redialed = new Map();

  /** layers: false makes this node's media links behave like Rocket 0.1.24 (first layers only), for compatibility tests. */
  constructor({ transport, relays, log = () => {}, layers = true }) {
    this.layers = layers;
    this.transport = transport;
    this.relays = relays;
    this.log = log;
    this.swarm = transport?.swarm;
    this.swarmKey = transport?.swarmPublicKey;
    this.connection = stream => {
      for (const room of this.rooms.values()) room.connect(stream);
      stream.once('close', () => {
        for (const room of this.rooms.values()) room.paired.delete(stream);
      });
    };
    this.swarm?.on('connection', this.connection);
  }

  enter(room) {
    if (!this.swarm || !relayPattern.test(room?.id)) return null;
    let plane = this.rooms.get(room.id);
    if (!plane || plane.room !== room) {
      plane?.close();
      plane = new MediaRoom(this, room);
      this.rooms.set(room.id, plane);
    }
    return plane;
  }

  leave(id) { this.rooms.get(id)?.close(); }

  acquire(key) {
    const count = this.leases.get(key) ?? 0;
    if (!count) this.swarm.joinPeer?.(Buffer.from(key, 'hex'));
    this.leases.set(key, count + 1);
  }

  /** Hyperswarm stops retrying an explicit peer after four failed attempts (then once per 10 minutes); leaving and
   * joining again starts a fresh attempt. At most once per 4 s per peer, and only while this node holds a lease. */
  redial(key, now = Date.now()) {
    if (!this.leases.get(key) || now - (this.redialed.get(key) ?? 0) < 4000) return false;
    if ([...this.swarm?.connections ?? []].some(stream => stream.remotePublicKey?.toString('hex') === key)) return false;
    this.redialed.set(key, now);
    if (this.redialed.size > 256) this.redialed.delete(this.redialed.keys().next().value);
    const peer = Buffer.from(key, 'hex');
    this.swarm.leavePeer?.(peer);
    this.swarm.joinPeer?.(peer);
    return true;
  }

  release(key) {
    const count = this.leases.get(key) ?? 0;
    if (count > 1) this.leases.set(key, count - 1);
    else if (count) {
      this.leases.delete(key);
      this.swarm.leavePeer?.(Buffer.from(key, 'hex'));
    }
  }

  close() {
    this.swarm?.off('connection', this.connection);
    for (const room of this.rooms.values()) room.close();
  }
}

export { relayPattern };
