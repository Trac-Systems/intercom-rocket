import { createHash } from 'node:crypto';
import { decodeBase64, imageInfo, readImageFile } from './avatar.js';

export const BANNER_MAX_BYTES = 64 * 1024;
export const BANNER_MAX_BASE64 = Math.ceil(BANNER_MAX_BYTES / 3) * 4;
export const BANNER_FORMAT = 'static WebP in a 3:1 ratio, at most 1500×500 pixels and 64 KiB (65,536 bytes), without EXIF or XMP';
export const BANNER_RULE = 'banner: ' + BANNER_FORMAT;
export const BANNER_CACHE_COUNT = 64;
export const BANNER_CACHE_BYTES = 2 * 1024 * 1024;
export const BANNER_REF_COUNT = 10_000;

export function parseBanner(value) {
  const bytes = Buffer.isBuffer(value) ? value : decodeBase64(value, BANNER_MAX_BYTES);
  if (!bytes || bytes.length > BANNER_MAX_BYTES) return null;
  const info = imageInfo(bytes);
  if (info?.type !== 'image/webp' || info.width !== 3 * info.height || info.height > 500) return null;
  return { ...info, bytes, hash: createHash('sha256').update(bytes).digest('hex') };
}

export function readBannerFile(path, platform) {
  return readImageFile(path, { label: 'banner', maxBytes: BANNER_MAX_BYTES, rule: BANNER_RULE }, platform);
}
