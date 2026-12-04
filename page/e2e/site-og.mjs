// Renders site/og.png (1200x630), the one fixed link card for every Rocket link. Run: node e2e/site-og.mjs
import { chromium } from 'playwright-core';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { SHELL } from './lib.mjs';

const site = new URL('../../site/', import.meta.url);
const logo = readFileSync(new URL('index.html', site), 'utf8').match(/<svg class="logo"[\s\S]*?<\/svg>/)[0]
  .replace('width="40" height="40"', 'width="168" height="168"');
const font = readFileSync(new URL('exo-latin.woff2', site)).toString('base64');
const html = `<!doctype html><style>
@font-face { font-family: Exo; font-weight: 100 900; src: url(data:font/woff2;base64,${font}) format("woff2"); }
html, body { margin: 0; width: 1200px; height: 630px; background: #0B0B0C; color: #E5E7EB; font-family: Exo, sans-serif; overflow: hidden; }
.f { position: absolute; inset: 0; display: flex; align-items: center; gap: 64px; padding: 0 96px; }
.logo .lg-g { fill: rgba(197, 68, 89, .14); } .logo .lg-a { fill: #E8667D; } .logo .lg-b { fill: #E8667D; opacity: .5; }
h1 { margin: 0; font-size: 88px; line-height: 1; font-weight: 800; letter-spacing: -.03em; }
p { margin: 22px 0 0; font-size: 34px; color: #A1A1AA; line-height: 1.3; max-width: 760px; }
.bar { position: absolute; left: 0; right: 0; bottom: 0; height: 10px; background: linear-gradient(100deg, #C54459, #F79E6D); }
</style><div class="f">${logo}<div><h1>Open in Rocket</h1><p>A link to a post, profile, community or list. It opens in your own Rocket.</p></div></div><div class="bar"></div>`;

const browser = await chromium.launch({ executablePath: SHELL });
const page = await browser.newPage({ viewport: { width: 1200, height: 630 } });
await page.setContent(html);
await page.evaluate(() => document.fonts.ready);
const out = fileURLToPath(new URL('og.png', site));
await page.screenshot({ path: out, type: 'png' });
await browser.close();
console.log(out);
