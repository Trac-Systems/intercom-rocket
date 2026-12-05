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
