import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { MemoryTransport } from '@gator/net';
import { fixture, tool, until, wallet } from './fixture.js';
import { OWNER } from '../src/rocket.js';
import { DAY } from '../src/shared.js';
import { callTool } from '../src/tools.js';

const AGENT = { kind: 'agent', id: 'default' };
const APP = { kind: 'app', id: 'reader' };
const verdict = (item, action, category = 'spam-scams') => ({ item: item.item, action, category, reason: 'Matches the owner’s filter' });
const queue = (node, args) => tool(node, 'filter_queue', args, AGENT);
const latest = async node => (await tool(node, 'feed_read', { scope: 'latest', limit: 100 })).posts;
const knowsPost = (node, { id }) => until(async () => (await latest(node)).some(post => post.id === id));
const settings = (node, set) => tool(node, 'filter_settings', { set });
const refs = items => items.map(({ id }) => id);
async function fail(node, name, args, code, caller = OWNER) {
  assert.equal((await callTool(node.extension, caller, name, args)).error?.code, code, name);
}

test('filtering is off by default and the owner selects categories and reviews undoable verdicts', async t => {
  const env = await fixture(t);
  const owner = await env.node('reader');
  const a = await env.node('author');
  const b = await env.node('sender');
  const c = await env.node('other-writer');
  await tool(a, 'profile', { set: { handle: 'observatory', bio: 'Science dispatches' } });
  await tool(owner, 'follow', { key: a.publicKey });
  await tool(owner, 'follow', { key: c.publicKey });
  const { post } = await tool(a, 'feed_post', { text: 'Cash machine investment offer' });
  const kept = (await tool(c, 'feed_post', { text: 'Telescope guide for the weekend' })).post;
  await knowsPost(owner, post);
  await knowsPost(owner, kept);
  const status = async () => (await tool(owner, 'node_status')).filtering;
  assert.deepEqual(await status(), { enabled: false, queueSize: 0, queueCap: 200, lastRunAt: null });
  assert.deepEqual((await queue(owner)).items, []);
  await fail(owner, 'filter_verdicts', { verdicts: [verdict({ item: 'a'.repeat(64) }, 'keep')] }, 'forbidden', AGENT);
  await fail(owner, 'filter_settings', { set: { enabled: true } }, 'forbidden', AGENT);
  await fail(owner, 'filter_queue', {}, 'forbidden', APP);
  await fail(owner, 'filter_log', {}, 'forbidden', AGENT);
  await fail(owner, 'filter_settings', { set: { categories: ['missing-category'] } }, 'invalid_argument');
  await fail(owner, 'filter_settings', { set: { customCategories: [{ id: 'spam-scams', description: 'Override builtin' }] } }, 'invalid_argument');

  const request = await tool(b, 'dm_send', { key: owner.publicKey, text: 'Buy the automated service', payload: { avoidCopying: true } });
  const requests = async () => (await tool(owner, 'dm_conversations', { requests: true })).conversations;
  await until(async () => (await requests()).some(row => row.id === request.conversation));
  const own = (await tool(owner, 'feed_post', { text: 'Local observing schedule' })).post;
  await knowsPost(c, own);
  await tool(c, 'like', own);
  await until(async () => (await tool(owner, 'notifications')).items.some(row => row.kind === 'like'));
  const customCategories = [{ id: 'sales-pitches', description: 'Unsolicited sales pitches for automated services' }];
  const initial = await settings(owner, { enabled: true, categories: ['spam-scams', 'sales-pitches'], customCategories });
  const { items, settings: configured } = await queue(owner);
  assert.deepEqual(configured, initial);
  assert.equal((await status()).queueSize, 4);
  const first = items.find(row => row.post?.id === post.id);
  const second = items.find(row => row.post?.id === kept.id);
  const dm = items.find(row => row.source === 'dm_request');
  const notification = items.find(row => row.source === 'notification');
  assert.equal(first.untrustedText, 'Cash machine investment offer');
  assert.equal(first.author.untrustedBio, 'Science dispatches');
  assert.equal(dm.untrustedText, 'Buy the automated service');
  assert.equal(dm.message.conversation, request.conversation);
  assert.ok(!JSON.stringify(dm).includes('avoidCopying'));
  assert.equal(notification.notification.kind, 'like');
  const submit = verdicts => tool(owner, 'filter_verdicts', { verdicts }, AGENT);
  await fail(owner, 'filter_verdicts', { verdicts: [verdict(first, 'hide_post'), verdict(dm, 'mute_account', 'nsfw')] }, 'invalid_argument', AGENT);
  assert.equal((await tool(owner, 'filter_log')).items.length, 0);
  await fail(owner, 'filter_verdicts', { verdicts: [verdict(dm, 'hide_post')] }, 'invalid_argument', AGENT);
  const batch = [verdict(first, 'hide_post'), verdict(second, 'keep'), verdict(dm, 'mute_account', 'sales-pitches'), verdict(notification, 'keep')];
  const { items: logged } = await submit(batch);
  assert.deepEqual((await submit(batch)).items, logged);
  assert.ok(!(await latest(owner)).some(row => row.id === post.id));
  assert.ok((await latest(owner)).some(row => row.id === kept.id));
  assert.equal((await tool(owner, 'feed_read', { scope: 'thread', ...post })).posts.length, 0);
  assert.equal((await tool(owner, 'search', { q: 'cash' })).posts.length, 0);
  assert.deepEqual(await requests(), []);
  assert.deepEqual((await queue(owner)).items, []);
  assert.equal((await status()).lastRunAt, logged[0].at);
  assert.equal((await status()).queueSize, 0);
  assert.ok((await latest(c)).some(row => row.id === post.id));
  assert.equal((await tool(owner, 'filter_log', { limit: 2 })).next.before, logged[2].id);
  await settings(owner, { categories: ['spam-scams'] });
  assert.equal((await requests())[0].id, request.conversation);
  await settings(owner, { enabled: false });
  assert.ok((await latest(owner)).some(row => row.id === post.id));
  await settings(owner, { enabled: true });
  assert.ok(!(await latest(owner)).some(row => row.id === post.id));
  await tool(owner, 'filter_undo', { id: logged[0].id });
  assert.ok((await latest(owner)).some(row => row.id === post.id));
  assert.deepEqual((await queue(owner)).items, []);
  assert.ok((await tool(owner, 'filter_log')).items.find(entry => entry.id === logged[0].id).undoneAt);
});

test('agent blocks preserve local history, cannot be confused with manual blocks, and persist after restart', async t => {
  const env = await fixture(t);
  const identity = wallet();
  let owner = await env.node('block-reader', { wallet: identity });
  const sender = await env.node('block-author');
  const { post } = await tool(sender, 'feed_post', { text: 'Automated investment promotion' });
  await knowsPost(owner, post);
  const request = await tool(sender, 'dm_send', { key: owner.publicKey, text: 'Join our automated group' });
  const requests = async () => (await tool(owner, 'dm_conversations', { requests: true })).conversations;
  await until(async () => (await requests()).length);
  await settings(owner, { enabled: true, categories: ['bots-noise'] });
  const { items } = await queue(owner);
  const { items: [entry] } = await tool(owner, 'filter_verdicts', {
    verdicts: [verdict(items.find(row => row.source === 'post'), 'block_account', 'bots-noise')],
  }, AGENT);
  assert.equal((await tool(owner, 'profile', { key: sender.publicKey })).profile.blocked, true);
  assert.deepEqual(await requests(), []);
  assert.deepEqual((await tool(owner, 'notifications')).items, []);
  await fail(owner, 'dm_send', { key: sender.publicKey, text: 'Blocked outbound' }, 'forbidden');
  const next = await tool(sender, 'dm_send', { conversation: request.conversation, text: 'A second incoming request message' });
  await until(() => owner.store.reader.prepare('SELECT 1 FROM rocket_dm_messages WHERE id=?').get(next.id));
  await owner.close();
  owner = await env.node('block-reader', { wallet: identity });
  assert.equal((await tool(owner, 'node_status')).filtering.lastRunAt, entry.at);
  assert.deepEqual(await requests(), []);
  await tool(owner, 'filter_undo', { id: entry.id });
  assert.equal((await requests())[0].id, request.conversation);
  assert.equal((await tool(owner, 'dm_messages', { conversation: request.conversation })).messages.length, 2);
  assert.ok((await latest(owner)).some(row => row.id === post.id));
  assert.equal((await tool(owner, 'notifications')).items.length, 2);
  await tool(owner, 'block', { key: sender.publicKey });
  await tool(owner, 'filter_undo', { id: entry.id });
  assert.equal((await tool(owner, 'profile', { key: sender.publicKey })).profile.blocked, true);
});

test('the pending queue and each verdict batch are bounded; rejected batches leave the queue untouched', async t => {
  const env = await fixture(t);
  const node = await env.node('busy-reader');
  await settings(node, { enabled: true, categories: ['spam-scams'] });
  const author = wallet().publicKey.toString('hex');
  node.store.transaction(db => {
    const insert = db.prepare('INSERT INTO rocket_notifications(id,kind,key,ts) VALUES(?,?,?,?)');
    for (let i = 0; i < 215; i++) insert.run('entry-' + i, 'follow', author, Date.now() - i);
  });
  await fail(node, 'filter_queue', { limit: 51 }, 'invalid_argument', AGENT);
  const { items, queueSize, queueCap } = await queue(node, { limit: 50 });
  assert.equal(items.length, 50);
  assert.equal(queueSize, queueCap);
  assert.equal(queueCap, 200);
  await fail(node, 'filter_verdicts', { verdicts: items.slice(0, 21).map(row => verdict(row, 'keep')) }, 'invalid_argument', AGENT);
  await fail(node, 'filter_verdicts', { verdicts: [verdict({ item: 'f'.repeat(64) }, 'keep')] }, 'conflict', AGENT);
  await fail(node, 'filter_verdicts', { verdicts: [verdict(items[0], 'keep'), verdict(items[0], 'keep')] }, 'invalid_argument', AGENT);
  await tool(node, 'filter_verdicts', { verdicts: items.slice(0, 20).map(row => verdict(row, 'keep')) }, AGENT);
  const remaining = await queue(node, { limit: 50 });
  assert.equal(remaining.queueSize, 195);
  assert.ok(remaining.items.every(row => !items.slice(0, 20).some(judged => judged.item === row.item)));
});

test('signed categorized lists apply only by explicit list and category, support updates and keep the v1 signed account format', async t => {
  const env = await fixture(t);
  const publisher = await env.node('publisher');
  const reader = await env.node('list-reader');
  const a = await env.node('listed-author');
  const b = await env.node('separate-author');
  let legacy;
  if (process.env.ROCKET_017_SOURCE) {
    const { startRocket } = await import(pathToFileURL(join(process.env.ROCKET_017_SOURCE, 'src/rocket.js')));
    const identity = wallet();
    legacy = env.track(await startRocket({ dataDir: join(env.dir, 'rocket-017'), wallet: identity, rootKey: env.rootKey,
      transport: new MemoryTransport({ hub: env.hub, wallet: identity, rootKey: env.rootKey, skipPow: true }),
      proofs: false, batchMs: 25, log: error => t.diagnostic(error.message) }));
  }
  await tool(reader, 'follow', { key: a.publicKey });
  await tool(reader, 'follow', { key: b.publicKey });
  if (legacy) await tool(legacy, 'follow', { key: a.publicKey });
  const listed = (await tool(a, 'feed_post', { text: 'Author on the opt-in mute list' })).post;
  const hidden = (await tool(b, 'feed_post', { text: 'One specific offer matching the reference' })).post;
  const phrase = (await tool(b, 'feed_post', { text: 'Daily promotional newsletter' })).post;
  const unaffected = (await tool(b, 'feed_post', { text: 'The park opens on Friday' })).post;
  for (const post of [listed, hidden, phrase, unaffected]) await knowsPost(reader, post);
  if (legacy) await knowsPost(legacy, listed);
  const draft = { category: 'spam-scams', name: 'x'.repeat(53), accounts: [a.publicKey], posts: [hidden], keywords: ['PROMOTIONAL NEWSLETTER'] };
  await fail(publisher, 'filter_list_publish', draft, 'forbidden', AGENT);
  const { list } = await tool(publisher, 'filter_list_publish', draft);
  const message = publisher.store.reader.prepare(`SELECT json_extract(e.envelope,'$.message') AS message FROM rocket_lists l
    JOIN rocket_extensions e ON e.key=l.key AND e.id=l.event WHERE l.id=?`).get(list.id).message;
  assert.deepEqual(Object.keys(JSON.parse(message)).sort(), ['id', 'kind', 'members', 'name', 'purpose', 't', 'v']);
  assert.deepEqual(JSON.parse(message).members, [a.publicKey]);
  assert.equal(JSON.parse(message).purpose, 'mute');
  assert.equal(JSON.parse(message).name.length, 80);
  const published = async node => (await tool(node, 'lists', { key: publisher.publicKey })).items.find(row => row.id === list.id);
  assert.deepEqual(await until(async () => {
    const row = await published(reader);
    return row && !row.detailsPending && row;
  }), list);
  const id = { key: publisher.publicKey, id: list.id, category: 'spam-scams' };
  assert.deepEqual(await tool(reader, 'filter_list_use'), { lists: [] });
  assert.ok((await latest(reader)).some(row => row.id === listed.id));
  await fail(reader, 'filter_list_use', { ...id, category: 'politics' }, 'invalid_argument');
  await tool(reader, 'filter_list_use', id);
  assert.deepEqual(refs(await latest(reader)), refs([unaffected]));
  assert.equal((await tool(reader, 'node_status')).filtering.enabled, false);
  reader.store.transaction(() => reader.extension.publicEvents.expire(Date.now() + 31 * DAY));
  assert.deepEqual(await published(reader), list);
  assert.deepEqual(refs(await latest(reader)), refs([unaffected]));
  if (legacy) {
    assert.deepEqual((await until(() => published(legacy))).members, [a.publicKey]);
    await tool(legacy, 'mute_list_use', { key: id.key, id: id.id });
    assert.ok(!(await latest(legacy)).some(row => row.id === listed.id));
    await tool(reader, 'filter_list_use', { ...id, remove: true });
    const oldList = (await tool(legacy, 'list_set', { name: 'Legacy mutes', purpose: 'mute', members: [a.publicKey], publish: true })).list;
    await until(async () => (await tool(reader, 'lists', { key: legacy.publicKey })).items.some(row => row.id === oldList.id));
    assert.ok((await latest(reader)).some(row => row.id === listed.id));
    await tool(reader, 'mute_list_use', { key: legacy.publicKey, id: oldList.id });
    assert.ok(!(await latest(reader)).some(row => row.id === listed.id));
    await tool(reader, 'mute_list_use', { key: legacy.publicKey, id: oldList.id, remove: true });
    assert.ok((await latest(reader)).some(row => row.id === listed.id));
    await tool(reader, 'filter_list_use', id);
  }
  await fail(publisher, 'list_set', { id: list.id, remove: true }, 'invalid_argument');
  await tool(publisher, 'filter_list_publish', { id: list.id, category: list.category, accounts: [], posts: [], keywords: ['park opens'] });
  await until(async () => (await published(reader))?.untrustedKeywords[0] === 'park opens');
  assert.deepEqual(new Set(refs(await latest(reader))), new Set(refs([listed, hidden, phrase])));
  await tool(reader, 'filter_list_use', { ...id, remove: true });
  assert.equal((await latest(reader)).length, 4);
  await tool(reader, 'filter_list_use', id);
  await tool(publisher, 'filter_list_publish', { id: list.id, category: list.category, remove: true });
  await until(async () => !(await published(reader)));
  assert.equal((await latest(reader)).length, 4);
  assert.equal((await tool(reader, 'filter_list_use')).lists[0].unavailable, true);
});

test('publishing a category uses only active verdicts from public posts and enforces list bounds', async t => {
  const env = await fixture(t);
  const owner = await env.node('exporter');
  const a = await env.node('public-source');
  const b = await env.node('direct-source');
  await tool(owner, 'follow', { key: a.publicKey });
  const { post } = await tool(a, 'feed_post', { text: 'Public promotion to export' });
  await knowsPost(owner, post);
  await tool(b, 'dm_send', { key: owner.publicKey, text: 'A private pitch' });
  await settings(owner, { enabled: true, categories: ['spam-scams'] });
  const { items } = await until(async () => {
    const result = await queue(owner);
    return result.items.length === 2 && result;
  });
  await tool(owner, 'filter_verdicts', { verdicts: items.map(row => verdict(row, row.source === 'post' ? 'hide_post' : 'mute_account')) }, AGENT);
  await fail(owner, 'filter_list_publish', { name: 'Another category', category: 'politics', fromVerdicts: true }, 'invalid_argument');
  await fail(owner, 'filter_list_publish', { name: 'x'.repeat(54), category: 'spam-scams', accounts: [a.publicKey] }, 'invalid_argument');
  await fail(owner, 'filter_list_publish', { name: 'Too many accounts', category: 'spam-scams', accounts: Array(21).fill(b.publicKey) }, 'invalid_argument');
  const { list, truncated } = await tool(owner, 'filter_list_publish', { category: 'spam-scams', name: 'Public decisions', fromVerdicts: true });
  assert.equal(truncated, false);
  assert.deepEqual(list.posts, [post]);
  assert.deepEqual(list.members, []);
  assert.ok(!JSON.stringify(list).includes(b.publicKey));
  for (let i = 0; i < 5; i++) {
    await tool(owner, 'filter_list_publish', { category: 'spam-scams', name: 'Rate test ' + i, accounts: [a.publicKey] });
  }
  await fail(owner, 'filter_list_publish', { category: 'spam-scams', name: 'Rate test 7', accounts: [a.publicKey] }, 'rate_limited');
  const db = owner.store.writer;
  const write = db.prepare("INSERT INTO rocket_lists VALUES(?,?,?,'[]',1,0,?,?,'mute')");
  for (let i = 0; i < 20; i++) {
    const id = 'rocket-filter-v1.spam-scams.' + i.toString(16).padStart(36, '0');
    write.run(a.publicKey, id, 'Subscription ' + i, Date.now(), 'test-' + i);
    await tool(owner, 'filter_list_use', { key: a.publicKey, id, category: 'spam-scams' });
  }
  await fail(owner, 'filter_list_use', { key: owner.publicKey, id: list.id, category: list.category }, 'rate_limited');
  assert.equal((await tool(owner, 'filter_list_use')).lists.length, 20);
});
