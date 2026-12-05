import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { SHELL } from './lib.mjs';
import { FakeRelayBus, relayHttpFixture, relayTestnet, scratchDir, waitFor } from '../../test/helpers/fake-relay-room.js';

async function openPage(t, browser, http, room, role) {
  const context = await browser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const handshake = [];
  const cdp = await context.newCDPSession(page);
  await cdp.send('Network.enable');
  cdp.on('Network.webSocketHandshakeResponseReceived', ({ response }) => handshake.push(response.status));
  page.on('console', message => {
    if (message.type() === 'error') errors.push(message.text().replace(/token=[^\s'"]+/gu, 'token=[redacted]'));
  });
  const id = room.id;
  const shape = () => ({ id, kind: room.kind, me: { role }, recording: { durationMs: 3000 } });
  await page.route('**/app.js', route => route.fulfill({ contentType: 'text/javascript', body: '' }));
  await page.route('**/api/v1/tools/relay_*', route => {
    const operation = route.request().url().split('/').at(-1);
    const data = operation === 'relay_join' ? { relay: shape(), media: { ws: 'relay/ws', token: http.token() } }
      : operation === 'relay_show' ? { relay: shape() } : {};
    return route.fulfill({ json: { ok: true, data } });
  });
  await page.goto(http.base + '/');
  await page.evaluate(async ({ id, ticket }) => {
    const { createApi } = await import('/lib/api.js');
    const { createRelayEngine } = await import('/lib/relay-media.js');
    const api = createApi();
    await api.session(ticket);
    const engine = createRelayEngine({ api });
    window.relay = { engine, errors: [], peak: 0, statuses: [] };
    engine.on('levels', levels => { window.relay.peak = Math.max(window.relay.peak, ...Object.values(levels)); });
    engine.on('error', error => window.relay.errors.push(error));
    engine.on('status', status => window.relay.statuses.push(status));
    const join = document.createElement('button');
    join.textContent = 'Join';
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    document.body.replaceChildren(join, canvas);
    join.onclick = () => { window.relay.joined = engine.join(id); };
  }, { id, ticket: await http.ticket() });
  await page.getByRole('button', { name: 'Join' }).click();
  try { await page.evaluate(() => window.relay.joined); }
  catch (error) {
    t.diagnostic('WebSocket handshake HTTP status: ' + handshake.join(', '));
    for (const message of errors) t.diagnostic(message);
    throw error;
  }
  return { page, errors };
}

test('fake microphone and camera round trip over real Rocket media sockets and play back a recording', { timeout: 45_000 }, async t => {
  const net = await relayTestnet(t, 7673);
  const bus = new FakeRelayBus({ kind: 'video', record: true });
  const host = net.add(bus, 'host');
  const listener = net.add(bus, 'listener');
  await net.start();
  const hostHttp = await relayHttpFixture(t, host, 7680);
  const listenerHttp = await relayHttpFixture(t, listener, 7681);
  let browser;
  const dataDir = await scratchDir(t, () => browser?.close());
  browser = await chromium.launch({ executablePath: SHELL, env: { ...process.env, TMPDIR: dataDir },
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
      '--autoplay-policy=no-user-gesture-required'] });
  const [send, receive] = await Promise.all([
    openPage(t, browser, hostHttp, host.room, 'host'),
    openPage(t, browser, listenerHttp, listener.room, 'listener'),
  ]);
  const codec = await receive.page.evaluate(async () => ({
    agent: navigator.userAgent,
    opusEncoder: (await AudioEncoder.isConfigSupported({ codec: 'opus', sampleRate: 48_000, numberOfChannels: 1,
      bitrate: 32_000, opus: { format: 'opus', frameDuration: 20_000, usedtx: true } })).supported,
    opusDecoder: (await AudioDecoder.isConfigSupported({ codec: 'opus', sampleRate: 48_000, numberOfChannels: 1 })).supported,
    vp8Encoder: (await VideoEncoder.isConfigSupported({ codec: 'vp8', width: 1280, height: 720 })).supported,
    vp8Decoder: (await VideoDecoder.isConfigSupported({ codec: 'vp8' })).supported,
  }));
  const { agent, ...capabilities } = codec;
  assert.ok(Object.values(capabilities).every(Boolean));
  t.diagnostic(agent);
  for (const client of [send, receive]) {
    await client.page.evaluate(key => window.relay.engine.attachVideo(key, document.querySelector('canvas')), host.room.me);
  }
  await waitFor(() => host.plane.links.get(listener.room.me)?.active && host.plane.slot >= 0);
  await send.page.evaluate(async () => {
    await window.relay.engine.setMic(true);
    await window.relay.engine.setCamera(true);
  });
  const playStarted = Date.now();
  await receive.page.waitForFunction(() => window.relay.peak > 0.001 && document.querySelector('canvas').width === 1280);
  t.diagnostic('First speaking level and 720p canvas frame observed after ' + (Date.now() - playStarted) + ' ms');
  assert.ok(await receive.page.evaluate(() => {
    const canvas = document.querySelector('canvas');
    const pixel = canvas.getContext('2d').getImageData(320, 180, 1, 1).data;
    return pixel[3] === 255;
  }));
  await delay(2400);
  await receive.page.evaluate(() => { window.relay.peak = 0; window.relay.statuses.length = 0; });
  listener.media.leave(bus.id);
  await receive.page.waitForFunction(() => window.relay.statuses.some(status => status.state === 'reconnecting'));
  await waitFor(() => listener.media.rooms.get(bus.id)?.parent && host.plane.links.get(listener.room.me)?.active);
  await receive.page.waitForFunction(() => window.relay.engine.state.status === 'live' && window.relay.peak > 0.001);
  assert.ok(await send.page.evaluate(() => window.relay.peak > 0.001 &&
    document.querySelector('canvas').getContext('2d').getImageData(320, 180, 1, 1).data[3] === 255));
  const devices = await send.page.evaluate(() => window.relay.engine.devices());
  assert.ok(devices.mics.length && devices.cameras.length);
  await send.page.evaluate(() => window.relay.engine.leave());
  await receive.page.evaluate(() => window.relay.engine.leave());
  assert.ok(bus.recorded.length > 100);
  await receive.page.evaluate(({ id, host }) => {
    const player = window.relay.engine.replay(id);
    const canvas = document.querySelector('canvas');
    canvas.width = canvas.height = 1;
    player.attachVideo(host, canvas);
    window.relay.player = { player, time: 0, ended: false, errors: [] };
    player.on('time', ms => { window.relay.player.time = ms; });
    player.on('ended', () => { window.relay.player.ended = true; });
    player.on('error', error => window.relay.player.errors.push(error));
    player.seek(500);
    player.play();
  }, { id: bus.id, host: host.room.me });
  await receive.page.waitForFunction(() => window.relay.player.time >= 500 && document.querySelector('canvas').width === 1280);
  await receive.page.waitForFunction(() => window.relay.player.ended);
  assert.deepEqual(await receive.page.evaluate(() => window.relay.player.errors), []);
  for (const client of [send, receive]) {
    assert.deepEqual(client.errors, []);
    assert.deepEqual(await client.page.evaluate(() => window.relay.errors), []);
  }
});
