// The fake Relay media engine keeps the contract §4 interface (lib/relay-media-fake.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRelayEngine } from '../lib/relay-media-fake.js';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const P = (k, extra = {}) => ({ key: k, handle: k, author: k.toUpperCase(), ...extra });

function fakeApi() {
  const calls = [];
  let seq = 0;
  const queue = [];
  const relay = { id: 'r1', kind: 'voice', record: true, host: P('h'), cohosts: [P('c')], speakers: [P('s', { muted: true })], me: { key: 'me', role: 'listener', muted: false },
    recording: { available: true, durationMs: 3000, seeders: 4 } };
  const api = {
    calls, relay,
    push(ev) { queue.push({ seq: ++seq, ev }); },
    async tool(op, args) {
      calls.push([op, args]);
      if (op === 'relay_join') return { relay: structuredClone(relay), media: { ws: 'relay/ws', token: 't' } };
      if (op === 'relay_show') return { relay: structuredClone(relay) };
      if (op === 'relay_dev_events') return { events: args.since != null ? queue.filter((x) => x.seq > args.since).map((x) => x.ev) : [], seq };
      return {};
    },
  };
  return api;
}

test('join, live status, levels for one unmuted talker, events, leave', async () => {
  const api = fakeApi();
  const cfg = {};
  const e = createRelayEngine({ api, config: () => cfg, pollMs: 20, levelMs: 20 });
  const statuses = [], levels = [], events = [];
  e.on('status', (s) => statuses.push(s.state));
  e.on('levels', (l) => levels.push(l));
  e.on('event', (ev) => events.push(ev));
  const d = await e.join('r1');
  assert.equal(d.relay.id, 'r1');
  assert.equal(e.state.relayId, 'r1');
  await wait(320);
  assert.deepEqual(statuses.slice(0, 2), ['connecting', 'live']);
  assert.ok(levels.length > 2);
  const last = levels.at(-1);
  assert.ok(!('s' in last), 'muted speakers stay silent');
  assert.equal(Object.values(last).filter((v) => v > 0).length, 1, 'one talker at a time');
  api.push({ type: 'reaction', key: 'h', emoji: '🔥' });
  api.push({ type: 'comment', comment: { id: 'c1', text: 'hi' } });
  await wait(80);
  assert.deepEqual(events.map((x) => x.type), ['reaction', 'comment']);
  e.leave();
  assert.equal(e.state.relayId, null);
  assert.ok(api.calls.some(([op]) => op === 'relay_leave'));
});

test('mic and camera: permission errors from the dev switch, success otherwise', async () => {
  const api = fakeApi();
  const cfg = { mic: 'denied' };
  const e = createRelayEngine({ api, config: () => cfg, pollMs: 1000, levelMs: 1000 });
  await e.join('r1');
  await assert.rejects(e.setMic(true), (x) => x.code === 'denied');
  assert.equal(e.state.mic, false);
  cfg.mic = 'frame_blocked';
  await assert.rejects(e.setMic(true), (x) => x.code === 'frame_blocked');
  delete cfg.mic;
  await e.setMic(true);
  assert.equal(e.state.mic, true);
  assert.ok(!api.calls.some(([op]) => op === 'relay_dev_mic' || op === 'relay_mute'), 'the engine leaves relay_mute to the page');
  cfg.camera = 'nodevice';
  await assert.rejects(e.setCamera(true), (x) => x.code === 'nodevice');
  assert.deepEqual((await e.devices()).cameras, []);
  assert.equal((await e.devices()).mics.length, 2);
  e.leave();
});

test('ended event stops the room', async () => {
  const api = fakeApi();
  const e = createRelayEngine({ api, config: () => ({}), pollMs: 20, levelMs: 50 });
  const st = [];
  e.on('status', (s) => st.push(s.state));
  await e.join('r1');
  await wait(60); // the first poll marks "now"; earlier events do not replay
  api.push({ type: 'ended' });
  await wait(120);
  assert.equal(st.at(-1), 'ended');
  e.leave();
});

test('video frames draw on an attached canvas', async () => {
  const api = fakeApi();
  const ops = [];
  const ctx = new Proxy({}, { get: (_, k) => (k === 'createLinearGradient' ? () => ({ addColorStop() {} }) : (...a) => ops.push(k)), set: () => true });
  const canvas = { width: 0, height: 0, clientWidth: 320, clientHeight: 180, getContext: () => ctx };
  const e = createRelayEngine({ api, config: () => ({}), pollMs: 1000, levelMs: 1000 });
  await e.join('r1');
  e.attachVideo('h', canvas);
  await wait(30);
  assert.ok(ops.includes('fillRect') && ops.includes('fillText'));
  e.attachVideo('h', null);
  e.leave();
});

test('replay: plays, seeks, ends; reports an unavailable recording', async () => {
  const api = fakeApi();
  const e = createRelayEngine({ api, config: () => ({ replaySpeed: 8 }) });
  const p = e.replay('r1');
  const times = [];
  let ended = false;
  p.on('time', (t) => times.push(t.ms));
  p.on('ended', () => { ended = true; });
  await p.loaded;
  assert.equal(p.durationMs, 3000);
  p.seek(1000);
  p.play();
  await wait(700);
  assert.ok(ended, 'reached the end');
  assert.equal(times.at(-1), 3000);
  p.destroy();
  api.relay.recording = { available: false };
  const q = e.replay('r1');
  let err = null;
  q.on('error', (x) => { err = x; });
  await q.loaded;
  assert.equal(err?.code, 'unavailable');
  q.destroy();
});
