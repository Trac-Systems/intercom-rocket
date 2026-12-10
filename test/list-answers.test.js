import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture, tool, wallet } from './fixture.js';

const keyAt = i => i.toString(16).padStart(64, '0');
const keyOf = () => wallet().publicKey.toString('hex');
const now = Date.now();

async function twoPages(node, name, field, args = {}) {
  const first = await tool(node, name, { ...args, limit: 1 });
  assert.equal(first[field].length, 1, name);
  assert.equal(first.more, true, name);
  assert.ok(first.next, name);
  const second = await tool(node, name, { ...args, cursor: first.next, limit: 1 });
  assert.equal(second[field].length, 1, name);
  assert.notDeepEqual(first[field], second[field], name);
  assert.equal(second.more, false, name);
  assert.equal(second.next, null, name);
  return [first[field][0], second[field][0]];
}

test('DM inbox and message cursors preserve timestamp ties and skip unreadable messages', async t => {
  const env = await fixture(t);
  const node = await env.node('dm');
  const firstKey = keyOf();
  const secondKey = keyOf();
  const sent = await tool(node, 'dm_send', { key: firstKey, text: 'first' });
  await tool(node, 'dm_send', { key: firstKey, text: 'second' });
  await tool(node, 'dm_send', { key: secondKey, text: 'a different conversation' });
  const sql = node.extension.sql;
  sql('UPDATE rocket_dm_conversations SET last_at=?').run(now);
  sql('UPDATE rocket_dm_messages SET ts=?').run(now);
  sql(`INSERT INTO rocket_dm_messages(conversation,id,key,ts,ciphertext,read)
    VALUES(?,?,?,?,?,1)`).run(sent.conversation, 'zzzz', firstKey, now, 'broken');
  const conversations = await twoPages(node, 'dm_conversations', 'conversations');
  assert.deepEqual(conversations.map(row => row.id), conversations.map(row => row.id).sort().reverse());
  sql('UPDATE rocket_dm_conversations SET request=1').run();
  await twoPages(node, 'dm_conversations', 'conversations', { requests: true });
  const messages = await twoPages(node, 'dm_messages', 'messages', { conversation: sent.conversation });
  assert.deepEqual(messages.map(row => row.untrustedText).sort(), ['first', 'second']);
});

test('notifications, feeds and bookmarks use eligible lookahead across timestamp ties', async t => {
  const env = await fixture(t);
  const node = await env.node('posts');
  const sql = node.extension.sql;
  const { post: a } = await tool(node, 'feed_post', { text: 'Orchard alpha #apple' });
  const { post: b } = await tool(node, 'feed_post', { text: 'Orchard beta #pear' });
  sql('UPDATE posts SET ts=? WHERE key=?').run(now, node.publicKey);
  for (const id of ['a', 'b']) node.extension.notify({ id, kind: 'mention', key: keyAt(2), ts: now });
  await twoPages(node, 'notifications', 'items');
  await twoPages(node, 'feed_read', 'posts', { scope: 'profile', key: node.publicKey });
  for (const post of [a, b]) await tool(node, 'bookmark', { key: post.key, id: post.id });
  sql('UPDATE rocket_bookmarks SET ts=?').run(now);
  sql('INSERT INTO rocket_bookmarks VALUES(?,?,?)').run(keyAt(2), 'missing', now + 1);
  await twoPages(node, 'bookmarks', 'posts');
  assert.equal((await tool(node, 'trending', { limit: 1 })).more, true);
  assert.equal((await tool(node, 'feed_read', { scope: 'for_you', limit: 1 })).more, true);
  assert.equal((await tool(node, 'search', { q: 'orchard', limit: 1 })).postsMore, true);
  await tool(node, 'reply', { key: a.key, id: a.id, text: 'A reply to the orchard post' });
  const thread = await tool(node, 'feed_read', { scope: 'thread', key: a.key, id: a.id, limit: 1 });
  assert.equal(thread.more, true);
  assert.deepEqual(thread.posts.map(post => post.id), [a.id]);
});

test('directory skips blocked profiles and search and recommendations signal overflow', async t => {
  const env = await fixture(t);
  const node = await env.node('directory');
  const sql = node.extension.sql;
  for (let i = 1; i <= 3; i++) {
    const key = keyAt(i);
    sql('INSERT INTO profiles(key,handle,card,ts,card_id) VALUES(?,?,?,?,?)')
      .run(key, 'orchard' + i, JSON.stringify({ handle: 'orchard' + i }), now, 'card');
    sql('INSERT INTO directory VALUES(?,?,?,?,?,?)').run(key, '[]', now, 'announce', now, now);
  }
  await tool(node, 'block', { key: keyAt(3) });
  await twoPages(node, 'directory', 'accounts', { q: 'orchard' });
  await twoPages(node, 'feed_read', 'accounts', { scope: 'directory', q: 'orchard' });
  assert.equal((await tool(node, 'search', { q: 'orchard', limit: 1 })).accountsMore, true);
  assert.equal((await tool(node, 'who_to_follow', { limit: 1 })).more, true);
});

test('local and published lists support tied timestamps and exact IDs', async t => {
  const env = await fixture(t);
  const node = await env.node('lists');
  const sql = node.extension.sql;
  for (const id of ['first', 'second']) {
    sql(`INSERT INTO rocket_local_lists(caller,id,name,members,published,ts,purpose)
      VALUES('owner/owner',?,?, '[]', 0, ?, 'feed')`).run(id, id, now);
    sql(`INSERT INTO rocket_lists(key,id,name,members,published,ts,event,purpose)
      VALUES(?,?,?, '[]', 1, ?, 'event', 'feed')`).run(node.publicKey, id, id, now);
  }
  await twoPages(node, 'lists', 'items');
  await twoPages(node, 'lists', 'items', { key: node.publicKey });
  assert.deepEqual((await tool(node, 'lists', { id: 'first', limit: 1 })).items.map(row => row.id), ['first']);
});

test('context notes page across tied IDs and per-post ratings report their 100-row cap', async t => {
  const env = await fixture(t);
  const node = await env.node('notes');
  const { post } = await tool(node, 'feed_post', { text: 'The orchard opened in 1980' });
  const ref = { key: post.key, id: post.id };
  const sql = node.extension.sql;
  sql('INSERT INTO rocket_post_notes VALUES(?,?,?,?,?,?)').run(keyAt(1), 'note', post.key, post.id, 'first', now);
  sql('INSERT INTO rocket_post_notes VALUES(?,?,?,?,?,?)').run(keyAt(2), 'note', post.key, post.id, 'second', now);
  await twoPages(node, 'post_notes', 'notes', ref);
  for (let i = 1; i <= 101; i++) {
    if (i > 2) sql('INSERT INTO rocket_post_notes VALUES(?,?,?,?,?,?)').run(keyAt(i), 'note', post.key, post.id, 'context', now);
    sql(`INSERT INTO rocket_note_ratings(key,id,author,helpful,ts,event,active) VALUES(?, 'note', ?, 1, ?, 'event', 1)`)
      .run(keyAt(i), node.publicKey, now);
  }
  const [view] = (await tool(node, 'feed_read', { scope: 'profile' })).posts;
  assert.equal(view.myRating.length, 100);
  assert.equal(view.myRatingMore, true);
});

test('Relay catalog, comments and recordings page tied rows and filter kept recordings first', async t => {
  const env = await fixture(t);
  const node = await env.node('relays');
  const sql = node.extension.sql;
  const relays = node.extension.relays;
  const create = title => tool(node, 'relay_schedule', { title, kind: 'voice', audience: 'private', record: true,
    startsAt: new Date(Date.now() + 60_000).toISOString() });
  const { relay: a } = await create('First room');
  const { relay: b } = await create('Second room');
  sql('UPDATE rocket_relays SET touched=?').run(now);
  await twoPages(node, 'relay_list', 'relays', { scope: 'scheduled' });
  for (const id of ['comment-a', 'comment-b']) relays.thread.put(relays.row(a.id), node.publicKey, {
    id, at: new Date(now).toISOString(), text: id, authorKind: 'owner', epoch: 1,
  });
  await twoPages(node, 'relay_comments', 'comments', { id: a.id });
  sql('INSERT INTO rocket_relay_recordings(relay,owned) VALUES(?,1)').run(a.id);
  sql('INSERT INTO rocket_relay_recordings(relay,kept) VALUES(?,1)').run(b.id);
  await twoPages(node, 'relay_recordings', 'recordings');
  assert.deepEqual((await tool(node, 'relay_recordings', { kept: true, limit: 1 })).recordings.map(row => row.relay.id), [b.id]);
});

test('activity keeps the top 50 groups and posting scans for ten eligible recent posts', async t => {
  const env = await fixture(t);
  const node = await env.node('activity');
  const sql = node.extension.sql;
  const { post } = await tool(node, 'feed_post', { text: 'A published orchard note' });
  const envelope = sql('SELECT envelope FROM posts WHERE key=? AND id=?').get(post.key, post.id).envelope;
  for (let i = 1; i <= 51; i++) {
    const key = keyAt(i);
    sql("INSERT INTO posts(key,id,channel,t,ts,text,envelope,arrival) VALUES(?, 'post', 'soc/post', 'post', ?, '', ?, ?)")
      .run(key, now, envelope, now);
    sql("INSERT INTO likes(key,target_key,target_id,ts) VALUES(?,?, 'post', ?)").run(keyAt(999), key, now);
  }
  assert.equal(node.extension.ranking.activity(now).size, 50);
  for (let i = 0; i < 12; i++) {
    sql("INSERT INTO rocket_agent_activity(ts,agent,kind,action,details) VALUES(?,'default','agent','post',?)")
      .run(now + i, JSON.stringify({ post: i === 11 ? { key: post.key, id: 'removed' } : { key: post.key, id: post.id } }));
  }
  const plan = await tool(node, 'posting');
  assert.equal(plan.recent.length, 10);
  assert.equal(plan.recentMore, true);
});

test('chronological list paging scans past a full batch of hidden posts', async t => {
  const env = await fixture(t);
  const node = await env.node('list-feed');
  const sql = node.extension.sql;
  const { post: first } = await tool(node, 'feed_post', { text: 'A cedar grove' });
  const { post: second } = await tool(node, 'feed_post', { text: 'The orchard has crabapple trees' });
  const { list } = await tool(node, 'list_set', { name: 'A timeline', members: [node.publicKey] });
  await tool(node, 'keyword_mutes', { add: ['hide this'] });
  const envelope = JSON.stringify({ message: { t: 'post', text: 'hide this' } });
  for (let i = 0; i < 101; i++) {
    sql("INSERT INTO posts(key,id,channel,t,ts,text,envelope,arrival) VALUES(?,?,?,'post',?,'hide this',?,?)")
      .run(node.publicKey, 'hidden-' + i, 'soc/u/' + node.publicKey, now + 60_000, envelope, now);
  }
  const posts = await twoPages(node, 'feed_read', 'posts', { scope: 'list', id: list.id });
  assert.deepEqual(posts.map(post => post.id).sort(), [first.id, second.id].sort());
});

test('public Relay comments resume through equal timestamps and IDs across both sources', async t => {
  const env = await fixture(t);
  const node = await env.node('relay-merged-comments');
  const { relay } = await tool(node, 'relay_schedule', { title: 'A public Relay', kind: 'voice',
    startsAt: new Date(Date.now() + 60_000).toISOString() });
  const { post: reply } = await tool(node, 'reply', { ...relay.post, text: 'A public reply' });
  const ts = Date.parse((await tool(node, 'feed_read', { scope: 'replies', key: node.publicKey })).posts[0].at);
  const relays = node.extension.relays;
  relays.thread.put(relays.row(relay.id), node.publicKey, {
    id: reply.id, at: new Date(ts).toISOString(), text: 'A room comment with the same ID', authorKind: 'owner', epoch: 0,
  });
  const comments = await twoPages(node, 'relay_comments', 'comments', { id: relay.id });
  assert.deepEqual(comments.map(comment => comment.text), ['A public reply', 'A room comment with the same ID']);
});
