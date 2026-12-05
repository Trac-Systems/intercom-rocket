import { at } from './format.js';

// One display-name lookup for the whole page. Many rows from the node carry only a key (a reposter, a Relay listener,
// a DM member, a notification actor) although the node has that account's card. A name missing from the row comes
// from the page's profile cache; an account the page has not loaded yet is queued once for a batched directory read
// (App's wantProfile), and the views re-render with the name when it arrives. App sets the source on every render.
const source = { profiles: new Map(), want: null };
export function setNameSource(profiles, want) {
  source.profiles = profiles || new Map();
  source.want = want || null;
}

const KEY = /^[0-9a-f]{64}$/;
const rowName = (p) => p.untrustedName ||
  (p.author && p.author !== p.key && p.author !== p.handle && !KEY.test(p.author) ? p.author : null);

/** Profile name, else the row's author name, else the handle (with '@' when `atHandle`), else the short key. */
export function nameOf(p, { atHandle = false } = {}) {
  if (!p) return at(null, undefined);
  const own = rowName(p);
  if (own) return own;
  const known = p.key ? source.profiles.get(p.key) : undefined;
  if (known?.untrustedName) return known.untrustedName;
  if (p.key && !known) source.want?.(p.key);
  const handle = p.handle || known?.handle;
  return handle ? (atHandle ? '@' + handle : handle) : at(null, p.key);
}

/** '@handle' (from the row or the profile cache), else the short key. Loads an unknown account like nameOf. */
export function handleOf(p, key = p?.key) {
  const known = key ? source.profiles.get(key) : undefined;
  if (key && !known && !p?.handle) source.want?.(key);
  return at(p?.handle || known?.handle, key);
}
