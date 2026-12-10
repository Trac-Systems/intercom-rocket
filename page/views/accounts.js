// Follow buttons (optimistic, shared state), "Follows you", follower counts, the hover card and the
import { handleOf } from '../lib/names.js';
// followers / following pages.
import { html, useApp, useState, useEffect, useRef, useLayoutEffect, useAreas, useTool, useCursorList, VList, Avatar, Icon, Loading, Err, Empty, toast, errText, profileHref } from '../lib/ui.js';
import { createFollows, stillRunning, createProfileCache, countText, followersShown, profileOf } from '../lib/accounts.js';
import { at } from '../lib/format.js';
import { nameOf, Verified, Rich } from './post.js';
import { Head } from './feeds.js';
import { Account } from './people.js';

/* ---------- follow state ---------- */
export const follows = createFollows();

function useFollowStore() {
  const [, force] = useState(0);
  useEffect(() => follows.sub(() => force((x) => x + 1)), []);
}

/** Following `p`, as shown: my pending click if any, else the server value. */
export function useFollowing(p) {
  useFollowStore();
  // After every render: fresh server data that agrees with a settled click ends the override.
  useEffect(() => { if (p?.key && p.following != null) follows.seen(p.key, p.following); });
  return follows.get(p?.key, p?.following);
}

/**
 * Follow or unfollow now: every button for the account flips at once, the node call runs behind it. A failure rolls
 * back with the node's message; a slow answer (request timeout) is not a failure, the node finishes in the background.
 */
export function setFollow(api, p, on) {
  follows.set(p.key, on);
  return api.tool('follow', on ? { key: p.key } : { key: p.key, unfollow: true }).then(
    () => { follows.settle(p.key, on); cards?.stale(); },
    (e) => {
      if (stillRunning(e)) { follows.settle(p.key, on); return; }
      follows.drop(p.key);
      toast(errText(e));
    });
}

/** X's Follow / Following button; hovering Following offers Unfollow. */
export function FollowButton({ p, sm }) {
  const { api, me } = useApp();
  const on = useFollowing(p);
  if (!p?.key || p.key === me?.key) return null;
  const click = (e) => { e.preventDefault(); e.stopPropagation(); setFollow(api, p, !on); };
  return html`<button type="button" class=${'btn fbtn ' + (sm ? 'sm ' : '') + (on ? 'ghost following' : 'light')} aria-pressed=${on}
    aria-label=${(on ? 'Unfollow ' : 'Follow ') + handleOf(p, p.key)} onClick=${click}>
    <span class="fl-on">${on ? 'Following' : 'Follow'}</span>${on && html`<span class="fl-off" aria-hidden="true">Unfollow</span>`}</button>`;
}

export const FollowsYou = () => html`<span class="badge fy">Follows you</span>`;

const OBSERVED = 'Counted from what your node has seen. The network may hold more.';

/** "17 Following  13 Followers" under the bio, each a link to its list. */
export function Counts({ p }) {
  const on = useFollowing(p);
  const c = p?.counts;
  if (!c) return null;
  const tip = c.observed ? OBSERVED : null;
  const followers = followersShown(c.followers, p.following, on);
  return html`<div class="fcounts">
    <a href=${'#/u/' + p.key + '/following'} data-tip=${tip}><b class="num">${countText(c.following)}</b> <span class="muted">Following</span></a>
    <a href=${'#/u/' + p.key + '/followers'} data-tip=${tip}><b class="num">${countText(followers)}</b> <span class="muted">${followers === 1 ? 'Follower' : 'Followers'}</span></a>
  </div>`;
}

/* ---------- hover card ---------- */
let cards = null;
const cardCache = (api) => (cards ||= createProfileCache((id) => api.tool('profile', id.startsWith('@') ? { handle: id.slice(1).toLowerCase() } : { key: id }).then(profileOf)));

const OPEN_MS = 500, CLOSE_MS = 220;

/**
 * One floating profile card for the whole page. Elements opt in with `data-hc="<key>"` or `data-hc="@handle"`
 * (post avatar, name and handle, mentions). Opens after a short rest of the mouse or keyboard focus, never on touch;
 * fetches once per account (cached), closes on leave, Escape, scroll or navigation.
 */
export function HoverCard() {
  const { api } = useApp();
  const [st, setSt] = useState(/** @type {{id:string, el:Element, p:any}|null} */ (null));
  const [pos, setPos] = useState(null);
  const card = useRef(/** @type {HTMLElement|null} */ (null));
  const t = useRef({ open: 0, close: 0, pending: null, anchor: null, touchAt: 0 });
  useAreas(['profiles'], () => cards?.stale());

  useEffect(() => {
    const s = t.current;
    const inCard = (n) => !!(n && card.current?.contains(n));
    const stopOpen = () => { clearTimeout(s.open); s.open = 0; s.pending = null; };
    const stopClose = () => { clearTimeout(s.close); s.close = 0; };
    const close = () => { stopOpen(); stopClose(); s.anchor = null; setSt(null); setPos(null); };
    const later = (ms = CLOSE_MS) => { stopClose(); s.close = setTimeout(close, ms); };
    const show = (el) => {
      const id = el.getAttribute('data-hc');
      if (!id || el.closest('.hcard')) return;
      stopOpen(); stopClose();
      s.pending = el;
      s.open = setTimeout(() => {
        s.open = 0; s.pending = null;
        if (!el.isConnected) return;
        s.anchor = el;
        document.getElementById('tip')?.classList.remove('on'); // the card replaces any tooltip on the name
        const c = cardCache(api);
        setSt({ id, el, p: c.peek(id) || null });
        c.get(id).then((p) => setSt((x) => (x && x.id === id ? { ...x, p } : x)), () => setSt((x) => (x && x.id === id && !x.p ? null : x)));
      }, OPEN_MS);
    };
    const over = (e) => {
      if (e.pointerType !== 'mouse') { if (e.pointerType) s.touchAt = Date.now(); return; }
      if (inCard(e.target)) { stopClose(); return; }
      const el = e.target.closest?.('[data-hc]');
      if (!el) return;
      if (el === s.anchor) { stopClose(); return; }
      if (el !== s.pending) show(el);
    };
    const out = (e) => {
      if (e.pointerType !== 'mouse') return;
      const el = e.target.closest?.('[data-hc]');
      const fromCard = inCard(e.target);
      if (!el && !fromCard) return;
      const to = e.relatedTarget;
      if (to && ((el && el.contains(to)) || inCard(to))) return;
      if (el && el === s.pending) stopOpen();
      if (s.anchor) later();
    };
    const fin = (e) => {
      if (inCard(e.target)) { stopClose(); return; }
      const el = e.target.closest?.('[data-hc]');
      if (el && Date.now() - s.touchAt > 800 && el !== s.anchor) show(el);
      else if (!el && s.anchor) later(80);
    };
    const fout = (e) => {
      const to = e.relatedTarget;
      if (to && (inCard(to) || to === s.anchor)) return;
      if (s.pending && e.target.closest?.('[data-hc]') === s.pending) stopOpen();
      if (s.anchor && !to) later();
    };
    const key = (e) => {
      if (e.key !== 'Escape' || !s.anchor) return;
      e.stopPropagation();
      const a = s.anchor; close();
      if (inCard(document.activeElement) && a instanceof HTMLElement) a.focus();
    };
    const down = (e) => { if (s.anchor && !inCard(e.target)) close(); else if (!s.anchor) stopOpen(); };
    const gone = () => { if (s.anchor || s.pending) close(); };
    document.addEventListener('pointerover', over);
    document.addEventListener('pointerout', out);
    document.addEventListener('focusin', fin);
    document.addEventListener('focusout', fout);
    document.addEventListener('keydown', key, true);
    document.addEventListener('pointerdown', down, true);
    document.addEventListener('scroll', gone, true);
    addEventListener('hashchange', gone);
    addEventListener('resize', gone);
    return () => {
      document.removeEventListener('pointerover', over);
      document.removeEventListener('pointerout', out);
      document.removeEventListener('focusin', fin);
      document.removeEventListener('focusout', fout);
      document.removeEventListener('keydown', key, true);
      document.removeEventListener('pointerdown', down, true);
      document.removeEventListener('scroll', gone, true);
      removeEventListener('hashchange', gone);
      removeEventListener('resize', gone);
      stopOpen(); stopClose();
    };
  }, []);

  // Below the anchor, left-aligned with it; above when the window has no room below.
  useLayoutEffect(() => {
    if (!st?.p || !card.current || !st.el.isConnected) return;
    const r = st.el.getBoundingClientRect(), c = card.current.getBoundingClientRect();
    const left = Math.min(Math.max(8, r.left - 8), innerWidth - c.width - 8);
    let top = r.bottom + 8;
    if (top + c.height > innerHeight - 8) top = Math.max(8, r.top - c.height - 8);
    setPos({ top, left });
  }, [st?.id, !!st?.p]);

  const p = st?.p;
  if (!p) return null;
  return html`<div class="hcard" ref=${card} role="dialog" aria-label=${'Profile of ' + nameOf(p)}
    style=${pos ? `top:${pos.top}px;left:${pos.left}px` : 'top:0;left:0;visibility:hidden'}>
    <div class="hc-top"><a href=${profileHref(p.key)} tabindex="-1" aria-hidden="true"><${Avatar} p=${p} size=${64}/></a><${FollowButton} p=${p} sm/></div>
    <a class="hc-name" href=${profileHref(p.key)}><b class="nm">${nameOf(p)}</b>${p.verified && html`<${Verified}/>`}</a>
    <div class="hc-h muted">${handleOf(p, p.key)}${p.followsYou && html`<${FollowsYou}/>`}</div>
    ${p.untrustedBio && html`<p class="hc-bio"><${Rich} text=${p.untrustedBio}/></p>`}
    <${Counts} p=${p}/>
  </div>`;
}

/* ---------- followers / following ---------- */
const DIRS = [['followers', 'Followers'], ['following', 'Following']];

export function Follows({ keyHex, dir }) {
  const { me } = useApp();
  const pr = useTool('profile', { key: keyHex }, ['profiles']);
  const p = profileOf(pr.data);
  const l = useCursorList('follows', { key: keyHex, direction: dir }, (d) => d.accounts, ['profiles', 'directory'], 30);
  const mine = keyHex === me?.key;
  const who = p ? handleOf(p, p.key) : 'This account';
  const empty = dir === 'followers'
    ? (mine ? { title: 'No followers yet', sub: 'When someone follows you, they show up here.' }
      : { title: `${who} has no followers yet`, sub: 'None that your node has seen. Follows show up as your node sees them.' })
    : (mine ? { title: 'You aren’t following anyone yet', sub: 'Accounts you follow show up here. Find some in Explore.' }
      : { title: `${who} isn’t following anyone yet`, sub: 'None that your node has seen. Follows show up as your node sees them.' });
  return html`<${Head} title=${p ? nameOf(p) : 'Profile'} sub=${p && handleOf(p, p.key)} back
      right=${p?.counts?.observed && html`<span class="info" tabindex="0" data-tip=${OBSERVED}><${Icon} n="info"/></span>`}
      tabs=${html`<div class="tabs" role="tablist" aria-label="Follows">${DIRS.map(([k, label]) => html`<button role="tab" aria-selected=${dir === k} class=${dir === k ? 'on' : ''}
        onClick=${() => { if (dir !== k) location.replace('#/u/' + keyHex + '/' + k); }}>${label}</button>`)}</div>`}/>
    ${l.loading ? html`<${Loading}/>` : l.error && !l.rows.length ? html`<${Err} e=${l.error} retry=${l.reload}/>` : l.rows.length
      ? html`<${VList} items=${l.rows} keyOf=${(a) => a.key} estimate=${84} label=${dir === 'followers' ? 'Followers' : 'Following'} onEnd=${l.more} row=${(a) => html`<${Account} p=${a}/>`}/>`
      : html`<${Empty} ...${empty}/>`}
    ${!l.loading && !l.done && l.rows.length > 0 && html`<div class="more-loader"><${Loading}/></div>`}
    ${l.capped && html`<p class="muted sm pad end-note">That’s the first ${l.rows.length} accounts here.</p>`}`;
}
