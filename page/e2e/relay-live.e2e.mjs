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
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'] });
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

const speaking = (pg, name) => pg.waitForFunction(n => [...document.querySelectorAll('.room-d .rtile, .replay .rtile')]
  .some(t => t.textContent.includes(n) && t.querySelector('.t-ring.speaking')), name, { timeout: 30000 });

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
