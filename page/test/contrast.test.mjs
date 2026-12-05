// Pins WCAG contrast for the text/background token pairs in both themes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const css = readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
function tokens(block) { const out = {}; for (const m of block.matchAll(/--([\w-]+):\s*(#[0-9A-Fa-f]{6})/g)) out[m[1]] = m[2]; return out; }
const dark = tokens(css.slice(css.indexOf(':root {'), css.indexOf('@media (prefers-color-scheme: light)')));
const light = { ...dark, ...tokens(css.slice(css.indexOf(':root[data-theme="light"]'), css.indexOf('* { box-sizing'))) };

const lum = (hex) => { const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)); return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]; };
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

const PAIRS = [['ink', 'bg', 7], ['ink', 'surface', 7], ['muted', 'bg', 4.5], ['muted', 'surface', 4.5], ['faint', 'bg', 4.5], ['faint', 'surface', 4.5],
  ['accent', 'bg', 4.5], ['accent', 'surface', 4.5], ['agent', 'surface', 4.5], ['ok', 'bg', 4.5], ['bad', 'bg', 4.5], ['info', 'bg', 4.5], ['warn', 'bg', 4.5],
  // Relays: speaking ring (non-text, WCAG 1.4.11 3:1), REC and the encrypted line on cards and sheets.
  ['ring', 'bg', 3], ['ring', 'surface', 3], ['bad', 'surface', 4.5], ['ok', 'surface', 4.5], ['accent', 'surface-2', 4.5]];

for (const [name, t] of [['dark', dark], ['light', light]]) {
  test(`contrast in ${name} theme`, () => {
    for (const [fg, bg, min] of PAIRS) {
      const r = ratio(t[fg], t[bg]);
      assert.ok(r >= min, `${name}: --${fg} ${t[fg]} on --${bg} ${t[bg]} = ${r.toFixed(2)} < ${min}`);
    }
  });
}

test('gradient ends keep the dark button label readable', () => {
  for (const end of [dark['brand-1'], dark['brand-2']]) assert.ok(ratio(dark['on-grad'], end) >= 3, end);
  assert.ok(ratio('#FFFFFF', dark['brand-1']) >= 4.5, 'white on brand-1 (badges)');
});
