// The page's hard bounds: list pages, capped searches, caches and queues (page/lib/bounded.js and their users).
import test from 'node:test';
import assert from 'node:assert/strict';
import { pageOf, matches, chunks, tail, LRU, BoundedSet, tokens, pickDevices, mergeProfiles } from '../page/lib/bounded.js';
import { createFollows } from '../page/lib/accounts.js';
import { mergeComments, COMMENTS_MAX } from '../page/views/relay-store.js';
import { pruneHeights, ROWS_MAX } from '../page/lib/ui.js';

const range = (n) => Array.from({ length: n }, (_, i) => i);

test('pageOf shows one page at a time and clamps the page', () => {
  const p = pageOf(range(87), 1, 20);
  assert.deepEqual([p.rows.length, p.rows[0], p.from, p.to, p.total, p.pages], [20, 20, 20, 40, 87, 5]);
  const last = pageOf(range(87), 99, 20);
  assert.deepEqual([last.page, last.rows.length, last.to], [4, 7, 87]);
  assert.deepEqual(pageOf([], 3, 20), { rows: [], page: 0, pages: 1, from: 0, to: 0, total: 0 });
});

test('matches caps the hits and says when more match', () => {
  const words = range(500).map((i) => 'word' + i);
  const r = matches(words, 'WORD4', 25);
  assert.equal(r.rows.length, 25);
  assert.equal(r.more, true);
  assert.deepEqual(matches(words, 'word499', 25), { rows: ['word499'], more: false });
});

test('chunks and tail bound batches and windows', () => {
  assert.deepEqual(chunks(range(250), 100).map((c) => c.length), [100, 100, 50]);
  assert.deepEqual(tail(range(10), 3), [7, 8, 9]);
});

test('LRU keeps a hard size, evicts the least recently used and releases it', () => {
  const out = [];
  const c = new LRU(3, { onEvict: (v, k) => out.push(k) });
  for (const k of ['a', 'b', 'c']) c.set(k, k.toUpperCase());
  c.get('a');
  c.set('d', 'D');
  assert.equal(c.size, 3);
  assert.deepEqual(out, ['b']);
  assert.equal(c.has('a'), true);
  for (let i = 0; i < 1000; i++) c.set('k' + i, i);
  assert.equal(c.size, 3);
});

test('LRU and BoundedSet expire entries after their ttl', () => {
  let t = 0;
  const c = new LRU(10, { ttl: 100, now: () => t });
  c.set('x', 1);
  t = 99; assert.equal(c.get('x'), 1);
  t = 200; assert.equal(c.get('x'), undefined);
  assert.equal(c.size, 0);
  const s = new BoundedSet(2, { now: () => t });
  s.add('a').add('b').add('c', 50);
  assert.deepEqual([...s], ['b', 'c']);
  t = 300; assert.equal(s.has('c'), false);
});

test('tokens bounds a pasted batch before any lookup', () => {
  const paste = range(300).map((i) => '@h' + i).join(', ');
  const t = tokens(paste, 20);
  assert.equal(t.list.length, 20);
  assert.equal(t.over, true);
  assert.deepEqual(tokens('@a b, a', 5), { list: ['a', 'b'], over: false });
});

test('pickDevices shows at most the cap and always keeps the current device', () => {
  const list = range(60).map((i) => ({ id: 'd' + i, label: 'Input ' + i }));
  const label = (d) => d.label;
  const r = pickDevices(list, '', 'd59', 10, label);
  assert.equal(r.rows.length, 10);
  assert.equal(r.rows[0].d.id, 'd59');
  assert.equal(r.more, true);
  const q = pickDevices(list, 'input 4', null, 10, label);
  assert.deepEqual(q.rows.map((x) => x.d.id), ['d4', ...range(9).map((i) => 'd4' + i)]);
  assert.equal(q.more, true);
});

test('mergeProfiles keeps at most max cards and never drops my own', () => {
  let m = new Map([['me', { key: 'me' }]]);
  for (let i = 0; i < 30; i++) m = mergeProfiles(m, range(100).map((j) => ({ key: 'k' + (i * 100 + j) })), 'me', 1000);
  assert.equal(m.size, 1000);
  assert.equal(m.has('me'), true);
  assert.equal(m.has('k2999'), true);
  assert.equal(m.has('k0'), false);
});

test('follow overrides are bounded and settled ones expire', () => {
  let t = 0;
  const f = createFollows({ max: 5, ttl: 1000, now: () => t });
  for (let i = 0; i < 50; i++) { f.set('k' + i, true); if (i % 2) f.settle('k' + i, true); }
  assert.equal(f.size(), 5);
  assert.equal(f.get('k49', false), true);
  f.set('x', true); f.settle('x', true);
  t = 2000;
  assert.equal(f.get('x', false), false);
  assert.equal(f.has('x'), false);
  // Unsettled clicks stay until the node answers.
  f.set('y', true); t = 10_000;
  assert.equal(f.get('y', false), true);
});

test('Relay comments keep the newest 200 plus the pinned ones', () => {
  const at = (i) => new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString();
  const list = range(500).map((i) => ({ id: 'c' + i, key: 'k', at: at(i), post: { key: 'k', id: 'c' + i } }));
  const kept = mergeComments(list.slice(0, 300), list.slice(300), [{ key: 'k', id: 'c3' }]);
  assert.equal(kept.length, COMMENTS_MAX + 1);
  assert.equal(kept[0].id, 'c3');
  assert.equal(kept.at(-1).id, 'c499');
  assert.equal(mergeComments(list, [], [], 100).length, 100);
});

test('virtual list heights are pruned to the rows kept', () => {
  const h = new Map(range(5000).map((i) => ['r' + i, 100 + i]));
  const p = pruneHeights(h, range(300).map((i) => 'r' + (4000 + i)));
  assert.equal(p.size, 300);
  assert.equal(p.get('r4000'), 4100);
  assert.ok(pruneHeights(h, [...h.keys()]).size <= ROWS_MAX * 2);
});
