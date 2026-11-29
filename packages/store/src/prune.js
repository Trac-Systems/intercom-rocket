const evictors = new WeakMap();

export function onEvict(db, fn) {
  let hooks = evictors.get(db);
  if (!hooks) evictors.set(db, hooks = new Set());
  hooks.add(fn);
  return () => hooks.delete(fn);
}

export function fitBudget(db, targetBytes, now, _limit, tierBytes = targetBytes) {
  const size = db.prepare(`SELECT (page_count - freelist_count) * page_size AS bytes
    FROM pragma_page_count, pragma_freelist_count, pragma_page_size`);
  let liveBytes = size.get().bytes;
  for (const evict of evictors.get(db) ?? []) {
    while (liveBytes > tierBytes && evict(db, { now, targetBytes: tierBytes, liveBytes })) {
      liveBytes = size.get().bytes;
    }
  }
  return { liveBytes, overBudgetBytes: Math.max(0, liveBytes - targetBytes) };
}
