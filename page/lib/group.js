// Notification grouping: likes and reposts of the same post, and follows, collapse into one row
// ("Noor and 2 others liked your post"). Pure, tested in Node.

const KEY = { like: (n) => n.post && 'like:' + n.post.key + '/' + n.post.id, repost: (n) => n.post && 'repost:' + n.post.key + '/' + n.post.id, follow: () => 'follow' };

/**
 * @param {any[]} items newest first
 * @returns {{id:string, kind:string, at:string, read:boolean, keys:string[], post?:any, conversation?:string, relay?:string, items:any[]}[]}
 */
export function groupNotes(items) {
  const out = [];
  const open = new Map();
  for (const n of items) {
    const k = KEY[n.kind]?.(n);
    const g = k && open.get(k);
    if (g) {
      g.items.push(n);
      if (!g.keys.includes(n.key)) g.keys.push(n.key);
      g.read = g.read && n.read;
      continue;
    }
    const row = { id: n.id, kind: n.kind, at: n.at, read: !!n.read, keys: [n.key], post: n.post, conversation: n.conversation, ...(n.relay && { relay: n.relay }), items: [n] };
    if (k) open.set(k, row);
    out.push(row);
  }
  return out;
}

const subjectOf = (p) => (p?.kind === 'repost' && p.target ? p.target : p);

/**
 * Timelines show each post once, like X: a post and its reposts (by me and by others) collapse into one row at the
 * newest activity. The row is the newest repost when there is one (it carries the original) with `reposters`: every
 * repost author, newest first, mine first. A post with no reposts is unchanged.
 * @param {any[]} rows newest first
 */
export function groupReposts(rows, me) {
  const groups = new Map();
  const order = [];
  for (const p of rows) {
    const s = subjectOf(p);
    if (!s?.key || s.id == null) { order.push({ only: p }); continue; }
    const k = s.key + '/' + s.id;
    let g = groups.get(k);
    if (!g) { g = { rows: [] }; groups.set(k, g); order.push(g); }
    g.rows.push(p);
  }
  return order.map((g) => {
    if (g.only) return g.only;
    if (g.rows.length === 1) return g.rows[0];
    const reposts = g.rows.filter((p) => p.kind === 'repost');
    if (!reposts.length) return g.rows[0];
    const keys = [...new Set(reposts.map((p) => p.key))];
    const reposters = me && keys.includes(me) ? [me, ...keys.filter((k) => k !== me)] : keys;
    return { ...reposts[0], reposters };
  });
}
