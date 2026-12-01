import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFollows, stillRunning, createProfileCache, stableMerge, countText, followersShown, firstUrl } from '../lib/accounts.js';

test('follow overrides show at once and leave once the server agrees after the call settled', () => {
  const f = createFollows();
  let n = 0; f.sub(() => n++);
  assert.equal(f.get('a', false), false);
  f.set('a', true);
  assert.equal(f.get('a', false), true);
  f.seen('a', true); // not settled yet: a stale refetch must not flip it back later
  assert.equal(f.has('a'), true);
  f.settle('a', true);
  f.seen('a', false); // server still old
  assert.equal(f.get('a', false), true);
  f.seen('a', true);
  assert.equal(f.has('a'), false);
  assert.equal(f.get('a', true), true);
  f.set('b', true); f.drop('b');
  assert.equal(f.get('b', false), false);
  assert.ok(n >= 4);
});

test('a timed-out follow is still running, other errors roll back', () => {
  assert.equal(stillRunning({ code: 'unreachable', message: 'Timed out' }), true);
  assert.equal(stillRunning({ code: 'unreachable', message: 'Node not reachable' }), false);
  assert.equal(stillRunning({ code: 'unavailable', message: 'Timed out' }), false);
});

test('profile cache: one request per id, handle answers fill the key, stale refetches only on the next ask', async () => {
  const calls = [];
  const c = createProfileCache(async (id) => { calls.push(id); return { key: id.startsWith('@') ? 'k-' + id.slice(1) : id, n: calls.length }; });
  await Promise.all([c.get('k1'), c.get('k1'), c.get('k1')]);
  assert.deepEqual(calls, ['k1']);
  await c.get('@mara');
  assert.equal(c.peek('k-mara').key, 'k-mara');
  await c.get('k-mara');
  assert.deepEqual(calls, ['k1', '@mara']);
  c.stale();
  assert.deepEqual(calls, ['k1', '@mara']);
  assert.equal(c.peek('k1').n, 1); // old data stays visible while the refetch runs
  await c.get('k1');
  assert.deepEqual(calls, ['k1', '@mara', 'k1']);
  const bad = createProfileCache(async () => { throw new Error('x'); });
  await assert.rejects(bad.get('z'));
  assert.equal(bad.size(), 0);
});

test('ranked refresh keeps what the reader sees and puts new rows on top', () => {
  const k = (r) => r.id;
  const old = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }];
  // The node re-ranked (seen posts last), added my new post and lost `c` (muted).
  const fresh = [{ id: 'new' }, { id: 'd', likes: 2 }, { id: 'b' }, { id: 'a' }];
  assert.deepEqual(stableMerge(old, fresh, k), [{ id: 'new' }, { id: 'a' }, { id: 'b' }, { id: 'd', likes: 2 }]);
  assert.deepEqual(stableMerge([], fresh, k), fresh);
});

test('count labels and optimistic follower counts', () => {
  assert.equal(countText(0), '0');
  assert.equal(countText(1234), '1,234');
  assert.equal(countText(12345), '12.3K');
  assert.equal(countText(4567890), '4.5M');
  assert.equal(followersShown(10, false, true), 11);
  assert.equal(followersShown(10, true, false), 9);
  assert.equal(followersShown(0, true, false), 0);
  assert.equal(followersShown(10, true, true), 10);
});

test('first URL in composer text', () => {
  assert.equal(firstUrl('read https://example.org/a, then'), 'https://example.org/a');
  assert.equal(firstUrl('no link here'), null);
  assert.equal(firstUrl('javascript:alert(1) http://x.y/z.'), 'http://x.y/z');
});
