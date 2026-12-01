// Composer tools shared by post, reply, quote and DM boxes: the emoji picker (like X's: search, categories, recently
// used; data loads on first open), inserting at the caret, and links dropped or pasted in (files get a note).
import { html, useState, useEffect, useRef, useMemo, useLayoutEffect, useCallback, Pop, Icon } from '../lib/ui.js';
import { CATS, loadEmoji, searchEmoji, recentStore, insertAt, readTransfer, FILE_NOTE, OTHER_FILE_NOTE } from '../lib/emoji.js';

const COLS = 9;
const recent = recentStore();

/** The composer's emoji button. `onPick(emoji)` inserts it; the picker stays open for more, like X. */
export function EmojiButton({ onPick, cls = 'iconbtn sm' }) {
  return html`<${Pop} label="Add emoji" tip="Emoji" cls=${cls + ' emoji-b'} pcls="emoji-pop" start btn=${html`<${Icon} n="smile"/>`}>
    ${() => html`<${EmojiPicker} onPick=${onPick}/>`}
  <//>`;
}

function EmojiPicker({ onPick }) {
  const [data, setData] = useState(null);
  const [failed, setFailed] = useState(false);
  const [q, setQ] = useState('');
  const [recents, setRecents] = useState(() => recent.get());
  const [cat, setCat] = useState(null);
  const [focus, setFocus] = useState(0); // roving tab stop: index into the flat list
  const [peek, setPeek] = useState(null);
  const grid = useRef(/** @type {HTMLElement|null} */ (null));
  useEffect(() => { loadEmoji().then(setData, () => setFailed(true)); }, []);
  const names = useMemo(() => new Map(data ? Object.values(data).flat().map((x) => [x.e, x]) : []), [data]);
  const sections = useMemo(() => {
    if (!data) return [];
    if (q.trim()) return [['search', 'Search results', searchEmoji(data, q)]];
    return CATS.map(([id, label]) => [id, label, id === 'recent' ? recents.map((e) => names.get(e) || { e, n: '' }) : data[id] || []]).filter((s) => s[2].length);
  }, [data, q, recents, names]);
  const flat = useMemo(() => sections.flatMap(([id, , list]) => list.map((x, i) => ({ x, s: id, i, n: list.length }))), [sections]);
  useEffect(() => { setFocus(0); if (grid.current) grid.current.scrollTop = 0; }, [q, !!data]);
  const shownCat = q.trim() ? null : cat || sections[0]?.[0];

  const pick = (x) => { setRecents(recent.add(x.e)); onPick(x.e); };
  const btns = () => /** @type {HTMLElement[]} */ ([...(grid.current?.querySelectorAll('.ej') || [])]);
  const moveTo = (j) => { const b = btns(); if (!b.length) return; const k = Math.max(0, Math.min(b.length - 1, j)); setFocus(k); b[k].focus(); b[k].scrollIntoView({ block: 'nearest' }); };
  // Arrow keys move in the grid, row by row inside a section and on into the next one.
  const keys = (e) => {
    const k = focus;
    if (!flat[k] || !/** @type {HTMLElement} */ (e.target).classList.contains('ej')) return;
    const { i, n } = flat[k], col = i % COLS, start = k - i;
    let j = null;
    if (e.key === 'ArrowRight') j = k + 1;
    else if (e.key === 'ArrowLeft') j = k - 1;
    else if (e.key === 'Home') j = 0;
    else if (e.key === 'End') j = flat.length - 1;
    else if (e.key === 'ArrowDown') {
      if (i + COLS < n) j = k + COLS;
      else if (Math.floor(i / COLS) < Math.floor((n - 1) / COLS)) j = start + n - 1; // short last row
      else { const nx = start + n; j = nx < flat.length ? nx + Math.min(col, flat[nx].n - 1) : k; }
    } else if (e.key === 'ArrowUp') {
      if (i - COLS >= 0) j = k - COLS;
      else if (start > 0) { const pn = flat[start - 1].n, ps = start - pn; j = ps + Math.min(Math.floor((pn - 1) / COLS) * COLS + col, pn - 1); }
      else { e.preventDefault(); document.getElementById('emoji-q')?.focus(); return; }
    }
    if (j == null) return;
    e.preventDefault();
    moveTo(j);
  };
  const jump = (id) => {
    setQ(''); setCat(id);
    requestAnimationFrame(() => {
      const sec = grid.current?.querySelector(`[data-sec="${id}"]`);
      // The grid is the sections' offset parent (position: relative).
      if (sec && grid.current) grid.current.scrollTop = /** @type {HTMLElement} */ (sec).offsetTop;
    });
  };
  const onScroll = () => {
    if (q.trim() || !grid.current) return;
    const top = grid.current.scrollTop + 8;
    let cur = sections[0]?.[0];
    for (const el of grid.current.querySelectorAll('[data-sec]')) if (/** @type {HTMLElement} */ (el).offsetTop <= top) cur = el.getAttribute('data-sec');
    if (cur !== shownCat) setCat(cur);
  };
  let idx = -1;
  const shown = peek || (flat[focus] && document.activeElement?.classList?.contains('ej') ? flat[focus].x : null);
  return html`<div class="emoji">
    <div class="ej-search"><${Icon} n="search"/>
      <input id="emoji-q" type="search" placeholder="Search emojis" aria-label="Search emojis" autocomplete="off" value=${q}
        onInput=${(e) => setQ(e.target.value)}
        onKeyDown=${(e) => {
          if (e.key === 'ArrowDown') { e.preventDefault(); moveTo(0); }
          else if (e.key === 'Enter') { e.preventDefault(); if (q.trim() && flat[0]) pick(flat[0].x); }
        }}/></div>
    ${!q.trim() && html`<div class="ej-cats" role="tablist" aria-label="Emoji categories">${CATS.filter(([id]) => id !== 'recent' || recents.length).map(([id, label, glyph]) =>
      html`<button type="button" role="tab" key=${id} aria-selected=${shownCat === id} tabindex=${shownCat === id ? 0 : -1} class=${shownCat === id ? 'on' : ''}
        aria-label=${label} data-tip=${label} onClick=${() => jump(id)}>${id === 'recent' ? html`<${Icon} n="clock"/>` : glyph}</button>`)}</div>`}
    <div class="ej-grid" ref=${grid} onScroll=${onScroll} onKeyDown=${keys}>
      ${failed ? html`<p class="muted sm ej-empty">Emoji could not be loaded.</p>` : !data ? html`<p class="muted sm ej-empty">Loading…</p>`
        : !flat.length ? html`<p class="muted sm ej-empty">No emoji match “${q.trim()}”</p>`
        : sections.map(([id, label, list]) => html`<section key=${id} data-sec=${id} role="group" aria-label=${label}>
          <h3 class="ej-h">${label}</h3>
          <div class="ej-row">${list.map((x) => { idx++; const j = idx; return html`<button type="button" class="ej" key=${x.e} tabindex=${j === focus ? 0 : -1}
            aria-label=${x.n || x.e} onClick=${() => { setFocus(j); pick(x); }} onFocus=${() => setFocus(j)}
            onMouseEnter=${() => setPeek(x)} onMouseLeave=${() => setPeek(null)}>${x.e}</button>`; })}</div></section>`)}
    </div>
    <div class="ej-foot" aria-hidden="true">${shown ? html`<span class="ej-big">${shown.e}</span><span class="clamp">${shown.n}</span>` : html`<span class="muted">${data ? 'Pick an emoji' : ''}</span>`}</div>
  </div>`;
}

/* ---------- text tools ---------- */
/** Grow a composer textarea with its text (up to `max` px). */
export const fit = (ta, max = 320) => { if (!ta) return; ta.style.height = 'auto'; ta.style.height = Math.min(max, ta.scrollHeight) + 'px'; };

/**
 * Insert into a controlled textarea at its caret (or over its selection) and put the caret after the insert.
 * `grow` resizes it afterwards (composer).
 * @returns {(s: string, pad?: boolean) => void}
 */
export function useInsert(ta, text, setText, grow) {
  const caret = useRef(/** @type {number|null} */ (null));
  useLayoutEffect(() => {
    const el = ta.current, c = caret.current;
    if (!el || c == null) return;
    caret.current = null;
    el.setSelectionRange(c, c);
    grow?.(el);
  }, [text]);
  return useCallback((s, pad = false) => {
    const el = ta.current;
    const r = insertAt(el ? el.value : text, el?.selectionStart, el?.selectionEnd, s, pad);
    caret.current = r.caret;
    setText(r.text);
  }, [text]);
}

/**
 * Drop and paste: a link (text/uri-list or text) goes in at the caret, which brings its preview; a file gets one
 * note, since Rocket can't post files. Returns the drop-zone props, `onPaste` for the textarea, the dragging flag and
 * the note.
 */
export function useDropPaste(insert, disabled) {
  const [over, setOver] = useState(false);
  const [note, setNote] = useState(/** @type {string|null} */ (null));
  const depth = useRef(0);
  const take = (dt, e) => {
    const got = readTransfer(dt);
    if (!got) return;
    if (got.files) { e.preventDefault(); setNote(got.image ? FILE_NOTE : OTHER_FILE_NOTE); return; }
    if (got.link || e.type === 'drop') { e.preventDefault(); insert(got.link || got.text, !!got.link); setNote(null); }
    // Pasted plain text: the textarea inserts it itself.
    else setNote(null);
  };
  const zone = disabled ? {} : {
    onDragEnter: (e) => { if (!e.dataTransfer) return; e.preventDefault(); depth.current++; setOver(true); },
    onDragOver: (e) => { e.preventDefault(); if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'; },
    onDragLeave: () => { if (--depth.current <= 0) { depth.current = 0; setOver(false); } },
    onDrop: (e) => { depth.current = 0; setOver(false); e.preventDefault(); take(e.dataTransfer, e); },
  };
  return { zone, onPaste: (e) => take(e.clipboardData, e), over, note, clearNote: () => setNote(null) };
}

/** The one inline note under the box when a file was dropped or pasted. */
export const FileNote = ({ note, onClose }) => note && html`<div class="file-note" role="status"><${Icon} n="info"/><span>${note}</span>
  <button type="button" class="iconbtn" aria-label="Dismiss" onClick=${onClose}><${Icon} n="x"/></button></div>`;
