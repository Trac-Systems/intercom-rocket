// Share links for public Rocket items. Pure: no DOM, no network, no Node APIs.
// The same file is served three times and must stay byte-identical (test/share-link-copies.test.js):
//   src/share-link.js (server, agent tools) · page/lib/share-link.js (Rocket page) · site/share-link.js (link page)
//
// A link is https://trac-systems.github.io/intercom-rocket/#/<route>; the route after "#/" is a Rocket page route, so
// the link page can hand it to the visitor's own Rocket at http://127.0.0.1:7421/#/<route>. Only public items have
// routes here: posts, profiles, communities, published lists, Relays and a moment in a Relay recording
// (relay/<id>/replay?t=<seconds>). Messages, groups, bookmarks and drafts never do.

export const SITE = 'https://trac-systems.github.io/intercom-rocket/';
export const LOCAL = 'http://127.0.0.1:7421/';
export const KEY = /^[a-f0-9]{64}$/;
// Same as the protocol's ID (src/shared.js).
export const ID = /^[A-Za-z0-9_.:@-]{1,192}$/;
const RELAY_ID = /^r_[A-Za-z0-9_-]{32}$/;
const HANDLE = /^[a-z0-9_]{2,24}$/i;

export const KINDS = {
  post: 'A post on Rocket',
  profile: 'A profile on Rocket',
  community: 'A community on Rocket',
  list: 'A list on Rocket',
  relay: 'A Relay on Rocket',
  replay: 'A moment in a Relay recording on Rocket',
};

// Seconds into a recording; a Relay lasts at most a day.
const MAX_T = 86400;

const seg = (s) => { try { return decodeURIComponent(s); } catch { return null; } };

/**
 * Parse a fragment ("#/post/<key>/<id>"), a route ("post/<key>/<id>") or a full link. Strict: anything that is not
 * exactly one public item route returns null.
 * @param {unknown} input
 * @returns {null | {kind:'post', key:string, id:string} | {kind:'profile', key:string} | {kind:'community'|'relay', id:string} | {kind:'replay', id:string, t:number} | {kind:'list', key:string, id:string}}
 */
export function parseRoute(input) {
  if (typeof input !== 'string' || input.length > 600) return null;
  let s = input;
  const hash = s.indexOf('#');
  if (hash >= 0) s = s.slice(hash + 1);
  s = s.replace(/^\//, '');
  const q = s.indexOf('?');
  const path = q >= 0 ? s.slice(0, q) : s, query = q >= 0 ? s.slice(q + 1) : '';
  const parts = path.split('/');
  if (parts.some((p) => p === '')) return null;
  const d = parts.map(seg);
  if (d.some((p) => p === null)) return null;
  const [name, a, b] = d;
  if (name === 'post' && d.length === 3 && !query && KEY.test(a) && ID.test(b)) return { kind: 'post', key: a, id: b };
  if ((name === 'p' || name === 'u') && d.length === 2 && !query && KEY.test(a)) return { kind: 'profile', key: a };
  if (name === 'communities' && d.length === 2 && !query && KEY.test(a)) return { kind: 'community', id: a };
  if (name === 'relay' && d.length === 2 && !query && RELAY_ID.test(a)) return { kind: 'relay', id: a };
  if (name === 'relay' && d.length === 3 && b === 'replay' && RELAY_ID.test(a)) {
    const m = /^t=(0|[1-9][0-9]{0,4})$/.exec(query);
    if (!query) return { kind: 'replay', id: a, t: 0 };
    if (m && Number(m[1]) <= MAX_T) return { kind: 'replay', id: a, t: Number(m[1]) };
  }
  if (name === 'lists' && d.length === 2 && ID.test(a)) {
    const m = /^by=([a-f0-9]{64})$/.exec(query);
    if (m) return { kind: 'list', key: m[1], id: a };
  }
  return null;
}

/** The canonical Rocket route (no leading "#/") for a parsed item, or null. */
export function routeOf(item) {
  if (!item || typeof item !== 'object') return null;
  const r = item.kind === 'post' ? 'post/' + item.key + '/' + item.id
    : item.kind === 'profile' ? 'p/' + item.key
    : item.kind === 'community' ? 'communities/' + item.id
    : item.kind === 'relay' ? 'relay/' + item.id
    : item.kind === 'replay' ? 'relay/' + item.id + '/replay' + (Number.isInteger(item.t) && item.t > 0 ? '?t=' + item.t : '')
    : item.kind === 'list' ? 'lists/' + item.id + '?by=' + item.key
    : null;
  // Round trip through the parser: only routes it accepts leave this module.
  return r && parseRoute(r) ? r : null;
}

/** Public link for an item: the link page with the route in the fragment (never sent to the web server). */
export const shareUrl = (item) => { const r = routeOf(item); return r ? SITE + '#/' + r : null; };
/** The same item in the visitor's own Rocket. */
export const localUrl = (item) => { const r = routeOf(item); return r ? LOCAL + '#/' + r : null; };

/* ---------- text rules ---------- */

// Control characters (C0, DEL, C1) become spaces; bidi controls and marks, zero-width characters and BOM go.
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
const INVISIBLE = /[\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c\u200b-\u200d\u2060-\u2064\ufeff\u00ad]/g;
const URLS = /\b(?:https?:\/\/|www\.)\S+/gi;
const MENTIONS = /(^|[^\w@])@[A-Za-z0-9_]{1,32}\b/g;

/** One clean line of untrusted text: no controls, bidi or zero-width characters, no runs of spaces. */
export function cleanLine(text) {
  if (typeof text !== 'string') return '';
  const s = typeof text.toWellFormed === 'function' ? text.toWellFormed() : text;
  return s.replace(INVISIBLE, '').replace(CONTROL, ' ').replace(/\s+/g, ' ').trim();
}

/** Cut to at most `max` characters (code points) at a word boundary, with "…" when anything was cut. */
export function cut(text, max) {
  const cps = Array.from(text);
  if (cps.length <= max) return text;
  let s = cps.slice(0, max - 1).join('');
  const space = s.lastIndexOf(' ');
  if (space >= Math.floor(max * 0.5)) s = s.slice(0, space);
  return s.replace(/[\s.,;:!?\-–—]+$/, '') + '…';
}

/** Snippet text: the item's own words only, without links or @mentions, one line, at most `max` characters. */
export function snippet(text, max = 140) {
  const s = cleanLine(typeof text === 'string' ? text.replace(URLS, ' ') : '');
  return cut(cleanLine(s.replace(MENTIONS, '$1')), max);
}

/** A post whose text must not leave Rocket in a snippet or image (content warning, sensitive, deleted). */
export const hiddenPost = (p) => !p || !!(p.deleted || p.sensitive || p.nsfw || p.spoiler || p.contentWarning || p.cw);

const handleOf = (h) => (typeof h === 'string' && HANDLE.test(h) ? '@' + h.toLowerCase() : '');

/** Posts that may be shared: valid ref, not deleted, on a public or community channel (never a message channel). */
export function postShareable(p) {
  return !!p && typeof p === 'object' && !p.deleted && KEY.test(p.key) && ID.test(p.id) &&
    typeof p.channel === 'string' && (p.channel === 'soc/x' || p.channel.startsWith('soc/u/') || p.channel.startsWith('soc/c/'));
}

/**
 * Title, text and link for sharing an item, plus `line`: the one-line copy text (`"<text…>" — @handle <link>`).
 * `item` is the API object; `kind` one of post / profile / community / list / replay. Returns null for anything not public.
 * - post: Post (key, id, channel, handle, untrustedText; sensitive or deleted posts get the link only)
 * - profile: Profile (key, handle, untrustedName, untrustedBio)
 * - community: Community (id, untrustedName, untrustedDescription)
 * - list: List (id, key, published, untrustedName) plus `handle` of its owner when known
 * - replay: a moment in a public Relay recording (id, t in seconds; untrustedText and handle of the comment)
 */
export function shareInfo(kind, item, max = 140) {
  if (!item || typeof item !== 'object') return null;
  let ref, text = '', by = '';
  if (kind === 'post') {
    if (!postShareable(item)) return null;
    ref = { kind, key: item.key, id: item.id };
    if (!hiddenPost(item)) text = snippet(item.untrustedText, max);
    by = handleOf(item.handle);
  } else if (kind === 'profile') {
    ref = { kind, key: item.key };
    const name = snippet(item.untrustedName, 50), h = handleOf(item.handle);
    const head = name && h ? name + ' (' + h + ')' : name || h;
    const bio = snippet(item.untrustedBio, max);
    text = cut([head, bio].filter(Boolean).join(': '), max);
  } else if (kind === 'community') {
    ref = { kind, id: item.id };
    text = cut([snippet(item.untrustedName, 80), snippet(item.untrustedDescription, max)].filter(Boolean).join(': '), max);
  } else if (kind === 'list') {
    if (!item.published) return null;
    ref = { kind, key: item.key, id: item.id };
    const h = handleOf(item.handle);
    text = cut([snippet(item.untrustedName, 80), h && 'a list by ' + h].filter(Boolean).join(', '), max);
  } else if (kind === 'replay') {
    // A comment (or any moment) in a public Relay recording: the link opens the recording at second `t`.
    const t = Math.floor(Number(item.t) || 0);
    ref = { kind, id: item.id, t: t > 0 ? t : 0 };
    text = snippet(item.untrustedText, max);
    by = handleOf(item.handle);
  } else return null;
  const url = shareUrl(ref);
  if (!url) return null;
  const title = KINDS[kind];
  const said = kind === 'post' || kind === 'replay' ? (text ? '"' + text + '"' + (by ? ' — ' + by : '') : '') : text;
  return { kind, title, text: said, url, line: said ? said + ' ' + url : url };
}

/** Post text for the share image: same rules, longer cap (~280). Empty for hidden posts. */
export const imageText = (p) => (postShareable(p) && !hiddenPost(p) ? snippet(p.untrustedText, 280) : '');
