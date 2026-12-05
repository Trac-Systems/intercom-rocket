import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture, tool, until } from './fixture.js';

// Owner report 12-05: the Join button did nothing for a while, then the community was joined. Announcing a channel
// waits for a swarm flush (often many seconds); the answer must not wait for it.
test('community join answers at once while the network announce is slow; a post right after joining still goes out', async t => {
  const env = await fixture(t);
  const a = await env.node('founder'), b = await env.node('member');
  const { community: { id } } = await tool(a, 'community_create', { name: 'Slow network club' });
  await until(async () => (await tool(b, 'communities')).items.some(row => row.id === id));

  const network = b.extension.network;
  const join = network.join.bind(network);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  network.join = async channel => { await gate; return join(channel); };

  const started = Date.now();
  const answer = await tool(b, 'community_join', { id });
  assert.deepEqual(answer, { joined: true });
  assert.ok(Date.now() - started < 1000, 'answered before the network announce finished');
  assert.equal((await tool(b, 'communities')).items.find(row => row.id === id).joined, true, 'shown as joined at once');

  // Posting waits for the pending announce instead of failing with "the network did not admit the message".
  const posting = tool(b, 'feed_post', { community: id, text: 'First post right after joining' });
  setTimeout(release, 300);
  const { post } = await posting;
  await until(async () => (await tool(a, 'feed_read', { scope: 'community', id })).posts.some(row => row.id === post.id));

  // A refused announce undoes the join and the list shows it.
  await tool(b, 'community_join', { id, leave: true });
  network.join = async () => false;
  assert.deepEqual(await tool(b, 'community_join', { id }), { joined: true });
  await until(async () => (await tool(b, 'communities')).items.find(row => row.id === id).joined === false);
  network.join = join;
});
