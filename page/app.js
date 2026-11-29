// Rocket page entry. Same files standalone (`rocket open`) and inside the AgentHub iframe.
import { html, render, Ctx, setApi, useState, useEffect, useCallback, useRoute, useTool, invalidate, installTips, installTabKeys, Toasts, Icon, Avatar, go } from './lib/ui.js';
import { createApi, ticketFrom, stripTicket, ApiError } from './lib/api.js';
import { Home, Thread, Bookmarks, Profile } from './views/feeds.js';
import { Explore, Side } from './views/people.js';
import { Notifications, Messages } from './views/inbox.js';
import { Lists, Communities } from './views/groups.js';
import { Agent, Settings } from './views/agent.js';
import { ComposeModal } from './views/post.js';
import { at } from './lib/format.js';

const api = createApi();
setApi(api);
const LOGO = 'M159.61,116.71l-33.46,7.15-5.54,1.32,2.19-3.65h0s-6.75-33.83-6.75-33.83l45.3-44.37,22.27-5.52-13.64,12.71,45.33-8.89,12.41-13.41V0H12.41L0,12.41l18.57,61.38,88.11-20.51-44.1,39.93-29.27,107.93h69.64l12.41-12.4,44.25-72.02ZM183.38,36.85l-22.27,5.52-.26.07-.11.03,6.91-6.7.19-.19.26-.07,24.65-6.33,4.86-1.25-4.01,3.02-6.67,5.02-3.54.88ZM226.72,27.85l-11.92,12.88-41.58,8.15,11.08-10.33,2.77-2.58,39.65-8.53v.41ZM106.45,52.31l-87.19,20.3L1.13,12.69,12.82,1h213.9s-212.96,0-212.96,0l17.92,59.2,88.6-20.63,3.69-.86-2.79,2.57-11.59,10.3-3.13.73ZM110.36,126.64l11.31-5.65.08.37-1.99,3.32-1.22,2.04-7.5,1.79-8.47,2.02,7.79-3.89ZM114.57,188.11l-12.03,12.03H34.62l28.85-106.39,11.45-10.37-27.89,104.35h67.77l-.23.38Z';
export const Logo = ({ size = 28 }) => html`<svg class="logo" width=${size} height=${Math.round(size * 0.883)} viewBox="0 0 227.72 201.14" aria-hidden="true"><path fill="currentColor" d=${LOGO}/></svg>`;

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

function App({ me0 }) {
  const route = useRoute();
  const [me, setMe] = useState(me0);
  const [profiles, setProfiles] = useState(() => new Map(me0?.profile ? [[me0.key, me0.profile]] : []));
  const [compose, setCompose] = useState(null);
  const [mod, setMod] = useState(null);
  const [theme, setThemeS] = useState(readTheme);
  const [live, setLive] = useState(true);
  const [more, setMore] = useState(false);
  const setTheme = (t) => { setThemeS(t); try { localStorage.setItem('rocket.theme', t); } catch { /* */ } applyTheme(t); };

  const reloadMe = useCallback(() => api.tool('profile', {}).then((d) => setMe({ key: d.profile.key, profile: d.profile, you: d.you }), () => {}), []);
  const dir = useTool('directory', { limit: 100 }, ['directory', 'profiles']);
  useEffect(() => {
    if (!dir.data) return;
    setProfiles((old) => { const m = new Map(old); for (const p of dir.data.accounts || []) m.set(p.key, { ...m.get(p.key), ...p }); return m; });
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
  const dms = useTool('dm_conversations', { limit: 1 }, ['dm']);
  const badge = { notifications: notes.data?.unread || 0, messages: dms.data?.unread || 0 };

  const ctx = { api, me, profiles, compose: setCompose, mod, setMod, theme, setTheme, reloadMe };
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
    : r.name === 'post' ? html`<${Thread} key=${r.parts[1] + r.parts[2]} keyHex=${r.parts[1]} id=${r.parts[2]}/>`
    : html`<${Home}/>`;
  const activeName = r.name === 'me' || (r.name === 'p' && r.parts[1] === me?.key) ? 'profile' : r.name === 'post' || r.name === 'p' ? '' : r.name;
  const wide = r.name === 'messages';

  const navItem = ([k, label, icon, href]) => html`<a key=${k} class=${'nav-i' + (activeName === k ? ' on' : '')} href=${'#/' + href} aria-current=${activeName === k ? 'page' : null}>
    <span class="ni"><${Icon} n=${icon}/>${badge[k] > 0 && html`<span class="nbadge" aria-label=${badge[k] + ' unread'}>${badge[k] > 99 ? '99+' : badge[k]}</span>`}</span><span class="nl">${label}</span></a>`;

  return html`<${Ctx.Provider} value=${ctx}>
    <a class="skip" href="#main" onClick=${(e) => { e.preventDefault(); document.getElementById('main')?.focus(); }}>Skip to content</a>
    <div class=${'app' + (wide ? ' wide' : '') + (r.name === 'home' ? ' r-home' : '')}>
      <nav class="nav" aria-label="Main">
        <a class="brand" href="#/" aria-label="Rocket home"><${Logo}/><span class="word">Rocket</span></a>
        <div class="nav-list">${NAV.map(navItem)}</div>
        <button class="btn primary post-btn" onClick=${() => setCompose({ mode: 'post' })} aria-label="New post" data-tip="New post (N)"><${Icon} n="feather"/><span class="nl">Post</span></button>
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
    <${Toasts}/>
  <//>`;
}

function SignedOut({ why }) {
  return html`<div class="gate"><${Logo} size=${48}/><h1>Rocket</h1>
    <p class="muted">${why === 'unreachable' ? 'Your Rocket node is not running.' : 'This browser is not signed in.'}</p>
    <p class="muted sm">Open Rocket from AgentHub, or run <code>rocket open</code>.</p>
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
    render(html`<${App} me0=${{ key: d.profile.key, profile: d.profile, you: d.you }}/>`, root);
  } catch (e) {
    if (!(e instanceof ApiError)) console.error(e);
    render(html`<${SignedOut} why=${e?.status === 401 ? 'signin' : 'unreachable'}/>`, root);
  }
}

boot();
