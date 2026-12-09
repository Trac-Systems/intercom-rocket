import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { createRelayEngine } from '../lib/relay-media.js';

const source = await readFile(new URL('../lib/relay-audio-worklet.js', import.meta.url), 'utf8');

function worklets() {
  const names = new Map();
  class AudioWorkletProcessor {
    constructor() {
      this.messages = [];
      this.port = { postMessage: value => this.messages.push(value) };
    }
  }
  const clock = createContext({ AudioWorkletProcessor, currentFrame: 0, currentTime: 0, sampleRate: 48_000,
    registerProcessor: (name, Processor) => names.set(name, Processor) });
  runInContext(source, clock);
  return {
    create: name => new (names.get('rocket-relay-' + name))(),
    advance(frames) {
      clock.currentFrame += frames;
      clock.currentTime = clock.currentFrame / clock.sampleRate;
    },
  };
}

test('Relay engine and replay expose the documented controls before any browser media opens', async () => {
  const calls = [];
  const engine = createRelayEngine({ api: { tool: async (name, args) => {
    calls.push({ name, args });
    return { relay: { recording: { durationMs: 1200 } } };
  } } });
  assert.deepEqual(engine.state, { relayId: null, mic: false, camera: false, share: false, shareParts: null, shareSound: null, volume: { mic: 1, sound: 1 }, listen: { voices: 1, sound: 1 },
    pip: { on: true, corner: 'br', size: 'm' }, pipActive: false, status: 'ended' });
  assert.equal(typeof engine.setShare, 'function');
  assert.equal(typeof engine.attachShare, 'function');
  assert.deepEqual(await engine.devices(),
    { mics: [], cameras: [] });
  assert.equal(typeof engine.on('status', () => {}), 'function');
  const player = engine.replay('relay');
  await Promise.resolve();
  assert.equal(player.durationMs, 1200);
  assert.deepEqual(calls, [{ name: 'relay_show', args: { id: 'relay' } }]);
  const times = [];
  player.on('time', ms => times.push(ms));
  player.seek(-2);
  player.seek(1300);
  assert.deepEqual(times, [0, 1200]);
});

test('capture worklet downmixes and transfers a 20 ms packet', () => {
  const test = worklets();
  const capture = test.create('capture');
  for (let i = 0; i < 8; i++) {
    capture.process([[new Float32Array(128).fill(0.5), new Float32Array(128).fill(0.25)]]);
    test.advance(128);
  }
  assert.equal(capture.messages.length, 1);
  assert.equal(capture.messages[0].samples.length, 960);
  assert.equal(capture.messages[0].samples[0], 0.375);
  assert.equal(capture.messages[0].samples.at(-1), 0.375);
  for (let i = 0; i < 80; i++) {
    capture.process([[new Float32Array(128)]]);
    test.advance(128);
  }
  assert.equal(capture.messages.length, 8);
  capture.port.onmessage();
  for (let i = 0; i < 8; i++) {
    capture.process([[new Float32Array(128)]]);
    test.advance(128);
  }
  assert.equal(capture.messages.length, 9);
});

test('mix worklet caps speakers at sixteen, buffers audio, and reports speaking levels', () => {
  const test = worklets();
  const mix = test.create('mix');
  mix.port.onmessage({ data: { target: 120 } });
  for (let i = 0; i < 17; i++) {
    mix.port.onmessage({ data: { key: 'speaker-' + i, tsMs: 1000, samples: new Float32Array(960).fill(0.15) } });
  }
  assert.equal(mix.streams.size, 16);
  const output = new Float32Array(128);
  mix.process([], [[output]]);
  assert.ok(output.every(sample => sample === 0));
  test.advance(5760);
  mix.process([], [[output]]);
  // The first 2 ms fade in (no click at a speaker's first packet), then full level.
  assert.ok(output.subarray(96).every(sample => sample > 0.59 && sample < 0.61));
  assert.ok(output[0] === 0 && output[48] > 0 && output[48] < 0.59);
  for (let i = 0; i < 40; i++) {
    output.fill(0);
    test.advance(128);
    mix.process([], [[output]]);
  }
  const levels = mix.messages.find(message => message.levels['speaker-0'] > 0)?.levels;
  assert.ok(levels);
  assert.ok(!Object.hasOwn(levels, 'speaker-16'));
  mix.port.onmessage({ data: { remove: 'speaker-0' } });
  assert.equal(mix.streams.size, 15);
  mix.port.onmessage({ data: { reset: true } });
  assert.equal(mix.streams.size, 0);
});

/** Run the mixer like an AudioWorklet: deliver packets at their arrival frames and render 128-frame quanta. */
function playout({ target = 80, packets, until }) {
  const test = worklets();
  const mix = test.create('mix');
  mix.port.onmessage({ data: { target } });
  const out = [];
  const queue = packets.slice().sort((a, b) => a.arrive - b.arrive);
  let frame = 0;
  while (frame < until) {
    while (queue.length && queue[0].arrive <= frame) {
      const { tsMs, samples } = queue.shift();
      mix.port.onmessage({ data: { key: 'a', tsMs, samples } });
    }
    const output = new Float32Array(128);
    mix.process([], [[output]]);
    out.push(output);
    test.advance(128);
    frame += 128;
  }
  const all = new Float32Array(out.length * 128);
  out.forEach((chunk, i) => all.set(chunk, i * 128));
  const stats = mix.messages.at(-1)?.stats;
  return { all, stats, mix };
}
const tone = (k, level = 0.3) => Float32Array.from({ length: 960 }, (_, i) => level * Math.sin((k * 960 + i) * 2 * Math.PI * 300 / 48000));
/** Frames of silence inside the played span (after the first sound until the last). */
function holes(all) {
  let first = all.findIndex(v => v !== 0), last = all.length - 1;
  while (last > 0 && all[last] === 0) last--;
  let silent = 0;
  for (let i = first; i <= last; i++) if (all[i] === 0 && all[i - 1] === 0 && all[i + 1] === 0) silent++;
  return silent;
}

test('mix worklet plays 20 ms packets back to back despite whole-millisecond timestamps and arrival jitter', () => {
  // Sender timestamps carry a fractional start (rounded to whole ms) and arrive in 90 ms batches with 0-40 ms jitter.
  const packets = [];
  for (let k = 0; k < 150; k++) {
    const tsMs = Math.round(1000.6 + k * 20) >>> 0;
    const batch = Math.floor(k / 4);
    const arrive = Math.round((batch * 80 + 90 + ((batch * 37) % 41)) * 48);
    packets.push({ tsMs, arrive, samples: tone(k) });
  }
  const { all, stats } = playout({ packets, until: 48 * 3600 });
  assert.equal(holes(all), 0, 'no silence inside continuous speech');
  assert.equal(stats.late, 0);
  assert.equal(stats.dropped, 0);
});

test('mix worklet moves the playout point once for a late burst instead of dropping speech', () => {
  const packets = [];
  for (let k = 0; k < 200; k++) {
    // A 400 ms network stall at packet 60: everything after it arrives 400 ms later than before.
    const arrive = (100 + k * 20 + (k >= 60 ? 400 : 0)) * 48;
    packets.push({ tsMs: 5000 + k * 20, arrive, samples: tone(k) });
  }
  const { all, stats, mix } = playout({ packets, until: 48 * 5200 });
  assert.equal(stats.dropped, 0, 'no packet dropped');
  assert.ok(stats.late >= 1 && stats.late <= 2, 'one move of the playout point, got ' + stats.late);
  // All 200 packets played: total non-silent samples cover them.
  let sound = 0;
  for (const v of all) if (v !== 0) sound++;
  assert.ok(sound > 199 * 960 * 0.98, 'played ' + sound + ' samples');
  // The buffer adapted: later jitter is covered.
  assert.ok(mix.streams.get('a').need >= 80);
});

test('mix worklet removes spare delay by skipping silent packets only', () => {
  const packets = [];
  let last = 0;
  for (let k = 0; k < 400; k++) {
    // First 2 s arrive with heavy jitter (buffer grows), then smooth; speech every other second, silence between.
    // A reliable stream delivers in order: a packet never arrives before the one sent ahead of it.
    const jitter = k < 100 ? (k % 5) * 60 : 0;
    const speaking = Math.floor(k / 50) % 2 === 0;
    last = Math.max(last, (100 + k * 20 + jitter) * 48);
    packets.push({ tsMs: 9000 + k * 20, arrive: last, samples: speaking ? tone(k) : new Float32Array(960) });
  }
  const { stats } = playout({ packets, until: 48 * 8400 });
  assert.ok(stats.trimmed > 0, 'trimmed silent packets');
  assert.equal(stats.dropped, 0);
});

test('continuous music after a long stall plays everything and shrinks back with short spaced skips', () => {
  // Shared music never goes quiet. The listener's computer stalls for 1.5 s at packet 100: those packets arrive at
  // once. Before 0.1.34 the buffer cut up to 2 s of music in one piece when it shrank back.
  const packets = [];
  for (let k = 0; k < 1500; k++) {
    const sent = 100 + k * 20;
    const arrive = (k >= 100 && k < 175 ? 100 + 175 * 20 : sent) * 48;
    packets.push({ tsMs: 20_000 + k * 20, arrive, samples: tone(k) });
  }
  // Stop while packets still flow (the last is sent at 30.1 s) to read the buffer length.
  const { all, stats, mix } = playout({ target: 250, packets, until: 48 * 29_000 });
  assert.equal(stats.dropped, 0, 'nothing dropped');
  assert.ok((stats.skipped ?? 0) > 0, 'shrank by skipping single packets');
  // At most a 10% catch-up: never two skips closer than LOUD_EVERY packets, so the spare delay drains gradually.
  assert.ok(stats.skipped <= Math.ceil(1450 / 10), 'skips ' + stats.skipped);
  const last = mix.streams.get('a').queue.at(-1);
  const delayMs = (last.start + last.samples.length - 48 * 29_000) / 48;
  assert.ok(delayMs < 700, 'buffer back near its target, ' + Math.round(delayMs) + ' ms');
  // The stall itself leaves a gap (no data arrived); after the backlog arrives nothing more goes silent.
  assert.ok(holes(all.subarray(48 * 4000)) < 48 * 5, 'no silence after the stall, ' + holes(all.subarray(48 * 4000)) + ' frames');
});

test('shared sound keeps its stereo, voices play on both sides, and only voices light speaking rings', () => {
  const test = worklets();
  const capture = test.create('capture-stereo');
  for (let i = 0; i < 8; i++) capture.process([[new Float32Array(128).fill(0.5), new Float32Array(128).fill(-0.25)]]);
  const [packet] = capture.messages;
  assert.equal(packet.samples.length, 960);
  assert.ok(packet.samples.every(sample => sample === 0.5) && packet.right.every(sample => sample === -0.25));

  const mix = test.create('mix');
  // A listener: voices and shared sound share the 250 ms floor, so both play together here.
  mix.port.onmessage({ data: { target: 250 } });
  mix.port.onmessage({ data: { key: 'host', tsMs: 1000, samples: new Float32Array(960).fill(0.2) } });
  mix.port.onmessage({ data: { key: 'host#share', tsMs: 1000, samples: new Float32Array(960).fill(0.3),
    right: new Float32Array(960).fill(-0.1) } });
  // On stage the floor for voices is 80 ms, shared sound (a game) keeps 250 ms.
  mix.target = 80;
  assert.equal(mix.desired(mix.streams.get('host')), 120);
  assert.equal(mix.desired(mix.streams.get('host#share')), 250);
  mix.target = 250;
  test.advance(12_000);
  const left = new Float32Array(128);
  const right = new Float32Array(128);
  mix.process([], [[left, right]]);
  const gain = 1 / Math.sqrt(2);
  assert.ok(Math.abs(left[120] - (0.2 + 0.3) * gain) < 1e-6, 'left = voice + shared left');
  assert.ok(Math.abs(right[120] - (0.2 - 0.1) * gain) < 1e-6, 'right = voice + shared right');
  for (let i = 0; i < 40; i++) {
    left.fill(0);
    right.fill(0);
    test.advance(128);
    mix.process([], [[left, right]]);
  }
  const levels = mix.messages.find(message => message.levels?.host > 0)?.levels;
  assert.ok(levels && !Object.hasOwn(levels, 'host#share'));
});
