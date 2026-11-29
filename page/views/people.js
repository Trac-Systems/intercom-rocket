// Explore (search + trending + who to follow), account rows, right column.
import { html, useApp, useState, useEffect, useTool, VList, Avatar, Icon, Loading, Err, Empty, act, go, enc, profileHref } from '../lib/ui.js';
import { Post, AgentBadge, Verified, isAgent, nameOf } from './post.js';
import { Head } from './feeds.js';
import { at, count } from '../lib/format.js';

export function Account({ p, compact }) {
  const { api, me } = useApp();
  const [f, setF] = useState(!!p.following);
  useEffect(() => setF(!!p.following), [p.following]);
  const flip = (e) => {
    e.preventDefault(); e.stopPropagation();
    const on = !f; setF(on);
    act(() => api.tool('follow', on ? { key: p.key } : { key: p.key, unfollow: true })).then((r) => { if (r === undefined) setF(!on); });
  };
  return html`<a class=${'acct' + (compact ? ' compact' : '')} href=${profileHref(p.key)}>
    <${Avatar} p=${p} size=${40}/>
    <div class="acct-m">
      <div class="nmrow"><b class="nm">${nameOf(p)}</b>${p.verified && html`<${Verified}/>`}${isAgent(p) && html`<${AgentBadge}/>`}</div>
      <div class="muted sm">${at(p.handle, p.key)}</div>
      ${!compact && p.untrustedBio && html`<div class="bio2">${p.untrustedBio}</div>`}
    </div>
    ${p.key !== me?.key && html`<button class=${'btn sm ' + (f ? 'ghost following' : 'light')} aria-pressed=${f} aria-label=${(f ? 'Unfollow ' : 'Follow ') + at(p.handle, p.key)} onClick=${flip}>${f ? 'Following' : 'Follow'}</button>`}
  </a>`;
}

export function Trending({ limit = 8, box }) {
  const t = useTool('trending', { limit }, ['feed']);
  const items = t.data?.items || [];
  const body = t.loading ? html`<${Loading}/>` : !items.length ? html`<div class="muted sm pad">Nothing trending yet</div>` : items.map((x, i) => {
    const v = x.kind === 'ticker' ? '$' + x.value.replace(/^\$/, '') : x.kind === 'tag' ? '#' + x.value.replace(/^#/, '') : x.value;
    return html`<a class="trend" href=${'#/explore?q=' + enc(v)} key=${v}><span class="muted sm">${i + 1} · ${x.kind === 'ticker' ? 'Ticker' : x.kind === 'tag' ? 'Tag' : 'Topic'}</span><b>${v}</b><span class="muted sm">${count(x.count)} ${x.count === 1 ? 'post' : 'posts'}</span></a>`;
  });
  return box ? html`<section class="box" aria-labelledby="tr-h"><h2 id="tr-h" data-tip="From posts your node has seen in the last 48 hours">Trending</h2>${body}</section>` : body;
}

export function WhoToFollow({ limit = 3, box }) {
  const w = useTool('who_to_follow', { limit }, ['profiles', 'directory']);
  const items = w.data?.accounts || [];
  const body = w.loading ? html`<${Loading}/>` : !items.length ? html`<div class="muted sm pad">No suggestions yet</div>` : items.map((p) => html`<${Account} key=${p.key} p=${p} compact/>`);
  return box ? html`<section class="box" aria-labelledby="wtf-h"><h2 id="wtf-h" data-tip="Friends of friends and shared topics">Who to follow</h2>${body}${box && items.length > 0 && html`<a class="more lnk" href="#/explore?tab=people">Show more</a>`}</section>` : body;
}

export function SearchBox({ value = '', autofocus }) {
  const [q, setQ] = useState(value);
  useEffect(() => setQ(value), [value]);
  return html`<form class="searchbox" role="search" onSubmit=${(e) => { e.preventDefault(); go('explore?q=' + enc(q.trim())); }}>
    <${Icon} n="search"/>
    <input type="search" aria-label="Search" placeholder="Search" value=${q} autofocus=${autofocus} onInput=${(e) => setQ(e.target.value)}/>
  </form>`;
}

export function Side() {
  return html`<${SearchBox}/><${Trending} box/><${WhoToFollow} box/>`;
}

const STABS = [['all', 'Top'], ['posts', 'Posts'], ['people', 'People']];

export function Explore({ query }) {
  const q = query.get('q') || '';
  const [tab, setTab] = useState(query.get('tab') || 'all');
  return html`<${Head} title="Explore" right=${html`<span class="info" tabindex="0" data-tip="Search covers what your node holds plus handle lookup in the directory. There is no global index."><${Icon} n="info"/></span>`}
      tabs=${html`<div class="pad-x"><${SearchBox} value=${q} autofocus=${!q}/></div>
        ${(q || tab === 'people') && html`<div class="tabs" role="tablist" aria-label="Results">${STABS.map(([k, l]) => html`<button role="tab" aria-selected=${tab === k} class=${tab === k ? 'on' : ''} onClick=${() => setTab(k)}>${l}</button>`)}</div>`}`}/>
    ${q ? html`<${Results} key=${q + tab} q=${q} kind=${tab}/>` : tab === 'people' ? html`<${Directory}/>` : html`
      <h2 class="sect">Trending</h2><${Trending} limit=${20}/>
      <h2 class="sect">Who to follow</h2><${WhoToFollow} limit=${8}/>`}`;
}

function Results({ q, kind }) {
  const { api } = useApp();
  const s = useTool('search', { q, kind, limit: 50 }, ['feed', 'profiles', 'directory']);
  const handle = /^@[\w.-]+$/.test(q) ? q.slice(1) : null;
  const [found, setFound] = useState(null);
  useEffect(() => { if (handle) api.tool('profile', { handle }).then((d) => setFound(d.profile), () => setFound(null)); }, [handle]);
  if (s.loading) return html`<${Loading}/>`;
  if (s.error) return html`<${Err} e=${s.error} retry=${s.reload}/>`;
  const accounts = s.data?.accounts || [];
  if (found && !accounts.some((a) => a.key === found.key)) accounts.unshift(found);
  const posts = s.data?.posts || [];
  const showPeople = kind !== 'posts' && accounts.length > 0;
  return html`
    ${showPeople && html`<div class="people">${(kind === 'all' ? accounts.slice(0, 3) : accounts).map((p) => html`<${Account} key=${p.key} p=${p}/>`)}
      ${kind === 'all' && accounts.length > 3 && html`<a class="more lnk" href=${'#/explore?q=' + enc(q) + '&tab=people'}>Show all people</a>`}</div>`}
    ${kind !== 'people' && (posts.length ? html`<${VList} items=${posts} keyOf=${(p) => p.key + '/' + p.id} label="Search results" row=${(p) => html`<${Post} post=${p}/>`}/>` : !showPeople && html`<${Empty} title=${'No results for “' + q + '”'} sub="Only posts and accounts your node has seen are searchable."/>`)}
    ${kind === 'people' && !accounts.length && html`<${Empty} title="No accounts found"/>`}`;
}

function Directory() {
  const d = useTool('directory', { limit: 100 }, ['directory']);
  const items = d.data?.accounts || [];
  if (d.loading) return html`<${Loading}/>`;
  return items.length ? html`<${VList} items=${items} keyOf=${(p) => p.key} estimate=${84} label="Directory" row=${(p) => html`<${Account} p=${p}/>`}/>` : html`<${Empty} title="Directory is empty"/>`;
}
