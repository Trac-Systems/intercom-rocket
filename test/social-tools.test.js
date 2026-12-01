import assert from 'node:assert/strict';
import { once } from 'node:events';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { OWNER } from '../src/rocket.js';
import { callTool } from '../src/tools.js';
import { fixture, tool, until, wallet } from './fixture.js';

test('follow commits within one second while a ten-second join finishes in the background', { timeout: 20_000 }, async t => {
  const env = await fixture(t);
  const a = await env.node('slow-follower');
  const b = await env.node('slow-target');
  const transport = a.social.transport;
  const channel = 'soc/u/' + b.publicKey;
  const join = transport.join.bind(transport);
  const started = Promise.withResolvers();
  t.mock.method(transport, 'join', async (name, policy) => {
    if (name === channel) {
      started.resolve();
      await delay(10_000);
    }
    return join(name, policy);
  });
  const { post } = await tool(b, 'feed_post', { text: 'Field notes from the harbor' });
  await until(() => a.social.postByReference(post));
  const args = { key: b.publicKey };
  const settled = once(a.social, 'follow-settled');
  const changes = [];
  a.extension.on('change', areas => changes.push(areas));
  const start = performance.now();
  assert.deepEqual(await tool(a, 'follow', args), { following: true, changed: true, pending: true });
  const responseMs = performance.now() - start;
  t.diagnostic('Follow tool answered in ' + responseMs.toFixed(1) + ' ms');
  assert.ok(responseMs < 1000);
  assert.equal((await tool(a, 'profile')).counts.following, 1);
  await started.promise;
  assert.equal(transport.channels().includes(channel), false);
  assert.deepEqual(await tool(a, 'follow', args), { following: true, changed: false, pending: true });
  const publishStart = performance.now();
  await tool(a, 'feed_post', { text: 'Posting while discovery is still in flight' });
  await tool(a, 'like', post);
  assert.ok(performance.now() - publishStart < 1000);
  changes.length = 0;
  await settled;
  assert.ok(transport.channels().includes(channel));
  assert.ok(changes.some(areas => areas.includes('feed') && areas.includes('profiles')));
  assert.deepEqual(await tool(a, 'follow', args), { following: true, changed: false, pending: false });
  await until(async () => (await tool(b, 'profile', { key: a.publicKey })).followsYou);
});

test('unfollow supersedes an in-flight join and leaves no transport membership', async t => {
  const env = await fixture(t);
  const a = await env.node('racing-follower');
  const b = await env.node('racing-target');
  const transport = a.social.transport;
  const channel = 'soc/u/' + b.publicKey;
  const join = transport.join.bind(transport);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.mock.method(transport, 'join', async (name, policy) => {
    if (name === channel) {
      entered.resolve();
      await Promise.race([release.promise, delay(2_000, undefined, { ref: false })]);
    }
    return join(name, policy);
  });
  const args = { key: b.publicKey };
  const settled = once(a.social, 'follow-settled');
  try {
    assert.equal((await tool(a, 'follow', args)).pending, true);
    await entered.promise;
    const start = performance.now();
    assert.deepEqual(await tool(a, 'follow', { ...args, unfollow: true }),
      { following: false, changed: true, pending: true });
    assert.ok(performance.now() - start < 1000);
    assert.equal((await tool(a, 'profile')).counts.following, 0);
  } finally { release.resolve(); }
  const [result] = await settled;
  assert.equal(result.following, false);
  assert.equal(transport.channels().includes(channel), false);
  assert.deepEqual(await tool(a, 'follow', { ...args, unfollow: true }), { following: false, changed: false, pending: false });
});

test('like, repost, reply and post answer while the remote inbox join is blocked', async t => {
  const env = await fixture(t);
  const a = await env.node('local-actions');
  const b = await env.node('remote-inbox');
  const { post } = await tool(b, 'feed_post', { text: 'Calibration is complete at the observatory' });
  await until(() => a.social.postByReference(post));
  const channel = 'soc/r/' + b.publicKey;
  const transport = a.social.transport;
  const join = transport.join.bind(transport);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.mock.method(transport, 'join', async (name, policy) => {
    if (name === channel) {
      entered.resolve();
      await Promise.race([release.promise, delay(2_000, undefined, { ref: false })]);
    }
    return join(name, policy);
  });
  const read = node => tool(node, 'feed_read', { scope: 'thread', ...post }).then(value => value.posts[0]);
  const incomingLikes = [];
  b.social.on('activity', ({ envelope }) => {
    if (envelope.message.t === 'like') incomingLikes.push(envelope.id);
  });
  let reply;
  try {
    const start = performance.now();
    assert.deepEqual(await tool(a, 'like', post), { sent: true, liked: true });
    assert.ok(performance.now() - start < 1000);
    await entered.promise;
    const actionsStart = performance.now();
    assert.equal((await read(a)).liked, true);
    assert.equal((await read(b)).likes, 0);
    assert.deepEqual(await tool(a, 'unlike', post), { sent: true, liked: false });
    assert.deepEqual(await tool(a, 'like', post), { sent: true, liked: true });
    assert.deepEqual(await tool(a, 'repost', post), { sent: true, reposted: true });
    ({ post: reply } = await tool(a, 'reply', { ...post, text: 'The northern instruments agree' }));
    await tool(a, 'feed_post', { text: 'Independent update from the field team' });
    assert.deepEqual(await tool(a, 'bookmark', post), { bookmarked: true });
    assert.ok(performance.now() - actionsStart < 1000);
  } finally { release.resolve(); }
  await until(async () => (await read(b)).likes === 1 && (await read(b)).reposts === 1 && b.social.postByReference(reply));
  assert.equal(incomingLikes.length, 1);
});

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
  assert.deepEqual(Object.keys(first).sort(), ['accounts', 'next']);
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
  await tool(a, 'block', { key: ascending[0], unblock: true });
  await tool(b, 'follow', { key: a.publicKey, unfollow: true });
  await until(async () => !(await profile(b.publicKey)).followsYou);
  assert.equal((await profile(b.publicKey)).counts.following, 0);
  assert.equal((await profile(a.publicKey)).counts.followers, 1);
});
