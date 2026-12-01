import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dataUrlBytes, base64Of, encodeUnder, encodeCrop, clampCenter, coverScale, kb, AVATAR, BANNER } from '../lib/image.js';
import { bannerSpec, bannerPatch, loadBannerSpec, resetBannerSpec, BODY_ROOM } from '../lib/banner.js';

const url = (type, n) => 'data:' + type + ';base64,' + Buffer.alloc(n, 7).toString('base64');

test('data URL byte counts match the decoded payload', () => {
  for (const n of [0, 1, 2, 3, 4, 5, 6144]) assert.equal(dataUrlBytes(url('image/png', n)), n);
  assert.equal(base64Of('data:image/webp;base64,QUJD'), 'QUJD');
  assert.equal(kb(6144), '6 KB');
  assert.equal(kb(4300), '4.2 KB');
});

test('encodeUnder steps quality down, then falls back to the next type', () => {
  // Fake canvas: WebP size shrinks with quality; PNG is fixed.
  const canvas = (webp = true, png = 5000) => ({ calls: [], toDataURL(type, q) {
    this.calls.push([type, q]);
    if (type === 'image/webp' && webp) return url(type, Math.round(10000 * q));
    if (type === 'image/jpeg') return url(type, Math.round(9000 * q));
    return url('image/png', png);
  } });
  const c = canvas();
  const r = encodeUnder(c, 6144, AVATAR.types);
  assert.equal(r.type, 'image/webp');
  assert.equal(r.quality, 0.54);
  assert.ok(r.bytes <= 6144);
  // No WebP encoder (Safari before 14): the PNG answer for a WebP request is skipped, real PNG used.
  const noWebp = encodeUnder(canvas(false), 6144, AVATAR.types);
  assert.equal(noWebp.type, 'image/png');
  assert.equal(encodeUnder(canvas(false, 9000), 6144, AVATAR.types), null);
  // Banner: WebP only (the node accepts static WebP banners); without a WebP encoder there is no banner.
  assert.equal(encodeUnder(canvas(false), 3000, BANNER.types), null);
});

test('encodeCrop tries smaller banner sizes until one fits', () => {
  const sizes = [];
  const paint = (w, h) => { sizes.push([w, h]); return { toDataURL: (type, q) => url(type, Math.round(w * h * q / 20)) }; };
  const r = encodeCrop(paint, { ...BANNER, room: 4000 });
  assert.deepEqual(sizes.map((s) => s[0]), [1500, 1200, 900]);
  assert.equal(r.w, 900);
  assert.equal(r.h, 300);
  assert.ok(r.bytes <= 4000);
});

test('the crop frame stays inside the image', () => {
  const img = { w: 400, h: 200 };
  assert.equal(coverScale(img, 96, 96, 1), 96 / 200);
  assert.deepEqual(clampCenter(img, 96, 96, 1, 0, 0), { x: 100, y: 100 });
  assert.deepEqual(clampCenter(img, 96, 96, 2, 390, 190), { x: 350, y: 150 });
  const b = clampCenter({ w: 3000, h: 3000 }, 1500, 500, 1, 1500, 0);
  assert.equal(b.y, 500);
});

test('banner support comes from the node’s profile schema', async () => {
  assert.equal(bannerSpec(null), null);
  assert.equal(bannerSpec({ tools: [{ name: 'profile', inputSchema: { type: 'object' } }] }), null);
  assert.equal(bannerSpec({ tools: [{ name: 'profile', inputSchema: { properties: { set: { properties: { avatar: {} } } } } }] }), null);
  const on = (maxLength) => ({ tools: [{ name: 'profile', inputSchema: { properties: { set: { properties: { banner: { type: 'string', maxLength } } } } } }] });
  assert.equal(bannerSpec(on(undefined)).room, Math.min(BANNER.room, BODY_ROOM));
  assert.equal(bannerSpec(on(8000)).room, 6000);
  assert.deepEqual(bannerPatch(undefined), {});
  assert.deepEqual(bannerPatch(''), { banner: '' });
  resetBannerSpec();
  let calls = 0;
  const api = { tools: async () => { calls++; return on(undefined); } };
  assert.ok(await loadBannerSpec(api));
  await loadBannerSpec(api);
  assert.equal(calls, 1);
  resetBannerSpec();
});
