import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { BANNER_CONTROL, BANNER_DATA } from '../packages/social/src/banner-exchange.js';
import { BANNER_CACHE_BYTES, BANNER_CACHE_COUNT, BANNER_MAX_BYTES, parseBanner } from '../packages/social/src/banner.js';
import { migrations } from '../packages/social/src/schema.js';
import { FeedStore } from '../packages/social/src/storage.js';
import { validEnvelope } from '../packages/social/src/validate.js';
import { client } from '../src/client.js';
import { serve, TOKEN_FILES } from '../src/server.js';
import { callTool } from '../src/tools.js';
import { fixture, tool, until, wallet } from './fixture.js';

// cwebp -q 70 output for a 120×40 gradient.
const webp = Buffer.from('UklGRrYAAABXRUJQVlA4IKoAAABwBQCdASp4ACgAPp1OoU2lpCMjIWhYsBOJZQaDJB9FYOoAU1Rcx6w+B///////KRLf8buAAP7uhX19qR/2pt6msD/6+nfRTortno/Khp5i30bP6kbJ0gIad5/n3ElyO31q/ZiZDV8Ts4tcGILtJOoOsxH0A8/QWwr/xAqSbHn5egDRJilIU/XcyeUdgORd7x/OmF7XQYuWHfpJp2zDFNAOIbpcqa0jhMzQAA==', 'base64');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

// Keep the real encoded frame. An opaque ICC chunk makes a test container with controlled length and hash.
function withColorProfile(length, salt = 0) {
  const frame = webp.subarray(12);
  const image = Buffer.alloc(length);
  image.write('RIFF');
  image.writeUInt32LE(length - 8, 4);
  image.write('WEBPVP8X', 8);
  image.writeUInt32LE(10, 16);
  image[20] = 0x20;
  image.writeUIntLE(119, 24, 3);
  image.writeUIntLE(39, 27, 3);
  image.write('ICCP', 30);
  image.writeUInt32LE(length - 38 - frame.length, 34);
  image.writeUInt32LE(salt, 38);
  frame.copy(image, length - frame.length);
  return image;
}

async function endpoint(t, node) {
  const dataDir = node.extension.dataDir;
  const http = await serve(node.extension, { port: 0, dataDir, stop: () => {} });
  t.after(() => http.close());
  const token = (await readFile(join(dataDir, TOKEN_FILES.owner), 'utf8')).trim();
  return {
    tool: client(dataDir, { kind: 'owner' }),
    image: (id, method = 'GET', authenticated = true) => fetch('http://127.0.0.1:' + http.port + '/api/v1/banners/' + id, {
      method, headers: authenticated ? { authorization: 'Bearer ' + token } : {},
    }),
  };
}

test('Rocket publishes a banner reference beside unchanged v1 cards and propagates edits and removal', async t => {
  const env = await fixture(t);
  const alice = await env.node('alice'), bob = await env.node('bob');
  const api = await endpoint(t, alice);
  const wire = [];
  alice.transport.on('message', (_, e) => { if (e.from === alice.publicKey) wire.push(e); });
  const file = join(env.dir, 'banner.webp');
  await writeFile(file, webp);
  const expected = hash(webp);
  const current = async () => (await tool(bob, 'profile', { key: alice.publicKey })).profile;

  const set = await api.tool('POST', 'tools/profile', { set: { handle: 'alice', bannerFile: file } });
  assert.equal(set.card.banner, expected);
  await until(async () => (await current()).banner === expected);
  assert.equal((await tool(bob, 'directory')).accounts.find(row => row.key === alice.publicKey).banner, expected);
  const [card, announcement, ref] = ['card', 'announce', 'banner_ref'].map(type => wire.find(e => e.message.t === type));
  assert.equal(card.message.banner, undefined);
  assert.equal(announcement.message.card.banner, undefined);
  // This validator keeps the release's v1 field allowlist and signature check.
  assert.ok(validEnvelope(card.channel, card, env.rootKey));
  assert.ok(validEnvelope(announcement.channel, announcement, env.rootKey));
  assert.deepEqual(ref.message, { t: 'banner_ref', v: 1, hash: expected, cardId: card.id, announceId: announcement.id });
  assert.equal(bob.extension.sql('SELECT count(*) n FROM social_banner_cache').get().n, 0);

  await tool(alice, 'profile', { set: { bio: 'Kept the banner' } });
  await until(async () => {
    const profile = await current();
    return profile.untrustedBio === 'Kept the banner' && profile.banner === expected;
  });
  assert.equal((await api.image(expected, 'HEAD')).headers.get('content-length'), String(webp.length));
  await tool(alice, 'profile', { set: { banner: '' } });
  await until(async () => (await current()).banner === undefined);
  assert.equal((await api.image(expected)).status, 404);
  assert.equal((await current()).untrustedBio, 'Kept the banner');
});

test('HTTP fetch verifies the missing image and can retrieve it from a cache after the author disconnects', async t => {
  const env = await fixture(t);
  const alice = await env.node('author'), bob = await env.node('cache'), carol = await env.node('reader');
  const author = await endpoint(t, alice), cached = await endpoint(t, bob), reader = await endpoint(t, carol);
  const webpAtLimit = withColorProfile(BANNER_MAX_BYTES);
  const expected = hash(webpAtLimit);
  assert.equal((await author.tool('POST', 'tools/profile', { set: { handle: 'author', banner: webpAtLimit.toString('base64') } }))
    .card.banner, expected);
  for (const peer of [bob, carol]) {
    await until(async () => (await tool(peer, 'profile', { key: alice.publicKey })).profile.banner === expected);
    assert.equal(peer.extension.sql('SELECT count(*) n FROM social_banner_cache').get().n, 0);
  }
  assert.equal((await cached.image(expected, 'GET', false)).status, 401);
  assert.equal((await cached.image('0'.repeat(64))).status, 404);

  // A signed response from the wrong cache may arrive first. The hash still has to match.
  assert.ok(await carol.transport.join(BANNER_DATA, { maxReceiveBytes: 88 * 1024 }));
  const answerWithWrongBytes = (name, envelope) => {
    if (name === BANNER_CONTROL && envelope.from === bob.publicKey && envelope.message.t === 'banner_want') {
      const { request } = envelope.message;
      assert.ok(carol.transport.send(BANNER_DATA, { t: 'banner_blob', v: 1, hash: expected, request, data: webp.toString('base64') }));
    }
  };
  carol.transport.on('message', answerWithWrongBytes);
  const [first, coalesced] = await Promise.all([cached.image(expected), cached.image(expected, 'HEAD')]);
  carol.transport.off('message', answerWithWrongBytes);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('content-type'), 'image/webp');
  assert.equal(first.headers.get('content-length'), String(BANNER_MAX_BYTES));
  assert.deepEqual(Buffer.from(await first.arrayBuffer()), webpAtLimit);
  assert.equal(coalesced.status, 200);
  assert.equal((await coalesced.arrayBuffer()).byteLength, 0);
  assert.equal(bob.extension.sql('SELECT hash FROM social_banner_cache').get().hash, expected);
  await alice.close();
  const fromCache = await reader.image(expected);
  assert.equal(fromCache.status, 200);
  assert.deepEqual(Buffer.from(await fromCache.arrayBuffer()), webpAtLimit);

  await tool(carol, 'block', { key: alice.publicKey });
  assert.equal((await reader.image(expected)).status, 404);
});

test('a banner survives restart and its signed reference is replayed with the card to a new peer', async t => {
  const env = await fixture(t);
  const identity = wallet();
  const first = await env.node('author', { wallet: identity });
  const expected = hash(webp);
  await tool(first, 'profile', { set: { handle: 'author', banner: webp.toString('base64') } });
  await first.close();
  const restarted = await env.node('author', { wallet: identity });
  assert.equal((await tool(restarted, 'profile')).profile.banner, expected);
  const late = await env.node('late');
  await until(async () => (await tool(late, 'profile', { key: restarted.publicKey })).profile.banner === expected);
  const image = await (await endpoint(t, late)).image(expected);
  assert.equal(image.status, 200);
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), webp);
});

test('Rocket rejects invalid uploads and file access by agents and times out on invalid peer content', async t => {
  const env = await fixture(t);
  const alice = await env.node('author'), bob = await env.node('reader');
  const author = await endpoint(t, alice), reader = await endpoint(t, bob);
  const gif = Buffer.from('GIF89a');
  const wide = Buffer.from(webp);
  wide.writeUInt16LE(1503, 26);
  wide.writeUInt16LE(501, 28);
  const nonscale = Buffer.from(webp);
  nonscale.writeUInt16LE(122, 26);
  const file = join(env.dir, 'oversize.webp');
  await writeFile(file, Buffer.alloc(BANNER_MAX_BYTES + 1));
  for (const [set, message] of [
    [{ banner: gif.toString('base64') }, /static WebP/],
    [{ banner: wide.toString('base64') }, /1500×500/],
    [{ banner: nonscale.toString('base64') }, /3:1 ratio/],
    [{ banner: Buffer.alloc(BANNER_MAX_BYTES + 1).toString('base64') }, /65,536 bytes/],
    [{ bannerFile: file }, /65,536 bytes/],
    [{ bannerFile: 'relative.webp' }, /absolute/],
    [{ banner: '', bannerFile: file }, /Give banner or bannerFile/],
  ]) {
    await assert.rejects(author.tool('POST', 'tools/profile', { set }), { code: 'invalid_argument', message });
  }
  const agent = { kind: 'agent', id: 'default' };
  const refused = await callTool(alice.extension, agent, 'profile', { set: { bannerFile: file } });
  assert.equal(refused.error.code, 'forbidden');

  const badHash = hash(gif);
  await tool(alice, 'profile', { set: { handle: 'author' } });
  const rows = alice.extension.sql("SELECT slot,envelope FROM social_outbox WHERE slot IN ('card','announce')").all();
  const ids = Object.fromEntries(rows.map(({ slot, envelope }) => [slot, JSON.parse(envelope).id]));
  assert.ok(alice.transport.send(BANNER_CONTROL, { t: 'banner_ref', v: 1, hash: badHash, cardId: ids.card, announceId: ids.announce }));
  await until(async () => (await tool(bob, 'profile', { key: alice.publicKey })).profile.banner === badHash);
  assert.ok(await alice.transport.join(BANNER_DATA, { maxReceiveBytes: 88 * 1024 }));
  let wants = 0;
  alice.transport.on('message', (name, e) => {
    if (name === BANNER_CONTROL && e.message.t === 'banner_want' && e.message.hash === badHash) {
      wants++;
      alice.transport.send(BANNER_DATA, { t: 'banner_blob', v: 1, hash: badHash, request: e.message.request, data: gif.toString('base64') });
    }
  });
  assert.equal((await reader.image(badHash)).status, 404);
  assert.equal((await reader.image(badHash)).status, 404);
  assert.equal(wants, 2);
  assert.equal(bob.extension.sql('SELECT count(*) n FROM social_banner_cache').get().n, 0);
});

test('the verified banner cache evicts by entry count and bytes, and protects a staged owner upload', () => {
  const db = new DatabaseSync(':memory:');
  try {
    for (const migration of migrations) migration.up(db);
    const store = new FeedStore(db, 'a'.repeat(64), {}, 'b'.repeat(64), Date.now);
    const stage = parseBanner(webp);
    store.cacheBanner(stage, true);
    const oldest = parseBanner(withColorProfile(512));
    store.cacheBanner(oldest);
    for (let n = 1; n <= BANNER_CACHE_COUNT; n++) store.cacheBanner(parseBanner(withColorProfile(512, n)));
    const count = () => store.sql('SELECT count(*) n, sum(length(bytes)) bytes FROM social_banner_cache').get();
    assert.equal(count().n, BANNER_CACHE_COUNT);
    assert.equal(store.banner(oldest.hash), null);
    assert.deepEqual(store.banner(stage.hash).bytes, webp);
    for (let n = 0; n < BANNER_CACHE_BYTES / BANNER_MAX_BYTES + 1; n++) {
      store.cacheBanner(parseBanner(withColorProfile(BANNER_MAX_BYTES, n)));
    }
    assert.equal(count().n, BANNER_CACHE_BYTES / BANNER_MAX_BYTES);
    assert.ok(count().bytes <= BANNER_CACHE_BYTES);
    assert.deepEqual(store.banner(stage.hash).bytes, webp);
    store.sql('UPDATE social_banner_cache SET bytes=? WHERE hash=?').run(withColorProfile(512), stage.hash);
    assert.equal(store.banner(stage.hash), null);
  } finally { db.close(); }
});
