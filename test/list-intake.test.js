import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { WebSocketServer } from 'ws';
import { checkBootstrap, splitOptions } from '../packages/net/src/bootstrap.js';
import { startRelayOnly } from '../packages/net/src/relay-only.js';
import BlindRelay from '../packages/net/vendor/intercom-blind-relay/index.js';
import { relayKeys } from '../packages/net/vendor/intercom-blind-relay/config.js';
import { DirectCrypto } from '../src/direct-crypto.js';
import { parsePreview } from '../src/link-preview.js';
import { DEFAULT_SCHEDULE, nextSlot } from '../src/posting.js';
import { AUDIO, encodeFrame } from '../src/relay-media-wire.js';
import { installRelaySocket, MAX_RELAY_SOCKETS, validMediaCaps } from '../src/relay-media-socket.js';
import { MAX_CHUNK_ITEMS, packChunk, unpackChunk } from '../src/relay-record-format.js';
import { RelayChannelQueue } from '../src/relays.js';
import { issueDelegation, makeId, randomKey } from '../src/relay-wire.js';
import { OWNER, startRocket } from '../src/rocket.js';
import { digest } from '../src/shared.js';
import { callTool } from '../src/tools.js';
import { fixture, tool, wallet } from './fixture.js';
import { FakeRelayBus, relayMemory } from './helpers/fake-relay-room.js';

const keyAt = i => i.toString(16).padStart(64, '0');

test('static relay keys and merged signed relay configuration are capped at 32', async () => {
  const keys = Array.from({ length: 33 }, (_, i) => keyAt(i + 1));
  assert.throws(() => relayKeys(keys), /at most 32 blind relay keys/);
  assert.throws(() => relayKeys(keys.join(',')), /at most 32 blind relay keys/);
  await assert.rejects(startRocket({ blindRelays: keys }), /at most 32 blind relay keys/);
  const blind = new BlindRelay({ swarm: {} }, { relays: keys.slice(0, 30) });
  blind.setRelays(keys.slice(30));
  assert.deepEqual(blind.stats().configured_relays, keys.slice(0, 32));
  assert.equal(blind.stats().configured_relays_more, true);
  blind.setRelays([keys[0]]);
  assert.equal(blind.stats().configured_relays_more, false);
});

test('both Rocket startup paths reject oversized bootstrap intake before opening storage', async () => {
  const addresses = Array.from({ length: 33 }, (_, i) => '127.0.0.1:' + (i + 1));
  assert.throws(() => splitOptions([addresses.slice(0, 32).join(','), addresses[32]], 32, 'swarm bootstrap addresses'),
    /at most 32 swarm bootstrap addresses/);
  await assert.rejects(startRocket({ bootstrap: addresses }), /at most 32 swarm bootstrap addresses/);
  await assert.rejects(startRelayOnly({ bootstrap: addresses }), /at most 32 swarm bootstrap addresses/);
  assert.throws(() => checkBootstrap(['127.0.0.1:65536']), /Invalid swarm bootstrap address/);
  assert.doesNotThrow(() => checkBootstrap([{ host: '127.0.0.1', port: 49_999 }, ...addresses.slice(0, 31)]));
});

test('local and decrypted peer DM payloads enforce 64 items and eight container levels', async t => {
  const env = await fixture(t);
  const node = await env.node('dm');
  const identity = wallet();
  const sender = identity.publicKey.toString('hex');
  const valid = Array(64).fill(0);
  const oversized = [...valid, 0];
  const nested = depth => {
    let value = 0;
    for (let i = 0; i < depth; i++) value = [value];
    return value;
  };
  for (const payload of [oversized, { wrapped: oversized }, nested(9)]) {
    const result = await callTool(node.extension, OWNER, 'dm_send', { key: sender, payload });
    assert.equal(result.ok, false);
    assert.match(result.error.message, /at most 64 items/);
  }
  const cyclic = {};
  cyclic.loop = cyclic;
  const overDepth = await callTool(node.extension, { kind: 'agent', id: 'default' }, 'dm_send', { key: sender, payload: cyclic });
  assert.equal(overDepth.error.code, 'invalid_argument');
  const overBytes = await callTool(node.extension, OWNER, 'dm_send', { key: sender, payload: 'a'.repeat(2301) });
  assert.equal(overBytes.error.code, 'too_large');
  await tool(node, 'dm_send', { key: sender, payload: nested(8) });
  const readerIdentity = wallet();
  const reader = await env.node('reader', { wallet: readerIdentity });
  const recipient = reader.publicKey;
  const members = [sender, recipient].sort();
  const conversation = digest(JSON.stringify(['rocket-dm-v1', members, null]));
  const crypto = new DirectCrypto(identity);
  t.after(() => crypto.close());
  const inject = (id, payload) => {
    const value = { kind: 'dm', sender, recipient, conversation, id, at: Date.now(), payload, room: { members } };
    reader.extension.store.transaction(() => reader.extension.direct.receive({
      from: sender, message: { t: 'rocket_dm', v: 1, box: crypto.sealWire(value, recipient) },
    }));
  };
  inject('too-wide', oversized);
  inject('too-deep', nested(9));
  assert.equal(reader.extension.sql('SELECT count(*) AS n FROM rocket_dm_messages').get().n, 0);
  inject('okay', valid);
  assert.deepEqual((await tool(reader, 'dm_messages', { conversation })).messages[0].untrustedPayload, valid);

  const local = new DirectCrypto(readerIdentity);
  t.after(() => local.close());
  reader.extension.sql("UPDATE rocket_dm_messages SET ciphertext=? WHERE id='okay'").run(local.sealLocal({ payload: oversized }));
  const [legacy] = (await tool(reader, 'dm_messages', { conversation })).messages;
  assert.equal(legacy.untrustedPayload.length, 64);
  assert.equal(legacy.payloadMore, true);
});

test('media hello accepts only a bounded codec list and keeps supported scalar capabilities', t => {
  const capabilities = { audio: true, video: false, codecs: ['opus'] };
  assert.equal(validMediaCaps({ ...capabilities, codecs: Array(8).fill('opus') }), true);
  assert.equal(validMediaCaps({ ...capabilities, codecs: Array(9).fill('opus') }), false);
  assert.equal(validMediaCaps({ ...capabilities, codecs: ['not-supported'] }), false);
  const bus = new FakeRelayBus();
  const { media, room } = relayMemory(t).add(bus, 'host');
  const plane = media.enter(room);
  plane.hello({ ...capabilities, share: true, max: 'high', unrelated: [1, 2, 3] }, 'viewer');
  assert.deepEqual(plane.viewerCaps.get('viewer'), { audio: true, video: false, share: true });
});

test('a private invite after a host handoff keeps the local member, new root and aligned epochs within 100', async t => {
  const env = await fixture(t);
  const node = await env.node('roster');
  const origin = wallet();
  const nextRoot = wallet().publicKey.toString('hex');
  const root = origin.publicKey.toString('hex');
  const nonce = Buffer.alloc(16, 1).toString('base64url');
  const meta = { id: makeId(root, nonce), origin: root, nonce, root, terms: [], title: 'Private Relay', kind: 'voice',
    audience: 'private', state: 'live', startedAt: new Date().toISOString(), record: false, allowAgentComments: true,
    speakRequests: 'everyone', rev: 1, epoch: 1 };
  const secret = randomKey();
  const recordTopic = randomKey();
  const relays = node.extension.relays;
  const receive = (meta, secret) => node.extension.store.transaction(() =>
    relays.receiveInvite({ meta, secret, recordTopic, since: meta.epoch, invite: true }, meta.root));
  assert.equal(receive(meta, secret), true);
  const prior = relays.row(meta.id);
  prior.members = [root, node.publicKey, ...Array.from({ length: 98 }, (_, i) => keyAt(i + 1))];
  prior.memberEpochs = prior.members.map(() => 1);
  const old = relays.row.bind(relays);
  const read = t.mock.method(relays, 'row', id => id === meta.id ? prior : old(id));
  assert.equal(receive({ ...meta, root: nextRoot, terms: [issueDelegation(origin, meta, nextRoot, 0)], rev: 2, epoch: 2 }, randomKey()), true);
  read.mock.restore();
  const saved = relays.row(meta.id);
  assert.equal(saved.members.length, 100);
  assert.equal(saved.memberEpochs.length, saved.members.length);
  assert.equal(saved.memberEpochs[saved.members.indexOf(node.publicKey)], 2);
  assert.equal(saved.memberEpochs[saved.members.indexOf(nextRoot)], 2);
  assert.equal(saved.memberEpochs[saved.members.indexOf(root)], 1);
});

test('community jobs coalesce toggles, enforce 40 queued IDs and preserve the latest requested state', async t => {
  const env = await fixture(t);
  const node = await env.node('communities');
  const service = node.extension;
  const events = service.publicEvents;
  const id = i => keyAt(i + 1);
  for (let i = 0; i < 41; i++) service.sql(
    "INSERT INTO rocket_communities(id,key,name,moderators,ts,event) VALUES(?,?,'room','[]',?,'event')"
  ).run(id(i), node.publicKey, Date.now());
  const hold = Promise.withResolvers();
  let joins = 0;
  const requests = [];
  t.mock.method(service.network, 'join', () => ++joins === 1 ? hold.promise : Promise.resolve(true));
  t.mock.method(service.network, 'requestCommunity', channel => requests.push(channel));
  t.mock.method(service.network, 'leave', () => Promise.resolve());
  events.joinCommunity({ id: id(0) });
  await Promise.resolve();
  for (let j = 0; j < 80; j++) events.joinCommunity({ id: id(0), leave: j % 2 === 0 });
  for (let i = 1; i < 40; i++) {
    events.joinCommunity({ id: id(i) });
    events.joinCommunity({ id: id(i), leave: true });
  }
  try {
    assert.throws(() => events.joinCommunity({ id: id(40) }), /subscription queue is full/);
    assert.equal(events.communityRow(id(40)).joined, 0);
  } finally { hold.resolve(true); }
  await events.settle();
  assert.ok(joins <= 2);
  assert.equal(events.communityRow(id(0)).joined, 1);
  assert.ok(requests.every(channel => channel.endsWith(id(0))));
});

test('Relay operation and channel queues admit 32 jobs and reuse repeated channel intent', async t => {
  const env = await fixture(t);
  const node = await env.node('relay-queue');
  const relays = node.extension.relays;
  const args = { title: 'A scheduled Relay', kind: 'voice', audience: 'private', startsAt: new Date(Date.now() + 60_000).toISOString() };
  const pending = Array.from({ length: 32 }, () => relays.schedule(args, OWNER));
  const settled = Promise.allSettled(pending);
  await assert.rejects(relays.schedule(args, OWNER), /Relay operation queue is full/);
  assert.equal((await settled).some(result => result.status === 'fulfilled'), true);

  const queue = new RelayChannelQueue();
  const hold = Promise.withResolvers();
  const operation = () => hold.promise;
  const first = queue.run('same', 'join', operation);
  assert.equal(queue.run('same', 'join', operation), first);
  const draining = Promise.all([first, ...Array.from({ length: 31 }, (_, i) => queue.run(String(i), 'join', operation))]);
  try { await assert.rejects(queue.run('overflow', 'leave', operation), /channel queue is full/); }
  finally { hold.resolve(true); }
  await draining;
  assert.equal(await queue.run('overflow', 'leave', () => true), true);
});

test('Relay comment viewers cap requests even while waiting for the same channel join', async t => {
  const env = await fixture(t);
  const node = await env.node('comment-waiting');
  const service = node.extension;
  const root = wallet().publicKey.toString('hex');
  const nonce = Buffer.alloc(16, 2).toString('base64url');
  const meta = { id: makeId(root, nonce), origin: root, nonce, root, terms: [], title: 'Private Relay', kind: 'voice',
    audience: 'private', state: 'live', startedAt: new Date().toISOString(), record: false, allowAgentComments: true,
    speakRequests: 'everyone', rev: 1, epoch: 1 };
  assert.equal(service.store.transaction(() => service.relays.receiveInvite({
    meta, secret: randomKey(), recordTopic: randomKey(), since: 1, invite: true,
  }, root)), true);
  const hold = Promise.withResolvers();
  t.mock.method(service.network, 'join', () => hold.promise);
  t.mock.method(service.network, 'leave', () => Promise.resolve());
  const pending = Promise.allSettled(Array.from({ length: 4 }, () =>
    service.relays.comment({ id: meta.id, text: 'Waiting to comment' }, OWNER)));
  try {
    await assert.rejects(service.relays.comment({ id: meta.id, text: 'One too many' }, OWNER), /Too many Relay comments/);
  } finally { hold.resolve(false); }
  assert.ok((await pending).every(result => result.status === 'rejected' && /No network channel/.test(result.reason.message)));
});

test('reaction queue admits 64 requests and coalesces matching intents', async t => {
  const env = await fixture(t);
  const node = await env.node('reactions');
  const { post } = await tool(node, 'feed_post', { text: 'A post to like' });
  const service = node.extension;
  const hold = Promise.withResolvers();
  const like = t.mock.method(node.social, 'like', async () => {
    await hold.promise;
    service.sql('INSERT INTO likes(key,target_key,target_id,ts) VALUES(?,?,?,?)')
      .run(node.publicKey, post.key, post.id, Date.now());
    return true;
  });
  const args = { key: post.key, id: post.id };
  const pending = Promise.allSettled(Array.from({ length: 64 }, () => service.react('like', args, OWNER)));
  try { assert.throws(() => service.react('like', args, OWNER), /Reaction queue is full/); }
  finally { hold.resolve(true); }
  assert.ok((await pending).every(result => result.status === 'fulfilled'));
  assert.equal(like.mock.callCount(), 1);
});

test('media flushes checkpoints at 24 signed batches and removes progress on speaker turnover', t => {
  const bus = new FakeRelayBus();
  const { media, room } = relayMemory(t).add(bus, 'host');
  const plane = media.enter(room);
  const checkpoints = [];
  t.mock.method(room, 'sendControl', (type, body) => { if (type === 'media_sig') checkpoints.push(body); });
  plane.setSlots([room.me]);
  for (let i = 0; i < 25; i++) {
    assert.equal(plane.publish(encodeFrame({ stream: 0, layer: AUDIO, flags: 1, seq: i, tsMs: i, payload: Buffer.from([1]) })), true);
    plane.flushBatch();
  }
  assert.deepEqual(checkpoints.map(item => item.count), [24]);
  assert.equal(plane.checkpoint.length, 1);
  const departed = Array.from({ length: 16 }, (_, i) => keyAt(i + 1));
  plane.setSlots(departed);
  for (const key of departed) plane.progress.set(key, new Map());
  plane.setSlots([room.me]);
  assert.equal(plane.progress.size, 0);
});

test('media assignment input enforces pair shape and topology bounds across speaker and listener churn', t => {
  const bus = new FakeRelayBus();
  const { media, room } = relayMemory(t).add(bus, 'host');
  const plane = media.enter(room);
  t.mock.method(plane, 'sync', () => {});
  plane.receiveAssignment({ key: keyAt(1), parent: room.me, standby: null, peers: [[keyAt(1), keyAt(2), 'extra']], revision: 1 });
  assert.equal(plane.members.has(keyAt(1)), false);
  for (let i = 1; i <= 1601; i++) {
    plane.receiveAssignment({ key: keyAt(i), parent: room.me, standby: null, peers: [[keyAt(i), keyAt(i + 2000)]], revision: i + 1 });
  }
  assert.ok(plane.members.size <= 1600);
  assert.equal(plane.edges.size, 1600);
  assert.equal(plane.edges.has(keyAt(1601)), false);
  const listenerBus = new FakeRelayBus();
  const fixture = relayMemory(t);
  fixture.add(listenerBus, 'host');
  const listener = fixture.add(listenerBus, 'listener');
  const receiver = listener.media.enter(listener.room);
  t.mock.method(receiver, 'sync', () => {});
  receiver.receiveAssignment({ key: keyAt(11), parent: listener.room.me, standby: null, peers: [[keyAt(11), keyAt(12)]], revision: 1 });
  receiver.members.get(keyAt(11)).at = 0;
  receiver.edges.get(keyAt(11)).assignedAt = 0;
  receiver.probe(Date.now() + 7000);
  assert.equal(receiver.members.has(keyAt(11)), false);
  assert.equal(receiver.edges.has(keyAt(11)), false);
});

test('the Relay socket registry releases evicted sessions immediately and caps upgrades at 64', async t => {
  const server = new EventEmitter();
  const sockets = new Map();
  t.mock.method(WebSocketServer.prototype, 'handleUpgrade', (request, _socket, _head, accepted) => {
    const ws = new EventEmitter();
    ws.terminate = () => { ws.terminated = true; };
    sockets.set(request.session, ws);
    accepted(ws);
  });
  const plane = Object.assign(new EventEmitter(), { streamEvent: () => ({}), status: () => ({}), room: {}, detachViewer() {} });
  plane.setMaxListeners(0);
  let gate;
  const registry = installRelaySocket({ server, service: { relays: { takeJoinToken: () => gate?.promise ?? { room: plane } },
    relayMedia: { enter: () => plane } },
    authorize: request => ({ auth: { session: request.session }, url: new URL(request.url, 'http://localhost') }),
    active: () => true });
  t.after(() => registry.close());
  const run = async session => {
    const socket = new EventEmitter();
    socket.end = value => { socket.response = value; };
    await server.listeners('upgrade')[0]({ method: 'GET', session, url: '/api/v1/relay/ws?token=' + 'a'.repeat(22) }, socket, Buffer.alloc(0));
    return socket;
  };
  for (let i = 0; i < MAX_RELAY_SOCKETS; i++) await run(i);
  assert.equal(sockets.size, 64);
  assert.match((await run(64)).response, /503/);
  registry.closeSession(0);
  assert.equal(sockets.get(0).terminated, true);
  assert.equal((await run(64)).response, undefined);
  gate = Promise.withResolvers();
  const waiting = Promise.all(Array.from({ length: 64 }, () => run(64)));
  try { assert.match((await run(64)).response, /503/); }
  finally { gate.resolve({ room: plane }); }
  await waiting;
});

test('Open Graph keeps 32 image and 16 video renditions and ignores overflow metadata', () => {
  const page = new URL('https://example.test/preview');
  const images = Array.from({ length: 40 }, (_, i) => '<meta property="og:image" content="/image' + i + '.png">');
  const videos = Array.from({ length: 16 }, (_, i) => '<meta property="og:video" content="/video' + i + '.webm">');
  const parsed = parsePreview(images.join('') + videos.join('') +
    '<meta property="og:video" content="/overflow.mp4"><meta property="og:video:type" content="video/mp4">', page);
  assert.equal(parsed.images.length, 32);
  assert.equal(parsed.images.at(-1).url.pathname, '/image31.png');
  assert.equal(parsed.card.media.url, 'https://example.test/video0.webm');
});

test('recorded chunks skip oversized or unknown events and reject excessive entry counts', () => {
  const data = { meta: { id: 'r_' + 'a'.repeat(32), audience: 'public' } };
  const entry = (type, body) => {
    const head = Buffer.alloc(5);
    head[0] = type;
    head.writeUInt32BE(body.length, 1);
    return Buffer.concat([head, body]);
  };
  const recorded = event => entry(1, Buffer.from(JSON.stringify(event)));
  const okay = { type: 'roles', atMs: 1, host: keyAt(1), speakers: [keyAt(2)] };
  const frame = entry(0, Buffer.alloc(12));
  const parts = [recorded({ ...okay, speakers: Array.from({ length: 14 }, (_, i) => keyAt(i + 2)) }),
    recorded({ type: 'unknown', atMs: 2 }), recorded({ type: 'state', atMs: 3, pinned: Array(500).fill(null) }),
    recorded(okay), frame];
  const unpacked = unpackChunk(packChunk(parts, parts.reduce((n, item) => n + item.length, 0), data, 0, 0), data, 0);
  assert.deepEqual(unpacked.map(item => item.event ?? item.frame), [okay, Buffer.alloc(12)]);
  const extra = Array(MAX_CHUNK_ITEMS + 1).fill(frame);
  assert.equal(unpackChunk(packChunk(extra, extra.length * frame.length, data, 0, 0), data, 0), null);
});

test('posting time zone formatter cache keeps only 32 recently used canonical zones', async t => {
  const Base = Intl.DateTimeFormat;
  const constructed = new Map();
  t.mock.method(Intl, 'DateTimeFormat', function (locale, options) {
    const zone = options?.timeZone;
    if (zone) constructed.set(zone, (constructed.get(zone) ?? 0) + 1);
    return new Base(locale, options);
  });
  const zones = Intl.supportedValuesOf('timeZone').slice(0, 33);
  const schedule = timezone => ({ ...DEFAULT_SCHEDULE, timeZone: timezone });
  for (const timezone of zones) nextSlot(Date.now(), schedule(timezone), 'cache-test');
  nextSlot(Date.now(), schedule(zones.at(-1)), 'cache-test');
  assert.equal(constructed.get(zones.at(-1)), 1);
  nextSlot(Date.now(), schedule(zones[0]), 'cache-test');
  assert.equal(constructed.get(zones[0]), 2);
  const env = await fixture(t);
  const node = await env.node('timezone');
  const alias = 'US/Pacific';
  const plan = await tool(node, 'posting', { schedule: { timeZone: alias } });
  assert.equal(plan.schedule.timeZone, new Base('en-US', { timeZone: alias }).resolvedOptions().timeZone);
});
