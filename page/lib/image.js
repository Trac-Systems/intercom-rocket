// Profile pictures in the browser: crop geometry and encoding under a byte budget. Nothing leaves the tab until
// Save; the node checks the image again and signs it (avatar inside the card, banner as its own record).

/** The avatar travels inside the signed card: 96 × 96 WebP or PNG of at most 6 KB (packages/social/src/avatar.js). */
export const AVATAR = { w: 96, h: 96, room: 6144, types: ['image/webp', 'image/png'], round: true };
/**
 * Banner defaults until the node says otherwise (lib/banner.js reads the limits from the tool schema): 3:1 like X,
 * at most 1500 × 500 WebP or JPEG. Smaller sizes are tried when the largest does not fit the budget.
 */
export const BANNER = { w: 1500, h: 500, room: 64 * 1024, types: ['image/webp', 'image/jpeg'], sizes: [[1500, 500], [1200, 400], [900, 300]] };
export const QUALITIES = [0.92, 0.85, 0.78, 0.7, 0.62, 0.54, 0.46, 0.38, 0.3, 0.22];
/** Files above this are refused before decoding. */
export const MAX_FILE = 20 * 1024 * 1024;

/** Bytes of a base64 data URL's payload. @param {string} url */
export function dataUrlBytes(url) {
  const b64 = url.slice(url.indexOf(',') + 1);
  return Math.floor(b64.length * 3 / 4) - (b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0);
}
/** The base64 payload of a data URL. @param {string} url */
export const base64Of = (url) => url.slice(url.indexOf(',') + 1);
/** @param {number} n */
export const kb = (n) => (n / 1024).toFixed(1).replace(/\.0$/, '') + ' KB';

/**
 * Encode a canvas under `room` bytes, trying each type in order: lossy types at falling quality, PNG once.
 * A browser that cannot encode a type returns PNG from toDataURL; that answer is skipped unless PNG was asked for.
 * @param {{toDataURL: (type: string, q?: number) => string}} canvas @param {number} room @param {string[]} types
 * @returns {{url: string, bytes: number, type: string, quality: number|null} | null}
 */
export function encodeUnder(canvas, room, types) {
  for (const type of types) {
    const lossy = type !== 'image/png';
    for (const q of lossy ? QUALITIES : [null]) {
      const url = q == null ? canvas.toDataURL(type) : canvas.toDataURL(type, q);
      if (!url.startsWith('data:' + type)) break; // no encoder for this type here
      const bytes = dataUrlBytes(url);
      if (bytes <= room) return { url, bytes, type, quality: q };
    }
  }
  return null;
}

/**
 * Cover-fit an image into a w × h frame, then zoom. Returns the scale (frame px per image px).
 * @param {{w: number, h: number}} img natural size @param {number} w @param {number} h @param {number} zoom
 */
export const coverScale = (img, w, h, zoom) => Math.max(w / img.w, h / img.h) * zoom;

/**
 * Keep the frame inside the image: (x, y) is the image point at the frame centre.
 * @param {{w: number, h: number}} img @param {number} w @param {number} h @param {number} zoom @param {number} x @param {number} y
 */
export function clampCenter(img, w, h, zoom, x, y) {
  const s = coverScale(img, w, h, zoom);
  const hx = w / 2 / s, hy = h / 2 / s;
  return { x: Math.min(Math.max(x, hx), img.w - hx), y: Math.min(Math.max(y, hy), img.h - hy) };
}

/**
 * Draw the cropped image into a canvas context of size w × h.
 * @param {CanvasRenderingContext2D} g @param {CanvasImageSource} src @param {{w: number, h: number}} img
 * @param {number} w @param {number} h @param {{zoom: number, x: number, y: number}} st
 */
export function drawCrop(g, src, img, w, h, st) {
  const s = coverScale(img, w, h, st.zoom);
  g.clearRect(0, 0, w, h);
  g.imageSmoothingEnabled = true;
  g.imageSmoothingQuality = 'high';
  g.drawImage(src, w / 2 - st.x * s, h / 2 - st.y * s, img.w * s, img.h * s);
}

/** Read a picked file as an <img> (a data: URL keeps the canvas untainted and fits the page's img-src). @param {File} file */
export function readImage(file) {
  return new Promise((resolve, reject) => {
    if (file.size > MAX_FILE) { reject(new Error('That file is too large to use as a picture')); return; }
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('That file could not be read'));
    reader.onload = () => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('That file is not an image this browser can read'));
      img.src = String(reader.result);
    };
    reader.readAsDataURL(file);
  });
}

/**
 * Render the crop at each output size until one encodes under the budget.
 * @param {(w: number, h: number) => {toDataURL: (type: string, q?: number) => string}} paint draws the crop at w × h
 * @param {{w: number, h: number, room: number, types: string[], sizes?: number[][]}} spec
 */
export function encodeCrop(paint, spec) {
  for (const [w, h] of spec.sizes || [[spec.w, spec.h]]) {
    const r = encodeUnder(paint(w, h), spec.room, spec.types);
    if (r) return { ...r, w, h };
  }
  return null;
}
