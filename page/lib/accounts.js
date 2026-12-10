// Accounts: optimistic follow state shared by every Follow button, the hover-card profile cache, the ranked-feed
// merge and count labels. Pure (no DOM, no preact), tested in Node.

/**
 * Optimistic follow state. A click sets an override for the key at once; every button for that account reads it.
 * The override stays until the call settled and fresh server data agrees, or is dropped when the call fails.
 */
export function createFollows({ max = 200, ttl = 10 * 60e3, now = Date.now } = {}) {
  const over = new Map(); // key → { on, settled, at }
  const subs = new Set();
  const emit = () => { for (const s of subs) s(); };
  // Bounded: at most `max` overrides (settled ones give way first), and a settled one no view confirmed within `ttl`
  // is dropped: the server value shows again.
  const live = (key) => { const o = over.get(key); if (o?.settled && now() - o.at > ttl) { over.delete(key); return undefined; } return o; };
  const trim = () => {
    while (over.size > max) {
      let drop = null;
      for (const [k, o] of over) if (o.settled) { drop = k; break; }
      over.delete(drop ?? over.keys().next().value);
    }
  };
  return {
    /** Following, by the override if any, else the server value. */
    get: (key, server) => { const o = live(key); return o ? o.on : !!server; },
    /** True while a change for the key is shown but the server has not confirmed it. */
    has: (key) => !!live(key),
    set(key, on) { over.delete(key); over.set(key, { on, settled: false, at: now() }); trim(); emit(); },
    settle(key, on) { const o = over.get(key); if (o && o.on === on) { o.settled = true; o.at = now(); } },
    size: () => over.size,
    /** Fresh server data for the key: drop a settled override it agrees with. */
    seen(key, server) { const o = over.get(key); if (o?.settled && o.on === !!server) { over.delete(key); emit(); } },
    drop(key) { if (over.delete(key)) emit(); },
    sub(fn) { subs.add(fn); return () => subs.delete(fn); },
  };
}

/**
 * A follow call that outlives the page's request timeout still finishes on the node (the network part runs in the
 * background), so a timeout keeps the new state instead of rolling back with "not reachable".
 */
export const stillRunning = (e) => e?.code === 'unreachable' && /timed out/i.test(String(e?.message || ''));

/**
 * Profiles for hover cards, by key or `@handle`. One request per id while fresh; nothing is fetched until asked.
 * @param {(id: string) => Promise<any>} load  resolves to a profile
 */
export function createProfileCache(load, { ttl = 60e3, max = 200, now = Date.now } = {}) {
  const m = new Map(); // id → { at, p: Promise, data }
  const put = (id, e) => { m.delete(id); m.set(id, e); if (m.size > max) m.delete(m.keys().next().value); };
  return {
    peek: (id) => m.get(id)?.data,
    get(id) {
      const c = m.get(id);
      if (c && now() - c.at < ttl) return c.p;
      const e = { at: now(), data: c?.data, p: null };
      e.p = load(id).then((data) => { e.data = data; if (data?.key && id !== data.key) put(data.key, { at: e.at, p: e.p, data }); return data; },
        (err) => { if (m.get(id) === e) m.delete(id); throw err; });
      put(id, e);
      return e.p;
    },
    /** Mark everything stale (a `profiles` change): cards refetch the next time they open, not before. */
    stale() { for (const e of m.values()) e.at = 0; },
    size: () => m.size,
  };
}

/**
 * Refresh of a ranked feed without moving what the reader already sees:
 * - rows still in the fresh answer keep their place (with fresh data);
 * - rows newer than anything shown (my new post) go on top, other rows new to the reader go at the bottom;
 * - rows missing from the answer stay when the answer was cut at the page limit (`full`): a re-rank pushed them past
 *   the end. Otherwise the node dropped them on purpose (deleted, blocked, muted) and they go.
 * @param {any[]} old @param {any[]} fresh @param {(r:any) => string} keyOf
 * @param {{full?: boolean, at?: (r:any) => number}} [o]
 */
export function stableMerge(old, fresh, keyOf, { full = false, at = (r) => Date.parse(r.at) } = {}) {
  if (!old.length) return fresh;
  const byKey = new Map(fresh.map((r) => [keyOf(r), r]));
  const had = new Set(old.map(keyOf));
  const newest = Math.max(...old.map((r) => at(r) || 0));
  const top = [], tail = [];
  for (const r of fresh) if (!had.has(keyOf(r))) (at(r) > newest ? top : tail).push(r);
  const kept = [];
  for (const r of old) { const f = byKey.get(keyOf(r)); if (f) kept.push(f); else if (full) kept.push(r); }
  return top.concat(kept, tail);
}

/** "0", "999", "1,234", "12.3K", "4.5M" like X's profile counts. */
export function countText(n) {
  const v = Math.max(0, Math.floor(Number(n) || 0));
  if (v < 1e4) return v.toLocaleString('en-US');
  if (v < 1e6) return (Math.floor(v / 100) / 10).toString().replace(/\.0$/, '') + 'K';
  return (Math.floor(v / 1e5) / 10).toString().replace(/\.0$/, '') + 'M';
}

/** The followers count shown next to an optimistic follow: the server count moved by my pending change. */
export function followersShown(count, serverFollowing, shownFollowing) {
  const n = Number(count) || 0;
  if (!!serverFollowing === !!shownFollowing) return n;
  return Math.max(0, n + (shownFollowing ? 1 : -1));
}

/** First http(s) URL in composer text (the one the node turns into a card), or null. */
export function firstUrl(text) {
  const m = /https?:\/\/[^\s<>"']+[^\s<>"'.,;:!?)\]]/.exec(String(text || ''));
  if (!m) return null;
  try { const u = new URL(m[0]); return u.protocol === 'http:' || u.protocol === 'https:' ? m[0] : null; } catch { return null; }
}

/**
 * The account from a `profile` answer. The node sends `counts` and `followsYou` beside `profile` (top level); older
 * shapes carried them inside it. Either way the page reads them from the profile.
 */
export function profileOf(d) {
  const p = d?.profile;
  if (!p) return p;
  const counts = d.counts ?? p.counts, followsYou = d.followsYou ?? p.followsYou;
  return { ...p, ...(counts && { counts }), ...(followsYou != null && { followsYou: !!followsYou }) };
}
