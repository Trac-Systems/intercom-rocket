// Screenshots for Share and deep links: node e2e/share-shots.mjs <dir>
// Desktop + phone: the link page for a post, the share menus, the copied toast, the share picture, the sign-in gate.
import { createServer } from 'node:http';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { setup, go, settle, DESKTOP, PHONE } from './lib.mjs';

const out = process.argv[2] || 'shots-share';
await mkdir(out, { recursive: true });
const SITE_DIR = new URL('../../site/', import.meta.url);
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2' };
const site = createServer(async (req, res) => {
  const p = new URL(req.url, 'http://x').pathname.replace(/^\/intercom-rocket\//, '/');
  const name = p === '/' ? 'index.html' : p.slice(1);
  try { res.writeHead(200, { 'content-type': TYPES[name.slice(name.lastIndexOf('.'))] }).end(await readFile(new URL(name, SITE_DIR))); } catch { res.writeHead(404).end(); }
});
await new Promise((ok) => site.listen(7483, '127.0.0.1', ok));
const env = await setup({ port: 7484 });
const W = env.server.world;
const post = W.posts.find((p) => p.kind === 'post' && p.key !== W.me.key && p.channel?.startsWith('soc/u/') && (p.untrustedText || '').length > 120 && !p.poll && !p.card && !p.media);

const MOCKS = () => {
  window.__shared = [];
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => {} } });
  navigator.canShare = () => true;
  navigator.share = async (d) => {
    const files = await Promise.all((d.files || []).map((f) => new Promise((ok) => { const r = new FileReader(); r.onload = () => ok(r.result); r.readAsDataURL(f); })));
    window.__shared.push({ ...d, files });
  };
};
const ctxOf = async (device, webShare) => {
  const ctx = await env.browser.newContext({ ...device, colorScheme: 'dark', reducedMotion: 'reduce' });
  if (webShare) await ctx.addInitScript(MOCKS);
  else await ctx.addInitScript(() => { Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => {} } }); delete Navigator.prototype.share; });
  return ctx;
};
const signedIn = async (ctx, route) => {
  const pg = await ctx.newPage();
  await pg.goto(env.base + '#ticket=' + env.server.newTicket());
  await pg.waitForSelector('.app');
  await go(pg, route);
  return pg;
};
const shot = (pg, name) => pg.screenshot({ path: `${out}/${name}.png` });

for (const [dev, device] of [['desktop', DESKTOP], ['phone', PHONE]]) {
  const webShare = dev === 'phone';
  // Link page for a post, and the install steps.
  let ctx = await ctxOf(device, false);
  let pg = await ctx.newPage();
  await pg.goto(`http://127.0.0.1:7483/intercom-rocket/#/post/${post.key}/${post.id}`);
  await pg.evaluate(() => document.fonts.ready);
  await shot(pg, `site-post-${dev}`);
  await pg.locator('summary').click();
  await shot(pg, `site-post-install-${dev}`);
  await pg.goto('http://127.0.0.1:7483/intercom-rocket/#/messages/x');
  await pg.reload();
  await pg.evaluate(() => document.fonts.ready);
  await shot(pg, `site-generic-${dev}`);
  await ctx.close();

  // Post menu, then the copied toast.
  ctx = await ctxOf(device, webShare);
  pg = await signedIn(ctx, `post/${post.key}/${encodeURIComponent(post.id)}`);
  await pg.waitForSelector('.post');
  await pg.locator('.post').first().locator('[aria-label="Share"]').click();
  await pg.waitForTimeout(150);
  await shot(pg, `share-menu-post-${dev}`);
  await pg.getByRole('menuitem', { name: 'Copy link' }).click();
  await pg.waitForSelector('.toast.on');
  await pg.waitForTimeout(200);
  await shot(pg, `copied-toast-${dev}`);
  if (webShare) {
    await pg.waitForTimeout(3500);
    await pg.locator('.post').first().locator('[aria-label="Share"]').click();
    await pg.getByRole('menuitem', { name: 'Share post via…' }).click();
    await pg.waitForFunction(() => window.__shared.length === 1);
    const [s] = await pg.evaluate(() => window.__shared);
    const [, type, b64] = /^data:image\/(\w+);base64,(.*)$/.exec(s.files[0]);
    await writeFile(`${out}/share-image.${type === 'jpeg' ? 'jpg' : 'png'}`, Buffer.from(b64, 'base64'));
    await writeFile(`${out}/share-data.json`, JSON.stringify({ title: s.title, text: s.text, url: s.url, file: { type: 'image/' + type, bytes: Buffer.from(b64, 'base64').length } }, null, 2));
  }
  // Profile and list share menus (after the toast is gone).
  await pg.waitForSelector('.toast.on', { state: 'detached' }).catch(() => {});
  await pg.waitForFunction(() => !document.querySelector('.toast.on'));
  await go(pg, 'p/' + W.key('mara'));
  await pg.locator('[aria-label="Share"]').first().click();
  await pg.waitForTimeout(150);
  await shot(pg, `share-menu-profile-${dev}`);
  await pg.keyboard.press('Escape');
  await go(pg, 'lists/l1');
  await pg.locator('[aria-label="Share"]').first().click();
  await pg.waitForTimeout(150);
  await shot(pg, `share-menu-list-${dev}`);
  await ctx.close();

  // Deep link before sign-in.
  ctx = await ctxOf(device, false);
  pg = await ctx.newPage();
  await pg.goto(env.base + `#/post/${post.key}/${post.id}`);
  await pg.waitForSelector('.gate');
  await pg.evaluate(() => document.fonts.ready);
  await shot(pg, `gate-deep-link-${dev}`);
  await ctx.close();
}
await env.close();
site.close();
console.log('shots in', out);
