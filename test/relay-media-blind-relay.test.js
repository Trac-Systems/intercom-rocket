import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import DHT from 'hyperdht';
import { SwarmTransport } from '@gator/net';
import { relayFaults } from '../packages/net/test/helpers/blind-relay-faults.js';
import { createTestnet } from './loopback.js';
import { RelayMedia } from '../src/relay-media.js';
import { AUDIO, decodeFrame, encodeFrame } from '../src/relay-media-wire.js';
import { FakeRelayBus, scratchDir, testWallet, waitFor } from './helpers/fake-relay-room.js';

test('Rocket media crosses a real blind relay and an isolated listener stays a leaf', { timeout: 30_000 }, async t => {
  const base = 7682;
  const nodes = [];
  let net;
  const dir = await scratchDir(t, async () => {
    try {
      await Promise.all(nodes.map(async ({ media, transport }) => {
        media?.close();
        await transport.close();
      }));
    } finally { await net?.destroy(); }
  });
  net = await createTestnet(3, { portFor: index => base + index });
  const bus = new FakeRelayBus();
  const relayPair = DHT.keyPair();
  const isolatedPair = DHT.keyPair();
  const relayKey = relayPair.publicKey.toString('hex');
  const isolated = isolatedPair.publicKey.toString('hex');
  let port = base + 3;
  async function add(role, swarmKeyPair) {
    const nodePort = port++;
    const transport = new SwarmTransport({ dataDir: join(dir, 'node-' + nodePort), wallet: testWallet(),
      bootstrap: net.bootstrap, port: nodePort, swarmKeyPair, blindRelay: {
        serve: !role, relays: role ? [relayKey] : [], directTimeoutMs: 180, relayTimeoutMs: 3500,
      },
    });
    const node = { transport };
    nodes.push(node);
    // Each transport starts its relay feature on an isolated discovery topic.
    relayFaults({ swarm: transport.swarm }, isolated);
    assert.ok(await transport.join('relay-fixture/' + randomBytes(16).toString('hex')));
    if (role) {
      node.room = bus.add(transport, role);
      node.media = new RelayMedia({ transport });
    }
    return node;
  }
  const tunnel = await add(null, relayPair);
  const root = await add('host');
  const leaf = await add('listener', isolatedPair);
  const listeners = [];
  for (let i = 0; i < 5; i++) listeners.push(await add('listener'));
  for (const node of [root, leaf, ...listeners]) node.plane = node.media.enter(node.room);
  await waitFor(() => leaf.plane.relayed && root.plane.members.get(leaf.room.me)?.relayed &&
    ![...root.plane.edges.values()].some(edge => edge.parent === leaf.room.me || edge.standby === leaf.room.me), 20_000);
  assert.ok(tunnel.transport.relayStats().pairs_relayed > 0);
  const link = leaf.plane.links.get(leaf.plane.parent);
  assert.equal(leaf.transport.isRelayed(link.stream), true);
  let frame;
  leaf.plane.on('frame', payload => { frame = decodeFrame(payload); });
  await waitFor(() => {
    const parent = [root, ...listeners].find(node => node.room.me === leaf.plane.parent);
    return parent?.plane.links.get(leaf.room.me)?.active;
  });
  const wire = encodeFrame({ stream: root.plane.slot, layer: AUDIO, flags: 1, seq: 0,
    tsMs: Date.now() >>> 0, payload: Buffer.from([8, 3]) });
  assert.ok(root.plane.publish(wire));
  await waitFor(() => frame);
  assert.deepEqual(frame.payload, Buffer.from([8, 3]));
});
