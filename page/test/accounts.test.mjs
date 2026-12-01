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

test('ranked refresh keeps what the reader sees, puts newer rows on top and the rest below', () => {
  const k = (r) => r.id;
  const t = (id, at, x = {}) => ({ id, at: new Date(at * 1000).toISOString(), ...x });
  const old = [t('a', 50), t('b', 40), t('c', 30), t('d', 20)];
  // The node re-ranked (seen posts last), added my new post, lost `c` (muted) and brought in an older `e`.
  const fresh = [t('new', 99), t('e', 10), t('d', 20, { likes: 2 }), t('b', 40), t('a', 50)];
  assert.deepEqual(stableMerge(old, fresh, k).map(k), ['new', 'a', 'b', 'd', 'e']);
  assert.equal(stableMerge(old, fresh, k)[3].likes, 2);
  // An answer cut at the page limit: `c` was pushed past the end, it stays where the reader saw it.
  assert.deepEqual(stableMerge(old, fresh, k, { full: true }).map(k), ['new', 'a', 'b', 'c', 'd', 'e']);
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

test('profileOf: counts and followsYou beside the profile (the node), or inside it (older shape)', async () => {
  const { profileOf } = await import('../lib/accounts.js');
  assert.deepEqual(profileOf({ profile: { key: 'a' }, you: 'me', counts: { followers: 3, following: 1, observed: true }, followsYou: true }),
    { key: 'a', counts: { followers: 3, following: 1, observed: true }, followsYou: true });
  assert.deepEqual(profileOf({ profile: { key: 'a', counts: { followers: 1, following: 2 }, followsYou: false } }), { key: 'a', counts: { followers: 1, following: 2 }, followsYou: false });
  assert.deepEqual(profileOf({ profile: { key: 'me' }, counts: { followers: 0, following: 4 } }), { key: 'me', counts: { followers: 0, following: 4 } });
  assert.equal(profileOf(null), undefined);
});
