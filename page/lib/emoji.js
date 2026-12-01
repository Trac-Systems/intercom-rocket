// Emoji picker data and helpers (pure; tested in Node). The data module (lib/emoji-data.js, ~39 KB) loads on the
// first open of a picker, never with the page.

/** X's categories, in X's order: [id, label, tab glyph]. */
export const CATS = [
  ['recent', 'Recently used', '🕘'], ['people', 'Smileys & people', '😀'], ['nature', 'Animals & nature', '🐻'],
  ['food', 'Food & drink', '🍔'], ['activity', 'Activity', '⚽'], ['travel', 'Travel & places', '🚗'],
  ['objects', 'Objects', '💡'], ['symbols', 'Symbols', '🔣'], ['flags', 'Flags', '🏁'],
];

/** Parsed groups: { people: [{e, n}], … } from the "emoji name|…" strings. */
export function parseEmoji(data) {
  const out = {};
  for (const [g, s] of Object.entries(data)) {
    out[g] = s ? s.split('|').map((x) => { const i = x.indexOf(' '); return { e: x.slice(0, i), n: x.slice(i + 1) }; }) : [];
  }
  return out;
}

let loaded = null;
/** The parsed data, loaded once. */
export const loadEmoji = () => (loaded ||= import('./emoji-data.js').then((m) => parseEmoji(m.EMOJI), (e) => { loaded = null; throw e; }));

/**
 * Search by name: every word of the query starts a word of the name ("thumbs" → 👍, "red heart", "flag ger").
 * Whole-name and first-word matches come first; at most `max` results.
 */
export function searchEmoji(groups, q, max = 120) {
  const words = String(q || '').toLowerCase().replace(/[:_]/g, ' ').split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const hits = [];
  for (const list of Object.values(groups)) {
    for (const x of list) {
      const parts = x.n.split(/[\s:,.'’“”()-]+/).filter(Boolean);
      if (!words.every((w) => parts.some((p) => p.startsWith(w)))) continue;
      const rank = x.n === words.join(' ') ? 0 : parts[0].startsWith(words[0]) ? 1 : 2;
      hits.push([rank, hits.length, x]);
    }
  }
  return hits.sort((a, b) => a[0] - b[0] || a[1] - b[1]).slice(0, max).map((h) => h[2]);
}

/** Recently used emoji in localStorage (newest first). Storage may be off (sandbox, private mode): then none. */
export function recentStore(storage = globalThis.localStorage, key = 'rocket.emoji.recent', max = 32) {
  const read = () => {
    try { const v = JSON.parse(storage?.getItem(key) || '[]'); return Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.length <= 32).slice(0, max) : []; } catch { return []; }
  };
  return {
    get: read,
    add(e) {
      const next = [e, ...read().filter((x) => x !== e)].slice(0, max);
      try { storage?.setItem(key, JSON.stringify(next)); } catch { /* storage off or full: recents just don't stick */ }
      return next;
    },
  };
}

/* ---------- composer text ---------- */

/**
 * Text with `ins` put at the selection [start, end); `pad` adds spaces so a link does not touch the words around it.
 * @returns {{ text: string, caret: number }}
 */
export function insertAt(text, start, end, ins, pad = false) {
  const t = String(text || '');
  const s = Math.max(0, Math.min(start ?? t.length, t.length)), e = Math.max(s, Math.min(end ?? s, t.length));
  const before = t.slice(0, s), after = t.slice(e);
  const pre = pad && before && !/\s$/.test(before) ? ' ' : '';
  const post = pad && !/^\s/.test(after) ? ' ' : '';
  const v = before + pre + ins + post + after;
  return { text: v, caret: (before + pre + ins + post).length };
}

/** The first link in a `text/uri-list` (comment lines start with #), or null. */
export function uriFromList(list) {
  for (const line of String(list || '').split(/\r?\n/)) {
    const l = line.trim();
    if (!l || l.startsWith('#')) continue;
    try { const u = new URL(l); if (u.protocol === 'http:' || u.protocol === 'https:') return l; } catch { /* not a link */ }
  }
  return null;
}

/**
 * What a drop or paste brings, from a DataTransfer-like object: `{ files }` (Rocket can't post them), `{ link }`,
 * `{ text }` or null. Files win: a copied picture also carries HTML or a file name as text.
 */
export function readTransfer(dt) {
  if (!dt) return null;
  const files = [...(dt.files || [])];
  const items = [...(dt.items || [])].filter((i) => i.kind === 'file');
  if (files.length || items.length) {
    const types = (files.length ? files : items).map((f) => f.type || '');
    return { files: types.length, image: types.some((t) => t.startsWith('image/')) };
  }
  const get = (t) => { try { return dt.getData(t) || ''; } catch { return ''; } };
  const link = uriFromList(get('text/uri-list'));
  if (link) return { link };
  const text = get('text/plain');
  if (text) return /^\s*https?:\/\/\S+\s*$/.test(text) ? { link: text.trim() } : { text };
  return null;
}

export const FILE_NOTE = 'Rocket can’t post image files yet. Paste a link to the image instead.';
export const OTHER_FILE_NOTE = 'Rocket can’t post files. Paste a link instead.';
