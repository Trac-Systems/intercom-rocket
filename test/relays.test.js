import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { MemoryTransport } from '@gator/net';
import { policyFor } from '@gator/net/src/policy.js';
import { callTool, toolsFor } from '../src/tools.js';
import { takeJoinToken } from '../src/relays.js';
import { issueJoinToken } from '../src/relay-room.js';
import { packChunk, packRecipe, restoreRecipe, unpackChunk } from '../src/relay-record-format.js';
import { digest } from '../src/shared.js';
import { localUrl, parseRoute, shareUrl } from '../src/share-link.js';
import { PUBLIC_TYPE, RELAY_PREFIX, ROOM_TYPE, emojis, makeId, relayChannel, relaySubkey } from '../src/relay-wire.js';
import { serve, TOKEN_FILES } from '../src/server.js';
import { OWNER } from '../src/rocket.js';
import { fixture, tool, until, wallet } from './fixture.js';

const temp = join(import.meta.dirname, '..', '.tmp');
const agent = { kind: 'agent', id: 'relay-test' };
const app = { kind: 'app', id: 'relay-test' };
const memory = { tick: 75, presence: 250, missed: 2000, reconnect: 1600, publicHeartbeat: 600, publicExpiry: 1600,
  recordChunk: 150, recordHead: 450 };

async function setup(t, options) {
  await mkdir(temp, { recursive: true });
  process.env.ROCKET_TEST_DIR = temp;
  return fixture(t, options);
}
const create = (node, args) => tool(node, 'relay_start', { title: 'Orbital audio roundtable', kind: 'voice', ...args });
const show = (node, id) => tool(node, 'relay_show', { id }).then(result => result.relay);
const error = async (node, op, args, expected, who = OWNER) => {
  const result = await callTool(node.extension, who, op, args);
  assert.equal(result.ok, false);
  assert.equal(result.error.code, expected);
};

async function joinRoom(node, id) {
  const { relay, media } = await tool(node, 'relay_join', { id });
  assert.equal(media.ws, 'relay/ws');
  const room = takeJoinToken(media.token);
  assert.equal(room.id, id);
  assert.equal(takeJoinToken(media.token), null);
  return { relay, room };
}

const soon = (distance = 60_000) => new Date(Date.now() + distance).toISOString();
test('Relay identifiers, policies and derivations distinguish public rooms and private epochs', () => {
  assert.deepEqual(emojis, ['💜', '😂', '👏', '👍', '👀', '👋', '💯', '🔥', '😢', '🙏']);
  const origin = 'aa'.repeat(32);
  const nonce = Buffer.alloc(16, 7).toString('base64url');
  const id = makeId(origin, nonce);
  assert.match(id, /^r_[\w-]{32}$/);
  assert.notEqual(makeId('bb'.repeat(32), nonce), id);
  const route = { kind: 'relay', id };
  assert.deepEqual(parseRoute(shareUrl(route)), route);
  assert.match(localUrl(route), new RegExp('/relay/' + id + '$'));
  const seed = Buffer.alloc(32, 1);
  assert.notDeepEqual(relaySubkey(seed, 'control'), relaySubkey(seed, 'comments'));
  assert.notDeepEqual(relaySubkey(seed, 'media'), relaySubkey(seed, 'recording'));
  const pub = relayChannel({ id });
  const priv = relayChannel({ id }, seed);
  assert.notEqual(pub, priv);
  assert.notEqual(priv, relayChannel({ id }, Buffer.alloc(32, 2)));
  assert.equal(policyFor(pub).powDifficulty, 6);
  assert.throws(() => policyFor(RELAY_PREFIX + 'invalid'), RangeError);
});

test('join grants expire, are local to the node, and are consumed once', t => {
  const local = {};
  const elsewhere = {};
  const room = { relays: local, joined: true };
  const time = Date.now();
  const clock = t.mock.method(Date, 'now', () => time);
  const good = issueJoinToken(room);
  assert.equal(takeJoinToken(good, elsewhere), null);
  assert.equal(takeJoinToken(good, local), room);
  assert.equal(takeJoinToken(good, local), null);
  const expired = issueJoinToken(room);
  clock.mock.mockImplementation(() => time + 30_001);
  assert.equal(takeJoinToken(expired, local), null);
});

test('recording recipes reproduce private ciphertext only with matching media and epoch keys', () => {
  const id = 'r_' + 'm'.repeat(32);
  const recording = Buffer.alloc(32, 9).toString('base64url');
  const data = { meta: { id, audience: 'private' }, recordKeys: { 3: { recording } } };
  const frame = Buffer.alloc(22, 6);
  const event = Buffer.from(JSON.stringify({ type: 'roles', atMs: 125 }));
  const header = (type, length) => {
    const out = Buffer.alloc(5);
    out[0] = type;
    out.writeUInt32BE(length, 1);
    return out;
  };
  const parts = [header(0, frame.length), frame, header(1, event.length), event];
  const chunk = packChunk(parts, 10 + frame.length + event.length, data, 3, 0);
  const recipe = packRecipe(parts, chunk, data, 3, 0, 4096);
  const hash = digest(chunk);
  const same = restoreRecipe(recipe, data, 0, hash, chunk.length, (epoch, header) =>
    epoch === 3 && header.equals(frame.subarray(0, 12)) ? frame : null);
  assert.ok(chunk.equals(same));
  assert.equal(restoreRecipe(recipe, data, 0, hash, chunk.length, () => Buffer.alloc(frame.length)), null);
  assert.equal(restoreRecipe(recipe, data, 0, hash, chunk.length, () => null), null);
  assert.equal(unpackChunk(chunk, { ...data, recordKeys: {} }, 0), null);
  assert.ok(unpackChunk(chunk, data, 0)[0].frame.equals(frame));
  assert.equal(unpackChunk(chunk, data, 0)[1].event.atMs, 125);
  assert.ok(!chunk.includes(event));
});

test('UTC scheduling, reminders, public replies, settings and caller rules through Relay tools', { timeout: 25000 }, async t => {
  const env = await setup(t);
  const host = await env.node('host', { relayTiming: memory });
  const visitor = await env.node('visitor', { relayTiming: memory });
  const options = { title: 'Weather: aurora forecast', kind: 'voice' };
  const hostKey = host.publicKey;
  await tool(host, 'owner_settings', { set: { agents: { [agent.id]: { posting: true, replies: true } } } });
  await tool(visitor, 'owner_settings', { set: { agents: { [agent.id]: { replies: true } } } });
  await error(host, 'relay_schedule', { ...options, startsAt: soon(31 * 86400000) }, 'invalid_argument');
  await error(host, 'relay_schedule', { ...options, startsAt: soon().slice(0, -1) }, 'invalid_argument');
  await error(host, 'relay_schedule', { ...options, startsAt: '2026-02-29T12:00Z' }, 'invalid_argument');
  await error(host, 'relay_schedule', { ...options, startsAt: soon(), audience: 'private' }, 'forbidden', agent);
  for (const op of ['relay_start', 'relay_join', 'relay_mute', 'relay_remove', 'relay_keep', 'relay_settings'])
    await error(host, op, {}, 'forbidden', agent);
  await error(host, 'relay_comment', {}, 'forbidden', app);
  assert.ok(toolsFor(agent).some(tool => tool.name === 'relay_schedule'));
  assert.ok(!toolsFor(agent).some(tool => tool.name === 'relay_join'));
  const future = new Date(Date.now() + 2500);
  const offset = new Date(future.getTime() + 60 * 60_000).toISOString().replace('Z', '+01:00');
  const { relay } = await tool(host, 'relay_schedule', { ...options, startsAt: offset }, agent);
  const id = relay.id;
  assert.equal(relay.startsAt, future.toISOString());
  assert.equal(relay.post.key, hostKey);
  await until(() => visitor.extension.relays.row(id));
  assert.equal((await tool(visitor, 'relay_list', { scope: 'scheduled' }, app)).relays[0].id, id);
  await tool(visitor, 'relay_reminder', { id, on: true });
  await until(async () => (await tool(visitor, 'notifications')).items.some(item => item.kind === 'relay_reminder' && item.relay === id));
  await tool(host, 'relay_start', { id });
  await until(async () => (await show(visitor, id)).state === 'live');
  await until(async () => (await tool(visitor, 'notifications')).items.filter(item => item.relay === id).length === 2);
  assert.equal((await tool(visitor, 'feed_read', { scope: 'latest' })).posts.find(post => post.id === relay.post.id)?.relay?.id, id);
  const { comment } = await tool(visitor, 'relay_comment', { id, text: 'Can we see the aurora at sunset?' }, agent);
  assert.equal(comment.authorKind, 'agent');
  assert.equal(comment.post.key, visitor.publicKey);
  assert.ok(comment.atMs >= 0);
  await until(async () => (await tool(host, 'relay_comments', { id })).comments.some(row => row.id === comment.id));
  await tool(host, 'relay_edit', { id, allowAgentComments: false });
  await until(async () => !(await show(visitor, id)).allowAgentComments);
  await error(visitor, 'relay_comment', { id, text: 'Another question' }, 'forbidden', agent);
  await error(visitor, 'reply', { ...relay.post, text: 'Another ordinary reply' }, 'forbidden', agent);
  await error(host, 'relay_edit', { id, record: true }, 'conflict');
  await tool(host, 'relay_end', { id });
  await until(async () => (await show(visitor, id)).state === 'ended');
  assert.equal((await tool(host, 'relay_settings', { set: { capBytes: 1234, noiseSuppression: false } })).capBytes, 1234);
  assert.equal((await tool(host, 'relay_settings')).noiseSuppression, false);
});

test('three private-DHT nodes enforce authority, controls, media and ordered host takeover', { timeout: 45000 }, async t => {
  const env = await setup(t, { dhtPort: 7623 });
  const timing = { ...memory, missed: 3500 };
  const options = { relayTiming: timing, batchMs: 25 };
  const a = await env.node('a', options);
  const b = await env.node('b', options);
  const c = await env.node('c', options);
  await until(() => a.transport.peerCount() >= 2);
  const { relay: { id, post } } = await create(a);
  await until(() => b.extension.relays.row(id) && c.extension.relays.row(id));
  const { room: rb } = await joinRoom(b, id);
  const ra = a.extension.relays.roomFor(id);
  await until(() => ra.presence.has(b.publicKey));
  const { room: rc } = await joinRoom(c, id);
  await until(() => ra.presence.has(b.publicKey) && ra.presence.has(c.publicKey));
  assert.equal((await show(a, id)).listenerCount, 2);
  await error(c, 'relay_role', { id, key: b.publicKey, role: 'cohost' }, 'forbidden');
  await tool(c, 'relay_request', { id, on: true });
  await until(() => ra.data.requests.includes(c.publicKey));
  await tool(a, 'relay_answer', { id, key: c.publicKey, accept: true });
  await until(() => rb.speakers().includes(c.publicKey) && rc.role(c.publicKey) === 'speaker');
  await tool(a, 'relay_mute', { id, key: c.publicKey });
  await until(() => !rb.speakers().includes(c.publicKey));
  await tool(c, 'relay_mute', { id });
  await until(() => rb.speakers().includes(c.publicKey));
  await tool(a, 'relay_role', { id, key: c.publicKey, role: 'cohost' });
  await tool(a, 'relay_role', { id, key: b.publicKey, role: 'cohost' });
  await until(() => rb.data.cohosts.length === 2 && rc.data.cohosts.length === 2);
  assert.deepEqual(rb.data.cohosts, [b.publicKey, c.publicKey]);
  const forged = { ...ra.data.meta, state: 'ended', endedAt: new Date().toISOString(), rev: ra.data.meta.rev + 1 };
  assert.ok(c.transport.send('soc/x', { t: PUBLIC_TYPE, v: 1, meta: forged }));
  assert.ok(c.transport.send(rc.channel, { t: ROOM_TYPE, v: 1, packet: { type: 'state', body: { ...ra.data, meta: forged } } }));
  await delay(150);
  assert.equal((await show(b, id)).state, 'live');
  assert.equal(rb.rootKey(), a.publicKey);
  await error(b, 'relay_role', { id, key: b.publicKey, role: 'cohost' }, 'forbidden');
  await tool(b, 'relay_pin', { id, post, on: true });
  assert.ok((await show(a, id)).pinned.some(row => row.id === post.id));
  let media;
  rc.on('control', (type, body, who) => { media = { type, body, who }; });
  assert.ok(rb.sendControl('media_hello', { test: true }, { to: c.publicKey }));
  await until(() => media?.who === b.publicKey);
  assert.deepEqual(media.body, { test: true });
  assert.throws(() => rb.sendControl('media_hello', { data: 'a'.repeat(4096) }), { code: 'invalid_argument' });
  rb.setPresence({ capacity: 3 });
  await until(() => rc.presence.get(b.publicKey)?.media?.capacity === 3);
  assert.throws(() => rb.setPresence({ data: 'a'.repeat(512) }), { code: 'invalid_argument' });
  const reactions = new Set();
  rc.on('event', event => { if (event.type === 'reaction' && event.key === b.publicKey) reactions.add(event.emoji); });
  await tool(b, 'relay_react', { id, emoji: '👍' });
  await tool(b, 'relay_react', { id, emoji: '👀' });
  await error(b, 'relay_react', { id, emoji: '🙏' }, 'rate_limited');
  await until(() => reactions.has('👍') && reactions.has('👀'));
  await a.close();
  await until(() => rb.rootKey() === b.publicKey && rc.rootKey() === b.publicKey);
  assert.equal((await show(c, id)).host.key, b.publicKey);
  await tool(b, 'relay_remove', { id, key: c.publicKey, block: true });
  await until(() => !c.extension.relays.roomFor(id));
  await error(c, 'relay_join', { id }, 'forbidden');
  await tool(b, 'relay_end', { id });
});

test('HTTP Relay tools enforce owner permissions and publish the relays SSE area', { timeout: 10000 }, async t => {
  const env = await setup(t);
  const node = await env.node('web', { relayTiming: memory });
  const dataDir = node.extension.dataDir;
  const http = await serve(node.extension, { port: 7646, dataDir, stop: () => {} });
  const abort = new AbortController();
  const endpoint = 'http://127.0.0.1:' + http.port + '/api/v1/';
  const auth = async kind => ({ authorization: 'Bearer ' + (await readFile(join(dataDir, TOKEN_FILES[kind]), 'utf8')).trim() });
  const post = (name, value, headers) => fetch(endpoint + 'tools/' + name,
    { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(value) });
  try {
    const owner = await auth('owner');
    const agent = await auth('agent');
    const sse = await fetch(endpoint + 'events', { headers: owner, signal: abort.signal });
    assert.equal(sse.status, 200);
    const reader = sse.body.getReader();
    const first = await reader.read();
    assert.match(Buffer.from(first.value).toString(), /event: reset/);
    const refused = await post('relay_join', {}, agent);
    assert.equal(refused.status, 403);
    assert.equal((await refused.json()).error.code, 'forbidden');
    const scheduled = await post('relay_schedule', { title: 'HTTP Relay', startsAt: soon(), kind: 'voice' }, owner);
    assert.equal(scheduled.status, 200);
    const id = (await scheduled.json()).data.relay.id;
    const listed = await post('relay_list', { scope: 'scheduled' }, agent);
    assert.equal((await listed.json()).data.relays[0].id, id);
    const update = await reader.read();
    assert.match(Buffer.from(update.value).toString(), /"relays"/);
  } finally {
    abort.abort();
    await http.close();
  }
});

test('a Relay without a co-host reconnects, then expires and leaves the room channel', { timeout: 12000 }, async t => {
  const env = await setup(t);
  const a = await env.node('a', { relayTiming: memory });
  const b = await env.node('b', { relayTiming: memory });
  const { relay: { id } } = await create(a);
  await until(() => b.extension.relays.row(id));
  const { room } = await joinRoom(b, id);
  await until(() => room.appliedRev);
  await a.close();
  await until(async () => (await show(b, id)).state === 'reconnecting');
  await until(async () => (await show(b, id)).state === 'ended');
  await until(() => !b.transport.channels().some(channel => channel.startsWith(RELAY_PREFIX)));
});

test('a remaining co-host takes over when the first co-host also disappears', { timeout: 18000 }, async t => {
  const env = await setup(t);
  const a = await env.node('a', { relayTiming: memory });
  const b = await env.node('b', { relayTiming: memory });
  const c = await env.node('c', { relayTiming: memory });
  const { relay: { id } } = await create(a);
  await until(() => b.extension.relays.row(id) && c.extension.relays.row(id));
  await joinRoom(b, id);
  const host = a.extension.relays.roomFor(id);
  await until(() => host.presence.has(b.publicKey));
  const { room } = await joinRoom(c, id);
  await until(() => host.presence.has(c.publicKey));
  await tool(a, 'relay_role', { id, key: b.publicKey, role: 'cohost' });
  await tool(a, 'relay_role', { id, key: c.publicKey, role: 'cohost' });
  await until(() => room.data.cohosts.length === 2);
  assert.deepEqual(room.data.cohosts, [b.publicKey, c.publicKey]);
  await Promise.all([a.close(), b.close()]);
  await until(() => room.rootKey() === c.publicKey);
  await tool(c, 'relay_end', { id });
});

test('a full channel budget refuses a new Relay without creating a catalog item or a post', { timeout: 12000 }, async t => {
  const env = await setup(t);
  const identity = wallet();
  const transport = new MemoryTransport({ wallet: identity, hub: env.hub, rootKey: env.rootKey, skipPow: true, maxChannels: 24 });
  const node = await env.node('node', { transport, wallet: identity, relayTiming: memory });
  for (let index = 0; index < 24; index++) if (!await transport.join('test-' + index)) break;
  assert.equal(transport.channels().length, 24);
  await error(node, 'relay_start', { title: 'Closed channel budget', kind: 'voice' }, 'conflict');
  assert.deepEqual((await tool(node, 'relay_list', { scope: 'mine' })).relays, []);
  assert.ok(!(await tool(node, 'feed_read', { scope: 'latest' })).posts.some(post => post.untrustedText.includes('Closed channel budget')));
});

test('private-DHT Relay invitations, comment history and exclusion survive a key change', { timeout: 65000 }, async t => {
  const env = await setup(t, { dhtPort: 7636 });
  const timing = { ...memory, missed: 9000 };
  const options = { relayTiming: timing, batchMs: 25 };
  const a = await env.node('a', options);
  const b = await env.node('b', options);
  const c = await env.node('c', options);
  const outsider = await env.node('outsider', options);
  await until(() => a.transport.peerCount() >= 3);
  const seen = [];
  for (const node of [a, b, outsider]) node.transport.on('message', (channel, env) => {
    if (env.message.t === ROOM_TYPE || env.message.t === PUBLIC_TYPE || env.message.t === 'rocket_dm') seen.push([channel, env.message]);
  });
  const { relay } = await create(a, { audience: 'private', invite: [b.publicKey, c.publicKey], record: true });
  const { id } = relay;
  assert.equal(relay.post, undefined);
  const ra = a.extension.relays.roomFor(id);
  await until(() => b.extension.relays.row(id) && c.extension.relays.row(id), { timeout: 20000 });
  assert.ok((await tool(b, 'notifications')).items.some(item => item.relay === id && item.kind === 'relay_invite'));
  await error(outsider, 'relay_show', { id }, 'not_found');
  await error(outsider, 'relay_join', { id }, 'not_found');
  assert.deepEqual((await tool(outsider, 'relay_list', { scope: 'live' })).relays, []);
  await tool(b, 'owner_settings', { set: { agents: { [agent.id]: { replies: true } } } });
  const line = 'Private observatory appointment';
  await tool(b, 'relay_comment', { id, text: line }, agent);
  assert.equal(b.extension.relays.roomFor(id), null);
  assert.ok(!b.transport.channels().some(channel => channel.startsWith(RELAY_PREFIX)));
  await until(async () => (await tool(a, 'relay_comments', { id })).comments.some(item => item.text === line));
  const { room: rb } = await joinRoom(b, id);
  const { room: rc } = await joinRoom(c, id);
  await until(() => ra.presence.has(b.publicKey) && ra.presence.has(c.publicKey) && rb.data.members.length === 3);
  assert.ok(ra.mediaKey().equals(rb.mediaKey()) && rb.mediaKey().equals(rc.mediaKey()));
  await until(async () => (await tool(c, 'relay_comments', { id })).comments.some(item => item.text === line));
  assert.ok(!JSON.stringify(seen).includes(line));
  assert.ok(!seen.some(([channel, message]) => channel === 'soc/x' && message.t === PUBLIC_TYPE ||
    channel.startsWith('soc/r/') && message.t === ROOM_TYPE));
  assert.equal(a.extension.sql('SELECT body FROM rocket_relay_comments WHERE relay=?').get(id).body.includes(line), false);
  const previousCount = a.extension.sql('SELECT count FROM rocket_relay_recordings WHERE relay=?').get(id).count;
  const mediaFrame = Buffer.alloc(20, 6);
  mediaFrame[0] = 1;
  assert.ok(ra.recordSink.write(mediaFrame));
  assert.equal(rc.recordSink, undefined);
  await tool(c, 'relay_keep', { id, on: true });
  await until(() => c.extension.sql('SELECT count FROM rocket_relay_recordings WHERE relay=?').get(id)?.count > previousCount);
  const priorChannel = ra.channel;
  const priorMedia = ra.mediaKey();
  function exposesPrivateChannel(node, channel) {
    return [...node.transport.swarm.connections].some(stream =>
      stream.userData.opened({ protocol: 'sidechannel/' + channel }));
  }
  assert.equal(exposesPrivateChannel(outsider, priorChannel), false);
  assert.ok(await outsider.transport.join(priorChannel));
  await delay(350);
  assert.equal(exposesPrivateChannel(a, priorChannel) && !ra.presence.has(outsider.publicKey), true);
  assert.equal([...outsider.transport.swarm.connections].some(stream =>
    stream.userData.getLastChannel({ protocol: 'sidechannel/' + priorChannel })?.opened), false);
  await outsider.transport.leave(priorChannel);
  await tool(a, 'relay_role', { id, key: b.publicKey, role: 'cohost' });
  await until(() => rb.role(b.publicKey) === 'cohost');
  await tool(b, 'relay_remove', { id, key: c.publicKey, block: true });
  await until(() => rb.epoch === 2 && !rb.awaitingEpoch && !c.extension.relays.roomFor(id), { timeout: 12000 });
  assert.notEqual(rb.channel, priorChannel);
  assert.ok(ra.mediaKey().equals(rb.mediaKey()));
  assert.ok(!ra.mediaKey().equals(priorMedia));
  assert.equal(rc.mediaKey(), undefined);
  await error(c, 'relay_comments', { id }, 'not_found');
  await error(c, 'relay_join', { id }, 'not_found');
  const keptBeforeRemoval = [];
  for await (const frame of c.extension.relays.recordSource(id)) keptBeforeRemoval.push(frame);
  assert.ok(keptBeforeRemoval.some(frame => frame.equals(mediaFrame)));
  await tool(c, 'relay_keep', { id, on: false });
  await tool(a, 'relay_edit', { id, allowAgentComments: false });
  await until(async () => !(await show(b, id)).allowAgentComments);
  await error(b, 'relay_comment', { id, text: 'Private agent comment' }, 'forbidden', agent);
  await tool(b, 'relay_leave', { id });
  await error(b, 'relay_join', { id }, 'not_found');
  await until(() => ra.epoch === 3 && !ra.data.members.includes(b.publicKey));
  await tool(a, 'relay_invite', { id, keys: [outsider.publicKey] });
  await until(() => outsider.extension.relays.row(id)?.meta.epoch === 3);
  const ownEpoch = Buffer.alloc(20, 8);
  ownEpoch[0] = 1;
  assert.ok(ra.recordSink.write(ownEpoch));
  await tool(a, 'relay_end', { id });
  await until(() => outsider.extension.relays.row(id)?.meta.state === 'ended');
  const lateReplay = [];
  for await (const item of outsider.extension.relays.recordItems(id)) lateReplay.push(item);
  assert.ok(lateReplay.some(item => item.event?.type === 'gap'));
  assert.ok(lateReplay.some(item => item.frame?.equals(ownEpoch)));
  assert.ok(!lateReplay.some(item => item.frame?.equals(mediaFrame)));
  const events = [];
  for await (const event of a.extension.relays.recordEvents(id)) events.push(event);
  assert.ok(events.some(event => event.type === 'comment' && event.comment.text === line && event.atMs >= 0));
});

test('keeps reserve the space advertised by signed Relay status before bytes arrive', { timeout: 18000 }, async t => {
  const env = await setup(t);
  const host = await env.node('a', { relayTiming: memory });
  const audience = await env.node('b', { relayTiming: memory });
  const ids = [];
  for (const title of ['First storage session', 'Second storage session']) {
    const { relay: { id } } = await create(host, { title, record: true });
    const room = host.extension.relays.roomFor(id);
    assert.ok(room.recordSink.write(Buffer.alloc(1024, 1)));
    await tool(host, 'relay_end', { id });
    ids.push(id);
  }
  await until(() => ids.every(id => audience.extension.relays.row(id)?.meta.state === 'ended'));
  const [first, second] = await Promise.all(ids.map(id => show(audience, id)));
  await tool(audience, 'relay_settings', { set: { capBytes: first.recording.bytes + second.recording.bytes - 1 } });
  await tool(audience, 'relay_keep', { id: first.id, on: true });
  await error(audience, 'relay_keep', { id: second.id, on: true }, 'conflict');
  await tool(audience, 'relay_keep', { id: first.id, on: false });
  await tool(audience, 'relay_keep', { id: second.id, on: true });
});

test('replay finishes at a kept signed checkpoint when the host disconnects mid-recording', { timeout: 18000 }, async t => {
  const env = await setup(t);
  const a = await env.node('a', { relayTiming: memory });
  const b = await env.node('b', { relayTiming: memory });
  const c = await env.node('c', { relayTiming: memory });
  const { relay: { id } } = await create(a, { record: true });
  await until(() => b.extension.relays.row(id) && c.extension.relays.row(id));
  await tool(b, 'relay_keep', { id, on: true });
  const packet = Buffer.alloc(20, 2);
  packet[0] = 1;
  assert.ok(a.extension.relays.roomFor(id).recordSink.write(packet));
  await until(async () => (await show(c, id)).recording.available && b.extension.sql(
    'SELECT count FROM rocket_relay_recordings WHERE relay=?').get(id)?.count > 0);
  assert.equal(b.extension.sql('SELECT final FROM rocket_relay_recordings WHERE relay=?').get(id).final, 0);
  await a.close();
  const frames = [];
  for await (const frame of c.extension.relays.recordSource(id)) frames.push(frame);
  assert.equal(frames.length, 1);
  assert.ok(frames[0].equals(packet));
});

test('people leave the stage themselves, a co-host comes back without asking, and room chat is not post-limited', { timeout: 45000 }, async t => {
  const env = await setup(t, { dhtPort: 7633 });
  const options = { relayTiming: { ...memory, missed: 3500 }, batchMs: 25 };
  const a = await env.node('a', options);
  const b = await env.node('b', options);
  const c = await env.node('c', options);
  await until(() => a.transport.peerCount() >= 2);
  const { relay: { id } } = await create(a);
  await until(() => b.extension.relays.row(id) && c.extension.relays.row(id));
  const { room: rb } = await joinRoom(b, id);
  const { room: rc } = await joinRoom(c, id);
  const ra = a.extension.relays.roomFor(id);
  await until(() => ra.presence.has(b.publicKey) && ra.presence.has(c.publicKey));
  // A speaker steps down; coming back needs a new request.
  await tool(c, 'relay_request', { id, on: true });
  await until(() => ra.data.requests.includes(c.publicKey));
  await tool(a, 'relay_answer', { id, key: c.publicKey, accept: true });
  await until(() => rc.role(c.publicKey) === 'speaker');
  await tool(c, 'relay_stage', { id, on: false });
  await until(() => rc.role(c.publicKey) === 'listener' && rb.role(c.publicKey) === 'listener');
  await error(c, 'relay_stage', { id, on: true }, 'forbidden');
  await error(c, 'relay_stage', { id, on: false }, 'conflict');
  // A co-host steps down and back up without the host.
  await tool(a, 'relay_role', { id, key: b.publicKey, role: 'cohost' });
  await until(() => rb.role(b.publicKey) === 'cohost');
  await tool(b, 'relay_stage', { id, on: false });
  await until(() => rb.role(b.publicKey) === 'listener' && rc.role(b.publicKey) === 'listener');
  await tool(b, 'relay_stage', { id, on: true });
  await until(() => rb.role(b.publicKey) === 'cohost' && rc.role(b.publicKey) === 'cohost');
  // Room chat: 25 lines in a row go through (network replies allow about 10 per ten minutes).
  const lines = Array.from({ length: 25 }, (_, i) => 'chat line ' + i);
  for (const text of lines) {
    await tool(c, 'relay_comment', { id, text });
    await delay(150); // people type; the room channel takes up to 24 messages a second from one person
  }
  for (const node of [a, b, c]) {
    await until(async () => {
      const { comments } = await tool(node, 'relay_comments', { id, limit: 50 });
      return lines.every(line => comments.filter(row => row.text === line).length === 1);
    });
  }
  // Someone who joins later gets the chat from the host.
  const d = await env.node('d', options);
  await until(() => d.extension.relays.row(id));
  await joinRoom(d, id);
  await until(async () => {
    const { comments } = await tool(d, 'relay_comments', { id, limit: 50 });
    return lines.every(line => comments.some(row => row.text === line));
  });
  await tool(a, 'relay_end', { id });
});
