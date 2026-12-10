// Screenshots of Settings > Agents > Where with many joined communities (ROCKET_DEV_MANY=1 adds 60), to check the
// picker stays bounded: chips for the chosen ones, a search that shows at most 8 matches. Writes to WHERE_SHOTS.
process.env.ROCKET_DEV_MANY = '1';
const { setup, open, DESKTOP, PHONE } = await import('./lib.mjs');
const out = process.env.WHERE_SHOTS || 'e2e/shots';
const { mkdirSync } = await import('node:fs');
mkdirSync(out, { recursive: true });
const hard = setTimeout(() => { console.error('where-shots: hard timeout'); process.exit(2); }, 120_000);
const { server, browser, base, close } = await setup();
try {
  for (const [name, device] of [['desktop', DESKTOP], ['phone', PHONE]]) {
    const page = await open(browser, base, server, { device, route: 'settings/agents' });
    const card = page.locator('section.card[aria-label="claude-code"]');
    await card.waitFor();
    await card.getByRole('button', { name: 'Only in chosen communities' }).click();
    await card.locator('.where-found button').first().waitFor();
    const before = await card.locator('.where-found button').count();
    await card.locator('.where-found button').first().click();
    await card.locator('.where-chips .chip').first().waitFor();
    await card.locator('input[type=search]').fill('Topic group 1');
    await page.waitForTimeout(400);
    const matches = await card.locator('.where-found button').count();
    const rows = await page.locator('.where-opts label, .where-opts input[type=checkbox]').count();
    await card.screenshot({ path: `${out}/where-${name}.png` });
    console.log(name, JSON.stringify({ shownBeforeSearch: before, matchesAfterSearch: matches, checkboxRows: rows, errors: page.errors }));
    await page.context().close();
  }
} finally { await close(); clearTimeout(hard); }
