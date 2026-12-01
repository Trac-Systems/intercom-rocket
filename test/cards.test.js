import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { MemoryTransport } from '@gator/net';
import sharp from 'sharp';
import { startAddon } from '../packages/social-addon/src/addon.js';
import { signed, validEnvelope } from '../packages/social/src/validate.js';
import { CARD_CONTROL, CARD_DATA } from '../src/card-images.js';
import { CARD_IMAGE_BYTES, parseCardImage } from '../src/card-thumbnail.js';
import { client } from '../src/client.js';
import { serve, TOKEN_FILES } from '../src/server.js';
import { callTool } from '../src/tools.js';
import { OWNER } from '../src/rocket.js';
import { fixture, tool, until, wallet } from './fixture.js';
import { FIXTURE_ORIGIN, html, linkFixture } from './link-fixture.js';

async function endpoint(t, node) {
  const dataDir = node.extension.dataDir;
  const http = await serve(node.extension, { port: 0, dataDir, stop: () => {} });
  t.after(() => http.close());
  const token = (await readFile(join(dataDir, TOKEN_FILES.owner), 'utf8')).trim();
  return {
    tool: client(dataDir, OWNER),
    image: (hash, method = 'GET', authenticated = true) => fetch('http://127.0.0.1:' + http.port + '/api/v1/cards/' + hash, {
      method, headers: authenticated ? { authorization: 'Bearer ' + token } : {},
    }),
  };
}

const postCard = async (node, post, scope = 'thread') =>
  (await tool(node, 'feed_read', { scope, ...post })).posts.find(row => row.id === post.id)?.card;
const hashOf = bytes => createHash('sha256').update(bytes).digest('hex');

test('author serves composer and signed thumbnails, while readers and legacy peers never fetch the site', async t => {
  const source = await sharp({ create: { width: 1200, height: 630, channels: 3, background: '#652056' } }).jpeg().toBuffer();
  const site = await linkFixture(t, (req, res) => {
    if (req.url === '/picture.jpg') return res.writeHead(200, { 'content-type': 'image/jpeg' }).end(source);
    html(res, '<meta property=og:title content="A &amp; B"><meta property=og:description content="Picture">'
      + '<meta property=og:site_name content="Local Fixture"><meta property=og:image content=/picture.jpg>'
      + '<meta property=og:video content=https://media.example/picture.mp4><meta property=og:video:width content=480>');
  });
  const env = await fixture(t);
  const a = await env.node('author', { previewOptions: site.options });
  let readerLookups = 0;
  const b = await env.node('reader', { previewOptions: { lookup: async () => { readerLookups++; return []; } } });
  const identity = wallet();
  const legacy = env.track(await startAddon({ product: 'gator', dataDir: join(env.dir, 'legacy'), control: false,
    transport: new MemoryTransport({ hub: env.hub, wallet: identity, rootKey: env.rootKey, skipPow: true }),
    identityWallet: identity, rootKey: env.rootKey, proofs: false }));
  await until(() => a.transport.peerCount() >= 2);

  const [composer, reader] = await Promise.all([endpoint(t, a), endpoint(t, b)]);
  const url = FIXTURE_ORIGIN + '/article';
  const wire = [];
  a.transport.on('message', (channel, envelope) => {
    if (envelope.from === a.publicKey) wire.push({ channel, envelope });
  });
  const { card: draft } = await composer.tool('POST', 'tools/link_preview', { url });
  assert.deepEqual(draft, { url, title: 'A & B', description: 'Picture', site: 'Local Fixture', image: draft.image,
    media: { url: 'https://media.example/picture.mp4', type: 'video', width: 480 } });
  assert.match(draft.image, /^[a-f0-9]{64}$/u);
  assert.notEqual(draft.image, hashOf(source));
  const previewResponse = await composer.image(draft.image);
  assert.equal(previewResponse.status, 200);
  const previewBytes = Buffer.from(await previewResponse.arrayBuffer());
  assert.equal(await a.extension.cardImage(draft.image, { kind: 'app', id: 'other' }), null);
  assert.equal((await reader.image(draft.image)).status, 404);

  const { post } = await composer.tool('POST', 'tools/feed_post', {
    text: 'Read this picture ' + url + ' and compare ' + FIXTURE_ORIGIN + '/later',
  });
  assert.deepEqual(await until(() => postCard(b, post, 'latest')), draft);
  const legacyPost = await until(() => legacy.social.postByReference(post));
  assert.equal(legacyPost.text, 'Read this picture ' + url + ' and compare ' + FIXTURE_ORIGIN + '/later');
  assert.equal(legacyPost.card, undefined);
  const original = wire.find(({ envelope }) => envelope.id === post.id);
  const companion = wire.find(({ envelope }) => envelope.message.kind === 'post_card');
  assert.ok(validEnvelope(original.channel, original.envelope, env.rootKey));
  assert.equal(original.envelope.message.card, undefined);
  assert.equal(companion.channel, 'soc/x');
  assert.ok(signed(companion.envelope));
  assert.deepEqual(companion.envelope.message, { t: 'rocket_event', v: 1, kind: 'post_card', post, card: draft });

  const inbound = [];
  b.transport.on('message', (channel, e) => {
    if (channel === CARD_DATA && e.message.t === 'card_blob') inbound.push(e);
  });
  assert.equal((await reader.image(draft.image, 'GET', false)).status, 401);
  assert.equal(b.extension.sql('SELECT count(*) n FROM rocket_card_images').get().n, 0);
  const [response, head] = await Promise.all([reader.image(draft.image), reader.image(draft.image, 'HEAD')]);
  assert.equal(response.status, 200);
  assert.equal(head.status, 200);
  assert.equal(response.headers.get('content-type'), 'image/webp');
  assert.equal(head.headers.get('content-length'), String(previewBytes.length));
  assert.equal((await head.arrayBuffer()).byteLength, 0);
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.deepEqual(bytes, previewBytes);
  assert.ok(bytes.length <= CARD_IMAGE_BYTES);
  assert.equal(hashOf(bytes), draft.image);
  assert.deepEqual({ ...parseCardImage(bytes), bytes: undefined },
    { type: 'image/webp', width: 600, height: 315, bytes: undefined, hash: draft.image });
  assert.equal(inbound[0]?.from, a.publicKey);
  assert.equal(b.extension.sql('SELECT owned FROM rocket_card_images WHERE hash=?').get(draft.image).owned, 0);
  assert.deepEqual(site.requests.map(row => row.path), ['/article', '/picture.jpg', '/article', '/picture.jpg']);
  assert.equal(readerLookups, 0);

  assert.ok(await legacy.social.post('Card-less post from an older peer ' + FIXTURE_ORIGIN + '/legacy'));
  const old = await until(async () => (await tool(b, 'feed_read', { scope: 'latest' })).posts.find(row => row.key === legacy.publicKey));
  assert.equal(old.card, undefined);
  await tool(b, 'block', { key: a.publicKey });
  assert.equal((await reader.image(draft.image)).status, 404);
  assert.equal(readerLookups, 0);
});

test('public replies and community posts expose cards, and opt-outs and edits stay fetch-free', async t => {
  const site = await linkFixture(t, (req, res) => html(res, '<title>' + req.url + '</title>'));
  const env = await fixture(t);
  const a = await env.node('author', { previewOptions: site.options });
  const b = await env.node('reader');
  await until(() => a.transport.peerCount() > 0);
  await tool(b, 'follow', { key: a.publicKey });
  const { post: parent } = await tool(b, 'feed_post', { text: 'A question for the group' });
  await until(() => a.social.postByReference(parent));
  const wires = [];
  b.transport.on('message', (channel, envelope) => {
    if (envelope.from === a.publicKey && envelope.message.t === 'reply') wires.push({ channel, envelope });
  });
  const { post: reply } = await tool(a, 'reply', { ...parent, text: 'Background ' + FIXTURE_ORIGIN + '/reply' });
  const mirror = await until(() => wires.find(({ envelope }) => envelope.message.sourceId === reply.id));
  assert.ok(validEnvelope(mirror.channel, mirror.envelope, env.rootKey));
  assert.equal(mirror.envelope.message.card, undefined);
  assert.equal((await until(() => postCard(b, reply))).title, '/reply');
  await until(() => b.social.postByReference(reply)?.channel === 'soc/u/' + a.publicKey);

  await tool(a, 'reply', { ...parent, text: 'Supplemental data ' + FIXTURE_ORIGIN + '/skip-reply', card: false });
  await tool(a, 'feed_post', { text: 'A stand-alone note ' + FIXTURE_ORIGIN + '/skip-post', card: false });
  const invalid = await callTool(a.extension, OWNER, 'feed_post', { text: 'Invalid card option', card: true });
  assert.equal(invalid.error.code, 'invalid_argument');
  await tool(a, 'post_edit', { ...reply, text: 'Updated and no longer linked ' + FIXTURE_ORIGIN + '/edited' });
  await until(async () => {
    const row = (await tool(b, 'feed_read', { scope: 'thread', ...reply })).posts.find(row => row.id === reply.id);
    return row?.editedAt && row.card === undefined;
  });
  assert.deepEqual(site.requests.map(row => row.path), ['/reply']);

  const { community: { id } } = await tool(a, 'community_create', { name: 'Link sharing' });
  await until(async () => (await tool(b, 'communities')).items.some(row => row.id === id));
  await tool(b, 'community_join', { id });
  await new Promise(resolve => setImmediate(resolve));
  const { post } = await tool(a, 'feed_post', { community: id, text: 'Community article ' + FIXTURE_ORIGIN + '/community' });
  assert.equal((await until(() => postCard(b, post))).title, '/community');
  assert.deepEqual(site.requests.map(row => row.path), ['/reply', '/community']);
});

test('receive rejects invalid or foreign companions and only shows cards linked to the authored text', async t => {
  const env = await fixture(t);
  const a = await env.node('author'), b = await env.node('reader');
  await until(() => a.transport.peerCount() > 0);
  const url = FIXTURE_ORIGIN + '/article';
  const { post } = await tool(a, 'feed_post', { text: 'The real article ' + url, card: false });
  await until(() => b.social.postByReference(post));
  const card = { url, title: 'Signed <b>text</b>', description: '', site: 'Fixture' };
  const send = (peer, patch) => assert.ok(peer.transport.send('soc/x',
    { t: 'rocket_event', v: 1, kind: 'post_card', post, card, ...patch }));
  send(a, { imageUrl: FIXTURE_ORIGIN + '/stray' });
  send(a, { card: { ...card, url: 'file:///secret' } });
  send(a, { card: { ...card, title: 'a'.repeat(121) } });
  send(a, { card: { ...card, description: 'a'.repeat(241) } });
  send(a, { card: { ...card, markup: '<script>untrusted</script>' } });
  const media = { url: 'https://media.example/clip.gif', type: 'gif', height: 480 };
  for (const patch of [
    { url: 'http://media.example/clip.gif' }, { url: media.url.padEnd(2049, 'a') },
    { height: 4097 }, { type: 'embed' }, { autoplay: true },
  ]) send(a, { card: { ...card, media: { ...media, ...patch } } });
  send(b, {});
  const wrong = { ...card, url: FIXTURE_ORIGIN + '/wrong', image: 'a'.repeat(64) };
  send(a, { card: wrong });
  await until(() => b.extension.sql('SELECT card FROM rocket_post_cards WHERE key=? AND id=?').get(post.key, post.id));
  assert.equal(await postCard(b, post), undefined);
  assert.equal(await b.extension.cardImage(wrong.image, OWNER), null);
  assert.equal(b.extension.sql(`SELECT count(*) n FROM rocket_extensions
    WHERE json_extract(envelope,'$.message.kind')='post_card'`).get().n, 1);
  send(a, { card: { ...card, media } });
  assert.deepEqual(await until(() => postCard(b, post)), { ...card, media });
});

test('a valid media URL that would overfill the signed companion leaves the still card intact', async t => {
  const mediaUrl = 'https://media.example/clip.mp4?data='.padEnd(2048, 'a');
  const title = '🌅'.repeat(120), description = '🚀'.repeat(240), siteName = '🌍'.repeat(60);
  const site = await linkFixture(t, (_req, res) => html(res, `<title>${title}</title>
    <meta property=og:description content="${description}"><meta property=og:site_name content="${siteName}">
    <meta property=og:video content="${mediaUrl}">`));
  const env = await fixture(t);
  const author = await env.node('author', { previewOptions: site.options });
  const url = FIXTURE_ORIGIN + '/cap';
  const draft = await tool(author, 'link_preview', { url });
  assert.deepEqual(draft.card.media, { url: mediaUrl, type: 'video' });
  const { post } = await tool(author, 'feed_post', { text: 'A clip with a long media URL ' + url });
  assert.deepEqual(await postCard(author, post), { url, title, description, site: siteName });
  assert.deepEqual(site.requests.map(row => row.path), ['/cap', '/cap']);
});

test('signed cards catch up after restart and the persisted thumbnail comes from a peer', async t => {
  const source = await sharp({ create: { width: 64, height: 48, channels: 3, background: '#3a6e42' } }).png().toBuffer();
  const site = await linkFixture(t, (req, res) => {
    if (req.url === '/img') return res.writeHead(200, { 'content-type': 'image/png' }).end(source);
    html(res, '<title>Archive</title><meta property=og:image content=/img>');
  });
  const env = await fixture(t);
  const identity = wallet();
  t.mock.method(Math, 'random', (() => {
    let count = 0;
    return () => ++count / 10_000_000;
  })());
  const first = await env.node('author', { wallet: identity, previewOptions: site.options });
  const { post } = await tool(first, 'feed_post', { text: 'Archive link ' + FIXTURE_ORIGIN + '/archive' });
  const expected = await postCard(first, post);
  assert.ok(expected?.image);
  await first.close();

  const author = await env.node('author', { wallet: identity });
  const reader = await env.node('late-reader');
  const reqs = [];
  author.transport.on('message', (channel, e) => {
    if (channel === CARD_CONTROL && e.message.t === 'card_want') reqs.push(e.message.hash);
  });
  assert.deepEqual(await until(() => postCard(reader, post, 'latest')), expected);
  const api = await endpoint(t, reader);
  const response = await api.image(expected.image);
  assert.equal(response.status, 200);
  assert.equal(hashOf(Buffer.from(await response.arrayBuffer())), expected.image);
  assert.deepEqual(reqs, [expected.image]);
  assert.deepEqual(site.requests.map(row => row.path), ['/archive', '/img']);
});
