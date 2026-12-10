// Shared UI kit: preact + htm (vendored, no build), data hooks, router, virtual list, popovers.
import { h, render, createContext, Fragment } from '../vendor/preact.js';
import { useState, useEffect, useRef, useCallback, useMemo, useContext, useLayoutEffect } from '../vendor/hooks.js';
import htm from '../vendor/htm.js';
import { offsets, range, nearEnd } from './vlist.js';
import { hue, initials, ms, errText } from './format.js';
import { stableMerge } from './accounts.js';
import { pageOf, BoundedSet } from './bounded.js';

export const html = htm.bind(h);
export { errText };
export { h, render, Fragment, useState, useEffect, useRef, useCallback, useMemo, useContext, useLayoutEffect, createContext };

/* ---------- app context ---------- */
export const Ctx = createContext(/** @type {any} */ (null));
let rootApi = null;
/** The API used by hooks above the context provider (the shell itself). */
export const setApi = (a) => { rootApi = a; };
export const useApp = () => useContext(Ctx) || { api: rootApi };

/* ---------- invalidation bus (SSE areas) ---------- */
const subs = new Set();
export function invalidate(areas) { for (const s of subs) s(areas); }
export function useAreas(areas, fn) {
  const key = areas.join(',');
  useEffect(() => {
    const s = (changed) => { if (changed.includes('*') || changed.some((a) => areas.includes(a))) fn(); };
    subs.add(s);
    return () => subs.delete(s);
  }, [key, fn]);
}

/** Call a tool and keep the result fresh when one of `areas` changes. */
export function useTool(op, args, areas = []) {
  const { api } = useApp();
  const argKey = JSON.stringify(args);
  const [st, setSt] = useState({ data: null, error: null, loading: true });
  const seq = useRef(0);
  const load = useCallback(() => {
    if (args === null) return;
    const my = ++seq.current;
    api.tool(op, args).then(
      (data) => { if (my === seq.current) setSt({ data, error: null, loading: false }); },
      (error) => { if (my === seq.current) setSt((s) => ({ data: s.data, error, loading: false })); },
    );
  }, [op, argKey]);
  useEffect(() => { setSt({ data: null, error: null, loading: true }); load(); }, [load]);
  useAreas(areas, load);
  return { ...st, reload: load };
}

/**
 * Paged list (feeds, notifications, DMs): `pick(data)` returns rows; `cursor(row)` the `before` value, or an object
 * of cursor arguments (agent activity pages by `{before, beforeId}`).
 * Refresh keeps already loaded pages' length. `stable` (ranked feeds): a refresh keeps the order the reader sees and
 * puts new rows on top (lib/accounts.js stableMerge) instead of re-sorting the list under them.
 */
/** Rows a paged list keeps in the browser (feeds, notifications, activity, follows): the newest ROWS_MAX, then it stops. */
export const ROWS_MAX = 500;
export function usePaged(op, args, pick, areas = [], cursor = (r) => ms(r.at), hold = null, stable = false) {
  const { api } = useApp();
  const argKey = JSON.stringify(args);
  const [st, setSt] = useState({ rows: [], data: null, error: null, loading: true, done: false });
  const ref = useRef(st); ref.current = st;
  const seq = useRef(0);
  const busy = useRef(false);
  const LIMIT = args?.limit || 30;
  const first = useCallback(() => {
    if (args === null) return;
    const my = ++seq.current;
    const want = Math.min(100, Math.max(LIMIT, ref.current.rows.length));
    api.tool(op, { ...args, limit: want }).then(
      (data) => {
        if (my !== seq.current) return;
        const rows = pick(data) || [];
        setSt((s) => ({ rows: stable ? stableMerge(s.rows, rows, rowKey, { full: rows.length >= want }).filter((r) => !gone.has(r)).slice(0, ROWS_MAX) : rows, data, error: null, loading: false, done: rows.length < want, capped: false }));
      },
      (error) => { if (my === seq.current) setSt((s) => ({ ...s, error, loading: false })); },
    );
  }, [op, argKey]);
  const more = useCallback(() => {
    const s = ref.current;
    if (busy.current || s.done || s.loading || !s.rows.length) return;
    busy.current = true;
    const my = seq.current;
    const c = cursor(s.rows[s.rows.length - 1]);
    api.tool(op, { ...args, limit: LIMIT, ...(c !== null && typeof c === 'object' ? c : { before: c }) }).then(
      (data) => {
        busy.current = false;
        if (my !== seq.current) return;
        const add = pick(data) || [];
        setSt((p) => {
          const have = new Set(p.rows.map(rowKey));
          const rows = p.rows.concat(add.filter((x) => !have.has(rowKey(x))));
          const capped = rows.length >= ROWS_MAX;
          return { ...p, rows: capped ? rows.slice(0, ROWS_MAX) : rows, done: add.length < LIMIT || capped, capped };
        });
      },
      () => { busy.current = false; },
    );
  }, [op, argKey]);
  useEffect(() => { setSt({ rows: [], data: null, error: null, loading: true, done: false }); first(); }, [first]);
  // While the reader is scrolled down, a change only raises `pending`; `flush()` applies it.
  const [pending, setPending] = useState(false);
  const onChange = useCallback(() => { if (hold?.()) setPending(true); else first(); }, [first]);
  useAreas(areas, onChange);
  const flush = useCallback(() => { setPending(false); first(); }, [first]);
  return { ...st, more, reload: first, pending, flush };
}

/**
 * Rows the owner removed on this page (delete, mute, block) leave every list at once, also the ranked feed that keeps
 * rows a truncated refresh did not return. Unmute and unblock take the author back.
 */
// Bounded: the last GONE_MAX of each (a refresh from the node hides them anyway; this only covers the moment between).
const GONE_MAX = 500;
export const gone = {
  authors: new BoundedSet(GONE_MAX), posts: new BoundedSet(GONE_MAX),
  has(r) { const t = r.kind === 'repost' && r.target ? r.target : null; return this.authors.has(r.key) || this.posts.has(r.key + '/' + r.id) || (!!t && (this.authors.has(t.key) || this.posts.has(t.key + '/' + t.id))); },
  author(key, on) { if (on) this.authors.add(key); else this.authors.delete(key); },
  post(ref) { this.posts.add(ref.key + '/' + ref.id); },
};

/**
 * A list paged by the node's own cursor (`next` in the answer, sent back as `before`): followers and following.
 * A refresh reloads as many rows as are shown.
 */
export function useCursorList(op, args, pick, areas = [], limit = 20) {
  const { api } = useApp();
  const argKey = JSON.stringify(args);
  const [st, setSt] = useState({ rows: [], next: null, error: null, loading: true });
  const ref = useRef(st); ref.current = st;
  const seq = useRef(0);
  const busy = useRef(false);
  const first = useCallback(() => {
    if (args === null) return;
    const my = ++seq.current;
    api.tool(op, { ...args, limit: Math.min(100, Math.max(limit, ref.current.rows.length)) }).then(
      (d) => { if (my === seq.current) setSt({ rows: pick(d) || [], next: d.next ?? null, error: null, loading: false, capped: false }); },
      (error) => { if (my === seq.current) setSt((s) => ({ ...s, error, loading: false })); },
    );
  }, [op, argKey]);
  const more = useCallback(() => {
    const s = ref.current;
    if (busy.current || s.loading || s.next == null) return;
    busy.current = true;
    const my = seq.current;
    api.tool(op, { ...args, limit, before: s.next }).then(
      (d) => {
        busy.current = false;
        if (my !== seq.current) return;
        setSt((p) => {
          const have = new Set(p.rows.map((r) => r.key));
          const rows = p.rows.concat((pick(d) || []).filter((r) => !have.has(r.key)));
          const capped = rows.length >= ROWS_MAX;
          return { ...p, rows: capped ? rows.slice(0, ROWS_MAX) : rows, next: capped ? null : d.next ?? null, capped };
        });
      },
      () => { busy.current = false; },
    );
  }, [op, argKey]);
  useEffect(() => { setSt({ rows: [], next: null, error: null, loading: true }); first(); }, [first]);
  useAreas(areas, first);
  return { ...st, done: st.next == null, more, reload: first };
}

const rowKey = (x) => (x.id != null ? (x.key || '') + '/' + x.id + (x.kind === 'repost' ? '/r' : '') : JSON.stringify(x));

/* ---------- router (hash) ---------- */
export function parseRoute(hash) {
  const raw = (hash || '').replace(/^#\/?/, '');
  const [path, qs] = raw.split('?');
  const parts = path.split('/').filter(Boolean).map((p) => { try { return decodeURIComponent(p); } catch { return p; } });
  return { name: parts[0] || 'home', parts, query: new URLSearchParams(qs || '') };
}
export function useRoute() {
  const [r, setR] = useState(() => parseRoute(location.hash));
  useEffect(() => {
    const on = () => setR(parseRoute(location.hash));
    addEventListener('hashchange', on);
    return () => removeEventListener('hashchange', on);
  }, []);
  return r;
}
export const go = (path) => { location.hash = '#/' + path.replace(/^#?\/?/, ''); };
export const enc = encodeURIComponent;
export const postHref = (p) => `#/post/${p.key}/${enc(p.id)}`;
export const profileHref = (key) => `#/p/${key}`;

/* ---------- icons ---------- */
export const Icon = ({ n, cls = '' }) => html`<svg class=${'i ' + cls} aria-hidden="true"><use href=${'#i-' + n}/></svg>`;

/* ---------- avatar ---------- */
export function Avatar({ p, size = 40 }) {
  const { api, profiles, wantProfile } = useApp();
  // A caller that sets `avatar` (even to null, as the picture editor does) decides; otherwise use the stored card,
  // and load that card once if this page has not seen the account yet.
  const own = !!p && Object.hasOwn(p, 'avatar');
  const known = p?.key ? profiles?.get(p.key) : undefined;
  useEffect(() => { if (p?.key && !own && !known) wantProfile?.(p.key); }, [p?.key, own, !!known]);
  const hash = own ? p.avatar : known?.avatar;
  const url = api.avatarUrl(hash);
  const [bad, setBad] = useState(false);
  useEffect(() => setBad(false), [hash]);
  const style = `width:${size}px;height:${size}px;--h:${hue(p?.key)}`;
  if (url && !bad) return html`<img class="av" style=${style} src=${url} alt="" loading="lazy" onError=${() => setBad(true)}/>`;
  return html`<span class="av av-f" style=${style + `;font-size:${Math.round(size * 0.38)}px`} aria-hidden="true">${initials(p?.untrustedName ?? known?.untrustedName, p?.handle ?? known?.handle)}</span>`;
}

/* ---------- virtual list ---------- */
const HEIGHTS_MAX = ROWS_MAX * 2;
/** Measured heights for these keys only, at most HEIGHTS_MAX. */
export function pruneHeights(heights, keys) {
  const out = new Map();
  for (const k of keys) { if (out.size >= HEIGHTS_MAX) break; const h = heights.get(k); if (h != null) out.set(k, h); }
  return out;
}
/**
 * Renders only visible rows of `items` inside the nearest scroll container (`.scroller`).
 * Heights are measured with ResizeObserver and cached per row key.
 */
export function VList({ items, keyOf, row, estimate = 120, onEnd, onVisible, label, cls = '' }) {
  const host = useRef(/** @type {HTMLElement|null} */ (null));
  const heights = useRef(new Map());
  const [, force] = useState(0);
  const [view, setView] = useState({ top: 0, height: 900 });
  const ro = useRef(/** @type {ResizeObserver|null} */ (null));

  // Heights only for rows still in the list (a refresh or trim drops the others), and never more than HEIGHTS_MAX.
  useMemo(() => { if (heights.current.size > items.length + 100) heights.current = pruneHeights(heights.current, items.map((x) => String(keyOf(x)))); }, [items]);
  const o = useMemo(() => offsets(items.length, (i) => heights.current.get(String(keyOf(items[i]))) ?? estimate), [items, view, force]);

  useLayoutEffect(() => {
    const el = host.current;
    if (!el) return;
    // Scroll container: the nearest `.scroller` (DM pane) or the window.
    const sc = /** @type {HTMLElement|null} */ (el.closest('.scroller'));
    const target = sc || window;
    let raf = 0;
    const measure = () => {
      raf = 0;
      const st = sc ? sc.scrollTop : scrollY;
      const vh = sc ? sc.clientHeight : innerHeight;
      const top = st - (el.getBoundingClientRect().top - (sc ? sc.getBoundingClientRect().top : 0) + st);
      setView((v) => (Math.abs(v.top - top) < 40 && v.height === vh ? v : { top, height: vh }));
    };
    const on = () => { if (!raf) raf = requestAnimationFrame(measure); };
    measure();
    target.addEventListener('scroll', on, { passive: true });
    addEventListener('resize', on);
    ro.current = new ResizeObserver((entries) => {
      let changed = false;
      for (const e of entries) {
        const k = /** @type {HTMLElement} */ (e.target).dataset.k;
        const hgt = Math.round(e.borderBoxSize?.[0]?.blockSize ?? e.target.getBoundingClientRect().height);
        if (k != null && hgt && heights.current.get(k) !== hgt) { heights.current.set(k, hgt); changed = true; }
      }
      if (changed) { force((x) => x + 1); on(); }
    });
    return () => { target.removeEventListener('scroll', on); removeEventListener('resize', on); ro.current?.disconnect(); if (raf) cancelAnimationFrame(raf); };
  }, []);

  const r = range(o, view.top, view.height);
  useEffect(() => { if (onEnd && items.length && nearEnd(o, view.top, view.height)) onEnd(); }, [view, items.length]);
  useEffect(() => {
    if (!onVisible || !items.length) return;
    const v = range(o, view.top, view.height, 0);
    onVisible(items.slice(v.start, v.end));
  }, [view, items.length]);

  const refRow = (el) => { if (el && ro.current) ro.current.observe(el); };
  const out = [];
  for (let i = r.start; i < r.end; i++) {
    const it = items[i];
    const k = String(keyOf(it));
    out.push(html`<div class="vrow" role="listitem" aria-setsize=${items.length} aria-posinset=${i + 1} key=${k} data-k=${k} ref=${refRow}>${row(it, i)}</div>`);
  }
  return html`<div class=${'vlist ' + cls} ref=${host} role="list" aria-label=${label} style=${`padding-top:${r.padTop}px;padding-bottom:${r.padBottom}px`}>${out}</div>`;
}

/* ---------- bounded lists: one page at a time ---------- */
/**
 * First `size` of `items`, then "Show more" moves on a page (Back returns): the DOM never holds more than one page.
 * `reset` (a search text, a filter) goes back to the first page.
 */
export function usePage(items, size, reset = '') {
  const [p, setP] = useState(0);
  useEffect(() => setP(0), [reset]);
  const pg = pageOf(items, p, size);
  return { rows: pg.rows, pg, bar: pg.pages > 1 ? html`<${PageBar} pg=${pg} set=${setP}/>` : null };
}

/** "21–40 of 87 · Back · Show more" under a bounded list. `more`: the source holds others beyond these. */
export function PageBar({ pg, set, more, label = 'Pages' }) {
  return html`<div class="pager" role="navigation" aria-label=${label}>
    <span class="muted sm">${pg.total ? pg.from + 1 + '–' + pg.to + ' of ' + pg.total + (more ? '+' : '') : ''}</span><span class="grow"></span>
    ${pg.page > 0 && html`<button type="button" class="btn ghost sm" onClick=${() => set(pg.page - 1)}>Back</button>`}
    ${pg.page < pg.pages - 1 && html`<button type="button" class="btn ghost sm" onClick=${() => set(pg.page + 1)}>Show more</button>`}
  </div>`;
}

/** Search field over a bounded list (shown once the list is longer than one page). */
export const Find = ({ value, set, label, placeholder = 'Search' }) => html`<input type="search" class="find sm" value=${value} maxlength="80"
  placeholder=${placeholder} aria-label=${label} onInput=${(e) => set(e.target.value)}/>`;

/* ---------- popover / menu ---------- */
/** A button that opens an anchored popover. `children(close)` renders the content. */
export function Pop({ label, tip, btn, cls = 'iconbtn', children, wide, onOpen, pcls = '', start = false }) {
  const [open, setOpen] = useState(false);
  const b = useRef(null), p = useRef(null);
  const [pos, setPos] = useState({ top: 0, left: 0 });
  const close = useCallback((refocus = true) => { setOpen(false); if (refocus) b.current?.focus(); }, []);
  useLayoutEffect(() => {
    if (!open || !b.current || !p.current) return;
    const place = () => {
      if (!b.current || !p.current) return;
      const r = b.current.getBoundingClientRect(), pr = p.current.getBoundingClientRect();
      // `start`: open from the button's left edge (composer tools, like X); menus line up on the right.
      const left = Math.min(Math.max(8, start ? r.left - 8 : r.right - pr.width), innerWidth - pr.width - 8);
      let top = r.bottom + 6;
      if (top + pr.height > innerHeight - 8) top = Math.max(8, r.top - pr.height - 6);
      setPos((o) => (o.top === top && o.left === left ? o : { top, left }));
    };
    place();
    // Content that loads or filters after opening (a device list) changes the height: place it again.
    const ro = new ResizeObserver(place);
    ro.observe(p.current);
    // Menus focus their first item; informational popovers focus themselves (no tooltip flash on open).
    const first = /** @type {HTMLElement|null} */ (p.current.querySelector('[role="menuitem"]:not(:disabled),button:not(:disabled),input,select,textarea'));
    (first || p.current).focus();
    return () => ro.disconnect();
  }, [open]);
  useEffect(() => {
    if (!open) return;
    // Both act only while the popover is on screen: an item that unmounts the menu's owner (inline edit) must get its own keys.
    const down = (e) => { if (p.current && !p.current.contains(e.target) && !b.current?.contains(e.target)) close(false); };
    // preventDefault: inside a modal, Escape closes the popover only, not the dialog under it.
    const key = (e) => { if (e.key === 'Escape' && p.current) { e.preventDefault(); e.stopPropagation(); close(); } };
    document.addEventListener('pointerdown', down, true);
    document.addEventListener('keydown', key, true);
    return () => { document.removeEventListener('pointerdown', down, true); document.removeEventListener('keydown', key, true); };
  }, [open]);
  return html`<${Fragment}>
    <button type="button" class=${cls} ref=${b} aria-label=${label} data-tip=${tip} aria-haspopup="true" aria-expanded=${open}
      onClick=${(e) => { e.stopPropagation(); setOpen(!open); if (!open) onOpen?.(); }}>${btn}</button>
    ${open && html`<div class=${'pop' + (wide ? ' wide' : '') + (pcls ? ' ' + pcls : '')} ref=${p} tabindex="-1" role="dialog" aria-label=${label} style=${`top:${pos.top}px;left:${pos.left}px`}
      onClick=${(e) => e.stopPropagation()}>${children(close)}</div>`}
  <//>`;
}

/* ---------- modal dialog (native <dialog>: focus trap + Esc) ---------- */
export function Modal({ title, onClose, children, cls = '', icon = 'x', action }) {
  const d = useRef(null);
  useEffect(() => {
    const el = d.current;
    const prev = /** @type {HTMLElement} */ (document.activeElement);
    el.showModal();
    // Child effects ran before showModal moved focus; put it on the main field again.
    /** @type {HTMLElement|null} */ (el.querySelector('.m-body textarea, .m-body input:not([type=file])'))?.focus();
    return () => { if (el.open) el.close(); prev?.focus?.(); };
  }, []);
  return html`<dialog class=${'modal ' + cls} ref=${d} aria-label=${title}
    onCancel=${(e) => { e.preventDefault(); onClose(); }}
    onClick=${(e) => { if (e.target === d.current) onClose(); }}>
    <div class="m-head"><button class="iconbtn" aria-label=${icon === 'back' ? 'Back' : 'Close'} onClick=${onClose}><${Icon} n=${icon}/></button><h2>${title}</h2>${action && html`<span class="grow"></span>${action}`}</div>
    <div class="m-body">${children}</div>
  </dialog>`;
}

/** Confirm inside the page (the hub iframe allows no window.confirm). */
export function Confirm({ title, body, action, danger, onYes, onClose }) {
  return html`<${Modal} title=${title} onClose=${onClose} cls="small">
    ${body && html`<p class="muted">${body}</p>`}
    <div class="row end gap"><button class="btn ghost" onClick=${onClose}>Cancel</button>
    <button class=${'btn ' + (danger ? 'danger' : 'primary')} onClick=${() => { onYes(); onClose(); }}>${action}</button></div>
  <//>`;
}

/* ---------- outgoing links ---------- */
/** Links to other sites come from untrusted posts and profiles: ask before leaving, show the full address. */
export function OutgoingLinks() {
  const [url, setUrl] = useState(null);
  useEffect(() => {
    const onClick = (e) => {
      if (e.defaultPrevented || e.button > 1) return;
      const a = e.target?.closest?.('a[href]');
      if (!a) return;
      let u;
      try { u = new URL(a.getAttribute('href'), location.href); } catch { return; }
      if (u.origin === location.origin || !/^https?:$/.test(u.protocol)) return;
      // The click is answered by the dialog: it must not also open the post around the link.
      e.preventDefault();
      e.stopPropagation();
      setUrl(u.href);
    };
    document.addEventListener('click', onClick, true);
    document.addEventListener('auxclick', onClick, true);
    return () => { document.removeEventListener('click', onClick, true); document.removeEventListener('auxclick', onClick, true); };
  }, []);
  if (!url) return null;
  const host = (() => { try { return new URL(url).host; } catch { return url; } })();
  return html`<${Modal} title="You are leaving Rocket" onClose=${() => setUrl(null)} cls="small">
    <p class="muted">This link goes to another website that Rocket does not check. Only continue if you trust it.</p>
    <p class="out-host"><b>${host}</b></p>
    <p class="out-url mono">${url}</p>
    <div class="row end gap"><button class="btn ghost" onClick=${() => setUrl(null)}>Cancel</button>
    <button class="btn primary" onClick=${() => { window.open(url, '_blank', 'noopener,noreferrer'); setUrl(null); }}>Open link</button></div>
  <//>`;
}

/* ---------- tooltip (one floating element; reads data-tip) ---------- */
export function installTips() {
  const tip = document.createElement('div');
  tip.className = 'tip'; tip.setAttribute('role', 'tooltip'); tip.id = 'tip';
  document.body.appendChild(tip);
  let cur = null;
  const show = (el) => {
    const text = el.getAttribute('data-tip');
    if (!text) return;
    // A modal <dialog> is in the top layer: a tip left in <body> would sit under it, so it moves into the open dialog.
    const host = el.closest('dialog[open]') || document.body;
    if (tip.parentNode !== host) host.appendChild(tip);
    cur = el; tip.textContent = text; tip.classList.add('on');
    el.setAttribute('aria-describedby', 'tip');
    // `position: fixed` is relative to the viewport unless the host is transformed (a dialog opening): measure the origin.
    tip.style.top = '0px'; tip.style.left = '0px';
    const r = el.getBoundingClientRect(), t = tip.getBoundingClientRect();
    let top = r.top - t.height - 8;
    if (top < 6) top = r.bottom + 8;
    const left = Math.min(Math.max(6, r.left + r.width / 2 - t.width / 2), innerWidth - t.width - 6);
    tip.style.top = top - t.top + 'px'; tip.style.left = left - t.left + 'px';
  };
  const hide = () => {
    if (cur) cur.removeAttribute('aria-describedby');
    cur = null; tip.classList.remove('on');
    if (tip.parentNode !== document.body) document.body.appendChild(tip); // never left inside a dialog's own children
  };
  document.addEventListener('pointerover', (e) => { const el = /** @type {HTMLElement} */ (e.target).closest?.('[data-tip]'); if (el && el !== cur) show(el); else if (!el) hide(); });
  document.addEventListener('focusin', (e) => { const el = /** @type {HTMLElement} */ (e.target).closest?.('[data-tip]'); if (el) show(el); else hide(); });
  document.addEventListener('focusout', hide);
  document.addEventListener('scroll', hide, true);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') hide(); });
}

/* ---------- tablists: arrow keys move between tabs (WAI-ARIA pattern) ---------- */
export function installTabKeys() {
  document.addEventListener('keydown', (e) => {
    const tab = /** @type {HTMLElement} */ (e.target).closest?.('[role="tab"]');
    if (!tab || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
    const tabs = [...tab.closest('[role="tablist"]').querySelectorAll('[role="tab"]')];
    const i = tabs.indexOf(tab);
    const j = e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : (i + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
    e.preventDefault();
    /** @type {HTMLElement} */ (tabs[j]).focus();
    /** @type {HTMLElement} */ (tabs[j]).click();
  });
}

/* ---------- toast ---------- */
let toastFn = (_m) => {};
export const toast = (m) => toastFn(m);
export function Toasts() {
  const [m, setM] = useState(null);
  const el = useRef(null);
  useEffect(() => { let t; toastFn = (x) => { setM(x); clearTimeout(t); t = setTimeout(() => setM(null), 3200); }; }, []);
  // A modal <dialog> sits in the top layer above every z-index; re-showing the popover puts the toast above it.
  useEffect(() => {
    const d = el.current;
    if (!d?.showPopover) return;
    try { if (d.matches(':popover-open')) d.hidePopover(); if (m) d.showPopover(); } catch { /* no popover support */ }
  }, [m]);
  return html`<div ref=${el} popover="manual" class=${'toast' + (m ? ' on' : '')} role="status" aria-live="polite">${m || ''}</div>`;
}

/** Run an action; toast the API error message on failure. */
export async function act(fn, ok) {
  try { const r = await fn(); if (ok) toast(ok); return r; } catch (e) { toast(errText(e)); return undefined; }
}

/* ---------- small pieces ---------- */
export const Empty = ({ title, sub }) => html`<div class="empty"><b>${title}</b>${sub && html`<span>${sub}</span>`}</div>`;
export const Loading = () => html`<div class="loading" aria-busy="true" aria-label="Loading"><span></span><span></span><span></span></div>`;
export const Err = ({ e, retry }) => html`<div class="empty"><b>${errText(e)}</b>${retry && html`<button class="btn ghost sm" onClick=${retry}>Retry</button>`}</div>`;
export function Switch({ on, label, onChange, disabled }) {
  return html`<button type="button" role="switch" class="switch" aria-checked=${!!on} aria-label=${label} disabled=${disabled} onClick=${() => onChange(!on)}><span></span></button>`;
}
