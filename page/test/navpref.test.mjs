import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readNavPref, saveNavPref, navMode, flipNav, navToggleAttrs, NAV_KEY } from '../lib/navpref.js';

const mem = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), m }; };

test('nav follows the width until the owner chooses', () => {
  assert.equal(navMode(null, false), 'full');
  assert.equal(navMode(null, true), 'rail');
  assert.equal(navMode('min', false), 'rail');
  assert.equal(navMode('full', true), 'full');
});

test('a click stores the opposite of what is shown, and the choice is read back', () => {
  const s = mem();
  assert.equal(readNavPref(s), null);
  saveNavPref(s, flipNav(navMode(null, false)));
  assert.equal(s.m.get(NAV_KEY), 'min');
  assert.equal(navMode(readNavPref(s), false), 'rail');
  saveNavPref(s, flipNav('rail'));
  assert.equal(readNavPref(s), 'full');
  assert.equal(navMode(readNavPref(s), true), 'full');
  s.m.set(NAV_KEY, 'junk');
  assert.equal(readNavPref(s), null);
});

test('storage that throws (private mode, sandbox) is ignored', () => {
  const bad = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); }, removeItem() { throw new Error('denied'); } };
  assert.equal(readNavPref(bad), null);
  assert.doesNotThrow(() => saveNavPref(bad, 'min'));
  assert.equal(readNavPref(undefined), null);
});

test('toggle labels', () => {
  assert.deepEqual(navToggleAttrs('rail'), { expanded: false, label: 'Expand sidebar', tip: 'Expand sidebar' });
  assert.equal(navToggleAttrs('full').expanded, true);
});
