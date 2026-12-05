import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseRoute, routeOf, shareUrl, localUrl, snippet, cleanLine, cut, shareInfo, imageText, hiddenPost, postShareable, SITE, LOCAL } from '../lib/share-link.js';
import { rememberRoute, takeRoute, noRoute, PENDING_KEY, PENDING_MS } from '../lib/pending.js';

const K = 'a'.repeat(64), K2 = '0123456789abcdef'.repeat(4);
const PID = K + ':1767225600000:x1:rocket:owner';
const post = (o = {}) => ({ key: K, id: 'p1', channel: 'soc/u/' + K, handle: 'mara', untrustedText: 'Hello there', ...o });

test('URL building: each public kind, fragment only, canonical routes', () => {
  assert.equal(shareUrl({ kind: 'post', key: K, id: PID }), SITE + '#/post/' + K + '/' + PID);
  assert.equal(shareUrl({ kind: 'profile', key: K }), SITE + '#/p/' + K);
  assert.equal(shareUrl({ kind: 'community', id: K2 }), SITE + '#/communities/' + K2);
  assert.equal(shareUrl({ kind: 'list', key: K, id: 'l1' }), SITE + '#/lists/l1?by=' + K);
  assert.equal(localUrl({ kind: 'post', key: K, id: 'p1' }), LOCAL + '#/post/' + K + '/p1');
  assert.equal(SITE, 'https://trac-systems.github.io/intercom-rocket/');
  assert.equal(LOCAL, 'http://127.0.0.1:7421/');
  for (const bad of [{ kind: 'post', key: K, id: 'a/b' }, { kind: 'post', key: 'A'.repeat(64), id: 'p' }, { kind: 'dm', id: 'x' },
    { kind: 'list', key: K, id: '' }, { kind: 'community', id: 'abc' }, null, 'post'])
    assert.equal(shareUrl(bad), null, JSON.stringify(bad));
});

test('fragment validation: strict, round trips, everything else is null', () => {
  assert.deepEqual(parseRoute('#/post/' + K + '/' + PID), { kind: 'post', key: K, id: PID });
  assert.deepEqual(parseRoute('#/post/' + K + '/' + encodeURIComponent(PID)), { kind: 'post', key: K, id: PID });
  assert.deepEqual(parseRoute('#/u/' + K), { kind: 'profile', key: K });
  assert.deepEqual(parseRoute('p/' + K), { kind: 'profile', key: K });
  assert.deepEqual(parseRoute(SITE + '#/communities/' + K2), { kind: 'community', id: K2 });
  assert.deepEqual(parseRoute('#/lists/l1?by=' + K), { kind: 'list', key: K, id: 'l1' });
  for (const r of ['post/p1', 'communities/l1', 'lists/l1', 'p/' + K + '/x', 'p/' + K.toUpperCase()])
    assert.equal(routeOf(parseRoute(r)), null, r);
  const bad = ['', '#', '#/', '#/messages/abc', '#/bookmarks', '#/me', '#/settings', '#/lists', '#/communities',
    '#/post/' + K, '#/post/' + K + '/', '#/post/' + K + '/p1/x', '#/post/' + K + '/p1?x=1', '#/post/' + K.slice(1) + '/p1',
    '#/post/' + K + '/<img src=x>', '#/post/' + K + '/%E0%A4%A', '#/post/' + K + '/' + 'x'.repeat(193),
    '#/p/' + K + '?ticket=abc', '#/lists/l1?by=' + K + '&x=1', '#/lists/l1?by=xyz', '#/communities/' + K + '/members',
    '#//p/' + K, '#/p//' + K, '#/post/' + K + '/p%2F1', '#/p/' + K + '\n', 'javascript:alert(1)//#/p/x', '#/post/' + K + '/' + 'a'.repeat(600),
    null, undefined, 42, {}];
  for (const b of bad) assert.equal(parseRoute(b), null, String(b));
});

test('snippet: strips control, bidi and zero-width characters', () => {
  assert.equal(cleanLine('a\u0000b\u0007c\u001bd\u007fe\u0085f'), 'a b c d e f');
  assert.equal(cleanLine('a‪b‫c‬d‭e‮f⁦g⁧h⁨i⁩j'), 'abcdefghij');
  assert.equal(cleanLine('a​b‌c‍d⁠e﻿f‎g‏h'), 'abcdefgh');
  assert.equal(cleanLine('one\ntwo\r\nthree\tfour   five'), 'one two three four five');
  assert.equal(cleanLine('lone \ud800 surrogate'), 'lone � surrogate');
});

test('snippet: removes URLs and @mentions, keeps the item’s own words', () => {
  assert.equal(snippet('Read https://example.com/a?b=1 and www.example.org now'), 'Read and now');
  assert.equal(snippet('@mara @noor_2 thanks for the notes, @felix'), 'thanks for the notes,');
  assert.equal(snippet('mail me at a@b.example'), 'mail me at a@b.example');
  assert.equal(snippet('#gardening and $tags stay'), '#gardening and $tags stay');
  assert.equal(snippet(''), '');
  assert.equal(snippet(undefined), '');
  assert.equal(snippet('https://only.example'), '');
});

test('snippet: one line, max 140 characters, cut at a word', () => {
  const long = 'Morning walk notes: the river was high after the rain, herons on the far bank, and the bakery on the corner finally reopened with the same bread as before. Worth the detour.';
  const s = snippet(long);
  assert.ok([...s].length <= 140, s.length);
  assert.ok(s.endsWith('…'));
  assert.ok(long.startsWith(s.slice(0, -1)));
  assert.equal(long[s.length - 1], ' ', 'cut lands on a word boundary');
  assert.equal(cut('x'.repeat(200), 10), 'x'.repeat(9) + '…');
  assert.equal([...snippet('🌱'.repeat(200))].length, 140);
  assert.equal(snippet('short text'), 'short text');
});

test('shareInfo: post snippet format, handle, link', () => {
  const i = shareInfo('post', post({ untrustedText: 'New trail map is up\nwith @noor https://maps.example/x' }));
  assert.equal(i.title, 'A post on Rocket');
  assert.equal(i.text, '"New trail map is up with" — @mara');
  assert.equal(i.url, SITE + '#/post/' + K + '/p1');
  assert.equal(i.line, '"New trail map is up with" — @mara ' + i.url);
  assert.ok(!/\n/.test(i.line));
  assert.equal(shareInfo('post', post({ handle: 'Bad Handle!' })).text, '"Hello there"');
  assert.equal(shareInfo('post', post({ handle: 'Mara' })).text, '"Hello there" — @mara');
});

test('shareInfo: sensitive or warned posts share the link only; deleted and private ones nothing', () => {
  for (const f of ['sensitive', 'nsfw', 'spoiler', 'contentWarning', 'cw']) {
    const i = shareInfo('post', post({ [f]: f === 'contentWarning' || f === 'cw' ? 'spoilers' : true }));
    assert.equal(i.text, '', f);
    assert.equal(i.line, i.url, f);
    assert.equal(imageText(post({ [f]: true })), '', f);
    assert.ok(hiddenPost(post({ [f]: true })));
  }
  assert.equal(shareInfo('post', post({ deleted: true })), null);
  assert.equal(shareInfo('post', post({ channel: 'soc/d/abc' })), null);
  assert.equal(shareInfo('post', post({ channel: undefined })), null);
  assert.ok(postShareable(post({ channel: 'soc/c/' + K2 })));
  assert.ok(postShareable(post({ channel: 'soc/x' })));
  assert.equal(shareInfo('dm', post()), null);
  assert.equal(shareInfo('bookmark', post()), null);
});

test('shareInfo: profiles, communities and published lists', () => {
  const pr = shareInfo('profile', { key: K, handle: 'mara', untrustedName: 'Mara‮ Lindqvist', untrustedBio: 'Gardens, maps\nand cold coffee. @noor https://x.example' });
  assert.equal(pr.text, 'Mara Lindqvist (@mara): Gardens, maps and cold coffee.');
  assert.equal(pr.url, SITE + '#/p/' + K);
  assert.equal(pr.title, 'A profile on Rocket');
  assert.equal(shareInfo('profile', { key: K }).line, SITE + '#/p/' + K);
  const c = shareInfo('community', { id: K2, untrustedName: 'Night sky', untrustedDescription: 'Photos and notes from clear nights.' });
  assert.equal(c.line, 'Night sky: Photos and notes from clear nights. ' + SITE + '#/communities/' + K2);
  assert.equal(c.title, 'A community on Rocket');
  const l = shareInfo('list', { id: 'l1', key: K, published: true, untrustedName: 'Bread bakers', handle: 'mara' });
  assert.equal(l.line, 'Bread bakers, a list by @mara ' + SITE + '#/lists/l1?by=' + K);
  assert.equal(shareInfo('list', { id: 'l2', key: K, published: false, untrustedName: 'Private' }), null);
  const longBio = shareInfo('profile', { key: K, untrustedName: 'N'.repeat(80), untrustedBio: 'word '.repeat(80) });
  assert.ok(!/\s{2}|\n/.test(longBio.text));
  assert.ok([...longBio.text].length <= 50 + 2 + 140);
});

test('imageText: up to ~280 characters of the post’s own text', () => {
  const t = imageText(post({ untrustedText: 'word '.repeat(100) }));
  assert.ok([...t].length <= 280 && t.endsWith('…'));
  assert.equal(imageText(post({ channel: 'soc/d/x' })), '');
});

const mem = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), m }; };

test('pending route: public routes only, kept 10 minutes, taken once', () => {
  const s = mem();
  assert.equal(rememberRoute(s, '#/messages/abc', 1000), null);
  assert.equal(rememberRoute(s, '#/bookmarks', 1000), null);
  assert.equal(s.m.size, 0);
  assert.deepEqual(rememberRoute(s, '#/u/' + K, 1000), { kind: 'profile', key: K });
  assert.equal(takeRoute(s, 1000 + PENDING_MS), 'p/' + K);
  assert.equal(takeRoute(s, 1000 + PENDING_MS), null, 'taken once');
  rememberRoute(s, '#/post/' + K + '/p1', 1000);
  assert.equal(takeRoute(s, 1001 + PENDING_MS), null, 'expired');
  assert.equal(s.m.has(PENDING_KEY), false, 'expired entry removed');
  s.setItem(PENDING_KEY, JSON.stringify({ route: 'messages/abc', at: 1000 }));
  assert.equal(takeRoute(s, 1000), null, 'a tampered private route is not opened');
  s.setItem(PENDING_KEY, '{bad json');
  assert.equal(takeRoute(s, 1000), null);
  s.setItem(PENDING_KEY, JSON.stringify({ route: 'p/' + K, at: 10 * PENDING_MS }));
  assert.equal(takeRoute(s, 1000), null, 'from the future');
  const broken = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); }, removeItem() { throw new Error('denied'); } };
  assert.deepEqual(rememberRoute(broken, '#/p/' + K), { kind: 'profile', key: K });
  assert.equal(takeRoute(broken), null);
  assert.equal(takeRoute(undefined), null);
  assert.ok(noRoute('') && noRoute('#') && noRoute('#/') && !noRoute('#/p/' + K));
});

test('shareInfo: the whole text of profiles, communities and lists stays within the cap', () => {
  const long = 'word '.repeat(80);
  const key = 'a'.repeat(64);
  for (const [kind, item] of [
    ['profile', { key, handle: 'someone', untrustedName: long, untrustedBio: long }],
    ['community', { id: key, untrustedName: long, untrustedDescription: long }],
    ['list', { id: 'l1', key, published: true, handle: 'someone', untrustedName: long }],
  ]) {
    const info = shareInfo(kind, item);
    assert.ok(Array.from(info.text).length <= 140, kind + ': ' + info.text.length);
    assert.ok(!/\n/.test(info.line));
  }
});

test('a moment in a Relay recording has a public link that round-trips', () => {
  const id = 'r_ended_local_first_00000000000000';
  assert.deepEqual(parseRoute('#/relay/' + id + '/replay?t=95'), { kind: 'replay', id, t: 95 });
  assert.deepEqual(parseRoute('relay/' + id + '/replay'), { kind: 'replay', id, t: 0 });
  assert.equal(routeOf({ kind: 'replay', id, t: 95 }), 'relay/' + id + '/replay?t=95');
  assert.equal(shareUrl({ kind: 'replay', id, t: 0 }), 'https://trac-systems.github.io/intercom-rocket/#/relay/' + id + '/replay');
  for (const bad of ['?t=-1', '?t=01', '?t=86401', '?t=1e3', '?t=5&x=1', '?x=5']) assert.equal(parseRoute('relay/' + id + '/replay' + bad), null, bad);
  const info = shareInfo('replay', { id, t: 95.9, untrustedText: 'great point\nhere', handle: 'Noor' });
  assert.equal(info.url, 'https://trac-systems.github.io/intercom-rocket/#/relay/' + id + '/replay?t=95');
  assert.equal(info.text, '"great point here" — @noor');
  assert.equal(info.title, 'A moment in a Relay recording on Rocket');
});
