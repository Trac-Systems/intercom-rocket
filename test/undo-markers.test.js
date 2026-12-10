import assert from 'node:assert/strict';
import { test } from 'node:test';
import { digest } from '../src/shared.js';
import { COMMUNITY, PUBLIC } from '../src/network.js';
import { UNDO_LIMITS } from '../src/public.js';
import { fixture } from './fixture.js';

// Undo markers (deletes, like withdrawals, note changes, community state, hide/restore) are bounded by refusing new
// ones at capacity. Stored markers are never evicted, so a signed original can never come back on replay.
const keyAt = i => i.toString(16).padStart(64, '0');
const seed = (sql, n, statement, ...args) =>
  sql('WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<?) ' + statement).run(n, ...args);
const count = (sql, from, ...args) => sql('SELECT count(*) AS n FROM ' + from).get(...args).n;
const event = (from, id, fields, ts) => ({ from, id, ts, message: { t: 'rocket_event', v: 1, ...fields } });
const communityId = (author, nonce) => digest(JSON.stringify(['rocket-community-v1', author, nonce]));

async function setup(t, name) {
  const env = await fixture(t);
  const node = await env.node(name);
  const service = node.extension;
  const now = Date.now();
  const receive = (from, id, fields, channel = PUBLIC) =>
    service.store.transaction(() => service.publicEvents.receive(channel, event(from, id, fields, now)));
  return { node, sql: service.sql, service, now, receive };
}

test('early deletes and like withdrawals fill only their own lane; markers for stored posts still land', async t => {
  const { sql, now, receive } = await setup(t, 'undo-early');
  const author = keyAt(1);
  seed(sql, UNDO_LIMITS.delete.early, "INSERT INTO rocket_tombstones(key,id,ts,early) SELECT printf('%064x',i+100),'gone',?,1 FROM seq", now);
  receive(author, 'd1', { kind: 'delete', id: 'never-seen' });
  assert.equal(count(sql, 'rocket_tombstones WHERE key=?', author), 0, 'an early delete is refused when the early lane is full');
  assert.equal(count(sql, 'rocket_tombstones'), UNDO_LIMITS.delete.early, 'no stored delete was dropped');

  sql(`INSERT INTO posts(key,id,t,ts,channel,text,envelope,arrival) VALUES(?,?,'post',?,'soc/public','hello',?,?)`)
    .run(author, 'seen', now, JSON.stringify({ ts: now }), now);
  receive(author, 'd2', { kind: 'delete', id: 'seen' });
  assert.deepEqual({ ...sql('SELECT early FROM rocket_tombstones WHERE key=? AND id=?').get(author, 'seen') }, { early: 0 },
    'a delete for a stored post is admitted while the early lane is full');

  seed(sql, UNDO_LIMITS.unlike.early, `INSERT INTO rocket_like_retractions(author,key,id,event,through,ts,early)
    SELECT printf('%064x',i+100),?,'p',' ',?,?,1 FROM seq`, author, now, now);
  receive(keyAt(2), 'u1', { kind: 'unlike', post: { key: author, id: 'never-seen' }, event: null, through: now });
  assert.equal(count(sql, 'rocket_like_retractions WHERE author=?', keyAt(2)), 0, 'an early withdrawal is refused when full');
  receive(keyAt(2), 'u2', { kind: 'unlike', post: { key: author, id: 'seen' }, event: null, through: now });
  assert.equal(count(sql, 'rocket_like_retractions WHERE author=? AND early=0', keyAt(2)), 1,
    'a withdrawal for a stored post is admitted');
});

test('one author cannot fill the peer lane, and stored markers keep updating at capacity', async t => {
  const { sql, now, receive } = await setup(t, 'undo-author');
  const author = keyAt(3);
  seed(sql, UNDO_LIMITS.note_change.author, `INSERT INTO rocket_note_changes(key,id,text,ts,event,revision,early)
    SELECT ?,printf('n%d',i),NULL,?,'e',?,0 FROM seq`, author, now - 10, now - 10);
  receive(author, 'c1', { kind: 'note_change', id: 'one-more', text: null, revision: now });
  assert.equal(count(sql, 'rocket_note_changes WHERE key=?', author), UNDO_LIMITS.note_change.author, 'per-author cap');
  receive(author, 'c2', { kind: 'note_change', id: 'n1', text: 'restored text', revision: now });
  assert.equal(sql('SELECT text FROM rocket_note_changes WHERE key=? AND id=?').get(author, 'n1').text, 'restored text',
    'a stored marker still takes newer revisions at capacity');

  seed(sql, UNDO_LIMITS.delete.author, "INSERT INTO rocket_tombstones(key,id,ts,early) SELECT ?,printf('p%d',i),?,0 FROM seq", keyAt(4), now);
  receive(keyAt(4), 'd1', { kind: 'delete', id: 'p-extra' });
  assert.equal(count(sql, 'rocket_tombstones WHERE key=?', keyAt(4)), UNDO_LIMITS.delete.author);
});

test('community state and hide/restore are capped without losing a deletion or a hide', async t => {
  const { node, sql, service, now, receive } = await setup(t, 'undo-community');
  const owner = keyAt(5);
  seed(sql, UNDO_LIMITS.community_state.early, `INSERT INTO rocket_community_state(id,key,closed,deleted,ts,event,revision,early)
    SELECT printf('%064x',i+1000),printf('%064x',i+1000),1,1,?,'e',?,1 FROM seq`, now, now);
  receive(owner, 's1', { kind: 'community_state', nonce: 'n1', id: communityId(owner, 'n1'), revision: now, closed: true, deleted: true });
  assert.equal(count(sql, 'rocket_community_state WHERE key=?', owner), 0, 'unknown community state refused when early lane is full');

  const room = communityId(owner, 'room');
  sql("INSERT INTO rocket_communities(id,key,name,moderators,ts,event,joined) VALUES(?,?,'room','[]',?,'event',1)").run(room, owner, now);
  assert.equal(await service.network.join(COMMUNITY + room), true);
  receive(owner, 's2', { kind: 'community_state', nonce: 'room', id: room, revision: now, closed: true, deleted: true });
  assert.equal(count(sql, 'rocket_community_state WHERE id=? AND deleted=1 AND early=0', room), 1, 'known community deletion lands');

  const live = communityId(owner, 'live');
  sql("INSERT INTO rocket_communities(id,key,name,moderators,ts,event,joined) VALUES(?,?,'live','[]',?,'event',1)").run(live, owner, now);
  assert.equal(await service.network.join(COMMUNITY + live), true);
  seed(sql, UNDO_LIMITS.community_moderation.author, `INSERT INTO rocket_community_moderation(community,key,id,hidden,ts,event,early)
    SELECT ?,?,printf('p%d',i),1,?,'e',0 FROM seq`, live, node.publicKey, now - 10);
  receive(owner, 'm1', { kind: 'community_moderation', post: { key: node.publicKey, id: 'p-new' }, hidden: true }, COMMUNITY + live);
  assert.equal(count(sql, 'rocket_community_moderation WHERE community=?', live), UNDO_LIMITS.community_moderation.author);
  receive(owner, 'm2', { kind: 'community_moderation', post: { key: node.publicKey, id: 'p1' }, hidden: false }, COMMUNITY + live);
  assert.equal(sql('SELECT hidden FROM rocket_community_moderation WHERE community=? AND id=?').get(live, 'p1').hidden, 0,
    'a stored hide can still be restored at capacity');
});

test('own undo markers have their own lane and say when it is full', async t => {
  const { node, sql, service, now } = await setup(t, 'undo-own');
  seed(sql, UNDO_LIMITS.delete.own, "INSERT INTO rocket_tombstones(key,id,ts,early) SELECT ?,printf('p%d',i),?,0 FROM seq", node.publicKey, now);
  assert.throws(() => service.publicEvents.send({ kind: 'delete', id: 'another' }), /delete storage is full/);
  assert.equal(count(sql, 'rocket_tombstones'), UNDO_LIMITS.delete.own);
  service.publicEvents.send({ kind: 'delete', id: 'p1' });
  assert.equal(count(sql, 'rocket_tombstones'), UNDO_LIMITS.delete.own, 'repeating a stored delete is allowed');
});
