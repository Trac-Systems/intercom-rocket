// Relays: reactions (picker, rising from a listener and from "+N", a frame sequence of one rise), comment reactions,
// the host's tip chip and popover, Settings → Relays tips. Desktop + phone, dark + light.
// node e2e/relay-react-shots.mjs [outDir] [filter]
import { mkdirSync } from 'node:fs';
import { chromium } from 'playwright-core';
import { startServer } from '../dev/server.mjs';
import { SHELL, go, settle, DESKTOP, PHONE } from './lib.mjs';

const OUT = process.argv[2] || '/Applications/MAMP/htdocs/operationmayhem/.local/briefs/1210-relay138/shots';
const ONLY = process.argv[3] ? new RegExp(process.argv[3]) : null;
mkdirSync(OUT, { recursive: true });

async function join(pg, id) {
  await go(pg, 'relay/' + id);
  await pg.locator('.rcard .btn.primary').first().click();
  await pg.waitForSelector('.room-d[open] .room-bar', { timeout: 5000 });
  await pg.waitForTimeout(700);
}
/** Bursts stay until the shot is taken (the store removes them after 1.6 s), frozen at `ms` into the rise. */
const holdBursts = (pg) => pg.evaluate(() => { const st = window.setTimeout; window.setTimeout = (f, ms, ...a) => st(f, ms === 1600 ? 600000 : ms, ...a); });
const freeze = (pg, ms) => pg.evaluate((t) => {
  for (const a of document.getAnimations()) if (a.effect?.target?.closest?.('.burst')) { a.pause(); a.currentTime = Math.min(t, a.effect.getComputedTiming().endTime - 1); }
}, ms);
async function listenersInView(pg) {
  await pg.locator('.lsn').evaluate((el) => el.scrollIntoView({ block: 'end' }));
  await pg.waitForTimeout(150);
}
/** A listener shown in the row (not me) and one hidden behind "+N". */
async function pickListeners(pg, env) {
  const shown = await pg.locator('.lsn-i[data-rk]').evaluateAll((els) => els.map((e) => e.dataset.rk));
  const w = env.server.world, r = w.relays.get(env.ids.voice);
  return { shown: shown.find((k) => k !== w.me.key), hidden: r.listeners.find((k) => !shown.includes(k)) };
}
async function rise(pg, env, key, emoji, ms) {
  await holdBursts(pg);
  env.server.relayDev.react(env.ids.voice, key, emoji);
  await pg.waitForSelector(`.burst[data-who="${key}"] .remoji`);
  await pg.waitForFunction(() => [...document.querySelectorAll('.burst img')].every((i) => i.complete));
  await freeze(pg, ms);
}

/** [name, fn(pg, env, ctx)]; a function may take extra shots itself through ctx.shot(name, opts). */
const SURFACES = [
  ['react-picker', async (pg, env) => { await join(pg, env.ids.voice); await pg.getByRole('button', { name: 'React' }).click(); await pg.waitForSelector('.react-pop');
    await pg.locator('.react-pop button').nth(3).hover(); await pg.waitForTimeout(250); }],
  ['react-listener-rising', async (pg, env) => { await join(pg, env.ids.voice); await listenersInView(pg);
    const { shown } = await pickListeners(pg, env); await rise(pg, env, shown, '💜', 300); }],
  ['react-from-more', async (pg, env) => { await join(pg, env.ids.voice); await listenersInView(pg);
    const { hidden } = await pickListeners(pg, env); await rise(pg, env, hidden, '🔥', 300); }],
  ['react-sequence', async (pg, env, ctx) => {
    await join(pg, env.ids.voice); await listenersInView(pg);
    const { shown } = await pickListeners(pg, env);
    await rise(pg, env, shown, '👍', 0);
    const av = await pg.locator(`.lsn-i[data-rk="${shown}"]`).boundingBox();
    const clip = { x: Math.max(0, av.x + av.width / 2 - 110), y: Math.max(0, av.y - 190), width: 220, height: 260 };
    for (const t of [200, 400, 600, 800]) { await freeze(pg, t); await ctx.shot(`react-sequence-${t}ms`, { clip }); }
    return 'done';
  }],
  ['comment-reactions', async (pg, env) => { await join(pg, env.ids.voice); await pg.getByRole('button', { name: 'Comments', exact: true }).click();
    await pg.waitForSelector('.c-rx'); await pg.waitForTimeout(300);
    const row = pg.locator('.rcom-list .crow2', { hasText: 'What happens to a leaf' }); await row.scrollIntoViewIfNeeded(); await row.hover(); }],
  ['comment-react-picker', async (pg, env) => { await join(pg, env.ids.voice); await pg.getByRole('button', { name: 'Comments', exact: true }).click();
    await pg.waitForSelector('.c-rx');
    const row = pg.locator('.rcom-list .crow2', { hasText: 'What happens to a leaf' }); await row.scrollIntoViewIfNeeded(); await row.hover();
    await row.getByRole('button', { name: 'React to this comment' }).click(); await pg.waitForSelector('.react-pop'); await pg.waitForTimeout(250); }],
  ['tip-chip-voice', async (pg, env) => { await join(pg, env.ids.voice); }],
  ['tip-chip-video', async (pg, env) => { await join(pg, env.ids.video); await pg.waitForTimeout(500); }],
  ['tip-popover', async (pg, env) => { await join(pg, env.ids.voice); await pg.locator('.room-d .tip-chip').first().click(); await pg.waitForSelector('.tip-qr'); await pg.waitForTimeout(200); }],
  ['settings-tips-empty', async (pg) => { await go(pg, 'settings/relays'); await pg.locator('.tip-set').scrollIntoViewIfNeeded(); await pg.waitForTimeout(200); }],
  ['settings-tips-filled', async (pg, env) => { await go(pg, 'settings/relays');
    await pg.fill('#rs-tip', env.server.world.relayTips.values().next().value.address); await pg.getByRole('radio', { name: 'Buy me a coffee' }).click();
    await pg.getByRole('button', { name: 'Save', exact: true }).click(); await pg.waitForSelector('.tip-set >> text=Remove');
    await pg.locator('.tip-set').scrollIntoViewIfNeeded(); await pg.waitForTimeout(200); }],
  ['settings-tips-invalid', async (pg) => { await go(pg, 'settings/relays'); await pg.fill('#rs-tip', 'trac1notanaddress'); await pg.getByRole('radio', { name: 'Support the show' }).click();
    await pg.getByRole('button', { name: 'Save', exact: true }).click(); await pg.waitForSelector('#rs-tip-err'); await pg.locator('.tip-set').scrollIntoViewIfNeeded(); await pg.waitForTimeout(200); }],
];

const browser = await chromium.launch({ executablePath: SHELL, args: ['--mute-audio'] });
let n = 0;
for (const theme of ['dark', 'light']) {
  for (const [dev, device] of [['desktop', DESKTOP], ['phone', PHONE]]) {
    for (const [name, fn] of SURFACES) {
      if (ONLY && !ONLY.test(name)) continue;
      const server = await startServer({ port: 0 });
      const env = { server, ids: server.relayDev.ids };
      const context = await browser.newContext({ ...device, colorScheme: theme, reducedMotion: 'no-preference', timezoneId: 'America/Los_Angeles', locale: 'en-US' });
      const pg = await context.newPage();
      const errs = [];
      pg.on('pageerror', (e) => errs.push(e.message));
      await pg.goto(`http://127.0.0.1:${server.port}/#ticket=${server.newTicket()}`);
      await pg.waitForSelector('.app');
      await settle(pg);
      const ctx = { shot: async (nm, o = {}) => { await pg.screenshot({ path: `${OUT}/${nm}-${dev}-${theme}.png`, ...o }); n++; } };
      let done;
      try { done = await fn(pg, env, ctx); } catch (e) { console.error(`${name} ${theme} ${dev}: ${e.message.split('\n')[0]}`); }
      if (done !== 'done') { await pg.evaluate(() => document.fonts.ready); await ctx.shot(name); }
      if (errs.length) console.error(name, errs);
      await context.close();
      await server.close();
    }
  }
}
await browser.close();
console.log(`${n} shots in ${OUT}`);
