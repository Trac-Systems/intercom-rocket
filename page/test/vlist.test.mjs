import { test } from 'node:test';
import assert from 'node:assert/strict';
import { offsets, indexAt, range, nearEnd } from '../lib/vlist.js';

test('offsets are prefix sums', () => {
  const o = offsets(4, (i) => [10, 20, 30, 40][i]);
  assert.deepEqual([...o], [0, 10, 30, 60, 100]);
  assert.equal(indexAt(o, 0), 0);
  assert.equal(indexAt(o, 29), 1);
  assert.equal(indexAt(o, 30), 2);
  assert.equal(indexAt(o, 1e9), 3);
});

test('range renders only the window plus overscan', () => {
  const o = offsets(10000, () => 100);
  const r = range(o, 50000, 900, 300);
  assert.ok(r.start >= 496 && r.start <= 497, String(r.start));
  assert.ok(r.end - r.start <= 16, `${r.end - r.start} rows`);
  assert.equal(r.padTop, r.start * 100);
  assert.equal(r.padTop + (r.end - r.start) * 100 + r.padBottom, 1e6);
});

test('range at the start and on empty lists', () => {
  assert.deepEqual(range(offsets(0, () => 1), 0, 500), { start: 0, end: 0, padTop: 0, padBottom: 0 });
  const r = range(offsets(3, () => 100), 0, 1000, 0);
  assert.deepEqual([r.start, r.end], [0, 3]);
});

test('nearEnd triggers loading before the bottom', () => {
  const o = offsets(100, () => 100);
  assert.equal(nearEnd(o, 0, 900), false);
  assert.equal(nearEnd(o, 8500, 900, 1200), true);
});
