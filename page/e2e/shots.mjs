// Desktop + phone screenshots of every surface in both themes. node e2e/shots.mjs [outDir]
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { setup, open, go, settle, DESKTOP, PHONE, R } from './lib.mjs';

const OUT = process.argv[2] || '/Applications/MAMP/htdocs/operationmayhem/.local/rocket/shots';
mkdirSync(OUT, { recursive: true });

/** Route to a post with notes: the one with a note shown to everyone, or (shown=false) one without. */
const notedPost = (env, shown = true) => {
  const w = env.server.world;
  const k = [...w.notes.keys()].find((x) => w.notes.get(x).some((n) => n.bridging) === shown && !w.notes.get(x).some((n) => n.key === w.me.key));
  return 'post/' + k;
};
const firstPost = (pg) => pg.evaluate(() => { const a = document.querySelector('.post a.tm'); return a?.getAttribute('href')?.slice(2); });
/** [name, route or setup fn] */
const SURFACES = [
  // Each context starts For You unseen (seen posts rank after unseen ones), so the shots are stable.
  ['home-for-you', async (pg, env) => { env.server.world.seen?.clear(); await go(pg, ''); await pg.getByRole('tab', { name: 'For you' }).click(); await settle(pg); }],
  ['home-following', async (pg) => { await go(pg, ''); await pg.getByRole('tab', { name: 'Following' }).click(); await settle(pg); }],
  ['home-latest', async (pg) => { await go(pg, ''); await pg.getByRole('tab', { name: 'Latest' }).click(); await settle(pg); }],
  ['why-this-post', async (pg, env) => { env.server.world.seen?.clear(); await go(pg, ''); await pg.getByRole('tab', { name: 'For you' }).click(); await settle(pg); await pg.locator('.why-b').first().click(); await pg.waitForSelector('.why'); }],
  ['compose', async (pg) => { await go(pg, ''); await pg.keyboard.press('n'); await pg.waitForSelector('dialog[open] textarea'); await pg.keyboard.type('Shipping the Rocket page today. #rocket $TRAC'); }],
  ['compose-poll', async (pg) => { await go(pg, ''); await pg.keyboard.press('n'); await pg.waitForSelector('dialog[open] textarea'); await pg.keyboard.type('Which feed do you open first?'); await pg.locator('dialog[open] [aria-label="Add poll"]').click(); await pg.getByLabel('Choice 1').fill('For you'); await pg.getByLabel('Choice 2').fill('Following'); }],
  ['thread', async (pg) => { await go(pg, 'p/@relay_scout'); const r = await firstPost(pg); await go(pg, r); }],
  ['thread-reply-chain', async (pg, env) => {
    const w = env.server.world;
    const r = w.posts.find((p) => p.kind === 'reply' && w.posts.find((q) => q.id === p.parent.id)?.kind === 'reply');
    await go(pg, `post/${r.key}/${r.id}`);
  }],
  ['thread-notes', async (pg, env) => { await go(pg, notedPost(env)); }],
  ['add-note', async (pg, env) => { await go(pg, notedPost(env, false)); await pg.getByRole('button', { name: 'Add note' }).click(); await pg.fill('#note-ta', 'The flagged function is a standard pause guard. Source: example.org/audit'); }],
  ['card-note', async (pg) => { await go(pg, 'p/@orbit_quant'); await pg.evaluate(() => { const c = document.querySelector('.cnote')?.closest('.post'); if (c) scrollTo(0, c.getBoundingClientRect().top + scrollY - 120); }); await pg.waitForTimeout(250); }],
  ['report', async (pg, env) => { env.server.world.feedback.length = 0; await go(pg, 'p/@relay_scout'); await go(pg, 'p/@ledger_lens'); await pg.locator('.post').first().getByRole('button', { name: 'More' }).click(); await pg.getByRole('menuitem', { name: 'Report' }).click(); await pg.waitForSelector('dialog[open]'); }],
  ['post-menu', async (pg, env) => { env.server.world.feedback.length = 0; await go(pg, 'p/@relay_scout'); await go(pg, 'p/@ledger_lens'); await pg.locator('.post').first().getByRole('button', { name: 'More' }).click(); await pg.waitForSelector('.menu'); }],
  ['post-menu-reported', async (pg, env) => {
    const w = env.server.world;
    await go(pg, 'p/@ledger_lens');
    const href = await firstPost(pg); const [, key, id] = href.split('/');
    if (!w.feedback.some((f) => f.key === key && f.id === decodeURIComponent(id))) w.feedback.push({ key, id: decodeURIComponent(id) });
    await go(pg, 'p/@relay_scout'); await go(pg, 'p/@ledger_lens');
    await pg.locator('.post').first().getByRole('button', { name: 'More' }).click(); await pg.waitForSelector('.menu');
  }],
  ['repost-undo', async (pg, env) => {
    const w = env.server.world;
    await go(pg, 'p/@relay_scout');
    const href = await firstPost(pg); w.reposted.add(decodeURIComponent(href.split('/')[2]));
    await go(pg, 'p/@noor'); await go(pg, 'p/@relay_scout');
    await pg.locator('.post').first().locator('.act.rp').click(); await pg.waitForSelector('.menu');
  }],
  ['thread-notes-rated', async (pg, env) => {
    const w = env.server.world;
    const r = notedPost(env, true); const n = w.notes.get(r.slice(5)).find((x) => !x.bridging);
    if (!(w.rated ||= new Map()).has(n.id)) { w.rated.set(n.id, true); n.helpful++; }
    await go(pg, r);
  }],
  ['agent-activity-ranking', async (pg) => { await go(pg, 'agent'); await pg.getByRole('tab', { name: 'Ranking' }).click(); await settle(pg); }],
  ['agent-activity-messages', async (pg) => { await go(pg, 'agent'); await pg.getByRole('tab', { name: 'Messages' }).click(); await settle(pg); await pg.getByRole('switch', { name: 'Show message text' }).click(); }],
  ['profile-lists', async (pg) => { await go(pg, 'p/@noor'); await pg.getByRole('tab', { name: 'Lists' }).click(); await settle(pg); }],
  ['list-mute-theirs', async (pg, env) => { await go(pg, 'lists/l4?by=' + env.server.world.accounts.find((a) => a.handle === 'noor').key); }],
  ['list-new', async (pg) => { await go(pg, 'lists'); await pg.getByRole('button', { name: 'New list' }).click(); await pg.getByRole('radio', { name: 'Mute list' }).click(); }],
  ['community-unjoined', async (pg, env) => { await go(pg, 'communities/' + env.server.world.communities.find((c) => !c.joined).id); }],
  ['profile', 'p/@relay_scout'],
  ['profile-me', 'me'],
  ['notifications', 'notifications'],
  ['messages', 'messages'],
  ['messages-conversation', R.dm('ledger_lens')],
  ['messages-group', R.group],
  ['messages-requests', async (pg) => { await go(pg, 'messages'); await pg.getByRole('tab', { name: /Requests/ }).click(); await settle(pg); }],
  ['explore', 'explore'],
  ['search', 'explore?q=relay'],
  ['bookmarks', 'bookmarks'],
  ['lists', 'lists'],
  ['list', 'lists/l1'],
  ['communities', 'communities'],
  ['community', R.community(0)],
  ['agent-activity', 'agent'],
  ['settings-agents', 'settings/agents'],
  ['settings-feed', 'settings/feed'],
  ['settings-profile', 'settings/profile'],
  ['settings-display', 'settings/display'],
];

const only = process.env.ONLY ? new RegExp(process.env.ONLY) : null;
const env = await setup();
const problems = [];
const files = [];
try {
  for (const [dev, device] of [['desktop', DESKTOP], ['phone', PHONE]]) {
    for (const theme of ['dark', 'light']) {
      const pg = await open(env.browser, env.base, env.server, { theme, device });
      for (const [name, how] of SURFACES) {
        if (only && !only.test(name)) continue;
        await pg.keyboard.press('Escape').catch(() => {});
        await pg.evaluate(() => document.querySelectorAll('dialog[open]').forEach((d) => d.close()));
        if (typeof how === 'string') await go(pg, how); else await how(pg, env);
        await settle(pg);
        await pg.mouse.move(0, 0);
        const over = await pg.evaluate(() => document.documentElement.scrollWidth - innerWidth);
        if (over > 0) problems.push(`${dev}/${theme}/${name}: horizontal overflow ${over}px`);
        const file = join(OUT, `${name}--${dev}--${theme}.png`);
        await pg.screenshot({ path: file });
        files.push(file);
      }
      for (const e of pg.errors) problems.push(`${dev}/${theme}: console: ${e}`);
      await pg.context().close();
    }
  }
  // AgentHub dashboard tab (sandboxed iframe), desktop, both themes.
  for (const theme of ['dark', 'light']) {
    const ctx = await env.browser.newContext({ ...DESKTOP, colorScheme: theme });
    const pg = await ctx.newPage();
    await pg.goto(env.base + 'dev/hub');
    await pg.frameLocator('iframe').locator('.post').first().waitFor();
    await pg.waitForTimeout(400);
    const file = join(OUT, `hub-embedded--desktop--${theme}.png`);
    await pg.screenshot({ path: file });
    files.push(file);
    await ctx.close();
  }
} finally { await env.close(); }
console.log(files.length + ' screenshots in ' + OUT);
if (problems.length) { console.log(problems.join('\n')); process.exitCode = 1; }
