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
    canvas.style.cssText = 'width:1920px;height:1080px'; // shown full screen: the engine asks for what tiles show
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
  try {
    await receive.page.waitForFunction(() => window.relay.peak > 0.001 && document.querySelector('canvas').width >= 1280, null, { timeout: 15_000 });
  } catch (error) {
    t.diagnostic('canvas ' + await receive.page.evaluate(() => document.querySelector('canvas').width + ' peak ' + window.relay.peak +
      ' errors ' + JSON.stringify(window.relay.errors) + ' stats ' + JSON.stringify(window.relay.engine.stats())));
    t.diagnostic('sender ' + await send.page.evaluate(() => JSON.stringify(window.relay.errors)));
    throw error;
  }
  t.diagnostic('First speaking level and 720p+ canvas frame observed after ' + (Date.now() - playStarted) + ' ms (' +
    await receive.page.evaluate(() => document.querySelector('canvas').width) + ' px wide)');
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

test('the host shares a screen with sound at 1080p, a listener cannot share, and the recording keeps 720p', { timeout: 150_000 }, async t => {
  const net = await relayTestnet(t, 7683);
  const bus = new FakeRelayBus({ kind: 'video', record: true });
  const host = net.add(bus, 'host');
  const listener = net.add(bus, 'listener');
  await net.start();
  const hostHttp = await relayHttpFixture(t, host, 7690);
  const listenerHttp = await relayHttpFixture(t, listener, 7691);
  let browser;
  const dataDir = await scratchDir(t, () => browser?.close());
  browser = await chromium.launch({ executablePath: SHELL, env: { ...process.env, TMPDIR: dataDir },
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required',
      '--auto-select-desktop-capture-source=Entire screen'] });
  const [send, receive] = await Promise.all([
    openPage(t, browser, hostHttp, host.room, 'host'),
    openPage(t, browser, listenerHttp, listener.room, 'listener'),
  ]);
  await receive.page.evaluate(key => {
    const screen = document.createElement('canvas');
    screen.style.cssText = 'width:1920px;height:1080px'; // shown full screen: the engine asks for what tiles show
    screen.id = 'screen';
    screen.width = screen.height = 1;
    document.body.append(screen);
    window.relay.engine.attachShare(key, screen);
  }, host.room.me);
  await waitFor(() => host.plane.links.get(listener.room.me)?.active && host.plane.slot >= 0);
  const refused = await receive.page.evaluate(() => window.relay.engine.setShare(true, 'screen').then(() => null, error => error.code));
  assert.equal(refused, 'forbidden', 'only the host shares');
  await send.page.evaluate(() => window.relay.engine.setShare(true, 'screen'));
  assert.equal(await send.page.evaluate(() => window.relay.engine.state.share), 'screen');
  const started = Date.now();
  await receive.page.waitForFunction(key => document.getElementById('screen').width === 1920 &&
    window.relay.engine.stats().audioStreams.includes(key + '#share'), host.room.me, { timeout: 20_000 });
  t.diagnostic('Shared screen at 1080p with its sound after ' + (Date.now() - started) + ' ms');
  assert.ok(await receive.page.evaluate(() => {
    const pixel = document.getElementById('screen').getContext('2d').getImageData(960, 540, 1, 1).data;
    return pixel[3] === 255;
  }));
  // Camera on: it goes into the shared screen's corner (one video) and its own stream pauses.
  await receive.page.evaluate(key => {
    const face = document.createElement('canvas');
    face.style.cssText = 'width:1920px;height:1080px'; // shown full screen: the engine asks for what tiles show
    face.id = 'face';
    document.body.append(face);
    window.relay.engine.attachVideo(key, face);
  }, host.room.me);
  await send.page.evaluate(() => window.relay.engine.setCamera(true));
  assert.equal(await send.page.evaluate(() => window.relay.engine.state.pipActive), true);
  const frames = () => receive.page.evaluate(key => window.relay.engine.stats().videoFrames, host.room.me);
  const growth = async (ms = 1500) => {
    const before = await frames();
    await delay(ms);
    const after = await frames();
    const key = host.room.me;
    return { camera: (after[key] ?? 0) - (before[key] ?? 0), share: (after[key + '#share'] ?? 0) - (before[key + '#share'] ?? 0) };
  };
  await delay(500);
  let moved = await growth();
  assert.ok(moved.share > 10 && moved.camera === 0, 'camera inside the share, no second camera video: ' + JSON.stringify(moved));
  // Picture off: the shared picture stops, the camera comes back as its own video; the share keeps running.
  await send.page.evaluate(() => window.relay.engine.setShareParts({ picture: false }));
  assert.equal(await send.page.evaluate(() => window.relay.engine.state.pipActive), false);
  await delay(800);
  moved = await growth();
  assert.ok(moved.share === 0 && moved.camera > 10, 'picture off: camera alone ' + JSON.stringify(moved));
  await send.page.evaluate(() => window.relay.engine.setShareParts({ picture: true, sound: false }));
  await delay(800);
  moved = await growth();
  assert.ok(moved.share > 10 && moved.camera === 0, 'picture back on with the camera in its corner ' + JSON.stringify(moved));
  assert.deepEqual(await send.page.evaluate(() => window.relay.engine.state.shareParts), { picture: true, sound: false });
  await send.page.evaluate(() => window.relay.engine.setPip({ on: false }));
  await delay(800);
  moved = await growth();
  assert.ok(moved.share > 10 && moved.camera > 10, 'camera as its own video next to the share ' + JSON.stringify(moved));
  await send.page.evaluate(() => window.relay.engine.setCamera(false));
  // Sound from a sound input (a game's sound through a loopback device) in place of the screen's own sound.
  const input = await send.page.evaluate(() => window.relay.engine.devices()
    .then(d => d.mics.find(m => m.id && m.id !== 'default' && m.id !== 'communications')?.id));
  assert.ok(input, 'a sound input to pick');
  await send.page.evaluate(id => window.relay.engine.setShareSound(id), input);
  assert.deepEqual(await send.page.evaluate(() => [window.relay.engine.state.shareSound, window.relay.engine.state.shareParts]),
    [input, { picture: true, sound: true }], 'the input sound is on, even after the screen sound was off');
  const heard = () => receive.page.evaluate(key => window.relay.engine.stats().audioFrames[key + '#share'] ?? 0, host.room.me);
  let sound = await heard();
  await delay(1500);
  assert.ok(await heard() - sound > 20, 'the input sound reaches the listener');
  // Lip sync: the shared picture waits for its sound (the listener's sound buffer is at least 250 ms).
  await delay(1500);
  const hold = await receive.page.evaluate(key => window.relay.engine.stats().videoHold[key + '#share'] ?? 0, host.room.me);
  t.diagnostic('shared picture waits ' + hold + ' ms for its sound');
  assert.ok(hold >= 150 && hold <= 1500, 'the picture waits for its sound: ' + hold + ' ms');
  // Volume: the host turns the shared sound (a game) and the mic down for everyone; the listener hears it quieter.
  const loudest = (stream, ms = 2500, what = 'loudness') => receive.page.evaluate(async ({ stream, ms, what }) => {
    let peak = 0;
    const end = performance.now() + ms;
    while (performance.now() < end) {
      peak = Math.max(peak, window.relay.engine.stats()[what][stream] ?? 0);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    return peak;
  }, { stream, ms, what });
  // The sender's leveler settles on Chrome's fake source (a short beep each second, so it hears little sound per
  // second): wait for a steady level before comparing volumes.
  const steady = async stream => {
    let last = await loudest(stream);
    for (let i = 0; i < 12; i++) {
      const next = await loudest(stream);
      if (Math.abs(next - last) <= last * 0.1) return next;
      last = next;
    }
    return last;
  };
  const volumeSteps = async (part, stream) => {
    await delay(800);
    const full = await steady(stream);
    await send.page.evaluate(part => window.relay.engine.setVolume({ [part]: 0.5 }), part);
    await delay(800);
    const quarter = await loudest(stream);
    await send.page.evaluate(part => window.relay.engine.setVolume({ [part]: 0 }), part);
    await delay(800);
    const silent = await loudest(stream);
    await send.page.evaluate(part => window.relay.engine.setVolume({ [part]: 1 }), part);
    t.diagnostic(`${part} loudness at the listener: 100% ${full.toFixed(3)}, 50% ${quarter.toFixed(3)}, 0% ${silent.toFixed(3)}`);
    assert.ok(full > 0.01, part + ' is heard at 100%');
    // Sliders follow loudness: 50% is about half as loud (-10 dB, amplitude x0.32).
    assert.ok(quarter < full * 0.45 && quarter > full * 0.2, part + ' at 50% is about half as loud');
    assert.ok(silent < full * 0.05, part + ' at 0% is silent');
  };
  await volumeSteps('sound', host.room.me + '#share');
  // A listener turns a stream's sound or the voices down for themselves only: what arrives stays the same.
  const listenSteps = async (part, stream) => {
    await delay(500);
    const full = await loudest(stream, 2500, 'heard');
    await receive.page.evaluate(part => window.relay.engine.setListenVolume({ [part]: 0.5 }), part);
    await delay(300);
    const [arrives, quarter] = await Promise.all([loudest(stream), loudest(stream, 2500, 'heard')]);
    await receive.page.evaluate(part => window.relay.engine.setListenVolume({ [part]: 1 }), part);
    t.diagnostic(`listener ${part}: heard 100% ${full.toFixed(3)}, 50% ${quarter.toFixed(3)} (arrives ${arrives.toFixed(3)})`);
    assert.ok(full > 0.01 && quarter < full * 0.45 && quarter > full * 0.2, part + ': at 50% the listener hears about half as loud');
    assert.ok(arrives > full * 0.6, part + ': what arrives is unchanged');
  };
  await listenSteps('sound', host.room.me + '#share');
  await send.page.evaluate(() => window.relay.engine.setMic(true));
  await volumeSteps('mic', host.room.me);
  await listenSteps('voices', host.room.me);
  await send.page.evaluate(() => window.relay.engine.setMic(false));
  await send.page.evaluate(() => window.relay.engine.setShareParts({ sound: false }));
  await delay(1000);
  sound = await heard();
  await delay(1000);
  assert.equal(await heard(), sound, 'sound off: the input sound stops, the share goes on');
  // The browser's "Stop sharing" ends the share like the page's button.
  await send.page.evaluate(() => window.relay.engine.setShare(false));
  assert.equal(await send.page.evaluate(() => window.relay.engine.state.share), false);
  // Sound only: the picked tab's or screen's sound, no picture.
  await send.page.evaluate(() => window.relay.engine.setShare(true, 'sound'));
  assert.equal(await send.page.evaluate(() => window.relay.engine.state.share), 'sound');
  await delay(1000); // pictures still on the way from the share before
  const before = await receive.page.evaluate(key => window.relay.engine.stats().videoFrames[key + '#share'] ?? 0, host.room.me);
  await delay(1500);
  assert.equal(await receive.page.evaluate(key => window.relay.engine.stats().videoFrames[key + '#share'] ?? 0, host.room.me), before,
    'no picture while sharing sound only');
  await send.page.evaluate(() => window.relay.engine.setShare(false));
  // A still screen (a desktop, a paused game) sends no new frames by itself: the camera in its corner must still move,
  // for viewers and in the host's own preview.
  await send.page.evaluate(key => {
    const still = document.createElement('canvas');
    still.style.cssText = 'width:1920px;height:1080px'; // shown full screen: the engine asks for what tiles show
    still.width = 1280; still.height = 720;
    const g = still.getContext('2d');
    g.fillStyle = '#0000ff'; g.fillRect(0, 0, 1280, 720);
    const stream = still.captureStream(0);
    stream.getVideoTracks()[0].requestFrame?.();
    navigator.mediaDevices.getDisplayMedia = async () => stream;
    const mine = document.createElement('canvas');
    mine.id = 'mine';
    mine.width = mine.height = 1;
    document.body.append(mine);
    window.relay.engine.attachShare(key, mine);
  }, host.room.me);
  await send.page.evaluate(() => window.relay.engine.setShare(true, 'screen'));
  await send.page.evaluate(() => window.relay.engine.setCamera(true));
  await send.page.evaluate(() => window.relay.engine.setPip({ on: true, corner: 'br', size: 'l' }));
  await delay(800);
  moved = await growth();
  assert.ok(moved.share > 20 && moved.camera === 0, 'still screen: the share keeps moving with the camera in it ' + JSON.stringify(moved));
  const corner = () => send.page.evaluate(() => {
    const c = document.getElementById('mine');
    const [r, g, b] = c.getContext('2d').getImageData(Math.round(c.width * 0.8), Math.round(c.height * 0.8), 1, 1).data;
    return { r, g, b, w: c.width };
  });
  const seen = await corner();
  assert.ok(seen.w >= 1280 && !(seen.r < 20 && seen.g < 20 && seen.b > 230), 'my own preview shows my camera in the corner ' + JSON.stringify(seen));
  // Own video and back: the camera leaves the corner and comes back.
  await send.page.evaluate(() => window.relay.engine.setPip({ on: false }));
  await delay(600);
  const away = await corner();
  assert.ok(away.r < 20 && away.g < 20 && away.b > 230, 'camera as its own video: the corner shows the screen ' + JSON.stringify(away));
  await send.page.evaluate(() => window.relay.engine.setPip({ on: true, corner: 'br' }));
  await delay(600);
  const back = await corner();
  assert.ok(!(back.r < 20 && back.g < 20 && back.b > 230), 'back in the corner ' + JSON.stringify(back));
  await send.page.evaluate(() => window.relay.engine.setCamera(false));
  await send.page.evaluate(() => window.relay.engine.setShare(false));
  await send.page.evaluate(() => window.relay.engine.leave());
  await receive.page.evaluate(() => window.relay.engine.leave());
  await receive.page.evaluate(({ id, host }) => {
    const player = window.relay.engine.replay(id);
    const screen = document.getElementById('screen');
    screen.width = screen.height = 1;
    player.attachShare(host, screen);
    window.relay.player = { player, ended: false, errors: [] };
    player.on('ended', () => { window.relay.player.ended = true; });
    player.on('error', error => window.relay.player.errors.push(error));
    player.play();
  }, { id: bus.id, host: host.room.me });
  await receive.page.waitForFunction(() => document.getElementById('screen').width === 1280, null, { timeout: 20_000 });
  await receive.page.waitForFunction(() => window.relay.player.ended, null, { timeout: 180_000 }); // plays in real time (the volume steps wait for a steady level)
  assert.deepEqual(await receive.page.evaluate(() => window.relay.player.errors), []);
  for (const client of [send, receive]) {
    assert.deepEqual(client.errors, []);
    assert.deepEqual(await client.page.evaluate(() => window.relay.errors), []);
  }
});

test('a viewer whose computer cannot keep up with 1080p steps down to 720p and 360p by itself', { timeout: 90_000 }, async t => {
  const net = await relayTestnet(t, 7703);
  const bus = new FakeRelayBus({ kind: 'video' });
  const host = net.add(bus, 'host');
  const listener = net.add(bus, 'listener');
  await net.start();
  const hostHttp = await relayHttpFixture(t, host, 7710);
  const listenerHttp = await relayHttpFixture(t, listener, 7711);
  let browser;
  const dataDir = await scratchDir(t, () => browser?.close());
  browser = await chromium.launch({ executablePath: SHELL, env: { ...process.env, TMPDIR: dataDir },
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required',
      '--auto-select-desktop-capture-source=Entire screen'] });
  const [send, receive] = await Promise.all([
    openPage(t, browser, hostHttp, host.room, 'host'),
    openPage(t, browser, listenerHttp, listener.room, 'listener'),
  ]);
  await receive.page.evaluate(key => {
    const screen = document.createElement('canvas');
    screen.style.cssText = 'width:1920px;height:1080px'; // shown full screen: the engine asks for what tiles show
    screen.id = 'screen';
    screen.width = screen.height = 1;
    document.body.append(screen);
    window.relay.engine.attachShare(key, screen);
  }, host.room.me);
  await waitFor(() => host.plane.links.get(listener.room.me)?.active && host.plane.slot >= 0);
  await send.page.evaluate(() => window.relay.engine.setShare(true, 'screen'));
  await receive.page.waitForFunction(() => document.getElementById('screen').width === 1920, null, { timeout: 20_000 });
  // A slow computer: its decoder queue stays full.
  await receive.page.evaluate(() => {
    window.realQueue ??= Object.getOwnPropertyDescriptor(VideoDecoder.prototype, 'decodeQueueSize');
    Object.defineProperty(VideoDecoder.prototype, 'decodeQueueSize', { configurable: true, get: () => 12 });
  });
  await receive.page.waitForFunction(() => window.relay.engine.stats().size === 'high', null, { timeout: 20_000 });
  await receive.page.evaluate(() => Object.defineProperty(VideoDecoder.prototype, 'decodeQueueSize', window.realQueue));
  await receive.page.waitForFunction(() => document.getElementById('screen').width === 1280, null, { timeout: 20_000 });
  t.diagnostic('stepped down to 720p');
  await receive.page.evaluate(() => {
    window.realQueue ??= Object.getOwnPropertyDescriptor(VideoDecoder.prototype, 'decodeQueueSize');
    Object.defineProperty(VideoDecoder.prototype, 'decodeQueueSize', { configurable: true, get: () => 12 });
  });
  await receive.page.waitForFunction(() => window.relay.engine.stats().size === 'low', null, { timeout: 20_000 });
  await receive.page.evaluate(() => Object.defineProperty(VideoDecoder.prototype, 'decodeQueueSize', window.realQueue));
  await receive.page.waitForFunction(() => document.getElementById('screen').width === 640, null, { timeout: 20_000 });
  t.diagnostic('stepped down to 360p');
  assert.equal(await receive.page.evaluate(() => window.relay.engine.stats().size), 'low');
  await send.page.evaluate(() => window.relay.engine.setShare(false));
  for (const client of [send, receive]) assert.deepEqual(await client.page.evaluate(() => window.relay.errors), []);
});

test('a viewer receives no larger pictures than its tiles show, and full size again in full screen', { timeout: 90_000 }, async t => {
  const net = await relayTestnet(t, 7723);
  const bus = new FakeRelayBus({ kind: 'video' });
  const host = net.add(bus, 'host');
  const listener = net.add(bus, 'listener');
  await net.start();
  const hostHttp = await relayHttpFixture(t, host, 7730);
  const listenerHttp = await relayHttpFixture(t, listener, 7731);
  let browser;
  const dataDir = await scratchDir(t, () => browser?.close());
  browser = await chromium.launch({ executablePath: SHELL, env: { ...process.env, TMPDIR: dataDir },
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required',
      '--auto-select-desktop-capture-source=Entire screen'] });
  const [send, receive] = await Promise.all([
    openPage(t, browser, hostHttp, host.room, 'host'),
    openPage(t, browser, listenerHttp, listener.room, 'listener'),
  ]);
  await receive.page.evaluate(key => {
    const screen = document.createElement('canvas');
    // A small tile, 400 x 225 px on a 1x screen: 360p is all it can show.
    screen.style.cssText = 'width:400px;height:225px';
    screen.id = 'screen';
    screen.width = screen.height = 1;
    document.body.append(screen);
    window.relay.engine.attachShare(key, screen);
  }, host.room.me);
  await waitFor(() => host.plane.links.get(listener.room.me)?.active && host.plane.slot >= 0);
  await send.page.evaluate(() => window.relay.engine.setShare(true, 'screen'));
  await receive.page.waitForFunction(() => document.getElementById('screen').width === 640, null, { timeout: 20_000 });
  assert.equal(await receive.page.evaluate(() => window.relay.engine.stats().asked), 'low');
  // Full screen: 1080p again, at once.
  await receive.page.evaluate(() => { document.getElementById('screen').style.cssText = 'width:1920px;height:1080px'; });
  await receive.page.waitForFunction(() => document.getElementById('screen').width === 1920, null, { timeout: 20_000 });
  assert.equal(await receive.page.evaluate(() => window.relay.engine.stats().asked), 'full');
  await send.page.evaluate(() => window.relay.engine.setShare(false));
});
