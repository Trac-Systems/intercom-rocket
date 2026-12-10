// Hard bounds for the page: every list a view shows and every cache it keeps has a fixed size (no DOM, testable).

/**
 * One page of `items`: `size` rows starting at page `page` (clamped), plus what the pager says.
 * The view mounts at most `size` rows however long `items` is.
 */
export function pageOf(items, page, size) {
  const total = items.length;
  const pages = Math.max(1, Math.ceil(total / size));
  const p = Math.max(0, Math.min(page | 0, pages - 1));
  const from = p * size;
  return { rows: items.slice(from, from + size), page: p, pages, from, to: Math.min(total, from + size), total };
}

/** Case-insensitive text filter with a hard cap on what comes back; `more` when others match too. */
export function matches(items, q, cap, text = (x) => String(x)) {
  const t = String(q || '').trim().toLowerCase();
  const out = [];
  let more = false;
  for (const x of items) {
    if (t && !text(x).toLowerCase().includes(t)) continue;
    if (out.length === cap) { more = true; break; }
    out.push(x);
  }
  return { rows: out, more };
}

/** Split into chunks of at most `n` (batched tool calls that accept up to 100 ids). */
export function chunks(list, n) {
  const out = [];
  for (let i = 0; i < list.length; i += n) out.push(list.slice(i, i + n));
  return out;
}

/** Keep the last `max` items (newest at the end): live comments, retained rows. */
export const tail = (list, max) => (list.length > max ? list.slice(list.length - max) : list);

/**
 * Map with a hard size: reading or writing a key makes it newest; the oldest goes past `max`.
 * Optional `ttl` (ms) expires entries on read. `onEvict(value, key)` releases what an entry holds.
 */
export class LRU {
  constructor(max, { ttl = 0, onEvict = null, now = () => Date.now() } = {}) {
    this.max = max; this.ttl = ttl; this.onEvict = onEvict; this.now = now;
    this.map = new Map();
  }
  get size() { return this.map.size; }
  has(k) { return this.#live(k) !== undefined; }
  get(k) {
    const e = this.#live(k);
    if (e === undefined) return undefined;
    this.map.delete(k); this.map.set(k, e);
    return e.v;
  }
  set(k, v, ttl = this.ttl) {
    if (this.map.has(k)) this.map.delete(k);
    this.map.set(k, { v, until: ttl ? this.now() + ttl : 0 });
    while (this.map.size > this.max) {
      const [ok, oe] = this.map.entries().next().value;
      this.map.delete(ok);
      this.onEvict?.(oe.v, ok);
    }
    return this;
  }
  delete(k) { return this.map.delete(k); }
  clear() { this.map.clear(); }
  keys() { return this.map.keys(); }
  *values() { for (const e of this.map.values()) yield e.v; }
  *entries() { for (const [k, e] of this.map) yield [k, e.v]; }
  forEach(fn) { for (const [k, e] of this.map) fn(e.v, k, this); }
  #live(k) {
    const e = this.map.get(k);
    if (e === undefined) return undefined;
    if (e.until && e.until <= this.now()) { this.map.delete(k); return undefined; }
    return e;
  }
}

/** Set with a hard size (oldest out first); `ttl` for entries that should be retried later. */
export class BoundedSet {
  constructor(max, opts) { this.lru = new LRU(max, opts); }
  get size() { return this.lru.size; }
  has(k) { return this.lru.has(k); }
  add(k, ttl) { this.lru.set(k, true, ttl); return this; }
  delete(k) { return this.lru.delete(k); }
  clear() { this.lru.clear(); }
  [Symbol.iterator]() { return this.lru.keys(); }
}

/** Upper bound on a pasted batch of handles: parse at most `max` tokens; `over` when the paste held more. */
export function tokens(text, max) {
  const all = String(text || '').split(/[\s,]+/).map((x) => x.replace(/^@/, '')).filter(Boolean);
  const uniq = [...new Set(all)];
  return { list: uniq.slice(0, max), over: uniq.length > max };
}

/**
 * A capped device choice: at most `cap` devices matching `q`, the current one always among them (first when it would
 * fall outside), `more` when others match. `label(d, i)` names a device by its place in the full list.
 */
export function pickDevices(list, q, current, cap, label) {
  const named = list.map((d, i) => ({ d, l: label(d, i) }));
  const cur = named.find((x) => x.d.id === current);
  const r = matches(named.filter((x) => x !== cur), q, cur ? cap - 1 : cap, (x) => x.l);
  return { rows: cur ? [cur, ...r.rows] : r.rows, more: r.more };
}

/** Profiles merged in, newest last; past `max` the least recently merged go (never `keep`, my own). */
export function mergeProfiles(old, add, keep, max) {
  const m = new Map(old);
  for (const p of add) { const prev = m.get(p.key); m.delete(p.key); m.set(p.key, { ...prev, ...p }); }
  for (const k of m.keys()) { if (m.size <= max) break; if (k !== keep) m.delete(k); }
  return m;
}
