import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseEmoji, searchEmoji, recentStore, insertAt, uriFromList, readTransfer, CATS, FILE_NOTE } from '../lib/emoji.js';
import { EMOJI } from '../lib/emoji-data.js';

const G = parseEmoji(EMOJI);

test('bundled emoji data: every category, small, no skin-tone variants', () => {
  for (const [id] of CATS.filter(([id]) => id !== 'recent')) assert.ok(G[id]?.length > 50, id);
  assert.equal(G.people[0].e, '😀');
  assert.equal(G.people[0].n, 'grinning face');
  const all = Object.values(G).flat();
  assert.ok(all.length > 1500 && all.length < 2200, String(all.length));
  assert.ok(!all.some((x) => /[\u{1F3FB}-\u{1F3FF}]/u.test(x.e)));
  assert.ok(all.every((x) => x.e && x.n));
  assert.ok(readFileSync(new URL('../lib/emoji-data.js', import.meta.url)).length < 45_000);
});

test('emoji search: word prefixes, best match first, flags by country', () => {
  assert.equal(searchEmoji(G, 'thumbs up')[0].e, '👍');
  assert.equal(searchEmoji(G, 'red heart')[0].e, '❤️');
  assert.ok(searchEmoji(G, 'rocket').some((x) => x.e === '🚀'));
  assert.equal(searchEmoji(G, 'flag germ')[0].e, '🇩🇪');
  assert.equal(searchEmoji(G, 'laugh')[0].n.includes('laugh'), true);
  assert.deepEqual(searchEmoji(G, '   '), []);
  assert.deepEqual(searchEmoji(G, 'zzzqqq'), []);
  assert.ok(searchEmoji(G, 'face', 10).length === 10);
});

test('recently used: newest first, no duplicates, capped; storage errors are ignored', () => {
  const m = new Map();
  const st = { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v) };
  const r = recentStore(st, 'k', 3);
  r.add('😀'); r.add('🚀'); r.add('😀'); r.add('👍'); r.add('🎉');
  assert.deepEqual(r.get(), ['🎉', '👍', '😀']);
  m.set('k', '{bad json');
  assert.deepEqual(r.get(), []);
  const broken = recentStore({ getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); } });
  assert.deepEqual(broken.get(), []);
  assert.deepEqual(broken.add('😀'), ['😀']);
  assert.deepEqual(recentStore(undefined).get(), []);
});

test('insert at the caret, over a selection; links get spaces around them', () => {
  assert.deepEqual(insertAt('hello world', 5, 5, '🚀'), { text: 'hello🚀 world', caret: 7 });
  assert.deepEqual(insertAt('hello world', 6, 11, '🌍'), { text: 'hello 🌍', caret: 8 });
  assert.deepEqual(insertAt('', 0, 0, 'x'), { text: 'x', caret: 1 });
  assert.deepEqual(insertAt('see', 3, 3, 'https://a.example/x', true), { text: 'see https://a.example/x ', caret: 24 });
  assert.deepEqual(insertAt('see  now', 4, 4, 'https://a.example', true), { text: 'see https://a.example now', caret: 21 });
  assert.equal(insertAt('abc', undefined, undefined, '!').text, 'abc!');
});

test('drops and pastes: files first, then uri-list, then a link or text', () => {
  const dt = (data, files = []) => ({ files, items: [], getData: (t) => data[t] || '' });
  assert.deepEqual(readTransfer(dt({ 'text/html': '<img>' }, [{ type: 'image/png' }])), { files: 1, image: true });
  assert.deepEqual(readTransfer(dt({}, [{ type: 'application/pdf' }])), { files: 1, image: false });
  assert.deepEqual(readTransfer({ files: [], items: [{ kind: 'file', type: 'image/gif' }], getData: () => '' }), { files: 1, image: true });
  assert.deepEqual(readTransfer(dt({ 'text/uri-list': '# from a page\r\nhttps://example.org/a\r\nhttps://b.example', 'text/plain': 'Some title' })), { link: 'https://example.org/a' });
  assert.deepEqual(readTransfer(dt({ 'text/plain': '  https://example.org/x  ' })), { link: 'https://example.org/x' });
  assert.deepEqual(readTransfer(dt({ 'text/plain': 'just words' })), { text: 'just words' });
  assert.equal(readTransfer(dt({})), null);
  assert.equal(uriFromList('javascript:alert(1)\nfile:///etc/passwd'), null);
  assert.match(FILE_NOTE, /can’t post image files yet\. Paste a link to the image instead\./);
});
