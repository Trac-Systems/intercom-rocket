// Pure helpers: time, counts, safe text tokenizing. No DOM.

const MIN = 60e3, HOUR = 60 * MIN, DAY = 24 * HOUR;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Unix ms from an ISO string or number. */
export const ms = (at) => (typeof at === 'number' ? at : Date.parse(at));

/** X-style short age: now, 5m, 3h, 2d, Nov 3. */
export function ago(at, now = Date.now()) {
  const d = now - ms(at);
  if (!Number.isFinite(d)) return '';
  if (d < MIN) return 'now';
  if (d < HOUR) return Math.floor(d / MIN) + 'm';
  if (d < DAY) return Math.floor(d / HOUR) + 'h';
  if (d < 7 * DAY) return Math.floor(d / DAY) + 'd';
  const t = new Date(ms(at));
  return MONTHS[t.getMonth()] + ' ' + t.getDate();
}

/** Full local timestamp for tooltips. */
export function stamp(at) {
  const t = new Date(ms(at));
  if (Number.isNaN(t.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  return `${MONTHS[t.getMonth()]} ${t.getDate()}, ${t.getFullYear()} · ${p(t.getHours())}:${p(t.getMinutes())}`;
}

/** 999, 1.2K, 34K, 1.5M. */
export function count(n) {
  if (!n || n < 0) return '';
  if (n < 1000) return String(n);
  if (n < 1e4) return (Math.floor(n / 100) / 10).toString().replace(/\.0$/, '') + 'K';
  if (n < 1e6) return Math.floor(n / 1000) + 'K';
  return (Math.floor(n / 1e5) / 10).toString().replace(/\.0$/, '') + 'M';
}

/** `a1b2…e9f0` for a 64-hex key. */
export const shortKey = (k) => (typeof k === 'string' && k.length > 12 ? k.slice(0, 6) + '…' + k.slice(-4) : k || '');

/** Display handle with @, or a short key when the account has no handle. */
export const at = (handle, key) => (handle ? '@' + handle : shortKey(key));

// Handles follow the protocol: ^[a-z0-9_]{2,24}$ (matched case-insensitively, linked in lower case).
const TOKEN = /(https?:\/\/[^\s<>"']+[^\s<>"'.,;:!?)\]])|(^|[^\w@$#])([#$@])([A-Za-z0-9_]{1,32})/g;

/**
 * Split untrusted text into plain and typed segments. The page renders every segment as a text
 * node, so markup in the text never becomes markup in the page.
 * @returns {{t:'text'|'url'|'tag'|'ticker'|'mention', v:string}[]}
 */
export function tokens(text) {
  const s = String(text ?? '');
  const out = [];
  let last = 0;
  for (const m of s.matchAll(TOKEN)) {
    let start = m.index;
    let seg;
    if (m[1]) seg = { t: 'url', v: m[1] };
    else {
      start += m[2].length;
      const kind = m[3] === '#' ? 'tag' : m[3] === '$' ? 'ticker' : 'mention';
      if (kind === 'ticker' && !/^[A-Za-z][A-Za-z0-9]{0,9}$/.test(m[4])) continue;
      if (kind === 'mention' && !/^[A-Za-z0-9_]{2,24}$/.test(m[4])) continue;
      if (kind === 'tag' && !/^[A-Za-z_]/.test(m[4])) continue;
      seg = { t: kind, v: m[4] };
    }
    if (start > last) out.push({ t: 'text', v: s.slice(last, start) });
    out.push(seg);
    last = start + (seg.t === 'url' ? seg.v.length : seg.v.length + 1);
  }
  if (last < s.length) out.push({ t: 'text', v: s.slice(last) });
  return out;
}

/** Only http(s) links become anchors. */
export function safeUrl(u) {
  try { const x = new URL(u); return x.protocol === 'http:' || x.protocol === 'https:' ? x.href : null; } catch { return null; }
}

/** Link text without the scheme, shortened. */
export function urlLabel(u) {
  const s = u.replace(/^https?:\/\/(www\.)?/, '');
  return s.length > 32 ? s.slice(0, 31) + '…' : s;
}

/** Stable hue for an account's fallback avatar. */
export function hue(key) {
  let h = 0;
  for (const c of String(key || '')) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return h % 360;
}

/** One or two letters for a fallback avatar. */
export function initials(name, handle) {
  const s = String(name || handle || '?').replace(/[^\p{L}\p{N} ]/gu, ' ').trim();
  const parts = s.split(/\s+/).filter(Boolean);
  if (!parts.length) return '?';
  return (parts.length > 1 ? parts[0][0] + parts[1][0] : parts[0].slice(0, 2)).toUpperCase();
}

/** Posts are editable for one hour (docs/API.md). */
export const EDIT_WINDOW = 60 * MIN;
export const canEdit = (post, now = Date.now()) => !!post?.own && now - ms(post.at) < EDIT_WINDOW && post.kind !== 'repost';

/** Direct messages: the sender edits within 15 minutes and deletes while the message is retained. */
export const DM_EDIT_WINDOW = 15 * MIN;
export const canEditDm = (d, me, now = Date.now()) => !!d && d.key === me && !d.deleted && d.untrustedText != null && now - ms(d.at) < DM_EDIT_WINDOW;
export const canDeleteDm = (d, me) => !!d && d.key === me && !d.deleted;

export const MAX_POST = 500;

/** API error → one short line for a toast. A near-duplicate post (409 duplicate) is not a rate limit. */
export function errText(e) {
  if (!e) return '';
  if (e.code === 'duplicate') return 'Too similar to a post you just made';
  if (e.code === 'rate_limited') return 'Slow down: rate limit reached';
  if (e.code === 'forbidden') return 'Not allowed by your settings';
  if (e.code === 'unreachable') return 'Your node is not reachable';
  return e.message || 'Something went wrong';
}

/** Who wrote a post, from its signed `authorKind`: 'agent', 'app', or null for the owner or an older client. */
export const writtenBy = (p) => (p?.authorKind === 'app' ? 'app' : p?.authorKind === 'agent' || (p?.agent === true && p?.authorKind == null) ? 'agent' : null);
