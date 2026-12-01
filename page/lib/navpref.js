// The owner's choice to collapse the left nav to an icon rail or expand it to labels, kept across visits.
// Without a choice the nav follows the window: labels above 1280 px, the icon rail from 1280 px down.
// theme-boot.js applies the same rule before first paint (<html data-nav="rail|full">); app.js toggles it.

export const NAV_KEY = 'rocket.nav';
export const RAIL_QUERY = '(max-width: 1280px)';

/** Saved choice: 'min', 'full' or null (follow the width). @param {{ getItem(k: string): string|null }|undefined} storage */
export function readNavPref(storage) {
  try { const v = storage?.getItem(NAV_KEY); return v === 'min' || v === 'full' ? v : null; } catch { return null; }
}

/** @param {{ setItem(k: string, v: string): void, removeItem(k: string): void }|undefined} storage @param {'min'|'full'|null} v */
export function saveNavPref(storage, v) {
  try { v ? storage?.setItem(NAV_KEY, v) : storage?.removeItem(NAV_KEY); } catch { /* storage off */ }
}

/** Shown state from the choice and whether the window is narrow. @param {'min'|'full'|null} pref @param {boolean} narrow */
export const navMode = (pref, narrow) => (pref === 'min' || (pref !== 'full' && narrow) ? 'rail' : 'full');

/** The choice a click on the toggle stores: the opposite of what is shown. @param {'rail'|'full'} mode */
export const flipNav = (mode) => (mode === 'rail' ? 'full' : 'min');

/** Label and state for the toggle button. @param {'rail'|'full'} mode */
export const navToggleAttrs = (mode) => (mode === 'rail'
  ? { expanded: false, label: 'Expand sidebar', tip: 'Expand sidebar' }
  : { expanded: true, label: 'Collapse sidebar to icons', tip: 'Collapse sidebar' });
