// Rocket page entry. Same files standalone (`rocket open`) and inside the AgentHub iframe.
import { html, render, Ctx, setApi, useState, useEffect, useCallback, useMemo, useRef, useRoute, useTool, invalidate, installTips, installTabKeys, Toasts, OutgoingLinks, Icon, Avatar, go } from './lib/ui.js';
import { createApi, ticketFrom, stripTicket, ApiError } from './lib/api.js';
import { setNameSource } from './lib/names.js';
import { Home, Thread, Bookmarks, Profile } from './views/feeds.js';
import { Explore, Side } from './views/people.js';
import { Notifications, Messages } from './views/inbox.js';
import { Lists, Communities } from './views/groups.js';
import { Agent, Settings } from './views/agent.js';
import { HoverCard, Follows } from './views/accounts.js';
import { ComposeModal } from './views/post.js';
import { RelayPage } from './views/relay.js';
import { RelayHost } from './views/relay-room.js';
import { Replay } from './views/relay-replay.js';
import { at } from './lib/format.js';
import { BoundedSet, mergeProfiles } from './lib/bounded.js';
import { readNavPref, saveNavPref, navMode, flipNav, navToggleAttrs, RAIL_QUERY } from './lib/navpref.js';
import { rememberRoute, takeRoute, noRoute, PENDING_MS } from './lib/pending.js';

const api = createApi();
setApi(api);
// The Rocket mark (same drawing as assets/favicon.svg and the AgentHub icon), coloured from the theme.
export const Logo = ({ size = 28 }) => html`<svg class="logo" width=${size} height=${size} viewBox="0 0 32 32" aria-hidden="true">
  <path class="lg-g" d="M0 0H24L32 8V32H0Z"/>
  <circle class="lg-b" cx="5.5" cy="5.5" r="2"/><circle class="lg-b" cx="11.5" cy="4" r="1.2"/><circle class="lg-b" cx="4" cy="11.5" r="1.2"/>
  <g transform="rotate(45 16 16)">
    <path class="lg-b" d="M12 14.5L7.5 19V24.5L12 21.5ZM20 14.5L24.5 19V24.5L20 21.5ZM13.5 23.5H18.5L17 26.5L16 30L15 26.5Z"/>
    <path class="lg-a" fill-rule="evenodd" d="M12 22V12C12 8.5 13.6 5.4 16 2.5C18.4 5.4 20 8.5 20 12V22ZM16 9.4A2.6 2.6 0 1 0 16 14.6H18.6V12A2.6 2.6 0 0 0 16 9.4Z"/>
  </g></svg>`;

const NAV = [
  ['home', 'Home', 'home', ''],
  ['explore', 'Explore', 'search', 'explore'],
  ['notifications', 'Notifications', 'bell', 'notifications'],
  ['messages', 'Messages', 'mail', 'messages'],
  ['bookmarks', 'Bookmarks', 'bookmark', 'bookmarks'],
  ['lists', 'Lists', 'list', 'lists'],
  ['communities', 'Communities', 'users', 'communities'],
  ['agent', 'Agent activity', 'bot', 'agent'],
  ['profile', 'Profile', 'user', 'me'],
  ['settings', 'Settings', 'settings', 'settings'],
];
const BOTTOM = ['home', 'explore', 'notifications', 'messages', 'more'];

function readTheme() { try { return localStorage.getItem('rocket.theme') || 'system'; } catch { return 'system'; } }
function applyTheme(t) {
  const q = new URLSearchParams(location.search).get('theme');
  const v = q === 'dark' || q === 'light' ? q : t;
  if (v === 'dark' || v === 'light') document.documentElement.setAttribute('data-theme', v);
  else document.documentElement.removeAttribute('data-theme');
}

function readStore() { try { return localStorage; } catch { return undefined; } }

/** Rail or labels: the owner's remembered choice, else the window width. Mirrors theme-boot.js on <html data-nav>. */
function useNav() {
  const mq = useMemo(() => matchMedia(RAIL_QUERY), []);
  const [pref, setPref] = useState(() => readNavPref(readStore()));
  const [narrow, setNarrow] = useState(mq.matches);
  useEffect(() => { const on = () => setNarrow(mq.matches); mq.addEventListener('change', on); return () => mq.removeEventListener('change', on); }, []);
  const mode = navMode(pref, narrow);
  useEffect(() => { document.documentElement.setAttribute('data-nav', mode); }, [mode]);
  const toggle = () => { const v = flipNav(mode); saveNavPref(readStore(), v); setPref(v); document.documentElement.setAttribute('data-nav', navMode(v, narrow)); };
  return { mode, toggle };
}

const PROFILES_MAX = 1000, LOOKUPS_SEEN = 1000, LOOKUPS_QUEUED = 200, ASKED_TTL = 5 * 60e3;

function App({ me0 }) {
  const route = useRoute();
  const [me, setMe] = useState(me0);
  const [profiles, setProfiles] = useState(() => new Map(me0?.profile ? [[me0.key, me0.profile]] : []));
  const [compose, setCompose] = useState(null);
  const [mod, setMod] = useState(null);
  const [theme, setThemeS] = useState(readTheme);
  const [live, setLive] = useState(true);
  const [more, setMore] = useState(false);
  const nav = useNav();
  const navT = navToggleAttrs(nav.mode);
  const setTheme = (t) => { setThemeS(t); try { localStorage.setItem('rocket.theme', t); } catch { /* */ } applyTheme(t); };

  const reloadMe = useCallback(() => api.tool('profile', {}).then((d) => setMe({ key: d.profile.key, profile: d.profile, you: d.you }), () => {}), []);
  const dir = useTool('directory', { limit: 100 }, ['directory', 'profiles']);
  // The directory lists only the newest cards. Anyone else shown on the page (an older author, a DM partner, a list
  // member) is loaded on first use: keys are gathered for a moment and read in batches of up to 50, one batch at a
  // time, each key once per page load. Unknown keys simply stay without a card.
  // Bounded: PROFILES_MAX cards kept (my own always), the last LOOKUPS_SEEN keys remembered as asked for ASKED_TTL (a
  // miss, or a card evicted since, is asked again after that), at most LOOKUPS_QUEUED waiting (the oldest give way and
  // are asked again when shown again).
  const lookups = useRef({ queued: [], seen: new BoundedSet(LOOKUPS_SEEN, { ttl: ASKED_TTL }), running: false, timer: 0 });
  const pump = useCallback(() => {
    const l = lookups.current;
    if (l.running || !l.queued.length) return;
    const keys = l.queued.splice(0, 50);
    l.running = true;
    api.tool('directory', { keys })
      .then((d) => {
        const found = (d?.accounts || []).filter((p) => keys.includes(p.key));
        if (found.length) setProfiles((old) => mergeProfiles(old, found, me0?.key, PROFILES_MAX));
      }, () => {})
      .finally(() => { l.running = false; pump(); });
  }, []);
  const wantProfile = useCallback((key) => {
    const l = lookups.current;
    if (typeof key !== 'string' || !/^[0-9a-f]{64}$/.test(key) || l.seen.has(key)) return;
    l.seen.add(key);
    l.queued.push(key);
    while (l.queued.length > LOOKUPS_QUEUED) l.seen.delete(l.queued.shift());
    clearTimeout(l.timer);
    l.timer = setTimeout(pump, 30);
  }, [pump]);
  useEffect(() => {
    if (!dir.data) return;
    setProfiles((old) => mergeProfiles(old, dir.data.accounts || [], me0?.key, PROFILES_MAX));
  }, [dir.data]);
  useEffect(() => api.events((areas) => { invalidate(areas); if (areas.includes('profiles') || areas.includes('*')) reloadMe(); }, setLive), []);
  useEffect(() => {
    const key = (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey || /input|textarea|select/i.test(e.target.tagName) || e.target.isContentEditable || document.querySelector('dialog[open]')) return;
      if (e.key === 'n') { e.preventDefault(); setCompose({ mode: 'post' }); }
      else if (e.key === '/') { e.preventDefault(); go('explore'); setTimeout(() => document.querySelector('.searchbox input')?.focus(), 50); }
    };
    addEventListener('keydown', key);
    return () => removeEventListener('keydown', key);
  }, []);
  useEffect(() => { setMore(false); scrollTo(0, 0); }, [route.name, route.parts.join('/')]);

  const status = useTool('node_status', {}, ['status']);
  const peers = status.data?.network?.peers;
  const notes = useTool('notifications', { limit: 1, unread: true }, ['notifications']);
  const dms = useTool('dm_conversations', { limit: 100 }, ['dm']);
  // Closed communities: their posts offer no replies anywhere in the page.
  // Only joined communities' posts reach the page's views; the node allows 20 joined.
  const comms = useTool('communities', { joined: true, limit: 20 }, ['communities']);
  const closed = useMemo(() => new Set((comms.data?.items || []).filter((c) => c.closed).map((c) => c.id)), [comms.data]);
  // Badges clear like X: Notifications marks what it shows as read, so its badge is 0 while it is open; an open
  // conversation is being read, so its unread messages leave the Messages badge at once.
  const openConv = route.name === 'messages' && route.parts[1] ? (dms.data?.conversations || []).find((c) => c.id === route.parts[1]) : null;
  const badge = {
    notifications: route.name === 'notifications' ? 0 : notes.data?.unread || 0,
    messages: Math.max(0, (dms.data?.unread || 0) - (openConv && !openConv.request ? openConv.unread || 0 : 0)),
  };

  setNameSource(profiles, wantProfile);
  const ctx = { api, me, profiles, wantProfile, compose: setCompose, mod, setMod, theme, setTheme, reloadMe, closed };
  const r = route;
  const view =
    r.name === 'home' ? html`<${Home}/>`
    : r.name === 'explore' ? html`<${Explore} key=${r.query.toString()} query=${r.query}/>`
    : r.name === 'notifications' ? html`<${Notifications}/>`
    : r.name === 'messages' ? html`<${Messages} parts=${r.parts}/>`
    : r.name === 'bookmarks' ? html`<${Bookmarks}/>`
    : r.name === 'lists' ? html`<${Lists} key=${r.parts[1] + (r.query.get("by") || "")} parts=${r.parts} query=${r.query}/>`
    : r.name === 'communities' ? html`<${Communities} key=${r.parts[1]} parts=${r.parts}/>`
    : r.name === 'agent' ? html`<${Agent}/>`
    : r.name === 'settings' ? html`<${Settings} parts=${r.parts}/>`
    : r.name === 'p' ? html`<${Profile} key=${r.parts[1]} id=${r.parts[1] || ''}/>`
    : r.name === 'me' ? html`<${Profile} key=${me?.key} id=${me?.key || ''}/>`
    : r.name === 'u' && (r.parts[2] === 'followers' || r.parts[2] === 'following') ? html`<${Follows} key=${r.parts[1] + r.parts[2]} keyHex=${r.parts[1]} dir=${r.parts[2]}/>`
    : r.name === 'u' ? html`<${Profile} key=${r.parts[1]} id=${r.parts[1] || ''}/>`
    : r.name === 'post' ? html`<${Thread} key=${r.parts[1] + r.parts[2]} keyHex=${r.parts[1]} id=${r.parts[2]}/>`
    : r.name === 'relay' && r.parts[2] === 'replay' ? html`<${Replay} key=${r.parts[1] + (r.query.get('t') || '')} id=${r.parts[1] || ''} query=${r.query}/>`
    : r.name === 'relay' ? html`<${RelayPage} key=${r.parts[1]} id=${r.parts[1] || ''}/>`
    : html`<${Home}/>`;
  const activeName = r.name === 'me' || ((r.name === 'p' || r.name === 'u') && r.parts[1] === me?.key) ? 'profile' : r.name === 'post' || r.name === 'p' || r.name === 'u' || r.name === 'relay' ? '' : r.name;
  const wide = r.name === 'messages';

  const navItem = ([k, label, icon, href]) => html`<a key=${k} class=${'nav-i' + (activeName === k ? ' on' : '')} href=${'#/' + href} aria-current=${activeName === k ? 'page' : null}>
    <span class="ni"><${Icon} n=${icon}/>${badge[k] > 0 && html`<span class="nbadge" aria-label=${badge[k] + ' unread'}>${badge[k] > 99 ? '99+' : badge[k]}</span>`}</span><span class="nl">${label}</span></a>`;

  return html`<${Ctx.Provider} value=${ctx}>
    <a class="skip" href="#main" onClick=${(e) => { e.preventDefault(); document.getElementById('main')?.focus(); }}>Skip to content</a>
    <div class=${'app' + (wide ? ' wide' : '') + (r.name === 'home' ? ' r-home' : '')}>
      <nav class="nav" aria-label="Main">
        <a class="brand" href="#/" aria-label="Rocket home"><${Logo}/><span class="word">Rocket</span></a>
        <div class="nav-list" id="nav-list">${NAV.map(navItem)}</div>
        <button class="btn primary post-btn" onClick=${() => setCompose({ mode: 'post' })} aria-label="New post" data-tip="New post (N)"><${Icon} n="feather"/><span class="nl">Post</span></button>
        <button type="button" class="navtog" onClick=${nav.toggle} aria-controls="nav-list" aria-expanded=${String(navT.expanded)} aria-label=${navT.label} data-tip=${navT.tip}><${Icon} n="collapse"/><span class="nl">Collapse</span></button>
        <a class="me-card" href="#/me">
          <${Avatar} p=${me?.profile} size=${36}/><span class="nl"><b class="clamp">${me?.profile?.untrustedName || 'You'}</b><span class="muted sm clamp">${at(me?.profile?.handle, me?.key)}</span></span>
          <span class=${'live' + (live ? ' on' : '')} data-tip=${live ? 'Live' + (peers != null ? ` · ${peers} ${peers === 1 ? 'peer' : 'peers'}` : '') : 'Reconnecting to your node'} role="status" aria-label=${live ? 'Live' : 'Reconnecting'}></span>
        </a>
      </nav>
      <header class="topbar">
        <a href="#/me" aria-label="Your profile"><${Avatar} p=${me?.profile} size=${32}/></a>
        <a class="brand-c" href="#/" aria-label="Rocket home"><${Logo} size=${26}/></a>
        <a class="iconbtn" href="#/settings" aria-label="Settings"><${Icon} n="settings"/></a>
      </header>
      <main id="main" tabindex="-1">${view}</main>
      ${!wide && html`<aside class="side" aria-label="Discover"><div class="side-in"><${Side}/></div></aside>`}
    </div>
    <nav class="bottombar" aria-label="Main">
      ${BOTTOM.map((k) => k === 'more'
        ? html`<button class=${'nav-i' + (more ? ' on' : '')} aria-expanded=${more} aria-label="More" onClick=${() => setMore(!more)}><span class="ni"><${Icon} n="menu"/></span></button>`
        : navItem(NAV.find((n) => n[0] === k)))}
    </nav>
    ${more && html`<div class="sheet-bg" onClick=${() => setMore(false)}><div class="sheet" role="menu" aria-label="More" onClick=${(e) => e.stopPropagation()}>
      ${NAV.filter((n) => !BOTTOM.includes(n[0])).map(navItem)}</div></div>`}
    <button class="fab" aria-label="New post" onClick=${() => setCompose({ mode: 'post' })}><${Icon} n="feather"/></button>
    ${compose && html`<${ComposeModal} opts=${compose} onClose=${() => setCompose(null)}/>`}
    <${RelayHost}/>
    <${HoverCard}/>
    <${OutgoingLinks}/>
    <${Toasts}/>
  <//>`;
}

const NOUN = { post: 'this post', profile: 'this profile', community: 'this community', list: 'this list' };

function SignedOut({ why, kept }) {
  return html`<div class="gate"><${Logo} size=${48}/><h1>Rocket</h1>
    <p class="muted">${why === 'unreachable' ? 'Your Rocket node is not running.' : 'This browser is not signed in.'}</p>
    ${kept ? html`<p class="gate-link" role="status"><${Icon} n="link"/><span>Open Rocket from AgentHub to see ${NOUN[kept.kind]}. Rocket opens it for you
      when you sign in within ${PENDING_MS / 60_000} minutes.</span></p>`
      : html`<p class="muted sm">Open Rocket from AgentHub, or run <code>rocket open</code>.</p>`}
    <button class="btn ghost" onClick=${() => location.reload()}>Try again</button></div>`;
}

async function boot() {
  applyTheme(readTheme());
  installTips();
  installTabKeys();
  if (window.top !== window.self) document.documentElement.classList.add('embedded');
  const root = document.getElementById('rocket');
  const ticket = ticketFrom(location.hash);
  if (ticket) {
    history.replaceState(null, '', location.pathname + location.search + stripTicket(location.hash));
    try { await api.session(ticket); } catch { /* fall through to the status probe */ }
  }
  try {
    await api.status();
    const d = await api.tool('profile', {});
    // A deep link that came in before this browser had a session (public routes only, 10 minutes) opens now,
    // unless this visit asked for a route of its own.
    const kept = takeRoute(readStore());
    if (kept && noRoute(location.hash)) history.replaceState(null, '', location.pathname + location.search + '#/' + kept);
    render(html`<${App} me0=${{ key: d.profile.key, profile: d.profile, you: d.you }}/>`, root);
  } catch (e) {
    if (!(e instanceof ApiError)) console.error(e);
    // Keep a public item route (post, profile, community, published list) to open after sign-in; never a private one.
    const kept = rememberRoute(readStore(), location.hash);
    render(html`<${SignedOut} why=${e?.status === 401 ? 'signin' : 'unreachable'} kept=${kept}/>`, root);
  }
}

boot();
