import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { register } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { callTool } from '../src/tools.js';
import { takeJoinToken } from '../src/relays.js';
import { ROOM_TYPE, PUBLIC_TYPE } from '../src/relay-wire.js';
import { fixture, tool, until } from './fixture.js';

const run = promisify(execFile);
const temp = join(import.meta.dirname, '..', '.tmp');
const tag = 'v0.1.15';

async function setup(t, dhtPort) {
  await mkdir(temp, { recursive: true });
  process.env.ROCKET_TEST_DIR = temp;
  return fixture(t, { dhtPort, name: 'relay-dht' });
}

async function legacy(dir) {
  const tree = join(dir, 'legacy');
  const archive = join(dir, 'legacy.tar');
  await mkdir(tree);
  await run('git', ['archive', '--output=' + archive, tag], { cwd: join(import.meta.dirname, '..') });
  await run('tar', ['-xf', archive, '-C', tree]);
  const source = new URL('../packages/', import.meta.url).href;
  const snapshot = pathToFileURL(tree + '/').href;
  // Resolve the workspace packages from the tag and share the installed third-party dependencies.
  const loader = `
    let source, snapshot;
    export function initialize(data) { ({ source, snapshot } = data); }
    export async function resolve(specifier, context, next) {
      const result = await next(specifier, context);
      if (specifier.startsWith('@gator/') && context.parentURL?.startsWith(snapshot) && result.url.startsWith(source)) {
        return next(snapshot + 'packages/' + result.url.slice(source.length), context);
      }
      return result;
    }
  `;
  register('data:text/javascript,' + encodeURIComponent(loader), { parentURL: import.meta.url, data: { source, snapshot } });
  return import(snapshot + 'src/rocket.js');
}

const view = (node, id) => tool(node, 'relay_show', { id }).then(result => result.relay);
const quiet = { tick: 250, presence: 800, missed: 12000, publicHeartbeat: 3500, publicExpiry: 12000,
  recordChunk: 300, recordHead: 1000 };

// CI checks out without tags; the compatibility run needs the tagged source (it always runs locally before a release).
const hasTag = await run('git', ['rev-parse', '-q', '--verify', 'refs/tags/' + tag], { cwd: join(import.meta.dirname, '..') })
  .then(() => true, () => false);

test('v0.1.15 receives normal Relay posts, preserves profiles and ignores new traffic', { timeout: 100000, skip: !hasTag && tag + ' is not in this checkout' }, async t => {
  const env = await setup(t, 7600);
  const old = await legacy(env.dir);
  const host = await env.node('current', { relayTiming: quiet, batchMs: 25 });
  const spectator = env.track(await old.startRocket({ dataDir: join(env.dir, 'old'), bootstrap: env.bootstrap, swarmPort: 7608,
    rootKey: env.rootKey, proofs: false, batchMs: 25, identityLock: { dir: join(env.dir, 'locks') },
    log: error => t.diagnostic(error.message) }));
  const oldPeers = spectator.transport;
  const ignored = [];
  oldPeers.on('message', (channel, envelope) => {
    if (envelope.message.t === PUBLIC_TYPE || envelope.message.t === ROOM_TYPE) ignored.push({ channel, type: envelope.message.t });
  });
  await until(() => host.transport.peerCount() > 0 && oldPeers.peerCount() > 0, { timeout: 25000 });
  await tool(spectator, 'follow', { key: host.publicKey });
  await tool(host, 'profile', { set: { handle: 'relaycontroltest' } });
  const { relay } = await tool(host, 'relay_schedule', {
    title: 'Moonset observers', kind: 'voice', startsAt: new Date(Date.now() + 60_000).toISOString(),
  });
  const early = await until(async () => (await tool(spectator, 'feed_read', { scope: 'following' })).posts
    .find(post => post.id === relay.post.id), { timeout: 25000 });
  assert.match(early.untrustedText, /^🎙 Relay: Moonset observers/);
  assert.equal(early.relay, undefined);
  await tool(host, 'relay_start', { id: relay.id });
  await until(() => ignored.length >= 2, { timeout: 20000 });
  assert.ok(ignored.every(entry => entry.channel === 'soc/x' && entry.type === PUBLIC_TYPE));
  assert.equal(spectator.extension.sql("SELECT count(*) AS n FROM rocket_extensions WHERE json_extract(envelope,'$.message.t')=?")
    .get(PUBLIC_TYPE).n, 0);
  assert.equal(spectator.extension.sql('SELECT count(*) AS n FROM rocket_peer_feedback WHERE target=?').get(host.publicKey).n, 0);
  assert.equal(spectator.extension.blocked(host.publicKey), false);
  assert.ok(oldPeers.peerCount() > 0);
  const regular = (await tool(host, 'feed_post', { text: 'Still connected to the older Rocket', card: false })).post;
  await until(async () => (await tool(spectator, 'feed_read', { scope: 'following' })).posts.some(post => post.id === regular.id));
  const { profile } = await tool(spectator, 'profile', { key: host.publicKey });
  assert.equal(profile.handle, 'relaycontroltest');
  const back = (await tool(spectator, 'feed_post', { text: 'Older Rocket still posting normally', card: false })).post;
  await until(async () => (await tool(host, 'feed_read', { scope: 'latest' })).posts.some(post => post.id === back.id));
});

const frame = index => {
  const out = Buffer.alloc(17, 7);
  out[0] = 1;
  out.writeUInt32BE(index, 4);
  out.writeUInt32BE(index * 20, 8);
  return out;
};
const frames = async (node, id) => {
  const result = [];
  for await (const packet of node.extension.relays.recordSource(id)) result.push(Buffer.from(packet));
  return result;
};

test('a kept recording seeds byte-identical verified chunks after its original host disconnects', { timeout: 105000 }, async t => {
  const env = await setup(t, 7612);
  const a = await env.node('a', { relayTiming: quiet, batchMs: 25 });
  const b = await env.node('b', { relayTiming: quiet, batchMs: 25 });
  await until(() => a.transport.peerCount() >= 1, { timeout: 25000 });
  const { relay: { id } } = await tool(a, 'relay_start', { kind: 'video', title: 'Record and seed observatory footage', record: true });
  await until(() => b.extension.relays.row(id), { timeout: 20000 });
  await tool(b, 'relay_keep', { id, on: true });
  const { media } = await tool(b, 'relay_join', { id });
  const keeper = takeJoinToken(media.token, b.extension.relays);
  const served = [];
  const network = a.extension.relays.recordings.net;
  const answer = network.answer;
  network.answer = (id, request) => {
    const reply = answer(id, request);
    if (reply) served.push({ op: request.op, index: request.index });
    return reply;
  };
  const expected = [frame(1), frame(2), frame(3)];
  const room = a.extension.relays.roomFor(id);
  assert.ok(keeper.copySink.write(expected[0]));
  assert.ok(room.recordSink.write(expected[0]));
  await delay(400);
  assert.ok(room.recordSink.write(expected[1]));
  await until(async () => (await view(b, id)).recording.progress === 1 && (await view(b, id)).recording.available, { timeout: 30000 });
  assert.ok(room.recordSink.write(expected[2]));
  await tool(a, 'relay_end', { id });
  await until(() => b.extension.sql('SELECT final FROM rocket_relay_recordings WHERE relay=?').get(id)?.final, { timeout: 30000 });
  const { recordings, usedBytes } = await tool(b, 'relay_recordings');
  assert.equal(recordings[0].relay.id, id);
  assert.equal(recordings[0].kept, true);
  assert.ok(usedBytes > 0);
  const dirA = join(env.dir, 'a', 'relay-recordings', id);
  const dirB = join(env.dir, 'b', 'relay-recordings', id);
  const names = (await readdir(dirB)).sort();
  assert.deepEqual(names, (await readdir(dirA)).sort());
  let copied;
  for (const name of names) {
    const original = await readFile(join(dirA, name));
    assert.deepEqual(original, await readFile(join(dirB, name)));
    if (original.includes(expected[0])) copied = Number(name.split('-')[0]);
  }
  assert.ok(Number.isInteger(copied));
  assert.ok(served.some(item => item.op === 'recipe' && item.index === copied));
  assert.ok(!served.some(item => item.op === 'piece' && item.index === copied));
  assert.ok(served.some(item => item.op === 'piece' && item.index !== copied));
  await a.close();
  const c = await env.node('c', { relayTiming: quiet, batchMs: 25 });
  await until(() => c.extension.relays.row(id)?.meta.state === 'ended', { timeout: 35000 });
  assert.deepEqual(await frames(c, id), expected);
  assert.ok((await view(c, id)).recording.seeders >= 1);
  await tool(c, 'relay_settings', { set: { capBytes: 1 } });
  const result = await callTool(c.extension, { kind: 'owner', id: 'owner' }, 'relay_keep', { id, on: true });
  assert.equal(result.error?.code, 'conflict');
  assert.match(result.error.message, /storage cap/);
  const path = join(dirB, names[0]);
  const damaged = await readFile(path);
  damaged[damaged.length - 1] ^= 0xff;
  await writeFile(path, damaged);
  await assert.rejects(frames(c, id), { code: 'conflict', message: /damaged/ });
  await tool(b, 'relay_keep', { id, on: false });
  assert.equal((await tool(b, 'relay_recordings')).usedBytes, 0);
});
