import { requireThat } from './shared.js';

export const STORAGE_LIMITS = Object.freeze({
  bookmarks: 5000,
  blocks: 10_000,
  notifications: 10_000,
  translations: 1000,
  impressions: 5000,
  reranks: 5000,
  signals: 5000,
  historyTotal: 50_000,
  shares: 12_000,
  savedCallers: 512,
  usage: 4096,
});

// Use the same writer and transaction as the mutation. Scanning stops at the quota.
export function hasRoom(sql, source, limit, ...params) {
  return !sql('SELECT 1 FROM ' + source + ' LIMIT 1 OFFSET ?').get(...params, limit - 1);
}

export function requireRoom(sql, source, limit, label, ...params) {
  requireThat(hasRoom(sql, source, limit, ...params), 'rate_limited', label + ' storage is full');
}

export function requireCallerRoom(sql, table, caller, label) {
  if (!sql('SELECT 1 FROM ' + table + ' WHERE caller=? LIMIT 1').get(caller)) {
    requireRoom(sql, '(SELECT caller FROM ' + table + ' GROUP BY caller)', STORAGE_LIMITS.savedCallers, label);
  }
}
