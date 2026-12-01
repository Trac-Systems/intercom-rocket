import { DAY } from './policy.js';

export const CATCHUP_AGE = 7 * DAY;
export const RECONNECT_GAP = 3 * 60_000;
export const CATCHUP_PAGE_ROWS = 8;
export const CATCHUP_ANSWER_ROWS = 96;
// At the maximum 4 KiB public envelope size, two pages per rolling minute cost at most 64 KiB.
export const CATCHUP_PAGE_INTERVAL = 30_000;

export const catchupSince = (now, latestPost) =>
  Math.max(0, now - CATCHUP_AGE, Math.min(now, latestPost ?? 0) - 2 * 60_000);
