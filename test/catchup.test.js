import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import { MemoryTransport } from '@gator/net';
import { DAY, HOUR } from '../src/shared.js';
import { fixture, tool } from './fixture.js';

function clock(t) {
  let now = Date.now();
  let nonce = 0;
  t.mock.method(Date, 'now', () => now);
  // Keep the jitter near zero while still supplying distinct native envelope IDs.
  t.mock.method(Math, 'random', () => ++nonce / 10_000_000);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  return async ms => {
    now += ms;
    t.mock.timers.tick(ms);
    await turn();
  };
}

test('a joined community catches up after losing all peers, including posts older than a day', async t => {
  const advance = clock(t);
  const env = await fixture(t);
  const a = await env.node('author', { batchMs: 0 });
  const b = await env.node('reader', { batchMs: 0 });
  await advance(100);
  const [aSwarm, bSwarm] = env.hub;
  const { community: { id } } = await tool(a, 'community_create', { name: 'Field reports' });
  const channel = 'soc/c/' + id;
  await turn();
  await tool(b, 'community_join', { id });
  await advance(100);
  const post = text => tool(a, 'feed_post', { community: id, text });
  const feed = async () => (await tool(b, 'feed_read', { scope: 'community', id })).posts.map(row => row.id);
  const baselineAt = Date.now();
  const { post: baseline } = await post('Before the outage');
  await turn();
  assert.deepEqual(await feed(), [baseline.id]);
  // Complete the join's original want and both peers' ordinary replay.
  for (const ms of [750, 800, 1700, 3250, 800, 3000]) await advance(ms);
  env.hub.delete(bSwarm);
  for (const connection of bSwarm.connections) connection.destroy();
  await turn();
  assert.equal(b.transport.peerCount(), 0);
  assert.equal(a.transport.peerCount(), 0);
  const missed = [];
  for (let i = 0; i < 13; i++) {
    await advance(HOUR);
    missed.push((await post('Entry ' + i)).post.id);
  }
  await advance(DAY + HOUR);
  assert.deepEqual(await feed(), [baseline.id]);

  const wants = [];
  a.transport.on('message', (name, envelope) => {
    if (name === channel && envelope.from === b.publicKey && envelope.message.t === 'rocket_want') wants.push(envelope.message);
  });
  const attempts = [];
  const rebroadcast = a.transport.rebroadcast.bind(a.transport);
  a.transport.rebroadcast = envelope => {
    if (envelope.channel === channel) attempts.push({ at: Date.now(), envelope });
    return rebroadcast(envelope);
  };
  env.hub.add(bSwarm);
  bSwarm.join(Buffer.from([...aSwarm.topics][0], 'hex'));
  await turn();
  assert.equal(b.transport.peerCount(), 1);
  // The reader learns the closure before it receives any of the missed history.
  await tool(a, 'community_edit', { id, closed: true });
  await turn();
  assert.equal((await tool(b, 'communities')).items.find(row => row.id === id)?.closed, true);
  await advance(100);
  await advance(650);
  assert.deepEqual(wants, [{ t: 'rocket_want', v: 1, since: baselineAt - 120_000 }]);
  await advance(800);
  assert.equal((await feed()).length, 8);
  for (let i = 0; i < 20; i++) assert.ok(b.transport.send(channel, wants[0]));
  await turn();
  await advance(29_999);
  assert.equal(attempts.length, 8);
  await advance(1);
  assert.deepEqual(new Set(await feed()), new Set([baseline.id, ...missed]));
  assert.equal(attempts.length, 14);
  assert.equal(attempts.at(-1).at - attempts[0].at, 30_000);
  await advance(60_000);
  assert.equal(attempts.length, 14, 'duplicate wants did not start another answer');
});

test('old and new community wants work with the legacy reply shape', async t => {
  const advance = clock(t);
  const env = await fixture(t);
  const a = await env.node('author', { batchMs: 0 });
  const { community: { id } } = await tool(a, 'community_create', { name: 'Archive' });
  const channel = 'soc/c/' + id;
  await tool(a, 'feed_post', { community: id, text: 'Older local story' });
  await advance(DAY + HOUR);
  const { post: recent } = await tool(a, 'feed_post', { community: id, text: 'Recent local story' });
  const old = new MemoryTransport({ hub: env.hub, rootKey: env.rootKey, skipPow: true });
  t.after(() => old.close());
  const policy = { verifySignature: true, powDifficulty: 12, maxReceiveBytes: 4096 };
  await old.join('soc/x', policy);
  await advance(100);
  await old.join(channel, policy);
  await advance(100);
  const received = [];
  old.on('message', (name, envelope) => {
    if (name === channel && envelope.message.kind === 'community_post') received.push(envelope.id);
  });
  assert.ok(old.send(channel, { t: 'rocket_want', v: 1 }));
  await turn();
  await advance(800);
  assert.deepEqual(received, [recent.id]);

  const oldPost = old.sendEnvelope(channel, { t: 'rocket_event', v: 1, kind: 'community_post', text: 'From an old peer' });
  assert.ok(oldPost);
  const wants = [];
  old.on('message', (name, { message }) => {
    // The old implementation checks only the channel, type and version.
    if (name !== channel || message.t !== 'rocket_want' || message.v !== 1) return;
    wants.push(message);
    if (oldPost) old.rebroadcast(oldPost);
  });
  await advance(1500);
  const b = await env.node('new-reader', { batchMs: 0 });
  await advance(100);
  await tool(a, 'community_edit', { id, description: 'Shared stories' });
  await turn();
  assert.ok((await tool(b, 'communities')).items.some(row => row.id === id));
  await tool(b, 'community_join', { id });
  await turn();
  await advance(100);
  await advance(650);
  assert.deepEqual(wants.at(-1), { t: 'rocket_want', v: 1, since: Date.now() - 7 * DAY });
  const { posts } = await tool(b, 'feed_read', { scope: 'community', id });
  assert.ok(posts.some(row => row.id === oldPost.id));
});
