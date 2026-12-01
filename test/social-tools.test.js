import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OWNER } from '../src/rocket.js';
import { callTool } from '../src/tools.js';
import { fixture, tool, until, wallet } from './fixture.js';

test('the replies tab pages an account’s replies and the posts tab excludes them', async t => {
  const env = await fixture(t);
  let now = Date.now() - 10_000;
  const node = await env.node('replies', { clock: () => now });
  const other = await env.node('other');
  const { post: parent } = await tool(node, 'feed_post', { text: 'A question for the station crew' });
  const { post: first } = await tool(node, 'reply', { ...parent, text: 'The morning crew is ready' });
  now++;
  const { post: second } = await tool(node, 'reply', { ...first, text: 'The afternoon shift confirmed too' });
  await until(() => other.social.postByReference(parent));
  await tool(other, 'reply', { ...parent, text: 'Another account checks in' });
  await until(async () => (await tool(node, 'feed_read', { scope: 'thread', ...parent })).posts.some(p => p.key === other.publicKey));

  const args = { scope: 'replies', key: node.publicKey, limit: 1 };
  const [latest] = (await tool(node, 'feed_read', args)).posts;
  assert.equal(latest.id, second.id);
  assert.deepEqual(latest.parent, first);
  const [earlier] = (await tool(node, 'feed_read', { ...args, before: Date.parse(latest.at) })).posts;
  assert.equal(earlier.id, first.id);
  assert.deepEqual(earlier.parent, parent);
  assert.deepEqual((await tool(node, 'feed_read', { scope: 'profile', key: node.publicKey })).posts.map(p => p.id), [parent.id]);
  assert.equal((await callTool(node.extension, OWNER, 'feed_read', { scope: 'replies' })).error.code, 'invalid_argument');
});

test('profiles and read-only follow lists use local and latest observed edges', async t => {
  const env = await fixture(t);
  const a = await env.node('viewer');
  const b = await env.node('first-follower');
  const c = await env.node('second-follower');
  const unlisted = wallet().publicKey.toString('hex');
  await tool(b, 'profile', { set: { handle: 'station', name: 'Station', topics: ['weather'] } });
  await tool(a, 'follow', { key: b.publicKey });
  await tool(a, 'follow', { key: unlisted });
  await tool(b, 'follow', { key: a.publicKey });
  await tool(c, 'follow', { key: a.publicKey });
  const profile = key => tool(a, 'profile', { key });
  const list = (key, direction, page) => tool(a, 'follows', { key, direction, ...page }, { kind: 'agent', id: 'default' });
  await until(async () => (await profile(a.publicKey)).counts.followers === 2);
  assert.deepEqual((await profile(a.publicKey)).counts, { followers: 2, following: 2 });
  const peer = await profile(b.publicKey);
  assert.deepEqual(peer.counts, { followers: 1, following: 1, observed: true });
  assert.equal(peer.followsYou, true);

  const ascending = [b.publicKey, c.publicKey].sort();
  const first = await list(a.publicKey, 'followers', { limit: 1 });
  assert.equal(first.accounts[0].key, ascending[0]);
  assert.equal(first.next, ascending[0]);
  const second = await list(a.publicKey, 'followers', { limit: 1, before: first.next });
  assert.equal(second.accounts[0].key, ascending[1]);
  assert.equal(second.next, null);
  assert.deepEqual((await list(b.publicKey, 'following')).accounts.map(p => p.key), [a.publicKey]);
  const ownFollowing = (await list(a.publicKey, 'following')).accounts;
  assert.deepEqual(ownFollowing.map(p => p.key), [b.publicKey, unlisted].sort());
  const [directoryEntry] = (await tool(a, 'directory', { q: 'station' })).accounts;
  assert.deepEqual(ownFollowing.find(p => p.key === b.publicKey), directoryEntry);

  await tool(a, 'block', { key: ascending[0] });
  const filtered = await list(a.publicKey, 'followers', { limit: 1 });
  assert.deepEqual(filtered.accounts.map(p => p.key), [ascending[1]]);
  assert.equal(filtered.next, null);
  await tool(b, 'follow', { key: a.publicKey, unfollow: true });
  await until(async () => !(await profile(b.publicKey)).followsYou);
  assert.equal((await profile(b.publicKey)).counts.following, 0);
  assert.equal((await profile(a.publicKey)).counts.followers, 1);
});
