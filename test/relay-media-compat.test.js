import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createMemoryHub, MemoryTransport } from '@gator/net';
import { join } from 'node:path';
import { PROTOCOL, channelId } from '../src/relay-media-wire.js';
import { PUBLIC } from '../src/network.js';
import { OWNER, startRocket } from '../src/rocket.js';
import { callTool } from '../src/tools.js';
import { FakeRelayBus, scratchDir, testWallet, waitFor } from './helpers/fake-relay-room.js';

test('Rocket 0.1.15 receive paths preserve posts, profiles, and peers when offered Relay messages', async t => {
  // The G2 branch uses the unmodified v0.1.15 Social, RocketNetwork, PublicEvents and moderation handlers here.
  const hub = createMemoryHub();
  const nodes = [];
  const dir = await scratchDir(t, () => Promise.all(nodes.map(node => node.close())));
  const rootKey = testWallet().publicKey.toString('hex');
  async function node(name) {
    const wallet = testWallet();
    const transport = new MemoryTransport({ hub, wallet, rootKey, skipPow: true });
    const rocket = await startRocket({ wallet, transport, rootKey, dataDir: join(dir, name),
      proofs: false, batchMs: 5, control: false, identityLock: false });
    nodes.push(rocket);
    return rocket;
  }
  async function tool(rocket, op, args) {
    const result = await callTool(rocket.extension, OWNER, op, args);
    assert.ok(result.ok, result.error?.code);
    return result.data;
  }
  const old = await node('old');
  const modern = await node('modern');
  await tool(old, 'follow', { key: modern.publicKey });
  await tool(modern, 'profile', { set: { handle: 'relay_compat', name: 'Relay Compatibility' } });
  const first = (await tool(modern, 'feed_post', { text: 'Field report before the Relay' })).post;
  await waitFor(async () => (await tool(old, 'feed_read', { scope: 'latest' })).posts.some(post => post.id === first.id));
  const unknown = new FakeRelayBus().id;
  assert.equal(await old.transport.join('soc/v/' + unknown), false);
  const raw = [...modern.transport.swarm.connections].find(stream =>
    stream.remotePublicKey.toString('hex') === old.transport.swarmPublicKey);
  const relay = raw.userData.createChannel({ protocol: PROTOCOL, id: channelId(unknown) });
  relay.open();
  assert.equal(await relay.fullyOpened(), false);
  const statuses = [];
  old.transport.on('message', (channel, envelope) => {
    if (channel === PUBLIC && envelope.message.t === 'rocket_relay') statuses.push(envelope.message.state);
  });
  assert.ok(modern.transport.send(PUBLIC, { t: 'rocket_relay', v: 1, id: unknown, state: 'live' }));
  assert.ok(modern.transport.send(PUBLIC, { t: 'rocket_relay', v: 1, id: unknown, state: 'ended' }));
  await waitFor(() => statuses.length === 2);
  await delay(15);
  assert.deepEqual(statuses, ['live', 'ended']);
  assert.ok(!raw.destroyed);
  assert.equal(old.transport.peerCount(), 1);
  assert.ok(!old.extension.blocked(modern.publicKey));
  assert.equal(old.extension.moderation.mutedKeys('owner').has(modern.publicKey), false);
  assert.equal(old.extension.sql('SELECT COUNT(*) AS n FROM rocket_peer_feedback').get().n, 0);
  const next = (await tool(modern, 'feed_post', { text: 'Different news after media ended' })).post;
  await waitFor(async () => {
    const { posts } = await tool(old, 'feed_read', { scope: 'latest' });
    return posts.some(post => post.id === next.id) && posts.some(post => post.id === first.id);
  });
  const { profile } = await tool(old, 'profile', { key: modern.publicKey });
  assert.equal(profile.handle, 'relay_compat');
});
