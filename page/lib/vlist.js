// Virtual list math. Items have measured heights (estimate until measured); only the rows in view
// plus an overscan are in the DOM. Pure functions, tested in Node.

/** Prefix offsets: offsets[i] = top of item i, offsets[n] = total height. */
export function offsets(n, heightOf) {
  const o = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) o[i + 1] = o[i] + heightOf(i);
  return o;
}

/** Index of the item containing y (binary search). */
export function indexAt(o, y) {
  let lo = 0, hi = o.length - 2;
  if (hi < 0) return 0;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (o[mid] <= y) lo = mid; else hi = mid - 1;
  }
  return lo;
}

/**
 * Visible range for a viewport [top, top + height) relative to the list start.
 * @returns {{start:number, end:number, padTop:number, padBottom:number}} end is exclusive
 */
export function range(o, top, height, overscanPx = 600) {
  const n = o.length - 1;
  if (n <= 0) return { start: 0, end: 0, padTop: 0, padBottom: 0 };
  const start = indexAt(o, Math.max(0, top - overscanPx));
  const end = Math.min(n, indexAt(o, Math.max(0, top + height + overscanPx)) + 1);
  return { start, end, padTop: o[start], padBottom: o[n] - o[end] };
}

/** True when the viewport bottom is within `px` of the list end (time to load more). */
export const nearEnd = (o, top, height, px = 1200) => o[o.length - 1] - (top + height) < px;
