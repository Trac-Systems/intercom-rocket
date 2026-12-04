import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import DHT from 'hyperdht';
import Hyperswarm from 'hyperswarm';
import { SidechannelTransport } from '../packages/net/src/sidechannel-transport.js';
import { HYBRID_PREFIX } from '../src/direct-crypto.js';
import { startRocket } from '../src/rocket.js';
import { tool, until, wallet } from './fixture.js';

class LoopbackDHT extends DHT {
  // The test intentionally configures a dead bootstrap address. Use the explicitly supplied
  // loopback router for discovery without spending a UDP timeout on each channel join.
  async *_resolveBootstrapNodes() {}
}

test('two Rockets exchange hybrid DMs and a group message over real loopback Hyperswarm', { timeout: 120_000 }, async t => {
  const tmp = process.env.ROCKET_TEST_DIR ?? join(import.meta.dirname, '..', '.tmp');
  await mkdir(tmp, { recursive: true });
  const root = await mkdtemp(join(tmp, 'pq-loopback-'));
  const host = '127.0.0.1', bootstrap = [{ host, port: 9 }], port = 7496;
  const router = LoopbackDHT.bootstrapper(port, host, { host, bootstrap });
  const nodes = [], transports = [];
  t.after(async () => {
    try {
      for (const node of nodes.reverse()) await node.close();
      await Promise.all(transports.map(transport => transport.close()));
    } finally {
      await router.destroy();
      await rm(root, { recursive: true, force: true });
    }
  });
  await router.fullyBootstrapped();
  const rootKey = wallet().publicKey.toString('hex');
  async function node(name, nodePort) {
    const identity = wallet(), dataDir = join(root, name);
    const dht = new LoopbackDHT({
      host, port: nodePort, anyPort: false, bootstrap, nodes: [{ host, port }],
    });
    const swarm = new Hyperswarm({ dht });
    const transport = new SidechannelTransport({ wallet: identity, rootKey, seenDir: join(dataDir, 'seen'),
      createSwarm: () => swarm,
    });
    transports.push(transport);
    await swarm.listen();
    const rocket = await startRocket({ dataDir, transport, wallet: identity, rootKey, bootstrap,
      batchMs: 25, proofs: false, identityLock: false, log: error => t.diagnostic(error.message) });
    nodes.push(rocket);
    return { rocket, swarm };
  }
  const first = await node('a', port + 1);
  const second = await node('b', port + 2);
  const { rocket: a } = first, { rocket: b } = second;
  first.swarm.joinPeer(second.swarm.keyPair.publicKey);
  await until(() => a.transport.peerCount() === 1 && b.transport.peerCount() === 1);
  const received = [];
  for (const rocket of nodes) rocket.transport.on('message', (channel, e) => {
    if (channel === 'soc/d/' + rocket.publicKey && e.from !== rocket.publicKey && e.message.t === 'rocket_dm') {
      received.push(e.message.box);
    }
  });
  const known = (node, peer) => node.store.reader.prepare('SELECT 1 FROM rocket_dm_keys WHERE author=?').get(peer.publicKey);
  await until(() => known(a, b) && known(b, a), { timeout: 30_000 });

  const send = (node, args) => tool(node, 'dm_send', args);
  const messages = (node, conversation) => tool(node, 'dm_messages', { conversation }).then(result => result.messages);
  const waitMessage = (node, conversation, id) => until(async () => (await messages(node, conversation)).find(m => m.id === id));
  const accept = async (node, conversation) => {
    await until(async () => (await tool(node, 'dm_conversations', { requests: true })).conversations.some(c => c.id === conversation));
    await tool(node, 'dm_request', { conversation, accept: true });
  };
  const direct = await send(a, { key: b.publicKey, text: 'a'.repeat(1000), payload: 'b'.repeat(780) });
  assert.equal(direct.encryption, 'post-quantum');
  await accept(b, direct.conversation);
  assert.equal((await waitMessage(b, direct.conversation, direct.id)).untrustedPayload.length, 780);
  const reply = await send(b, { conversation: direct.conversation, text: 'A loopback reply' });
  assert.equal((await waitMessage(a, reply.conversation, reply.id)).untrustedText, 'A loopback reply');
  await until(async () => (await messages(b, reply.conversation)).find(m => m.id === reply.id)?.delivery === 'delivered');

  const offline = wallet().publicKey.toString('hex');
  const { conversation } = await tool(a, 'dm_group_create', { members: [b.publicKey, offline] });
  await accept(b, conversation.id);
  const group = await send(a, { conversation: conversation.id, text: 'A loopback group message' });
  assert.equal(group.encryption, 'classic');
  assert.equal((await waitMessage(b, group.conversation, group.id)).untrustedText, 'A loopback group message');
  assert.ok(received.some(box => box.length > 4096));
  assert.ok(received.every(box => box.startsWith(HYBRID_PREFIX)));
});
