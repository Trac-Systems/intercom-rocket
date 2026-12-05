import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import DHT from 'hyperdht';
import Hyperswarm from 'hyperswarm';
import { createTestnet } from '../../../test/loopback.js';
import { keyFromSeed } from '../src/index.js';
import { MEDIA_RELAY_LIMITS, startRelayOnly } from '../src/relay-only.js';
import { SidechannelTransport } from '../src/sidechannel-transport.js';
import { relayFaults } from './helpers/blind-relay-faults.js';

const wallet = () => keyFromSeed(randomBytes(32).toString('hex'));

test('rocket relay: a relay-only node with media limits carries a peer that cannot connect directly', { timeout: 120_000 }, async t => {
  const net = await createTestnet(3);
  const dir = mkdtempSync(join(process.env.ROCKET_TEST_DIR ?? import.meta.dirname, 'relay-only-'));
  const nodes = [];
  let relay;
  t.after(async () => {
    try { await Promise.all([...nodes.map(n => n.transport.close()), relay?.close()]); }
    finally { await net.destroy(); rmSync(dir, { recursive: true, force: true }); }
  });
  const limits = { directTimeoutMs: 250, relayTimeoutMs: 10_000 };
  const relayDht = net.createNode({ quickFirewall: false });
  await relayDht.fullyBootstrapped();
  relay = await startRelayOnly({ dataDir: join(dir, 'relay'), limits: { ...MEDIA_RELAY_LIMITS, ...limits },
    createSwarm: options => new Hyperswarm({ ...options, dht: relayDht, backoffs: [50, 100, 200], jitter: 0 }) });
  const relayKey = relay.key;
  assert.match(relayKey, /^[0-9a-f]{64}$/);
  const isolated = DHT.keyPair(), root = wallet(), rootKey = root.publicKey.toString('hex');
  async function node(w, keyPair) {
    const dht = net.createNode({ quickFirewall: false });
    await dht.fullyBootstrapped();
    const n = { swarm: null };
    n.transport = new SidechannelTransport({
      wallet: w, seenDir: join(dir, randomBytes(4).toString('hex')), rootKey, skipPow: true,
      blindRelay: { defaults: [relayKey], ...limits },
      createSwarm: () => (n.swarm = new Hyperswarm({ dht, keyPair, backoffs: [50, 100, 200], jitter: 0 })),
    });
    n.audit = relayFaults(n, isolated.publicKey.toString('hex'), { markers: ['relay-only-marker'] });
    nodes.push(n);
    return n;
  }
  const a = await node(root, DHT.keyPair());
  const b = await node(wallet(), isolated);
  const channel = 'soc/u/' + rootKey;
  let got = false;
  b.transport.on('message', (c, e) => { if (c === channel && e.message.text === 'relay-only-marker') got = true; });
  for (const n of [a, b]) assert.ok(await n.transport.join(channel));
  const deadline = Date.now() + 90_000;
  while (!got && Date.now() < deadline) {
    a.transport.send(channel, { t: 'post', v: 1, text: 'relay-only-marker' });
    await delay(500);
  }
  assert.ok(got, 'the isolated peer received the post through the relay-only node');
  assert.ok(b.transport.relayStats().relay_connections >= 1, 'B connected through the relay');
  const stats = relay.stats();
  assert.equal(stats.serving, true);
  assert.ok(stats.pairs_relayed >= 1, 'the relay paired the two peers');
  assert.equal(stats.limits.rateBytesPerSecond, MEDIA_RELAY_LIMITS.rateBytesPerSecond);
  assert.equal(stats.limits.maxSessions, MEDIA_RELAY_LIMITS.maxSessions);
});

test('rocket relay reports the UDP port it really listens on', { timeout: 60_000 }, async t => {
  const net = await createTestnet(3);
  const dir = mkdtempSync(join(process.env.ROCKET_TEST_DIR ?? import.meta.dirname, 'relay-port-'));
  const relayDht = net.createNode({ quickFirewall: false });
  await relayDht.fullyBootstrapped();
  const relay = await startRelayOnly({ dataDir: join(dir, 'relay'),
    createSwarm: options => new Hyperswarm({ ...options, dht: relayDht }) });
  t.after(async () => { await relay.close(); await net.destroy(); rmSync(dir, { recursive: true, force: true }); });
  assert.equal(relay.port(), relayDht.localAddress().port);
  assert.ok(relay.port() > 0);
});
