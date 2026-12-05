// The page against Rocket's real HTTP server (src/server.js): real static serving, CSP, ticket → session cookie,
// SSE and argument schemas. Tool results come from the fixture world through a stub service, so no network runs.
// Skips when src/server.js is not there yet.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { SHELL, DESKTOP, PHONE, settle, R } from './lib.mjs';
import { createWorld } from '../dev/fixtures.mjs';
import { makeTools } from '../dev/server.mjs';
import { addRelays } from '../dev/relays.mjs';

const SERVER = new URL('../../src/server.js', import.meta.url);
const skip = !existsSync(SERVER) && 'src/server.js not present';
const CARDS_SERVED = !skip && /api\\?\/v1\\?\/\(?[a-z|]*cards/.test(readFileSync(SERVER, 'utf8'));

let srv, browser, dataDir, base, world;
before(async () => {
  if (skip) return;
  const { serve } = await import(SERVER);
  world = createWorld();
  const service = new EventEmitter();
  const sql = () => ({ get: () => undefined, all: () => [], run: () => ({ changes: 0 }) });
  Object.assign(service, {
    sql, store: { transaction: (fn) => fn() }, log: (e) => console.error('service:', e),
    permit: () => {}, changed: (...a) => service.emit('change', a.flat()),
    status: () => ({ running: true, key: world.me.key, network: { peers: 23 } }),
    avatar: (h) => (world.avatars.get(h) ? { type: 'image/png', bytes: world.avatars.get(h) } : null),
    // Link-card pictures (RKUI3), for a src/server.js that serves /api/v1/cards/<hash> like banners.
    cardImage: async (h) => (world.cardImages.get(h) ? { type: 'image/png', bytes: world.cardImages.get(h) } : null),
  });
  service.handlers = makeTools(world, (...areas) => service.emit('change', areas));
  // The real server lists the Relay tools; answer them from the fixture Relay world.
  Object.assign(service.handlers, addRelays(world, (...areas) => service.emit('change', areas)).tools);
  dataDir = mkdtempSync(join(tmpdir(), 'rocket-page-'));
  srv = await serve(service, { port: 59960, dataDir });
  base = `http://127.0.0.1:${srv.port}/`;
  browser = await chromium.launch({ executablePath: SHELL });
});
after(async () => { await browser?.close(); await srv?.close(); if (dataDir) rmSync(dataDir, { recursive: true, force: true }); });

async function ticketUrl() {
  // The owner token is this test server's own throwaway credential; it is never printed.
  const token = readFileSync(join(dataDir, 'owner-token'), 'utf8').trim();
  const r = await fetch(base + 'api/v1/ticket', { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(r.status, 200);
  return (await r.json()).data.url;
}

async function openPage(device = DESKTOP) {
  const ctx = await browser.newContext({ ...device, reducedMotion: 'reduce' });
  const pg = await ctx.newPage();
  const problems = [];
  pg.on('pageerror', (e) => problems.push('pageerror: ' + e.message));
  pg.on('console', (m) => { if (m.type() === 'error' && !/404 \(Not Found\)/.test(m.text())) problems.push('console: ' + m.text()); });
  pg.on('response', async (r) => {
    const u = new URL(r.url());
    // Until src/server.js serves link-card pictures the page shows the compact card instead (LinkCard onError).
    if (r.status() === 404 && u.pathname.startsWith('/api/v1/cards/') && !CARDS_SERVED) return;
    if (r.status() >= 400 && u.pathname.startsWith('/api/v1/')) {
      let body = ''; try { body = JSON.stringify((await r.json()).error); } catch { /* */ }
      problems.push(`${r.status()} ${u.pathname} ${body}`);
    }
    if (r.status() >= 400 && !u.pathname.startsWith('/api/')) problems.push(`${r.status()} static ${u.pathname}`);
  });
  await pg.goto(await ticketUrl());
  await pg.waitForSelector('.app .post');
  return { pg, ctx, problems };
}

const ROUTES = ['', 'explore', 'explore?q=relay', 'notifications', 'messages', R.dm('ledger_lens'), R.group, 'bookmarks', 'lists', 'lists/l1',
  'communities', R.community(0), 'agent', 'p/@relay_scout', 'me', 'settings/agents', 'settings/feed', 'settings/profile', 'settings/display'];

test('every surface loads through the real server without errors', { skip }, async () => {
  for (const device of [DESKTOP, PHONE]) {
    const { pg, ctx, problems } = await openPage(device);
    assert.ok(!pg.url().includes('ticket='));
    for (const tab of ['Following', 'Latest', 'For you']) { await pg.getByRole('tab', { name: tab }).click(); await settle(pg); }
    const first = await pg.locator('.post a.tm').first().getAttribute('href');
    for (const r of [...ROUTES, first.slice(2)]) { await pg.evaluate((x) => { location.hash = '#/' + x; }, r); await settle(pg); }
    assert.deepEqual(problems, []);
    await ctx.close();
  }
});

test('actions pass the real argument schemas', { skip }, async () => {
  const { pg, ctx, problems } = await openPage();
  await pg.keyboard.press('n');
  await pg.locator('dialog[open] textarea').fill('Through the real server #rocket');
  await pg.locator('dialog[open] [aria-label="Add poll"]').click();
  await pg.getByLabel('Choice 1').fill('Yes');
  await pg.getByLabel('Choice 2').fill('No');
  await pg.locator('dialog[open] button.primary').click();
  await pg.waitForSelector('dialog[open]', { state: 'detached' });
  // A ranked post: my poll from above leads For You without a ranking.
  const p = pg.locator('.post').filter({ has: pg.locator('.act.lk[aria-pressed="false"]') }).filter({ has: pg.locator('.why-b') }).first();
  await p.locator('.act.lk').click();
  await pg.waitForFunction(() => document.querySelector('.post .act.lk[aria-pressed="true"]'));
  await p.locator('.act.lk').click(); // unlike
  await p.locator('.act.rp').click(); await pg.getByRole('menuitem', { name: 'Repost' }).click(); await settle(pg);
  await p.locator('.act.rp').click(); await pg.getByRole('menuitem', { name: 'Undo repost' }).click(); await settle(pg);
  await p.locator('.act.bm').click();
  await p.locator('.why-b').click();
  await pg.waitForSelector('.why');
  await pg.keyboard.press('Escape');
  await pg.evaluate((r) => { location.hash = '#/' + r; }, R.dm('mara')); await settle(pg);
  await pg.fill('#dm-in', 'Hello through src/server.js');
  await pg.keyboard.press('Enter');
  await pg.waitForFunction(() => [...document.querySelectorAll('.bub-row.mine')].some((r) => r.textContent.includes('Hello through')));
  await pg.evaluate(() => { location.hash = '#/settings/agents'; }); await settle(pg);
  await pg.getByRole('switch', { name: 'claude-code Messages' }).click();
  await pg.evaluate(() => { location.hash = '#/settings/feed'; }); await settle(pg);
  await pg.fill('#mw', 'moon'); await pg.getByRole('button', { name: 'Mute', exact: true }).click();
  await pg.locator('#w-like').fill('1.5'); await pg.getByRole('button', { name: 'Save' }).click();
  await pg.fill('#ts', '@mara'); await pg.getByRole('button', { name: 'Trust', exact: true }).click();
  await pg.waitForFunction(() => document.querySelectorAll('.setrow.seed').length === 4);
  // Notes, reports and mute lists through the real schemas.
  const [k] = [...world.notes.keys()];
  const [nk, nid] = k.split('/');
  await pg.evaluate((r) => { location.hash = '#/' + r; }, `post/${nk}/${nid}`); await settle(pg);
  await pg.locator('.notes .cxn').filter({ hasNot: pg.locator('.badge.good') }).first().getByRole('button', { name: /No/ }).click();
  await pg.getByRole('button', { name: 'Add note' }).click();
  await pg.fill('#note-ta', 'Checked against the venue report.');
  await pg.locator('dialog[open] button.primary').click();
  await pg.waitForSelector('dialog[open]', { state: 'detached' });
  await pg.waitForFunction(() => ![...document.querySelectorAll('.notes button')].some((b) => b.textContent === 'Add note')); await settle(pg);
  await pg.locator('#focus .post').getByRole('button', { name: 'More' }).click();
  await pg.getByRole('menuitem', { name: 'Report' }).click();
  await pg.locator('dialog[open]').getByRole('button', { name: 'Report' }).click();
  await pg.evaluate(() => { location.hash = '#/p/@mint_sentinel'; }); await settle(pg);
  await pg.getByRole('tab', { name: 'Lists' }).click(); await settle(pg);
  await pg.getByRole('button', { name: 'Subscribe', exact: true }).click();
  await pg.evaluate(() => { location.hash = '#/lists'; }); await settle(pg);
  await pg.getByRole('button', { name: 'New list' }).click();
  await pg.getByRole('radio', { name: 'Mute list' }).click();
  await pg.locator('dialog[open] .field input').first().fill('Price spam');
  await pg.locator('dialog[open] button.primary').click();
  await pg.waitForSelector('dialog[open]', { state: 'detached' });
  // Agent activity: paging cursor and message text.
  await pg.evaluate(() => { location.hash = '#/agent'; }); await settle(pg);
  await pg.evaluate(() => scrollTo(0, document.body.scrollHeight)); await settle(pg);
  await pg.getByRole('tab', { name: 'Messages' }).click(); await settle(pg);
  await pg.getByRole('switch', { name: 'Show message text' }).click(); await settle(pg);
  // Profile report read-back and withdraw.
  await pg.evaluate(() => { location.hash = '#/p/@orbit_quant'; }); await settle(pg);
  await pg.locator('.prof-top').getByRole('button', { name: 'More' }).click();
  await pg.getByRole('menuitem', { name: 'Report account' }).click();
  await pg.locator('dialog[open]').getByRole('button', { name: 'Report' }).click(); await settle(pg);
  await pg.locator('.prof-top').getByRole('button', { name: 'More' }).click();
  await pg.getByRole('menuitem', { name: 'Withdraw report' }).click();
  await pg.waitForTimeout(400);
  assert.deepEqual(problems, []);
  await ctx.close();
});
