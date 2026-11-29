// Quick manual check: open one route, print console errors, save a screenshot. node e2e/smoke.mjs <route> <out.png> [w] [h] [theme]
import { chromium } from 'playwright-core';
import { startServer } from '../dev/server.mjs';
const SHELL = '/Users/muffin/Library/Caches/ms-playwright/chromium_headless_shell-1243/chrome-headless-shell-mac-arm64/chrome-headless-shell';
const [route = '', out = '/tmp/rkui-smoke.png', W = '1366', Hh = '900', theme = 'dark'] = process.argv.slice(2);
const s = await startServer({ port: 59952 });
const b = await chromium.launch({ executablePath: SHELL });
const pg = await b.newPage({ viewport: { width: +W, height: +Hh }, colorScheme: theme });
pg.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') console.log('console', m.type(), m.text()); });
pg.on('pageerror', (e) => console.log('pageerror', e.message));
await pg.goto(`http://127.0.0.1:${s.port}/#ticket=${s.newTicket()}`);
await pg.waitForTimeout(800);
if (route) { await pg.evaluate((r) => { location.hash = '#/' + r; }, route); await pg.waitForTimeout(900); }
await pg.screenshot({ path: out });
console.log('ok', out);
await b.close(); await s.close();
