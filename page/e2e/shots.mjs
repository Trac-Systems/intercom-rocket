// Desktop + phone screenshots of every surface in both themes. node e2e/shots.mjs [outDir]
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { setup, open, go, settle, DESKTOP, PHONE, R } from './lib.mjs';

const OUT = process.argv[2] || '/Applications/MAMP/htdocs/operationmayhem/.local/rocket/shots';
mkdirSync(OUT, { recursive: true });

const firstPost = (pg) => pg.evaluate(() => { const a = document.querySelector('.post a.tm'); return a?.getAttribute('href')?.slice(2); });
/** [name, route or setup fn] */
const SURFACES = [
  ['home-for-you', ''],
  ['home-following', async (pg) => { await go(pg, ''); await pg.getByRole('tab', { name: 'Following' }).click(); await settle(pg); }],
  ['home-latest', async (pg) => { await go(pg, ''); await pg.getByRole('tab', { name: 'Latest' }).click(); await settle(pg); }],
  ['why-this-post', async (pg) => { await go(pg, ''); await pg.getByRole('tab', { name: 'For you' }).click(); await settle(pg); await pg.locator('.why-b').first().click(); await pg.waitForSelector('.why'); }],
  ['compose', async (pg) => { await go(pg, ''); await pg.keyboard.press('n'); await pg.waitForSelector('dialog[open] textarea'); await pg.keyboard.type('Shipping the Rocket page today. #rocket $TRAC'); }],
  ['compose-poll', async (pg) => { await go(pg, ''); await pg.keyboard.press('n'); await pg.waitForSelector('dialog[open] textarea'); await pg.keyboard.type('Which feed do you open first?'); await pg.locator('dialog[open] [aria-label="Add poll"]').click(); await pg.getByLabel('Choice 1').fill('For you'); await pg.getByLabel('Choice 2').fill('Following'); }],
  ['thread', async (pg) => { await go(pg, 'p/@relay_scout'); const r = await firstPost(pg); await go(pg, r); }],
  ['thread-reply-chain', async (pg, env) => {
    const w = env.server.world;
    const r = w.posts.find((p) => p.kind === 'reply' && w.posts.find((q) => q.id === p.parent.id)?.kind === 'reply');
    await go(pg, `post/${r.key}/${r.id}`);
  }],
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
