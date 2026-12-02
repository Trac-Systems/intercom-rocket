import assert from 'node:assert/strict';
import { test } from 'node:test';
import jpeg from 'jpeg-js';
import { firstHttpUrl, isLinkCard } from '../packages/social/src/validate.js';
import { HTML_LIMIT, IMAGE_LIMIT, LinkPreviews, parsePreview, publicAddress } from '../src/link-preview.js';
import { twoFrameGif } from './card-raster-fixture.js';
import { FIXTURE_IP, FIXTURE_ORIGIN, fixtureLookup, html, linkFixture } from './link-fixture.js';

test('OG metadata takes precedence and HTML entities remain plain text', () => {
  const url = new URL(FIXTURE_ORIGIN + '/articles/one');
  const preview = parsePreview(`
    <!-- <meta property=og:title content="Comment"> -->
    <script>const text = '<meta property="og:title" content="Script">';</script>
    <template><meta property=og:title content="Template"></template>
    <TITLE>Fallback &copy;</TITLE>
    <meta NAME="twitter:title" content="Twitter">
    <meta content='A &amp; B &eacute; &#128640;' PROPERTY="OG:TITLE">
    <meta property=og:description content="Line &#10; two &lt;b&gt;here&lt;/b&gt;">
    <meta property=og:site_name content="The Site">
    <meta property=og:image content="../img/file.png?x=1&amp;y=2">
  `, url);
  assert.deepEqual(preview.card, {
    url: url.href, title: 'A & B é 🚀', description: 'Line two <b>here</b>', site: 'The Site',
  });
  assert.equal(preview.image.href, FIXTURE_ORIGIN + '/img/file.png?x=1&y=2');
  assert.equal(firstHttpUrl('Read [this](https://a.example/one), then http://b.example/two.'), 'https://a.example/one');
});

test('missing metadata uses Twitter, document and host fallbacks', () => {
  const url = new URL(FIXTURE_ORIGIN);
  const original = new URL('https://origin.example/redirect');
  const preview = parsePreview(`
    <meta property=og:title content="   ">
    <meta name=twitter:title content="A Twitter title">
    <meta name=twitter:description content="A Twitter description">
    <meta name=twitter:site content="@news">
    <meta property=og:image content="file:///not-an-image">
    <meta name=twitter:image content="//images.example/image">
  `, url, original);
  assert.deepEqual(preview.card, {
    url: original.href, title: 'A Twitter title', description: 'A Twitter description', site: '@news',
  });
  assert.equal(preview.image.href, 'http://images.example/image');
  assert.deepEqual(parsePreview('<title>Title &ndash; Test</title><meta name=description content="A note">', url).card,
    { url: url.href, title: 'Title – Test', description: 'A note', site: url.hostname });
  assert.deepEqual(parsePreview('<title>Title</title>', url).card,
    { url: url.href, title: 'Title', description: '', site: url.hostname });
  assert.equal(parsePreview('<p>Unrelated body</p>', url), null);
});

test('a Giphy-style page prefers its direct HTTPS MP4 and leaves playback URLs untouched', async t => {
  const site = await linkFixture(t, (req, res) => {
    if (req.url === '/poster.png') return res.writeHead(404).end();
    html(res, `
      <meta property=og:title content="Handshake GIF">
      <meta property=og:video content=https://giphy.example/embed/handshake>
      <meta property=og:video:type content=text/html>
      <meta property=og:video:width content=960>
      <meta property=og:video content=https://media.giphy.example/handshake.webm>
      <meta property=og:video:type content=video/webm>
      <meta property=og:video content=http://media.giphy.example/handshake.mp4>
      <meta property=og:video:secure_url content="https://media.giphy.example/handshake.mp4?a=1&amp;b=2">
      <meta property=og:video:type content=video/mp4>
      <meta property=og:video:width content=480>
      <meta property=og:video:height content=270>
      <meta property=og:image content=/poster.png>
      <meta name=twitter:player:stream content=https://media.giphy.example/twitter.mp4>
    `);
  });
  const preview = new LinkPreviews(site.options);
  const { card } = await preview.fetch('https://giphy.example/gifs/handshake', 'caller');
  assert.deepEqual(card.media, { url: 'https://media.giphy.example/handshake.mp4?a=1&b=2',
    type: 'video', width: 480, height: 270 });
  assert.deepEqual(site.requests.map(row => row.path), ['/gifs/handshake', '/poster.png']);
});

test('a Tenor-style page keeps its still image and takes a separate GIF from OG type metadata', async t => {
  const site = await linkFixture(t, (req, res) => {
    if (req.url === '/still.jpg') return res.writeHead(404).end();
    html(res, `
      <meta property=og:title content="Dancing GIF">
      <meta property=og:image content=/still.jpg>
      <meta property=og:image:type content=image/jpeg>
      <meta property=og:image:width content=200>
      <meta property=og:image content=https://media.tenor.example/dancing>
      <meta property=og:image:type content="image/gif; charset=utf-8">
      <meta property=og:image:width content=4096>
      <meta property=og:image:height content=4097>
      <meta name=twitter:player:stream content=https://media.tenor.example/dancing.mp4>
    `);
  });
  const preview = new LinkPreviews(site.options);
  const { card } = await preview.fetch('https://tenor.example/view/dancing', 'caller');
  assert.deepEqual(card.media, { url: 'https://media.tenor.example/dancing', type: 'gif', width: 4096 });
  assert.deepEqual(site.requests.map(row => row.path), ['/view/dancing', '/still.jpg']);
});

test('the existing GIF thumbnail fetch discovers the type and encodes only the first frame', async t => {
  const site = await linkFixture(t, (req, res) => {
    if (req.url === '/animation') return res.writeHead(200, { 'content-type': 'image/gif' }).end(twoFrameGif);
    if (req.url === '/large-gif') return res.writeHead(200, { 'content-type': 'image/gif', 'content-length': IMAGE_LIMIT + 1 }).end();
    if (req.url === '/view/large') return html(res, '<title>Large GIF</title><meta property=og:image content=/large-gif>');
    html(res, '<title>Animated preview</title><meta property=og:image content=/animation>' +
      '<meta property=og:image:width content=2><meta property=og:image:height content=2>');
  });
  const preview = new LinkPreviews(site.options);
  const { card, image } = await preview.fetch('https://tenor.example/view/frames', 'caller');
  assert.deepEqual(card.media, { url: 'https://tenor.example/animation', type: 'gif', width: 2, height: 2 });
  assert.equal(card.image, image.hash);
  assert.deepEqual([image.type, image.width, image.height], ['image/jpeg', 2, 2]);
  const [r, g, b] = jpeg.decode(image.bytes).data;
  assert.ok(r > 200 && g < 50 && b < 50, 'thumbnail pixels are from the red first frame');
  const large = await preview.fetch('https://tenor.example/view/large', 'caller');
  assert.deepEqual(large.card.media, { url: 'https://tenor.example/large-gif', type: 'gif' });
  assert.equal(large.card.image, undefined);
  assert.deepEqual(site.requests.map(row => row.path), ['/view/frames', '/animation', '/view/large', '/large-gif']);
});

test('WebP-only cards stay usable and OG prefers a GIF rendition when one is available', async t => {
  const webp = Buffer.from('UklGRrYAAABXRUJQVlA4IKoAAABwBQCdASp4ACgAPp1OoU2lpCMjIWhYsBOJZQaDJB9FYOoAU1Rcx6w+B///////KRLf8buAAP7uhX19qR/2pt6msD/6+nfRTortno/Khp5i30bP6kbJ0gIad5/n3ElyO31q/ZiZDV8Ts4tcGILtJOoOsxH0A8/QWwr/xAqSbHn5egDRJilIU/XcyeUdgORd7x/OmF7XQYuWHfpJp2zDFNAOIbpcqa0jhMzQAA==', 'base64');
  const site = await linkFixture(t, (req, res) => {
    if (req.url === '/unknown-format') return res.writeHead(200, { 'content-type': 'image/webp' }).end(webp);
    if (req.url === '/first.gif') return res.writeHead(200, { 'content-type': 'image/gif' }).end(twoFrameGif);
    const first = req.url === '/inferred' ? '/unknown-format' : '/poster.webp';
    html(res, '<title>A clip</title><meta property=og:image content=' + first + '>' +
      (req.url === '/webp-only' ? '' : '<meta property=og:image content=/first.gif>'));
  });
  const preview = new LinkPreviews(site.options);
  const webpOnly = await preview.fetch('https://news.example/webp-only', 'caller');
  assert.equal(webpOnly.card.title, 'A clip');
  assert.equal(webpOnly.card.image, undefined);
  for (const path of ['/explicit', '/inferred']) {
    const result = await preview.fetch('https://news.example' + path, 'caller');
    assert.equal(result.image.type, 'image/jpeg');
    assert.equal(result.card.image, result.image.hash);
    assert.deepEqual(result.card.media, { url: 'https://news.example/first.gif', type: 'gif' });
  }
  assert.deepEqual(site.requests.map(row => row.path), ['/webp-only', '/explicit', '/first.gif', '/inferred', '/unknown-format', '/first.gif']);
});

test('Twitter stream fallback handles an extensionless HTTPS URL without fetching playback media', async t => {
  const site = await linkFixture(t, (req, res) => {
    if (req.url === '/poster') return res.writeHead(302, { location: 'https://streams.example/raw/clip' }).end();
    html(res, `
      <title>Player</title>
      <meta property=og:video content=http://streams.example/insecure.mp4>
      <meta property=og:video content=https://streams.example/embed.html>
      <meta property=og:video:type content=text/html>
      <meta name=twitter:player content=https://streams.example/embed>
      <meta name=twitter:player:stream content=https://streams.example/raw/clip>
      <meta name=twitter:player:width content=320>
      <meta name=twitter:player:height content=1.5>
      <meta property=og:image content=/poster>
    `);
  });
  const { card } = await new LinkPreviews(site.options).fetch('https://news.example/clip', 'caller');
  assert.deepEqual(card.media, { url: 'https://streams.example/raw/clip', type: 'video', width: 320 });
  assert.equal(card.image, undefined);
  assert.deepEqual(site.requests.map(row => row.path), ['/clip', '/poster']);
});

test('invalid media URLs are omitted and wire validation enforces strict media fields and sizes', () => {
  const url = new URL(FIXTURE_ORIGIN);
  const prefix = 'https://media.example/clip.mp4?data=';
  const max = prefix.padEnd(2048, 'a');
  const oversized = max + 'a';
  for (const address of ['http://media.example/clip.mp4', 'https://name:password@media.example/clip.mp4', oversized]) {
    const markup = '<title>Clip</title><meta property=og:video content="' + address + '">';
    assert.equal(parsePreview(markup, url).card.media, undefined);
  }
  assert.equal(parsePreview('<meta property=og:image content=http://media.example/clip.gif>' +
    '<meta property=og:image:type content=image/gif>', url).card.media, undefined);
  const card = parsePreview('<title>Clip</title>', url).card;
  const media = { url: max, type: 'video', width: 1, height: 4096 };
  assert.ok(isLinkCard({ ...card, media }));
  assert.ok(isLinkCard({ ...card, media: { url: max, type: 'gif' } }));
  for (const patch of [
    { url: oversized }, { url: max.replace('https:', 'http:') }, { url: 'data:image/gif;base64,abc' },
    { type: 'embed' }, { width: '320' }, { width: 0 }, { width: 4097 }, { height: 1.5 }, { height: null }, { extra: 'unexpected' },
  ]) assert.equal(isLinkCard({ ...card, media: { ...media, ...patch } }), false);
  assert.equal(isLinkCard({ ...card, media: null }), false);
});

test('limits card fields and refuses untyped, inherited, extra and overlong values', () => {
  const url = new URL(FIXTURE_ORIGIN);
  const preview = parsePreview(`<title>${'🚀'.repeat(500)}</title>
    <meta name=description content="${'a'.repeat(500)}"><meta property=og:site_name content="${'s'.repeat(100)}">`, url);
  assert.deepEqual(preview.card, { url: url.href, title: '🚀'.repeat(120), description: 'a'.repeat(240), site: 's'.repeat(60) });
  assert.ok(isLinkCard(preview.card));
  assert.ok(isLinkCard({ ...preview.card, image: 'f'.repeat(64) }));
  for (const patch of [
    { title: preview.card.title + 'x' }, { description: 'd'.repeat(241) }, { site: 's'.repeat(61) },
    { url: 'https://name:password@one.example/' }, { url: 'https://one.example/' + 'a'.repeat(2048) },
    { url: 'javascript:alert(1)' }, { title: 'bad\u202e' }, { image: 'F'.repeat(64) },
    { script: '<script>bad</script>' }, { title: { toString() { return 'fake'; } } },
  ]) assert.equal(isLinkCard({ ...preview.card, ...patch }), false);
  assert.equal(isLinkCard(Object.create(preview.card)), false);
});

test('rejects private, local, multicast and special-purpose IP ranges before connecting', async t => {
  const fixture = await linkFixture(t, (_req, res) => html(res, '<title>Should never see this</title>'));
  const preview = new LinkPreviews(fixture.options);
  const ipv4 = ['0.1.2.3', '10.0.1.2', '100.64.1.2', '127.0.0.1', '169.254.169.254', '172.20.1.2',
    '192.0.0.9', '192.0.2.1', '192.168.1.2', '198.18.1.2', '198.51.100.1', '203.0.113.1', '224.1.2.3', '240.0.0.1'];
  const ipv6 = ['::1', '::', '::ffff:8.8.8.8', '64:ff9b::a00:1', 'fc00::1', 'fe80::1', 'ff00::1',
    '2001:db8::1', '2002:7f00:1::1', '3fff::1'];
  for (const address of [...ipv4, ...ipv6]) assert.equal(publicAddress(address), false, address);
  for (const [index, host] of [...ipv4, ...ipv6.map(address => '[' + address + ']'), '2130706433', '0x7f000001'].entries()) {
    assert.equal(await preview.fetch('http://' + host + '/secret', 'caller-' + index), null, host);
  }
  for (const address of [FIXTURE_IP, '2606:4700::1111']) assert.ok(publicAddress(address), address);
  const mixed = new LinkPreviews({ ...fixture.options, lookup: async () => [
    { address: FIXTURE_IP }, { address: '127.0.0.1' },
  ] });
  assert.equal(await mixed.fetch(FIXTURE_ORIGIN + '/mixed', 'caller'), null);
  assert.deepEqual(fixture.dials, []);
  assert.deepEqual(fixture.requests, []);
});

test('pins DNS once per hop, rechecks redirects, and shares the three-hop budget with images', async t => {
  const fixture = await linkFixture(t, (req, res) => {
    if (req.url === '/to-private') return res.writeHead(302, { location: 'http://127.0.0.1/secret' }).end();
    if (req.url === '/rebind') return res.writeHead(302, { location: '/other' }).end();
    if (req.url === '/0') return res.writeHead(301, { location: '/1' }).end();
    if (req.url === '/1') return res.writeHead(307, { location: '/2' }).end();
    if (req.url === '/2') return res.writeHead(308, { location: '/3' }).end();
    if (req.url === '/3') return html(res, '<title>Found</title><meta property=og:image content=/image>');
    if (req.url === '/image') return res.writeHead(302, { location: '/image-2' }).end();
    return html(res, '<title>Original</title>');
  });
  const preview = new LinkPreviews(fixture.options);
  assert.equal(await preview.fetch(FIXTURE_ORIGIN + '/to-private', 'caller'), null);
  assert.deepEqual(fixture.requests.map(row => row.path), ['/to-private']);

  let lookups = 0;
  const rebinding = new LinkPreviews({ ...fixture.options, lookup: async (name, options) => {
    assert.equal(name, 'news.example');
    assert.deepEqual(options, { all: true });
    return ++lookups === 1 ? fixtureLookup() : [{ address: '127.0.0.1' }];
  } });
  assert.equal((await rebinding.fetch(FIXTURE_ORIGIN + '/plain', 'caller')).card.title, 'Original');
  assert.equal(lookups, 1);
  assert.equal(fixture.dials.at(-1).options.hostname, FIXTURE_IP);
  lookups = 0;
  assert.equal(await rebinding.fetch(FIXTURE_ORIGIN + '/rebind', 'caller'), null);
  assert.equal(lookups, 2);
  assert.deepEqual(fixture.requests.map(row => row.path), ['/to-private', '/plain', '/rebind']);

  assert.deepEqual((await preview.fetch(FIXTURE_ORIGIN + '/0', 'caller')).card,
    { url: FIXTURE_ORIGIN + '/0', title: 'Found', description: '', site: 'news.example' });
  assert.deepEqual(fixture.requests.slice(-5).map(row => row.path), ['/0', '/1', '/2', '/3', '/image']);
  for (const { headers } of fixture.requests) {
    assert.equal(headers.host, 'news.example');
    assert.equal(headers['user-agent'], 'LinkPreview/1.0');
    assert.equal(headers['accept-encoding'], 'identity');
    assert.equal(headers.cookie, undefined);
    assert.equal(headers.referer, undefined);
  }
});

test('caps streaming HTML and image bytes and checks response media types', async t => {
  const fixture = await linkFixture(t, (req, res) => {
    if (req.url === '/wrong-type') return res.writeHead(200, { 'content-type': 'text/plain' }).end('<title>Ignore</title>');
    if (req.url === '/encoded') return html(res, '<title>Ignore</title>', { 'content-encoding': 'gzip' });
    if (req.url === '/announced') return html(res, '<title>Ignore</title>', { 'content-length': HTML_LIMIT + 1 });
    if (req.url === '/exact' || req.url === '/too-large') {
      const first = '<title>At the edge</title>';
      res.writeHead(200, { 'content-type': 'text/html' });
      res.write(first);
      return res.end(' '.repeat(HTML_LIMIT - first.length + +(req.url === '/too-large')));
    }
    if (req.url === '/big-image') {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.write(Buffer.alloc(IMAGE_LIMIT));
      return res.end('a');
    }
    return html(res, '<title>Has fallback</title><meta property=og:image content=/big-image>');
  });
  const preview = new LinkPreviews(fixture.options);
  for (const path of ['/wrong-type', '/encoded', '/announced', '/too-large']) {
    assert.equal(await preview.fetch(FIXTURE_ORIGIN + path, 'caller'), null, path);
  }
  assert.equal((await preview.fetch(FIXTURE_ORIGIN + '/exact', 'caller')).card.title, 'At the edge');
  const invalidImage = await preview.fetch(FIXTURE_ORIGIN + '/article', 'caller');
  assert.equal(invalidImage.card.title, 'Has fallback');
  assert.equal(invalidImage.card.image, undefined);
});

test('timeouts cover DNS and response bodies within one deadline', async t => {
  const fixture = await linkFixture(t, (req, res) => {
    if (req.url === '/slow-image') {
      res.writeHead(200, { 'content-type': 'image/png' });
      return res.write('partial');
    }
    if (req.url === '/slow-html') {
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.write('<title>Incomplete');
    }
    setTimeout(() => html(res, '<title>Card</title><meta property=og:image content=/slow-image>'), 20);
  });
  const preview = new LinkPreviews({ ...fixture.options, timeoutMs: 120 });
  assert.equal(await preview.fetch(FIXTURE_ORIGIN + '/slow-html', 'caller'), null);
  const started = performance.now();
  const result = await preview.fetch(FIXTURE_ORIGIN + '/slow-thumbnail', 'caller');
  assert.ok(performance.now() - started < 220);
  assert.equal(result.card.title, 'Card');
  assert.equal(result.card.image, undefined);
  const stalled = new LinkPreviews({ ...fixture.options, lookup: () => new Promise(() => {}), timeoutMs: 40 });
  assert.equal(await stalled.fetch(FIXTURE_ORIGIN + '/slow-dns', 'caller'), null);
  assert.deepEqual(fixture.requests.map(row => row.path), ['/slow-html', '/slow-thumbnail', '/slow-image']);
});

test('a caller has a shared preview quota without exhausting another caller', async t => {
  const fixture = await linkFixture(t, (_req, res) => html(res, '<title>Card</title>'));
  const preview = new LinkPreviews(fixture.options);
  for (let i = 0; i < 6; i++) assert.ok(await preview.fetch(FIXTURE_ORIGIN, 'one'));
  await assert.rejects(preview.fetch(FIXTURE_ORIGIN, 'one'), { code: 'rate_limited' });
  await assert.rejects(preview.fetch('file:///secret', 'two'), { code: 'invalid_argument' });
  assert.ok(await preview.fetch(FIXTURE_ORIGIN, 'two'));
  assert.equal(fixture.requests.length, 7);
});

test('https preview requests offer ALPN http/1.1 like browsers (Giphy refuses TLS clients without it)', async () => {
  const dials = [];
  const preview = new LinkPreviews({
    lookup: async () => [{ address: '93.184.216.34' }],
    request: (protocol, options) => { dials.push({ protocol, options }); throw new Error('no network in tests'); },
  });
  assert.equal(await preview.fetch('https://giphy.example/gifs/x', 'caller'), null);
  assert.equal(dials[0].protocol, 'https:');
  assert.deepEqual(dials[0].options.ALPNProtocols, ['http/1.1']);
  assert.equal(dials[0].options.servername, 'giphy.example');
});

test('a rendition that fails to decode falls through to the next one (Giphy giphy.gif -> giphy_s.gif)', async t => {
  const site = await linkFixture(t, (req, res) => {
    if (req.url === '/broken.gif') return res.writeHead(200, { 'content-type': 'image/gif' }).end(Buffer.from('GIF89a broken'));
    if (req.url === '/still.gif') return res.writeHead(200, { 'content-type': 'image/gif' }).end(twoFrameGif);
    html(res, '<title>Clip</title><meta property=og:image content=/broken.gif><meta property=og:image content=/still.gif>');
  });
  const result = await new LinkPreviews(site.options).fetch('https://news.example/clip-page', 'caller');
  assert.equal(result.image?.type, 'image/jpeg');
  assert.equal(result.card.image, result.image.hash);
  assert.deepEqual(site.requests.map(row => row.path), ['/clip-page', '/broken.gif', '/still.gif']);
});
