// A deep link that arrives before this browser has a Rocket session (see ../../site/). The public route is kept
// for 10 minutes and opened once the owner signs in (AgentHub ticket). Private routes are never kept.
import { parseRoute, routeOf } from './share-link.js';

export const PENDING_KEY = 'rocket.pendingRoute';
export const PENDING_MS = 10 * 60_000;

/** Remember `hash` if it is a public item route. Returns the parsed item, or null when nothing was kept. */
export function rememberRoute(store, hash, now = Date.now()) {
  const item = parseRoute(hash);
  const route = item && routeOf(item);
  if (!route) return null;
  try { store?.setItem(PENDING_KEY, JSON.stringify({ route, at: now })); } catch { /* storage off or full */ }
  return item;
}

/** The kept route ("post/<key>/<id>"), once: it is removed whether or not it is still fresh. */
export function takeRoute(store, now = Date.now()) {
  let raw = null;
  try { raw = store?.getItem(PENDING_KEY) ?? null; store?.removeItem(PENDING_KEY); } catch { return null; }
  if (!raw) return null;
  let v;
  try { v = JSON.parse(raw); } catch { return null; }
  if (!v || typeof v.route !== 'string' || !Number.isFinite(v.at) || now - v.at > PENDING_MS || v.at - now > 60_000) return null;
  const item = parseRoute(v.route);
  return item ? routeOf(item) : null;
}

/** True when a fragment carries no route of its own (empty, "#", "#/"), so a kept one may be opened. */
export const noRoute = (hash) => /^#?\/?$/.test(hash || '');
