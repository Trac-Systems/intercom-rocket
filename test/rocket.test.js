import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture, tool, until, wallet } from './fixture.js';
import { callTool, definitions } from '../src/tools.js';
import { OWNER } from '../src/rocket.js';

const AGENT = { kind: 'agent', id: 'default' };
const OTHER = { kind: 'agent', id: 'reviewer' };
const APP = { kind: 'app', id: 'events' };
const expires = () => Date.now() + 2 * 60_000;

test('agents share the feature handlers with the owner and keep local settings scoped', async t => {
  const env = await fixture(t);
  const node = await env.node('owner');
  const self = node.publicKey;
  const denied = (name, args, caller) => callTool(node.extension, caller, name, args);
  assert.equal((await denied('feed_post', { text: 'blocked' }, AGENT)).error.code, 'forbidden');
  assert.equal((await denied('owner_settings', {}, AGENT)).error.code, 'forbidden');
  assert.equal((await denied('dm_send', { key: self, text: 'blocked' }, AGENT)).error.code, 'forbidden');
  assert.equal((await tool(node, 'owner_settings')).agents.default.posting, false);
  await tool(node, 'owner_settings', { set: { agents: { default: { posting: true, postsPerHour: 2 } },
    apps: { events: { posting: false, dm: true, dmsPerHour: 0 } } } });
  assert.equal((await denied('dm_send', { key: self, text: 'paused' }, APP)).error.code, 'rate_limited');
  assert.equal((await denied('feed_post', { text: 'blocked' }, APP)).error.code, 'forbidden');

  await tool(node, 'profile', { set: { handle: 'station', name: 'Orbit', bio: 'Building #intercom', topics: ['rocketry'] } });
  assert.equal((await tool(node, 'profile', { handle: 'station' })).profile.untrustedName, 'Orbit');
  assert.equal((await tool(node, 'directory', { q: 'station' })).accounts[0].key, self);
  const ref = (await tool(node, 'feed_post', { text: 'First launch window #rocket $TAP' }, AGENT)).post;
  const second = (await tool(node, 'feed_post', { text: 'Telescope coordinates #orbit' }, AGENT)).post;
  assert.equal((await denied('feed_post', { text: 'third' }, AGENT)).error.code, 'rate_limited');
  assert.deepEqual((await tool(node, 'feed_read', { scope: 'thread', ...ref })).posts.map(post => post.id), [ref.id]);
  assert.deepEqual((await tool(node, 'search', { q: '#rocket' })).posts.map(post => post.id), [ref.id]);
  assert.equal((await tool(node, 'search', { q: 'Orbit', kind: 'people' })).accounts[0].key, self);
  assert.ok((await tool(node, 'trending')).items.some(row => row.kind === 'ticker' && row.value === 'TAP'));

  await tool(node, 'feed_rerank', { posts: [{ ...second, adjustment: 40, label: 'local priority' }] }, AGENT);
  const ranked = (await tool(node, 'feed_read', { scope: 'for_you' }, AGENT)).posts;
  assert.equal(ranked[0].id, second.id);
  assert.equal(ranked[0].ranking.label, 'local priority');
  assert.equal(ranked[1].ranking.diversityFactor, 0.5);
  assert.equal((await tool(node, 'why_post', second, AGENT)).ranking.agentAdjustment, 40);
  await tool(node, 'feed_signal', { ...ref, action: 'dwell', durationMs: 8000 }, OTHER);
  assert.equal((await tool(node, 'why_post', ref, OTHER)).ranking.engagementSignals.dwell, 8);
  await tool(node, 'ranking_settings', { weights: { like: 2 }, trustSeeds: [self] }, AGENT);
  assert.equal((await tool(node, 'ranking_settings', {}, AGENT)).weights.like, 2);
  assert.equal((await tool(node, 'ranking_settings', {}, OTHER)).weights.like, 0.708);
  assert.equal((await tool(node, 'feed_seen', { posts: [second] }, AGENT)).marked, 1);
  assert.deepEqual((await tool(node, 'feed_read', { scope: 'for_you' }, AGENT)).posts.map(post => post.id), [ref.id, second.id]);
  await tool(node, 'keyword_mutes', { add: ['launch'] }, AGENT);
  assert.equal((await tool(node, 'search', { q: 'rocket' }, AGENT)).posts.length, 0);
  assert.equal((await tool(node, 'search', { q: 'rocket' }, OWNER)).posts.length, 1);

  const list = (await tool(node, 'list_set', { name: 'Launch desks', members: [self] }, AGENT)).list;
  assert.equal((await tool(node, 'lists', {}, OTHER)).items.length, 0);
  assert.equal((await tool(node, 'lists', {}, AGENT)).items[0].id, list.id);
  assert.ok((await tool(node, 'feed_read', { scope: 'list', id: list.id }, AGENT)).posts.some(post => post.id === second.id));
  await tool(node, 'bookmark', ref);
  assert.equal((await tool(node, 'bookmarks')).posts[0].id, ref.id);
  await tool(node, 'post_pin', { id: ref.id });
  assert.deepEqual((await tool(node, 'profile')).profile.pinned, ref);
  await tool(node, 'post_edit', { ...ref, text: 'Updated weather outlook for afternoon' });
  assert.equal((await tool(node, 'search', { q: 'rocket' })).posts.length, 0);
  assert.equal((await tool(node, 'search', { q: 'weather' })).posts[0].id, ref.id);
  await tool(node, 'post_delete', ref);
  assert.equal((await tool(node, 'bookmarks')).posts.length, 0);
  assert.equal((await tool(node, 'profile')).profile.pinned, null);
  assert.equal((await tool(node, 'search', { q: 'weather' })).posts.length, 0);
  assert.deepEqual(Object.keys(node.extension.handlers).sort(), Object.keys(definitions).sort());
});

test('the 48-hour ranking and signed edit window use local time while Latest retains the post', async t => {
  let now = Date.now();
  const env = await fixture(t);
  const node = await env.node('time', { clock: () => now });
  const ref = (await tool(node, 'feed_post', { text: 'A time-bound observation from the launchpad' })).post;
  assert.ok((await tool(node, 'feed_read', { scope: 'for_you' })).posts.some(row => row.id === ref.id));
  now += 49 * 60 * 60_000;
  assert.equal((await tool(node, 'feed_read', { scope: 'for_you' })).posts.length, 0);
  assert.ok((await tool(node, 'feed_read', { scope: 'latest' })).posts.some(row => row.id === ref.id));
  assert.equal((await callTool(node.extension, OWNER, 'post_edit', { ...ref, text: 'Too late' })).error.code, 'conflict');
});

test('signed polls, reactions, lists and community moderation arrive on separate peers', { timeout: 30000 }, async t => {
  const env = await fixture(t);
  const a = await env.node('a');
  const b = await env.node('b');
  const c = await env.node('c');

  await tool(a, 'follow', { key: b.publicKey });
  await until(async () => (await tool(b, 'notifications')).items.some(note => note.kind === 'follow' && note.key === a.publicKey));
  const ref = (await tool(b, 'feed_post', { text: 'Window decision with a clear vote', poll: { options: ['Friday', 'Sunday'], closesAt: expires() } })).post;
  await until(async () => (await tool(a, 'feed_read', { scope: 'following' })).posts.find(row => row.id === ref.id)?.poll);
  await tool(a, 'poll_vote', { ...ref, option: 1 });
  await until(async () => (await tool(b, 'feed_read', { scope: 'latest' })).posts.find(row => row.id === ref.id)?.poll?.options[1].votes === 1);
  await tool(a, 'like', ref);
  const reply = (await tool(a, 'reply', { ...ref, text: 'I will be available at midday' })).post;
  await tool(a, 'repost', ref);
  await tool(a, 'feed_post', { text: 'Quoting the flight schedule with an update', quote: ref });
  await until(async () => {
    const { items } = await tool(b, 'notifications');
    return ['like', 'reply', 'repost', 'quote'].every(kind => items.some(row => row.kind === kind));
  });
  const thread = await tool(b, 'feed_read', { scope: 'thread', ...ref });
  assert.ok(thread.posts.some(row => row.id === reply.id));
  assert.ok(thread.posts.find(row => row.id === ref.id).likes >= 1);
  assert.equal((await tool(b, 'notifications_read', { all: true })).unread, 0);

  const list = (await tool(a, 'list_set', { name: 'Surveyors', members: [b.publicKey], publish: true })).list;
  await until(async () => (await tool(c, 'lists', { key: a.publicKey })).items.some(row => row.id === list.id));
  assert.ok((await tool(c, 'feed_read', { scope: 'list', key: a.publicKey, id: list.id })).posts.some(row => row.id === ref.id));
  await tool(b, 'post_edit', { ...ref, text: 'The precise window decision after feedback' });
  await until(async () => (await tool(c, 'search', { q: 'precise' })).posts.some(row => row.id === ref.id));

  const { community } = await tool(a, 'community_create', { name: 'Flight control', moderators: [b.publicKey] });
  await until(async () => (await tool(b, 'communities')).items.some(row => row.id === community.id));
  await tool(b, 'community_join', { id: community.id });
  await assert.rejects(tool(b, 'community_edit', { id: community.id, name: 'Taken over' }), /founder/);
  await tool(a, 'community_edit', { id: community.id, name: 'Flight control room', description: 'Launch windows and routes' });
  const renamed = async () => (await tool(b, 'communities')).items.find(row => row.id === community.id);
  await until(async () => (await renamed())?.untrustedName === 'Flight control room');
  assert.equal((await renamed()).untrustedDescription, 'Launch windows and routes');
  assert.deepEqual((await renamed()).moderators, [b.publicKey]);
  await tool(a, 'community_edit', { id: community.id, description: '' });
  await until(async () => (await renamed())?.untrustedDescription == null);
  assert.equal((await renamed()).untrustedName, 'Flight control room');
  const shared = (await tool(a, 'feed_post', { text: 'A post for this channel only', community: community.id })).post;
  const communityFeed = node => tool(node, 'feed_read', { scope: 'community', id: community.id });
  await until(async () => (await communityFeed(b)).posts.some(row => row.id === shared.id));
  const comment = (await tool(b, 'reply', { ...shared, text: 'Tracking this route' })).post;
  await tool(b, 'like', shared);
  await until(async () => (await communityFeed(a)).posts.find(row => row.id === shared.id)?.likes === 1);
  assert.ok((await tool(a, 'feed_read', { scope: 'thread', ...shared })).posts.some(row => row.id === comment.id));
  assert.deepEqual((await tool(a, 'feed_read', { scope: 'replies', key: b.publicKey })).posts
    .find(row => row.id === comment.id)?.parent, shared);
  assert.ok(!(await tool(c, 'search', { q: 'tracking' })).posts.some(row => row.id === comment.id));
  await tool(b, 'community_moderate', { id: community.id, post: comment, action: 'hide_post' });
  await until(async () => !(await communityFeed(a)).posts.some(row => row.id === comment.id));
  // The founder and moderators see what was hidden, so they can restore it; nobody else can list it.
  const hiddenFeed = node => tool(node, 'feed_read', { scope: 'community', id: community.id, hidden: true });
  await until(async () => (await hiddenFeed(a)).posts.some(row => row.id === comment.id));
  assert.ok((await hiddenFeed(b)).posts.some(row => row.id === comment.id));
  assert.ok(!(await hiddenFeed(a)).posts.some(row => row.id === shared.id));
  await tool(c, 'community_join', { id: community.id });
  await assert.rejects(hiddenFeed(c), /moderators/);
  await tool(c, 'community_join', { id: community.id, leave: true });
  await tool(a, 'community_moderate', { id: community.id, post: comment, action: 'restore_post' });
  await until(async () => (await communityFeed(b)).posts.some(row => row.id === comment.id));
  await until(async () => !(await hiddenFeed(a)).posts.some(row => row.id === comment.id));
  await tool(a, 'block', { key: b.publicKey });
  assert.ok(!(await communityFeed(a)).posts.some(row => row.id === comment.id));
  await tool(a, 'block', { key: b.publicKey, unblock: true });
  assert.ok((await communityFeed(a)).posts.some(row => row.id === comment.id));
  await tool(b, 'post_delete', ref);
  await until(async () => !(await tool(c, 'search', { q: 'precise' })).posts.some(row => row.id === ref.id));
});

test('For You uses social proof, mutual follows and personalized trust before ranking', { timeout: 40000 }, async t => {
  const env = await fixture(t);
  const [a, b, c, stranger] = await Promise.all(['reader', 'friend', 'neighbor', 'stranger'].map(name => env.node(name)));
  await tool(a, 'follow', { key: b.publicKey });
  await tool(b, 'follow', { key: a.publicKey });
  await tool(b, 'follow', { key: c.publicKey });
  const connected = (await tool(c, 'feed_post', { text: 'Coordinates from a trusted second-degree observer' })).post;
  const unrelated = (await tool(stranger, 'feed_post', { text: 'Unsolicited bulk message down the link' })).post;
  await until(async () => (await tool(a, 'feed_read', { scope: 'latest' })).posts.some(row => row.id === unrelated.id));
  await until(async () => (await tool(b, 'feed_read', { scope: 'following' })).posts.some(row => row.id === connected.id));
  await tool(b, 'repost', connected);
  const parent = (await tool(a, 'feed_post', { text: 'Let us check that this branch stays connected' })).post;
  await until(async () => (await tool(b, 'feed_read', { scope: 'following' })).posts.some(row => row.id === parent.id));
  const reply = (await tool(b, 'reply', { ...parent, text: 'The branch is connected through the current route' })).post;
  const ranked = await until(async () => {
    const { posts } = await tool(a, 'feed_read', { scope: 'for_you' });
    return posts.some(row => row.id === connected.id && row.ranking.source === 'social_proof') &&
      posts.some(row => row.id === reply.id) && posts;
  });
  assert.equal(ranked.find(row => row.id === reply.id).ranking.mutualFactor, 15);
  assert.ok(ranked.find(row => row.id === connected.id).ranking.trust > 0);
  assert.ok(!ranked.some(row => row.id === unrelated.id));
  await tool(a, 'feed_seen', { posts: [parent] });
  const after = (await tool(a, 'feed_read', { scope: 'for_you' })).posts;
  assert.ok(after.findIndex(row => row.id === connected.id) < after.findIndex(row => row.id === parent.id));
  assert.ok((await tool(a, 'who_to_follow')).accounts.some(row => row.key === c.publicKey));

  await tool(b, 'peer_feedback', connected);
  await until(async () => (await tool(a, 'feed_read', { scope: 'for_you' })).posts.find(row =>
    row.id === connected.id)?.ranking.moderation.reports > 0);
  const list = (await tool(b, 'list_set', { name: 'Muted senders', purpose: 'mute', members: [c.publicKey], publish: true })).list;
  await until(async () => (await tool(a, 'lists', { key: b.publicKey })).items.some(row => row.id === list.id && row.purpose === 'mute'));
  await tool(a, 'mute_list_use', { key: b.publicKey, id: list.id }, AGENT);
  assert.ok(!(await tool(a, 'feed_read', { scope: 'latest' }, AGENT)).posts.some(row => row.id === connected.id));
  assert.ok((await tool(a, 'feed_read', { scope: 'latest' }, OTHER)).posts.some(row => row.id === connected.id));
  await tool(a, 'mute_list_use', { key: b.publicKey, id: list.id, remove: true }, AGENT);
  assert.ok((await tool(a, 'feed_read', { scope: 'latest' }, AGENT)).posts.some(row => row.id === connected.id));

  const { note } = await tool(b, 'note_add', { ...connected, text: 'The coordinates describe a test region.' });
  await tool(a, 'follow', { key: stranger.publicKey });
  await tool(stranger, 'follow', { key: c.publicKey });
  for (const node of [a, c, stranger]) {
    await until(async () => (await tool(node, 'post_notes', connected)).notes.some(row => row.id === note.id));
    await tool(node, 'note_rate', { ...note, helpful: true });
  }
  const supported = await until(async () => (await tool(a, 'post_notes', connected)).notes.find(row => row.id === note.id && row.bridging));
  assert.equal(supported.helpful, 3);
});

test('encrypted outbox survives restart, requests and group DMs have local read state', { timeout: 45000 }, async t => {
  const env = await fixture(t);
  const aWallet = wallet();
  const bWallet = wallet();
  const key = bWallet.publicKey.toString('hex');
  let a = await env.node('a', { wallet: aWallet });
  const out = await tool(a, 'dm_send', { key, text: 'Offline note', payload: { activity: 'meet', version: 2 } });
  assert.equal((await tool(a, 'dm_messages', { conversation: out.conversation })).messages[0].delivery, 'queued');
  const packet = a.store.reader.prepare('SELECT ciphertext FROM rocket_dm_outbox').get().ciphertext;
  assert.equal(Buffer.from(packet, 'base64url').includes(Buffer.from('Offline note')), false);
  await a.close();
  a = await env.node('a', { wallet: aWallet });
  const b = await env.node('b', { wallet: bWallet });
  const request = await until(async () => (await tool(b, 'dm_conversations', { requests: true })).conversations[0], { timeout: 20000 });
  assert.equal(request.id, out.conversation);
  assert.equal((await tool(b, 'dm_messages', { conversation: request.id })).messages[0].untrustedPayload.activity, 'meet');
  assert.equal((await tool(b, 'dm_conversations')).conversations.length, 0);
  await tool(b, 'dm_request', { conversation: request.id, accept: true });
  assert.equal((await tool(b, 'dm_read', { conversation: request.id })).marked, 1);
  assert.equal((await tool(b, 'notifications')).unread, 0);
  await until(async () => (await tool(a, 'dm_messages', { conversation: request.id })).messages[0].delivery === 'delivered');
  assert.equal((await tool(b, 'dm_messages', { conversation: request.id })).messages.length, 1);

  const c = await env.node('c');
  const { conversation } = await tool(a, 'dm_group_create', { members: [b.publicKey, c.publicKey], title: 'Navigators' });
  await tool(a, 'dm_send', { conversation: conversation.id, text: 'Check the route' });
  await until(async () => (await tool(b, 'dm_conversations', { requests: true })).conversations.find(row => row.id === conversation.id));
  const cRoom = await until(async () => (await tool(c, 'dm_conversations', { requests: true })).conversations.find(row => row.id === conversation.id));
  assert.equal(cRoom.untrustedTitle, 'Navigators');
  assert.equal(cRoom.members.length, 3);
  await tool(c, 'dm_request', { conversation: cRoom.id, accept: false });
  assert.equal((await tool(c, 'dm_conversations', { requests: true })).conversations.length, 0);
  await tool(b, 'block', { key: a.publicKey });
  assert.equal((await tool(b, 'dm_conversations')).conversations.length, 0);
  assert.equal((await callTool(b.extension, OWNER, 'dm_send', { key: a.publicKey, text: 'forbidden' })).error.code, 'forbidden');
});
