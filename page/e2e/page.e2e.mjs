// Behaviour tests against the fixture server in chrome-headless-shell.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setup, open, go, settle, DESKTOP, PHONE, R } from './lib.mjs';

let env;
before(async () => { env = await setup(); });
after(async () => { await env?.close(); });
const page = (o) => open(env.browser, env.base, env.server, o);

test('ticket is exchanged and removed from the URL; no ticket shows the sign-in gate', async () => {
  const pg = await page();
  assert.ok(!pg.url().includes('ticket='));
  await pg.context().close();
  const ctx = await env.browser.newContext();
  const p2 = await ctx.newPage();
  await p2.goto(env.base);
  await p2.waitForSelector('.gate');
  assert.match(await p2.textContent('.gate'), /not signed in/);
  await ctx.close();
});

test('untrusted markup renders as text', async () => {
  const pg = await page({ route: 'explore?q=markup' });
  await pg.waitForSelector('.post');
  assert.match(await pg.textContent('.post .txt'), /<img src=x onerror=alert\(1\)>/);
  assert.equal(await pg.locator('.post .txt img, .post .txt script, .post .txt b').count(), 0);
  assert.deepEqual(pg.errors, []);
  await pg.context().close();
});

test('long lists are virtual', async () => {
  const pg = await page();
  await pg.getByRole('tab', { name: 'Latest' }).click();
  await settle(pg);
  for (let i = 0; i < 6; i++) { await pg.mouse.wheel(0, 4000); await pg.waitForTimeout(250); }
  await settle(pg);
  const rendered = await pg.locator('.vrow').count();
  const padTop = await pg.locator('.vlist').evaluate((el) => parseFloat(el.style.paddingTop));
  assert.ok(rendered < 45, `rendered ${rendered} rows`);
  assert.ok(padTop > 2000, `padTop ${padTop}`);
  await pg.context().close();
});

test('compose posts and the timeline updates live', async () => {
  const pg = await page();
  await pg.getByRole('tab', { name: 'Latest' }).click();
  await settle(pg);
  await pg.keyboard.press('n');
  const box = pg.locator('dialog[open] textarea');
  await box.fill('Hello from the e2e test #rocket');
  await pg.locator('dialog[open] button.primary').click();
  await pg.waitForSelector('dialog[open]', { state: 'detached' });
  await pg.waitForFunction(() => document.querySelector('.post .txt')?.textContent.includes('Hello from the e2e test'));
  const own = pg.locator('.post').first();
  await own.locator('[aria-label="More"]').click();
  assert.equal(await pg.getByRole('menuitem', { name: 'Edit' }).count(), 1);
  await pg.keyboard.press('Escape');
  await pg.context().close();
});

test('like, bookmark and why-this-post', async () => {
  const pg = await page();
  await pg.waitForSelector('.post .act.lk[aria-pressed="false"]');
  const i = await pg.evaluate(() => [...document.querySelectorAll('.post')].findIndex((x) => x.querySelector('.act.lk').getAttribute('aria-pressed') === 'false'));
  const p = pg.locator('.post').nth(i);
  const like = p.locator('.act.lk');
  const before = Number((await like.textContent()).trim() || 0);
  await like.click();
  await pg.waitForFunction(([j, n]) => Number(document.querySelectorAll('.post')[j].querySelector('.act.lk').textContent.trim()) === n + 1, [i, before]);
  const was = await p.locator('.act.bm').getAttribute('aria-pressed');
  await p.locator('.act.bm').click();
  assert.equal(await p.locator('.act.bm').getAttribute('aria-pressed'), was === 'true' ? 'false' : 'true');
  await p.locator('.why-b').click();
  await pg.waitForSelector('.why');
  assert.match(await pg.textContent('.why'), /Why you see this[\s\S]*Affinity[\s\S]*Trust/);
  await pg.keyboard.press('Escape');
  assert.equal(await pg.locator('.why').count(), 0);
  await pg.context().close();
});

test('DM send shows delivery state; requests can be accepted', async () => {
  const pg = await page({ route: R.dm('mara') });
  await pg.fill('#dm-in', 'Ping from e2e');
  await pg.keyboard.press('Enter');
  await pg.waitForFunction(() => [...document.querySelectorAll('.bub-row.mine')].some((r) => r.textContent.includes('Ping from e2e') && /Queued|Delivered/.test(r.textContent)));
  await go(pg, 'messages');
  await pg.getByRole('tab', { name: /Requests/ }).click();
  await settle(pg);
  await pg.locator('.conv').first().click();
  await settle(pg);
  await pg.getByRole('button', { name: 'Accept' }).click();
  await pg.waitForSelector('.request-bar', { state: 'detached' });
  await pg.context().close();
});

test('keyboard: skip link, shortcuts and dialogs', async () => {
  const pg = await page();
  await pg.keyboard.press('Tab');
  assert.equal(await pg.evaluate(() => document.activeElement.className), 'skip');
  await pg.keyboard.press('Escape');
  await pg.keyboard.press('n');
  await pg.waitForSelector('dialog[open]');
  assert.equal(await pg.evaluate(() => document.activeElement.tagName), 'TEXTAREA');
  await pg.keyboard.press('Escape');
  await pg.waitForSelector('dialog[open]', { state: 'detached' });
  await pg.keyboard.press('/');
  await pg.waitForFunction(() => location.hash.startsWith('#/explore'));
  await pg.context().close();
});

test('settings change owner controls, muted words and ranking', async () => {
  const pg = await page({ route: 'settings/agents' });
  const sw = pg.getByRole('switch', { name: 'claude-code Messages' });
  assert.equal(await sw.getAttribute('aria-checked'), 'false');
  await sw.click();
  await pg.waitForFunction(() => document.querySelector('[aria-label="claude-code Messages"]').getAttribute('aria-checked') === 'true');
  assert.equal(env.server.world.owner.agents['claude-code'].dm, true);
  await go(pg, 'settings/feed');
  await pg.fill('#mw', 'moon');
  await pg.getByRole('button', { name: 'Mute', exact: true }).click();
  await pg.waitForSelector('[aria-label="Unmute moon"]');
  await pg.locator('#w-like').fill('2');
  await pg.getByRole('button', { name: 'Save' }).click();
  await pg.waitForFunction(() => document.querySelector('.toast.on'));
  assert.equal(env.server.world.weights.like, 2);
  await pg.context().close();
});

test('phone layout has no horizontal scroll and uses the bottom bar', async () => {
  const pg = await page({ device: PHONE });
  assert.ok(await pg.locator('.bottombar').isVisible());
  assert.ok(!(await pg.locator('.nav').isVisible()));
  for (const r of ['', R.dm('trac_oracle'), 'p/@relay_scout', 'settings/feed', 'agent', 'explore?q=trac']) {
    await go(pg, r);
    assert.equal(await pg.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0, r);
  }
  await pg.context().close();
});

test('runs inside the AgentHub iframe sandbox', async () => {
  const ctx = await env.browser.newContext({ ...DESKTOP });
  const pg = await ctx.newPage();
  await pg.goto(env.base + 'dev/hub');
  const f = pg.frameLocator('iframe');
  await f.locator('.app').waitFor();
  await f.locator('.post').first().waitFor();
  await f.getByRole('tab', { name: 'Following' }).click();
  await f.locator('.post').first().waitFor();
  await ctx.close();
});

test('a scrolled reader gets a New posts pill instead of a jump', async () => {
  const pg = await page();
  await pg.getByRole('tab', { name: 'Latest' }).click();
  await settle(pg);
  await pg.mouse.wheel(0, 3000);
  await pg.waitForTimeout(300);
  const w = env.server.world;
  w.mk(w.accounts[3], Date.now(), { untrustedText: 'Fresh post while you read' });
  env.server.change('feed');
  await pg.waitForSelector('.newposts');
  assert.ok(!(await pg.textContent('main')).includes('Fresh post while you read'));
  await pg.click('.newposts');
  await pg.waitForFunction(() => document.querySelector('.post .txt')?.textContent.includes('Fresh post while you read'));
  await pg.context().close();
});

test('tabs move with arrow keys', async () => {
  const pg = await page();
  await pg.getByRole('tab', { name: 'For you' }).focus();
  await pg.keyboard.press('ArrowRight');
  assert.equal(await pg.getByRole('tab', { name: 'Following' }).getAttribute('aria-selected'), 'true');
  await pg.keyboard.press('End');
  assert.equal(await pg.getByRole('tab', { name: 'Latest' }).getAttribute('aria-selected'), 'true');
  await pg.context().close();
});

test('context notes: shown on the card, rated and added in the thread', async () => {
  const w = env.server.world;
  const [k] = [...w.notes.keys()].filter((x) => w.notes.get(x).some((n) => n.bridging));
  const [key, id] = k.split('/');
  const author = w.byKey.get(key).handle;
  const pg = await page({ route: 'p/@' + author });
  await pg.waitForSelector('.cnote');
  assert.match(await pg.textContent('.cnote'), /wash trades/);
  await go(pg, `post/${key}/${id}`);
  await pg.waitForSelector('.notes .cxn');
  assert.equal(await pg.locator('.notes .cxn').count(), 2);
  assert.equal(await pg.locator('.notes .cxn.shown .badge.good').count(), 1);
  const second = pg.locator('.notes .cxn').filter({ hasText: 'source is not named' });
  const before = w.notes.get(k).find((n) => /source/.test(n.untrustedText)).helpful;
  await second.getByRole('button', { name: /Yes/ }).click();
  await pg.waitForFunction(() => document.querySelector('.notes .cxn:not(.shown) .chipbtn[aria-pressed="true"]'));
  assert.equal(w.notes.get(k).find((n) => /source/.test(n.untrustedText)).helpful, before + 1);
  await pg.getByRole('button', { name: 'Add note' }).click();
  await pg.fill('#note-ta', 'Volume source: example.org/venue-report');
  await pg.locator('dialog[open] button.primary').click();
  await pg.waitForFunction(() => document.querySelectorAll('.notes .cxn').length === 3);
  assert.ok(w.notes.get(k).some((n) => n.key === w.me.key));
  assert.equal(await pg.getByRole('button', { name: 'Add note' }).count(), 0);
  assert.deepEqual(pg.errors, []);
  await pg.context().close();
});

test('reports are signed; mute lists can be made and subscribed; trust seeds change', async () => {
  const w = env.server.world;
  const pg = await page({ route: 'p/@ledger_lens' });
  const post = pg.locator('.post').filter({ hasNot: pg.locator('.ctx') }).first();
  const href = await post.locator('a.tm').getAttribute('href');
  await post.getByRole('button', { name: 'More' }).click();
  await pg.getByRole('menuitem', { name: 'Report' }).click();
  await pg.locator('dialog[open]').getByRole('button', { name: 'Report' }).click();
  await pg.waitForFunction(() => document.querySelector('.toast.on')?.textContent === 'Reported');
  const [, , key, id] = href.split('/');
  assert.ok(w.feedback.some((f) => f.key === key && f.id === decodeURIComponent(id)));
  assert.ok(w.signals.some((s) => s.action === 'report' && s.key === key));
  // Someone else's mute list: subscribed from the start, unsubscribe and subscribe again from their profile.
  await go(pg, 'p/@noor');
  await pg.getByRole('tab', { name: 'Lists' }).click(); await settle(pg);
  const row = pg.locator('.rowlink').filter({ hasText: 'Rug and airdrop spam' });
  await row.getByRole('button', { name: 'Subscribed' }).click();
  await pg.waitForFunction(() => [...document.querySelectorAll('.rowlink button')].some((b) => b.textContent === 'Subscribe'));
  assert.equal(w.muteSubs.length, 0);
  await row.getByRole('button', { name: 'Subscribe', exact: true }).click();
  await pg.waitForFunction(() => [...document.querySelectorAll('.rowlink button')].some((b) => b.textContent === 'Subscribed'));
  assert.equal(w.muteSubs.length, 1);
  // Their list opens with its accounts.
  await row.click(); await settle(pg);
  assert.match(await pg.textContent('.chead'), /Mute list · 3 accounts/);
  // My own mute list.
  await go(pg, 'lists');
  await pg.getByRole('button', { name: 'New list' }).click();
  await pg.getByRole('radio', { name: 'Mute list' }).click();
  await pg.locator('dialog[open] .field input').first().fill('Price spam');
  await pg.locator('dialog[open] button.primary').click();
  await pg.waitForSelector('dialog[open]', { state: 'detached' });
  assert.equal(w.lists.find((l) => l.untrustedName === 'Price spam')?.purpose, 'mute');
  // Trust seeds in Settings › Feed.
  await go(pg, 'settings/feed');
  await pg.fill('#ts', '@mara');
  await pg.getByRole('button', { name: 'Trust', exact: true }).click();
  await pg.waitForFunction(() => document.querySelectorAll('.setrow.seed').length === 4);
  assert.equal(w.trustSeeds.length, 4);
  await pg.getByRole('button', { name: 'Stop trusting @mara' }).click();
  await pg.waitForFunction(() => document.querySelectorAll('.setrow.seed').length === 3);
  assert.deepEqual(pg.errors, []);
  await pg.context().close();
});

test('a community feed opens after joining', async () => {
  const w = env.server.world;
  const c = w.communities.find((x) => !x.joined);
  const pg = await page({ route: 'communities/' + c.id });
  assert.match(await pg.textContent('main'), /Join to read and post/);
  await pg.locator('.chead').getByRole('button', { name: 'Join' }).click();
  await pg.waitForSelector('main .composer');
  await settle(pg);
  assert.deepEqual(pg.errors, []);
  await pg.context().close();
});

test('For You keeps the posts being read after they are marked seen; new ones come through the pill', async () => {
  const w = env.server.world;
  const pg = await page();
  await pg.getByRole('tab', { name: 'For you' }).click(); await settle(pg);
  const first = await pg.locator('.post a.tm').first().getAttribute('href');
  await pg.waitForTimeout(2200); // feed_seen fires after 1.5 s and the node emits a feed change
  assert.ok(w.seen?.size > 0);
  assert.equal(await pg.locator('.post a.tm').first().getAttribute('href'), first);
  assert.equal(await pg.locator('.newposts').count(), 0);
  const a = w.accounts.find((x) => x.handle === 'priya');
  w.now = Date.now();
  const p = w.mk(a, Date.now(), { untrustedText: 'Fresh for the ranked feed' }); p.likes = 400;
  env.server.change('feed');
  await pg.waitForSelector('.newposts');
  await pg.click('.newposts');
  await pg.waitForFunction(() => document.querySelector('.post .txt')?.textContent.includes('Fresh for the ranked feed'));
  assert.ok(await pg.locator(`.post a.tm[href="${first}"]`).count() === 1);
  assert.deepEqual(pg.errors, []);
  await pg.context().close();
});
