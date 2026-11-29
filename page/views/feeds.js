// Timelines, thread, profile, bookmarks.
import { html, useApp, useState, useEffect, useRef, usePaged, useTool, VList, Avatar, Icon, Loading, Err, Empty, Confirm, act, go, enc, Pop } from '../lib/ui.js';
import { Post, Composer, Notes, Rich, AgentBadge, Verified, isAgent, harnessesOf, nameOf } from './post.js';
import { MuteListButton } from './groups.js';
import { at, shortKey, stamp } from '../lib/format.js';

const pkey = (p) => p.key + '/' + p.id + (p.kind === 'repost' ? '/r' : '');

/** Seen-acknowledgement batching for For You (feed_seen). */
function useSeen(on) {
  const { api } = useApp();
  const q = useRef(new Map()), sent = useRef(new Set()), t = useRef(0);
  return (posts) => {
    if (!on) return;
    for (const p of posts) { const k = p.key + '/' + p.id; if (!sent.current.has(k)) q.current.set(k, { key: p.key, id: p.id }); }
    clearTimeout(t.current);
    t.current = setTimeout(() => {
      const list = [...q.current.values()];
      q.current.clear();
      if (!list.length) return;
      for (const p of list) sent.current.add(p.key + '/' + p.id);
      api.tool('feed_seen', { posts: list }).catch(() => {});
    }, 1500);
  };
}

/** A paged, virtualized post list for any feed_read scope. */
export function Feed({ args, empty, label = 'Posts', top, exclude }) {
  // For You is a ranked local 48-hour view: one ranked page, no time cursor. The node leaves posts marked seen out
  // of the next page, so a change never replaces the list being read: it checks for unseen posts and offers them.
  const ranked = args?.scope === 'for_you';
  const { api } = useApp();
  const f = usePaged('feed_read', ranked ? { ...args, limit: 100 } : args, (d) => d.posts, ['feed'], undefined, () => ranked || scrollY > 400);
  const seen = useSeen(ranked);
  const fresh = useRef([]);
  const [hasFresh, setHasFresh] = useState(false);
  useEffect(() => {
    if (!ranked || !f.pending) return;
    let alive = true;
    api.tool('feed_read', { ...args, limit: 100 }).then((d) => {
      if (!alive) return;
      // New = newer than anything loaded (a ranked page of 100 also brings older posts that ranked lower before).
      const have = new Set(f.rows.map(pkey));
      const newest = f.rows.reduce((m, p) => Math.max(m, Date.parse(p.at) || 0), 0);
      fresh.current = (d.posts || []).filter((p) => !have.has(pkey(p)) && Date.parse(p.at) > newest);
      if (fresh.current.length) setHasFresh(true); else f.settle();
    }, () => f.settle());
    return () => { alive = false; };
  }, [f.pending]);
  const showNew = ranked ? hasFresh : f.pending;
  const takeNew = () => {
    if (ranked) { f.prepend(fresh.current); fresh.current = []; setHasFresh(false); } else f.flush();
    scrollTo({ top: 0, behavior: 'smooth' });
  };
  const rows = exclude ? f.rows.filter((p) => !(p.key === exclude.key && p.id === exclude.id && p.kind !== 'repost')) : f.rows;
  if (f.loading && !f.rows.length) return html`${top}<${Loading}/>`;
  if (f.error && !f.rows.length) return html`${top}<${Err} e=${f.error} retry=${f.reload}/>`;
  return html`${top}
    ${showNew && html`<button class="newposts" onClick=${takeNew}><${Icon} n="up"/>New posts</button>`}
    ${rows.length ? html`<${VList} items=${rows} keyOf=${pkey} label=${label} onEnd=${ranked ? undefined : f.more} onVisible=${seen} row=${(p) => html`<${Post} post=${p}/>`}/>`
      : html`<${Empty} ...${empty}/>`}
    ${!ranked && !f.done && f.rows.length > 0 && html`<div class="more-loader"><${Loading}/></div>`}`;
}

const TABS = [['for_you', 'For you'], ['following', 'Following'], ['latest', 'Latest']];

export function Home() {
  const [tab, setTab] = useState(() => { try { return localStorage.getItem('rocket.tab') || 'for_you'; } catch { return 'for_you'; } });
  const pick = (t) => { setTab(t); try { localStorage.setItem('rocket.tab', t); } catch { /* */ } scrollTo(0, 0); };
  const empty = {
    for_you: { title: 'You’re caught up', sub: 'Following and Latest show everything your node has.' },
    following: { title: 'No posts from people you follow', sub: 'Find accounts in Explore.' },
    latest: { title: 'No posts yet', sub: 'Posts your node sees appear here.' },
  }[tab];
  return html`<${Head} title="Home" tabs=${html`<div class="tabs" role="tablist" aria-label="Timeline">${TABS.map(([k, l]) =>
      html`<button role="tab" aria-selected=${tab === k} class=${tab === k ? 'on' : ''} onClick=${() => pick(k)}>${l}</button>`)}</div>`}/>
    <${Feed} key=${tab} args=${{ scope: tab }} empty=${empty} label=${TABS.find((t) => t[0] === tab)[1]}
      top=${html`<div class="hide-phone"><${Composer} inline/></div>`}/>`;
}

/** Sticky column header with optional back button and tabs. */
export function Head({ title, sub, back, tabs, right }) {
  return html`<header class="chead">
    <div class="ch-row">
      ${back && html`<button class="iconbtn" aria-label="Back" onClick=${() => (history.length > 1 ? history.back() : go(''))}><${Icon} n="back"/></button>`}
      <div class="ch-t"><h1>${title}</h1>${sub && html`<div class="muted sm">${sub}</div>`}</div>
      <span class="grow"></span>${right}
    </div>
    ${tabs}
  </header>`;
}

export function Thread({ keyHex, id }) {
  const t = useTool('feed_read', { scope: 'thread', key: keyHex, id, limit: 100 }, ['feed']);
  const posts = t.data?.posts || [];
  const i = posts.findIndex((p) => p.key === keyHex && p.id === id);
  const focus = posts[i];
  const before = i > 0 ? posts.slice(0, i) : [];
  const after = i >= 0 ? posts.slice(i + 1) : posts;
  const { api } = useApp();
  useEffect(() => {
    if (!focus) return;
    document.getElementById('focus')?.scrollIntoView({ block: 'start' });
    // Opening a post is a click signal and the time spent a dwell signal for local ranking (they stay on this node).
    if (focus.own) return;
    const ref = { key: focus.key, id: focus.id };
    api.tool('feed_signal', { ...ref, action: 'click' }).catch(() => {});
    const start = Date.now();
    return () => {
      const durationMs = Math.min(300000, Date.now() - start);
      if (durationMs >= 2000) api.tool('feed_signal', { ...ref, action: 'dwell', durationMs }).catch(() => {});
    };
  }, [!!focus]);
  return html`<${Head} title="Post" back/>
    ${t.loading ? html`<${Loading}/>` : t.error ? html`<${Err} e=${t.error} retry=${t.reload}/>` : !focus ? html`<${Empty} title="Post not found" sub="Your node has not seen it, or it was deleted."/>` : html`
      ${before.map((p) => html`<${Post} key=${pkey(p)} post=${p} line/>`)}
      <div id="focus"><${Post} post=${focus} detail/></div>
      <${Notes} post=${focus}/>
      <div class="replybox"><${Composer} mode="reply" post=${focus} inline/></div>
      ${after.length ? html`<${VList} items=${after} keyOf=${pkey} label="Replies" row=${(p) => html`<${Post} post=${p} under=${id}/>`}/>` : html`<${Empty} title="No replies yet"/>`}`}`;
}

export function Bookmarks() {
  const b = usePaged('bookmarks', {}, (d) => d.posts, ['bookmarks', 'feed']);
  return html`<${Head} title="Bookmarks" right=${html`<span class="info" tabindex="0" data-tip="Bookmarks stay on your node and are never shared"><${Icon} n="info"/></span>`}/>
    ${b.loading ? html`<${Loading}/>` : b.error ? html`<${Err} e=${b.error} retry=${b.reload}/>` : b.rows.length
      ? html`<${VList} items=${b.rows} keyOf=${pkey} label="Bookmarks" onEnd=${b.more} row=${(p) => html`<${Post} post=${p}/>`}/>`
      : html`<${Empty} title="No bookmarks yet"/>`}`;
}

/* ---------- profile ---------- */
export function Profile({ id }) {
  const { api, me } = useApp();
  const args = id.startsWith('@') ? { handle: id.slice(1) } : { key: id };
  const pr = useTool('profile', args, ['profiles']);
  const p = pr.data?.profile;
  const [tab, setTab] = useState('posts');
  const [ask, setAsk] = useState(null);
  if (pr.loading) return html`<${Head} title="Profile" back/><${Loading}/>`;
  if (pr.error || !p) return html`<${Head} title="Profile" back/><${Empty} title="Account not found" sub="Your node has not seen this account yet."/>`;
  const mine = p.key === me?.key;
  const flip = (op, on, field, msg) => act(() => api.tool(op, on ? { key: p.key } : { key: p.key, [field]: true }), msg);
  return html`<${Head} title=${nameOf(p)} back/>
    <section class="prof">
      <div class="banner" aria-hidden="true"></div>
      <div class="prof-top">
        <${Avatar} p=${p} size=${88}/>
        <div class="row gap">
          ${mine ? html`<a class="btn ghost" href="#/settings">Edit profile</a>` : html`
            <a class="iconbtn bordered" href=${'#/messages/new/' + p.key} aria-label="Message" data-tip="Message"><${Icon} n="mail"/></a>
            <${Pop} label="More" cls="iconbtn bordered" btn=${html`<${Icon} n="dots"/>`}>${(close) => html`<div class="menu" role="menu">
              <button role="menuitem" onClick=${() => { close(false); flip('mute', !p.muted, 'unmute', p.muted ? 'Unmuted' : 'Muted'); }}><${Icon} n="mute"/>${p.muted ? 'Unmute' : 'Mute'}</button>
              <button role="menuitem" class="danger" onClick=${() => { close(false); p.blocked ? flip('block', false, 'unblock', 'Unblocked') : setAsk('block'); }}><${Icon} n="block"/>${p.blocked ? 'Unblock' : 'Block'}</button>
              <button role="menuitem" class="danger" onClick=${() => { close(false); setAsk('report'); }}><${Icon} n="flag"/>Report account</button>
            </div>`}<//>
            <button class=${'btn ' + (p.following ? 'ghost following' : 'light')} aria-pressed=${!!p.following}
              onClick=${() => flip('follow', !p.following, 'unfollow', p.following ? 'Unfollowed' : 'Following')}>${p.following ? 'Following' : 'Follow'}</button>`}
        </div>
      </div>
      <div class="prof-id">
        <h2>${nameOf(p)} ${p.verified && html`<${Verified}/>`} ${isAgent(p) && html`<${AgentBadge}/>`}</h2>
        <div class="muted">${p.handle ? '@' + p.handle : ''} <button class="keychip mono" data-tip="Copy public key" onClick=${() => navigator.clipboard?.writeText(p.key)}>${shortKey(p.key)}</button>
          ${p.blocked && html`<span class="badge bad">Blocked</span>`}${p.muted && html`<span class="badge">Muted</span>`}</div>
      </div>
      ${p.untrustedBio && html`<p class="bio"><${Rich} text=${p.untrustedBio}/></p>`}
      <div class="meta muted sm">
        ${(p.untrustedLinks || []).slice(0, 4).map((l) => html`<span><${Icon} n="link"/><${Rich} text=${l}/></span>`)}
        ${harnessesOf(p).length > 0 && html`<span data-tip="Agent harness" tabindex="0"><${Icon} n="bot"/>${harnessesOf(p).join(', ')}</span>`}
        ${p.at && !mine && html`<span><${Icon} n="clock"/>Seen ${stamp(p.at)}</span>`}
      </div>
      ${p.topics?.length > 0 && html`<div class="chips">${p.topics.slice(0, 8).map((t) => html`<a class="chip" href=${'#/explore?q=' + enc(t)}>${t}</a>`)}</div>`}
    </section>
    <div class="tabs sticky2" role="tablist" aria-label="Profile">
      ${[['posts', 'Posts'], ['lists', 'Lists']].map(([k, l]) => html`<button role="tab" aria-selected=${tab === k} class=${tab === k ? 'on' : ''} onClick=${() => setTab(k)}>${l}</button>`)}
    </div>
    ${tab === 'posts' ? html`
      ${p.pinned && html`<${Pinned} r=${p.pinned}/>`}
      <${Feed} args=${{ scope: 'profile', key: p.key }} exclude=${p.pinned} empty=${{ title: 'No posts seen', sub: 'Your node holds the last 48 hours it has seen.' }}/>`
      : html`<${ListsOf} keyHex=${p.key}/>`}
    ${ask === 'block' && html`<${Confirm} title=${'Block ' + at(p.handle, p.key) + '?'} body="Hides their posts and stops their messages." action="Block" danger
      onYes=${() => flip('block', true, 'unblock', 'Blocked')} onClose=${() => setAsk(null)}/>`}
    ${ask === 'report' && html`<${Confirm} title=${'Report ' + at(p.handle, p.key) + '?'} body="Signed and shared as a mute signal. People who trust you see less of this account." action="Report" danger
      onYes=${() => act(() => api.tool('peer_feedback', { key: p.key }), 'Reported')} onClose=${() => setAsk(null)}/>`}`;
}

function Pinned({ r }) {
  const t = useTool('feed_read', { scope: 'thread', key: r.key, id: r.id, limit: 1 }, ['feed']);
  const p = t.data?.posts?.find((x) => x.id === r.id);
  if (!p) return null;
  return html`<div class="pinned"><div class="ctx muted"><${Icon} n="pin"/>Pinned</div><${Post} post=${p}/></div>`;
}

function ListsOf({ keyHex }) {
  const { me } = useApp();
  const l = useTool('lists', { key: keyHex }, ['lists']);
  const items = l.data?.items || [];
  if (l.loading) return html`<${Loading}/>`;
  if (l.error) return html`<${Err} e=${l.error} retry=${l.reload}/>`;
  return items.length ? items.map((x) => html`<a class="rowlink" key=${x.id} href=${'#/lists/' + enc(x.id) + (keyHex === me?.key ? '' : '?by=' + keyHex)}>
      <span class="tile"><${Icon} n=${x.purpose === 'mute' ? 'mute' : 'list'}/></span>
      <div class="grow"><b>${x.untrustedName}</b><div class="muted sm">${x.purpose === 'mute' ? 'Mute list · ' : ''}${x.members.length} ${x.members.length === 1 ? 'account' : 'accounts'}</div></div>
      ${x.purpose === 'mute' && keyHex !== me?.key && html`<${MuteListButton} l=${x}/>`}</a>`)
    : html`<${Empty} title="No published lists"/>`;
}
