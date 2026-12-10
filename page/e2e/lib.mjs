// Shared e2e helpers: Playwright's standalone chrome-headless-shell only (never the system Chrome).
import { chromium } from 'playwright-core';
import { existsSync } from 'node:fs';
import { startServer } from '../dev/server.mjs';
import { createWorld } from '../dev/fixtures.mjs';

// Fixture ids are deterministic hashes; these build routes to known conversations and communities.
const W = createWorld();
export const R = {
  dm: (handle) => 'messages/' + W.ids.dm(handle),
  group: 'messages/' + W.ids.group,
  myGroup: 'messages/' + W.ids.myGroup,
  oldGroup: 'messages/' + W.ids.oldGroup,
  community: (i) => 'communities/' + W.ids.community(i),
};

export const SHELL = process.env.ROCKET_HEADLESS_SHELL ||
  '/Users/muffin/Library/Caches/ms-playwright/chromium_headless_shell-1243/chrome-headless-shell-mac-arm64/chrome-headless-shell';

export async function setup({ port = 0 } = {}) {
  if (!existsSync(SHELL)) throw new Error('chrome-headless-shell not found: ' + SHELL);
  const server = await startServer({ port });
  const browser = await chromium.launch({ executablePath: SHELL, args: ['--mute-audio'] });
  const base = `http://127.0.0.1:${server.port}/`;
  return { server, browser, base, close: async () => { await browser.close(); await server.close(); } };
}

export const DESKTOP = { viewport: { width: 1440, height: 900 } };
export const PHONE = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true };

/** New signed-in page. Collects console errors in `page.errors`. */
export async function open(ctx, base, server, { theme = 'dark', device = DESKTOP, route = '' } = {}) {
  const context = await ctx.newContext({ ...device, colorScheme: theme, reducedMotion: 'reduce' });
  const page = await context.newPage();
  page.errors = [];
  page.on('pageerror', (e) => page.errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') page.errors.push(m.text()); });
  await page.goto(base + '#ticket=' + server.newTicket());
  await page.waitForSelector('.app');
  if (route) await go(page, route);
  return page;
}

export async function go(page, route) {
  await page.evaluate((r) => { location.hash = '#/' + r; }, route);
  await settle(page);
}

export async function settle(page) {
  await page.waitForTimeout(150);
  await page.waitForFunction(() => !document.querySelector(':not(.more-loader) > .loading'), null, { timeout: 5000 }).catch(() => {});
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(120);
}
