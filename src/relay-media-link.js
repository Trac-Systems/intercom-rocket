import c from 'compact-encoding';
import { RelaySendQueue } from './relay-media-queue.js';
import { HIGH, MAX_FRAME_BYTES, PROTOCOL } from './relay-media-wire.js';

const SEND_WINDOW = MAX_FRAME_BYTES + 96 * 1024;
const ACK_INTERVAL = 8;
export const LINK_TIMEOUT = 850;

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
    this.#send(ACK, c.encode(c.uint32, this.received));
  }

  #send(type, wire) {
    if (this.ready && this.mux.drained) this.channel.messages[type].send(wire);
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
      const entry = this.queue.items[0];
      const proof = this.sentProofs.get(entry.frame.stream) !== entry.proof ? entry.proof : null;
      const inFlight = (this.sent - this.acked) >>> 0;
      const bytes = entry.wire.length + (proof?.length ?? 0);
      if (inFlight + bytes > SEND_WINDOW) return;
      if (proof) {
        this.sent = (this.sent + proof.length) >>> 0;
        this.#send(PROOF, proof);
        this.sentProofs.set(entry.frame.stream, proof);
        if (!this.mux.drained) return;
      }
      this.queue.shift();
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
      this.#send(PING, Buffer.alloc(0));
    }
  }

  close() { this.channel?.close(); }
}
