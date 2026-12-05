import { createHmac } from 'node:crypto';
import c from 'compact-encoding';

const PROTOCOL = 'rocket-relay-topics/1';
const MAX_TOPICS = 140;
const TAG_BYTES = 32;
const MAX_TAG_BYTES = MAX_TOPICS * TAG_BYTES;
const encoding = {
  preencode: c.raw.preencode,
  encode: c.raw.encode,
  decode(state) {
    const length = state.end - state.start;
    if (length % TAG_BYTES || length > MAX_TAG_BYTES) {
      state.start = state.end;
      return null;
    }
    return c.raw.decode(state);
  },
};

function fingerprint(secret, from, to) {
  return createHmac('sha256', secret).update('rocket-relay-topic-possession/1').update(from).update(to).digest();
}

/**
 * The managed sidechannel includes its channel name in the Protomux open. Gate those opens using
 * directional, connection-bound proofs. Other protocols still use the same public Protomux API.
 */
export class RelayTopicPrivacy {
  #entries = new Map();
  #protocols = new Map();
  #peers = new Map();
  #closed = false;
  #notify;

  constructor(transport) {
    this.transport = transport;
    this.onPeer = () => {
      for (const stream of transport.swarm?.connections ?? []) this.#attach(stream);
    };
  }

  start() {
    this.transport.on('peer', this.onPeer);
    this.onPeer();
  }

  close() {
    this.#closed = true;
    clearTimeout(this.#notify);
    this.transport.off('peer', this.onPeer);
    for (const entry of this.#entries.values()) entry.secret.fill(0);
    this.#entries.clear();
    this.#protocols.clear();
    for (const peer of this.#peers.values()) {
      peer.mux.pair = peer.pairMethod;
      peer.mux.unpair = peer.unpairMethod;
      peer.mux.createChannel = peer.createMethod;
      peer.mux.unpair({ protocol: PROTOCOL });
      peer.channel?.close();
    }
    this.#peers.clear();
  }

  protect(name, secret, protocol) {
    if (this.#entries.has(name)) return true;
    if (!this.transport.swarm || this.#entries.size >= MAX_TOPICS || this.#closed) return false;
    const entry = { name, secret: Buffer.from(secret), protocol };
    this.#entries.set(name, entry);
    if (protocol) this.#protocols.set(protocol, name);
    for (const peer of this.#peers.values()) this.#match(peer);
    this.#schedule();
    return true;
  }

  release(name) {
    const entry = this.#entries.get(name);
    if (!entry) return;
    entry.secret.fill(0);
    this.#entries.delete(name);
    if (entry.protocol) this.#protocols.delete(entry.protocol);
    for (const peer of this.#peers.values()) peer.matches.delete(name);
    this.#schedule();
  }

  admits(stream, name) { return this.#peers.get(stream)?.matches.has(name) === true; }

  #attach(stream) {
    const mux = stream.userData;
    const self = this.transport.swarm?.keyPair?.publicKey ?? this.transport.swarm?.publicKey;
    if (this.#closed || this.#peers.has(stream) || !mux?.pair || self?.length !== 32 || stream.remotePublicKey?.length !== 32) return;
    const peer = {
      mux, self, other: stream.remotePublicKey, matches: new Set(), tags: new Set(), candidates: new Map(),
      pairMethod: mux.pair, unpairMethod: mux.unpair, createMethod: mux.createChannel,
    };
    this.#peers.set(stream, peer);
    stream.once('close', () => this.#peers.delete(stream));
    const permitted = protocol => !this.#protocols.has(protocol) || peer.matches.has(this.#protocols.get(protocol));
    mux.pair = (options, notify) => {
      if (this.#protocols.has(options?.protocol)) peer.candidates.set(options.protocol, notify);
      return peer.pairMethod.call(mux, options, id => {
        if (permitted(options?.protocol)) return notify(id);
      });
    };
    mux.unpair = options => {
      peer.candidates.delete(options?.protocol);
      return peer.unpairMethod.call(mux, options);
    };
    mux.createChannel = options => permitted(options?.protocol) ? peer.createMethod.call(mux, options) : null;
    mux.pair({ protocol: PROTOCOL }, () => this.#open(peer));
    if (this.#entries.size) this.#open(peer);
  }

  #open(peer) {
    if (this.#closed || peer.channel && !peer.channel.closed) return;
    const channel = peer.mux.createChannel({
      protocol: PROTOCOL,
      onopen: () => this.#announce(peer),
      onclose: () => {
        peer.channel = undefined;
        peer.tags.clear();
        // Keep the established proofs valid on this Noise connection. Its identity cannot change.
      },
    });
    if (!channel) return;
    peer.announce = channel.addMessage({ encoding, onmessage: tags => {
      if (!tags) return;
      const next = new Set();
      for (let cursor = 0; cursor < tags.length; cursor += TAG_BYTES)
        next.add(tags.subarray(cursor, cursor + TAG_BYTES).toString('hex'));
      peer.tags = next;
      this.#match(peer);
    } });
    peer.channel = channel;
    channel.open();
  }

  #announce(peer) {
    const tags = [];
    for (const { secret } of this.#entries.values()) tags.push(fingerprint(secret, peer.self, peer.other));
    peer.announce.send(Buffer.concat(tags));
  }

  #match(peer) {
    for (const { name, secret, protocol } of this.#entries.values()) {
      if (peer.matches.has(name) || !peer.tags.has(fingerprint(secret, peer.other, peer.self).toString('hex'))) continue;
      peer.matches.add(name);
      peer.candidates.get(protocol)?.(null);
    }
  }

  #schedule() {
    if (this.#notify || this.#closed) return;
    this.#notify = setTimeout(() => {
      this.#notify = undefined;
      for (const peer of this.#peers.values()) {
        if (peer.channel?.opened) this.#announce(peer);
        else if (this.#entries.size) this.#open(peer);
      }
    }, 40).unref();
  }
}
