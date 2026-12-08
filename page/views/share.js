// Share for public items (posts, profiles, communities, published lists). Link and text rules: lib/share-link.js.
// With Web Share: navigator.share({title, text, url}), with a locally drawn picture for posts when the browser can
// share files. Always: Copy link (link + snippet) with a toast. Private items get no Share at all.
import { html, Pop, Icon, toast } from '../lib/ui.js';
import { shareInfo, imageText, hiddenPost } from '../lib/share-link.js';

// Inside a frame (AgentHub shows Rocket in one) the share sheet needs the frame's `web-share` permission, and most
// browsers can't tell us whether it was granted. So in a frame Share via… only shows when the browser says it is
// allowed; otherwise Copy link. If a browser still refuses the sheet, the option goes away for this page.
const framed = (() => { try { return window.self !== window.top; } catch { return true; } })();
let shareRefused = false;
export function canWebShare() {
  if (typeof navigator.share !== 'function' || shareRefused) return false;
  try {
    const fp = document.featurePolicy;
    if (fp?.features?.().includes('web-share')) return fp.allowsFeature('web-share');
  } catch { /* unknown */ }
  return !framed;
}

let filesOk = null;
/** True when this browser can share an image file (asked once with an empty PNG). */
export function canShareFiles() {
  if (filesOk === null) {
    try { filesOk = canWebShare() && typeof navigator.canShare === 'function' && typeof File === 'function' && !!navigator.canShare({ files: [new File([new Uint8Array(0)], 'rocket.png', { type: 'image/png' })] }); } catch { filesOk = false; }
  }
  return filesOk;
}

/** Copy text: the Clipboard API, else a hidden textarea (the AgentHub iframe may not allow clipboard-write). */
export async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* fall back */ }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.className = 'sr';
  // An open modal <dialog> (the Relay room, a sheet) makes the rest of the page inert: text outside it cannot be
  // selected, and the copy would succeed with nothing in it. The textarea goes into the top open dialog.
  const back = document.activeElement;
  const host = [...document.querySelectorAll('dialog[open]')].pop() || document.body;
  host.append(ta);
  ta.focus({ preventScroll: true });
  ta.select();
  let ok = false;
  try { ok = document.execCommand('copy') && ta.selectionEnd - ta.selectionStart === text.length; } catch { /* */ }
  ta.remove();
  back?.focus?.({ preventScroll: true });
  return ok;
}

// Copy link copies only the link (like X). The short snippet travels with Share via… and with agents' share_link.
export async function copyLink(info) {
  toast((await copyText(info.url)) ? 'Link copied' : 'Could not copy the link');
}

/** Opens the system share sheet. Must run straight from the click: the picture is made synchronously. */
export function shareVia(info, file) {
  const data = { title: info.title, text: info.text || info.title, url: info.url };
  try { if (file && navigator.canShare?.({ ...data, files: [file] })) data.files = [file]; } catch { /* share without it */ }
  return navigator.share(data).catch((e) => {
    if (e?.name === 'AbortError') return;
    if (e?.name === 'NotAllowedError') { shareRefused = true; toast('Sharing is not available here. Use Copy link.'); return; }
    toast('Could not open sharing');
  });
}

/** Menu entries `[label, icon, fn]` for an item; empty for anything that is not public. */
export function shareItems(kind, item, close, extra = {}, avatarSrc = null) {
  const info = shareInfo(kind, { ...item, ...extra });
  if (!info) return [];
  const run = (f) => () => { close?.(false); f(); };
  const out = [['Copy link', 'link', run(() => copyLink(info))]];
  if (canWebShare()) {
    const noun = kind === 'post' ? 'post' : kind === 'profile' ? 'profile' : kind;
    out.push([`Share ${noun} via…`, 'share', run(() => shareVia(info, kind === 'post' && canShareFiles() ? postImage(item, loadedAvatar(avatarSrc)) : null))]);
  }
  return out;
}

/** The Share icon button with its menu (post action row; profile, community and list headers). */
export function ShareButton({ kind, item, extra, cls = 'iconbtn bordered', avatarSrc = null }) {
  if (!shareInfo(kind, { ...item, ...extra })) return null;
  return html`<${Pop} label="Share" tip="Share" cls=${cls} btn=${html`<${Icon} n="share"/>`}>
    ${(close) => html`<div class="menu" role="menu">${shareItems(kind, item, close, extra, avatarSrc).map(([label, icon, fn]) =>
      html`<button role="menuitem" onClick=${fn}><${Icon} n=${icon}/>${label}</button>`)}</div>`}
  <//>`;
}

/* ---------- share picture ---------- */

// The Rocket mark (assets/favicon.svg), 32x32 units.
const MARK = {
  g: 'M0 0H24L32 8V32H0Z',
  b: 'M12 14.5L7.5 19V24.5L12 21.5ZM20 14.5L24.5 19V24.5L20 21.5ZM13.5 23.5H18.5L17 26.5L16 30L15 26.5Z',
  a: 'M12 22V12C12 8.5 13.6 5.4 16 2.5C18.4 5.4 20 8.5 20 12V22ZM16 9.4A2.6 2.6 0 1 0 16 14.6H18.6V12A2.6 2.6 0 0 0 16 9.4Z',
};
const W = 1080, PAD = 88, MAX_BYTES = 300_000;
const FONT = '"Exo", ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif';

function lines(ctx, text, width, max) {
  const out = [];
  let cur = '';
  for (const word of text.split(' ')) {
    const next = cur ? cur + ' ' + word : word;
    if (ctx.measureText(next).width <= width || !cur) { cur = next; continue; }
    out.push(cur);
    cur = word;
    if (out.length === max) break;
  }
  if (out.length < max && cur) out.push(cur);
  // A single word wider than the line is cut by characters.
  return out.map((l) => { let s = l; while (ctx.measureText(s).width > width && s.length > 1) s = s.slice(0, -2) + '…'; return s; });
}

/** An avatar picture this page already shows (same origin, decoded); nothing is fetched for the share picture. */
export function loadedAvatar(src) {
  if (!src) return null;
  for (const img of document.querySelectorAll('img.av')) {
    const i = /** @type {HTMLImageElement} */ (img);
    if (i.getAttribute('src') === src && i.complete && i.naturalWidth > 0) return i;
  }
  return null;
}

/**
 * The share picture for a post, drawn on a fresh canvas: handle, avatar (if already on screen), up to ~280 characters
 * of the post's text and the Rocket mark. No media, no times, no metadata. Returns a File (PNG, or JPEG when the PNG
 * is over ~300 KB), or null for posts whose text must not leave (sensitive, deleted) or when drawing fails.
 */
export function postImage(post, avatar = null) {
  const text = imageText(post);
  if (!text || hiddenPost(post)) return null;
  try {
    const probe = document.createElement('canvas').getContext('2d');
    if (!probe) return null;
    const size = text.length > 180 ? 46 : 54;
    probe.font = `500 ${size}px ${FONT}`;
    const body = lines(probe, text, W - PAD * 2, 9);
    const lh = Math.round(size * 1.32);
    const H = Math.max(W * 0.75, PAD + 112 + 56 + body.length * lh + 64 + 72 + PAD);
    const c = document.createElement('canvas');
    c.width = W; c.height = Math.round(H);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#0B0B0C'; ctx.fillRect(0, 0, W, c.height);
    // Avatar or initial.
    const ax = PAD, ay = PAD, ad = 112;
    ctx.save(); ctx.beginPath(); ctx.arc(ax + ad / 2, ay + ad / 2, ad / 2, 0, Math.PI * 2); ctx.clip();
    if (avatar) ctx.drawImage(avatar, ax, ay, ad, ad);
    else {
      ctx.fillStyle = '#2A2A2E'; ctx.fillRect(ax, ay, ad, ad);
      ctx.fillStyle = '#E5E7EB'; ctx.font = `700 46px ${FONT}`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(((post.handle || '?')[0] || '?').toUpperCase(), ax + ad / 2, ay + ad / 2 + 2);
    }
    ctx.restore();
    ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
    const handle = /^[a-z0-9_]{2,24}$/i.test(post.handle || '') ? '@' + post.handle.toLowerCase() : 'Rocket';
    ctx.fillStyle = '#E5E7EB'; ctx.font = `700 44px ${FONT}`;
    ctx.fillText(handle, ax + ad + 32, ay + ad / 2 + 15);
    // Text.
    ctx.font = `500 ${size}px ${FONT}`; ctx.fillStyle = '#E5E7EB';
    let y = ay + ad + 56 + size;
    for (const l of body) { ctx.fillText(l, PAD, y); y += lh; }
    // Footer: gradient rule and the mark.
    const fy = c.height - PAD - 56;
    ctx.fillStyle = '#2A2A2E'; ctx.fillRect(PAD, fy - 40, W - PAD * 2, 2);
    ctx.save(); ctx.translate(PAD, fy); ctx.scale(56 / 32, 56 / 32);
    ctx.fillStyle = 'rgba(197, 68, 89, .14)'; ctx.fill(new Path2D(MARK.g));
    ctx.globalAlpha = 0.5; ctx.fillStyle = '#E8667D';
    for (const [x, yy, r] of [[5.5, 5.5, 2], [11.5, 4, 1.2], [4, 11.5, 1.2]]) { ctx.beginPath(); ctx.arc(x, yy, r, 0, Math.PI * 2); ctx.fill(); }
    ctx.translate(16, 16); ctx.rotate(Math.PI / 4); ctx.translate(-16, -16);
    ctx.fill(new Path2D(MARK.b));
    ctx.globalAlpha = 1; ctx.fill(new Path2D(MARK.a), 'evenodd');
    ctx.restore();
    ctx.fillStyle = '#E5E7EB'; ctx.font = `800 40px ${FONT}`;
    ctx.fillText('Rocket', PAD + 76, fy + 42);
    ctx.fillStyle = '#A1A1AA'; ctx.font = `500 30px ${FONT}`; ctx.textAlign = 'right';
    ctx.fillText('Open it in your Rocket', W - PAD, fy + 40);
    return toFile(c);
  } catch { return null; }
}

function toFile(c) {
  for (const [type, q] of [['image/png', undefined], ['image/jpeg', 0.9], ['image/jpeg', 0.8], ['image/jpeg', 0.65]]) {
    const url = c.toDataURL(type, q);
    const bin = atob(url.slice(url.indexOf(',') + 1));
    if (bin.length > MAX_BYTES && q !== 0.65) continue;
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new File([bytes], type === 'image/png' ? 'rocket-post.png' : 'rocket-post.jpg', { type });
  }
  return null;
}
