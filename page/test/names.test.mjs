import test from 'node:test';
import assert from 'node:assert/strict';
import { nameOf, handleOf, setNameSource } from '../lib/names.js';

const K = (c) => c.repeat(64);

test('a key-only row takes the name and handle from the profile cache', () => {
  setNameSource(new Map([[K('a'), { key: K('a'), untrustedName: 'Benny', handle: 'benny' }]]), () => assert.fail('no load for a known account'));
  assert.equal(nameOf({ key: K('a') }), 'Benny');
  assert.equal(handleOf({ key: K('a') }), '@benny');
  assert.equal(nameOf({ key: K('a'), author: K('a') }), 'Benny', 'an author that is just the key is not a name');
  assert.equal(nameOf({ key: K('a'), untrustedName: 'Own' }), 'Own', 'the row name wins');
});

test('an unknown account is queued for loading and shows its short key meanwhile', () => {
  const wanted = [];
  setNameSource(new Map(), (k) => wanted.push(k));
  assert.match(nameOf({ key: K('b') }), /^bbbbbb…bbbb$/);
  assert.equal(nameOf({ key: K('c'), handle: 'cee' }, { atHandle: true }), '@cee');
  handleOf({ key: K('d') });
  assert.deepEqual(wanted, [K('b'), K('c'), K('d')]);
});
