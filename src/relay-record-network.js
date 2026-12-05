import { setTimeout as delay } from 'node:timers/promises';
import c from 'compact-encoding';
import { digest } from './shared.js';
import { readJson, relaySubkey, serial, uint } from './relay-wire.js';

export const REC_PROTOCOL = 'rocket-relay-rec/1';
export const PIECE_BYTES = 64 * 1024;
const MAX_CONNECTIONS = 24;
const MAX_TOPICS = 128;
const MAX_CLIENTS = 12;
const REQUEST_MS = 2200;
const DISCOVERY_MS = 16000;
const PROBE_MS = 1500;

function bounded(max) {
  return {
    preencode: c.raw.preencode,
    encode: c.raw.encode,
    decode(state) {
      if (state.end - state.start > max) {
        state.start = state.end;
        return null;
      }
      return c.raw.decode(state);
    },
  };
}

function topicFor(data) {
  const { id, audience } = data.meta;
  return Buffer.from(digest(audience === 'private' ? 'rocket-rec/private/1/' + data.recordTopic : 'rocket-rec/' + id), 'hex');
}

export class RecordingNetwork {
  #topics = new Map();
  #streams = new Set();
  #closed = false;
  #waiting = 0;

  constructor({ swarm, privacy, log, inventory, answer, changed }) {
    Object.assign(this, { swarm, privacy, log, inventory, answer, changed });
    this.onConnection = stream => this.#attach(stream);
  }

  start() {
    this.swarm?.on('connection', this.onConnection);
    for (const stream of this.swarm?.connections ?? []) this.#attach(stream);
  }

  async close() {
    this.#closed = true;
    this.swarm?.off('connection', this.onConnection);
    for (const stream of this.#streams) stream.userData?.unpair({ protocol: REC_PROTOCOL });
    this.#streams.clear();
    await Promise.all([...this.#topics.values()].map(item => this.#stop(item)));
  }

  #attach(stream) {
    if (this.#streams.has(stream) || !stream.userData?.pair || this.#closed) return;
    this.#streams.add(stream);
    stream.once('close', () => this.#streams.delete(stream));
    stream.userData.pair({ protocol: REC_PROTOCOL }, id => {
      if (id?.length !== 32) return;
      const item = this.#topics.get(id.toString('hex'));
      if (item?.serve) this.#open(item, stream);
    });
  }

  update(data, { serve, seek = false }) {
    if (!this.swarm || this.#closed || data.meta.audience === 'private' && !data.recordTopic) return null;
    const topic = topicFor(data);
    const name = topic.toString('hex');
    let item = this.#topics.get(name);
    if (!item && (serve || seek) && this.#topics.size < MAX_TOPICS) {
      const restricted = data.meta.audience === 'private';
      if (restricted) {
        const secret = relaySubkey(Buffer.from(data.recordTopic, 'base64url'), 'recording-topic-proof');
        const protectedTopic = this.privacy.protect(name, secret);
        secret.fill(0);
        if (!protectedTopic) return null;
      }
      item = { name, topic, restricted, relay: data.meta.id, peers: new Map(), retries: new Map(), serve: false, clients: 0 };
      this.#topics.set(name, item);
    }
    if (!item) return null;
    if (serve !== undefined) item.serve = serve;
    if (seek) item.until = performance.now() + DISCOVERY_MS;
    this.#discovery(item);
    this.#connect(item);
    return item;
  }

  #discovery(item) {
    const server = item.serve;
    const client = item.clients > 0 || item.until > performance.now();
    const mode = (server ? 1 : 0) | (client ? 2 : 0);
    if (item.mode === mode) return;
    item.mode = mode;
    if (mode) {
      if (item.discovery?.refresh) item.discovery.refresh({ server, client }).catch(this.log);
      else {
        item.discovery = this.swarm.join(item.topic, { server, client });
        item.discovery?.flushed().catch(this.log);
      }
    } else {
      this.#stop(item).catch(this.log);
    }
  }

  async #stop(item) {
    this.#topics.delete(item.name);
    if (item.restricted) this.privacy.release(item.name);
    for (const peer of item.peers.values()) peer.channel.close();
    try { await this.swarm.leave(item.topic); } catch (error) { this.log(error); }
  }

  #connect(item) {
    if (!item.clients && !(item.until > performance.now())) return;
    const now = performance.now();
    for (const stream of this.#streams) {
      if (item.peers.size >= MAX_CONNECTIONS) break;
      if (item.peers.has(stream) || (item.retries.get(stream) ?? 0) > now) continue;
      if (item.retries.size >= MAX_CONNECTIONS * 4) item.retries.delete(item.retries.keys().next().value);
      item.retries.set(stream, now + PROBE_MS);
      this.#open(item, stream);
    }
  }

  #open(item, stream) {
    if (item.peers.has(stream) || item.peers.size >= MAX_CONNECTIONS || !stream.userData ||
        item.restricted && !this.privacy.admits(stream, item.name)) return;
    const peer = { channel: null, request: null, remote: 0, budgetAt: 0, budget: 0, sequence: 0 };
    const finish = value => {
      const request = peer.request;
      if (!request) return;
      peer.request = null;
      clearTimeout(request.timer);
      request.resolve(value);
    };
    const channel = stream.userData.createChannel({
      protocol: REC_PROTOCOL, id: item.topic,
      onopen: () => { peer.inventory.send(item.serve ? this.inventory(item.relay) : 0); },
      onclose: () => {
        item.peers.delete(stream);
        finish(null);
        if (peer.remote) this.changed(item.relay);
      },
    });
    if (!channel) return;
    peer.channel = channel;
    peer.inventory = channel.addMessage({ encoding: c.uint, onmessage: count => {
      if (!uint(count, 100000) || count === peer.remote) return;
      peer.remote = count;
      this.changed(item.relay);
    } });
    peer.want = channel.addMessage({ encoding: bounded(512), onmessage: raw => {
      if (!raw || !item.serve) return;
      const now = performance.now();
      if (now - peer.budgetAt >= 1000) Object.assign(peer, { budgetAt: now, budget: 0 });
      const value = readJson(raw);
      if (!value || !uint(value.req, 0xffffffff) || ++peer.budget > 192 || stream.writableNeedDrain) return;
      let payload;
      try { payload = this.answer(item.relay, value); } catch (error) { this.log(error); }
      const header = Buffer.alloc(4);
      header.writeUInt32BE(value.req);
      peer.response.send(payload ? Buffer.concat([header, payload]) : header);
    } });
    peer.response = channel.addMessage({ encoding: bounded(PIECE_BYTES + 4), onmessage: raw => {
      if (raw?.length >= 4 && raw.readUInt32BE() === peer.request?.id) finish(raw.length > 4 ? Buffer.from(raw.subarray(4)) : null);
    } });
    peer.ask = value => new Promise(resolve => {
      const id = peer.sequence = (peer.sequence + 1) >>> 0;
      const timer = setTimeout(() => finish(null), REQUEST_MS).unref();
      peer.request = { id, timer, resolve };
      peer.want.send(Buffer.from(serial({ ...value, req: id })));
    });
    item.peers.set(stream, peer);
    channel.open();
  }

  peers(data) {
    const item = this.#topics.get(topicFor(data).toString('hex'));
    return item ? [...item.peers.values()].filter(peer => peer.remote > 0).length : 0;
  }

  tick() {
    for (const item of this.#topics.values()) {
      this.#discovery(item);
      this.#connect(item);
    }
  }

  announce(data) {
    const item = this.#topics.get(topicFor(data).toString('hex'));
    if (!item?.serve) return;
    for (const peer of item.peers.values()) {
      if (peer.channel.opened) peer.inventory.send(this.inventory(item.relay));
    }
  }

  async request(data, request, accept, { wait = false } = {}) {
    if (this.#waiting >= MAX_CLIENTS) return null;
    const item = this.update(data, { seek: true });
    if (!item) return null;
    this.#waiting++;
    item.clients++;
    try {
      const until = performance.now() + (wait ? DISCOVERY_MS : PROBE_MS);
      const tried = new Set();
      do {
        this.#connect(item);
        for (const peer of item.peers.values()) {
          if (!peer.remote || !peer.channel.opened || peer.busy || tried.has(peer)) continue;
          tried.add(peer);
          peer.busy = true;
          try {
            const raw = await peer.ask(request);
            const value = raw && await accept(raw, peer);
            if (value) return value;
          } finally {
            peer.busy = false;
          }
        }
        if (!wait && tried.size) break;
        await delay(100, undefined, { ref: false });
      } while (!this.#closed && performance.now() < until);
      return null;
    } finally {
      this.#waiting--;
      item.clients--;
    }
  }

  async chunk(data, index, hash, size) {
    return this.request(data, { op: 'piece', index, hash, offset: 0 }, async (first, peer) => {
      const result = Buffer.alloc(size);
      let offset = 0;
      let piece = first;
      for (;;) {
        if (!piece || piece.length !== Math.min(size - offset, PIECE_BYTES)) return null;
        piece.copy(result, offset);
        offset += piece.length;
        if (offset === size) return digest(result) === hash ? result : null;
        // Only one caller can issue a request on a peer at a time.
        if (peer.request || peer.channel.closed) return null;
        piece = await peer.ask({ op: 'piece', index, hash, offset });
      }
    }, { wait: true });
  }
}
