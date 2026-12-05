import c from 'compact-encoding';
import { RelaySendQueue } from './relay-media-queue.js';
import { AUDIO, HIGH, MAX_FRAME_BYTES, PROTOCOL } from './relay-media-wire.js';

// Bytes sent but not yet acknowledged by the receiving node. Kept small so a burst of video cannot sit in front of
// voice for long; a single frame larger than the window still goes out when nothing else is in flight. Voice has a
// reserve on top, so it keeps flowing while video waits.
const VIDEO_WINDOW = 96 * 1024;
const AUDIO_WINDOW = MAX_FRAME_BYTES + 64 * 1024;
const ACK_INTERVAL = 8;
// Pings go out every 200 ms even on a busy link; a parent is given up after 1.5 s of silence.
export const LINK_TIMEOUT = 1500;
export const OPEN_TIMEOUT = 5000;

const FRAME = 0;
const PROOF = 1;
const SUBSCRIBE = 2;
const ACK = 3;
const PING = 4;
const MAX_MESSAGE = [MAX_FRAME_BYTES, 1024, 2, 4, 0];
const bounded = limit => ({
  preencode: c.raw.preencode,
  encode: c.raw.encode,
  decode(state) {
    if (state.end - state.start > limit) return null;
    return c.raw.decode(state);
  },
});

export class RelayLink {
  queue;
  active = false;
  ready = false;
  proofs = new Map();
  sentProofs = new Map();
  sent = 0;
  received = 0;
  acked = 0;
  pendingAck = 0;
  lastPing = 0;
  lastHeard = Date.now();
  createdAt = Date.now();

  constructor({ mux, id, handshake, verify, message, open, close, keyframe }) {
    this.mux = mux;
    this.queue = new RelaySendQueue(keyframe, HIGH);
    this.channel = mux.createChannel({
      protocol: PROTOCOL, id, handshake: bounded(36),
      messages: MAX_MESSAGE.map((limit, type) => ({
        encoding: bounded(limit),
        onmessage: wire => this.#receive(type, wire, message),
      })),
      onopen: remote => {
        if (!verify(remote)) return this.channel.close();
        this.ready = true;
        this.lastHeard = Date.now();
        open(this);
      },
      onclose: () => { this.ready = false; close(this); },
      ondrain: () => this.pump(),
    });
    this.channel?.open(handshake);
  }

  #receive(type, wire, message) {
    if (!this.ready || wire === null) return;
    this.lastHeard = Date.now();
    if (type <= PROOF) {
      this.received = (this.received + wire.length) >>> 0;
      if (++this.pendingAck >= ACK_INTERVAL) this.#ack();
      message(type === PROOF ? 'proof' : 'frame', wire);
    } else if (type === SUBSCRIBE && wire.length === 2 && wire[0] <= 1 && wire[1] <= 3) {
      message('subscribe', wire);
    } else if (type === ACK && wire.length === 4) {
      const ack = wire.readUInt32LE();
      if (((ack - this.acked) >>> 0) <= ((this.sent - this.acked) >>> 0)) this.acked = ack;
      this.pump();
    } else if (type === PING) this.#ack();
  }

  #ack() {
    this.pendingAck = 0;
    this.#send(ACK, c.encode(c.uint32, this.received), true);
  }

  #send(type, wire, always = false) {
    if (this.ready && (always || this.mux.drained)) this.channel.messages[type].send(wire);
  }

  /** Voice first: the oldest queued audio frame goes before queued video. */
  #next() {
    const { items } = this.queue;
    if (items[0]?.frame.layer === AUDIO) return 0;
    const audio = items.findIndex(entry => entry.frame.layer === AUDIO);
    return audio === -1 ? 0 : audio;
  }

  subscribe(active, layer) {
    this.subscription = Buffer.from([Number(active), layer]);
    this.pump();
  }

  pump(now = Date.now()) {
    if (!this.ready || !this.mux.drained) return;
    if (this.subscription) {
      this.#send(SUBSCRIBE, this.subscription);
      this.subscription = null;
    }
    this.queue.trim(now);
    while (this.queue.items.length && this.mux.drained) {
      const index = this.#next();
      const entry = this.queue.items[index];
      const proof = this.sentProofs.get(entry.frame.stream) !== entry.proof ? entry.proof : null;
      const inFlight = (this.sent - this.acked) >>> 0;
      const bytes = entry.wire.length + (proof?.length ?? 0);
      const window = entry.frame.layer === AUDIO ? AUDIO_WINDOW : VIDEO_WINDOW;
      if (inFlight && inFlight + bytes > window) return;
      if (proof) {
        this.sent = (this.sent + proof.length) >>> 0;
        this.#send(PROOF, proof);
        this.sentProofs.set(entry.frame.stream, proof);
        if (!this.mux.drained) return;
      }
      this.queue.take(index);
      this.sent = (this.sent + entry.wire.length) >>> 0;
      this.#send(FRAME, entry.wire);
    }
  }

  tick(now) {
    if (!this.ready) return;
    this.pump(now);
    const oldest = this.queue.items[0];
    if (oldest && now - oldest.at > 220) this.queue.congested();
    if (this.pendingAck) this.#ack();
    if (now - this.lastPing >= 200) {
      this.lastPing = now;
      this.#send(PING, Buffer.alloc(0), true);
    }
  }

  close() { this.channel?.close(); }
}
