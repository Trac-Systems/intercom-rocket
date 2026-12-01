import { createHash } from 'node:crypto';
import { decodeBase64, imageInfo } from '../packages/social/src/avatar.js';

export const CARD_IMAGE_BYTES = 40 * 1024;
export const CARD_IMAGE_BASE64 = Math.ceil(CARD_IMAGE_BYTES / 3) * 4;
const WIDTH = 600;
const HEIGHT = 315;
let sharpModule;
let encodes = 0;

export function parseCardImage(value) {
  const bytes = Buffer.isBuffer(value) ? value : decodeBase64(value, CARD_IMAGE_BYTES);
  if (!bytes || bytes.length > CARD_IMAGE_BYTES) return null;
  const info = imageInfo(bytes);
  if (info?.type !== 'image/webp' || !info.width || !info.height || info.width > WIDTH || info.height > HEIGHT) return null;
  return { ...info, bytes, hash: createHash('sha256').update(bytes).digest('hex') };
}

// Match the raster signature before handing bytes to libvips. In particular SVG and XML
// never reach an image decoder even if the remote server labels them as a raster format.
function matchesType(bytes, type) {
  switch (type) {
    case 'image/png': return bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
    case 'image/jpeg': return bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'));
    case 'image/webp': return bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP';
    case 'image/gif': return /^GIF8[79]a$/u.test(bytes.toString('latin1', 0, 6));
    default: return false;
  }
}

export async function cardThumbnail(bytes, type, signal) {
  if (encodes >= 2 || !matchesType(bytes, type)) return null;
  encodes++;
  try {
    const { default: sharp } = await (sharpModule ??= import('sharp'));
    for (const [width, height, quality] of [[WIDTH, HEIGHT, 70], [420, 220, 55], [300, 158, 45]]) {
      signal.throwIfAborted();
      const image = await sharp(bytes, { autoOrient: true, pages: 1, limitInputPixels: 12_000_000 })
        .resize(width, height, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality, effort: 2 }).timeout({ seconds: 2 }).toBuffer();
      signal.throwIfAborted();
      const parsed = parseCardImage(image);
      if (parsed) return parsed;
    }
    return null;
  } finally {
    encodes--;
  }
}
