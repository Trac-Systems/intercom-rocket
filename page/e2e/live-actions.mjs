// Drive the page's actions against two REAL Rocket daemons (dev/live.mjs seeded them). Reports what failed.
// node e2e/live-actions.mjs <runDir>
import { chromium } from 'playwright-core';
import { join } from 'node:path';
import { client } from '../../src/client.js';
import { SHELL, DESKTOP, settle } from './lib.mjs';

const run = process.argv[2];
const own = (n) => client(join(run, n), { kind: 'owner' });
const tool = (n, op, args = {}) => own(n)('POST', 'tools/' + op, args);
const until = async (f, ms = 20000) => { const end = Date.now() + ms; for (;;) { const v = await f().catch(() => null); if (v) return v; if (Date.now() > end) return null; await new Promise((r) => setTimeout(r, 400)); } };
const A = (await tool('a', 'profile')).profile, B = (await tool('b', 'profile')).profile;
const browser = await chromium.launch({ executablePath: SHELL });
const results = [];
const check = (name, ok, extra = '') => { results.push([ok ? 'ok ' : 'BAD', name, extra]); };

async function open(n) {
  const ctx = await browser.newContext({ ...DESKTOP, colorScheme: 'dark', reducedMotion: 'reduce' });
  const pg = await ctx.newPage();
  pg.errs = [];
  pg.on('pageerror', (e) => pg.errs.push('pageerror ' + e.message));
  pg.on('response', async (r) => { if (r.url().includes('/api/v1/') && r.status() >= 400) pg.errs.push(`${r.status()} ${r.url().replace(/^.*\/api\/v1/, '')} ${(await r.text().catch(() => '')).slice(0, 140)}`); });
  await pg.goto((await own(n)('POST', 'ticket', {})).url);
  await pg.waitForSelector('.app');
  pg.go = async (h) => { await pg.evaluate((x) => { location.hash = '#/' + x; }, h); await settle(pg); await pg.waitForTimeout(300); };
  return pg;
}
const a = await open('a'), b = await open('b');
try {
  const p3 = (await tool('b', 'feed_read', { scope: 'profile', key: B.key, limit: 20 })).posts.find((p) => /fees doubled/.test(p.untrustedText || ''));
  // B rates A's note in the thread.
  await b.go(`post/${B.key}/${encodeURIComponent(p3.id)}`);
  check('B sees A\'s note under the post', await b.locator('.notes .cxn').count() === 1);
  await b.locator('.notes .cxn').getByRole('button', { name: /Yes/ }).click().catch((e) => check('rate click', false, e.message));
  const rated = await until(async () => (await tool('a', 'post_notes', { key: B.key, id: p3.id })).notes[0].helpful === 1);
  check('rating reaches A', !!rated);
  // The rating comes back after a reload (Note.mine); a second click withdraws it on both nodes.
  await b.reload(); await b.waitForSelector('.app'); await settle(b); await b.waitForTimeout(300);
  check('B\'s rating survives a reload', await b.locator('.notes .cxn .chipbtn[aria-pressed="true"]').count() === 1);
  await b.locator('.notes .cxn').getByRole('button', { name: /Yes/ }).click();
  check('withdrawn rating reaches A', !!await until(async () => (await tool('a', 'post_notes', { key: B.key, id: p3.id })).notes[0].helpful === 0));
  await b.locator('.notes .cxn').getByRole('button', { name: /Yes/ }).click();
  await until(async () => (await tool('a', 'post_notes', { key: B.key, id: p3.id })).notes[0].helpful === 1);
  // A's own note shows as "You" with counts.
  await a.go(`post/${B.key}/${encodeURIComponent(p3.id)}`);
  check('A sees own note as You', /You/.test(await a.locator('.notes .cxn .nm').first().textContent().catch(() => '')));
  check('A cannot add a second note', await a.getByRole('button', { name: 'Add note' }).count() === 0);
  // A reports B's poll post from the card menu.
  await a.go('p/' + B.key);
  const card = a.locator('.post').filter({ hasText: 'Relay eu-2' }).first();
  await card.getByRole('button', { name: 'More' }).click();
  await a.getByRole('menuitem', { name: 'Report' }).click();
  await a.locator('dialog[open]').getByRole('button', { name: 'Report' }).click();
  await a.waitForTimeout(600);
  check('report accepted', !a.errs.some((e) => /peer_feedback|feed_signal/.test(e)), a.errs.join(' | '));
  await a.reload(); await a.waitForSelector('.app'); await settle(a); await a.waitForTimeout(300);
  await a.locator('.post').filter({ hasText: 'Relay eu-2' }).first().getByRole('button', { name: 'More' }).click();
  check('report reads back after a reload', await a.getByRole('menuitem', { name: 'Withdraw report' }).count() === 1);
  await a.getByRole('menuitem', { name: 'Withdraw report' }).click(); await a.waitForTimeout(500);
  check('report withdrawn', !(await tool('a', 'peer_feedback', { key: B.key, id: (await tool('a', 'feed_read', { scope: 'profile', key: B.key })).posts.find((p) => /Relay eu-2/.test(p.untrustedText || '')).id, read: true })).active);
  // Agent mark from the signed author kind: B's agent post is marked on A, B's own posts are not.
  const agentCard = a.locator('.post').filter({ hasText: 'Relay check 03:00' }).first();
  check('B\'s agent post arrives on A', !!await until(async () => { await a.go('p/' + B.key); return (await agentCard.count()) > 0; }, 25000));
  check('agent post carries the Agent mark on A', await agentCard.locator('.badge.agent').count() === 1);
  check('B\'s owner post has no mark on A', await a.locator('.post').filter({ hasText: 'Relay eu-2' }).first().locator('.badge.agent').count() === 0);
  // A's poll vote shows as A's (myVote).
  check('A\'s poll vote is shown', await a.locator('.post').filter({ hasText: 'Which timeline' }).first().locator('.po.res.mine').count() === 1);
  // Unlike from the page: the retraction reaches B.
  const likedCard = a.locator('.post').filter({ hasText: 'Relay eu-2' }).first();
  check('A sees its seeded like', await likedCard.locator('.act.lk[aria-pressed="true"]').count() === 1);
  await likedCard.locator('.act.lk').click();
  const p1 = (await tool('b', 'feed_read', { scope: 'profile', key: B.key })).posts.find((p) => /Relay eu-2/.test(p.untrustedText || ''));
  check('unlike reaches B', !!await until(async () => (await tool('b', 'feed_read', { scope: 'thread', key: B.key, id: p1.id })).posts[0].likes === 0, 25000));
  // B's Agent activity lists what the agent did and why.
  await b.go('agent');
  const acts = await b.locator('main').textContent();
  check('B\'s Agent activity shows the post and its reason', /Posted[\s\S]*scout[\s\S]*Hourly relay report/.test(acts));
  check('B\'s Agent activity shows the like', /Liked/.test(acts));
  // B subscribes to A's published mute list from A's profile.
  await b.go('p/' + A.key);
  await b.getByRole('tab', { name: 'Lists' }).click(); await settle(b);
  const sub = b.locator('.rowlink').filter({ hasText: 'Fee spam' }).getByRole('button', { name: 'Subscribe', exact: true });
  const seen = await until(async () => (await tool('b', 'lists', { key: A.key })).items.some((l) => l.purpose === 'mute'));
  if (seen) { await b.go('p/' + A.key); await b.getByRole('tab', { name: 'Lists' }).click(); await settle(b); }
  if (await sub.count()) { await sub.click(); await b.waitForTimeout(500); }
  check('B subscribed to A\'s mute list', (await tool('b', 'mute_list_use')).lists.length === 1, seen ? '' : 'list not propagated');
  await b.go('settings/feed');
  check('Settings › Feed lists the subscription', await b.locator('.setrow').filter({ hasText: 'Fee spam' }).count() === 1);
  await b.fill('#ts', '@mara'); await b.getByRole('button', { name: 'Trust', exact: true }).click(); await b.waitForTimeout(500);
  check('B trusts @mara', (await tool('b', 'ranking_settings')).trustSeeds.includes(A.key));
  // A posts, edits, B sees it live.
  await a.go('');
  await a.waitForSelector('dialog[open]', { state: 'detached' }).catch(() => {});
  await a.keyboard.press('n');
  await a.locator('dialog[open] textarea').fill('Posted from the page on a real node ' + new Date().toISOString().slice(11, 19) + ' #rocket');
  await a.locator('dialog[open] button.primary').click();
  await a.waitForTimeout(500);
  const mine = (await tool('a', 'feed_read', { scope: 'profile', key: A.key, limit: 5 })).posts.find((p) => /from the page/.test(p.untrustedText));
  check('A posted', !!mine);
  await b.go('');
  await b.getByRole('tab', { name: 'Latest' }).click();
  const live = await until(async () => (await b.locator('.post').filter({ hasText: 'from the page on a real node' }).count()) > 0, 25000);
  check('B timeline shows A\'s new post live', !!live);
  // Posting the same text again is a near-duplicate (409 duplicate), not a rate limit.
  await a.keyboard.press('n');
  await a.locator('dialog[open] textarea').fill(mine.untrustedText);
  await a.locator('dialog[open] button.primary').click();
  const dup = await until(async () => (await a.locator('.toast.on').textContent()) === 'Too similar to a post you just made', 5000);
  check('duplicate post explained', !!dup);
  a.errs = a.errs.filter((e) => !/^409 \/tools\/feed_post .*duplicate/.test(e));
  await a.keyboard.press('Escape');
  // DM from the page with delivery state.
  const conv = (await tool('a', 'dm_conversations')).conversations[0];
  await a.go('messages/' + conv.id);
  await a.fill('#dm-in', 'Sent from the page'); await a.keyboard.press('Enter');
  await a.waitForTimeout(800);
  const state = await a.locator('.bub-row.mine').last().textContent().catch(() => '');
  check('A DM shows a delivery state', /Queued|Delivered|Read/i.test(state) || (await a.locator('.bub-row.mine [data-tip]').count()) > 0, state.slice(0, 80));
  const got = await until(async () => (await tool('b', 'dm_messages', { conversation: conv.id })).messages.some((m) => m.untrustedText === 'Sent from the page'), 25000);
  check('B receives the DM', !!got);
  // Community: A joins B's community through the page, then posts there.
  const c = (await until(async () => (await tool('a', 'communities')).items.find((x) => x.untrustedName === 'Relay operators'))) || null;
  if (c) {
    await a.go('communities/' + c.id);
    if (!c.joined) await a.locator('.chead').getByRole('button', { name: 'Join' }).click();
    await a.waitForSelector('main .composer', { timeout: 5000 }).catch(() => {});
    check('A joined and sees the community composer', await a.locator('main .composer').count() === 1);
  } else check('community propagated to A', false);
  // Like + bookmark on B's post.
  await a.go('p/' + B.key);
  const lk = a.locator('.post').filter({ hasText: 'Which timeline' }).first();
  await lk.locator('.act.bm').click(); await a.waitForTimeout(400);
  check('bookmark saved', (await tool('a', 'bookmarks')).posts.length >= 1);
} catch (e) { check('script', false, e.message); }
for (const [n, pg] of [['A', a], ['B', b]]) check(`${n} no API errors`, pg.errs.length === 0, pg.errs.join(' | '));
await browser.close();
for (const r of results) console.log(r.join('  '));
process.exitCode = results.some((r) => r[0] === 'BAD') ? 1 : 0;
