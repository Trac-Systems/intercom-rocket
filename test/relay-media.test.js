import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { randomBytes } from 'node:crypto';
import {
  AUDIO, LOW, HIGH, KEY, STREAM_MAP, batchContains, channelId, channelProof, decodeFrame, encodeFrame,
  newNoncePrefix, openFrame, sealFrame, signBatch, verifyBatch,
} from '../src/relay-media-wire.js';
import { assignTree, mediaCapacity } from '../src/relay-media-tree.js';
import { RelaySendQueue } from '../src/relay-media-queue.js';
import { FakeRelayBus, relayMemory, relayTestnet, testWallet, waitFor } from './helpers/fake-relay-room.js';

const wire = (seq = 0, layer = AUDIO, flags = KEY, tsMs = Date.now() >>> 0, stream = 0) =>
  encodeFrame({ stream, layer, seq, tsMs, flags, payload: Buffer.from([seq & 255, 0x5a]) });

test('Relay wire format is fixed little endian and private epochs authenticate the header and payload', () => {
  const bytes = wire(0x44332211, HIGH, KEY, 0x88776655);
  assert.deepEqual([...bytes.subarray(0, 12)], [1, 0, 2, 1, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88]);
  const frame = decodeFrame(bytes);
  assert.equal(frame.tsMs, 0x88776655);
  assert.equal(decodeFrame(Buffer.alloc(12)), null);
  assert.equal(decodeFrame(Buffer.concat([Buffer.from([2]), bytes.subarray(1)])), null);
  const first = randomBytes(32);
  const next = randomBytes(32);
  const prefix = newNoncePrefix();
  const secret = sealFrame(bytes, frame, 17, first, prefix);
  const switched = sealFrame(bytes, frame, 18, next, prefix);
  assert.notDeepEqual(secret, switched);
  assert.deepEqual(openFrame(secret, decodeFrame(secret), epoch => epoch === 17 ? first : null), bytes);
  assert.deepEqual(openFrame(switched, decodeFrame(switched), epoch => epoch === 18 ? next : null), bytes);
  assert.equal(openFrame(secret, decodeFrame(secret), () => next), null);
  for (const index of [1, 4, secret.length - 1]) {
    const forged = Buffer.from(secret);
    forged[index] ^= 1;
    assert.equal(openFrame(forged, decodeFrame(forged), () => first), null);
  }
  assert.notDeepEqual(channelId('room', first), channelId('room', next));
  assert.notDeepEqual(channelProof('room', 17, first, 'a', 'b'), channelProof('room', 17, first, 'b', 'a'));
});

test('public signed batches accept independently forwarded frames and reject forged content', () => {
  const wallet = testWallet();
  const wrong = testWallet();
  const entries = [1, 2, 3].map(seq => ({ frame: decodeFrame(wire(seq)), wire: wire(seq, AUDIO, KEY, 123) }));
  const proof = signBatch('room', entries, bytes => wallet.sign(bytes));
  const checked = verifyBatch('room', proof, wallet.publicKey);
  assert.ok(checked);
  assert.ok(batchContains(checked, entries[2].wire, decodeFrame(entries[2].wire)));
  assert.equal(verifyBatch('other', proof, wallet.publicKey), null);
  assert.equal(verifyBatch('room', proof, wrong.publicKey), null);
  assert.equal(batchContains(checked, wire(3, HIGH, KEY, 123), decodeFrame(wire(3, HIGH, KEY, 123))), false);
});

test('the 1,000-listener tree caps fan-out, excludes relayed leaves, and keeps unaffected edges on churn', async () => {
  const members = new Map([['root', { fanout: 8, upKbps: 20_000 }]]);
  for (let i = 0; i < 1000; i++) members.set('listener-' + i, {
    fanout: 4 + i % 5, upKbps: [600, 1600, 3200, 6800, 14_000][i % 5], relayed: i % 13 === 0,
  });
  members.set('speaker', { fanout: 4, upKbps: 6000, direct: true });
  const options = { root: 'root', kind: 'voice', members, streamKbps: 160 };
  const edges = assignTree(options);
  assert.equal(edges.size, 1001);
  assert.equal(edges.get('speaker').parent, 'root');
  const children = new Map();
  let depth = 0;
  for (const [key, edge] of edges) {
    if (!children.has(edge.parent)) children.set(edge.parent, []);
    children.get(edge.parent).push(key);
    const visited = new Set([key]);
    for (let parent = edge.parent; parent !== 'root'; parent = edges.get(parent).parent) {
      assert.ok(!visited.has(parent));
      visited.add(parent);
    }
    depth = Math.max(depth, visited.size);
    if (edge.standby) assert.ok(!members.get(edge.standby).relayed);
  }
  assert.ok(depth <= 7, 'tree depth ' + depth);
  for (const [key, list] of children) assert.ok(list.filter(child => child !== 'speaker').length <=
    mediaCapacity('voice', members.get(key), 160));
  // Deliver one frame using asynchronous in-process hops along every edge.
  const got = new Set();
  async function hop(name, bytes) {
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(decodeFrame(bytes).payload, Buffer.from([42, 0x5a]));
    got.add(name);
    await Promise.all((children.get(name) ?? []).map(child => hop(child, bytes)));
  }
  await hop('root', wire(42));
  assert.equal(got.size, 1002);
  members.set('new-listener', { fanout: 0 });
  const joined = assignTree({ ...options, previous: edges });
  const unchanged = [...edges].filter(([key, edge]) => joined.get(key)?.parent === edge.parent).length;
  assert.ok(unchanged >= edges.size - 2);
  members.delete('listener-4');
  const left = assignTree({ ...options, previous: joined });
  assert.equal(left.size, joined.size - 1);
  assert.ok([...left].filter(([key, edge]) => joined.get(key)?.parent !== edge.parent).length < 40);
});

test('queue drops stale audio, lowers video, and resumes at a key frame', () => {
  let keyRequests = 0;
  const queue = new RelaySendQueue(() => keyRequests++);
  const push = (seq, layer, flags, now) => {
    const bytes = wire(seq, layer, flags);
    queue.push({ frame: decodeFrame(bytes), wire: bytes }, now);
  };
  push(0, AUDIO, KEY, 0);
  push(1, HIGH, KEY, 10);
  push(2, AUDIO, KEY, 35);
  queue.trim(325);
  assert.equal(queue.layer, LOW);
  push(3, LOW, 0, 326);
  push(4, LOW, KEY, 327);
  push(5, LOW, 0, 328);
  assert.deepEqual(queue.items.map(({ frame }) => frame.seq), [0, 2, 4, 5]);
  assert.ok(keyRequests > 0);
  queue.trim(1001);
  assert.deepEqual(queue.items.map(({ frame }) => frame.seq), [2]);
  assert.equal(queue.bytes, queue.items[0].wire.length);
});

function enter(node) {
  node.plane = node.media.enter(node.room);
  return node;
}

test('standby takes over a lost media link within one second and resumes verified playback', async t => {
  const bus = new FakeRelayBus();
  const net = relayMemory(t);
  const root = net.add(bus, 'host');
  const listeners = Array.from({ length: 10 }, () => net.add(bus, 'listener'));
  const all = [root, ...listeners].map(enter);
  const chosen = await waitFor(() => listeners.find(node => {
    const assignment = node.plane.edges.get(node.room.me);
    return assignment?.parent !== root.room.me && assignment?.standby && node.plane.links.get(assignment.standby)?.ready &&
      node.plane.parent === assignment.parent;
  }));
  const before = chosen.plane.parent;
  const assigned = chosen.plane.edges.get(chosen.room.me).standby;
  const frames = [];
  chosen.plane.on('frame', value => frames.push(value));
  root.plane.publish(wire(1));
  await waitFor(() => frames.length === 1);
  const start = Date.now();
  net.break(chosen, all.find(node => node.room.me === before));
  await waitFor(() => chosen.plane.parent === assigned, 1000);
  root.plane.publish(wire(2));
  await waitFor(() => frames.length === 2, 1000);
  t.diagnostic('Standby to verified frame: ' + (Date.now() - start) + ' ms');
  assert.ok(Date.now() - start < 1000);
});

test('private media arrives without gaps across a delayed epoch update and recordings store ciphertext', async t => {
  const bus = new FakeRelayBus({ audience: 'private', record: true });
  const net = relayMemory(t);
  const root = net.add(bus, 'host');
  const listener = net.add(bus, 'listener');
  enter(root);
  enter(listener);
  await waitFor(() => listener.plane.parent && root.plane.links.get(listener.room.me)?.active && root.plane.slot >= 0);
  const received = [];
  listener.plane.on('frame', frame => received.push(decodeFrame(frame)));
  assert.ok(root.plane.publish(wire(1)));
  await waitFor(() => received.length === 1);
  const epoch = bus.rekey({ delayKeys: [listener.room.me] });
  assert.ok(root.plane.publish(wire(2)));
  await waitFor(() => listener.plane.future.length === 1);
  bus.updateEpoch(listener.room.me, epoch);
  await waitFor(() => received.length === 2);
  assert.deepEqual(received.map(frame => frame.payload[0]), [1, 2]);
  assert.equal(decodeFrame(bus.recorded[0]).stream, STREAM_MAP);
  assert.notDeepEqual(decodeFrame(bus.recorded[2]).payload, received[1].payload);
});

test('real private DHT swarm routes ordered media from two speakers through the root to six listeners', { timeout: 35_000 }, async t => {
  const net = await relayTestnet(t, 7650);
  const bus = new FakeRelayBus({ record: true });
  const root = net.add(bus, 'host');
  const speakers = Array.from({ length: 2 }, () => net.add(bus, 'speaker'));
  const listeners = Array.from({ length: 6 }, () => net.add(bus, 'listener'));
  await net.start();
  const byKey = new Map([root, ...speakers, ...listeners].map(node => [node.room.me, node]));
  await waitFor(() => [...speakers, ...listeners].every(node => {
    const primary = node.plane.edges.get(node.room.me)?.parent;
    return primary && node.plane.parent === primary && byKey.get(primary).plane.links.get(node.room.me)?.active;
  }) && speakers.every(node => node.plane.slot >= 0), 20_000);
  const deliveries = listeners.map(node => {
    const list = [];
    node.plane.on('frame', wire => list.push({ ...decodeFrame(wire), at: Date.now() >>> 0 }));
    return list;
  });
  for (let i = 0; i < 20; i++) {
    for (const speaker of speakers) assert.ok(speaker.plane.publish(wire(i, AUDIO, KEY, Date.now() >>> 0, speaker.plane.slot)));
    await delay(20);
  }
  try { await waitFor(() => deliveries.every(list => list.length === 40), 5000); }
  catch (error) {
    t.diagnostic('Listener counts ' + deliveries.map(list => list.length).join(', ') +
      ', recorded frames ' + bus.recorded.length);
    throw error;
  }
  assert.equal(bus.recorded.length, 41);
  assert.ok(root.plane.links.size >= 2);
  for (const list of deliveries) {
    for (const speaker of speakers) {
      const slot = root.plane.slots.indexOf(speaker.room.me);
      assert.deepEqual(list.filter(frame => frame.stream === slot).map(frame => frame.payload[0]), [...Array(20).keys()]);
    }
  }
  const elapsed = deliveries.flat().map(frame => (frame.at - frame.tsMs) | 0).sort((a, b) => a - b);
  t.diagnostic('240 deliveries; median ' + elapsed[120] + ' ms, p95 ' + elapsed[228] + ' ms, max ' + elapsed.at(-1) + ' ms');
});

test('a live listener drops a forged frame and abandons the forwarding parent', async t => {
  const bus = new FakeRelayBus();
  const net = relayMemory(t);
  const root = net.add(bus, 'host');
  const listeners = Array.from({ length: 10 }, () => net.add(bus, 'listener'));
  for (const node of [root, ...listeners]) enter(node);
  const chosen = await waitFor(() => listeners.find(node => {
    const { parent, standby } = node.plane.edges.get(node.room.me) ?? {};
    return parent && parent !== root.room.me && standby && node.plane.links.get(standby)?.ready &&
      node.plane.parent === parent;
  }));
  const previous = chosen.plane.parent;
  const forwarder = listeners.find(node => node.room.me === previous);
  const down = forwarder.plane.links.get(chosen.room.me);
  await waitFor(() => down.active);
  const frames = [];
  chosen.plane.on('frame', bytes => frames.push(decodeFrame(bytes)));
  root.plane.publish(wire(1));
  await waitFor(() => frames.length === 1);
  // A synthetic frame offered by the forwarding link without a matching source signature.
  down.channel.messages[0].send(wire(55));
  await waitFor(() => chosen.plane.parent && chosen.plane.parent !== previous);
  assert.equal(frames.length, 1);
  root.plane.publish(wire(2));
  await waitFor(() => frames.length === 2);
  assert.deepEqual(frames.map(frame => frame.payload[0]), [1, 2]);
});

test('both video layers cross the same tree with a low-layer downstream child', async t => {
  const bus = new FakeRelayBus({ kind: 'video', record: true });
  const net = relayMemory(t);
  const root = net.add(bus, 'host');
  const speaker = net.add(bus, 'speaker');
  const listeners = [net.add(bus, 'listener'), net.add(bus, 'listener')];
  for (const node of [root, speaker, ...listeners]) enter(node);
  speaker.plane.fanout = 0;
  speaker.plane.announce();
  const byKey = new Map([root, speaker, ...listeners].map(node => [node.room.me, node]));
  const child = await waitFor(() => listeners.find(node => listeners.some(other => other.room.me === node.plane.parent)));
  const forwarder = byKey.get(child.plane.parent);
  await waitFor(() => child.plane.links.get(child.plane.parent)?.ready && speaker.plane.parent && speaker.plane.slot >= 0);
  child.plane.localVideo = LOW;
  child.plane.updateSubscription();
  forwarder.plane.hello({ video: true }, 'fixture');
  await waitFor(() => root.plane.links.get(forwarder.room.me)?.queue.layer === (LOW | HIGH));
  const parentFrames = [], childFrames = [];
  forwarder.plane.on('frame', bytes => parentFrames.push(decodeFrame(bytes).layer));
  child.plane.on('frame', bytes => childFrames.push(decodeFrame(bytes).layer));
  const send = layer => speaker.plane.publish(wire(layer, layer, KEY, Date.now() >>> 0, speaker.plane.slot));
  assert.ok(send(LOW));
  assert.ok(send(HIGH));
  await waitFor(() => parentFrames.length === 2 && childFrames.length === 1);
  assert.deepEqual(parentFrames, [LOW, HIGH]);
  assert.deepEqual(childFrames, [LOW]);
  assert.deepEqual(bus.recorded.map(bytes => decodeFrame(bytes).layer), [STREAM_MAP, HIGH]);
});
