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
  assert.deepEqual(engine.state, { relayId: null, mic: false, camera: false, status: 'ended' });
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
  assert.ok(output.every(sample => sample > 0.59 && sample < 0.61));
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
