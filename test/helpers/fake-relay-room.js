import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import Protomux from 'protomux';
import sodium from 'sodium-native';
import { keyFromSeed, SwarmTransport } from '@gator/net';
import { RelayMedia } from '../../src/relay-media.js';
import { createTestnet } from '../loopback.js';

export const testWallet = () => keyFromSeed(randomBytes(32).toString('hex'));
const scratch = new URL('../../.tmp/', import.meta.url);

export async function scratchDir(t, close) {
  await mkdir(scratch, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(fileURLToPath(new URL('relay-', scratch)));
  t.after(async () => {
    try { await close?.(); }
    finally { await rm(dir, { recursive: true, force: true }); }
  });
  return dir;
}

export async function waitFor(fn, timeout = 10_000) {
  const end = Date.now() + timeout;
  do {
    const value = await fn();
    if (value) return value;
    await delay(15);
  } while (Date.now() < end);
  throw new Error('Timed out waiting for Relay test condition');
}

class FakeRelayRoom extends EventEmitter {
  constructor(bus, transport) {
    super();
    this.bus = bus;
    this.transport = transport;
    this.me = transport.publicKey;
    this.id = bus.id;
    this.kind = bus.kind;
    this.audience = bus.audience;
  }

  get epoch() { return this.bus.epochs.get(this.me); }
  get hostKey() { return this.bus.host; }
  get isHost() { return this.me === this.hostKey; }
  get recordSink() { return this.isHost ? this.bus.recordSink : undefined; }
  rootKey() { return this.bus.root; }
  role(key) { return this.bus.roles.get(key) ?? 'none'; }
  stage() { return [...this.bus.roles].filter(([, role]) => ['host', 'cohost', 'speaker'].includes(role)).map(([key]) => key); }
  speakers() { return [...this.bus.roles].filter(([key, role]) => ['host', 'cohost', 'speaker'].includes(role) && !this.bus.muted.has(key)).map(([key]) => key); }
  mediaKey(epoch = this.epoch) { return this.role(this.me) !== 'none' && epoch <= this.epoch ? this.bus.keys.get(epoch) : undefined; }
  sendControl(type, body, { to } = {}) {
    if (Buffer.byteLength(JSON.stringify(body)) > 4096) throw new RangeError('Relay control body exceeds 4 KiB');
    const message = Buffer.from(JSON.stringify({ type, body, to, relay: this.id }));
    const signature = this.transport.sign(message);
    const from = Buffer.from(this.me, 'hex');
    queueMicrotask(() => {
      if (!sodium.crypto_sign_verify_detached(signature, message, from)) return;
      const control = JSON.parse(message);
      for (const [key, room] of this.bus.rooms) {
        if (key !== this.me && (!to || to === key) && !this.bus.drop?.(control, this.me, key)) {
          room.emit('control', control.type, control.body, this.me);
        }
      }
    });
  }

  async *recordSource(id) {
    if (id === this.id) yield* this.bus.recorded;
  }
}

export class FakeRelayBus {
  rooms = new Map();
  roles = new Map();
  epochs = new Map();
  keys = new Map([[0, randomBytes(32)]]);
  muted = new Set();
  recorded = [];

  constructor({ kind = 'voice', audience = 'public', record = false } = {}) {
    this.id = 'r_' + randomBytes(24).toString('base64url');
    this.kind = kind;
    this.audience = audience;
    if (record) this.recordSink = { write: frame => this.recorded.push(frame) };
  }

  add(transport, role) {
    const room = new FakeRelayRoom(this, transport);
    this.rooms.set(room.me, room);
    this.roles.set(room.me, role);
    this.epochs.set(room.me, Math.max(...this.keys.keys()));
    if (role === 'host') this.root = this.host = room.me;
    return room;
  }

  setRole(key, role) {
    if (role === 'none') this.roles.delete(key);
    else this.roles.set(key, role);
    for (const room of this.rooms.values()) room.emit('roles');
  }

  rekey({ delayKeys = [] } = {}) {
    const epoch = Math.max(...this.keys.keys()) + 1;
    this.keys.set(epoch, randomBytes(32));
    for (const key of this.roles.keys()) if (!delayKeys.includes(key)) this.updateEpoch(key, epoch);
    return epoch;
  }

  updateEpoch(key, epoch) {
    this.epochs.set(key, epoch);
    this.rooms.get(key).emit('epoch', epoch);
  }

  takeOver(key) {
    this.root = key;
    for (const room of this.rooms.values()) room.emit('roles');
  }
}

export async function relayTestnet(t, base) {
  const nodes = [];
  let net;
  const dir = await scratchDir(t, async () => {
    try {
      await Promise.all(nodes.map(async ({ media, transport }) => {
        media.close();
        await transport.close();
      }));
    } finally { await net?.destroy(); }
  });
  net = await createTestnet(3, { portFor: index => base + index });
  return {
    dir,
    add(bus, role, options = {}) {
      const index = nodes.length;
      const transport = new SwarmTransport({ dataDir: join(dir, 'node-' + index), wallet: testWallet(),
        bootstrap: net.bootstrap, port: base + 3 + index, ...options });
      const room = bus.add(transport, role);
      const media = new RelayMedia({ transport, log: error => t.diagnostic(error.message) });
      const node = { transport, room, media };
      nodes.push(node);
      return node;
    },
    async start() {
      await Promise.all(nodes.map(node => node.transport.swarm.listen()));
      for (const node of nodes) node.plane = node.media.enter(node.room);
    },
  };
}

export function relayMemory(t, { isRelayed = () => false, kbps = 0, delayMs = 0 } = {}) {
  const peers = new Map();
  const blocked = new Set();
  const stalled = new Set();
  const paused = new Map();
  const pairKey = (left, right) => [left, right].sort().join('/');
  function connect(left, right) {
    if (!right || blocked.has(pairKey(left.swarmKey, right.swarmKey)) || left.sockets.has(right.swarmKey)) return;
    // kbps: a home connection's speed, each direction on its own; a write completes once it is through.
    const busy = [0, 0];
    // The sender is done once the bytes are on the wire (speed); they arrive delayMs later (latency, pipelined).
    const later = (i, bytes, deliver, done) => {
      if (!kbps && !delayMs) return queueMicrotask(() => { deliver(); done(); });
      busy[i] = Math.max(Date.now(), busy[i]) + (kbps ? bytes * 8 / kbps : 0);
      const sent = busy[i] - Date.now();
      setTimeout(deliver, sent + delayMs);
      setTimeout(done, sent);
    };
    const sockets = [left, right].map((owner, i) => new Duplex({
      objectMode: true,
      read() {},
      write(frame, encoding, done) {
        later(i, frame.length, () => {
          const pair = pairKey(left.swarmKey, right.swarmKey);
          // A paused pair delivers later, in order (a reliable stream across an outage); a stalled pair loses data.
          if (paused.has(pair)) paused.get(pair).push(() => sockets[1 - i].destroyed || sockets[1 - i].push(Buffer.from(frame)));
          else if (!sockets[1 - i].destroyed && !stalled.has(pair)) {
            sockets[1 - i].push(Buffer.from(frame));
          }
        }, done);
      },
      destroy(error, done) {
        sockets[1 - i].destroy();
        done(error);
      },
    }));
    for (const [i, owner] of [left, right].entries()) {
      const remote = [right, left][i].swarmKey;
      const socket = sockets[i];
      socket.remotePublicKey = Buffer.from(remote, 'hex');
      socket.userData = Protomux.from(socket);
      owner.sockets.set(remote, socket);
      owner.connections.add(socket);
      socket.once('close', () => {
        owner.connections.delete(socket);
        if (owner.sockets.get(remote) === socket) owner.sockets.delete(remote);
      });
    }
    left.emit('connection', sockets[0]);
    right.emit('connection', sockets[1]);
  }
  t.after(() => {
    for (const swarm of peers.values()) {
      swarm.media.close();
      for (const socket of swarm.connections) socket.destroy();
    }
  });
  return {
    add(bus, role, { layers = true } = {}) {
      const wallet = testWallet();
      const swarmKey = randomBytes(32).toString('hex');
      const swarm = Object.assign(new EventEmitter(), { swarmKey, connections: new Set(), sockets: new Map(), leased: new Set() });
      swarm.joinPeer = key => {
        const to = key.toString('hex');
        swarm.leased.add(to);
        queueMicrotask(() => connect(swarm, peers.get(to)));
      };
      swarm.leavePeer = key => swarm.leased.delete(key.toString('hex'));
      peers.set(swarmKey, swarm);
      const transport = { publicKey: wallet.publicKey.toString('hex'), swarmPublicKey: swarmKey, swarm,
        sign: bytes => wallet.sign(bytes), isRelayed: stream => isRelayed(swarmKey, stream.remotePublicKey.toString('hex')) };
      const room = bus.add(transport, role);
      const media = new RelayMedia({ transport, log: error => t.diagnostic(error.message), layers });
      swarm.media = media;
      return { transport, room, media };
    },
    stall(left, right) {
      stalled.add(pairKey(left.transport.swarmPublicKey, right.transport.swarmPublicKey));
    },
    unstall(left, right) {
      stalled.delete(pairKey(left.transport.swarmPublicKey, right.transport.swarmPublicKey));
    },
    pause(left, right) {
      const pair = pairKey(left.transport.swarmPublicKey, right.transport.swarmPublicKey);
      if (!paused.has(pair)) paused.set(pair, []);
    },
    resume(left, right) {
      const pair = pairKey(left.transport.swarmPublicKey, right.transport.swarmPublicKey);
      const queued = paused.get(pair) ?? [];
      paused.delete(pair);
      for (const deliver of queued) deliver();
    },
    heal(left, right) {
      blocked.delete(pairKey(left.transport.swarm.swarmKey, right.transport.swarm.swarmKey));
    },
    break(left, right) {
      const a = left.transport.swarm;
      const b = right.transport.swarm;
      blocked.add(pairKey(a.swarmKey, b.swarmKey));
      a.sockets.get(b.swarmKey)?.destroy();
    },
  };
}

export async function relayHttpFixture(t, node, port) {
  const { readFile } = await import('node:fs/promises');
  const { serve } = await import('../../src/server.js');
  let server;
  const dataDir = await scratchDir(t, () => server?.close());
  const tokens = new Set();
  const service = Object.assign(new EventEmitter(), {
    relayMedia: node.media,
    relays: {
      takeJoinToken(token) {
        return tokens.delete(token) ? node.room : null;
      },
      recordRoom(id) {
        return id === node.room.id && node.room.bus.recordSink ? node.room : null;
      },
    },
    log: error => t.diagnostic(error.message),
  });
  server = await serve(service, { port, dataDir });
  const base = 'http://127.0.0.1:' + port;
  return {
    base,
    token() {
      const token = randomBytes(32).toString('base64url');
      tokens.add(token);
      return token;
    },
    async ticket() {
      const owner = (await readFile(join(dataDir, 'owner-token'), 'utf8')).trim();
      const response = await fetch(base + '/api/v1/ticket', {
        method: 'POST', headers: { authorization: 'Bearer ' + owner, 'content-type': 'application/json' }, body: '{}',
      });
      const { data } = await response.json();
      return new URLSearchParams(new URL(data.url).hash.slice(1)).get('ticket');
    },
    async session() {
      const response = await fetch(base + '/api/v1/session', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ticket: await this.ticket() }),
      });
      return response.headers.get('set-cookie').split(';')[0];
    },
  };
}
