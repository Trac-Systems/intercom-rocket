import assert from 'node:assert/strict';
import { test } from 'node:test';
import { digest } from '../src/shared.js';
import { OWNER } from '../src/rocket.js';
import { COMMUNITY, PUBLIC } from '../src/network.js';
import { STORAGE_LIMITS } from '../src/storage-limits.js';
import { callTool } from '../src/tools.js';
import { fixture, tool } from './fixture.js';

const keyAt = i => i.toString(16).padStart(64, '0');
const seed = (sql, n, statement, ...args) =>
  sql('WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<?) ' + statement).run(n, ...args);
const count = (sql, from, ...args) => sql('SELECT count(*) AS n FROM ' + from).get(...args).n;
const clock = () => Date.now();
const event = (from, id, fields, ts = clock()) => ({ from, id, ts, message: { t: 'rocket_event', v: 1, ...fields } });

async function full(node, name, args, label, caller = OWNER) {
  const result = await callTool(node.extension, caller, name, args);
  assert.equal(result.ok, false, name);
  assert.match(result.error.message, label);
}

async function setup(t, name) {
  const env = await fixture(t);
  const node = await env.node(name);
  return { node, sql: node.extension.sql, service: node.extension, now: clock() };
}

test('bookmarks, blocks and mutes refuse new owner rows at capacity and retain existing entries', async t => {
  const { node, sql, now } = await setup(t, 'protected');
  const { post } = await tool(node, 'feed_post', { text: 'A new saved post' });
  seed(sql, STORAGE_LIMITS.bookmarks, "INSERT INTO rocket_bookmarks SELECT ?,printf('p%d',i),? FROM seq", post.key, now);
  seed(sql, STORAGE_LIMITS.blocks, "INSERT INTO rocket_blocks SELECT printf('%064x',i) FROM seq");
  seed(sql, STORAGE_LIMITS.blocks, "INSERT INTO mutes SELECT printf('%064x',i) FROM seq");
  const ref = { key: post.key, id: post.id };
  await full(node, 'bookmark', ref, /Bookmarks storage is full/);
  await full(node, 'block', { key: keyAt(20_000) }, /Block list storage is full/);
  await full(node, 'mute', { key: keyAt(20_000) }, /mute list storage is full/);
  assert.equal(count(sql, 'rocket_bookmarks'), 5000);
  assert.equal(count(sql, 'rocket_blocks'), 10_000);
  assert.equal(count(sql, 'mutes'), 10_000);
  await tool(node, 'bookmark', { key: post.key, id: 'p1', remove: true });
  await tool(node, 'bookmark', ref);
  await tool(node, 'block', { key: keyAt(1), unblock: true });
  await tool(node, 'block', { key: keyAt(20_000) });
  await tool(node, 'mute', { key: keyAt(1), unmute: true });
  await tool(node, 'mute', { key: keyAt(20_000) });
});

test('notifications preserve unread history ahead of read rows and shares retain the newest observations', async t => {
  const { node, sql, now, service } = await setup(t, 'derived');
  seed(sql, STORAGE_LIMITS.notifications, `INSERT INTO rocket_notifications(id,kind,key,ts,read)
    SELECT printf('n%d',i),'mention',?,?,i=1 FROM seq`, keyAt(1), now);
  service.notify({ id: 'last', kind: 'mention', key: keyAt(1), ts: now + 1 });
  assert.equal(count(sql, 'rocket_notifications'), 10_000);
  assert.equal(count(sql, "rocket_notifications WHERE id='n1'"), 0);
  assert.equal(count(sql, "rocket_notifications WHERE id='last' AND read=0"), 1);
  seed(sql, STORAGE_LIMITS.shares, "INSERT INTO rocket_shares SELECT ?,printf('p%d',i),?,? FROM seq", node.publicKey, keyAt(2), now);
  service.onShare({ key: node.publicKey, id: 'last', from: node.social.rootKey, ts: now + 1 });
  assert.equal(count(sql, 'rocket_shares'), 12_000);
  assert.equal(count(sql, "rocket_shares WHERE id='last'"), 1);
});

test('completed translations are trimmed on submit and a full pending queue refuses new work', async t => {
  const { node, sql, now } = await setup(t, 'translate');
  const { post } = await tool(node, 'feed_post', { text: 'Translate this sentence' });
  const ref = { key: post.key, id: post.id };
  seed(sql, STORAGE_LIMITS.translations, `INSERT INTO rocket_translations(key,id,lang,source,requested_at,done_at)
    SELECT ?,printf('p%d',i),'fr','source',?,? FROM seq`, post.key, now - 100, now - 100);
  await tool(node, 'translate', { ...ref, lang: 'fr' });
  await tool(node, 'translate_submit', { translations: [{ ...ref, lang: 'fr', text: 'Une phrase' }] });
  assert.equal(count(sql, 'rocket_translations WHERE done_at IS NOT NULL'), 1000);
  assert.equal((await tool(node, 'translate', { ...ref, lang: 'fr' })).text, 'Une phrase');
  seed(sql, 50, `INSERT INTO rocket_translations(key,id,lang,source,requested_at)
    SELECT ?,printf('p%d',i),'de','source',? FROM seq`, post.key, now);
  await full(node, 'translate', { ...ref, lang: 'de' }, /Translation queue is full/);
  assert.equal(count(sql, 'rocket_translations WHERE done_at IS NULL'), 50);
});

test('impressions, reranks and signals enforce both per-caller and aggregate bounds', async t => {
  const { node, sql, now } = await setup(t, 'history');
  const { post } = await tool(node, 'feed_post', { text: 'A ranking candidate' });
  const ref = { key: post.key, id: post.id };
  for (const [table, extra, name, args, label] of [
    ['rocket_impressions', '', 'feed_seen', { posts: [ref] }, /Impression history/],
    ['rocket_reranks', ',0,NULL,NULL', 'feed_rerank', { posts: [{ ...ref, adjustment: 1 }] }, /Rerank history/],
    ['rocket_signals', ',1,0,0', 'feed_signal', { ...ref, action: 'click' }, /Signal history/],
  ]) {
    seed(sql, 5000, `INSERT INTO ${table} SELECT 'owner/owner',?,printf('p%d',i)${extra},? FROM seq`, post.key, now);
    await full(node, name, args, label);
    assert.equal(count(sql, table), 5000);
    seed(sql, 45_000, `INSERT INTO ${table} SELECT printf('agent/%d',i/5000),?,printf('p%d',i)${extra},? FROM seq`, post.key, now);
    await full(node, name, args, label, { kind: 'agent', id: 'another' });
    assert.equal(count(sql, table), 50_000);
  }
});

test('caller settings, keywords, local lists and mute subscriptions keep saved namespaces on revocation churn', async t => {
  const { node, sql, now } = await setup(t, 'namespaces');
  const key = node.publicKey;
  seed(sql, STORAGE_LIMITS.savedCallers, `INSERT INTO rocket_preferences SELECT printf('agent/%d',i),'{}','[]' FROM seq`);
  seed(sql, STORAGE_LIMITS.savedCallers, `INSERT INTO rocket_keywords SELECT printf('agent/%d',i),'word' FROM seq`);
  seed(sql, STORAGE_LIMITS.savedCallers, `INSERT INTO rocket_local_lists(caller,id,name,members,published,ts,purpose)
    SELECT printf('agent/%d',i),'existing','Saved','[]',0,?,'feed' FROM seq`, now);
  sql(`INSERT INTO rocket_lists(key,id,name,members,published,ts,event,purpose)
    VALUES(?, 'published','Mute list','[]',1,?,'event','mute')`).run(key, now);
  seed(sql, STORAGE_LIMITS.savedCallers, `INSERT INTO rocket_mute_list_subscriptions
    SELECT printf('agent/%d',i),?,'published' FROM seq`, key);
  await full(node, 'ranking_settings', { trustSeeds: [key] }, /Ranking preferences storage is full/);
  await full(node, 'keyword_mutes', { add: ['new'] }, /Keyword mute storage is full/);
  await full(node, 'list_set', { name: 'New list' }, /Local lists storage is full/);
  await full(node, 'mute_list_use', { key, id: 'published' }, /Mute list subscriptions storage is full/);
  const existing = { kind: 'agent', id: '1' };
  await tool(node, 'ranking_settings', { trustSeeds: [key] }, existing);
  assert.deepEqual((await tool(node, 'keyword_mutes', {}, existing)).keywords, ['word']);
  assert.deepEqual((await tool(node, 'lists', {}, existing)).items.map(item => item.id), ['existing']);
  assert.equal((await tool(node, 'mute_list_use', {}, existing)).lists.length, 1);
});

test('action counter admission keeps current-hour counters and makes room when their window ends', async t => {
  const { node, sql, now } = await setup(t, 'counters');
  const hour = Math.floor(now / 3_600_000);
  seed(sql, STORAGE_LIMITS.usage, `INSERT INTO rocket_usage SELECT printf('agent/%d',i),'posting',?,1 FROM seq`, hour);
  await full(node, 'feed_post', { text: 'Full action counter store' }, /action counter storage is full/);
  assert.equal(count(sql, 'rocket_usage'), STORAGE_LIMITS.usage);
  sql("UPDATE rocket_usage SET hour=? WHERE caller='agent/1'").run(hour - 1);
  await tool(node, 'feed_post', { text: 'Counter space has opened' });
  assert.equal(count(sql, 'rocket_usage'), STORAGE_LIMITS.usage);
  assert.equal(count(sql, "rocket_usage WHERE caller='owner/owner'"), 1);
});

test('community catalog evicts eligible peer rows and preserves joined and owned communities', async t => {
  const { node, sql, service, now } = await setup(t, 'catalog');
  seed(sql, 5000, `INSERT INTO rocket_communities(id,key,name,moderators,ts,event,joined)
    SELECT printf('%064x',i),?,'Peer community','[]',?+i,'event',i=1 FROM seq`, keyAt(1), now - 10_000);
  sql("INSERT INTO rocket_communities(id,key,name,moderators,ts,event) VALUES(?,?,'Own','[]',?,'event')")
    .run(keyAt(5100), service.me, now - 999_999);
  const author = keyAt(2);
  const nonce = 'new-community';
  const id = digest(JSON.stringify(['rocket-community-v1', author, nonce]));
  service.store.transaction(() => service.publicEvents.receive(PUBLIC,
    event(author, 'community', { kind: 'community', id, nonce, name: 'New', moderators: [] }, now)));
  assert.equal(count(sql, 'rocket_communities'), 5001);
  for (const preserved of [keyAt(1), keyAt(5100), id]) assert.equal(count(sql, 'rocket_communities WHERE id=?', preserved), 1);
  assert.equal(count(sql, 'rocket_communities WHERE id=?', keyAt(2)), 0);
  seed(sql, 511, `INSERT INTO rocket_communities(id,key,name,moderators,ts,event)
    SELECT printf('%064x',i+10000),?,'Own community','[]',?,'event' FROM seq`, node.publicKey, now);
  await full(node, 'community_create', { name: 'Owner catalog at capacity' }, /Local community storage is full/);
  assert.equal(count(sql, 'rocket_communities WHERE key=?', node.publicKey), 512);
});

test('signed list and pin quotas preserve withdrawals and the owner pin', async t => {
  const { node, sql, service, now } = await setup(t, 'signed');
  const author = keyAt(9000);
  seed(sql, 100, `INSERT INTO rocket_lists(key,id,name,members,published,ts,event,purpose)
    SELECT ?,printf('p%d',i),'Peer lists','[]',1,?,'event','feed' FROM seq`, author, now - 1);
  seed(sql, 5000, `INSERT INTO rocket_pins SELECT printf('%064x',i),'old',?,'event' FROM seq`, now - 1);
  const receive = (from, id, fields) => service.store.transaction(() => service.publicEvents.receive(PUBLIC, event(from, id, fields, now)));
  receive(author, 'overflow', { kind: 'list', id: 'overflow', name: 'Overflow', members: [] });
  receive(author, 'withdraw', { kind: 'list', id: 'p1', remove: true });
  receive(author, 'pin', { kind: 'pin', id: 'a-post' });
  assert.equal(count(sql, 'rocket_lists WHERE key=?', author), 100);
  assert.equal(sql("SELECT removed FROM rocket_lists WHERE key=? AND id='p1'").get(author).removed, 1);
  assert.equal(count(sql, 'rocket_pins'), 5000);
  const { post } = await tool(node, 'feed_post', { text: 'The owner can still pin this post' });
  await tool(node, 'post_pin', { id: post.id });
  assert.equal(sql('SELECT id FROM rocket_pins WHERE key=?').get(node.publicKey).id, post.id);
  seed(sql, 4900, `INSERT INTO rocket_lists(key,id,name,members,published,ts,event,purpose)
    SELECT printf('%064x',i),'list','Peer lists','[]',1,?,'event','feed' FROM seq`, now);
  receive(keyAt(9900), 'catalog-full', { kind: 'list', id: 'list', name: 'New publisher', members: [] });
  assert.equal(count(sql, 'rocket_lists WHERE key<>?', node.publicKey), 5000);
  seed(sql, 2500, `INSERT INTO rocket_lists(key,id,name,members,published,ts,event,purpose)
    SELECT ?,printf('own%d',i),'Own list','[]',1,?,'event','feed' FROM seq`, node.publicKey, now);
  await full(node, 'list_set', { name: 'New own list', publish: true }, /published list storage is full/);
  assert.equal(count(sql, 'rocket_lists WHERE key=?', node.publicKey), 2500);
  assert.equal(count(sql, 'rocket_local_lists'), 0);
});

test('own signed extension count and byte quotas refuse new events without deleting protected history', async t => {
  const { node, sql, now } = await setup(t, 'extension');
  seed(sql, 12_000, `INSERT INTO rocket_extensions(key,id,ts,channel,envelope)
    SELECT ?,printf('v%d',i),?,?,'{}' FROM seq`, node.publicKey, now, PUBLIC);
  await full(node, 'post_pin', { remove: true }, /signed event storage is full/);
  await full(node, 'feed_post', { text: 'Question with no room for a poll', poll: { options: ['A', 'B'], closesAt: now + 60_000 } },
    /signed event storage is full/);
  assert.equal(count(sql, 'posts WHERE key=?', node.publicKey), 0);
  assert.equal(count(sql, 'rocket_extensions WHERE key=?', node.publicKey), 12_000);
  sql('DELETE FROM rocket_extensions WHERE key=?').run(node.publicKey);
  sql("INSERT INTO rocket_extensions(key,id,ts,channel,envelope) VALUES(?, 'budget', ?, ?, zeroblob(?))")
    .run(node.publicKey, now, PUBLIC, 32 * 1024 * 1024);
  await full(node, 'post_pin', { remove: true }, /signed event storage is full/);
  assert.equal(count(sql, 'rocket_extensions WHERE key=?', node.publicKey), 1);
});

test('follow edges preserve the owner and refuse new peer identities above the per-author limit', async t => {
  const { node, sql, service, now } = await setup(t, 'graph');
  const author = keyAt(9000);
  seed(sql, 500, `INSERT INTO rocket_follow_edges SELECT ?,printf('%064x',i),?,1,'event' FROM seq`, author, now - 1);
  service.publicEvents.followEdge({ author, target: keyAt(1000), ts: now, id: 'overflow' });
  service.publicEvents.followEdge({ author, target: keyAt(1), ts: now, id: 'withdraw', following: false });
  await tool(node, 'follow', { key: keyAt(1000) });
  assert.equal(count(sql, 'rocket_follow_edges WHERE author=?', author), 500);
  assert.equal(sql('SELECT following FROM rocket_follow_edges WHERE author=? AND target=?').get(author, keyAt(1)).following, 0);
  seed(sql, 29_500, `INSERT INTO rocket_follow_edges
    SELECT printf('%064x',i+10000),printf('%064x',i),?,1,'event' FROM seq`, now);
  service.publicEvents.followEdge({ author: keyAt(9001), target: keyAt(1000), ts: now + 1, id: 'node-full' });
  assert.equal(count(sql, 'rocket_follow_edges WHERE author<>?', node.publicKey), 30_000);
});

test('votes, reactions, feedback, notes, ratings and edits drop over-limit peer identities', async t => {
  const { node, sql, service, now } = await setup(t, 'peer-evidence');
  const author = keyAt(50_000);
  const post = { key: node.publicKey, id: 'post' };
  const receive = (id, fields, channel = PUBLIC) =>
    service.store.transaction(() => service.publicEvents.receive(channel, event(author, id, fields, now)));
  seed(sql, 2000, `INSERT INTO rocket_votes SELECT ?, 'post',printf('%064x',i),0,?,'event' FROM seq`, post.key, now);
  receive('vote', { kind: 'vote', post, option: 1 });
  assert.equal(count(sql, 'rocket_votes'), 2000);

  const community = keyAt(7001);
  sql("INSERT INTO rocket_communities(id,key,name,moderators,ts,event,joined) VALUES(?,?,'room','[]',?,'event',1)")
    .run(community, node.publicKey, now);
  seed(sql, 4000, `INSERT INTO rocket_community_reactions(community,key,id,author,kind,ts,active,event)
    SELECT ?,?,'post',printf('%064x',i),'like',?,1,'event' FROM seq`, community, post.key, now);
  receive('reaction', { kind: 'community_reaction', post, reaction: 'like', active: true }, COMMUNITY + community);
  assert.equal(count(sql, 'rocket_community_reactions'), 4000);

  seed(sql, 1024, `INSERT INTO rocket_peer_feedback(target,id,author,ts,event,active)
    SELECT ?,'post',printf('%064x',i),?,'event',1 FROM seq`, post.key, now);
  receive('feedback', { kind: 'feedback', ...post, active: true });
  assert.equal(count(sql, 'rocket_peer_feedback'), 1024);

  seed(sql, 256, `INSERT INTO rocket_post_notes SELECT printf('%064x',i),'note',?,'post','body',? FROM seq`, post.key, now);
  receive('note', { kind: 'note', post, text: 'A surplus note' });
  assert.equal(count(sql, 'rocket_post_notes'), 256);

  const note = { key: keyAt(1), id: 'note' };
  seed(sql, 1024, `INSERT INTO rocket_note_ratings(key,id,author,helpful,ts,event,active)
    SELECT ?,'note',printf('%064x',i),1,?,'event',1 FROM seq`, note.key, now);
  receive('rating', { kind: 'note_rate', note, helpful: true });
  assert.equal(count(sql, 'rocket_note_ratings'), 1024);

  seed(sql, 20_000, `INSERT INTO rocket_edits SELECT ?,printf('p%d',i),'old',?,'event' FROM seq`, author, now);
  receive('edit', { kind: 'edit', id: 'unknown-post', text: 'A surplus revision', originalAt: now - 1 });
  assert.equal(count(sql, 'rocket_edits'), 20_000);
  assert.equal(count(sql, 'rocket_extensions'), 0, 'quota rejections did not retain signed receipts');
  const known = keyAt(2);
  service.store.transaction(() => {
    service.publicEvents.receive(COMMUNITY + community, event(known, 'withdraw', { kind: 'community_reaction', post, reaction: 'like', active: false }, now + 1));
    service.publicEvents.receive(PUBLIC, event(known, 'withdraw-feedback', { kind: 'feedback', ...post, active: false }, now + 1));
    service.publicEvents.receive(PUBLIC, event(known, 'withdraw-rating', { kind: 'note_rate', note, helpful: null }, now + 1));
  });
  assert.equal(sql('SELECT active FROM rocket_community_reactions WHERE author=?').get(known).active, 0);
  assert.equal(sql('SELECT active FROM rocket_peer_feedback WHERE author=?').get(known).active, 0);
  assert.equal(sql('SELECT active FROM rocket_note_ratings WHERE author=?').get(known).active, 0);
});

test('Social refuses additional own posts and likes at capacity without deleting retained history', async t => {
  const { node, sql, now } = await setup(t, 'social-history');
  seed(sql, 10_000, `INSERT INTO posts(key,id,channel,t,ts,text,envelope,arrival)
    SELECT ?,printf('p%d',i),?,'post',?,'','{}',i FROM seq`, node.publicKey, 'soc/u/' + node.publicKey, now);
  await full(node, 'feed_post', { text: 'No room for another post' }, /post history storage is full/);
  assert.equal(count(sql, 'posts WHERE key=?', node.publicKey), 10_000);
  sql('DELETE FROM posts WHERE key=?').run(node.publicKey);
  sql(`INSERT INTO posts(key,id,channel,t,ts,text,envelope,arrival) VALUES(?, 'budget', ?, 'post', ?, '', zeroblob(?), 1)`)
    .run(node.publicKey, 'soc/u/' + node.publicKey, now, 64 * 1024 * 1024);
  await full(node, 'feed_post', { text: 'The byte budget is exhausted' }, /post history storage is full/);
  sql('DELETE FROM posts WHERE key=?').run(node.publicKey);
  const other = keyAt(9000);
  seed(sql, 10_000, `INSERT INTO likes(key,target_key,target_id,ts)
    SELECT ?,?,printf('p%d',i),? FROM seq`, node.publicKey, other, now);
  await assert.rejects(node.social.like({ key: other, id: 'new' }), /like history storage is full/);
  assert.equal(count(sql, 'likes WHERE key=?', node.publicKey), 10_000);
});

test('Social preserves direct contacts and cuts dependent replay slots during the post write', async t => {
  const { node, sql, now } = await setup(t, 'social-retention');
  seed(sql, 5000, `INSERT INTO social_contacts(key,seen_at,direct)
    SELECT printf('%064x',i),?,i=1 FROM seq`, now - 100);
  seed(sql, 100, `INSERT INTO social_outbox SELECT printf('post/p%d',i),'{}',?,?+i FROM seq`, now, now - 1000);
  seed(sql, 100, `INSERT INTO social_outbox SELECT printf('share/p%d',i),'{}',?,?+i FROM seq`, now, now - 1000);
  for (const slot of ['card', 'announce', 'banner_ref']) {
    sql("INSERT INTO social_outbox VALUES(?, '{}', ?, ?)").run(slot, now, now);
  }
  assert.equal(await node.social.post('Quoting a retained contact', { quote: { key: keyAt(8500), id: 'old-post' } }), true);
  assert.equal(count(sql, 'social_contacts'), 5000);
  assert.equal(count(sql, 'social_contacts WHERE direct=1'), 2);
  assert.equal(count(sql, "social_outbox WHERE slot LIKE 'post/%'"), 100);
  assert.equal(count(sql, "social_outbox WHERE slot IN ('post/p1','share/p1')"), 0);
  assert.equal(count(sql, "social_outbox WHERE slot IN ('card','announce','banner_ref')"), 3);
});

test('peer quotas apply across different posts, polls and communities while keeping separate owner lanes', async t => {
  const { node, sql, service, now } = await setup(t, 'peer-lanes');
  const from = keyAt(90_000);
  const old = 'retained';
  const post = { key: node.publicKey, id: 'new-target' };
  const room = keyAt(90_001);
  sql("INSERT INTO rocket_communities(id,key,name,moderators,ts,event,joined) VALUES(?,?,'room','[]',?,'event',1)")
    .run(room, node.publicKey, now);
  assert.equal(await service.network.join(COMMUNITY + room), true);
  const rows = [
    ['rocket_votes', 30_000,
      "INSERT INTO rocket_votes SELECT ?, 'retained',printf('%064x',i),0,?,'event' FROM seq",
      { kind: 'vote', post, option: 1 }],
    ['rocket_community_reactions', 30_000,
      "INSERT INTO rocket_community_reactions(community,key,id,author,kind,ts,active,event) SELECT 'old',?,'retained',printf('%064x',i),'like',?,1,'event' FROM seq",
      { kind: 'community_reaction', post, reaction: 'like', active: true }, COMMUNITY + room],
    ['rocket_peer_feedback', 20_000,
      "INSERT INTO rocket_peer_feedback(target,id,author,ts,event,active) SELECT ?,'retained',printf('%064x',i),?,'event',1 FROM seq",
      { kind: 'feedback', key: keyAt(90_010), id: post.id, active: true }],
    ['rocket_post_notes', 20_000,
      "INSERT INTO rocket_post_notes SELECT printf('%064x',i),'retained',?,'retained','body',? FROM seq",
      { kind: 'note', post, text: 'A new note' }],
    ['rocket_note_ratings', 30_000,
      "INSERT INTO rocket_note_ratings(key,id,author,helpful,ts,event,active) SELECT ?,'retained',printf('%064x',i),1,?,'event',1 FROM seq",
      { kind: 'note_rate', note: { key: keyAt(90_002), id: old }, helpful: true }],
  ];
  for (const [table, limit, insert, fields, channel = PUBLIC] of rows) {
    seed(sql, limit, insert, post.key, now);
    service.store.transaction(() => service.publicEvents.receive(channel, event(from, table, fields, now)));
    assert.equal(count(sql, table), limit, table + ' peer lane');
    service.publicEvents.send(fields, channel);
    assert.equal(count(sql, table), limit + 1, table + ' owner lane');
  }
});
