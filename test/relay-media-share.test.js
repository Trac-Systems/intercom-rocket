import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AUDIO, AVC, FULL, HIGH, KEY, LEGACY_FRAME_BYTES, LOW, MAX_FRAME_BYTES, SHARE_AUDIO, SHARE_FULL, SHARE_HIGH, SHARE_LOW,
  decodeFrame, encodeFrame, legacyLayers,
} from '../src/relay-media-wire.js';
import { RelaySendQueue } from '../src/relay-media-queue.js';
import { assignTree } from '../src/relay-media-tree.js';
import { FakeRelayBus, relayMemory, waitFor } from './helpers/fake-relay-room.js';

const frame = (layer, { seq = 0, flags = KEY, stream = 0, bytes = 2 } = {}) =>
  encodeFrame({ stream, layer, seq, tsMs: Date.now() >>> 0, flags, payload: Buffer.alloc(bytes, seq & 255) });

test('the newer layers have their own sizes and codec flag; older layers keep the old limits', () => {
  for (const layer of [FULL, SHARE_AUDIO, SHARE_LOW, SHARE_HIGH, SHARE_FULL]) {
    assert.equal(decodeFrame(frame(layer)).layer, layer);
  }
  for (const layer of [FULL, SHARE_LOW, SHARE_HIGH, SHARE_FULL]) {
    assert.equal(decodeFrame(frame(layer, { flags: KEY | AVC })).flags, KEY | AVC, 'H.264 on a newer video layer');
  }
  for (const layer of [AUDIO, LOW, HIGH, SHARE_AUDIO]) {
    assert.throws(() => frame(layer, { flags: KEY | AVC }), RangeError, 'no H.264 flag on sound or the first video layers');
  }
  for (const layer of [3, 5, 128]) assert.throws(() => frame(layer), RangeError);
  // Older nodes accept 192 KiB frames: the first layers stay below it, the newer ones may use 512 KiB.
  assert.throws(() => frame(HIGH, { bytes: LEGACY_FRAME_BYTES }), RangeError);
  assert.equal(decodeFrame(frame(SHARE_FULL, { bytes: LEGACY_FRAME_BYTES * 2 })).layer, SHARE_FULL);
  assert.throws(() => frame(SHARE_FULL, { bytes: MAX_FRAME_BYTES }), RangeError);
});

function queueOf(layer) {
  let keys = 0;
  const queue = new RelaySendQueue(() => keys++, layer);
  const sent = [];
  const push = (layer, flags, now) => {
    const bytes = frame(layer, { seq: sent.length, flags });
    const before = queue.items.length;
    queue.push({ frame: decodeFrame(bytes), wire: bytes }, now);
    if (queue.items.length > before) sent.push(layer);
    queue.items.length = 0;
    queue.bytes = 0;
  };
  return { queue, sent, push, keys: () => keys };
}

test('a 1080p wish gets 720p until a 1080p key frame arrives, then only 1080p', () => {
  const { queue, sent, push } = queueOf(FULL);
  queue.resetVideo();
  push(HIGH, KEY, 0);
  push(FULL, 0, 10); // no 1080p key frame yet: not available
  push(HIGH, 0, 20);
  push(FULL, KEY, 30);
  push(HIGH, 0, 40); // 1080p is now the best layer: 720p stops
  push(FULL, 0, 50);
  assert.deepEqual(sent, [HIGH, HIGH, FULL, FULL]);
});

test('a congested link steps down one size and climbs back one size per calm stretch', () => {
  const { queue, sent, push, keys } = queueOf(FULL);
  queue.resetVideo();
  push(HIGH, KEY, 0);
  push(FULL, KEY, 10);
  push(FULL, 0, 20);
  queue.now = 30;
  queue.congested();
  assert.equal(queue.layer, HIGH, '1080p down to 720p, not straight to 360p');
  assert.ok(keys() > 0);
  push(FULL, KEY, 40);
  push(HIGH, 0, 50); // waits for a key frame
  push(HIGH, KEY, 60);
  assert.deepEqual(sent.slice(-1), [HIGH]);
  queue.recovered();
  assert.equal(queue.layer, HIGH, 'the first calm stretch only clears the lag mark');
  queue.recovered();
  assert.equal(queue.layer, FULL, 'the next one goes back up to 1080p');
  assert.equal(queue.limited, false);
});

test('legacy subscriptions: 1080p becomes 720p for an older parent', () => {
  assert.equal(legacyLayers(FULL | SHARE_FULL | SHARE_AUDIO), HIGH);
  assert.equal(legacyLayers(LOW | FULL), LOW | HIGH);
  assert.equal(legacyLayers(LOW), LOW);
});

test('a viewer on an older version gets neither 1080p nor shared screens or sound', () => {
  const { queue, sent, push } = queueOf(HIGH);
  queue.resetVideo();
  for (const layer of [HIGH, FULL, SHARE_AUDIO, SHARE_HIGH, SHARE_FULL]) push(layer, KEY, 0);
  assert.deepEqual(sent, [HIGH]);
  queue.now = 1;
  queue.congested();
  assert.equal(queue.layer, LOW, 'a 720p viewer steps down to 360p as before');
});

test('shared sound rides with the voice (no key frames) only for links that asked for it', () => {
  const { queue, sent, push } = queueOf(HIGH | SHARE_AUDIO | SHARE_FULL);
  queue.resetVideo();
  push(SHARE_AUDIO, 0, 0);
  push(SHARE_HIGH, 0, 5);
  push(SHARE_HIGH, KEY, 10);
  push(SHARE_AUDIO, 0, 20);
  assert.deepEqual(sent, [SHARE_AUDIO, SHARE_HIGH, SHARE_AUDIO]);
});

test('a new viewer gets a parent that knows the newer layers whenever one has room', () => {
  const member = (layers, fanout = 2) => ({ upKbps: 0, fanout, layers });
  // Older nodes with more upload room would be placed first by capacity alone and take the slots near the root.
  const members = new Map([['root', member(true, 1)], ['a-old1', member(false, 4)], ['a-old2', member(false, 4)],
    ['new1', member(true)], ['new2', member(true)], ['new3', member(true)]]);
  const edges = assignTree({ root: 'root', members, kind: 'voice', streamKbps: 32 });
  const known = key => key === 'root' || members.get(key).layers;
  for (const key of ['new1', 'new2', 'new3']) assert.ok(known(edges.get(key).parent), key + ' under ' + edges.get(key).parent);
  for (const key of ['a-old1', 'a-old2']) assert.ok(edges.get(key)?.parent, key + ' still has a parent');
  // With no room left among newer nodes, a new viewer still gets an older parent (voice and camera) instead of none.
  const crowded = new Map([['root', { ...member(true), fanout: 1 }], ['old', member(false, 4)], ['a', member(true, 0)], ['b', member(true, 0)]]);
  const fallback = assignTree({ root: 'root', members: crowded, kind: 'voice', streamKbps: 32 });
  assert.ok(['a', 'b'].every(key => fallback.get(key)?.parent));
});

function enter(node) {
  node.plane = node.media.enter(node.room);
  return node;
}

test('only the host shares, a muted host keeps camera and share, and an older node gets the camera only', async t => {
  const bus = new FakeRelayBus({ kind: 'video', record: true });
  const net = relayMemory(t);
  const host = net.add(bus, 'host');
  const speaker = net.add(bus, 'speaker');
  const viewer = net.add(bus, 'listener');
  const older = net.add(bus, 'listener', { layers: false }); // links like Rocket 0.1.24
  for (const node of [host, speaker, viewer, older]) enter(node);
  await waitFor(() => host.plane.slot >= 0 && speaker.plane.slot >= 0 && speaker.plane.parent &&
    viewer.plane.parent && older.plane.parent);
  viewer.plane.hello({ audio: true, video: true, share: true, codecs: [] }, 'new page');
  older.plane.hello({ audio: true, video: true, codecs: [] }, 'old page');
  await waitFor(() => host.plane.links.get(viewer.plane.parent === host.room.me ? viewer.room.me : viewer.plane.parent)
    ?.queue.preferred & SHARE_FULL);
  const seen = { viewer: [], older: [] };
  viewer.plane.on('frame', bytes => seen.viewer.push(decodeFrame(bytes).layer));
  older.plane.on('frame', bytes => seen.older.push(decodeFrame(bytes).layer));
  const publish = (node, layer, flags = KEY) => node.plane.publish(frame(layer, { flags, stream: node.plane.slot }));

  assert.equal(publish(speaker, SHARE_HIGH), false, 'a speaker cannot share');
  // A live stream: key frames keep coming until the tree has carried each layer to both pages.
  const stream = async (layers, done) => {
    await waitFor(() => {
      for (const [layer, flags] of layers) assert.ok(publish(host, layer, flags));
      return done();
    });
  };
  await stream([[SHARE_AUDIO, 0], [SHARE_HIGH, KEY | AVC], [HIGH, KEY]], () =>
    [HIGH, SHARE_AUDIO, SHARE_HIGH].every(layer => seen.viewer.includes(layer)) && seen.older.includes(HIGH));
  assert.deepEqual([...new Set(seen.older)], [HIGH], 'an older node gets the camera, never the newer layers');

  bus.muted.add(host.room.me);
  for (const room of bus.rooms.values()) room.emit('roles');
  await waitFor(() => !host.room.speakers().includes(host.room.me));
  assert.equal(publish(host, AUDIO, 0), false, 'a muted microphone sends no voice');
  seen.viewer.length = 0;
  await stream([[SHARE_HIGH, KEY], [HIGH, KEY]], () => seen.viewer.includes(SHARE_HIGH) && seen.viewer.includes(HIGH));
  assert.ok(!seen.viewer.includes(AUDIO), 'muting the microphone stops only the voice: camera and share go on');
  // The recording keeps 720p of the shared screen and its sound, like the cameras.
  const recorded = bus.recorded.map(bytes => decodeFrame(bytes).layer);
  assert.ok(recorded.includes(SHARE_HIGH) && recorded.includes(SHARE_AUDIO) && recorded.includes(HIGH));
});
