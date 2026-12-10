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
  await pg.waitForSelector('.burst img[alt="🔥"]');
  // A listener rises from their own avatar when it is shown, else from "+N" (never from a corner of the room).
  const sam = w.accounts.find((a) => a.handle === 'sam_r').key;
  const from = (await pg.locator(`.lsn-i[data-rk="${sam}"]`).count()) ? 'avatar' : (await pg.locator('.lsn-more').count()) ? 'more' : 'head';
  dev.react(r.id, 'sam_r', '👏');
  await pg.waitForSelector(`.burst-layer .burst.from-${from}[data-who="${sam}"] img[alt="👏"]`);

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
  // My mic state reaches the node through `relay_mute {id}` (no key = toggle my own mute).
  const muteCalls = () => w.calls.filter(([op, a]) => op === 'relay_mute' && !a.key).length;
  assert.ok(await until(() => !r.muted.has(w.me.key)));
  await pg.locator('.rb.mic').click();
  await pg.waitForSelector('.rb.mic:not(.on)');
  assert.ok(await until(() => r.muted.has(w.me.key)), 'mic off = muted on the node');
  const n = muteCalls();
  await pg.locator('.rb.mic').click();
  await pg.waitForSelector('.rb.mic.on');
  assert.ok(await until(() => !r.muted.has(w.me.key)), 'mic on again = unmuted by the same toggle');
  assert.equal(muteCalls(), n + 1);
  assert.equal(await pg.locator('dialog.small[open]').count(), 0, 'confirmed once for this Relay');
  // A host mutes me: the mic goes off and I am told; turning it on again unmutes me with the toggle.
  dev.mute_me(ids.voice);
  await pg.waitForSelector('.rb.mic:not(.on)');
  await pg.waitForFunction(() => document.querySelector('.toast.on')?.textContent.includes('muted'));
  await pg.locator('.rb.mic').click();
  await pg.waitForSelector('.rb.mic.on');
  assert.ok(await until(() => !r.muted.has(w.me.key)));
  assert.ok(!w.calls.some(([op]) => op === 'relay_dev_mic'), 'no fixture-only mic tool');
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

test('listeners: nobody on stage is listed as a listener; "You" once, in my role', async () => {
  const { pg, ids, w, dev, close } = await fresh({ device: PHONE });
  const names = async () => pg.locator('.lsn-row .lsn-i').allInnerTexts();
  await join(pg, ids.video);
  await pg.waitForSelector('.lsn-row');
  const r = w.relays.get(ids.video);
  const stageNames = [r.host, ...r.cohosts, ...r.speakers].map((k) => w.byKey.get(k).untrustedName);
  let l = (await names()).map((x) => x.trim());
  for (const n of stageNames) assert.ok(!l.includes(n), n + ' is on stage, not a listener');
  assert.equal(l.filter((x) => x === 'You').length, 1, 'I am a listener here, once');
  // Even if a node sends a stale preview with stage people in it, the room keeps them out.
  w.relayStalePreview = true;
  r.listeners.unshift(r.host, r.speakers[0]);
  dev.touch(ids.video);
  assert.ok(await until(async () => w.calls.filter(([op]) => op === 'relay_show').length > 0));
  await pg.waitForTimeout(700);
  l = (await names()).map((x) => x.trim());
  for (const n of stageNames) assert.ok(!l.includes(n), n + ' is on stage, not a listener (stale preview)');
  // The host makes me a speaker (the stale preview still lists me): I show once, on stage, as "You".
  r.speakers.push(w.me.key);
  dev.touch(ids.video);
  await pg.waitForFunction(() => ![...document.querySelectorAll('.lsn-row .lsn-i')].some((e) => e.textContent.trim() === 'You'));
  const youOnStage = await pg.locator('.vidgrid .vt, .vidgrid .vt.off').filter({ hasText: 'You' }).count();
  assert.equal(youOnStage, 1, '"You" once, on stage');
  assert.deepEqual(pg.errors, []);
  await close();
});

test('reactions rise from the reactor: a listener from their avatar, a hidden listener from "+N", never a corner', async () => {
  for (const device of [DESKTOP, PHONE]) {
    const { pg, ids, w, dev, close } = await fresh({ device });
    await join(pg, ids.voice);
    await pg.waitForSelector('.lsn-row .lsn-more');
    await pg.waitForTimeout(400); // the room's first event poll marks "now"
    const r = w.relays.get(ids.voice);
    const shown = await pg.locator('.lsn-i[data-rk]').evaluateAll((els) => els.map((e) => e.dataset.rk));
    const lis = shown.find((k) => k !== w.me.key);
    const hidden = r.listeners.find((k) => !shown.includes(k));
    assert.ok(lis && hidden);
    // Scroll the listener into view first (phone: the stage is long).
    await pg.locator(`.lsn-i[data-rk="${lis}"]`).scrollIntoViewIfNeeded();
    const centerX = (b) => b.x + b.width / 2;
    dev.react(ids.voice, lis, '👍');
    const b1 = pg.locator(`.burst.from-avatar[data-who="${lis}"]`);
    await b1.waitFor();
    const av = await pg.locator(`.lsn-i[data-rk="${lis}"]`).boundingBox(), bb = await b1.boundingBox();
    assert.ok(Math.abs(centerX(bb) - centerX(av)) <= 20, 'rises above the listener avatar');
    assert.ok(bb.y < av.y + av.height, 'starts at the avatar, not below it');
    dev.react(ids.voice, hidden, '👀');
    const b2 = pg.locator(`.burst.from-more[data-who="${hidden}"]`);
    await b2.waitFor();
    const more = await pg.locator('.lsn-more').boundingBox(), bb2 = await b2.boundingBox();
    assert.ok(Math.abs(centerX(bb2) - centerX(more)) <= 20, 'rises from +N');
    // My own reaction as a listener rises from "You".
    await pg.getByRole('button', { name: 'React' }).click();
    await pg.getByRole('menuitem', { name: 'React 💜' }).click();
    await pg.locator(`.burst.from-avatar[data-who="${w.me.key}"]`).waitFor();
    assert.equal(await pg.locator('.burst:not(.from-avatar):not(.from-more):not(.from-head)').count(), 0);
    assert.equal(await pg.locator('.reacts').count(), 0, 'the picker closes');
    assert.deepEqual(pg.errors, []);
    await close();
  }
});

test('a reaction picture that fails to load falls back to the text emoji', async () => {
  const { pg, ids, dev, close } = await fresh();
  await pg.route('**/assets/emoji/fire.png', (r) => r.abort());
  await join(pg, ids.voice);
  await pg.waitForTimeout(400);
  dev.react(ids.voice, 'mara', '🔥');
  await pg.waitForSelector('.burst span.remoji >> text=🔥');
  dev.react(ids.voice, 'mara', '💯');
  await pg.waitForSelector('.burst img.remoji[alt="💯"]');
  await close();
});

test('reactions on comments: chips with counts, mine highlighted, toggle, react from the comment, live from others', async () => {
  const { pg, ids, w, dev, close } = await fresh();
  await join(pg, ids.voice);
  await pg.waitForTimeout(400);
  await pg.getByRole('button', { name: 'Comments', exact: true }).click();
  const row = (text) => pg.locator('.rcom-list .crow2', { hasText: text });
  const jonas = row('Is the recording going to be up after?');
  await jonas.locator('.c-rx').first().waitFor();
  const thumbs = jonas.getByRole('button', { name: /^👍 6$/ });
  assert.equal(await thumbs.getAttribute('aria-pressed'), 'false');
  assert.equal(await jonas.locator('.c-rx img[alt="👍"]').count(), 1, 'Fluent picture in the chip');
  await thumbs.click();
  await jonas.getByRole('button', { name: '👍 7, yours' }).waitFor();
  assert.deepEqual(w.commentReacts.at(-1), { id: ids.voice, key: w.accounts.find((a) => a.handle === 'jonas_k').key, comment: w.commentReacts.at(-1).comment, emoji: '👍', on: true });
  await jonas.getByRole('button', { name: '👍 7, yours' }).click();
  await jonas.getByRole('button', { name: /^👍 6$/ }).waitFor();
  assert.equal(w.commentReacts.at(-1).on, false);
  // React from the comment itself (hover shows the button), a new chip appears as mine.
  const sam = row('What happens to a leaf');
  await sam.hover();
  await sam.getByRole('button', { name: 'React to this comment' }).click();
  assert.equal(await pg.locator('.react-pop .reacts button').count(), 10);
  await pg.locator('.react-pop').getByRole('menuitem', { name: 'React 🔥' }).click();
  await sam.getByRole('button', { name: '🔥 1, yours' }).waitFor();
  // Someone else reacts: the live event updates the count without a reload.
  dev.comment_react(ids.voice, 'kofi', 'What happens to a leaf', '🔥');
  await sam.getByRole('button', { name: '🔥 2, yours' }).waitFor();
  dev.comment_react(ids.voice, 'priya', 'What happens to a leaf', '😂');
  await sam.getByRole('button', { name: /^😂 1$/ }).waitFor();
  // Order follows the reaction list, not arrival.
  assert.deepEqual(await sam.locator('.c-rx img').evaluateAll((x) => x.map((i) => i.alt)), ['😂', '🔥']);
  // A failing node puts the chip back.
  w.fail.relay_comment_react = 'Try again';
  await jonas.getByRole('button', { name: /^👀 2$/ }).click();
  await pg.waitForSelector('.toast >> text=Try again');
  await jonas.getByRole('button', { name: /^👀 2$/ }).waitFor();
  delete w.fail.relay_comment_react;
  assert.deepEqual(pg.errors.filter((e) => !/503/.test(e)), []);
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
  // A comment time is a link to the recording at that point; clicking it seeks and plays.
  const at = pg.getByRole('link', { name: /^Play from/ }).first();
  assert.match(await at.getAttribute('href'), /\/replay\?t=\d+$/);
  await at.click();
  await pg.waitForFunction(() => document.querySelectorAll('.rp-c.past').length === 1);
  await pg.getByRole('button', { name: 'Pause' }).click();
  // Opening that link lands at the same point.
  const href = await at.getAttribute('href');
  await go(pg, href.slice(2));
  await pg.waitForFunction(() => document.querySelectorAll('.rp-c.past').length === 1 && Number(document.querySelector('.rp-range')?.value) > 0);
  assert.match(await pg.textContent('.rp-hint'), /no download/);
  assert.deepEqual(pg.errors, []);
  await close();
});

test('replay: each speaker tile shows its avatar inside the tile until video draws', async () => {
  const { pg, close } = await fresh();
  await go(pg, 'relay/r_kept_design_hours_00000000000000/replay');
  await pg.waitForSelector('.rp-vid .vt.off .av');
  // The hidden video canvas took the whole tile and pushed the avatar below its bottom edge (owner screenshot 12-05).
  const boxes = await pg.$$eval('.rp-vid .vt.off', (tiles) => tiles.map((t) => {
    const a = t.querySelector('.av').getBoundingClientRect(), b = t.getBoundingClientRect();
    return { inside: a.top >= b.top && a.bottom <= b.bottom && a.left >= b.left && a.right <= b.right, canvas: getComputedStyle(t.querySelector('canvas')).display };
  }));
  assert.ok(boxes.length > 0);
  for (const b of boxes) { assert.equal(b.inside, true); assert.equal(b.canvas, 'none'); }
  assert.deepEqual(pg.errors, []);
  await close();
});

test('replay: a comment has a public link that opens the recording at its second and marks it', async () => {
  const { pg, ids, close } = await fresh();
  await pg.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await go(pg, 'relay/' + ids.ended + '/replay');
  await pg.waitForSelector('.rp-c');
  const at = await pg.locator('.rp-c').nth(1).locator('.rp-at').getAttribute('href');
  const t = Number(/\?t=(\d+)$/.exec(at)[1]);
  await pg.locator('.rp-c').nth(1).getByRole('button', { name: /^Copy link to / }).click();
  await pg.waitForSelector('text=Link copied');
  const url = await pg.evaluate(() => navigator.clipboard.readText());
  assert.equal(url, 'https://trac-systems.github.io/intercom-rocket/#/relay/' + ids.ended + '/replay?t=' + t);
  // The link page hands the route to the visitor's Rocket; that route opens the recording there and marks the comment.
  await go(pg, url.split('#/')[1]);
  await pg.waitForSelector('.rp-c.linked');
  assert.equal(await pg.locator('.rp-c.linked').count(), 1);
  assert.equal(await pg.locator('.rp-c.linked .rp-at').getAttribute('href'), '#/relay/' + ids.ended + '/replay?t=' + t);
  await pg.waitForFunction((ms) => Number(document.querySelector('.rp-range')?.value) >= ms, t * 1000);
  assert.deepEqual(pg.errors, []);
  await close();
});

test('settings: storage cap, delete my copy, devices, echo and noise', async () => {
  const { pg, w, close } = await fresh();
  await go(pg, 'settings/relays');
  await pg.selectOption('#rs-cap', { label: '5 GB' });
  assert.ok(await until(() => w.relaySettings.capBytes === 5 * 1024 ** 3));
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
  await pg.evaluate(() => { localStorage.setItem('rocket.relayFake', JSON.stringify({ mic: 'denied' })); localStorage.setItem('rocket.relayRecOk', JSON.stringify(['r_live_office_hours_00000000000000'])); });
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

/** Scroll the (virtual) notifications list until a row with `text` is on screen. */
async function noteRow(pg, text) {
  for (let i = 0; i < 80; i++) {
    const row = pg.locator('.rnote', { hasText: text });
    if (await row.count()) { await row.first().scrollIntoViewIfNeeded(); return row.first(); }
    await pg.mouse.wheel(0, 700); await pg.waitForTimeout(80);
  }
  throw new Error('no notification row: ' + text);
}

for (const [label, device] of [['desktop', DESKTOP], ['phone', PHONE]]) {
  test(`notifications (${label}): Relay invites and reminders, Join only while live, closed and gone Relays`, async () => {
    const { pg, ids, w, dev, close } = await fresh({ device, timezoneId: 'America/Los_Angeles' });
    await go(pg, 'notifications');
    const invite = await noteRow(pg, 'invited you to a private Relay');
    assert.match(await invite.innerText(), /Inês Duarte invited you to a private Relay/);
    assert.match(await invite.innerText(), /Crypto circle: X-Wing in practice/);
    assert.ok(await invite.evaluate((el) => el.classList.contains('k-relay_invite')));
    const live = await noteRow(pg, 'is live now');
    assert.match(await live.innerText(), /Office hours: blind relays.* is live now/);
    assert.equal(await live.getByRole('button', { name: 'Join' }).count(), 1);
    const late = await noteRow(pg, 'Weekly node check-in');
    assert.match(await late.innerText(), /Weekly node check-in starts now/);
    assert.match(await late.innerText(), /Waiting for the host to start/);
    assert.equal(await late.getByRole('button', { name: 'Join' }).count(), 0, 'a Relay that has not started has no Join');
    // Join from the invite opens the private room.
    await invite.getByRole('button', { name: 'Join' }).click();
    await pg.waitForSelector('.room-d[open] .room-bar');
    assert.match(await pg.locator('.room-d[open]').innerText(), /Crypto circle/);
    await pg.getByRole('button', { name: 'Minimize' }).click();
    await pg.waitForSelector('.dock');
    // Further down: an ended Relay (scheduled-time reminder), a cancelled private Relay, a Relay the node no longer has.
    const ended = await noteRow(pg, 'Local-first social');
    const startedAt = w.relays.get(ids.ended).startedAt;
    assert.ok((await ended.innerText()).includes('starts at ' + whenLabel(startedAt, { timeZone: 'America/Los_Angeles', locale: 'en-US' })), await ended.innerText());
    assert.match(await ended.innerText(), /Ended/);
    assert.equal(await ended.getByRole('button', { name: 'Join' }).count(), 0);
    const cancelled = await noteRow(pg, 'Key ceremony dry run');
    assert.match(await cancelled.innerText(), /Felix Brandt invited you to a private Relay[\s\S]*Key ceremony dry run[\s\S]*Cancelled/);
    assert.equal(await cancelled.getByRole('button', { name: 'Join' }).count(), 0);
    const gone = await noteRow(pg, 'This Relay is gone');
    assert.match(await gone.innerText(), /Kofi Mensah invited you to a private Relay/);
    assert.equal(await gone.getByRole('button', { name: 'Join' }).count(), 0);
    // When the live Relay ends, its reminder drops Join (the `relays` area refreshes the cached row).
    dev.end(ids.voice);
    await pg.evaluate(() => scrollTo(0, 0));
    const live2 = await noteRow(pg, 'is live now');
    assert.ok(await until(async () => (await live2.getByRole('button', { name: 'Join' }).count()) === 0 && /Ended/.test(await live2.innerText())), await live2.innerText());
    // The gone Relay answers 404 (not_found) to relay_show; the browser logs that. Nothing else may fail.
    assert.deepEqual(pg.errors.filter((e) => !/status of 404/.test(e)), []);
    await close();
  });
}

/** Schedule a Relay through the start sheet (local time in the browser's zone). */
async function scheduleOwn(pg, title, date, time = '20:00') {
  await go(pg, '');
  await pg.locator('main .composer [aria-label="Start a Relay"]').click();
  await pg.fill('#rs-title', title);
  await pg.getByRole('radio', { name: 'Schedule' }).click();
  await pg.fill('#rs-date', date);
  await pg.fill('#rs-time', time);
  await pg.locator('dialog[open] button[type=submit]').click();
  await pg.waitForSelector('dialog[open]', { state: 'detached' });
}

test('edit a scheduled Relay: host only, kind and audience fixed, same time checks, only changes are sent', async () => {
  const LA = 'America/Los_Angeles';
  const { pg, ids, w, close } = await fresh({ timezoneId: LA });
  const date = localInputs(Date.now() + 2 * 86400e3, LA).date;
  await scheduleOwn(pg, 'Edit me later', date);
  const r = [...w.relays.values()].find((x) => x.title === 'Edit me later');
  await go(pg, 'relay/' + r.id);
  await pg.getByRole('button', { name: 'Edit' }).click();
  const d = pg.locator('dialog[open].relay-start');
  await d.waitFor();
  assert.match(await d.locator('h2, .modal-h, header').first().innerText(), /Edit Relay/);
  assert.equal(await d.locator('#rs-title').inputValue(), 'Edit me later');
  assert.equal(await d.locator('#rs-date').inputValue(), date);
  assert.equal(await d.locator('#rs-time').inputValue(), '20:00');
  assert.equal(await d.locator('.rs-ro').count(), 2, 'kind and audience are read-only');
  assert.equal(await d.getByRole('radio', { name: 'Video' }).count(), 0);
  assert.equal(await d.getByRole('radio', { name: 'Private' }).count(), 0);
  assert.match(await d.locator('.rs-ro').first().innerText(), /Voice/);
  const save = d.getByRole('button', { name: 'Save changes' });
  assert.equal(await save.isDisabled(), true, 'nothing changed yet');
  // Same checks as scheduling: no more than 30 days, the hour skipped by a DST change, the past.
  await d.locator('#rs-date').fill(localInputs(Date.now() + 40 * 86400e3, LA).date);
  await pg.waitForSelector('.rs-err >> text=You can schedule up to 30 days ahead.');
  assert.equal(await save.isDisabled(), true);
  await d.locator('#rs-date').fill('2027-03-14'); await d.locator('#rs-time').fill('02:30');
  await pg.waitForSelector('.rs-err >> text=That time does not exist on this day because the clocks change. Pick another time.');
  await d.locator('#rs-date').fill(localInputs(Date.now() - 86400e3, LA).date); await d.locator('#rs-time').fill('10:00');
  await pg.waitForSelector('.rs-err >> text=Choose a time in the future.');
  // A real edit: title, time, record, who can ask to speak.
  await d.locator('#rs-date').fill(date); await d.locator('#rs-time').fill('21:30');
  await d.locator('#rs-title').fill('Edited: Relays Q&A');
  await d.getByRole('switch', { name: 'Record' }).click();
  await d.locator('#rs-speak').selectOption('following');
  await save.click();
  await pg.waitForSelector('dialog.relay-start[open]', { state: 'detached' });
  const sent = w.relayEdits.at(-1);
  assert.deepEqual(Object.keys(sent).sort(), ['id', 'record', 'speakRequests', 'startsAt', 'title']);
  assert.equal(sent.startsAt, localToUtc(date, '21:30', LA));
  assert.equal(r.title, 'Edited: Relays Q&A'); assert.equal(r.record, true); assert.equal(r.speakRequests, 'following');
  await pg.waitForFunction(() => document.querySelector('.rc-title')?.textContent === 'Edited: Relays Q&A');
  assert.match(await pg.textContent('.rc-when b'), /9:30 PM/);
  // Only what changed is sent: an untouched start time is not re-sent or re-checked.
  await pg.getByRole('button', { name: 'Edit' }).click();
  await d.waitFor();
  await d.getByRole('switch', { name: 'Allow agent comments' }).click();
  await d.getByRole('button', { name: 'Save changes' }).click();
  await pg.waitForSelector('dialog.relay-start[open]', { state: 'detached' });
  assert.deepEqual(w.relayEdits.at(-1), { id: r.id, allowAgentComments: false });
  // Not my Relay: no Edit.
  await go(pg, 'relay/' + ids.sched);
  await pg.waitForSelector('.rcard .rc-when');
  assert.equal(await pg.getByRole('button', { name: 'Edit' }).count(), 0);
  assert.deepEqual(pg.errors, []);
  await close();
});

test('tooltips inside the room sheet show above it (inside the open dialog)', async () => {
  const { pg, ids, close } = await fresh({ theme: 'light' });
  await join(pg, ids.voice);
  await pg.locator('.room-d[open] [data-tip="Comments"]').hover();
  await pg.waitForFunction(() => document.querySelector('#tip.on')?.textContent === 'Comments');
  const where = await pg.evaluate(() => {
    const tip = document.querySelector('#tip'); const b = document.querySelector('.room-d[open] [data-tip="Comments"]').getBoundingClientRect();
    const t = tip.getBoundingClientRect();
    return { inDialog: !!tip.closest('dialog.room-d[open]'), above: t.bottom <= b.top + 1, near: Math.abs((t.left + t.width / 2) - (b.left + b.width / 2)) < 40 };
  });
  assert.deepEqual(where, { inDialog: true, above: true, near: true });
  // Leaving the button puts the tip back in <body>; tips outside dialogs still work.
  await pg.mouse.move(2, 2);
  await pg.waitForFunction(() => !document.querySelector('#tip.on') && document.querySelector('#tip').parentNode === document.body);
  await pg.getByRole('button', { name: 'Minimize' }).click();
  await pg.locator('.dock [data-tip]').first().hover().catch(() => {});
  assert.deepEqual(pg.errors, []);
  await close();
});

test('Copy link inside the Relay room puts the link on the clipboard (AgentHub frame: no Clipboard API)', async () => {
  const { pg, ids, close } = await fresh();
  await pg.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  // Like the AgentHub frame without clipboard-write: the Clipboard API refuses, the page falls back to a selection copy.
  await pg.evaluate(() => { navigator.clipboard.writeText = () => Promise.reject(new DOMException('blocked', 'NotAllowedError')); });
  await join(pg, ids.voice);
  await pg.locator('.room-bar [aria-label="Share"]').click();
  await pg.getByRole('menuitem', { name: 'Copy link' }).click();
  await pg.waitForTimeout(300);
  const copied = await pg.evaluate(() => navigator.clipboard.readText());
  assert.match(copied, /^https:\/\/.+#\/post\//, 'the modal room must not leave the clipboard empty: ' + JSON.stringify(copied));
  assert.ok(await pg.getByText('Link copied').isVisible());
  await close();
});

test('tips: Settings → Relays saves a TNK address and label (node errors inline); the host chip opens address, QR and Copy', async () => {
  const { pg, ids, w, close } = await fresh();
  const mara = w.relayTips.get(w.accounts.find((a) => a.handle === 'mara').key);
  await go(pg, 'settings/relays');
  await pg.locator('.tip-set').scrollIntoViewIfNeeded();
  assert.equal(await pg.getByRole('button', { name: 'Save', exact: true }).isDisabled(), true, 'nothing to save yet');
  assert.equal(await pg.locator('.tip-set').getByRole('button', { name: 'Remove' }).count(), 0);
  // The preview follows the label.
  await pg.getByRole('radio', { name: 'Send TNK' }).click();
  assert.equal((await pg.locator('.tip-chip.demo').innerText()).trim(), 'Send TNK');
  await pg.fill('#rs-tip', 'trac1nope');
  await pg.getByRole('button', { name: 'Save', exact: true }).click();
  await pg.waitForSelector('#rs-tip-err >> text=Not a Trac mainnet address');
  assert.equal(await pg.locator('#rs-tip').getAttribute('aria-invalid'), 'true');
  assert.equal(w.relaySettings.tip, null);
  const mine = 'trac1' + 'q'.repeat(58);
  await pg.fill('#rs-tip', mine);
  assert.equal(await pg.locator('#rs-tip-err').count(), 0, 'typing clears the error');
  await pg.getByRole('radio', { name: 'Buy me a coffee' }).click();
  await pg.getByRole('button', { name: 'Save', exact: true }).click();
  await pg.locator('.tip-set').getByRole('button', { name: 'Remove' }).waitFor();
  assert.deepEqual(w.relaySettings.tip, { address: mine, label: 'coffee' });

  // A host with a tip address: the chip on their avatar; the popover has the address, a QR code and Copy.
  await pg.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await pg.evaluate(() => { navigator.clipboard.writeText = () => Promise.reject(new DOMException('blocked', 'NotAllowedError')); });
  await join(pg, ids.voice);
  const host = pg.locator('.vgrid .rtile').first();
  assert.equal((await host.locator('.tip-chip').innerText()).trim(), 'Buy me a coffee');
  assert.equal(await pg.locator('.room-d .tip-chip').count(), 1, 'only the host has a chip');
  await host.locator('.tip-chip').click();
  await pg.waitForSelector('.tip-pop .tip-qr path');
  assert.equal(await pg.locator('.tip-pop .tip-addr').getAttribute('title'), mara.address);
  assert.match(await pg.locator('.tip-pop code').innerText(), /^trac1\w{5}…\w{8}$/);
  await pg.getByRole('button', { name: 'Copy address' }).click();
  await pg.waitForTimeout(300);
  assert.equal(await pg.evaluate(() => navigator.clipboard.readText()), mara.address);
  assert.ok(await pg.getByText('Address copied').isVisible());
  await pg.keyboard.press('Escape');
  await pg.waitForSelector('.tip-pop', { state: 'detached' });
  await pg.keyboard.press('Escape');
  await pg.waitForSelector('.dock');
  // No tip address, no chip (private room host).
  await join(pg, ids.priv);
  assert.equal(await pg.locator('.room-d .tip-chip').count(), 0);
  await pg.keyboard.press('Escape');
  await pg.waitForSelector('.dock');
  // Video: the chip sits on the host's video tile.
  await join(pg, ids.video);
  await pg.waitForSelector('.vidgrid .vt .tip-chip >> text=Tip me');

  // Remove.
  await pg.keyboard.press('Escape');
  await go(pg, 'settings/relays');
  await pg.locator('.tip-set').getByRole('button', { name: 'Remove' }).click();
  await pg.waitForFunction(() => document.querySelector('#rs-tip')?.value === '');
  assert.equal(w.relaySettings.tip, null);
  assert.deepEqual(pg.errors.filter((e) => !/400/.test(e)), []);
  await close();
});

test('inside AgentHub: a live Relay asks to keep running; docked, only the mini player shows and opens Rocket again', async () => {
  const { pg, server, ids, close } = await fresh();
  await pg.goto(`http://127.0.0.1:${server.port}/dev/hub?allow=1`);
  // The parent stands in for AgentHub (page/lib/kept.js): it records what the frame asks.
  await pg.evaluate(() => { window.hubGot = []; addEventListener('message', (e) => { if (e.data?.type?.startsWith('agenthub:')) window.hubGot.push(e.data); }); });
  const frame = await (await pg.waitForSelector('iframe')).contentFrame();
  await frame.waitForSelector('.app');
  await frame.evaluate((id) => { location.hash = '#/relay/' + id; }, ids.voice);
  await frame.locator('.rcard .btn.primary').click();
  await frame.waitForSelector('.room-d[open] .room-bar');
  const got = (type) => pg.evaluate((t) => window.hubGot.filter((m) => m.type === t), type);
  assert.ok(await until(async () => (await got('agenthub:keep')).some((m) => m.on === true && m.label === 'In a Relay')), 'asks to be kept while live');
  // The hub docks the page: only the mini player, the room sheet folds away, the Relay keeps going.
  await pg.evaluate(() => document.querySelector('iframe').contentWindow.postMessage({ type: 'agenthub:docked', on: true }, '*'));
  await frame.waitForSelector('body.hub-docked .dock');
  assert.equal(await frame.locator('.room-d[open]').count(), 0);
  assert.equal(await frame.locator('.app').isVisible(), false, 'the rest of Rocket is hidden in the dock');
  assert.ok(await frame.locator('.dock').isVisible());
  await frame.locator('.dock-open').click();
  assert.ok(await until(async () => (await got('agenthub:navigate')).some((m) => m.route === '#/app/intercom-rocket')), 'the mini player opens Rocket in the hub');
  await pg.evaluate(() => document.querySelector('iframe').contentWindow.postMessage({ type: 'agenthub:docked', on: false }, '*'));
  await frame.waitForSelector('.room-d[open] .room-bar');
  assert.equal(await frame.locator('body.hub-docked').count(), 0);
  // Leaving the Relay releases the frame.
  await frame.getByRole('button', { name: 'Leave' }).click();
  assert.ok(await until(async () => (await got('agenthub:keep')).at(-1)?.on === false), 'released after leaving');
  await close();
});
