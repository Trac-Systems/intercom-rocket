import { test } from 'node:test';
import assert from 'node:assert/strict';
import { groupNotes } from '../lib/group.js';

const P = { key: 'k', id: 'p1' };
test('likes and reposts of one post and follows collapse; replies do not', () => {
  const g = groupNotes([
    { id: '1', kind: 'like', key: 'a', post: P, at: '3', read: false },
    { id: '2', kind: 'reply', key: 'b', post: { key: 'k', id: 'r' }, at: '2', read: true },
    { id: '3', kind: 'like', key: 'c', post: P, at: '1', read: true },
    { id: '4', kind: 'like', key: 'a', post: P, at: '0', read: true },
    { id: '5', kind: 'follow', key: 'd', at: '0', read: true },
    { id: '6', kind: 'follow', key: 'e', at: '0', read: true },
    { id: '7', kind: 'reply', key: 'f', post: { key: 'k', id: 'r2' }, at: '0', read: true },
  ]);
  assert.deepEqual(g.map((x) => [x.kind, x.keys.join('')]), [['like', 'ac'], ['reply', 'b'], ['follow', 'de'], ['reply', 'f']]);
  assert.equal(g[0].read, false);
  assert.equal(g[0].items.length, 3);
});

test('Relay notifications keep their Relay id and never group', () => {
  const g = groupNotes([
    { id: 'r1/relay_invite/1', kind: 'relay_invite', key: 'a', relay: 'r1', at: '2', read: false },
    { id: 'r2/relay_reminder/live', kind: 'relay_reminder', key: 'b', relay: 'r2', at: '1', read: true },
    { id: 'r3/relay_reminder/live', kind: 'relay_reminder', key: 'b', relay: 'r3', at: '0', read: true },
  ]);
  assert.deepEqual(g.map((x) => [x.kind, x.relay, x.keys[0]]), [['relay_invite', 'r1', 'a'], ['relay_reminder', 'r2', 'b'], ['relay_reminder', 'r3', 'b']]);
});

test('timelines show a post once with every reposter, mine first', async () => {
  const { groupReposts } = await import('../lib/group.js');
  const orig = { key: 'A', id: '1', kind: 'post', at: '2026-12-05T10:00:00Z' };
  const rp = (key, at) => ({ key, id: 'r-' + key, kind: 'repost', target: { key: 'A', id: '1' }, at });
  const other = { key: 'C', id: '9', kind: 'post', at: '2026-12-05T11:30:00Z' };
  const rows = [rp('B', '2026-12-05T12:00:00Z'), other, rp('ME', '2026-12-05T11:00:00Z'), orig, rp('B', '2026-12-05T10:30:00Z')];
  const out = groupReposts(rows, 'ME');
  assert.equal(out.length, 2, 'the post shows once and the other post stays');
  assert.equal(out[0].key, 'B');
  assert.equal(out[0].kind, 'repost');
  assert.deepEqual(out[0].reposters, ['ME', 'B']);
  assert.equal(out[1], other);
  // A post with no reposts and a single repost are unchanged.
  assert.deepEqual(groupReposts([orig], 'ME'), [orig]);
  const single = rp('B', '2026-12-05T12:00:00Z');
  assert.deepEqual(groupReposts([single], 'ME'), [single]);
});
