// Relays end to end: three real Rocket nodes on a private DHT, each with its real HTTP server and page, the real
// media engine in chrome-headless-shell with fake microphone and camera. No fixtures, no fake rooms.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { SHELL, DESKTOP, settle } from './lib.mjs';
import { fixture, tool, until } from '../../test/fixture.js';
import { callTool } from '../../src/tools.js';
import { serve } from '../../src/server.js';

const DHT = Number(process.env.RELAY_LIVE_DHT_PORT ?? 7820);
const HTTP = DHT + 20;
const AGENT = { kind: 'agent', id: 'e2e-agent' };
let browser, scratch;
before(async () => {
  scratch = mkdtempSync(join(process.env.ROCKET_TEST_DIR ?? tmpdir(), 'relay-live-'));
  browser = await chromium.launch({ executablePath: SHELL, env: { ...process.env, TMPDIR: scratch },
    args: ['--use-fake-device-for-media-stream=fps=30', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'] });
});
after(async () => { await browser?.close(); rmSync(scratch, { recursive: true, force: true }); });

async function web(t, node, name, port) {
  const dataDir = mkdtempSync(join(scratch, name + '-http-'));
  const http = await serve(node.extension, { port, dataDir });
  t.after(() => http.close());
  const base = `http://127.0.0.1:${http.port}/`;
  const token = readFileSync(join(dataDir, 'owner-token'), 'utf8').trim();
  const res = await fetch(base + 'api/v1/ticket', { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: '{}' });
  const url = (await res.json()).data.url;
  const context = await browser.newContext({ ...DESKTOP, reducedMotion: 'reduce', locale: 'en-US', permissions: ['microphone', 'camera'] });
  t.after(() => context.close().catch(() => {}));
  const pg = await context.newPage();
  pg.errors = [];
  pg.on('pageerror', e => pg.errors.push(name + ' pageerror: ' + e.message));
  pg.on('console', m => { if (m.type() === 'error' && !/404 \(Not Found\)/.test(m.text())) pg.errors.push(name + ' console: ' + m.text()); });
  await pg.goto(url);
  await pg.waitForSelector('.app');
  await settle(pg);
  return pg;
}

async function go(pg, route) { await pg.evaluate(r => { location.hash = '#/' + r; }, route); await settle(pg); }

async function openRoom(pg, id) {
  await go(pg, 'relay/' + id);
  await pg.locator('.rcard .btn.primary').first().click();
  await pg.waitForSelector('.room-d[open] .room-bar', { timeout: 20000 });
}

// Voice tiles ring the avatar; video tiles mark the whole tile.
const speaking = (pg, name) => pg.waitForFunction(n => [...document.querySelectorAll('.room-d .rtile, .room-d .vt, .replay .rtile')]
  .some(t => t.textContent.includes(n) && (t.querySelector('.t-ring.speaking') || t.classList.contains('speaking'))), name, { timeout: 30000 });

async function people(env) {
  const [a, b, c] = [await env.node('host'), await env.node('guest'), await env.node('third')];
  await until(() => [a, b, c].every(n => n.transport.peerCount() >= 2), { timeout: 30000 });
  for (const [n, handle] of [[a, 'hostess'], [b, 'guesty'], [c, 'thirdy']]) await tool(n, 'profile', { set: { handle, name: handle } }).catch(() => {});
  for (const x of [a, b, c]) for (const y of [a, b, c]) if (x !== y) await tool(x, 'follow', { key: y.publicKey });
  return [a, b, c];
}

test('public recorded voice Relay across three nodes: speak, listen, request, comment, keep, end, replay; agents never mic', { timeout: 400000 }, async t => {
  const env = await fixture(t, { dhtPort: DHT, name: 'relay-live' });
  const [a, b, c] = await people(env);
  const [pa, pb, pc] = [await web(t, a, 'host', HTTP), await web(t, b, 'guest', HTTP + 1), await web(t, c, 'third', HTTP + 2)];

  // Host starts a recorded voice Relay from the page.
  await pa.locator('main .composer [aria-label="Start a Relay"]').click();
  await pa.fill('#rs-title', 'Live e2e voice');
  await pa.getByRole('switch', { name: 'Record' }).click();
  await pa.locator('dialog[open] button[type=submit]').click();
  await pa.waitForSelector('.room-d[open] .room-bar', { timeout: 20000 });
  const { relays } = await tool(a, 'relay_list', { scope: 'mine' });
  const relay = relays.find(r => r.title === 'Live e2e voice');
  assert.ok(relay, 'the host node lists the new Relay');
  assert.equal(relay.state, 'live');
  await pa.locator('.rb.mic').click();
  await pa.getByRole('button', { name: 'Turn on mic' }).click();
  await pa.waitForSelector('.rb.mic.on');

  // The others learn about it over the network and hear the host.
  await until(async () => (await tool(b, 'relay_list', { scope: 'live' })).relays.some(r => r.id === relay.id && r.state === 'live'), { timeout: 40000 });
  await until(async () => (await tool(c, 'relay_list', { scope: 'live' })).relays.some(r => r.id === relay.id && r.state === 'live'), { timeout: 40000 });
  await openRoom(pb, relay.id);
  await openRoom(pc, relay.id);
  await speaking(pb, 'hostess');
  await speaking(pc, 'hostess');
  // Third node keeps a copy while it listens.
  await pc.getByRole('switch', { name: /Keep a copy/ }).click();
  await until(async () => (await tool(c, 'relay_show', { id: relay.id })).relay.me.keeping, { timeout: 10000 });

  // Agents: may read, schedule and comment, never join media.
  const agentJoin = await callTool(a.extension, AGENT, 'relay_join', { id: relay.id });
  assert.equal(agentJoin.ok, false, 'agents never get a media grant');
  await tool(b, 'owner_settings', { set: { agents: { [AGENT.id]: { posting: true, replies: true } } } });
  const agentComment = await callTool(b.extension, AGENT, 'relay_comment', { id: relay.id, text: 'Agent note from the e2e run' });
  assert.equal(agentComment.ok, true, 'agents may comment: ' + agentComment.error?.message);

  // Guest asks to speak, host accepts, guest speaks and the host hears the guest.
  await pb.getByRole('button', { name: 'Request to speak' }).click();
  await pa.waitForSelector('.reqbar', { timeout: 30000 });
  await pa.locator('.reqbar').click();
  await pa.getByRole('button', { name: /^Accept / }).first().click();
  await pa.keyboard.press('Escape');
  await pb.waitForSelector('.rb.mic', { timeout: 30000 });
  await pb.locator('.rb.mic').click();
  await pb.getByRole('button', { name: 'Turn on mic' }).click();
  await pb.waitForSelector('.rb.mic.on');
  await speaking(pa, 'guesty');
  await speaking(pc, 'guesty');

  // A public comment is a reply to the Relay post and reaches the others.
  await pc.getByRole('button', { name: 'Comments', exact: true }).click();
  await pc.fill('#rc-ta', 'Hello from the third node');
  await pc.keyboard.press('Enter');
  await until(async () => (await tool(a, 'relay_comments', { id: relay.id })).comments?.some(x => (x.untrustedText ?? x.text ?? '').includes('Hello from the third node')), { timeout: 30000 });
  await pc.keyboard.press('Escape');

  await new Promise(r => setTimeout(r, 12000)); // a few recording chunks

  await pa.getByRole('button', { name: 'End', exact: true }).click();
  await pa.getByRole('button', { name: 'End Relay' }).click();
  await pa.waitForSelector('.room-msg.ended', { timeout: 20000 });
  await until(async () => (await tool(c, 'relay_show', { id: relay.id })).relay.state === 'ended', { timeout: 30000 });

  // The kept copy completes and is byte-identical to the host's recording (same chunks, so it seeds the same file).
  const rec = async n => (await tool(n, 'relay_show', { id: relay.id })).relay.recording;
  await until(async () => (await rec(c)).progress === 1, { timeout: 90000 });
  const digest = async n => {
    const h = createHash('sha256');
    let frames = 0;
    for await (const frame of n.extension.relays.recordSource(relay.id)) { h.update(frame); frames++; }
    return { hash: h.digest('hex'), frames };
  };
  const [hostCopy, keptCopy] = [await digest(a), await digest(c)];
  assert.ok(hostCopy.frames > 100, 'the recording holds media frames: ' + hostCopy.frames);
  assert.deepEqual(keptCopy, hostCopy, 'kept copy is byte-identical');
  assert.equal((await rec(c)).bytes, (await rec(a)).bytes);

  // Replay from the keeper's page plays.
  await go(pc, 'relay/' + relay.id + '/replay');
  await pc.locator('.rp-play:not([disabled])').click({ timeout: 30000 });
  await pc.waitForFunction(() => Number(document.querySelector('.rp-range')?.value) >= 2000, null, { timeout: 30000 });
  await speaking(pc, 'hostess').catch(() => {}); // rings follow replay levels when the player reports them

  for (const pg of [pa, pb, pc]) assert.deepEqual(pg.errors, []);
});

const videoDrawn = (pg, name) => pg.waitForFunction(n => {
  const c = document.querySelector(`.room-d canvas[aria-label="Video of ${n}"]`);
  if (!c || !c.width) return false;
  const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
  let lit = 0;
  for (let i = 0; i < d.length; i += 400) if (d[i] + d[i + 1] + d[i + 2] > 40) lit++;
  return lit > 20;
}, name, { timeout: 40000 });

test('private recorded video Relay: invite notification, camera across nodes, sealed comments, outsider kept out, removal re-keys', { timeout: 400000 }, async t => {
  const env = await fixture(t, { dhtPort: DHT + 40, name: 'relay-live-p' });
  const [a, b, c] = await people(env);
  const [pa, pb] = [await web(t, a, 'host', HTTP + 10), await web(t, b, 'guest', HTTP + 11)];

  const { relay } = await tool(a, 'relay_start', { title: 'Private e2e video', kind: 'video', audience: 'private', record: true, invite: [b.publicKey] });
  assert.equal(relay.audience, 'private');
  await openRoom(pa, relay.id);
  await pa.locator('.rb.mic').click();
  await pa.getByRole('button', { name: 'Turn on mic' }).click();
  await pa.waitForSelector('.rb.mic.on');
  await pa.getByRole('button', { name: 'Turn camera on' }).click();
  await pa.waitForSelector('[aria-label="Turn camera off"]');

  // The invitee gets a sealed invite as a notification and joins from it.
  await until(async () => (await tool(b, 'notifications', {})).items?.some?.(n => n.kind === 'relay_invite') ||
    JSON.stringify(await tool(b, 'notifications', {})).includes('relay_invite'), { timeout: 60000 });
  await go(pb, 'notifications');
  const row = pb.locator('.k-relay_invite').first();
  await row.waitFor({ timeout: 20000 });
  await row.getByRole('button', { name: 'Join' }).click();
  await pb.waitForSelector('.room-d[open] .room-bar', { timeout: 30000 });
  await speaking(pb, 'hostess');
  await videoDrawn(pb, 'hostess');

  // An outsider learns nothing and cannot join.
  const outside = await callTool(c.extension, { kind: 'owner' }, 'relay_join', { id: relay.id });
  assert.equal(outside.ok, false, 'a node without the invite cannot join');
  const outsideShow = await callTool(c.extension, { kind: 'owner' }, 'relay_show', { id: relay.id });
  assert.equal(outsideShow.ok, false, 'a node without the invite cannot read the Relay');

  // Private comments: members only, never a public post.
  await pb.getByRole('button', { name: 'Comments', exact: true }).click();
  await pb.fill('#rc-ta', 'Sealed hello from the guest');
  await pb.keyboard.press('Enter');
  await until(async () => (await tool(a, 'relay_comments', { id: relay.id })).comments?.some(x => JSON.stringify(x).includes('Sealed hello from the guest')), { timeout: 30000 });
  for (const n of [a, b, c]) {
    const feed = await tool(n, 'feed_read', { scope: 'latest' });
    assert.ok(!JSON.stringify(feed).includes('Sealed hello'), 'private comments never reach a public feed');
  }
  await new Promise(r => setTimeout(r, 8000)); // recorded chunks

  // Removing the guest closes their room and rotates the key.
  const before = (await tool(a, 'relay_show', { id: relay.id })).relay.private.epoch;
  await tool(a, 'relay_remove', { id: relay.id, key: b.publicKey });
  await until(async () => (await tool(a, 'relay_show', { id: relay.id })).relay.private.epoch > before, { timeout: 30000 });
  await until(async () => { const r = await callTool(b.extension, { kind: 'owner' }, 'relay_show', { id: relay.id }); return !r.ok || r.data.relay.me.removed; }, { timeout: 30000 });

  await pa.getByRole('button', { name: 'End', exact: true }).click();
  await pa.getByRole('button', { name: 'End Relay' }).click();
  await pa.waitForSelector('.room-msg.ended', { timeout: 20000 });

  // The host replays the sealed recording straight from the ended room.
  await pa.getByRole('button', { name: 'Play recording' }).click();
  await pa.waitForSelector('.replay', { timeout: 20000 });
  await pa.locator('.rp-play:not([disabled])').click({ timeout: 30000 });
  await pa.waitForFunction(() => Number(document.querySelector('.rp-range')?.value) >= 2000, null, { timeout: 30000 });
  for (const pg of [pa, pb]) assert.deepEqual(pg.errors, []);
});

test('public video Relay quality across three nodes: steady audio, full-rate video, comments arrive live', { timeout: 400000 }, async t => {
  const env = await fixture(t, { dhtPort: DHT + 80, name: 'relay-live-q' });
  const [a, b, c] = await people(env);
  const [pa, pb, pc] = [await web(t, a, 'host', HTTP + 20), await web(t, b, 'guest', HTTP + 21), await web(t, c, 'third', HTTP + 22)];
  // Main-thread stalls on every page (they delay audio as much as the network does).
  for (const pg of [pa, pb, pc]) await pg.evaluate(() => {
    globalThis.longTasks = [];
    new PerformanceObserver(list => { for (const e of list.getEntries()) globalThis.longTasks.push(Math.round(e.duration)); })
      .observe({ type: 'longtask' });
  });
  const { relay } = await tool(a, 'relay_start', { title: 'Quality e2e video', kind: 'video', audience: 'public', record: true });
  await openRoom(pa, relay.id);
  await pa.locator('.rb.mic').click();
  await pa.getByRole('button', { name: 'Turn on mic' }).click();
  await pa.waitForSelector('.rb.mic.on');
  await pa.getByRole('button', { name: 'Turn camera on' }).click();
  await pa.waitForSelector('[aria-label="Turn camera off"]');
  for (const n of [b, c]) {
    await until(async () => (await tool(n, 'relay_list', { scope: 'live' })).relays.some(r => r.id === relay.id), { timeout: 40000 });
  }
  await openRoom(pb, relay.id);
  await openRoom(pc, relay.id);
  await pb.getByRole('button', { name: 'Request to speak' }).click();
  await pa.waitForSelector('.reqbar', { timeout: 30000 });
  await pa.locator('.reqbar').click();
  await pa.getByRole('button', { name: /^Accept / }).first().click();
  await pa.keyboard.press('Escape');
  await pb.waitForSelector('.rb.mic', { timeout: 30000 });
  await pb.locator('.rb.mic').click();
  await pb.getByRole('button', { name: 'Turn on mic' }).click();
  await pb.waitForSelector('.rb.mic.on');
  await pb.getByRole('button', { name: 'Turn camera on' }).click();
  await pb.waitForSelector('[aria-label="Turn camera off"]');
  await videoDrawn(pc, 'hostess');
  await videoDrawn(pc, 'guesty');
  await videoDrawn(pa, 'guesty');

  // A comment shows in the host's open comment panel at once (room channel), not after feed sync.
  await pa.getByRole('button', { name: 'Comments', exact: true }).click();
  await pc.getByRole('button', { name: 'Comments', exact: true }).click();
  await pc.fill('#rc-ta', 'Live comment from the third node');
  const sent = Date.now();
  await pc.keyboard.press('Enter');
  await pa.waitForSelector('.rcom-list >> text=Live comment from the third node', { timeout: 5000 });
  t.diagnostic('comment reached the host page in ' + (Date.now() - sent) + ' ms');

  // Measure 20 s of two speakers with camera and microphone (the fake microphone beeps, with silence between).
  const stats = pg => pg.evaluate(() => globalThis.rocketRelayStats?.());
  await new Promise(r => setTimeout(r, 4000));
  const before = await Promise.all([pa, pb, pc].map(stats));
  for (const pg of [pa, pb, pc]) await pg.evaluate(() => { globalThis.longTasks = []; });
  const WINDOW = 20_000;
  await new Promise(r => setTimeout(r, WINDOW));
  const after = await Promise.all([pa, pb, pc].map(stats));
  const longTasks = await Promise.all([pa, pb, pc].map(pg => pg.evaluate(() => globalThis.longTasks)));
  for (const [i, name] of ['host', 'guest', 'listener'].entries()) {
    const audio = Object.fromEntries(Object.keys(after[i].audio).map(k => [k, after[i].audio[k] - (before[i].audio[k] ?? 0)]));
    const fps = Object.fromEntries(Object.entries(after[i].videoFrames).map(([k, n]) => [k.slice(0, 6), +((n - (before[i].videoFrames[k] ?? 0)) / (WINDOW / 1000)).toFixed(1)]));
    t.diagnostic(name + ': audio ' + JSON.stringify(audio) + ' delay ' + after[i].delayMs + ' ms; video fps ' + JSON.stringify(fps) +
      '; long tasks ' + JSON.stringify(longTasks[i].filter(ms => ms >= 80)));
    assert.equal(audio.dropped, 0, name + ' dropped audio');
    assert.ok(audio.late <= 1, name + ' had late audio ' + audio.late);
    for (const [key, rate] of Object.entries(fps)) assert.ok(rate >= 25, name + ' video ' + key + ' at ' + rate + ' fps');
  }
  for (const pg of [pa, pb, pc]) assert.deepEqual(pg.errors, []);
});

test('reminder card: an agent schedules in UTC, the page shows the reader\'s local time; reminders are local', { timeout: 120000 }, async t => {
  const env = await fixture(t, { name: 'relay-live-tz' });
  const a = await env.node('solo');
  await tool(a, 'owner_settings', { set: { agents: { [AGENT.id]: { posting: true, replies: true } } } });
  const startsAt = new Date(Math.ceil((Date.now() + 3 * 3600_000) / 3600_000) * 3600_000).toISOString();
  const made = await callTool(a.extension, AGENT, 'relay_schedule', { title: 'Agent scheduled check-in', kind: 'voice', startsAt });
  assert.equal(made.ok, true, made.error?.message);
  const { relay } = made.data;
  assert.equal(relay.startsAt, startsAt, 'stored as the same UTC instant');
  assert.match(relay.startsAt, /Z$/);
  const agentPrivate = await callTool(a.extension, AGENT, 'relay_schedule', { title: 'Nope', kind: 'voice', audience: 'private', startsAt });
  assert.equal(agentPrivate.ok, false, 'agents schedule public Relays only');

  for (const timezoneId of ['Asia/Tokyo', 'America/Los_Angeles']) {
    const dataDir = mkdtempSync(join(scratch, 'tz-http-'));
    const http = await serve(a.extension, { port: 0, dataDir });
    t.after(() => http.close());
    const base = `http://127.0.0.1:${http.port}/`;
    const token = readFileSync(join(dataDir, 'owner-token'), 'utf8').trim();
    const res = await fetch(base + 'api/v1/ticket', { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: '{}' });
    const context = await browser.newContext({ ...DESKTOP, locale: 'en-US', timezoneId });
    t.after(() => context.close().catch(() => {}));
    const pg = await context.newPage();
    await pg.goto((await res.json()).data.url);
    await pg.waitForSelector('.app');
    await go(pg, 'relay/' + relay.id);
    const expected = await pg.evaluate(iso => new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(new Date(iso)), startsAt);
    const card = await pg.locator('.rcard').first().innerText();
    assert.ok(card.includes(expected), `${timezoneId}: card shows ${expected}: ${card}`);
    await pg.getByRole('button', { name: /Set reminder/ }).click();
    await until(async () => (await tool(a, 'relay_show', { id: relay.id })).relay.reminder === true, { timeout: 5000 });
    await pg.getByRole('button', { name: /Reminder set/ }).click();
    await until(async () => (await tool(a, 'relay_show', { id: relay.id })).relay.reminder === false, { timeout: 5000 });
  }
});

test('Settings → Relays on a real node: the storage cap shows its value (binary units) and the option list is readable', { timeout: 120000 }, async t => {
  const env = await fixture(t, { name: 'relay-live-cap' });
  const a = await env.node('solo');
  for (const colorScheme of ['dark', 'light']) {
    const dataDir = mkdtempSync(join(scratch, 'cap-http-'));
    const http = await serve(a.extension, { port: 0, dataDir });
    t.after(() => http.close());
    const base = `http://127.0.0.1:${http.port}/`;
    const token = readFileSync(join(dataDir, 'owner-token'), 'utf8').trim();
    const res = await fetch(base + 'api/v1/ticket', { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: '{}' });
    const context = await browser.newContext({ ...DESKTOP, colorScheme });
    t.after(() => context.close().catch(() => {}));
    const pg = await context.newPage();
    await pg.goto((await res.json()).data.url);
    await pg.waitForSelector('.app');
    await go(pg, 'settings/relays');
    await pg.waitForSelector('#rs-cap');
    const sel = await pg.evaluate(() => { const e = document.querySelector('#rs-cap'); const o = getComputedStyle(e.selectedOptions[0] ?? e);
      return { text: e.selectedOptions[0]?.textContent, color: getComputedStyle(e).color, bg: getComputedStyle(e).backgroundColor, ocolor: o.color, obg: o.backgroundColor }; });
    assert.equal(sel.text, '2 GB', colorScheme + ': the node default is selected');
    assert.notEqual(sel.color, sel.bg);
    assert.notEqual(sel.ocolor, sel.obg, colorScheme + ': option text differs from option background');
    await pg.selectOption('#rs-cap', { label: '5 GB' });
    await until(async () => (await tool(a, 'relay_settings', {})).capBytes === 5 * 1024 ** 3, { timeout: 5000 });
    await tool(a, 'relay_settings', { set: { capBytes: 2 * 1024 ** 3 } });
    // Microphone and camera lists show a value before the page may use the devices (no names yet) and after.
    const shown = () => pg.evaluate(() => ['#rs-mic', '#rs-cam'].map((q) => { const e = document.querySelector(q);
      return { q, text: e?.selectedOptions[0]?.textContent ?? '', color: e && getComputedStyle(e).color, bg: e && getComputedStyle(e).backgroundColor,
        options: e ? [...e.options].map((o) => o.textContent) : [] }; }));
    await pg.waitForSelector('#rs-mic');
    for (const d of await shown()) {
      assert.equal(d.text, 'System default', colorScheme + ' ' + d.q + ' shows the saved default');
      assert.ok(d.options.every(Boolean), colorScheme + ' ' + d.q + ' has a name for every option: ' + JSON.stringify(d.options));
      assert.notEqual(d.color, d.bg, colorScheme + ' ' + d.q + ' text differs from its background');
    }
    // Without permission the browser hides names and the page offers to ask (this test browser may grant at once).
    await context.grantPermissions(['microphone', 'camera']);
    const ask = pg.getByRole('button', { name: 'Show device names' });
    if (await ask.count()) await ask.click();
    await until(async () => (await shown()).every((d) => d.options.some((o) => /fake/i.test(o))), { timeout: 10000 });
    await pg.selectOption('#rs-mic', { index: 1 });
    await until(async () => (await tool(a, 'relay_settings', {})).mic !== '', { timeout: 5000 });
    assert.notEqual((await shown())[0].text, '', 'the chosen microphone shows its name');
    // Every list on the page reads: text colour differs from the background.
    const all = await pg.evaluate(() => [...document.querySelectorAll('select')].map((e) => [getComputedStyle(e).color, getComputedStyle(e).backgroundColor]));
    for (const [color, bg] of all) assert.notEqual(color, bg);
    await tool(a, 'relay_settings', { set: { mic: '', camera: '' } });
    await pg.screenshot({ path: join(process.env.ROCKET_SHOTS ?? scratch, 'settings-relays-' + colorScheme + '.png') });
  }
});
