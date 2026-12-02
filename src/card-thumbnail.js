import { createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { decodeBase64 } from '../packages/social/src/avatar.js';
import { CARD_IMAGE_BYTES, CARD_IMAGE_SOURCE_BYTES, jpegSize } from './card-jpeg.js';

export { CARD_IMAGE_BYTES } from './card-jpeg.js';
export const CARD_IMAGE_BASE64 = Math.ceil(CARD_IMAGE_BYTES / 3) * 4;
export const CARD_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif']);
let active = 0;

export function parseCardImage(value) {
  const bytes = Buffer.isBuffer(value) ? value : decodeBase64(value, CARD_IMAGE_BYTES);
  if (!bytes || bytes.length > CARD_IMAGE_BYTES) return null;
  const size = jpegSize(bytes, true);
  return size ? { ...size, type: 'image/jpeg', bytes, hash: createHash('sha256').update(bytes).digest('hex') } : null;
}

export async function cardThumbnail(bytes, type, signal) {
  if (!Buffer.isBuffer(bytes) || bytes.length > CARD_IMAGE_SOURCE_BYTES ||
      !CARD_IMAGE_TYPES.has(type) || signal?.aborted || active >= 2) return null;
  active++;
  let worker, timer, cancel;
  try {
    // A worker thread lets a preview's deadline interrupt synchronous codec work.
    worker = new Worker(new URL('./card-thumbnail-worker.js', import.meta.url), {
      workerData: { bytes, type }, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 96 },
    });
    const output = await new Promise(resolve => {
      cancel = () => resolve(null);
      timer = setTimeout(cancel, 5000).unref();
      signal?.addEventListener('abort', cancel, { once: true });
      worker.once('message', resolve);
      worker.once('error', cancel);
      worker.once('exit', cancel);
    });
    return output && !signal?.aborted ? parseCardImage(Buffer.from(output)) : null;
  } finally {
    clearTimeout(timer);
    if (cancel) signal?.removeEventListener('abort', cancel);
    try { await worker?.terminate(); } finally { active--; }
  }
}
