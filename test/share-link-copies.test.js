import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { shareInfo, parseRoute } from '../src/share-link.js';

const read = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');

test('share-link module: server, page and link page copies are identical', () => {
  const src = read('src/share-link.js');
  assert.equal(read('page/lib/share-link.js'), src, 'page/lib/share-link.js differs: cp src/share-link.js page/lib/');
  assert.equal(read('site/share-link.js'), src, 'site/share-link.js differs: cp src/share-link.js site/');
  assert.doesNotMatch(src, /\bimport\b|document|window|fetch\(|require\(/);
});

test('share-link module works in Node for agent tools', () => {
  const k = 'b'.repeat(64);
  const i = shareInfo('post', { key: k, id: 'x1', channel: 'soc/x', handle: 'ines', untrustedText: 'Tide tables for the week' });
  assert.equal(i.line, '"Tide tables for the week" — @ines https://trac-systems.github.io/intercom-rocket/#/post/' + k + '/x1');
  assert.deepEqual(parseRoute(i.url), { kind: 'post', key: k, id: 'x1' });
});
