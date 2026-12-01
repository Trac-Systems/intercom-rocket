// Tiny deterministic 96×96 PNG avatars for the fixture (abstract shapes; within Gator's 6 KiB card bound).
import { deflateSync, crc32 } from 'node:zlib';
import { createHash } from 'node:crypto';

function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td) >>> 0);
  return Buffer.concat([len, td, crc]);
}
const hsl = (h, s, l) => {
  s /= 100; l /= 100;
  const k = (n) => (n + h / 30) % 12, a = s * Math.min(l, 1 - l);
  const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return [f(0), f(8), f(4)].map((x) => Math.round(x * 255));
};

/** @returns {Buffer} PNG bytes */
export function avatarPng(seed, size = 96) { return shapePng(seed, size, size); }

/** Link-card picture (1.91:1, like an og:image), same drawing as the avatars. */
export const cardPng = (seed) => shapePng(seed, 600, 314);

function shapePng(seed, width, size) {
  const h = createHash('sha256').update(seed).digest();
  const hue = (h[0] / 255) * 360, hue2 = (hue + 40 + (h[1] % 80)) % 360;
  const shape = h[2] % 3;
  const c1 = hsl(hue, 55, 34), c2 = hsl(hue2, 70, 62), c3 = hsl(hue2, 80, 88);
  const raw = Buffer.alloc((width * 3 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (width * 3 + 1)] = 0;
    for (let x = 0; x < width; x++) {
      const t = (x + y) / (width + size);
      let c = c1.map((v, i) => Math.round(v + (c2[i] - v) * t));
      const dx = x - width / 2, dy = y - size * 0.55;
      const inShape = shape === 0 ? dx * dx + dy * dy < (size * 0.22) ** 2
        : shape === 1 ? Math.abs(dx) + Math.abs(dy) < size * 0.26
        : Math.abs(dx) < size * 0.2 && Math.abs(dy) < size * 0.2;
      if (inShape) c = c3;
      raw.set(c, y * (width * 3 + 1) + 1 + x * 3);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

export const sha256 = (b) => createHash('sha256').update(b).digest('hex');
