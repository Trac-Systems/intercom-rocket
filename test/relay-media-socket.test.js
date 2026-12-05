import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import { AUDIO, encodeFrame } from '../src/relay-media-wire.js';
import { FakeRelayBus, relayHttpFixture, relayMemory, waitFor } from './helpers/fake-relay-room.js';

function upgrade(base, token, headers) {
  const ws = new WebSocket(base.replace('http:', 'ws:') + '/api/v1/relay/ws?token=' + token, { headers });
  ws.on('error', () => {});
  return new Promise(resolve => {
    ws.once('open', () => resolve(ws));
    ws.once('unexpected-response', (request, response) => {
      response.resume();
      resolve(response.statusCode);
      ws.terminate();
    });
  });
}

test('Relay web sockets require loopback Host, matching Origin, a session, and a single-use token', async t => {
  const bus = new FakeRelayBus();
  const net = relayMemory(t);
  const node = net.add(bus, 'host');
  const http = await relayHttpFixture(t, node, 7670);
  const cookie = await http.session();
  const valid = http.token();
  const headers = { origin: http.base, cookie };
  assert.equal(await upgrade(http.base, valid, { ...headers, host: 'different.test' }), 421);
  assert.equal(await upgrade(http.base, valid, { ...headers, origin: 'http://localhost:7670' }), 403);
  assert.equal(await upgrade(http.base, valid, { cookie }), 403);
  assert.equal(await upgrade(http.base, valid, { origin: http.base }), 401);
  assert.equal(await upgrade(http.base, 'missing-validly-shaped-token', headers), 401);
  const first = await upgrade(http.base, valid, headers);
  assert.ok(first instanceof WebSocket);
  const replaced = once(first, 'close');
  assert.equal(await upgrade(http.base, valid, headers), 401);
  const second = await upgrade(http.base, http.token(), headers);
  assert.ok(second instanceof WebSocket);
  t.after(() => second.terminate());
  await replaced;
  const plane = await waitFor(() => node.media.rooms.get(bus.id)?.slot === 0 && node.media.rooms.get(bus.id));
  const frame = stream => encodeFrame({ stream, layer: AUDIO, flags: 1, seq: 0, tsMs: Date.now() >>> 0, payload: Buffer.from([1]) });
  second.send(JSON.stringify({ type: 'hello', relay: bus.id, caps: { audio: true, video: false, codecs: ['opus'] } }));
  second.send(frame(1));
  second.send(frame(0));
  await waitFor(() => plane.seq === 1);
  assert.equal(plane.seq, 1, 'accepted media only for the local stream');
  const loggedOut = once(second, 'close');
  const logout = await fetch(http.base + '/api/v1/session/end', {
    method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: '{}',
  });
  assert.equal(logout.status, 200);
  await loggedOut;
});

test('a session socket for a listener cannot publish media', async t => {
  const bus = new FakeRelayBus();
  const net = relayMemory(t);
  const root = net.add(bus, 'host');
  root.media.enter(root.room);
  const node = net.add(bus, 'listener');
  const http = await relayHttpFixture(t, node, 7671);
  const ws = await upgrade(http.base, http.token(), { origin: http.base, cookie: await http.session() });
  assert.ok(ws instanceof WebSocket);
  const closed = once(ws, 'close');
  ws.send(JSON.stringify({ type: 'hello', relay: bus.id, caps: { audio: true, video: false, codecs: ['opus'] } }));
  ws.send(encodeFrame({ stream: 0, layer: AUDIO, seq: 0, tsMs: 1, payload: Buffer.from([1]) }));
  assert.equal((await closed)[0], 1008);
});
