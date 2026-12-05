// Share (post, profile, community, list), Copy link, Web Share with a picture, deep links before and after sign-in,
// and the static link page (site/): fragment validation, no requests beyond its own files, CSP.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { setup, go, settle, DESKTOP, PHONE, R } from './lib.mjs';
import { SITE, LOCAL } from '../lib/share-link.js';

let env, site, browser;
const SITE_PORT = 7482;
const SITE_DIR = new URL('../../site/', import.meta.url);
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2' };

/** Serves site/ like GitHub Pages: files only, under /intercom-rocket/. */
function serveSite(port) {
  const s = createServer(async (req, res) => {
    const p = new URL(req.url, 'http://x').pathname.replace(/^\/intercom-rocket\//, '/');
    const name = p === '/' ? 'index.html' : p.slice(1);
    if (!/^[a-z0-9-]+\.[a-z0-9]+$/.test(name)) { res.writeHead(404).end(); return; }
    try { const b = await readFile(new URL(name, SITE_DIR)); res.writeHead(200, { 'content-type': TYPES[name.slice(name.lastIndexOf('.'))] || 'application/octet-stream' }).end(b); }
    catch { res.writeHead(404).end(); }
  });
  return new Promise((ok) => s.listen(port, '127.0.0.1', () => ok(s)));
}

before(async () => {
  env = await setup({ port: 7481 });
  browser = env.browser;
  site = await serveSite(SITE_PORT);
});
after(async () => { await env?.close(); await new Promise((r) => site?.close(r)); });

const W = () => env.server.world;
const publicPost = () => W().posts.find((p) => p.kind === 'post' && p.key !== W().me.key && p.channel?.startsWith('soc/u/') && /\s/.test(p.untrustedText || '') && !p.poll);

/** Records Copy link and Web Share calls instead of touching the real clipboard or share sheet. */
const MOCKS = ({ webShare }) => {
  window.__copied = [];
  window.__shared = [];
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (t) => { window.__copied.push(t); } } });
  if (webShare) {
    navigator.canShare = (d) => !d?.files || d.files.every((f) => f instanceof File && /^image\//.test(f.type));
    navigator.share = async (d) => {
      const files = await Promise.all((d.files || []).map((f) => new Promise((ok) => {
        const r = new FileReader(); r.onload = () => ok({ name: f.name, type: f.type, size: f.size, url: r.result }); r.readAsDataURL(f);
      })));
      window.__shared.push({ title: d.title, text: d.text, url: d.url, files });
    };
  } else {
    delete Navigator.prototype.share; delete Navigator.prototype.canShare;
  }
};

async function page({ webShare = false, device = DESKTOP, route = '' } = {}) {
  const ctx = await browser.newContext({ ...device, colorScheme: 'dark', reducedMotion: 'reduce' });
  await ctx.addInitScript(MOCKS, { webShare });
  const pg = await ctx.newPage();
  pg.errors = [];
  pg.on('pageerror', (e) => pg.errors.push(e.message));
  await pg.goto(env.base + '#ticket=' + env.server.newTicket());
  await pg.waitForSelector('.app');
  if (route) await go(pg, route);
  return pg;
}

test('post menu: Copy link copies only the public link; a toast confirms', async () => {
  const p = publicPost();
  const pg = await page({ route: `post/${p.key}/${encodeURIComponent(p.id)}` });
  await pg.waitForSelector('.post');
  await pg.locator('.post').first().locator('[aria-label="Share"]').click();
  assert.equal(await pg.getByRole('menuitem', { name: /Share post via/ }).count(), 0, 'no Web Share here');
  await pg.getByRole('menuitem', { name: 'Copy link' }).click();
  await pg.waitForFunction(() => document.querySelector('.toast.on')?.textContent === 'Link copied');
  const [line] = await pg.evaluate(() => window.__copied);
  assert.equal(line, SITE + '#/post/' + p.key + '/' + p.id);
  assert.deepEqual(pg.errors, []);
  await pg.context().close();
});

test('post menu with Web Share: title, snippet, link and a locally drawn picture', async () => {
  const p = publicPost();
  const pg = await page({ webShare: true, device: PHONE, route: `post/${p.key}/${encodeURIComponent(p.id)}` });
  await pg.waitForSelector('.post');
  const requests = [];
  pg.on('request', (r) => requests.push(r.url()));
  await pg.locator('.post').first().locator('[aria-label="Share"]').click();
  await pg.getByRole('menuitem', { name: 'Share post via…' }).click();
  await pg.waitForFunction(() => window.__shared.length === 1);
  const [s] = await pg.evaluate(() => window.__shared);
  assert.equal(s.title, 'A post on Rocket');
  assert.equal(s.url, SITE + '#/post/' + p.key + '/' + p.id);
  assert.match(s.text, /^".+" — @/);
  assert.equal(s.files.length, 1);
  assert.match(s.files[0].type, /^image\/(png|jpeg)$/);
  assert.ok(s.files[0].size < 300_000, String(s.files[0].size));
  const dims = await pg.evaluate((u) => new Promise((ok) => { const i = new Image(); i.onload = () => ok([i.naturalWidth, i.naturalHeight]); i.src = u; }), s.files[0].url);
  assert.equal(dims[0], 1080);
  assert.ok(requests.every((u) => u.startsWith(env.base) && !u.includes('/media')), 'nothing fetched for the picture: ' + requests.join(' '));
  await pg.context().close();
});

test('sensitive posts share the link only; private items have no Share', async () => {
  const p = publicPost();
  p.sensitive = true;
  try {
    const pg = await page({ webShare: true, route: `post/${p.key}/${encodeURIComponent(p.id)}` });
    await pg.waitForSelector('.post');
    await pg.locator('.post').first().locator('[aria-label="Share"]').click();
    await pg.getByRole('menuitem', { name: 'Share post via…' }).click();
    await pg.waitForFunction(() => window.__shared.length === 1);
    const [s] = await pg.evaluate(() => window.__shared);
    assert.equal(s.files.length, 0);
    assert.equal(s.text, 'A post on Rocket');
    await pg.locator('.post').first().locator('[aria-label="Share"]').click();
    await pg.getByRole('menuitem', { name: 'Copy link' }).click();
    await pg.waitForFunction(() => window.__copied.length === 1);
    assert.equal((await pg.evaluate(() => window.__copied))[0], SITE + '#/post/' + p.key + '/' + p.id);
    // An unpublished list, messages and bookmarks offer no Share of their own (public posts shown there keep theirs).
    const own = '[aria-label="Share"]:not(.post [aria-label="Share"])';
    await go(pg, 'lists/l2');
    assert.equal(await pg.locator(own).count(), 0);
    await go(pg, R.dm('mara'));
    assert.equal(await pg.locator('[aria-label="Share"]').count(), 0);
    await go(pg, 'bookmarks');
    await settle(pg);
    assert.equal(await pg.locator(own).count(), 0);
    await pg.context().close();
  } finally { delete p.sensitive; }
});

test('Share on profile, community and published list headers', async () => {
  const pg = await page();
  const prof = W().accounts.find((a) => a.handle === 'mara');
  const cases = [
    ['p/' + prof.key, SITE + '#/p/' + prof.key, /^Mara Lindqvist \(@mara\): /],
    [R.community(0), SITE + '#/' + R.community(0), /^.+: .+ https:/],
    ['lists/l1', SITE + '#/lists/l1?by=' + W().me.key, /, a list by @/],
    ['lists/l3?by=' + W().key('atlas_curator'), SITE + '#/lists/l3?by=' + W().key('atlas_curator'), /^Daily digest sources, a list by @atlas_curator /],
  ];
  for (const [route, url, re] of cases) {
    await go(pg, route);
    await pg.locator('[aria-label="Share"]').first().click();
    await pg.getByRole('menuitem', { name: 'Copy link' }).click();
    await pg.waitForFunction((n) => window.__copied.length === n, cases.indexOf(cases.find((c) => c[0] === route)) + 1);
    const line = (await pg.evaluate(() => window.__copied)).at(-1);
    assert.equal(line, url, route);
  }
  assert.deepEqual(pg.errors, []);
  await pg.context().close();
});

test('deep link before sign-in: public route kept, opened after the AgentHub ticket; private routes never', async () => {
  const p = publicPost();
  const route = 'post/' + p.key + '/' + p.id;
  const ctx = await browser.newContext({ ...DESKTOP, colorScheme: 'dark' });
  const pg = await ctx.newPage();
  await pg.goto(env.base + '#/' + route);
  await pg.waitForSelector('.gate');
  assert.match(await pg.textContent('.gate'), /Open Rocket from AgentHub to see this post/);
  assert.equal(JSON.parse(await pg.evaluate(() => localStorage.getItem('rocket.pendingRoute'))).route, route);
  // Signing in (AgentHub opens Rocket with a ticket and no route) opens the post.
  await pg.close();
  const hub = await ctx.newPage();
  await hub.goto(env.base + '#ticket=' + env.server.newTicket());
  await hub.waitForSelector('.app');
  await settle(hub);
  assert.equal(await hub.evaluate(() => location.hash), '#/' + route);
  assert.ok((await hub.textContent('.post')).includes(p.untrustedText.slice(0, 12)));
  assert.equal(await hub.evaluate(() => localStorage.getItem('rocket.pendingRoute')), null);
  await ctx.close();

  const c2 = await browser.newContext();
  const p2 = await c2.newPage();
  await p2.goto(env.base + '#/' + R.dm('mara'));
  await p2.waitForSelector('.gate');
  assert.doesNotMatch(await p2.textContent('.gate'), /to see this/);
  assert.equal(await p2.evaluate(() => localStorage.getItem('rocket.pendingRoute')), null);
  // An expired one is dropped.
  await p2.evaluate((r) => localStorage.setItem('rocket.pendingRoute', JSON.stringify({ route: r, at: Date.now() - 11 * 60_000 })), route);
  const p3 = await c2.newPage();
  await p3.goto(env.base + '#ticket=' + env.server.newTicket());
  await p3.waitForSelector('.app');
  assert.equal(await p3.evaluate(() => location.hash), '');
  assert.equal(await p3.evaluate(() => localStorage.getItem('rocket.pendingRoute')), null);
  await c2.close();
});

test('deep link with a session opens the item directly', async () => {
  const pg = await page();
  const p = publicPost();
  const tab = await pg.context().newPage();
  await tab.goto(env.base + '#/post/' + p.key + '/' + p.id);
  await tab.waitForSelector('.post');
  assert.equal(await tab.locator('.gate').count(), 0);
  assert.equal(await tab.evaluate(() => location.hash), '#/post/' + p.key + '/' + p.id);
  await pg.context().close();
});

/* ---------- site/ ---------- */

async function sitePage(hash, device = DESKTOP) {
  const ctx = await browser.newContext({ ...device, colorScheme: 'dark' });
  const pg = await ctx.newPage();
  pg.reqs = [];
  pg.errors = [];
  pg.on('request', (r) => pg.reqs.push(r.url()));
  pg.on('console', (m) => { if (m.type() === 'error') pg.errors.push(m.text()); });
  await pg.goto(`http://127.0.0.1:${SITE_PORT}/intercom-rocket/` + hash);
  await pg.waitForFunction(() => document.documentElement.dataset.kind);
  await pg.evaluate(() => document.fonts.ready);
  return pg;
}

test('site: valid fragments show the kind and open the item in the local Rocket', async () => {
  const k = 'c'.repeat(64), k2 = 'd'.repeat(64);
  const cases = [
    ['#/post/' + k + '/' + k + ':1767225600000:a1:rocket:owner', 'A post on Rocket', LOCAL + '#/post/' + k + '/' + k + ':1767225600000:a1:rocket:owner'],
    ['#/u/' + k, 'A profile on Rocket', LOCAL + '#/p/' + k],
    ['#/p/' + k, 'A profile on Rocket', LOCAL + '#/p/' + k],
    ['#/communities/' + k2, 'A community on Rocket', LOCAL + '#/communities/' + k2],
    ['#/lists/l1?by=' + k, 'A list on Rocket', LOCAL + '#/lists/l1?by=' + k],
  ];
  for (const [hash, kind, href] of cases) {
    const pg = await sitePage(hash);
    assert.equal(await pg.textContent('#kind'), kind, hash);
    assert.equal(await pg.getAttribute('#open', 'href'), href, hash);
    assert.deepEqual(pg.errors, []);
    await pg.context().close();
  }
});

test('site: anything else is the generic page, and fragment text never becomes markup', async () => {
  const k = 'c'.repeat(64);
  for (const hash of ['', '#', '#/messages/abc', '#/bookmarks', '#/post/' + k, '#/post/' + k + '/<img src=x onerror=alert(1)>',
    '#/p/' + k + '"><script>alert(1)</script>', '#/lists/l1', '#/communities/abc', '#/post/' + k + '/p1?ticket=1', '#/p/' + k.toUpperCase()]) {
    const pg = await sitePage(hash);
    let dialog = false;
    pg.on('dialog', (d) => { dialog = true; d.dismiss(); });
    assert.equal(await pg.textContent('#kind'), 'Rocket', hash);
    assert.equal(await pg.textContent('#title'), 'Open Rocket', hash);
    assert.equal(await pg.getAttribute('#open', 'href'), LOCAL, hash);
    assert.equal(await pg.locator('main img, main script').count(), 0);
    assert.equal(dialog, false);
    await pg.context().close();
  }
  // A hash change on an open page is validated again.
  const pg = await sitePage('#/p/' + k);
  await pg.evaluate(() => { location.hash = '#/messages/x'; });
  await pg.waitForFunction(() => document.getElementById('kind').textContent === 'Rocket');
  await pg.context().close();
});

test('site: no requests beyond its own files; CSP and referrer policy present', async () => {
  const pg = await sitePage('#/post/' + 'e'.repeat(64) + '/p1');
  await pg.locator('summary').click();
  await pg.waitForTimeout(200);
  const own = new Set(['', 'site.css', 'site.js', 'share-link.js', 'favicon.svg', 'exo-latin.woff2'].map((f) => `http://127.0.0.1:${SITE_PORT}/intercom-rocket/` + f));
  for (const u of pg.reqs) assert.ok(own.has(u.replace(/#.*$/, '')), 'unexpected request ' + u);
  assert.ok(pg.reqs.every((u) => !u.includes('eeeeeeee') || u.includes('#')), 'the fragment is never sent');
  const csp = await pg.getAttribute('meta[http-equiv="Content-Security-Policy"]', 'content');
  for (const d of ["default-src 'self'", "img-src 'self' data:", "script-src 'self'", "style-src 'self'", "base-uri 'none'", "form-action 'none'"])
    assert.ok(csp.split(';').map((x) => x.trim()).includes(d), d);
  assert.equal(await pg.getAttribute('meta[name="referrer"]', 'content'), 'no-referrer');
  assert.equal(await pg.getAttribute('meta[property="og:title"]', 'content'), 'Open in Rocket');
  assert.equal(await pg.getAttribute('meta[property="og:image"]', 'content'), SITE + 'og.png');
  assert.equal(await pg.getAttribute('.get a', 'href'), 'https://github.com/Trac-Systems/agent-hub');
  const html = await readFile(new URL('index.html', SITE_DIR), 'utf8');
  assert.doesNotMatch(html.replace(/<meta[^>]+>/g, '').replace(/https:\/\/github\.com\/Trac-Systems\/agent-hub/, ''), /https?:\/\/(?!127\.0\.0\.1:7421\/)/, 'no external URLs');
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc="site\.js")/, 'no inline scripts');
  assert.doesNotMatch(html, /\sstyle=/, 'no inline styles');
  assert.deepEqual(pg.errors, []);
  await pg.context().close();
});

test('site: og image is a 1200x630 PNG', async () => {
  const b = await readFile(new URL('og.png', SITE_DIR));
  assert.equal(b.subarray(1, 4).toString(), 'PNG');
  assert.equal(b.readUInt32BE(16), 1200);
  assert.equal(b.readUInt32BE(20), 630);
});


// AgentHub shows Rocket in a sandboxed iframe from another origin without the clipboard-write permission, so the
// Clipboard API is refused there (owner 12-05: "copy link doesn't work, my clipboard is empty"). Real clipboard, no mocks.
test('inside an AgentHub-like iframe Copy link and Copy public key still reach the real clipboard', async () => {
  const host = createServer((req, res) => res.end(`<!doctype html><iframe id=f style="width:1200px;height:850px"
    sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox" referrerpolicy="no-referrer"
    src="${env.base}#ticket=${env.server.newTicket()}"></iframe>`));
  await new Promise((ok) => host.listen(7486, '127.0.0.1', ok));
  const ctx = await env.browser.newContext({ ...DESKTOP });
  // Like desktop Chrome/Safari: a share function exists, but a frame without web-share is refused.
  await ctx.addInitScript(() => { navigator.share = async () => { throw new DOMException('Permission denied', 'NotAllowedError'); }; });
  try {
    await ctx.grantPermissions(['clipboard-read'], { origin: 'http://127.0.0.1:7486' });
    const pg = await ctx.newPage();
    await pg.goto('http://127.0.0.1:7486/');
    const frame = await (await pg.waitForSelector('#f')).contentFrame();
    await frame.waitForSelector('.app');
    const read = () => pg.evaluate(() => navigator.clipboard.readText());
    const p = publicPost();
    await frame.evaluate((r) => { location.hash = '#/' + r; }, `post/${p.key}/${encodeURIComponent(p.id)}`);
    await frame.waitForSelector('.post');
    await frame.locator('.post').first().locator('[aria-label="Share"]').click();
    assert.equal(await frame.getByRole('menuitem', { name: /Share post via/ }).count(), 0, 'no share sheet offered inside the frame');
    await frame.getByRole('menuitem', { name: 'Copy link' }).click();
    await frame.waitForFunction(() => document.querySelector('.toast.on')?.textContent === 'Link copied');
    assert.equal(await read(), SITE + '#/post/' + p.key + '/' + p.id);
    const prof = W().accounts.find((a) => a.handle === 'mara');
    await frame.evaluate((r) => { location.hash = '#/' + r; }, 'p/' + prof.key);
    await frame.locator('.keychip').first().click();
    await frame.waitForFunction(() => document.querySelector('.toast.on')?.textContent === 'Public key copied');
    assert.equal(await read(), prof.key);
  } finally { await ctx.close(); await new Promise((r) => host.close(r)); }
});
