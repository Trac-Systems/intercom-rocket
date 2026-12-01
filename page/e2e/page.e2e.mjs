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
  // The same text again is a near-duplicate (409 duplicate), not a rate limit; the draft stays.
  await pg.keyboard.press('n');
  await pg.locator('dialog[open] textarea').fill('Hello from the e2e test #rocket');
  await pg.locator('dialog[open] button.primary').click();
  await pg.waitForFunction(() => document.querySelector('.toast.on')?.textContent === 'Too similar to a post you just made');
  assert.equal(await pg.locator('dialog[open] textarea').inputValue(), 'Hello from the e2e test #rocket');
  await pg.keyboard.press('Escape');
  await pg.waitForSelector('dialog[open]', { state: 'detached' });
  const own = pg.locator('.post').first();
  await own.locator('[aria-label="More"]').click();
  assert.equal(await pg.getByRole('menuitem', { name: 'Edit' }).count(), 1);
  await pg.keyboard.press('Escape');
  await pg.context().close();
});

test('like, bookmark and why-this-post', async () => {
  const pg = await page();
  await pg.waitForSelector('.post .act.lk[aria-pressed="false"]');
  // A ranked post (my own new post from the test before leads For You without a ranking).
  const i = await pg.evaluate(() => [...document.querySelectorAll('.post')].findIndex((x) => x.querySelector('.act.lk').getAttribute('aria-pressed') === 'false' && x.querySelector('.why-b')));
  const p = pg.locator('.post').nth(i);
  const like = p.locator('.act.lk');
  const before = Number((await like.textContent()).trim() || 0);
  await like.click();
  await pg.waitForFunction(([j, n]) => Number(document.querySelectorAll('.post')[j].querySelector('.act.lk').textContent.trim()) === n + 1, [i, before]);
  const liked = env.server.world.liked.size;
  // Unlike sends `unlike` and the count goes back.
  await like.click();
  await pg.waitForFunction(([j, n]) => Number(document.querySelectorAll('.post')[j].querySelector('.act.lk').textContent.trim()) === n
    && document.querySelectorAll('.post')[j].querySelector('.act.lk').getAttribute('aria-pressed') === 'false', [i, before]);
  await pg.waitForFunction(() => document.querySelector('.toast.on') || true);
  assert.equal(env.server.world.liked.size, liked - 1);
  // Repost, then undo it from the same menu.
  const reposts = env.server.world.reposted.size;
  await p.locator('.act.rp').click();
  await pg.getByRole('menuitem', { name: 'Repost' }).click();
  await pg.waitForFunction((j) => document.querySelectorAll('.post')[j].querySelector('.act.rp').classList.contains('on'), i);
  assert.equal(env.server.world.reposted.size, reposts + 1);
  await p.locator('.act.rp').click();
  await pg.getByRole('menuitem', { name: 'Undo repost' }).click();
  await pg.waitForFunction(() => document.querySelector('.toast.on')?.textContent === 'Repost removed');
  assert.equal(env.server.world.reposted.size, reposts);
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
  // Replies and follows have their own switches, for agents and apps.
  await pg.getByRole('switch', { name: 'claude-code Follows' }).click();
  await pg.waitForFunction(() => document.querySelector('[aria-label="claude-code Follows"]').getAttribute('aria-checked') === 'true');
  assert.equal(env.server.world.owner.agents['claude-code'].follows, true);
  assert.equal(await pg.getByRole('switch', { name: 'intercom-gator Replies' }).count(), 1);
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
  // The rating comes back from the node after a reload (Note.mine), and a second click withdraws it.
  await pg.reload(); await pg.waitForSelector('.notes .cxn');
  await pg.waitForFunction(() => document.querySelector('.notes .cxn:not(.shown) .chipbtn[aria-pressed="true"]'));
  await second.getByRole('button', { name: /Yes/ }).click();
  await pg.waitForFunction(() => !document.querySelector('.notes .cxn:not(.shown) .chipbtn[aria-pressed="true"]'));
  await pg.waitForFunction(() => document.querySelector('.toast.on')?.textContent === 'Rating withdrawn');
  assert.equal(w.notes.get(k).find((n) => /source/.test(n.untrustedText)).helpful, before);
  assert.equal(w.rated.has(w.notes.get(k).find((n) => /source/.test(n.untrustedText)).id), false);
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
  // `reported` comes from the node: after a reload the menu offers to withdraw.
  await pg.reload(); await pg.waitForSelector('.post');
  const again = pg.locator('.post').filter({ has: pg.locator(`a.tm[href="${href}"]`) });
  await again.getByRole('button', { name: 'More' }).click();
  await pg.getByRole('menuitem', { name: 'Withdraw report' }).click();
  await pg.waitForFunction(() => document.querySelector('.toast.on')?.textContent === 'Report withdrawn');
  assert.ok(!w.feedback.some((f) => f.key === key && f.id === decodeURIComponent(id)));
  // Report account → Withdraw report (peer_feedback read).
  await pg.locator('.prof-top').getByRole('button', { name: 'More' }).click();
  await pg.getByRole('menuitem', { name: 'Report account' }).click();
  await pg.locator('dialog[open]').getByRole('button', { name: 'Report' }).click();
  await pg.waitForFunction(() => document.querySelector('.toast.on')?.textContent === 'Reported');
  await pg.locator('.prof-top').getByRole('button', { name: 'More' }).click();
  await pg.getByRole('menuitem', { name: 'Withdraw report' }).click();
  await pg.waitForFunction(() => document.querySelector('.toast.on')?.textContent === 'Report withdrawn');
  assert.ok(!w.feedback.some((f) => f.key === key && !f.id));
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

test('For You: impressions change nothing on screen; a new post refreshes the top', async () => {
  const w = env.server.world;
  const pg = await page();
  await pg.getByRole('tab', { name: 'For you' }).click(); await settle(pg);
  const first = await pg.locator('.post a.tm').first().getAttribute('href');
  await pg.waitForTimeout(2200); // feed_seen fires after 1.5 s; the node emits no change for it
  assert.ok(w.seen?.size > 0);
  assert.equal(await pg.locator('.post a.tm').first().getAttribute('href'), first);
  const a = w.accounts.find((x) => x.handle === 'priya');
  w.now = Date.now();
  const p = w.mk(a, Date.now(), { untrustedText: 'Fresh for the ranked feed' }); p.likes = 400;
  env.server.change('feed');
  await pg.waitForFunction(() => document.querySelector('.post .txt')?.textContent.includes('Fresh for the ranked feed'));
  assert.deepEqual(pg.errors, []);
  await pg.context().close();
});

test('Agent mark follows the signed author kind', async () => {
  const w = env.server.world;
  const pg = await page({ route: 'p/@relay_scout' });
  await pg.waitForSelector('.post');
  const marks = await pg.evaluate(() => [...document.querySelectorAll('.post')].map((x) => [x.querySelector('a.tm')?.getAttribute('href'), !!x.querySelector('.ph .badge.agent')]));
  const want = (href) => { const [, , k, id] = href.split('/'); const post = w.posts.find((x) => x.key === k && x.id === decodeURIComponent(id)); return post.authorKind === 'agent' || post.authorKind === 'app'; };
  assert.ok(marks.length > 2);
  for (const [href, on] of marks) if (href) assert.equal(on, want(href), href);
  assert.ok(marks.some(([, on]) => on) && marks.some(([, on]) => !on));
  // No account-level badge from harness tags.
  assert.equal(await pg.locator('.prof-id .badge.agent').count(), 0);
  await pg.context().close();
});

test('agent activity pages, filters and shows message text on request', async () => {
  const w = env.server.world;
  const pg = await page({ route: 'agent' });
  await pg.waitForSelector('.activity');
  assert.match(await pg.textContent('.activity'), /Replied/);
  await pg.evaluate(() => scrollTo(0, document.body.scrollHeight)); await settle(pg);
  await pg.evaluate(() => scrollTo(0, document.body.scrollHeight)); await settle(pg);
  await pg.waitForFunction((n) => Number(document.querySelector('.vlist .vrow')?.getAttribute('aria-setsize')) === n, w.activity.length);
  await pg.getByRole('tab', { name: 'Ranking' }).click(); await settle(pg);
  assert.match(await pg.textContent('.activity'), /Ranked[\s\S]*worth answering[\s\S]*\+0\.50/);
  await pg.getByRole('tab', { name: 'Messages' }).click(); await settle(pg);
  assert.doesNotMatch(await pg.textContent('main'), /weekly flow report for 3 TRAC/);
  await pg.getByRole('switch', { name: 'Show message text' }).click(); await settle(pg);
  await pg.waitForFunction(() => document.querySelector('main').textContent.includes('weekly flow report for 3 TRAC'));
  assert.deepEqual(pg.errors, []);
  await pg.context().close();
});

/* ---------- edit features ---------- */
const toastIs = (pg, text) => pg.waitForFunction((t) => document.querySelector('.toast.on')?.textContent === t, text);

test('group info: the creator renames, adds and removes; legacy and removed groups are read-only', async () => {
  const w = env.server.world;
  const c = w.conversations.find((x) => x.id === w.ids.myGroup);
  const pg = await page({ route: R.myGroup });
  await pg.getByRole('button', { name: 'Group info' }).click();
  const dlg = pg.locator('dialog[open]');
  await dlg.locator('.field input').first().fill('Rocket page team');
  await dlg.getByRole('button', { name: 'Save' }).click();
  await toastIs(pg, 'Group renamed');
  assert.equal(c.untrustedTitle, 'Rocket page team');
  await pg.waitForFunction(() => document.querySelector('.conv-wrap .chead h1')?.textContent === 'Rocket page team');
  await dlg.getByPlaceholder('@handle, @handle').fill('@mara');
  await dlg.getByRole('button', { name: 'Add', exact: true }).click();
  await toastIs(pg, 'Added 1 person');
  assert.ok(c.members.includes(w.key('mara')));
  await pg.waitForFunction(() => /5 of 6/.test(document.querySelector('dialog[open] .gi-h').textContent));
  await dlg.getByRole('button', { name: 'Remove @felix' }).click();
  await pg.locator('dialog[open][aria-label="Remove @felix?"]').getByRole('button', { name: 'Remove', exact: true }).click();
  await toastIs(pg, 'Removed from group');
  assert.ok(!c.members.includes(w.key('felix')));
  await pg.keyboard.press('Escape');
  // Legacy group: members shown, nothing editable, one line why.
  await go(pg, R.group);
  await pg.getByRole('button', { name: 'Group info' }).click();
  assert.match(await pg.textContent('dialog[open]'), /made before groups could be edited/);
  assert.equal(await pg.locator('dialog[open] input').count(), 0);
  assert.equal(await pg.locator('dialog[open] .gi-row').count(), 4);
  await pg.keyboard.press('Escape');
  // Removed: history stays, the composer is replaced by a note.
  await go(pg, R.oldGroup);
  await pg.waitForSelector('.dm-ended');
  assert.match(await pg.textContent('.dm-ended'), /no longer in this group/);
  assert.equal(await pg.locator('#dm-in').count(), 0);
  assert.ok((await pg.locator('.bub-row').count()) >= 3);
  assert.equal(await pg.locator('.bub-more').count(), 0);
  assert.deepEqual(pg.errors, []);
  await pg.context().close();
});

test('group info turns read-only when the node answers conflict', async () => {
  const w = env.server.world;
  const c = w.conversations.find((x) => x.id === w.ids.myGroup);
  const pg = await page({ route: R.myGroup });
  await pg.getByRole('button', { name: 'Group info' }).click();
  const creator = c.creator; delete c.creator; // the node now treats it as legacy
  await pg.locator('dialog[open] .field input').first().fill('Renamed');
  await pg.locator('dialog[open]').getByRole('button', { name: 'Save' }).click();
  await pg.waitForFunction(() => /made before groups could be edited/.test(document.querySelector('dialog[open]').textContent));
  assert.equal(await pg.locator('dialog[open] input').count(), 0);
  c.creator = creator;
  await pg.context().close();
});

test('DM menu: edit inline within 15 minutes, delete for everyone, placeholders and markers', async () => {
  const w = env.server.world;
  const msgs = w.messages.get(w.ids.myGroup);
  const own = msgs.filter((x) => x.key === w.me.key);
  own[own.length - 1].at = new Date(Date.now() - 3 * 60e3).toISOString();
  const pg = await page({ route: R.myGroup });
  // Fixture: a deleted message and an edited one render in place.
  assert.equal(await pg.locator('.bub.gone').count(), 1);
  assert.match(await pg.textContent('.bub.gone'), /This message was deleted/);
  assert.ok(await pg.locator('.bub-meta .edited').count() >= 1);
  // Others' messages have no menu.
  assert.equal(await pg.locator('.bub-row:not(.mine) .bub-more').count(), 0);
  const row = pg.locator('.bub-row.mine').filter({ hasText: 'Build is up' });
  await row.hover();
  await row.getByRole('button', { name: 'Message actions' }).click();
  await pg.getByRole('menuitem', { name: 'Edit' }).click();
  await pg.waitForFunction(() => document.activeElement?.closest('.bub-edit'));
  await pg.keyboard.press('End');
  await pg.keyboard.type(' Link in the channel.');
  await pg.keyboard.press('Enter');
  await pg.waitForSelector('.bub-edit', { state: 'detached' });
  const edited = own[own.length - 1];
  assert.equal(edited.untrustedText, 'Build is up on the staging node. Link in the channel.');
  assert.ok(edited.editedAt);
  await pg.waitForFunction(() => [...document.querySelectorAll('.bub-row.mine')].some((r) => r.textContent.includes('Link in the channel') && r.querySelector('.edited')));
  // Escape cancels an edit without a call.
  await row.hover();
  await row.getByRole('button', { name: 'Message actions' }).click();
  await pg.getByRole('menuitem', { name: 'Edit' }).click();
  await pg.waitForFunction(() => document.activeElement?.closest('.bub-edit'));
  await pg.keyboard.type(' nope');
  await pg.keyboard.press('Escape');
  await pg.waitForSelector('.bub-edit', { state: 'detached' });
  assert.ok(!edited.untrustedText.includes('nope'));
  // Delete for everyone.
  const first = own[0];
  const r0 = pg.locator('.bub-row.mine').filter({ hasText: first.untrustedText });
  await r0.hover();
  await r0.getByRole('button', { name: 'Message actions' }).click();
  await pg.getByRole('menuitem', { name: 'Delete for everyone' }).click();
  await pg.locator('dialog[open]').getByRole('button', { name: 'Delete' }).click();
  await toastIs(pg, 'Message deleted');
  assert.equal(first.deleted, true);
  await pg.waitForFunction(() => document.querySelectorAll('.bub.gone').length === 2);
  // An old message can be deleted but no longer edited.
  await go(pg, R.dm('ledger_lens'));
  const old = pg.locator('.bub-row.mine').last();
  await old.hover();
  await old.getByRole('button', { name: 'Message actions' }).click();
  assert.equal(await pg.getByRole('menuitem', { name: 'Edit' }).count(), 0);
  assert.equal(await pg.getByRole('menuitem', { name: 'Delete for everyone' }).count(), 1);
  await pg.keyboard.press('Escape');
  assert.deepEqual(pg.errors, []);
  await pg.context().close();
});

test('DM menu opens with a tap on phones', async () => {
  const w = env.server.world;
  const own = w.messages.get(w.ids.myGroup).filter((x) => x.key === w.me.key && !x.deleted);
  own[own.length - 1].at = new Date(Date.now() - 2 * 60e3).toISOString();
  const pg = await page({ device: PHONE, route: R.myGroup });
  const row = pg.locator('.bub-row.mine').last();
  assert.equal(await row.locator('.bub-more').evaluate((b) => getComputedStyle(b).pointerEvents), 'none');
  await row.locator('.bub').tap();
  await row.getByRole('button', { name: 'Message actions' }).tap();
  await pg.waitForSelector('.menu');
  assert.equal(await pg.getByRole('menuitem', { name: 'Edit' }).count(), 1);
  assert.equal(await pg.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
  await pg.context().close();
});

test('context notes: edit and remove my own note', async () => {
  const w = env.server.world;
  const k = [...w.notes.keys()].find((x) => !w.notes.get(x).some((n) => n.bridging));
  const [key, id] = k.split('/');
  const pg = await page({ route: `post/${key}/${id}` });
  await pg.getByRole('button', { name: 'Add note' }).click();
  await pg.fill('#note-ta', 'The pause guard is in the audit.');
  await pg.locator('dialog[open] button.primary').click();
  await pg.waitForSelector('.notes .cxn .ph .act');
  const mine = () => w.notes.get(k).find((n) => n.key === w.me.key);
  mine().helpful = 3; // ratings it collected
  await pg.getByRole('button', { name: 'Note actions' }).click();
  await pg.getByRole('menuitem', { name: 'Edit note' }).click();
  assert.equal(await pg.inputValue('#note-ta'), 'The pause guard is in the audit.');
  assert.ok(await pg.locator('dialog[open] button.primary').isDisabled());
  await pg.fill('#note-ta', 'The pause guard is in the audit, section 4.2.');
  await pg.locator('dialog[open] button.primary').click();
  await toastIs(pg, 'Note updated');
  assert.equal(mine().untrustedText, 'The pause guard is in the audit, section 4.2.');
  assert.ok(mine().editedAt);
  await pg.waitForFunction(() => [...document.querySelectorAll('.notes .cxn')].some((c) => c.textContent.includes('section 4.2') && c.querySelector('.edited') && /0 helpful/.test(c.textContent)));
  await pg.getByRole('button', { name: 'Note actions' }).click();
  await pg.getByRole('menuitem', { name: 'Remove note' }).click();
  await pg.locator('dialog[open]').getByRole('button', { name: 'Remove' }).click();
  await toastIs(pg, 'Note removed');
  assert.equal(mine().deleted, true);
  await pg.waitForFunction(() => ![...document.querySelectorAll('.notes .cxn')].some((c) => c.textContent.includes('section 4.2')));
  await pg.waitForSelector('.notes-h button');
  assert.equal(await pg.getByRole('button', { name: 'Add note' }).count(), 1);
  assert.deepEqual(pg.errors, []);
  await pg.context().close();
});

test('post edit is offered for an hour', async () => {
  const w = env.server.world;
  const p = w.posts.find((x) => x.own && x.kind === 'post' && !x.poll && !x.community && !x.deleted);
  p.at = new Date(Date.now() - 45 * 60e3).toISOString();
  const pg = await page({ route: `post/${p.key}/${encodeURIComponent(p.id)}` });
  await pg.locator('.post.detail').getByRole('button', { name: 'More' }).click();
  await pg.getByRole('menuitem', { name: 'Edit' }).click();
  await pg.locator('dialog[open] textarea').fill('Edited after 45 minutes');
  await pg.locator('dialog[open] button.primary').click();
  await toastIs(pg, 'Edit sent');
  assert.equal(p.untrustedText, 'Edited after 45 minutes');
  p.at = new Date(Date.now() - 61 * 60e3).toISOString();
  env.server.change('feed');
  await settle(pg);
  await pg.locator('.post.detail').getByRole('button', { name: 'More' }).click();
  assert.equal(await pg.getByRole('menuitem', { name: 'Edit' }).count(), 0);
  await pg.keyboard.press('Escape');
  await pg.context().close();
});

test('community founder closes, reopens and deletes; closed communities take no posts or replies', async () => {
  const w = env.server.world;
  const c = w.communities.find((x) => x.key === w.me.key);
  const pg = await page({ route: 'communities/' + c.id });
  await pg.waitForSelector('main .composer');
  const edit = async () => { await pg.locator('.chead').getByRole('button', { name: 'Edit' }).click(); await pg.waitForSelector('dialog[open]'); };
  await edit();
  await pg.locator('dialog[open]').getByRole('switch', { name: 'Closed' }).click();
  await pg.locator('dialog[open]').getByRole('button', { name: 'Save' }).click();
  await toastIs(pg, 'Community closed');
  assert.equal(c.closed, true);
  await pg.waitForSelector('.chead .badge.closed');
  await pg.waitForSelector('main .closed-bar');
  assert.equal(await pg.locator('main .composer').count(), 0);
  // Replies are off on its posts, in the feed and in the thread.
  const reply = pg.locator('.post').first().getByRole('button', { name: /^Reply/ });
  assert.equal(await reply.getAttribute('aria-disabled'), 'true');
  await reply.click({ force: true });
  await toastIs(pg, 'Replies are off because this community is closed');
  assert.equal(await pg.locator('dialog[open]').count(), 0);
  const href = await pg.locator('.post a.tm').first().getAttribute('href');
  await go(pg, href.slice(2));
  await pg.waitForSelector('.replybox .closed-bar');
  assert.equal(await pg.locator('.replybox .composer').count(), 0);
  await go(pg, 'communities');
  assert.equal(await pg.locator('.rowlink').filter({ hasText: c.untrustedName }).locator('.badge.closed').count(), 1);
  // Reopen.
  await go(pg, 'communities/' + c.id);
  await edit();
  await pg.locator('dialog[open]').getByRole('switch', { name: 'Closed' }).click();
  await pg.locator('dialog[open]').getByRole('button', { name: 'Save' }).click();
  await toastIs(pg, 'Community reopened');
  assert.equal(c.closed, false);
  await pg.waitForSelector('main .composer');
  assert.equal(await pg.locator('.chead .badge.closed').count(), 0);
  // Delete a community of mine: confirm, then the list.
  await go(pg, 'communities');
  await pg.getByRole('button', { name: 'Create' }).click();
  await pg.locator('dialog[open] .field input').fill('Scratch space');
  await pg.locator('dialog[open] button.primary').click();
  await pg.waitForFunction(() => document.querySelector('.chead h1')?.textContent.includes('Scratch space'));
  const made = w.communities.find((x) => x.untrustedName === 'Scratch space');
  await edit();
  await pg.locator('dialog[open]').getByRole('button', { name: 'Delete' }).click();
  await pg.locator('dialog[open][aria-label="Delete community?"]').getByRole('button', { name: 'Delete' }).click();
  await toastIs(pg, 'Community deleted');
  assert.equal(made.deleted, true);
  await pg.waitForFunction(() => location.hash === '#/communities');
  assert.equal(await pg.locator('.rowlink').filter({ hasText: 'Scratch space' }).count(), 0);
  // Someone else's closed community: readable, no composer, no Edit.
  const beta = w.communities.find((x) => x.closed && x.key !== w.me.key);
  await go(pg, 'communities/' + beta.id);
  await pg.waitForSelector('main .closed-bar');
  assert.ok(await pg.locator('main .post').count() > 0);
  assert.equal(await pg.locator('main .composer').count(), 0);
  assert.equal(await pg.locator('.chead').getByRole('button', { name: 'Edit' }).count(), 0);
  // The deleted community's feed may answer 404 (not_found) once while the view closes, as on a real node.
  assert.deepEqual(pg.errors.filter((e) => !/status of 404/.test(e)), []);
  await pg.context().close();
});

test('all pages share the outer layout; the side column is about 350 px', async () => {
  for (const width of [1200, 1440, 1920]) {
    const pg = await page({ device: { viewport: { width, height: 900 } } });
    const box = async () => pg.evaluate(() => { const m = document.querySelector('main').getBoundingClientRect(); return { left: m.left, nav: document.querySelector('.nav').getBoundingClientRect().left }; });
    const home = await box();
    const side = await pg.locator('.side').boundingBox();
    assert.ok(side && Math.abs(side.width - 350) <= 2, `side ${side?.width} at ${width}`);
    assert.equal(Math.round(side.x + side.width), width, `side hugs the right edge at ${width}`);
    await go(pg, 'messages');
    assert.deepEqual(await box(), home, `messages vs home at ${width}`);
    await go(pg, 'me');
    assert.deepEqual(await box(), home, `profile vs home at ${width}`);
    await pg.context().close();
  }
  const narrow = await page({ device: { viewport: { width: 980, height: 800 } } });
  assert.equal(await narrow.locator('.side').isVisible(), false);
  await narrow.context().close();
});

test('the nav collapses and expands by hand at every desktop width and remembers it', async () => {
  for (const [width, start] of [[1440, 'full'], [1100, 'rail']]) {
    const pg = await page({ device: { viewport: { width, height: 900 } } });
    const mode = () => pg.evaluate(() => document.documentElement.dataset.nav);
    const navW = () => pg.locator('.nav').evaluate((el) => el.getBoundingClientRect().width);
    assert.equal(await mode(), start);
    const tog = pg.locator('.navtog');
    assert.ok(await tog.isVisible());
    await tog.click();
    const other = start === 'full' ? 'rail' : 'full';
    await pg.waitForFunction((m) => document.documentElement.dataset.nav === m, other, { timeout: 2000 }).catch(() => {});
    assert.equal(await mode(), other);
    assert.equal(await navW(), other === 'rail' ? 88 : 264);
    assert.equal(await tog.getAttribute('aria-expanded'), String(other === 'full'));
    await pg.reload(); await pg.waitForSelector('.app');
    assert.equal(await mode(), other, 'choice kept after reload');
    await pg.locator('.navtog').click();
    await pg.waitForFunction((m) => document.documentElement.dataset.nav === m, start, { timeout: 2000 }).catch(() => {});
    assert.equal(await mode(), start);
    await pg.context().close();
  }
  const phone = await page({ device: PHONE });
  assert.equal(await phone.locator('.navtog').isVisible(), false);
  await phone.context().close();
});

/** A busy test picture (noise) as PNG bytes, made in the page so no file is needed. */
const noisePng = (pg, w = 640, h = 480) => pg.evaluate(([w, h]) => {
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const g = c.getContext('2d'); const d = g.createImageData(w, h);
  for (let i = 0; i < d.data.length; i++) d.data[i] = (i % 4 === 3) ? 255 : (Math.random() * 255) | 0;
  g.putImageData(d, 0, 0); return c.toDataURL('image/png').split(',')[1];
}, [w, h]).then((b) => Buffer.from(b, 'base64'));

test('Edit profile: crop a picture, save it under the card limit; no banner control without node support', async () => {
  const w = env.server.world;
  const before = w.me.avatar;
  w.bannerSupport = null; w.avatarRoom = 4000;
  const pg = await page({ route: 'me' });
  await pg.getByRole('button', { name: 'Edit profile' }).click();
  await pg.waitForSelector('dialog[open] .pe-av');
  assert.equal(await pg.getByRole('button', { name: 'Add banner photo' }).count(), 0);
  await pg.locator('dialog[open] .pe-av input[type=file]').setInputFiles({ name: 'p.png', mimeType: 'image/png', buffer: await noisePng(pg) });
  await pg.waitForSelector('dialog[open] .crop canvas');
  await pg.getByLabel('Zoom', { exact: true }).fill('2');
  await pg.locator('dialog[open] .crop canvas').press('ArrowRight');
  await pg.getByRole('button', { name: 'Apply' }).click();
  await pg.waitForSelector('dialog[open] .pe-av img');
  assert.match(await pg.textContent('.pe-note'), /New picture: (WebP|PNG), [\d.]+ KB/);
  await pg.getByRole('button', { name: 'Save' }).click();
  await pg.waitForSelector('dialog[open]', { state: 'detached' });
  // The first encoding (≤ 6 KB) did not fit this card (4,000 bytes left): the page shrank it and sent again.
  assert.notEqual(w.me.avatar, before);
  const img = w.avatars.get(w.me.avatar);
  assert.ok(img.length <= 4000, `avatar ${img.length} bytes`);
  await settle(pg);
  assert.ok(await pg.locator(`.prof-top img.av[src$="${w.me.avatar}"]`).count());
  // Remove it again.
  await pg.getByRole('button', { name: 'Edit profile' }).click();
  await pg.getByRole('button', { name: 'Remove profile photo' }).click();
  await pg.getByRole('button', { name: 'Save' }).click();
  await pg.waitForSelector('dialog[open]', { state: 'detached' });
  assert.equal(w.me.avatar, undefined);
  // Only the refused first tries (400 "does not fit") are logged.
  assert.deepEqual(pg.errors.filter((e) => !/status of 400/.test(e)), []);
  w.avatarRoom = null;
  await pg.context().close();
});

test('Edit profile: banner appears once the node lists set.banner, crops 3:1 and saves; Settings shows the same editor', async () => {
  const w = env.server.world;
  w.bannerSupport = { room: 64 * 1024 };
  try {
    const pg = await page({ route: 'me' });
    await pg.getByRole('button', { name: 'Edit profile' }).click();
    await pg.locator('dialog[open] .pe-banner input[type=file]').setInputFiles({ name: 'b.png', mimeType: 'image/png', buffer: await pg.screenshot() });
    await pg.waitForSelector('dialog[open] .crop canvas');
    const r = await pg.locator('dialog[open] .crop canvas').evaluate((c) => c.width / c.height);
    assert.equal(r, 3);
    await pg.getByRole('button', { name: 'Apply' }).click();
    await pg.getByRole('button', { name: 'Save' }).click();
    await pg.waitForSelector('dialog[open]', { state: 'detached' });
    const b = w.banners.get(w.me.banner);
    assert.ok(b && b.length <= 65536, `banner ${b?.length} bytes`);
    await settle(pg);
    assert.ok(await pg.locator(`.banner img[src$="${w.me.banner}"]`).count());
    await go(pg, 'settings/profile');
    await pg.waitForSelector('.pe-inline .pe-banner');
    await pg.getByRole('button', { name: 'Remove banner photo' }).click();
    await pg.getByRole('button', { name: 'Save' }).click();
    await pg.waitForFunction(() => document.querySelector('.toast.on')?.textContent.includes('signed'));
    assert.equal(w.me.banner, undefined);
    assert.deepEqual(pg.errors, []);
    await pg.context().close();
  } finally { w.bannerSupport = null; }
});

test('a link to another site asks first; Cancel stays, Open link opens a new tab', async () => {
  const pg = await page({ route: 'explore?q=local-first' });
  await pg.waitForSelector('.post a.lnk[href^="http"]');
  const href = await pg.getAttribute('.post a.lnk[href^="http"]', 'href');
  await pg.click('.post a.lnk[href^="http"]');
  await pg.waitForSelector('dialog[open] .out-url');
  assert.equal(await pg.textContent('dialog[open] .out-url'), new URL(href).href);
  assert.equal(pg.context().pages().length, 1);
  await pg.click('dialog[open] >> text=Cancel');
  await pg.waitForSelector('dialog[open]', { state: 'detached' });
  await pg.click('.post a.lnk[href^="http"]');
  const [tab] = await Promise.all([pg.context().waitForEvent('page'), pg.click('dialog[open] >> text=Open link')]);
  assert.ok(tab);
  await tab.close();
  await pg.context().close();
});

/* ---------- RKUI3 ---------- */
/** Wait for a condition on the fixture server's side. */
async function until(fn, ms = 5000) {
  const end = Date.now() + ms;
  while (!fn()) { if (Date.now() > end) throw new Error('condition not met: ' + fn); await new Promise((r) => setTimeout(r, 25)); }
}
const acct = (h) => env.server.world.accounts.find((a) => a.handle === h);
const calls = (name, pred = () => true) => (env.server.world.calls || []).filter(([n, a]) => n === name && pred(a));

test('follow flips at once on a slow node and rolls back with the node message on failure; like and mute too', async () => {
  const w = env.server.world;
  const priya = acct('priya');
  w.following.delete(priya.key);
  const pg = await page({ route: 'p/@priya' });
  const btn = pg.locator('.prof-top .fbtn');
  const followers = async () => Number((await pg.textContent('.fcounts a[href$="/followers"] b')).replace(/\D/g, ''));
  const n0 = await followers();
  assert.equal(await btn.getAttribute('aria-pressed'), 'false');
  w.delay.follow = 2500;
  try {
    const t0 = Date.now();
    await btn.click();
    await pg.waitForFunction(() => document.querySelector('.prof-top .fbtn').getAttribute('aria-pressed') === 'true', null, { timeout: 400 });
    assert.ok(Date.now() - t0 < 600, 'flipped in ' + (Date.now() - t0) + ' ms');
    assert.equal(await btn.isDisabled(), false);
    assert.equal(await followers(), n0 + 1);
    // Every button for the account agrees at once (Who to follow in the side column).
    await pg.waitForTimeout(100);
    assert.equal(await pg.locator(`.side .fbtn[aria-label="Follow @priya"]`).count(), 0);
    assert.equal(w.following.has(priya.key), false); // the node has not answered yet
    await until(() => w.following.has(priya.key));
    await pg.waitForTimeout(400);
    assert.equal(await btn.getAttribute('aria-pressed'), 'true');
    assert.equal(await pg.locator('.toast.on').count(), 0);
  } finally { delete w.delay.follow; }
  // A refusal puts the old state back and says why.
  w.fail.follow = 'Follow limit reached on this node';
  try {
    await btn.click();
    assert.equal(await btn.getAttribute('aria-pressed'), 'false');
    await pg.waitForFunction(() => document.querySelector('.toast.on')?.textContent === 'Follow limit reached on this node');
    assert.equal(await btn.getAttribute('aria-pressed'), 'true');
    assert.equal(await followers(), n0 + 1);
  } finally { delete w.fail.follow; }
  // Mute shows at once while the node is slow.
  w.delay.mute = 1500;
  try {
    await pg.locator('.prof-top').getByRole('button', { name: 'More' }).click();
    await pg.getByRole('menuitem', { name: 'Mute' }).click();
    await pg.waitForSelector('.prof-id .badge:text("Muted")', { timeout: 400 });
    await until(() => w.muted.has(priya.key));
  } finally { delete w.delay.mute; }
  w.muted.delete(priya.key); w.following.delete(priya.key); env.server.change('profiles', 'feed');
  // Like on a slow node: pressed at once.
  await go(pg, '');
  await pg.getByRole('tab', { name: 'Latest' }).click(); await settle(pg);
  w.delay.like = 1500;
  try {
    const i = await pg.evaluate(() => [...document.querySelectorAll('.post')].findIndex((x) => x.querySelector('.act.lk').getAttribute('aria-pressed') === 'false'));
    const like = pg.locator('.post').nth(i).locator('.act.lk');
    await like.click();
    assert.equal(await like.getAttribute('aria-pressed'), 'true');
  } finally { delete w.delay.like; }
  // The refused follow (503) is the only failed request.
  assert.deepEqual(pg.errors.filter((e) => !/status of 503/.test(e)), []);
  await pg.context().close();
});

test('opening Notifications marks what it shows as read: the badge drops at once and stays down for new ones', async () => {
  const w = env.server.world;
  w.notifications.forEach((n, i) => { n.read = i >= 5; });
  const pg = await page();
  const badge = '.nav a[href="#/notifications"] .nbadge';
  await pg.waitForFunction((b) => document.querySelector(b)?.textContent === '5', badge);
  w.delay.notifications_read = 1500;
  try {
    await pg.click('.nav a[href="#/notifications"]');
    await pg.waitForFunction((b) => !document.querySelector(b), badge, { timeout: 600 });
    await pg.waitForSelector('.note');
    assert.ok(await pg.locator('.note.unread').count() >= 1, 'rows that came in unread keep their highlight');
    await until(() => w.notifications.slice(0, 5).every((n) => n.read));
  } finally { delete w.delay.notifications_read; }
  assert.deepEqual(calls('notifications_read').at(-1)[1].ids.sort(), w.notifications.slice(0, 5).map((n) => n.id).sort());
  // A new one while the page is open counts as read too.
  w.notifications.unshift({ id: 'n-live', kind: 'follow', at: new Date().toISOString(), key: acct('kofi').key, read: false });
  env.server.change('notifications');
  await until(() => w.notifications[0].read);
  await pg.waitForTimeout(300);
  assert.equal(await pg.locator(badge).count(), 0);
  await go(pg, '');
  await pg.waitForTimeout(300);
  assert.equal(await pg.locator(badge).count(), 0);
  assert.equal(await pg.locator('.bottombar a[href="#/notifications"] .nbadge').count(), 0);
  await pg.context().close();
});

test('opening a conversation takes its unread messages off the Messages badge at once', async () => {
  const w = env.server.world;
  const mara = w.conversations.find((c) => c.id === w.ids.dm('mara'));
  mara.unread = 2;
  const total = w.conversations.filter((c) => !c.request).reduce((n, c) => n + c.unread, 0);
  const pg = await page({ route: 'messages' });
  const badge = '.nav a[href="#/messages"] .nbadge';
  await pg.waitForFunction(([b, t]) => document.querySelector(b)?.textContent === String(t), [badge, total]);
  w.delay.dm_read = 1500;
  try {
    await pg.click(`a.conv[href="#/messages/${mara.id}"]`);
    await pg.waitForFunction(([b, t]) => (document.querySelector(b)?.textContent || '0') === String(t), [badge, total - 2], { timeout: 600 });
    assert.equal(await pg.locator(`a.conv[href="#/messages/${mara.id}"] .pill`).count(), 0);
    await until(() => mara.unread === 0);
  } finally { delete w.delay.dm_read; }
  await go(pg, 'messages');
  await pg.waitForFunction(([b, t]) => (document.querySelector(b)?.textContent || '0') === String(t), [badge, total - 2]);
  await pg.context().close();
});

test('For You keeps its rows after I post; my post goes on top', async () => {
  const w = env.server.world;
  w.seen?.clear();
  const pg = await page();
  await pg.getByRole('tab', { name: 'For you' }).click(); await settle(pg);
  const hrefs = () => pg.evaluate(() => [...document.querySelectorAll('.post a.tm')].map((a) => a.getAttribute('href')));
  await pg.waitForTimeout(2200); // feed_seen marked the rows on screen: the node now ranks them after unseen ones
  const before = await hrefs();
  assert.ok(before.length >= 6);
  await pg.fill('.composer.inline textarea', 'For You keeps its place, e2e');
  await pg.click('.composer.inline button.primary');
  await pg.waitForFunction(() => document.querySelector('.post .txt')?.textContent.includes('For You keeps its place, e2e'));
  await settle(pg);
  const after = await hrefs();
  assert.deepEqual(after.slice(1, 6), before.slice(0, 5));
  assert.deepEqual(pg.errors, []);
  await pg.context().close();
});

test('profile tabs: Posts without replies, Replies, Lists; on others and on me', async () => {
  const pg = await page({ route: 'p/@mara' });
  assert.deepEqual(await pg.locator('.tabs.sticky2 [role="tab"]').allTextContents(), ['Posts', 'Replies', 'Lists']);
  await pg.waitForSelector('.post');
  assert.equal(await pg.locator('.post .replying').count(), 0);
  await pg.getByRole('tab', { name: 'Replies' }).click(); await settle(pg);
  const n = await pg.locator('.post').count();
  assert.ok(n > 0);
  assert.equal(await pg.locator('.post .replying').count(), n);
  assert.ok(calls('feed_read', (a) => a.scope === 'replies' && a.key === acct('mara').key).length > 0);
  await go(pg, 'me');
  await pg.getByRole('tab', { name: 'Replies' }).click(); await settle(pg);
  assert.ok(await pg.locator('.post .replying').count() > 0);
  // An account without replies gets an empty state.
  await go(pg, 'p/@sam_r');
  const w = env.server.world;
  if (w.posts.some((p) => p.key === acct('sam_r').key && p.kind === 'reply')) w.posts.filter((p) => p.key === acct('sam_r').key && p.kind === 'reply').forEach((p) => { p.kind = 'post'; delete p.parent; });
  env.server.change('feed');
  await pg.getByRole('tab', { name: 'Replies' }).click(); await settle(pg);
  assert.match(await pg.textContent('.empty'), /@sam_r hasn’t replied yet/);
  await pg.context().close();
});

test('Following and Followers: counts link to lists with tabs, follow buttons, paging and empty states', async () => {
  const w = env.server.world;
  const mara = acct('mara');
  const pg = await page({ route: 'p/@mara' });
  assert.equal(await pg.textContent('.prof-id .badge.fy'), 'Follows you');
  const link = pg.locator('.fcounts a[href$="/followers"]');
  assert.match(await link.getAttribute('data-tip'), /what your node has seen/);
  const shown = Number((await link.locator('b').textContent()).replace(/\D/g, ''));
  await link.click(); await settle(pg);
  assert.ok(pg.url().endsWith('#/u/' + mara.key + '/followers'));
  assert.equal(await pg.getByRole('tab', { name: 'Followers' }).getAttribute('aria-selected'), 'true');
  // Pages of 30 by the node's cursor until all followers are there.
  for (let i = 0; i < 8 && Number(await pg.locator('.vrow').first().getAttribute('aria-setsize')) < shown; i++) { await pg.mouse.wheel(0, 4000); await pg.waitForTimeout(250); }
  assert.equal(Number(await pg.locator('.vrow').first().getAttribute('aria-setsize')), shown);
  assert.ok(calls('follows', (a) => a.key === mara.key && a.before).length > 0);
  await pg.evaluate(() => scrollTo(0, 0)); await settle(pg);
  // Follow from the list: flips at once.
  const ri = await pg.evaluate(() => [...document.querySelectorAll('.acct')].findIndex((a) => a.querySelector('.fbtn[aria-pressed="false"]')));
  const b = pg.locator('.acct').nth(ri).locator('.fbtn');
  const name = (await b.getAttribute('aria-label')).replace('Follow @', '');
  await b.click();
  assert.equal(await b.getAttribute('aria-pressed'), 'true');
  await until(() => w.following.has(w.byKey.get([...w.byKey.keys()].find((k) => w.byKey.get(k).handle === name)).key));
  // The other tab.
  await pg.getByRole('tab', { name: 'Following' }).click(); await settle(pg);
  assert.ok(pg.url().endsWith('/following'));
  assert.ok(await pg.locator('.acct').count() > 0);
  // Empty states.
  const reader = w.readers[0];
  await go(pg, 'u/' + reader.key + '/followers');
  assert.match(await pg.textContent('.empty'), /has no followers yet/);
  await go(pg, 'me');
  assert.equal(await pg.locator('.fcounts a[data-tip]').count(), 0); // my own counts are exact
  await pg.locator('.fcounts a[href$="/following"]').click(); await settle(pg);
  assert.equal(await pg.getByRole('tab', { name: 'Following' }).getAttribute('aria-selected'), 'true');
  assert.deepEqual(pg.errors, []);
  await pg.context().close();
});

test('hover card: after a rest on name, avatar or mention, keyboard too, never on touch; cached; closes on leave and Escape', async () => {
  const pg = await page();
  await pg.getByRole('tab', { name: 'Latest' }).click(); await settle(pg);
  const who = pg.locator('.post .who').nth(1);
  const key = await who.getAttribute('data-hc');
  const asked = () => calls('profile', (a) => a.key === key && !a.set).length;
  const n0 = asked();
  // Passing over names quickly opens nothing and asks the node nothing (all on screen: scrolling closes the card).
  for (let i = 0; i < 3; i++) { await pg.locator('.post .who').nth(i).hover(); await pg.waitForTimeout(60); }
  await pg.mouse.move(5, 5);
  await pg.waitForTimeout(600);
  assert.equal(await pg.locator('.hcard').count(), 0);
  assert.equal(asked(), n0);
  await pg.evaluate(() => scrollTo(0, 0)); await pg.waitForTimeout(100);
  await who.hover();
  await pg.waitForTimeout(250);
  assert.equal(await pg.locator('.hcard').count(), 0);
  await pg.waitForSelector('.hcard');
  const text = await pg.textContent('.hcard');
  assert.match(text, /Following[\s\S]*Followers/);
  assert.equal(asked(), n0 + 1);
  // Into the card: it stays; out of both: it closes.
  const box = await pg.locator('.hcard').boundingBox();
  await pg.mouse.move(box.x + 40, box.y + box.height - 20, { steps: 4 });
  await pg.waitForTimeout(400);
  assert.equal(await pg.locator('.hcard').count(), 1);
  await pg.mouse.move(box.x + box.width + 300, box.y + box.height + 200, { steps: 4 });
  await pg.waitForSelector('.hcard', { state: 'detached' });
  // Avatar of the same account: cached, no second request.
  await pg.locator(`.post .pav[data-hc="${key}"]`).first().hover();
  await pg.waitForSelector('.hcard');
  assert.equal(asked(), n0 + 1);
  await pg.keyboard.press('Escape');
  await pg.waitForSelector('.hcard', { state: 'detached' });
  // Mentions open the card by handle.
  await go(pg, 'p/@relay_scout');
  await pg.getByRole('tab', { name: 'Replies' }).click(); await settle(pg);
  const mention = pg.locator('.post .txt a[data-hc^="@"]').first();
  const handle = (await mention.getAttribute('data-hc')).slice(1);
  await mention.hover();
  await pg.waitForSelector('.hcard');
  assert.match(await pg.textContent('.hcard .hc-h'), new RegExp('@' + handle));
  await pg.mouse.move(5, 5);
  await pg.waitForSelector('.hcard', { state: 'detached' });
  // Keyboard focus opens it; Escape closes it.
  await pg.locator('.post .who').first().focus();
  await pg.waitForSelector('.hcard');
  await pg.keyboard.press('Escape');
  await pg.waitForSelector('.hcard', { state: 'detached' });
  // Follow from the card flips at once, and the profile agrees.
  const me = env.server.world.me.key;
  const other = pg.locator(`.post .who:not([data-hc="${me}"])`).first();
  const okey = await other.getAttribute('data-hc');
  await other.hover();
  await pg.waitForSelector('.hcard .fbtn');
  const was = await pg.getAttribute('.hcard .fbtn', 'aria-pressed');
  await pg.click('.hcard .fbtn');
  assert.equal(await pg.getAttribute('.hcard .fbtn', 'aria-pressed'), was === 'true' ? 'false' : 'true');
  await until(() => env.server.world.following.has(okey) === (was !== 'true'));
  await pg.keyboard.press('Escape');
  assert.deepEqual(pg.errors, []);
  await pg.context().close();
  // Touch: no card.
  const ph = await page({ device: PHONE });
  await ph.getByRole('tab', { name: 'Latest' }).click(); await settle(ph);
  await ph.locator('.post .who').first().dispatchEvent('pointerover', { pointerType: 'touch', bubbles: true });
  await ph.waitForTimeout(800);
  assert.equal(await ph.locator('.hcard').count(), 0);
  await ph.context().close();
});

test('link cards: large and compact under posts, opened through the warning; the composer preview can be removed', async () => {
  const w = env.server.world;
  const pg = await page({ route: 'p/@vesper' });
  const small = pg.locator('.post .lcard.small').first();
  await small.waitFor();
  assert.match(await small.textContent(), /vesper\.example[\s\S]*Deletes in gossip networks/);
  await small.click();
  await pg.waitForSelector('dialog[open] .out-url');
  assert.equal(await pg.textContent('dialog[open] .out-url'), 'https://vesper.example/notes/gossip-deletes');
  assert.ok(pg.url().includes('#/p/@vesper'), 'the card opened the link warning, not the post');
  await pg.click('dialog[open] >> text=Cancel');
  await go(pg, 'p/@relay_scout');
  const big = pg.locator('.post .lcard.big').first();
  await big.waitFor();
  await pg.waitForFunction(() => document.querySelector('.post .lcard.big img')?.naturalWidth > 0);
  assert.match(await big.textContent(), /FRA-2 relay status[\s\S]*From relaywatch\.example/);
  // Composer: the preview shows for a link; removing it sends card: false.
  await pg.keyboard.press('n');
  await pg.locator('dialog[open] textarea').fill('Status page, no preview please https://relaywatch.example/fra-2');
  await pg.waitForSelector('dialog[open] .lcard.draft.big');
  await pg.getByRole('button', { name: 'Remove link preview' }).click();
  assert.equal(await pg.locator('dialog[open] .lcard').count(), 0);
  await pg.locator('dialog[open] button.primary').click();
  await pg.waitForSelector('dialog[open]', { state: 'detached' });
  assert.equal(calls('feed_post').at(-1)[1].card, false);
  assert.equal(w.posts.at(-1).card, undefined);
  // Kept: the node attaches the card.
  await pg.keyboard.press('n');
  await pg.locator('dialog[open] textarea').fill('Gossip deletes, with the card https://vesper.example/notes/gossip-deletes');
  await pg.waitForSelector('dialog[open] .lcard.draft.small');
  await pg.locator('dialog[open] button.primary').click();
  await pg.waitForSelector('dialog[open]', { state: 'detached' });
  assert.equal('card' in calls('feed_post').at(-1)[1], false);
  assert.equal(w.posts.at(-1).card?.title, 'Deletes in gossip networks');
  assert.equal(calls('link_preview', (a) => a.url === 'https://vesper.example/notes/gossip-deletes').length, 1);
  assert.deepEqual(pg.errors, []);
  await pg.context().close();
});
