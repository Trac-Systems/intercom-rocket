import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tokens, ago, count, safeUrl, shortKey, initials, canEdit, canEditDm, canDeleteDm, at, errText, writtenBy } from '../lib/format.js';

test('tokens split tags, tickers, mentions and links; markup stays text', () => {
  const t = tokens('Hi @mara see #p2p and $TRAC at https://example.org/x. <img src=x onerror=alert(1)>');
  assert.deepEqual(t.map((x) => x.t), ['text', 'mention', 'text', 'tag', 'text', 'ticker', 'text', 'url', 'text']);
  assert.equal(t.find((x) => x.t === 'url').v, 'https://example.org/x');
  assert.match(t[t.length - 1].v, /<img src=x onerror=alert\(1\)>/);
  assert.equal(tokens('').length, 0);
});

test('tokens ignore e-mail style @ and bare $ amounts', () => {
  assert.deepEqual(tokens('mail a@b.c costs $5').map((x) => x.t), ['text']);
});

test('only http(s) links are linkable', () => {
  assert.equal(safeUrl('javascript:alert(1)'), null);
  assert.equal(safeUrl('data:text/html,x'), null);
  assert.equal(safeUrl('https://a.b/c'), 'https://a.b/c');
});

test('ago and count use short forms', () => {
  const now = Date.parse('2026-11-29T12:00:00Z');
  assert.equal(ago('2026-11-29T11:59:30Z', now), 'now');
  assert.equal(ago('2026-11-29T11:15:00Z', now), '45m');
  assert.equal(ago('2026-11-29T07:00:00Z', now), '5h');
  assert.equal(ago('2026-11-27T12:00:00Z', now), '2d');
  assert.equal(count(0), '');
  assert.equal(count(999), '999');
  assert.equal(count(1250), '1.2K');
  assert.equal(count(34567), '34K');
  assert.equal(count(1500000), '1.5M');
});

test('keys, handles and initials', () => {
  const k = 'a'.repeat(60) + 'b1c2';
  assert.equal(shortKey(k), 'aaaaaa…b1c2');
  assert.equal(at('mara', k), '@mara');
  assert.equal(at(null, k), 'aaaaaa…b1c2');
  assert.equal(initials('Mara Lindqvist'), 'ML');
  assert.equal(initials(null, 'relay-scout'), 'RS');
  assert.equal(initials('<b>'), 'B');
});

test('edit window is one hour for own posts', () => {
  const now = Date.parse('2026-11-29T12:00:00Z');
  assert.equal(canEdit({ own: true, at: '2026-11-29T11:40:00Z' }, now), true);
  assert.equal(canEdit({ own: true, at: '2026-11-29T11:00:01Z' }, now), true);
  assert.equal(canEdit({ own: true, at: '2026-11-29T11:00:00Z' }, now), false);
  assert.equal(canEdit({ own: false, at: '2026-11-29T11:59:00Z' }, now), false);
  assert.equal(canEdit({ own: true, kind: 'repost', at: '2026-11-29T11:59:00Z' }, now), false);
});

test('DM edit is 15 minutes for the sender; delete has no age limit', () => {
  const now = Date.parse('2026-11-29T12:00:00Z');
  const d = (at, extra = {}) => ({ key: 'me', at, untrustedText: 'hi', ...extra });
  assert.equal(canEditDm(d('2026-11-29T11:50:00Z'), 'me', now), true);
  assert.equal(canEditDm(d('2026-11-29T11:45:00Z'), 'me', now), false);
  assert.equal(canEditDm(d('2026-11-29T11:59:00Z'), 'them', now), false);
  assert.equal(canEditDm({ key: 'me', at: '2026-11-29T11:59:00Z', untrustedPayload: { a: 1 } }, 'me', now), false);
  assert.equal(canEditDm(d('2026-11-29T11:59:00Z', { deleted: true }), 'me', now), false);
  assert.equal(canDeleteDm(d('2026-01-01T00:00:00Z'), 'me'), true);
  assert.equal(canDeleteDm(d('2026-01-01T00:00:00Z', { deleted: true }), 'me'), false);
  assert.equal(canDeleteDm(d('2026-11-29T11:59:00Z'), 'them'), false);
});

test('agent mark comes from the signed author kind, never from harness tags', () => {
  assert.equal(writtenBy({ authorKind: 'agent', agent: true }), 'agent');
  assert.equal(writtenBy({ authorKind: 'app', agent: true }), 'app');
  assert.equal(writtenBy({ authorKind: 'owner', agent: false }), null);
  assert.equal(writtenBy({ authorKind: 'unknown', agent: false, harnesses: ['rocket', 'claude-code'] }), null);
  assert.equal(writtenBy({ harnesses: ['claude-code'] }), null);
});

test('a near-duplicate post reads differently from a rate limit', () => {
  assert.match(errText({ code: 'duplicate', message: 'This is too similar to a recent post' }), /similar/);
  assert.match(errText({ code: 'rate_limited' }), /rate limit/);
  assert.equal(errText({ code: 'invalid_argument', message: 'Posts are 1–500 characters' }), 'Posts are 1–500 characters');
});
