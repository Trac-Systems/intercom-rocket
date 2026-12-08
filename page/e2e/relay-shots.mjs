// Relays: desktop + phone, dark + light screenshots of every Relay surface. node e2e/relay-shots.mjs [outDir] [filter]
// Fixture server + fake media engine; a fresh server per theme/device so each set starts from the same world.
import { mkdirSync } from 'node:fs';
import { chromium } from 'playwright-core';
import { startServer } from '../dev/server.mjs';
import { SHELL, go, settle, DESKTOP, PHONE } from './lib.mjs';

const OUT = process.argv[2] || '/Applications/MAMP/htdocs/operationmayhem/.local/relays-1205/shots-O1';
const ONLY = process.argv[3] ? new RegExp(process.argv[3]) : null;
mkdirSync(OUT, { recursive: true });

const recOk = (pg, id) => pg.evaluate((x) => localStorage.setItem('rocket.relayRecOk', JSON.stringify([x])), id);
const fake = (pg, cfg) => pg.evaluate((c) => localStorage.setItem('rocket.relayFake', JSON.stringify(c)), cfg);
async function join(pg, id) {
  await go(pg, 'relay/' + id);
  await pg.locator('.rcard .btn.primary').first().click();
  await pg.waitForSelector('.room-d[open] .room-bar', { timeout: 5000 });
  await pg.waitForTimeout(700);
}
async function asSpeaker(pg, env, id) {
  await join(pg, id);
  await pg.getByRole('button', { name: 'Request to speak' }).click();
  await pg.waitForTimeout(300);
  env.server.relayDev.accept(id);
  await pg.waitForSelector('.room-bar .rb.mic', { timeout: 5000 });
  await pg.waitForTimeout(300);
}
async function startOwn(pg, env, title = 'Rocket Relays: first look', kind = 'voice') {
  await go(pg, '');
  await pg.evaluate(() => localStorage.setItem('rocket.relayRecOk', '[]'));
  await openStart(pg);
  await pg.fill('#rs-title', title);
  if (kind === 'video') await pg.getByRole('radio', { name: 'Video' }).click();
  await pg.getByRole('switch', { name: 'Record' }).click();
  await pg.locator('dialog[open] button[type=submit]').click();
  await pg.waitForSelector('.room-d[open] .room-bar', { timeout: 5000 });
  await pg.waitForTimeout(500);
  const w = env.server.world;
  return [...w.relays.values()].find((r) => r.host === w.me.key && r.state === 'live').id;
}
/** Schedule my own Relay two days ahead at 8 PM (browser zone) and open its card. */
async function scheduleOwn(pg, env, title = 'Relays Q&A with the Rocket team') {
  await go(pg, '');
  await openStart(pg);
  await pg.fill('#rs-title', title);
  await pg.getByRole('radio', { name: 'Schedule' }).click();
  const d = await pg.evaluate(() => { const t = new Date(Date.now() + 2 * 86400e3); return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`; });
  await pg.fill('#rs-date', d); await pg.fill('#rs-time', '20:00');
  await pg.locator('dialog[open] button[type=submit]').click();
  await pg.waitForSelector('dialog[open]', { state: 'detached' });
  const w = env.server.world;
  const id = [...w.relays.values()].find((r) => r.title === title).id;
  await go(pg, 'relay/' + id);
  await pg.waitForSelector('.rcard .rc-when');
  return id;
}
async function noteRow(pg, text) {
  for (let i = 0; i < 80; i++) {
    const row = pg.locator('.rnote', { hasText: text });
    if (await row.count()) { await row.first().evaluate((el) => el.scrollIntoView({ block: 'center' })); await pg.waitForTimeout(200); return; }
    await pg.mouse.wheel(0, 700); await pg.waitForTimeout(80);
  }
}
async function openStart(pg) {
  const inline = pg.locator('main .composer [aria-label="Start a Relay"]');
  if (await inline.isVisible()) await inline.click();
  else { await pg.locator('.fab').click(); await pg.locator('dialog[open] [aria-label="Start a Relay"]').click(); }
  await pg.waitForSelector('dialog[open] #rs-title');
}

/** [name, fn(pg, env)] */
const SURFACES = [
  ['home-livebar', async (pg) => { await go(pg, ''); }],
  ['card-scheduled', async (pg, env) => { await go(pg, 'relay/' + env.ids.sched); }],
  ['card-scheduled-agent-long-title', async (pg, env) => { await go(pg, 'relay/' + env.ids.schedAgent); }],
  ['card-live', async (pg, env) => { await go(pg, 'relay/' + env.ids.voice); }],
  ['card-ended-recording', async (pg, env) => { await go(pg, 'relay/' + env.ids.ended); }],
  ['feed-relay-card', async (pg) => { await go(pg, 'p/@noor'); await pg.evaluate(() => { const c = document.querySelector('.rcard'); if (c) scrollTo(0, c.getBoundingClientRect().top + scrollY - 160); }); await pg.waitForTimeout(200); }],
  ['start-sheet', async (pg) => { await go(pg, ''); await openStart(pg); await pg.fill('#rs-title', 'Friday build log: shipping Relays'); }],
  ['schedule-sheet', async (pg) => { await go(pg, ''); await openStart(pg); await pg.fill('#rs-title', 'Weekly node operators call'); await pg.getByRole('radio', { name: 'Schedule' }).click(); }],
  ['schedule-sheet-private-error', async (pg) => { await go(pg, ''); await openStart(pg); await pg.fill('#rs-title', 'Crypto circle prep');
    await pg.getByRole('radio', { name: 'Private' }).click(); await pg.fill('#rs-inv', 'in'); await pg.locator('.inv-hits button').first().click();
    await pg.getByRole('radio', { name: 'Schedule' }).click(); await pg.fill('#rs-date', '2099-01-01'); }],
  ['room-connecting', async (pg, env) => { env.server.world.delay.relay_join = 4000; await go(pg, 'relay/' + env.ids.voice); await pg.locator('.rcard .btn.primary').click(); await pg.waitForSelector('.room-d[open]'); await pg.waitForTimeout(300); env.server.world.delay.relay_join = 0; }],
  ['room-voice-listener', async (pg, env) => { await join(pg, env.ids.voice); }],
  ['room-reactions', async (pg, env) => { await join(pg, env.ids.voice); const d = env.server.relayDev;
    for (const [h, e] of [['felix', '🔥'], ['jonas_k', '👏'], ['sam_r', '💜'], ['kofi', '😂'], ['mara', '💯'], ['yara', '🙏'], ['hugo', '👋']]) d.react(env.ids.voice, h, e);
    await pg.waitForTimeout(700); }],
  ['room-comments-public', async (pg, env) => { await join(pg, env.ids.voice); await pg.getByRole('button', { name: 'Comments', exact: true }).click(); await pg.waitForSelector('.crow2'); await pg.waitForTimeout(200); }],
  ['room-request-sent', async (pg, env) => { await join(pg, env.ids.voice); await pg.getByRole('button', { name: 'Request to speak' }).click(); await pg.waitForSelector('.rb.req.on'); }],
  ['room-recorded-mic-confirm', async (pg, env) => { await asSpeaker(pg, env, env.ids.voice); await pg.locator('.rb.mic').click(); await pg.waitForSelector('dialog[open] >> text=Copies other people keep cannot be deleted.'); }],
  ['room-speaking', async (pg, env) => { await pg.evaluate(() => localStorage.setItem('rocket.relayRecOk', '[]')); await asSpeaker(pg, env, env.ids.voice); await pg.locator('.rb.mic').click();
    await pg.getByRole('button', { name: 'Turn on mic' }).click(); await pg.waitForSelector('.rb.mic.on'); await pg.waitForTimeout(400); }],
  ['room-mic-denied', async (pg, env) => { await fake(pg, { mic: 'denied' }); await recOk(pg, env.ids.voice); await asSpeaker(pg, env, env.ids.voice);
    await pg.locator('.rb.mic').click(); await pg.waitForSelector('.merr'); }],
  ['room-no-mic', async (pg, env) => { await fake(pg, { mic: 'nodevice' }); await recOk(pg, env.ids.voice); await asSpeaker(pg, env, env.ids.voice);
    await pg.locator('.rb.mic').click(); await pg.waitForSelector('.merr'); }],
  ['room-video', async (pg, env) => { await join(pg, env.ids.video); await pg.waitForTimeout(600); }],
  ['room-private', async (pg, env) => { await join(pg, env.ids.priv); }],
  ['room-private-info', async (pg, env) => { await join(pg, env.ids.priv); await pg.locator('.room-d .e2e').click(); await pg.waitForSelector('.relay-info[open]'); }],
  ['room-private-comments', async (pg, env) => { await join(pg, env.ids.priv); await pg.getByRole('button', { name: 'Comments', exact: true }).click(); await pg.waitForSelector('.crow2'); }],
  ['room-host', async (pg, env) => { const id = await startOwn(pg, env); env.server.relayDev.request(id, 'kofi'); env.server.relayDev.request(id, 'sam_r'); await pg.waitForSelector('.reqbar'); }],
  ['room-host-requests', async (pg, env) => { const id = await startOwn(pg, env); env.server.relayDev.request(id, 'kofi'); env.server.relayDev.request(id, 'sam_r'); await pg.locator('.reqbar').click(); await pg.waitForSelector('.relay-people[open] .prow'); }],
  ['room-host-person-menu', async (pg, env) => { const id = await startOwn(pg, env); env.server.relayDev.request(id, 'kofi'); await pg.locator('.reqbar').click();
    await pg.getByRole('button', { name: /^Accept/ }).click(); await pg.keyboard.press('Escape'); await pg.waitForTimeout(400);
    await pg.locator('.vgrid .t-av').nth(1).click(); await pg.waitForSelector('.pop .menu'); }],
  ['room-host-comments-empty', async (pg, env) => { await startOwn(pg, env); await pg.getByRole('button', { name: 'Comments', exact: true }).click(); await pg.waitForSelector('.rcom-empty'); }],
  ['room-host-video-camera', async (pg, env) => { await startOwn(pg, env, 'Show and tell: camera test', 'video'); await pg.getByRole('button', { name: 'Turn camera on' }).click(); await pg.waitForTimeout(700); }],
  ['room-host-share-menu', async (pg, env) => { await startOwn(pg, env, 'Speedrun night: level 3', 'video'); await pg.locator('.room-bar .rb.share').click(); await pg.waitForSelector('.pop .menu'); }],
  ['room-host-sharing-screen', async (pg, env) => { await startOwn(pg, env, 'Speedrun night: level 3', 'video'); await pg.getByRole('button', { name: 'Turn camera on' }).click();
    await pg.locator('.room-bar .rb.share').click(); await pg.getByRole('menuitem', { name: 'Screen, window or tab' }).click(); await pg.waitForSelector('.share-stage'); await pg.waitForTimeout(700); }],
  ['room-host-sharing-pip-menu', async (pg, env) => { await startOwn(pg, env, 'Speedrun night: level 3', 'video'); await pg.getByRole('button', { name: 'Turn camera on' }).click();
    await pg.locator('.room-bar .rb.share').click(); await pg.getByRole('menuitem', { name: 'Screen, window or tab' }).click(); await pg.waitForSelector('.share-stage');
    await pg.getByRole('button', { name: 'Camera in the shared screen' }).click(); await pg.getByRole('radio', { name: 'Top left' }).click(); await pg.waitForTimeout(500); }],
  ['room-host-sharing-picture-off', async (pg, env) => { await startOwn(pg, env, 'Speedrun night: level 3', 'video');
    await pg.locator('.room-bar .rb.share').click(); await pg.getByRole('menuitem', { name: 'Screen, window or tab' }).click(); await pg.waitForSelector('.share-stage');
    await pg.getByRole('button', { name: 'Turn shared picture off' }).click(); await pg.waitForSelector('.share-paused'); await pg.waitForTimeout(400); }],
  ['room-host-share-add-sound', async (pg, env) => { await startOwn(pg, env, 'Speedrun night: level 3', 'video');
    await pg.locator('.room-bar .rb.share').click(); await pg.getByRole('menuitem', { name: 'Screen, window or tab' }).click(); await pg.waitForSelector('.share-stage');
    await pg.getByRole('button', { name: 'Add sound' }).click(); await pg.waitForSelector('.pop .menu'); await pg.waitForTimeout(300); }],
  ['room-host-share-input-sound', async (pg, env) => { await startOwn(pg, env, 'Speedrun night: level 3', 'video');
    await pg.locator('.room-bar .rb.share').click(); await pg.getByRole('menuitem', { name: 'Screen, window or tab' }).click(); await pg.waitForSelector('.share-stage');
    await pg.getByRole('button', { name: 'Add sound' }).click(); await pg.getByRole('menuitemradio', { name: 'USB Podcast Mic' }).click();
    await pg.getByRole('button', { name: 'Choose the sound' }).click(); await pg.waitForSelector('.pop .menu'); await pg.waitForTimeout(300); }],
  ['room-host-share-sound-help', async (pg, env) => { await startOwn(pg, env, 'Speedrun night: level 3', 'video');
    await pg.locator('.room-bar .rb.share').click(); await pg.getByRole('menuitem', { name: 'Screen, window or tab' }).click(); await pg.waitForSelector('.share-stage');
    await pg.getByRole('button', { name: 'Add sound' }).click(); await pg.getByRole('menuitem', { name: 'How to add a game’s sound' }).click();
    await pg.waitForSelector('.snd-help'); await pg.waitForTimeout(300); }],
  ['room-host-share-sound-help-win', async (pg, env) => { await startOwn(pg, env, 'Speedrun night: level 3', 'video');
    await pg.locator('.room-bar .rb.share').click(); await pg.getByRole('menuitem', { name: 'Screen, window or tab' }).click(); await pg.waitForSelector('.share-stage');
    await pg.getByRole('button', { name: 'Add sound' }).click(); await pg.getByRole('menuitem', { name: 'How to add a game’s sound' }).click();
    await pg.getByRole('tab', { name: 'Windows' }).click(); await pg.waitForTimeout(300); }],
  ['room-host-sharing-sound', async (pg, env) => { await startOwn(pg, env, 'Listening party: new album'); await pg.locator('.room-bar .rb.share').click();
    await pg.getByRole('menuitem', { name: 'Only a tab’s sound' }).click(); await pg.waitForSelector('.share-note'); }],
  ['room-video-shared-screen', async (pg, env) => { env.server.relayDev.share(env.ids.video, 'screen'); await join(pg, env.ids.video); await pg.waitForSelector('.share-stage'); await pg.waitForTimeout(700); }],
  ['room-host-share-volume', async (pg, env) => { await startOwn(pg, env, 'Speedrun night: level 3', 'video');
    await pg.locator('.room-bar .rb.share').click(); await pg.getByRole('menuitem', { name: 'Screen, window or tab' }).click(); await pg.waitForSelector('.share-stage');
    await pg.getByRole('button', { name: 'Add sound' }).click(); await pg.getByRole('menuitemradio', { name: 'USB Podcast Mic' }).click();
    await pg.locator('.share-bar').getByRole('button', { name: 'Volume' }).click(); await pg.waitForSelector('.vol-pop');
    await pg.getByRole('slider', { name: 'Your shared sound volume' }).fill('40'); await pg.waitForTimeout(300); }],
  ['room-viewer-volume', async (pg, env) => { env.server.relayDev.share(env.ids.video, 'screen'); await join(pg, env.ids.video); await pg.waitForSelector('.share-stage');
    await pg.locator('.share-stage').getByRole('button', { name: 'Volume' }).click(); await pg.waitForSelector('.vol-pop'); await pg.waitForTimeout(300); }],
  ['room-cohost-leave-menu', async (pg, env) => { await join(pg, env.ids.voice); env.server.relayDev.cohost_me(env.ids.voice); await pg.waitForSelector('.rb.mic');
    await pg.locator('.rb-leave').click(); await pg.waitForSelector('.pop .menu'); await pg.waitForTimeout(300); }],
  ['room-cohost-backstage', async (pg, env) => { await join(pg, env.ids.voice); env.server.relayDev.cohost_me(env.ids.voice); await pg.waitForSelector('.rb.mic');
    await pg.locator('.rb-leave').click(); await pg.getByRole('menuitem', { name: 'Leave the stage' }).click();
    await pg.getByRole('button', { name: 'Back on stage' }).waitFor(); await pg.waitForTimeout(500); }],
  ['room-shared-person-menu', async (pg, env) => { env.server.relayDev.share(env.ids.video, 'screen'); await join(pg, env.ids.video); await pg.waitForSelector('.share-stage');
    await pg.locator('.vt.off .t-av').last().click(); await pg.waitForSelector('.pop .menu'); await pg.waitForTimeout(300); }],
  ['room-voice-shared-sound', async (pg, env) => { env.server.relayDev.share(env.ids.voice, 'sound'); await join(pg, env.ids.voice); await pg.waitForSelector('.share-note'); }],
  ['room-share-denied', async (pg, env) => { await fake(pg, { share: 'denied' }); await startOwn(pg, env, 'Speedrun night: level 3', 'video');
    await pg.locator('.room-bar .rb.share').click(); await pg.getByRole('menuitem', { name: 'Screen, window or tab' }).click(); await pg.waitForSelector('.merr'); }],
  ['room-end-confirm', async (pg, env) => { await startOwn(pg, env); await pg.getByRole('button', { name: 'End', exact: true }).click(); await pg.waitForSelector('dialog.small[open]'); }],
  ['room-ended', async (pg, env) => { await startOwn(pg, env); await pg.getByRole('button', { name: 'End', exact: true }).click(); await pg.getByRole('button', { name: 'End Relay' }).click(); await pg.waitForSelector('.room-msg.ended'); await pg.waitForTimeout(300); }],
  ['notifications-relays', async (pg) => { await go(pg, 'notifications'); await pg.waitForSelector('.rnote'); await pg.waitForTimeout(400); }],
  ['notifications-relays-closed', async (pg) => { await go(pg, 'notifications'); await pg.waitForSelector('.rnote'); await noteRow(pg, 'Key ceremony dry run'); }],
  ['notifications-relays-gone', async (pg) => { await go(pg, 'notifications'); await pg.waitForSelector('.rnote'); await noteRow(pg, 'This Relay is gone'); }],
  ['card-scheduled-host', async (pg, env) => { await scheduleOwn(pg, env); }],
  ['edit-sheet', async (pg, env) => { await scheduleOwn(pg, env); await pg.getByRole('button', { name: 'Edit' }).click(); await pg.waitForSelector('dialog.relay-start[open] .rs-ro');
    await pg.fill('#rs-title', 'Relays Q&A with the Rocket team (moved)'); await pg.fill('#rs-time', '21:30'); }],
  ['edit-sheet-error', async (pg, env) => { await scheduleOwn(pg, env); await pg.getByRole('button', { name: 'Edit' }).click(); await pg.waitForSelector('dialog.relay-start[open] .rs-ro');
    await pg.fill('#rs-date', '2027-03-14'); await pg.fill('#rs-time', '02:30'); await pg.waitForSelector('.rs-err'); }],
  ['room-video-reactions', async (pg, env) => { await join(pg, env.ids.video); await pg.waitForTimeout(600); const d = env.server.relayDev;
    const stageKeys = await pg.evaluate(() => [...document.querySelectorAll('.room-d [data-rk]')].map((e) => e.dataset.rk));
    for (const [i, e] of ['🔥', '👏', '💜', '😂'].entries()) d.react(env.ids.video, stageKeys[i % stageKeys.length], e);
    d.react(env.ids.video, 'hugo', '🙏'); await pg.waitForTimeout(650); }],
  ['room-keep-tip', async (pg, env) => { await join(pg, env.ids.voice); await pg.locator('.room-d .keep-s').hover(); await pg.waitForSelector('#tip.on'); await pg.waitForTimeout(400); }],
  ['room-tooltip', async (pg, env) => { await join(pg, env.ids.voice); await pg.locator('.room-d[open] [data-tip="Comments"]').hover(); await pg.waitForSelector('#tip.on'); await pg.waitForTimeout(400); }],
  ['dock', async (pg, env) => { await join(pg, env.ids.voice); await pg.getByRole('button', { name: 'Minimize' }).click(); await go(pg, 'p/@mara'); await pg.waitForSelector('.dock'); await pg.waitForTimeout(300); }],
  ['replay', async (pg, env) => { await fake(pg, { replaySpeed: 400 }); await go(pg, 'relay/' + env.ids.ended + '/replay'); await pg.getByRole('button', { name: 'Play' }).click(); await pg.waitForTimeout(1600); await pg.getByRole('button', { name: 'Pause' }).click(); }],
  ['settings-relays', async (pg) => { await go(pg, 'settings/relays'); await pg.waitForTimeout(300); }],
  ['hub-frame-mic-blocked', async (pg, env) => {
    await pg.goto(`http://127.0.0.1:${env.server.port}/dev/hub`);
    const frame = await (await pg.waitForSelector('iframe')).contentFrame();
    await frame.waitForSelector('.app');
    await frame.evaluate((id) => { localStorage.setItem('rocket.relayRecOk', JSON.stringify([id])); location.hash = '#/relay/' + id; }, env.ids.voice);
    await frame.locator('.rcard .btn.primary').click();
    await frame.waitForSelector('.room-d[open] .room-bar');
    await frame.getByRole('button', { name: 'Request to speak' }).click(); await pg.waitForTimeout(200); env.server.relayDev.accept(env.ids.voice);
    await frame.waitForSelector('.rb.mic'); await frame.locator('.rb.mic').click(); await frame.waitForSelector('.merr');
  }],
];

const browser = await chromium.launch({ executablePath: SHELL });
let n = 0;
for (const theme of ['dark', 'light']) {
  for (const [dev, device] of [['desktop', DESKTOP], ['phone', PHONE]]) {
    for (const [name, fn] of SURFACES) {
      if (ONLY && !ONLY.test(name)) continue;
      const server = await startServer({ port: 0 });
      const env = { server, ids: server.relayDev.ids };
      const context = await browser.newContext({ ...device, colorScheme: theme, reducedMotion: 'no-preference', timezoneId: 'America/Los_Angeles' });
      const pg = await context.newPage();
      const errs = [];
      pg.on('pageerror', (e) => errs.push(e.message));
      await pg.goto(`http://127.0.0.1:${server.port}/#ticket=${server.newTicket()}`);
      await pg.waitForSelector('.app');
      await settle(pg);
      try { await fn(pg, env); } catch (e) { console.error(`${name} ${theme} ${dev}: ${e.message.split('\n')[0]}`); }
      await pg.evaluate(() => document.fonts.ready);
      await pg.screenshot({ path: `${OUT}/${name}-${dev}-${theme}.png` });
      if (errs.length) console.error(name, errs);
      n++;
      await context.close();
      await server.close();
    }
  }
}
await browser.close();
console.log(`${n} shots in ${OUT}`);
