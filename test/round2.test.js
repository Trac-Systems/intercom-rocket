import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMemoryHub, MemoryTransport } from '@gator/net';
import { validEnvelope } from '../packages/social/src/validate.js';
import { OWNER } from '../src/rocket.js';
import { IMPRESSION_WINDOW } from '../src/shared.js';
import { callTool } from '../src/tools.js';
import { fixture, tool, until, wallet } from './fixture.js';

const AGENT = { kind: 'agent', id: 'default' };
const APP = { kind: 'app', id: 'test-app' };
const latest = (node, ref) => tool(node, 'feed_read', { scope: 'latest' }).then(data =>
  data.posts.find(post => post.key === ref.key && post.id === ref.id));
const denied = (node, caller, operation, args = {}) =>
  callTool(node.extension, caller, operation, args).then(result => result.error?.code);

test('For You fills the feed with recently seen posts and ages impressions without invalidating feeds', async t => {
  let now = Date.now();
  const env = await fixture(t);
  const node = await env.node('ranked', { clock: () => now });
  const first = (await tool(node, 'feed_post', { text: 'Observatory schedule for the open house' })).post;
  const second = (await tool(node, 'feed_post', { text: 'Fresh snowfall at the western station' })).post;
  const ranked = async caller => (await tool(node, 'feed_read', { scope: 'for_you' }, caller)).posts.map(p => p.id);
  const events = [];
  node.extension.on('change', areas => events.push(areas));
  assert.equal((await tool(node, 'feed_seen', { posts: [first] })).marked, 1);
  assert.equal((await tool(node, 'feed_seen', { posts: [first] })).marked, 0);
  assert.deepEqual(await ranked(OWNER), [second.id, first.id]);
  assert.equal((await ranked(AGENT)).length, 2);
  assert.equal((await tool(node, 'feed_seen', { posts: [second] })).marked, 1);
  assert.equal((await ranked(OWNER)).length, 2);
  now += IMPRESSION_WINDOW;
  assert.equal((await tool(node, 'feed_seen', { posts: [second] })).marked, 1);
  assert.deepEqual(await ranked(OWNER), [first.id, second.id]);
  assert.equal(events.length, 0);
});

test('For You retains acknowledged posts when the owner publishes another post', async t => {
  const env = await fixture(t);
  const node = await env.node('for-you-after-post');
  const args = { scope: 'for_you', limit: 100 };
  await tool(node, 'feed_post', { text: 'Opening times for the local library' });
  await tool(node, 'feed_post', { text: 'The tram schedule changes this weekend' });
  const before = (await tool(node, 'feed_read', args)).posts.map(({ key, id }) => ({ key, id }));
  assert.equal(before.length, 2);
  assert.equal((await tool(node, 'feed_seen', { posts: before })).marked, before.length);
  const { post } = await tool(node, 'feed_post', { text: 'The market opens early tomorrow' });
  const after = (await tool(node, 'feed_read', args)).posts.map(({ key, id }) => ({ key, id }));
  assert.deepEqual(after[0], post);
  assert.deepEqual(after.slice(1).map(row => row.id).sort(), before.map(row => row.id).sort());
});

test('agent and app activity preserves reasons, permissions, ordering and DM privacy', async t => {
  const env = await fixture(t);
  const now = Date.now();
  const a = await env.node('activity', { clock: () => now });
  const b = await env.node('peer');
  const own = (await tool(a, 'feed_post', { text: 'Owner prepared the evening telescope' })).post;
  assert.equal((await latest(a, own)).authorKind, 'owner');
  assert.equal(await denied(a, AGENT, 'agent_activity'), 'forbidden');
  assert.equal(await denied(a, APP, 'agent_activity', { includeDmText: true }), 'forbidden');
  assert.equal(await denied(a, AGENT, 'follow', { key: b.publicKey }), 'forbidden');
  assert.equal(await denied(a, AGENT, 'reply', { ...own, text: 'A reply' }), 'forbidden');

  // Simulate the stored owner settings from before the two additional switches existed.
  a.extension.sql("INSERT INTO rocket_settings VALUES('owner',?)")
    .run(JSON.stringify({ agents: { default: { posting: true } }, apps: {} }));
  const inherited = (await tool(a, 'owner_settings')).agents.default;
  assert.equal(inherited.follows, true);
  assert.equal(inherited.replies, true);
  await tool(a, 'owner_settings', { set: { agents: { default: { posting: false, replies: true, follows: true, dm: true } },
    apps: { [APP.id]: { posting: true } } } });
  assert.equal(await denied(a, AGENT, 'feed_post', { text: 'Posting stays disabled' }), 'forbidden');
  assert.equal(await denied(a, APP, 'follow', { key: b.publicKey }), 'forbidden');
  const reason = 'The peer coordinates the observations';
  await tool(a, 'follow', { key: b.publicKey, reason }, AGENT);
  const remote = (await tool(b, 'feed_post', { text: 'Peer reports a clear sky for the session' })).post;
  await until(() => latest(a, remote));
  const reply = (await tool(a, 'reply', { ...remote, text: 'Agent confirms the planned time', reason: 'Respond to a schedule' }, AGENT)).post;
  const wireReply = await until(async () => (await tool(b, 'feed_read', { scope: 'thread', ...remote })).posts.find(p => p.id === reply.id));
  assert.equal(wireReply.authorKind, 'agent');
  assert.equal(wireReply.agent, true);
  const post = (await tool(a, 'feed_post', { text: 'App publishes an instrument observation', reason: 'New measurement' }, APP)).post;
  assert.equal((await until(() => latest(b, post))).authorKind, 'app');
  await tool(a, 'like', { ...remote, reason: 'Acknowledge this reading' }, APP);
  const dm = await tool(a, 'dm_send', { key: b.publicKey, text: 'A simulated private dispatch', payload: { sample: 1 },
    reason: 'Coordinate a test' }, AGENT);
  await tool(a, 'feed_rerank', { posts: [{ ...remote, adjustment: 10, label: 'Priority', summary: 'Recent observation' }] }, AGENT);

  const firstPage = await tool(a, 'agent_activity', { limit: 2 });
  assert.deepEqual(firstPage.items.map(x => x.action), ['rank', 'dm']);
  assert.equal(firstPage.items[0].agent, AGENT.id);
  assert.equal(firstPage.items[0].label, 'Priority');
  assert.equal(firstPage.items[0].untrustedText, 'Priority');
  assert.equal(firstPage.items[0].untrustedReason, 'Recent observation');
  assert.equal(firstPage.items[0].adj, 10);
  const activity = firstPage.items[1];
  assert.equal(activity.messageId, dm.id);
  assert.equal(activity.conversation, dm.conversation);
  assert.deepEqual(activity.recipients, [b.publicKey]);
  assert.equal(activity.payloadPresent, true);
  assert.equal(activity.untrustedText, undefined);
  assert.equal(JSON.stringify(activity).includes('simulated private dispatch'), false);
  const text = await tool(a, 'agent_activity', { limit: 2, includeDmText: true });
  assert.equal(text.items[1].untrustedText, 'A simulated private dispatch');
  const next = (await tool(a, 'agent_activity', firstPage.next)).items;
  assert.deepEqual(next.map(x => [x.action, x.credentialKind]), [['like', 'app'], ['post', 'app'], ['reply', 'agent'], ['follow', 'agent']]);
  assert.equal(next.at(-1).untrustedReason, reason);
  assert.equal(next.at(-1).target.key, b.publicKey);
  assert.match(post.id, /:rocket:app$/u);
});

test('viewer state reads back reactions, bookmarks, votes, notes and signed reports', async t => {
  const env = await fixture(t);
  const aWallet = wallet();
  let a = await env.node('viewer', { wallet: aWallet });
  const b = await env.node('publisher');
  await tool(a, 'follow', { key: b.publicKey });
  const ref = (await tool(b, 'feed_post', { text: 'Choose an observation time for this week',
    poll: { options: ['Morning', 'Evening'], closesAt: Date.now() + 120_000 } })).post;
  const pending = await until(async () => {
    const post = await latest(a, ref);
    return post?.poll && post;
  });
  assert.equal(pending.authorKind, 'owner');
  assert.equal(pending.agent, false);
  assert.equal(pending.liked, false);
  assert.equal(pending.reposted, false);
  assert.equal(pending.bookmarked, false);
  assert.equal(pending.reported, false);
  assert.equal(pending.myVote, null);
  assert.equal(pending.myNote, null);
  assert.deepEqual(pending.myRating, []);
  assert.equal((await tool(a, 'like', ref)).liked, true);
  assert.equal((await tool(a, 'repost', ref)).reposted, true);
  await tool(a, 'bookmark', ref);
  await tool(a, 'poll_vote', { ...ref, option: 0 });

  const { note } = await tool(b, 'note_add', { ...ref, text: 'The evening slot has more visiting observers.' });
  await until(async () => (await tool(a, 'post_notes', ref)).notes.some(row => row.id === note.id));
  assert.equal((await tool(a, 'note_rate', { ...note, helpful: false })).mine, false);
  assert.equal((await tool(a, 'post_notes', ref)).notes.find(row => row.id === note.id).mine, false);
  const myNote = (await tool(a, 'note_add', { ...ref, text: 'The morning slot has a secondary instrument available.' })).note;
  await tool(a, 'feed_signal', { ...ref, action: 'report' });
  await tool(a, 'peer_feedback', ref);
  assert.deepEqual(await tool(a, 'peer_feedback', { ...ref, read: true }, AGENT), { active: true });
  const why = (await tool(a, 'why_post', ref)).ranking;
  assert.equal(why.moderation.reports, 1);
  assert.equal(why.engagementSignals.report, 1);

  await a.close();
  a = await env.node('viewer', { wallet: aWallet });
  const post = await latest(a, ref);
  assert.equal(post.liked, true);
  assert.equal(post.reposted, true);
  assert.equal(post.bookmarked, true);
  assert.equal(post.myVote, 0);
  assert.equal(post.poll.myVote, 0);
  assert.equal(post.reported, true);
  assert.deepEqual(post.myNote, myNote);
  assert.deepEqual(post.myRating, [{ ...note, helpful: false }]);
  const [saved] = (await tool(a, 'bookmarks')).posts;
  assert.equal(saved.bookmarked, true);
  assert.equal((await tool(a, 'search', { q: 'observation time' })).posts.find(row => row.id === ref.id).reported, true);

  assert.equal((await tool(a, 'unlike', ref)).liked, false);
  assert.equal((await tool(a, 'repost', { ...ref, remove: true })).reposted, false);
  await tool(a, 'bookmark', { ...ref, remove: true });
  assert.equal((await tool(a, 'note_rate', { ...note, remove: true })).mine, null);
  await tool(a, 'peer_feedback', { ...ref, remove: true });
  assert.equal((await tool(a, 'peer_feedback', { ...ref, read: true })).active, false);
  const withdrawn = await latest(a, ref);
  assert.equal(withdrawn.liked, false);
  assert.equal(withdrawn.reposted, false);
  assert.equal(withdrawn.bookmarked, false);
  assert.equal(withdrawn.reported, false);
  assert.deepEqual(withdrawn.myRating, []);
  assert.equal((await tool(a, 'post_notes', ref)).notes.find(row => row.id === note.id).mine, null);
  await until(async () => (await tool(b, 'post_notes', ref)).notes.find(row => row.id === note.id).unhelpful === 0);
  const after = (await tool(a, 'why_post', ref)).ranking;
  assert.equal(after.moderation.reports, 0);
  assert.equal(after.engagementSignals.report, 0);
});

test('reordered signed retractions preserve only the most recent reaction', async t => {
  const env = await fixture(t);
  // Use separate hubs to control arrival order while still having the real transport sign each frame.
  const aWallet = wallet();
  const a = await env.node('reactor', { wallet: aWallet,
    transport: new MemoryTransport({ hub: createMemoryHub(), wallet: aWallet, rootKey: env.rootKey, skipPow: true }) });
  const b = await env.node('author');
  const received = [];
  const captures = [];
  a.transport.on('message', (channel, frame) => captures.push({ channel, frame }));
  const sendLike = a.transport.sendPreparedLike.bind(a.transport);
  t.mock.method(a.transport, 'sendPreparedLike', frame => {
    const sent = sendLike(frame);
    if (sent) captures.push({ channel: frame.channel, frame });
    return sent;
  });
  b.transport.on('message', (channel, frame) => received.push({ channel, frame }));
  const ref = (await tool(b, 'feed_post', { text: 'An isolated target for the delivery-order test' })).post;
  await tool(a, 'follow', { key: b.publicKey });
  const original = received.find(row => row.frame.id === ref.id);
  await until(() => a.transport.channels().includes(original.channel));
  a.transport.emit('message', original.channel, original.frame);
  await until(() => latest(a, ref));
  assert.equal(validEnvelope(original.channel, original.frame, env.rootKey), true);
  assert.equal(validEnvelope(original.channel, { ...original.frame, id: original.frame.id.replace(':owner', ':agent') }, env.rootKey), false);

  const likesSent = () => captures.filter(({ frame }) => frame.message.t === 'like');
  const repostsSent = () => captures.filter(({ frame }) => frame.message.t === 'repost' && frame.message.sourceId);
  await tool(a, 'like', ref);
  await tool(a, 'repost', ref);
  await until(() => likesSent().length === 1 && repostsSent().length === 1);
  await tool(a, 'unlike', ref);
  await tool(a, 'unrepost', ref);
  await tool(a, 'like', ref);
  await tool(a, 'repost', ref);
  await until(() => likesSent().length === 2 && repostsSent().length === 2);
  const likes = likesSent();
  const reposts = repostsSent();
  const unlike = captures.find(({ frame }) => frame.message.kind === 'unlike');
  const unrepost = captures.find(({ frame }) => frame.message.kind === 'delete');
  assert.equal(likes.length, 2);
  assert.equal(reposts.length, 2);
  const deliver = ({ channel, frame }) => b.transport.emit('message', channel, frame);
  for (const event of [likes[0], reposts[0], likes[1], reposts[1], unlike, unrepost]) deliver(event);
  await until(() => b.extension.sql('SELECT 1 FROM rocket_like_retractions WHERE author=?').get(a.publicKey));
  assert.equal((await latest(b, ref)).likes, 1);
  assert.equal((await latest(b, ref)).reposts, 1);
  assert.ok(await latest(b, { key: a.publicKey, id: reposts[1].frame.message.sourceId }));
  assert.equal(await latest(b, { key: a.publicKey, id: reposts[0].frame.message.sourceId }), undefined);
});

test('community posts carry signed provenance and reaction withdrawals', async t => {
  const env = await fixture(t);
  const a = await env.node('community-a');
  const b = await env.node('community-b');
  const { community } = await tool(a, 'community_create', { name: 'Field reports' });
  await until(async () => (await tool(b, 'communities')).items.some(row => row.id === community.id));
  await tool(b, 'community_join', { id: community.id });
  await tool(a, 'owner_settings', { set: { agents: { default: { posting: true } } } });
  const args = { text: 'Look for snow flurries in the northern valley', community: community.id };
  const { post } = await tool(a, 'feed_post', args, AGENT);
  assert.equal(await denied(a, AGENT, 'feed_post', args), 'duplicate');
  const card = async node => (await tool(node, 'feed_read', { scope: 'community', id: community.id })).posts.find(row => row.id === post.id);
  assert.equal((await until(() => card(b))).authorKind, 'agent');
  await tool(b, 'like', post);
  await tool(b, 'repost', post);
  assert.equal((await card(b)).liked, true);
  assert.equal((await card(b)).reposted, true);
  await until(async () => {
    const item = await card(a);
    return item.likes === 1 && item.reposts === 1;
  });
  await tool(b, 'unlike', post);
  await tool(b, 'unrepost', post);
  assert.equal((await card(b)).liked, false);
  assert.equal((await card(b)).reposted, false);
  await until(async () => {
    const item = await card(a);
    return item.likes === 0 && item.reposts === 0;
  });
});

test('the owner activity journal keeps at most 2,000 entries and expires old activity', async t => {
  let now = Date.now();
  const env = await fixture(t);
  const node = await env.node('journal', { clock: () => now });
  await node.extension.maintaining;
  const { post } = await tool(node, 'feed_post', { text: 'A stationary target for repeated activity' });
  const entries = Array.from({ length: 100 }, (_, n) => ({ ...post, adjustment: n }));
  for (let i = 0; i < 21; i++) await tool(node, 'feed_rerank', { posts: entries }, AGENT);
  const items = node.extension.sql('SELECT count(*) AS n,min(sequence) AS first FROM rocket_agent_activity').get();
  assert.equal(items.n, 2000);
  assert.equal(items.first, 101);
  assert.equal((await tool(node, 'agent_activity', { limit: 1 })).items[0].adj, 99);
  now += 31 * 86_400_000;
  assert.equal((await tool(node, 'agent_activity')).items.length, 0);
  await node.extension.maintain();
  assert.equal(node.extension.sql('SELECT count(*) AS n FROM rocket_agent_activity').get().n, 0);
});
