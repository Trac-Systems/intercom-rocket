import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApi, ApiError, ticketFrom, stripTicket } from '../lib/api.js';

test('ticket is read from the fragment and removed', () => {
  assert.equal(ticketFrom('#ticket=abc123'), 'abc123');
  assert.equal(ticketFrom('#/messages&ticket=x%2Fy'), 'x/y');
  assert.equal(ticketFrom('#/home'), null);
  assert.equal(stripTicket('#ticket=abc'), '');
  assert.equal(stripTicket('#/messages&ticket=abc'), '#/messages');
});

test('malformed percent escapes in the ticket fragment are ignored, not thrown', () => {
  assert.equal(ticketFrom('#ticket=100%'), null);
  assert.equal(ticketFrom('#ticket=%E0%A4%A'), null);
  assert.equal(ticketFrom('#/messages&ticket=%zz'), null);
});

function fakeFetch(handler) {
  const calls = [];
  const f = async (url, init) => {
    calls.push({ url, init });
    const { status = 200, body } = handler(url, init);
    return { ok: status < 400, status, statusText: 'x', json: async () => body };
  };
  f.calls = calls;
  return f;
}

test('tool calls POST JSON to /tools/<op> and unwrap data', async () => {
  const f = fakeFetch(() => ({ body: { ok: true, data: { posts: [1] } } }));
  const api = createApi({ fetch: f, base: '/api/v1' });
  assert.deepEqual(await api.tool('feed_read', { scope: 'latest' }), { posts: [1] });
  assert.equal(f.calls[0].url, '/api/v1/tools/feed_read');
  assert.equal(f.calls[0].init.method, 'POST');
  assert.equal(f.calls[0].init.headers['content-type'], 'application/json');
  assert.equal(f.calls[0].init.credentials, 'same-origin');
  assert.deepEqual(JSON.parse(f.calls[0].init.body), { scope: 'latest' });
});

test('API errors keep status and code', async () => {
  const api = createApi({ fetch: fakeFetch(() => ({ status: 429, body: { ok: false, error: { code: 'rate_limited', message: 'slow' } } })) });
  await assert.rejects(api.tool('feed_post', { text: 'x' }), (e) => e instanceof ApiError && e.status === 429 && e.code === 'rate_limited');
  const api2 = createApi({ fetch: async () => { throw new TypeError('down'); } });
  await assert.rejects(api2.status(), (e) => e.code === 'unreachable' && e.status === 0);
});

test('events map change and reset to areas; the first reset is a baseline', () => {
  const listeners = {};
  class ES { constructor(url) { this.url = url; ES.last = this; } addEventListener(t, f) { listeners[t] = f; } close() { this.closed = true; } }
  const got = [];
  const api = createApi({ EventSource: ES, base: '/api/v1' });
  const stop = api.events((a) => got.push(a));
  assert.equal(ES.last.url, '/api/v1/events');
  listeners.reset({ data: '{"revision":2}' });
  listeners.change({ data: JSON.stringify({ areas: ['feed', 'dm'], revision: 3 }) });
  listeners.reset({ data: '{"revision":4}' });
  listeners.change({ data: 'not json' });
  ES.last.onopen();
  assert.deepEqual(got, [['feed', 'dm'], ['*']]);
  stop();
  assert.equal(ES.last.closed, true);
});

test('avatar URLs only for sha-256 hashes', () => {
  const api = createApi({ fetch: async () => ({}) , base: '/api/v1' });
  assert.equal(api.avatarUrl('a'.repeat(64)), '/api/v1/avatars/' + 'a'.repeat(64));
  assert.equal(api.avatarUrl('../../etc'), null);
  assert.equal(api.cardUrl('b'.repeat(64)), '/api/v1/cards/' + 'b'.repeat(64));
  assert.equal(api.cardUrl('../x'), null);
});
