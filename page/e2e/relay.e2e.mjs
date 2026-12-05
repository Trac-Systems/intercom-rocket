// Relays: behaviour against the fixture server and the fake media engine (lib/relay-media-fake.js served as
// lib/relay-media.js). The real engine (G2) must pass these flows unchanged.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { startServer } from '../dev/server.mjs';
import { SHELL, go, settle, DESKTOP, PHONE } from './lib.mjs';
import { localToUtc, localInputs, whenLabel } from '../lib/relay-format.js';

let browser;
const open = new Set(); // servers and contexts a failed test left behind
before(async () => { browser = await chromium.launch({ executablePath: SHELL }); });
after(async () => { for (const c of open) await c().catch(() => {}); await browser?.close(); });

/** Fresh fixture server + signed-in page. */
async function fresh({ device = DESKTOP, timezoneId, server: opts = {}, theme = 'dark' } = {}) {
  const server = await startServer({ port: 0, ...opts });
  const context = await browser.newContext({ ...device, colorScheme: theme, reducedMotion: 'reduce', locale: 'en-US', ...(timezoneId && { timezoneId }) });
  const pg = await context.newPage();
  pg.errors = [];
  pg.on('pageerror', (e) => pg.errors.push(e.message));
  pg.on('console', (m) => { if (m.type() === 'error') pg.errors.push(m.text()); });
  await pg.goto(`http://127.0.0.1:${server.port}/#ticket=${server.newTicket()}`);
  await pg.waitForSelector('.app');
  await settle(pg);
  const dev = server.relayDev;
  const close = async () => { open.delete(close); await context.close().catch(() => {}); await server.close(); };
  open.add(close);
  return { server, pg, dev, ids: dev?.ids, w: server.world, close };
}
async function join(pg, id) {
  await go(pg, 'relay/' + id);
  await pg.locator('.rcard .btn.primary').first().click();
  await pg.waitForSelector('.room-d[open] .room-bar');
}
const myLive = (w) => [...w.relays.values()].find((r) => r.host === w.me.key && r.state === 'live');
const until = async (fn, ms = 4000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 50)); } return false; };

test('voice Relay: start, speak (recorded confirm), listener asks, host accepts, reactions, comment, end', async () => {
  const { pg, dev, w, close } = await fresh();
  await pg.locator('main .composer [aria-label="Start a Relay"]').click();
  await pg.fill('#rs-title', 'E2E voice room');
  await pg.getByRole('switch', { name: 'Record' }).click();
  await pg.locator('dialog[open] button[type=submit]').click();
  await pg.waitForSelector('.room-d[open] .room-bar');
  const r = myLive(w);
  assert.equal(r.title, 'E2E voice room');
  assert.equal(r.record, true);
  assert.ok(await pg.getByRole('button', { name: 'End', exact: true }).isVisible());
  // Focus is inside the sheet.
  assert.equal(await pg.evaluate(() => !!document.activeElement.closest('.room-d')), true);

  await pg.locator('.rb.mic').click();
  await pg.waitForSelector('dialog[open] >> text=This Relay is recorded. Copies other people keep cannot be deleted.');
  await pg.getByRole('button', { name: 'Turn on mic' }).click();
  await pg.waitForSelector('.rb.mic.on');
  // My own speaking ring follows my level.
  assert.ok(await until(() => pg.evaluate(() => [...document.querySelectorAll('.vgrid .rtile')].some((t) => t.textContent.includes('You') && t.querySelector('.t-ring.speaking')))));

  dev.request(r.id, 'kofi');
  await pg.waitForSelector('.reqbar >> text=1 request to speak');
  await pg.locator('.reqbar').click();
  await pg.getByRole('button', { name: 'Accept Kofi Mensah' }).click();
  await pg.waitForFunction(() => [...document.querySelectorAll('.vgrid .rtile')].some((t) => t.textContent.includes('Kofi Mensah') && t.textContent.includes('Speaker')));
  assert.ok(r.speakers.includes(w.accounts.find((a) => a.handle === 'kofi').key));
  await pg.keyboard.press('Escape');

  await pg.getByRole('button', { name: 'React' }).click();
  await pg.getByRole('menuitem', { name: 'React 🔥' }).click();
  await pg.waitForSelector('.burst >> text=🔥');
  dev.react(r.id, 'sam_r', '👏');
  await pg.waitForSelector('.lane .burst >> text=👏');

  await pg.getByRole('button', { name: 'Comments', exact: true }).click();
  await pg.waitForSelector('.rcom-empty');
  await pg.fill('#rc-ta', 'Hello room from e2e');
  await pg.keyboard.press('Enter');
  await pg.waitForSelector('.rcom-list >> text=Hello room from e2e');
  const reply = w.posts.find((p) => p.untrustedText === 'Hello room from e2e');
  assert.equal(reply.kind, 'reply');
  assert.equal(reply.parent.id, r.post.id, 'public comments are replies to the Relay post');
  dev.comment(r.id, 'quill', 'Agent summary here', true);
  await pg.waitForSelector('.rcom-list .crow2:has-text("Agent summary here") .badge.agent');

  await pg.getByRole('button', { name: 'End', exact: true }).click();
  await pg.getByRole('button', { name: 'End Relay' }).click();
  await pg.waitForSelector('.room-msg.ended');
  assert.equal(r.state, 'ended');
  await pg.getByRole('button', { name: 'Play recording' }).waitFor();
  await pg.getByRole('button', { name: 'Close', exact: true }).click();
  await pg.waitForSelector('.room-d', { state: 'detached' });
  assert.deepEqual(pg.errors, []);
  await close();
});

test('listener: keep a copy, request to speak, accepted, recorded mic confirm once per Relay', async () => {
  const { pg, dev, ids, w, close } = await fresh();
  await join(pg, ids.voice);
  const r = w.relays.get(ids.voice);
  await pg.getByRole('switch', { name: 'Keep a copy (helps others replay)' }).click();
  assert.ok(await until(() => r.keeping));
  await pg.getByRole('button', { name: 'Request to speak' }).click();
  await pg.waitForSelector('.rb.req.on >> text=Cancel request');
  assert.equal(r.requested, true);
  dev.accept(ids.voice);
  await pg.waitForSelector('.rb.mic');
  await pg.locator('.rb.mic').click();
  await pg.getByRole('button', { name: 'Not now' }).click();
  assert.equal(await pg.locator('.rb.mic.on').count(), 0);
  await pg.locator('.rb.mic').click();
  await pg.getByRole('button', { name: 'Turn on mic' }).click();
  await pg.waitForSelector('.rb.mic.on');
  await pg.locator('.rb.mic').click();
  await pg.waitForSelector('.rb.mic:not(.on)');
  await pg.locator('.rb.mic').click();
  await pg.waitForSelector('.rb.mic.on');
  assert.equal(await pg.locator('dialog.small[open]').count(), 0, 'confirmed once for this Relay');
  // A host mutes me: the mic goes off and I am told.
  dev.mute_me(ids.voice);
  await pg.waitForSelector('.rb.mic:not(.on)');
  await pg.waitForFunction(() => document.querySelector('.toast.on')?.textContent.includes('muted'));
  assert.deepEqual(pg.errors, []);
  await close();
});

test('scheduled in Los Angeles shows the right local time in Tokyo; 30-day limit', async () => {
  const la = await fresh({ timezoneId: 'America/Los_Angeles' });
  const date = localInputs(Date.now() + 2 * 86400e3, 'America/Los_Angeles').date;
  await la.pg.locator('main .composer [aria-label="Start a Relay"]').click();
  await la.pg.fill('#rs-title', 'Across time zones');
  await la.pg.getByRole('radio', { name: 'Schedule' }).click();
  await la.pg.fill('#rs-date', localInputs(Date.now() + 40 * 86400e3, 'America/Los_Angeles').date);
  await la.pg.fill('#rs-time', '20:00');
  await la.pg.waitForSelector('.rs-err >> text=You can schedule up to 30 days ahead.');
  assert.equal(await la.pg.locator('dialog[open] button[type=submit]').isDisabled(), true);
  await la.pg.fill('#rs-date', date);
  assert.match(await la.pg.textContent('.rs-zone'), /America\/Los_Angeles/);
  await la.pg.locator('dialog[open] button[type=submit]').click();
  await la.pg.waitForSelector('dialog[open]', { state: 'detached' });
  const r = [...la.w.relays.values()].find((x) => x.title === 'Across time zones');
  assert.equal(r.startsAt, localToUtc(date, '20:00', 'America/Los_Angeles'), 'stored as ISO UTC');
  assert.equal(r.state, 'scheduled');
  await go(la.pg, 'relay/' + r.id);
  assert.equal(await la.pg.textContent('.rc-when b'), whenLabel(r.startsAt, { timeZone: 'America/Los_Angeles', locale: 'en-US' }));
  assert.match(await la.pg.textContent('.rc-when b'), /8:00 PM/);

  // The same fixture world seen from Tokyo.
  const ctx = await browser.newContext({ ...DESKTOP, locale: 'en-US', timezoneId: 'Asia/Tokyo', reducedMotion: 'reduce' });
  const tk = await ctx.newPage();
  await tk.goto(`http://127.0.0.1:${la.server.port}/#ticket=${la.server.newTicket()}`);
  await tk.waitForSelector('.app');
  await go(tk, 'relay/' + r.id);
  const shown = await tk.textContent('.rc-when b');
  assert.equal(shown, whenLabel(r.startsAt, { timeZone: 'Asia/Tokyo', locale: 'en-US' }));
  assert.match(shown, /1:00 PM/);
  // Set reminder.
  await tk.getByRole('button', { name: 'Set reminder' }).click();
  await tk.waitForSelector('button[aria-pressed="true"] >> text=Reminder set');
  assert.equal(r.reminder, true);
  await ctx.close();
  // The host can cancel a scheduled Relay.
  await la.pg.getByRole('button', { name: 'Cancel Relay' }).click();
  await la.pg.locator('dialog[open]').getByRole('button', { name: 'Cancel Relay' }).click();
  await la.pg.waitForSelector('.rcard .badge.bad >> text=Cancelled');
  assert.equal(r.state, 'cancelled');
  assert.deepEqual(la.pg.errors, []);
  await la.close();
});

test('video room: grid with the active speaker large, camera frames drawn, my camera', async () => {
  const { pg, ids, close } = await fresh();
  await join(pg, ids.video);
  await pg.waitForSelector('.vt.main canvas');
  assert.equal(await pg.locator('.vidgrid .vt canvas').count(), 3);
  assert.equal(await pg.locator('.vidgrid .vt.off').count(), 1);
  const drawn = await pg.evaluate(() => { const c = document.querySelector('.vt.main canvas'); const d = c.getContext('2d').getImageData(c.width / 2, c.height / 2, 1, 1).data; return d[3] > 0; });
  assert.ok(drawn, 'the fake frame is on the canvas');
  const main1 = await pg.getAttribute('.vt.main canvas', 'aria-label');
  assert.ok(await until(async () => (await pg.getAttribute('.vt.main canvas', 'aria-label')) !== main1, 9000), 'the large tile follows the speaker');
  assert.deepEqual(pg.errors, []);
  await close();
});

test('private room: encryption line, honest limits, members-only comments never on the public feed', async () => {
  const { pg, ids, w, close } = await fresh();
  await join(pg, ids.priv);
  assert.match(await pg.textContent('.room-d .e2e'), /End-to-end encrypted · post-quantum/);
  await pg.locator('.room-d .e2e').click();
  const info = pg.locator('.relay-info[open]');
  await info.waitFor();
  assert.match(await info.textContent(), /Signatures are classic \(Ed25519\)/);
  assert.match(await info.textContent(), /IP address/);
  await pg.getByRole('button', { name: 'Got it' }).click();
  await pg.getByRole('button', { name: 'Comments', exact: true }).click();
  assert.match(await pg.textContent('.rcom-note'), /Only members see these comments/);
  await pg.waitForSelector('.rcom-list .badge.agent');
  const before = w.posts.length;
  await pg.fill('#rc-ta', 'Sealed hello');
  await pg.keyboard.press('Enter');
  await pg.waitForSelector('.rcom-list >> text=Sealed hello');
  assert.equal(w.posts.length, before, 'no public post');
  assert.ok(w.relays.get(ids.priv).comments.some((c) => c.text === 'Sealed hello'));
  assert.deepEqual(pg.errors, []);
  await close();
});

test('dock keeps the Relay while navigating; leave from the dock', async () => {
  const { pg, ids, w, close } = await fresh({ device: PHONE });
  await join(pg, ids.voice);
  await pg.getByRole('button', { name: 'Minimize' }).click();
  await pg.waitForSelector('.dock');
  await go(pg, 'p/@mara');
  await go(pg, 'explore');
  assert.ok(await pg.locator('.dock').isVisible());
  assert.match(await pg.textContent('.dock'), /Office hours/);
  await pg.locator('.dock-open').click();
  await pg.waitForSelector('.room-d[open]');
  await pg.keyboard.press('Escape');
  await pg.waitForSelector('.dock');
  await pg.getByRole('button', { name: 'Leave Relay' }).click();
  await pg.waitForSelector('.dock', { state: 'detached' });
  assert.ok(await until(() => !w.relays.get(ids.voice).listeners.includes(w.me.key)));
  assert.deepEqual(pg.errors, []);
  await close();
});

test('live bar joins; one Relay at a time', async () => {
  const { pg, ids, close } = await fresh();
  await pg.waitForSelector('.livebar .lb-i');
  assert.equal(await pg.locator('.livebar .lb-i').count(), 3);
  await pg.locator('.livebar .lb-i', { hasText: 'Design crit' }).click();
  await pg.waitForSelector('.room-d[open] .vidgrid');
  await pg.getByRole('button', { name: 'Minimize' }).click();
  await pg.locator('.livebar .lb-i', { hasText: 'Office hours' }).click();
  await pg.waitForSelector('.room-d[open] .vgrid');
  assert.match(await pg.textContent('#room-title'), /Office hours/);
  assert.equal(await pg.locator('.dock').count(), 0);
  await close();
});

test('replay: play, scrub, comments at their time, peers', async () => {
  const { pg, ids, close } = await fresh();
  await pg.evaluate(() => localStorage.setItem('rocket.relayFake', JSON.stringify({ replaySpeed: 200 })));
  await go(pg, 'relay/' + ids.ended + '/replay');
  await pg.waitForSelector('text=Available from 14 peers');
  assert.equal(await pg.locator('.rp-c.past').count(), 0);
  await pg.getByRole('button', { name: 'Play' }).click();
  assert.ok(await until(async () => +(await pg.inputValue('.rp-range')) > 0));
  await pg.getByRole('button', { name: 'Pause' }).click();
  await pg.locator('.rp-range').evaluate((el) => { el.value = String(45 * 60e3); el.dispatchEvent(new Event('input', { bubbles: true })); });
  await pg.waitForFunction(() => document.querySelectorAll('.rp-c.past').length === 2);
  await pg.getByRole('button', { name: /^Jump to/ }).first().click();
  await pg.waitForFunction(() => document.querySelectorAll('.rp-c.past').length === 1);
  assert.match(await pg.textContent('.rp-hint'), /no download/);
  assert.deepEqual(pg.errors, []);
  await close();
});

test('settings: storage cap, delete my copy, devices, echo and noise', async () => {
  const { pg, w, close } = await fresh();
  await go(pg, 'settings/relays');
  await pg.selectOption('#rs-cap', String(5e9));
  assert.ok(await until(() => w.relaySettings.capBytes === 5e9));
  await pg.getByRole('switch', { name: 'Noise suppression' }).click();
  assert.ok(await until(() => w.relaySettings.noiseSuppression === false));
  await pg.selectOption('#rs-mic', 'usb');
  assert.ok(await until(() => w.relaySettings.mic === 'usb'));
  await pg.getByRole('button', { name: 'Delete my copy' }).first().click();
  await pg.locator('dialog[open]').getByRole('button', { name: 'Delete my copy' }).click();
  await pg.waitForFunction(() => document.querySelectorAll('.kept').length === 1);
  assert.deepEqual(pg.errors, []);
  await close();
});

test('permission errors: denied and no device with fixes; AgentHub frame without and with the mic grant', async () => {
  const { pg, dev, ids, server, close } = await fresh();
  await pg.evaluate(() => { localStorage.setItem('rocket.relayFake', JSON.stringify({ mic: 'denied' })); localStorage.setItem('rocket.relayRecOk', JSON.stringify(['r_live_office_hours_0000000000000000'])); });
  await join(pg, ids.voice);
  await pg.getByRole('button', { name: 'Request to speak' }).click();
  dev.accept(ids.voice);
  await pg.locator('.rb.mic').click();
  await pg.waitForSelector('.merr >> text=Your browser blocked the microphone');
  assert.match(await pg.textContent('.merr'), /site settings/);
  await pg.evaluate(() => localStorage.setItem('rocket.relayFake', JSON.stringify({ mic: 'nodevice' })));
  await pg.getByRole('button', { name: 'Try again' }).click();
  await pg.waitForSelector('.merr >> text=No microphone found');
  await pg.evaluate(() => localStorage.removeItem('rocket.relayFake'));
  await pg.getByRole('button', { name: 'Try again' }).click();
  await pg.waitForSelector('.rb.mic.on');
  assert.equal(await pg.locator('.merr').count(), 0);
  await pg.getByRole('button', { name: 'Leave' }).click();

  // Inside the AgentHub-like frame: today's hub grants no microphone → a clear fix; with the grant it works.
  for (const allow of [false, true]) {
    await pg.goto(`http://127.0.0.1:${server.port}/dev/hub${allow ? '?allow=1' : ''}`);
    const frame = await (await pg.waitForSelector('iframe')).contentFrame();
    await frame.waitForSelector('.app');
    await frame.evaluate((id) => { localStorage.setItem('rocket.relayRecOk', JSON.stringify([id])); location.hash = '#/relay/' + id; }, ids.voice);
    await frame.locator('.rcard .btn.primary').click();
    await frame.waitForSelector('.room-d[open] .room-bar');
    if (!(await frame.locator('.rb.mic').count())) { await frame.getByRole('button', { name: 'Request to speak' }).click(); dev.accept(ids.voice); }
    await frame.locator('.rb.mic').click();
    if (allow) await frame.waitForSelector('.rb.mic.on');
    else {
      await frame.waitForSelector('.merr >> text=Allow microphone for AgentHub');
      assert.match(await frame.textContent('.merr'), /rocket open/);
    }
    await frame.getByRole('button', { name: 'Leave' }).click();
  }
  await close();
});

test('keyboard and motion: Join by keyboard, focus in the sheet, Escape minimizes, bursts do not animate', async () => {
  const { pg, ids, dev, close } = await fresh();
  await go(pg, 'relay/' + ids.voice);
  await pg.locator('.rcard .btn.primary').focus();
  await pg.keyboard.press('Enter');
  await pg.waitForSelector('.room-d[open] .room-bar');
  assert.equal(await pg.evaluate(() => document.activeElement.getAttribute('aria-label')), 'Minimize');
  // Every control in the bar has a name.
  const unnamed = await pg.evaluate(() => [...document.querySelectorAll('.room-d button')].filter((b) => !(b.getAttribute('aria-label') || b.textContent.trim())).length);
  assert.equal(unnamed, 0);
  await pg.waitForTimeout(400); // the room's first event poll marks "now"
  dev.react(ids.voice, 'mara', '💯');
  await pg.waitForSelector('.burst');
  assert.equal(await pg.locator('.burst').first().evaluate((el) => getComputedStyle(el).animationName), 'none');
  assert.equal(await pg.locator('.rdot').first().evaluate((el) => getComputedStyle(el).animationName), 'none');
  await pg.keyboard.press('Escape');
  await pg.waitForSelector('.dock');
  await close();
});

test('a node without Relays: no live bar, no Relay button, no Relay calls; cards fall back to the post', async () => {
  const a = await fresh();
  a.w.fail.relay_show = 'Unknown tool';
  await go(a.pg, 'p/@noor');
  await a.pg.waitForSelector('.rcard');
  assert.match(await a.pg.textContent('.rcard'), /Trust graphs without global identity/);
  await a.close();
  const b = await fresh({ server: { relays: false } });
  await b.pg.waitForSelector('main .composer');
  assert.equal(await b.pg.locator('.livebar').count(), 0);
  assert.equal(await b.pg.locator('[aria-label="Start a Relay"]').count(), 0, 'no Relay button on a node without Relays');
  await go(b.pg, 'relay/r_anything');
  await b.pg.waitForSelector('.empty >> text=Relays aren’t available on this node yet');
  await go(b.pg, 'settings/relays');
  await b.pg.waitForSelector('.empty >> text=Relays aren’t available on this node yet');
  assert.ok(!b.w.calls.some(([op]) => op.startsWith('relay_')), 'no Relay calls');
  assert.deepEqual(b.pg.errors, []);
  await b.close();
});

test('CSP: same-origin WebSocket allowed by connect-src, other origins refused', async () => {
  const { pg, close } = await fresh();
  const v = await pg.evaluate(async () => {
    const seen = [];
    document.addEventListener('securitypolicyviolation', (e) => seen.push(e.blockedURI));
    try { new WebSocket('ws://' + location.host + '/api/v1/relay/ws'); } catch (e) { seen.push('threw ' + e.message); }
    try { new WebSocket('ws://127.0.0.1:1/x'); } catch (e) { seen.push('threw-other'); }
    await new Promise((r) => setTimeout(r, 400));
    return { seen, host: location.host };
  });
  assert.ok(!v.seen.some((x) => x.includes(v.host)), 'same origin allowed: ' + v.seen.join(','));
  assert.ok(v.seen.some((x) => /127\.0\.0\.1:1|threw-other/.test(x)), 'another origin is refused: ' + v.seen.join(','));
  await close();
});
