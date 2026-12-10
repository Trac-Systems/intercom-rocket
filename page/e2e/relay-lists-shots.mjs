// Relay lists with large fixtures (ROCKET_DEV_MANY=1: 400 chat comments; fake engine with 60 sound inputs and
// cameras; 40 speak requests): the comments panel, the People requests tab, the sound input menus and the device
// selects each show one bounded page. Prints counts; dark desktop (1440) and phone (390) shots to LISTS_SHOTS.
process.env.ROCKET_DEV_MANY = '1';
const { chromium } = await import('playwright-core');
const { startServer } = await import('../dev/server.mjs');
const { SHELL, go, settle, DESKTOP, PHONE } = await import('./lib.mjs');
const { mkdirSync } = await import('node:fs');
const out = process.env.LISTS_SHOTS || 'e2e/shots';
const only = process.env.LISTS_ONLY ? process.env.LISTS_ONLY.split(',') : null;
mkdirSync(out, { recursive: true });
const hard = setTimeout(() => { console.error('relay-lists-shots: hard timeout'); process.exit(2); }, 300_000);

const click = (l) => l.evaluate((b) => b.click());
async function join(pg, id) {
  await go(pg, 'relay/' + id);
  await click(pg.locator('.rcard .btn.primary').first());
  await pg.waitForSelector('.room-d[open] .room-bar', { timeout: 5000 });
  await pg.waitForTimeout(600);
}
async function startOwn(pg, env, kind = 'voice') {
  await go(pg, '');
  await pg.evaluate(() => localStorage.setItem('rocket.relayRecOk', '[]'));
  const inline = pg.locator('main .composer [aria-label="Start a Relay"]');
  if (await inline.isVisible()) await inline.click();
  else { await click(pg.locator('.fab')); await pg.locator('dialog[open] [aria-label="Start a Relay"]').click(); }
  await pg.waitForSelector('dialog[open] #rs-title');
  await pg.fill('#rs-title', 'Bounded lists check');
  if (kind === 'video') await pg.getByRole('radio', { name: 'Video' }).click();
  await click(pg.locator('dialog[open] button[type=submit]'));
  await pg.waitForSelector('.room-d[open] .room-bar', { timeout: 5000 });
  await pg.waitForTimeout(400);
  const w = env.server.world;
  return [...w.relays.values()].find((r) => r.host === w.me.key && r.state === 'live').id;
}
const fake = (pg, cfg) => pg.evaluate((c) => localStorage.setItem('rocket.relayFake', JSON.stringify(c)), cfg);
const HANDLES = ['kofi', 'sam_r', 'aiko', 'noor', 'tomas', 'felix', 'priya', 'lin_wei', 'jonas_k', 'elena', 'hugo', 'yara', 'ines', 'mara', 'quill', 'vesper', 'pinewood', 'sable', 'harbor_ops', 'atlas_curator'];

const VIEWS = {
  comments: async (pg, env) => {
    await join(pg, env.ids.voice);
    await click(pg.getByRole('button', { name: 'Comments', exact: true }));
    await pg.waitForSelector('.crow2');
    await pg.waitForTimeout(300);
    return { rows: await pg.locator('.rcom-list .crow2').count(), kept: await pg.evaluate(() => 0) };
  },
  'comments-earlier': async (pg, env) => {
    await join(pg, env.ids.voice);
    await click(pg.getByRole('button', { name: 'Comments', exact: true }));
    await pg.waitForSelector('.crow2');
    const seen = [];
    for (let i = 0; i < 6; i++) {
      await click(pg.getByRole('button', { name: 'Earlier comments' }));
      await pg.waitForTimeout(300);
      seen.push(await pg.locator('.rcom-list .crow2').count());
    }
    await pg.locator('.rcom-list').evaluate((el) => { el.scrollTop = 0; });
    return { rowsPerPage: seen, first: await pg.locator('.rcom-list .crow2 .ctext').first().textContent() };
  },
  requests: async (pg, env) => {
    const id = await startOwn(pg, env);
    for (const h of HANDLES) env.server.relayDev.request(id, h);
    await pg.waitForSelector('.reqbar');
    await click(pg.locator('.reqbar'));
    await pg.waitForSelector('.relay-people[open] .prow');
    await pg.waitForTimeout(300);
    return { rows: await pg.locator('.relay-people[open] .prow').count(), range: await pg.locator('.relay-people[open] .pager .muted').first().textContent().catch(() => '') };
  },
  invite: async (pg, env) => {
    await startOwn(pg, env);
    await click(pg.getByRole('button', { name: 'People', exact: true }).first());
    await pg.waitForSelector('.relay-people[open]');
    await click(pg.locator('.relay-people[open]').getByRole('button', { name: 'Invite' }));
    for (const h of HANDLES.slice(0, 16)) {
      await pg.fill('#rs-inv', h);
      await click(pg.locator('.inv-hits [role=option]').first());
    }
    await pg.waitForTimeout(200);
    return { chips: await pg.locator('.inv-box .chip').count(), range: await pg.locator('.inv-box .pager .muted').first().textContent().catch(() => '') };
  },
  'share-menu': async (pg, env) => {
    await fake(pg, { devices: 60 });
    await startOwn(pg, env);
    await click(pg.locator('.room-bar .rb.share'));
    await pg.waitForSelector('.pop .menu');
    await pg.waitForTimeout(300);
    return { items: await pg.locator('.pop .menu [role=menuitem]').count() };
  },
  'share-menu-search': async (pg, env) => {
    await fake(pg, { devices: 60 });
    await startOwn(pg, env);
    await click(pg.locator('.room-bar .rb.share'));
    await pg.waitForSelector('.pop .menu');
    await pg.getByRole('searchbox', { name: 'Search sound inputs' }).fill('input 4');
    await pg.waitForTimeout(300);
    return { items: await pg.locator('.pop .menu [role=menuitem]').count() };
  },
  'add-sound-menu': async (pg, env) => {
    await fake(pg, { devices: 60 });
    await startOwn(pg, env, 'video');
    await click(pg.locator('.room-bar .rb.share'));
    await pg.getByRole('menuitem', { name: 'Screen, window or tab' }).click();
    await pg.waitForSelector('.share-stage');
    await click(pg.getByRole('button', { name: 'Add sound' }));
    await pg.waitForSelector('.pop .menu');
    await pg.waitForTimeout(300);
    return { items: await pg.locator('.pop .menu [role=menuitemradio]').count() };
  },
  'device-settings': async (pg) => {
    await fake(pg, { devices: 60 });
    await go(pg, 'settings/relays');
    await pg.waitForSelector('#rs-mic');
    return { micOptions: await pg.locator('#rs-mic option').count(), camOptions: await pg.locator('#rs-cam option').count() };
  },
};

const browser = await chromium.launch({ executablePath: SHELL, args: ['--mute-audio'] });
try {
  for (const [dev, device] of [['desktop', DESKTOP], ['phone', PHONE]]) {
    for (const [name, fn] of Object.entries(VIEWS)) {
      if (only && !only.includes(name)) continue;
      const server = await startServer({ port: 0 });
      const env = { server, ids: server.relayDev.ids };
      const context = await browser.newContext({ ...device, colorScheme: 'dark', reducedMotion: 'reduce' });
      const pg = await context.newPage();
      const errs = [];
      pg.on('pageerror', (e) => errs.push(e.message));
      await pg.goto(`http://127.0.0.1:${server.port}/#ticket=${server.newTicket()}`);
      await pg.waitForSelector('.app');
      await settle(pg);
      let counts = {};
      try { counts = await fn(pg, env); } catch (e) { counts = { failed: e.message.split('\n')[0] }; }
      await pg.screenshot({ path: `${out}/relay-${name}-${dev}.png` });
      console.log(dev, name, JSON.stringify({ ...counts, dom: await pg.evaluate(() => document.querySelectorAll('*').length), errors: errs }));
      await context.close();
      await server.close();
    }
  }
} finally { await browser.close(); clearTimeout(hard); }
