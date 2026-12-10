export const position = (before, cursor) => [cursor?.ts ?? before ?? Number.MAX_SAFE_INTEGER, cursor?.id ?? ''];
export const postPosition = (before, cursor) => [...position(before, cursor), cursor?.key ?? ''];
export const postCursor = ({ ts, at, id, key }) => ({ ts: ts ?? Date.parse(at), id, key });

// Perform lookahead after visibility checks and decoding. Keep at most one extra eligible row.
export function readPage(rows, limit, project, cursor) {
  const items = [];
  let tail = null;
  for (const row of rows) {
    const item = project(row);
    if (item == null) continue;
    if (items.length === limit) return { items, more: true, ...(cursor && { next: cursor(tail) }) };
    items.push(item);
    tail = row;
  }
  return { items, more: false, ...(cursor && { next: null }) };
}

export function* readBatches(read, before, batchSize = 100) {
  let rows;
  do {
    rows = read(before, batchSize);
    yield* rows;
    if (rows.length === batchSize) before = postCursor(rows.at(-1));
  } while (rows.length === batchSize);
}

export const comparePosition = (a, b) => b.ts - a.ts || compareText(b.id, a.id) || compareText(b.key ?? '', a.key ?? '');
const compareText = (a, b) => (a > b) - (a < b);

export function* mergeOrdered(left, right, compare) {
  const a = left[Symbol.iterator]();
  const b = right[Symbol.iterator]();
  try {
    let l = a.next();
    let r = b.next();
    while (!l.done || !r.done) {
      if (r.done || !l.done && compare(l.value, r.value) <= 0) {
        yield l.value;
        l = a.next();
      } else {
        yield r.value;
        r = b.next();
      }
    }
  } finally {
    a.return?.();
    b.return?.();
  }
}
