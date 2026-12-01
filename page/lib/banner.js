// Profile banner adapter. The node gains banner support separately (a `set.banner` field on the `profile` tool, the
// profile's `banner` hash and GET /api/v1/banners/<sha256>). The page asks the node's own tool schema whether
// `set.banner` exists: if not, the banner control stays hidden and the profile keeps its gradient.
import { BANNER } from './image.js';

/**
 * Rocket's HTTP server takes request bodies up to 32 KiB (src/server.js `limit`), and one `profile set` can carry a
 * new picture (≤ 8,192 base64 chars) plus the text fields next to the banner. So the banner gets at most what is left,
 * as raw bytes: (32,768 − 8,192 − 2,048) × 3 / 4. Raise this together with the server limit.
 */
// The node accepts a profile body of 32 KiB plus one base64 banner (src/server.js), so the banner limit itself binds.
export const BODY_ROOM = 64 * 1024;

/**
 * Banner limits from the `profile` tool schema, or null when this node has no banner support.
 * The byte budget follows the schema's base64 maxLength when it gives one; size and types stay 3:1 WebP/JPEG.
 * @param {{tools?: {name: string, inputSchema?: any}[]}|null|undefined} list GET /tools data
 */
export function bannerSpec(list) {
  const tool = list?.tools?.find((t) => t.name === 'profile' || t.name === 'rocket_profile');
  const field = tool?.inputSchema?.properties?.set?.properties?.banner;
  if (!field || typeof field !== 'object') return null;
  const max = Number.isInteger(field.maxLength) && field.maxLength > 0 ? Math.floor(field.maxLength * 3 / 4) : BANNER.room;
  return { ...BANNER, room: Math.min(BANNER.room, max, BODY_ROOM) };
}

let cached = null;
/** Ask the node once per page load. @param {{tools: () => Promise<any>}} api */
export function loadBannerSpec(api) {
  cached ??= api.tools().then(bannerSpec, () => { cached = null; return null; });
  return cached;
}
/** For tests and after a node restart. */
export const resetBannerSpec = () => { cached = null; };

/** The `profile set` fields for a banner change: base64 to set, '' to remove, undefined to keep. @param {string|undefined} b64 */
export const bannerPatch = (b64) => (b64 === undefined ? {} : { banner: b64 });
