// Walk every surface of the page served by a REAL Rocket daemon (see dev/live.mjs) in chrome-headless-shell.
// Reports console errors and failed API calls; optional screenshots. node e2e/live.mjs <runDir> [node=a] [outDir]
import { chromium } from 'playwright-core';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { client } from '../../src/client.js';
import { SHELL, DESKTOP, PHONE, settle } from './lib.mjs';

const [run, node = 'a', out] = process.argv.slice(2);
const owner = client(join(run, node), { kind: 'owner' });
const tool = (op, args = {}) => owner('POST', 'tools/' + op, args);
const me = (await tool('profile')).profile;
const latest = (await tool('feed_read', { scope: 'latest', limit: 20 })).posts;
const other = latest.find((p) => !p.own);
const conv = (await tool('dm_conversations', {})).conversations[0];
const list = (await tool('lists', {})).items[0];
const comm = (await tool('communities', {})).items[0];
const routes = ['', 'explore', 'explore?q=relay', 'notifications', 'messages', conv && 'messages/' + conv.id, 'bookmarks', 'lists',
  list && 'lists/' + list.id, 'communities', comm && 'communities/' + comm.id, 'agent', 'me', other && 'p/' + other.key,
  other && `post/${other.key}/${encodeURIComponent(other.id)}`, 'settings/agents', 'settings/feed', 'settings/profile', 'settings/display'].filter((x) => x != null);

const browser = await chromium.launch({ executablePath: SHELL });
let bad = 0;
for (const [dev, device] of [['desktop', DESKTOP], ['phone', PHONE]]) {
  for (const theme of out ? ['dark', 'light'] : ['dark']) {
    const ctx = await browser.newContext({ ...device, colorScheme: theme, reducedMotion: 'reduce' });
    const pg = await ctx.newPage();
    const errs = [];
    pg.on('pageerror', (e) => errs.push('pageerror ' + e.message));
    pg.on('console', (m) => { if (m.type() === 'error') errs.push('console ' + m.text()); });
    pg.on('response', async (r) => { if (r.url().includes('/api/v1/') && r.status() >= 400) errs.push(`${r.status()} ${r.url().replace(/^.*\/api\/v1/, '')} ${(await r.text().catch(() => '')).slice(0, 160)} ${r.request().postData()?.slice(0, 200) || ''}`); });
    const { url } = await owner('POST', 'ticket', {});
    await pg.goto(url);
    await pg.waitForSelector('.app', { timeout: 10000 });
    for (const r of routes) {
      const n = errs.length;
      await pg.evaluate((h) => { location.hash = '#/' + h; }, r);
      await settle(pg);
      await pg.waitForTimeout(400);
      const overflow = await pg.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1);
      if (overflow) errs.push('horizontal overflow');
      if (out) { mkdirSync(out, { recursive: true }); await pg.screenshot({ path: join(out, `${(r || 'home').replace(/[/?=]/g, '_').slice(0, 40)}--${dev}--${theme}.png`) }); }
      for (const e of errs.slice(n)) { bad++; console.log(`[${dev} ${theme}] #/${r}: ${e}`); }
    }
    await ctx.close();
  }
}
await browser.close();
console.log(bad ? `${bad} problems` : 'clean');
process.exitCode = bad ? 1 : 0;
