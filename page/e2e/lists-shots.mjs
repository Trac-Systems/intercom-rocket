// Bounded lists with large fixtures (ROCKET_DEV_MANY=1): every view shows one page or a capped search, never one row
// per item. Prints the counts it sees and writes desktop (1440) and phone (390) dark screenshots to LISTS_SHOTS.
process.env.ROCKET_DEV_MANY = '1';
const { setup, open, go, DESKTOP, PHONE } = await import('./lib.mjs');
const out = process.env.LISTS_SHOTS || 'e2e/shots';
const only = process.env.LISTS_ONLY ? process.env.LISTS_ONLY.split(',') : null;
const { mkdirSync } = await import('node:fs');
mkdirSync(out, { recursive: true });
const hard = setTimeout(() => { console.error('lists-shots: hard timeout'); process.exit(2); }, 300_000);
const { server, browser, base, close } = await setup();

/** name → [route, prepare(page) → counts, element to shoot (null: full page)] */
const VIEWS = {
  agents: ['settings/agents', async (p) => ({ cards: await p.locator('section.card[aria-label]').count(), pager: await p.locator('.pager').count() }), null],
  'agents-search': ['settings/agents', async (p) => {
    await p.getByRole('searchbox', { name: 'Search agents' }).fill('agent-3');
    await p.waitForTimeout(200);
    return { cards: await p.locator('section.card[aria-label^="agent-3"]').count() };
  }, null],
  'muted-words': ['settings/feed', async (p) => ({ chips: await p.locator('.chips .chip').count(), pager: await p.locator('.pager').count() }), null],
  'muted-words-search': ['settings/feed', async (p) => {
    await p.getByRole('searchbox', { name: 'Search muted words' }).fill('word49');
    await p.waitForTimeout(200);
    return { chips: await p.locator('.chips .chip').count() };
  }, null],
  'never-mention': ['settings/agents', async (p) => ({ chips: await p.locator('.pfield .chips .chip').count() }), '.posting'],
  lists: ['lists', async (p) => ({ rows: await p.locator('a.rowlink').count() }), null],
  'list-members': ['lists/l-big', async (p) => {
    await p.getByRole('tab', { name: 'Accounts' }).evaluate((b) => b.click());
    await p.waitForTimeout(250);
    return { rows: await p.locator('.row.member').count() };
  }, null],
  communities: ['communities', async (p) => ({ rows: await p.locator('a.rowlink').count() }), null],
  'communities-more': ['communities', async (p) => {
    await p.getByRole('button', { name: 'Show more' }).evaluate((b) => b.click());
    await p.waitForTimeout(300);
    return { rows: await p.locator('a.rowlink').count(), range: await p.locator('.pager .muted').first().textContent() };
  }, null],
  'communities-search': ['communities', async (p) => {
    await p.getByRole('searchbox', { name: 'Search communities' }).fill('circle 1');
    await p.waitForTimeout(400);
    return { rows: await p.locator('a.rowlink').count() };
  }, null],
};

try {
  for (const [name, device] of [['desktop', DESKTOP], ['phone', PHONE]]) {
    for (const [view, [route, prep, shoot]] of Object.entries(VIEWS)) {
      if (only && !only.includes(view)) continue;
      const page = await open(browser, base, server, { device });
      await go(page, route);
      const counts = await prep(page);
      const path = `${out}/${view}-${name}.png`;
      if (shoot) await page.locator(shoot).first().screenshot({ path });
      else await page.screenshot({ path, fullPage: true });
      console.log(name, view, JSON.stringify({ ...counts, dom: await page.evaluate(() => document.querySelectorAll('*').length), errors: page.errors }));
      await page.context().close();
    }
  }
} finally { await close(); clearTimeout(hard); }
