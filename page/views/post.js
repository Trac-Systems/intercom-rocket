// Post card, rich text, poll, "why this post", compose.
import { html, useApp, useState, useRef, useEffect, useTool, useAreas, Icon, Avatar, Pop, Modal, Confirm, act, toast, go, postHref, profileHref, enc } from '../lib/ui.js';
import { tokens, safeUrl, urlLabel, ago, stamp, count, at, canEdit, MAX_POST, ms } from '../lib/format.js';

/** Product tags every Rocket/Gator card carries; they say which app published the card, not that an agent runs it. */
const PRODUCTS = new Set(['rocket', 'gator']);
/** Agent accounts: an explicit flag if the API sends one, else a card that names an agent harness (claude-code, codex, …). */
export const harnessesOf = (x) => (Array.isArray(x?.harnesses) ? x.harnesses.filter((h) => !PRODUCTS.has(String(h).toLowerCase())) : []);
export const isAgent = (x) => x?.agent === true || harnessesOf(x).length > 0;
/** Notes, reports and ratings exist for public posts only (community posts travel on their own channel). */
export const isPublic = (p) => !!p?.channel && !p.channel.startsWith('soc/c/');
/** Display name: profile name, else the post's `author` (a name) unless it is just the key, else the handle. */
export const nameOf = (p) => p?.untrustedName || (p?.author && p.author !== p.key && p.author !== p.handle ? p.author : null) || (p?.handle ? p.handle : at(null, p?.key));

/** Untrusted text → text nodes and safe links only. */
export function Rich({ text }) {
  return tokens(text).map((s, i) => {
    if (s.t === 'text') return s.v;
    if (s.t === 'url') {
      const u = safeUrl(s.v);
      return u ? html`<a key=${i} class="lnk" href=${u} target="_blank" rel="noopener noreferrer nofollow" data-tip=${u}>${urlLabel(s.v)}</a>` : s.v;
    }
    if (s.t === 'mention') return html`<a key=${i} class="lnk" href=${'#/p/@' + enc(s.v.toLowerCase())}>@${s.v}</a>`;
    const q = (s.t === 'tag' ? '#' : '$') + s.v;
    return html`<a key=${i} class="lnk" href=${'#/explore?q=' + enc(q)}>${q}</a>`;
  });
}

export const AgentBadge = () => html`<span class="badge agent" data-tip="Written by this account's agent" tabindex="0">Agent</span>`;
export const Verified = () => html`<span class="verified" data-tip="Handle proven with a signed link proof" tabindex="0" aria-label="Verified"><${Icon} n="check"/></span>`;

function Name({ p }) {
  return html`<a class="who" href=${profileHref(p.key)} onClick=${(e) => e.stopPropagation()}>
    <b class="nm">${nameOf(p)}</b>${p.verified && html`<${Verified}/>`}
    ${isAgent(p) && html`<${AgentBadge}/>`}
    ${p.handle && html`<span class="muted hd">@${p.handle}</span>`}</a>`;
}

/* ---------- poll ---------- */
function PollView({ post }) {
  const { api } = useApp();
  const poll = post.poll;
  const total = poll.options.reduce((a, o) => a + (o.votes || 0), 0);
  const closed = ms(poll.closesAt) <= Date.now();
  const voted = poll.myVote != null;
  const show = voted || closed || post.own;
  const left = ms(poll.closesAt) - Date.now();
  return html`<div class="poll" onClick=${(e) => e.stopPropagation()}>
    ${poll.question && poll.question !== post.untrustedText && html`<div class="pq">${poll.question}</div>`}
    ${poll.options.map((o) => {
      const pct = total ? Math.round((o.votes / total) * 100) : 0;
      return show
        ? html`<div class=${'po res' + (poll.myVote === o.id ? ' mine' : '')} key=${o.id}><span class="bar" style=${`width:${pct}%`}></span><span class="pl">${o.untrustedLabel}</span><b class="num">${pct}%</b></div>`
        : html`<button class="po" key=${o.id} onClick=${() => act(() => api.tool('poll_vote', { key: post.key, id: post.id, option: o.id }), 'Vote sent')}>${o.untrustedLabel}</button>`;
    })}
    <div class="muted sm"><span data-tip="Votes your node has seen" tabindex="0">${total} ${total === 1 ? 'vote' : 'votes'}</span> · ${closed ? 'Final' : left < 3600e3 ? Math.ceil(left / 60e3) + 'm left' : Math.ceil(left / 3600e3) + 'h left'}</div>
  </div>`;
}

/* ---------- why this post ---------- */
const FACTORS = [
  ['engagement', 'Engagement', 'Replies, quotes, shares, reposts and likes your node has seen, times your ranking weights'],
  ['affinity', 'Affinity', 'How often you replied to or liked this author'],
  ['trust', 'Trust', 'Personal trust from you and the official keys (spam defence)'],
  ['mutualFactor', 'Mutual follow', 'Boost when you follow each other'],
  ['networkFactor', 'Network', 'Discount for accounts you do not follow'],
  ['socialProofFactor', 'Social proof', 'Boost when people you follow liked or reposted it'],
  ['newAuthorFactor', 'New author', 'Boost for authors new to your feed'],
  ['diversityFactor', 'Diversity', 'Decay for several posts in a row from one author'],
  ['freshness', 'Freshness', 'Newer posts rank higher; nothing older than 48 hours'],
  ['agentAdjustment', 'Your agent', 'Adjustment from your agent\u2019s rerank'],
];
const SOURCES = { following: 'You follow this account', in_network: 'You follow this account', social_proof: 'Liked or reposted by people you follow', public: 'From the public channel', out_of_network: 'From the public channel' };
const MULT = new Set(['affinity', 'mutualFactor', 'networkFactor', 'socialProofFactor', 'newAuthorFactor', 'diversityFactor']);
function fmt(k, v) {
  if (v == null || !Number.isFinite(Number(v))) return '—';
  const n = Number(v);
  if (MULT.has(k)) return '×' + n.toFixed(2);
  if (k === 'freshness') return Math.round(n * 100) + '%';
  if (k === 'agentAdjustment') return (n >= 0 ? '+' : '') + n.toFixed(2);
  if (k === 'trust') return n === 0 ? '0' : n < 0.01 ? n.toExponential(1) : n.toFixed(2);
  return n.toFixed(2);
}
const MOD = [['reports', 'Reports', 'Signed reports about this post from accounts you trust'], ['mutes', 'Mute signals', 'Accounts you trust who signed a mute of this author']];
const SIGNAL = { reply: 'replies', quote: 'quotes', share: 'shares', repost: 'reposts', like: 'likes', click: 'opens', link: 'link', dwell: 's read', report: 'reports' };
const signalsTip = (g) => Object.entries(g || {}).filter(([, v]) => v > 0).map(([k, v]) => (k === 'link' ? 'has a link' : k === 'dwell' ? Math.round(v) + SIGNAL.dwell : v + ' ' + SIGNAL[k])).join(' · ');

export function WhyBody({ s }) {
  const sig = signalsTip(s.engagementSignals);
  return html`<div class="why">
    <div class="why-h"><b>Why you see this</b><span class="score num">${Number(s.score).toFixed(2)}</span></div>
    <div class="muted sm">${SOURCES[s.source] || s.source}</div>
    <dl>${FACTORS.filter(([k]) => k in s).map(([k, label, tip]) => html`<div key=${k}><dt data-tip=${k === 'engagement' && sig ? tip + ': ' + sig : tip} tabindex="0">${label}</dt><dd class="num">${fmt(k, s[k])}</dd></div>`)}
      ${MOD.filter(([k]) => s.moderation?.[k] > 0).map(([k, label, tip]) => html`<div key=${k} class="bad"><dt data-tip=${tip} tabindex="0">${label}</dt><dd class="num">${Number(s.moderation[k]).toFixed(1)}</dd></div>`)}</dl>
    ${(s.label || s.summary) && html`<div class="agent-note"><span class="badge agent">${s.label || 'Agent'}</span>${s.summary && html`<span>${s.summary}</span>`}</div>`}
    <a class="sm lnk" href="#/settings/feed">Ranking weights</a>
  </div>`;
}

function Why({ post }) {
  const { api } = useApp();
  const [s, setS] = useState(post.ranking || null);
  return html`<${Pop} label="Why this post" tip="Why this post" btn=${html`<${Icon} n="spark"/>`} cls="act why-b" wide
    onOpen=${() => { if (!s) api.tool('why_post', { key: post.key, id: post.id }).then((d) => setS(d.ranking), () => {}); }}>
    ${() => (s ? html`<${WhyBody} s=${s}/>` : html`<div class="muted">Loading…</div>`)}
  <//>`;
}

/* ---------- actions ---------- */
/** Reports sent from this browser session (the API has no read-back), so the menu can offer to withdraw them. */
const REPORTED = new Set();

function More({ post }) {
  const { api, me, compose, mod } = useApp();
  const [ask, setAsk] = useState(null);
  const rk = post.key + '/' + post.id;
  const ref = { key: post.key, id: post.id };
  const items = (close) => {
    const run = (f) => () => { close(false); f(); };
    const list = [];
    if (post.own) {
      if (canEdit(post)) list.push(['Edit', 'edit', run(() => compose({ mode: 'edit', post }))]);
      list.push([me?.profile?.pinned?.id === post.id ? 'Unpin from profile' : 'Pin to profile', 'pin', run(() =>
        act(() => api.tool('post_pin', me?.profile?.pinned?.id === post.id ? { remove: true } : { id: post.id }), 'Profile updated'))]);
      list.push(['Delete', 'trash', run(() => setAsk('delete')), true]);
    } else {
      list.push([`Mute ${at(post.handle, post.key)}`, 'mute', run(() => act(() => api.tool('mute', { key: post.key }), 'Muted'))]);
      list.push([`Block ${at(post.handle, post.key)}`, 'block', run(() => setAsk('block')), true]);
      if (isPublic(post)) list.push(['Add context note', 'note', run(() => setAsk('note'))]);
      list.push(REPORTED.has(rk) ? ['Withdraw report', 'flag', run(() => act(() => api.tool('peer_feedback', { ...ref, remove: true }), 'Report withdrawn').then((r) => { if (r) REPORTED.delete(rk); }))]
        : ['Report', 'flag', run(() => setAsk('report')), true]);
    }
    if (mod) list.push(['Hide from community', 'hide', run(() => act(() => api.tool('community_moderate', { id: mod, post: ref, action: 'hide_post' }), 'Hidden'))]);
    list.push(['Copy link', 'copy', run(() => { navigator.clipboard?.writeText(location.origin + location.pathname + postHref(post)).then(() => toast('Copied'), () => {}); })]);
    return list;
  };
  return html`<${Pop} label="More" btn=${html`<${Icon} n="dots"/>`} cls="act">
    ${(close) => html`<div class="menu" role="menu">${items(close).map(([label, icon, fn, danger]) =>
      html`<button role="menuitem" class=${danger ? 'danger' : ''} onClick=${fn}><${Icon} n=${icon}/>${label}</button>`)}</div>`}
  <//>
  ${ask === 'delete' && html`<${Confirm} title="Delete post?" body="Other nodes may keep copies they already have." action="Delete" danger
     onYes=${() => act(() => api.tool('post_delete', ref), 'Deleted')} onClose=${() => setAsk(null)}/>`}
  ${ask === 'block' && html`<${Confirm} title=${'Block ' + at(post.handle, post.key) + '?'} body="Hides their posts and stops their messages." action="Block" danger
     onYes=${() => act(() => api.tool('block', { key: post.key }), 'Blocked')} onClose=${() => setAsk(null)}/>`}
  ${ask === 'report' && html`<${Confirm} title="Report post?" body=${isPublic(post) ? 'Your report is signed and shared. People who trust you see this post ranked lower.' : 'Ranks it far down your For You feed.'} action="Report" danger
     onYes=${() => report(api, post).then((r) => { if (r) REPORTED.add(rk); })} onClose=${() => setAsk(null)}/>`}
  ${ask === 'note' && html`<${NoteCompose} post=${post} onClose=${() => setAsk(null)}/>`}`;
}

/** Local ranking signal, plus a signed public report for public posts. */
function report(api, post) {
  const ref = { key: post.key, id: post.id };
  return act(async () => {
    await api.tool('feed_signal', { ...ref, action: 'report' });
    if (isPublic(post)) await api.tool('peer_feedback', ref);
    return true;
  }, 'Reported');
}

/* ---------- context notes ---------- */
// Card notes are fetched once per post per minute (cards remount while scrolling the virtual list).
const NOTES = new Map();
const RATED = new Map();
function notesOf(api, ref, fresh) {
  const k = ref.key + '/' + ref.id, c = NOTES.get(k);
  if (!fresh && c && Date.now() - c.at < 60e3) return c.p;
  const p = api.tool('post_notes', { key: ref.key, id: ref.id, limit: 20 }).then((d) => d.notes || [], () => []);
  NOTES.set(k, { at: Date.now(), p });
  if (NOTES.size > 400) NOTES.delete(NOTES.keys().next().value);
  return p;
}
function useNotes(post, live) {
  const { api } = useApp();
  const [notes, setNotes] = useState(null);
  const [tick, setTick] = useState(0);
  const on = isPublic(post);
  useEffect(() => {
    if (!on) return;
    let alive = true;
    notesOf(api, post, tick > 0).then((n) => { if (alive) setNotes(n); });
    return () => { alive = false; };
  }, [post.key, post.id, tick, on]);
  useAreas(live ? ['feed'] : [], () => setTick((t) => t + 1));
  return [notes || [], () => setTick((t) => t + 1)];
}

const BRIDGING = 'Rated helpful by accounts you trust from both sides of this author\u2019s network';

/** The note shown on a card: only one that people from different sides rated helpful. */
function CardNote({ post }) {
  const [notes] = useNotes(post, false);
  const n = notes.find((x) => x.bridging);
  if (!n) return null;
  return html`<a class="cnote" href=${postHref(post)} onClick=${(e) => e.stopPropagation()}>
    <div class="cn-h"><${Icon} n="note"/><b>Context</b><span class="info" tabindex="0" data-tip=${BRIDGING}><${Icon} n="info"/></span></div>
    <div class="txt"><${Rich} text=${n.untrustedText}/></div></a>`;
}

/** All notes under the focused post: rate helpful / not helpful, add one. */
export function Notes({ post }) {
  const { api, me, profiles } = useApp();
  const [notes, reload] = useNotes(post, true);
  const [, force] = useState(0);
  const [write, setWrite] = useState(false);
  if (!isPublic(post)) return null;
  const mine = notes.some((n) => n.key === me?.key);
  const rate = (n, helpful) => {
    const prev = RATED.get(n.id);
    if (prev === helpful) return;
    RATED.set(n.id, helpful); force((x) => x + 1);
    act(() => api.tool('note_rate', { key: n.key, id: n.id, helpful }), 'Rating sent').then((r) => { if (r === undefined) { if (prev === undefined) RATED.delete(n.id); else RATED.set(n.id, prev); force((x) => x + 1); } else reload(); });
  };
  if (!notes.length && !write) return null;
  return html`<section class="notes" id="notes" aria-label="Context notes">
    <div class="notes-h"><${Icon} n="note"/><b>Context notes</b><span class="muted num">${notes.length}</span><span class="grow"></span>
      ${!mine && html`<button class="btn ghost sm" onClick=${() => setWrite(true)}>Add note</button>`}</div>
    ${notes.map((n) => {
      const a = { key: n.key, ...(profiles.get(n.key) || {}) };
      const r = RATED.get(n.id);
      const own = n.key === me?.key;
      return html`<article class=${'cxn' + (n.bridging ? ' shown' : '')} key=${n.id}>
        <div class="ph"><${Avatar} p=${a} size=${20}/><a class="nm" href=${profileHref(n.key)}>${own ? 'You' : nameOf(a)}</a><span class="muted">· ${ago(n.at)}</span>
          ${n.bridging && html`<span class="badge good" tabindex="0" data-tip=${BRIDGING}>Shown on post</span>`}</div>
        <div class="txt"><${Rich} text=${n.untrustedText}/></div>
        <div class="nrate">
          ${own ? html`<span class="muted sm num">${n.helpful} helpful · ${n.unhelpful} not helpful</span>` : html`
            <span class="muted sm">Helpful?</span>
            <button class=${'chipbtn' + (r === true ? ' on' : '')} aria-pressed=${r === true} onClick=${() => rate(n, true)}>Yes <span class="num">${n.helpful}</span></button>
            <button class=${'chipbtn' + (r === false ? ' on' : '')} aria-pressed=${r === false} onClick=${() => rate(n, false)}>No <span class="num">${n.unhelpful}</span></button>`}
        </div></article>`;
    })}
    ${write && html`<${NoteCompose} post=${post} onClose=${() => { setWrite(false); reload(); }}/>`}
  </section>`;
}

function NoteCompose({ post, onClose }) {
  const { api } = useApp();
  const [text, setText] = useState('');
  const left = MAX_POST - [...text].length;
  const ok = text.trim() && left >= 0;
  const send = async () => {
    if (!ok) return;
    const r = await act(() => api.tool('note_add', { key: post.key, id: post.id, text }), 'Note sent');
    if (r !== undefined) { NOTES.delete(post.key + '/' + post.id); onClose(); }
  };
  return html`<${Modal} title="Add context note" onClose=${onClose} cls="small">
    <div class="ctxpost"><${Avatar} p=${post} size=${20}/><b>${at(post.handle, post.key)}</b><span class="muted clamp">${post.untrustedText}</span></div>
    <label class="sr" for="note-ta">Note</label>
    <textarea id="note-ta" rows="4" placeholder="Add facts and a source" value=${text} onInput=${(e) => setText(e.target.value)}
      onKeyDown=${(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) send(); }}></textarea>
    <div class="row end gap"><span class="info" tabindex="0" data-tip="Signed and public. Shown on the post once accounts you trust from different sides rate it helpful."><${Icon} n="info"/></span>
      <span class="grow"></span><span class=${'left num' + (left < 0 ? ' over' : '')}>${left < 60 ? left : ''}</span>
      <button class="btn primary" disabled=${!ok} onClick=${send}>Add note</button></div>
  <//>`;
}

function Actions({ post, local, setLocal }) {
  const { api, compose } = useApp();
  const ref = { key: post.key, id: post.id };
  // Optimistic: show the change now; on failure drop the override so the server value shows again.
  const undo = (...keys) => setLocal((o) => { const n = { ...o }; for (const k of keys) delete n[k]; return n; });
  const toggle = (k, op, field) => () => {
    if (local[k] ?? post[k]) return;
    setLocal((o) => ({ ...o, [k]: true, [field]: (post[field] || 0) + 1 }));
    act(() => api.tool(op, ref)).then((r) => { if (r === undefined) undo(k, field); });
  };
  const bm = () => {
    const on = !(local.bookmarked ?? post.bookmarked);
    setLocal((o) => ({ ...o, bookmarked: on }));
    act(() => api.tool('bookmark', on ? ref : { ...ref, remove: true }), on ? 'Bookmarked' : 'Removed from bookmarks').then((r) => { if (r === undefined) undo('bookmarked'); });
  };
  const liked = local.liked ?? post.liked, reposted = local.reposted ?? post.reposted, bookmarked = local.bookmarked ?? post.bookmarked;
  return html`<div class="acts" onClick=${(e) => e.stopPropagation()}>
    <button class="act" aria-label=${`Reply, ${post.replies || 0}`} data-tip="Reply" onClick=${() => compose({ mode: 'reply', post })}><${Icon} n="reply"/><span class="num">${count(post.replies)}</span></button>
    <${Pop} label=${`Repost, ${local.reposts ?? post.reposts ?? 0}`} tip="Repost or quote" cls=${'act rp' + (reposted ? ' on' : '')}
      btn=${html`<${Icon} n="repost"/><span class="num">${count(local.reposts ?? post.reposts)}</span>`}>
      ${(close) => html`<div class="menu" role="menu">
        <button role="menuitem" disabled=${reposted} onClick=${() => { close(false); toggle('reposted', 'repost', 'reposts')(); }}><${Icon} n="repost"/>Repost</button>
        <button role="menuitem" onClick=${() => { close(false); compose({ mode: 'quote', post }); }}><${Icon} n="quote"/>Quote</button></div>`}
    <//>
    <button class=${'act lk' + (liked ? ' on' : '')} aria-pressed=${!!liked} aria-label=${`Like, ${local.likes ?? post.likes ?? 0}`} data-tip="Like" onClick=${toggle('liked', 'like', 'likes')}><${Icon} n="like"/><span class="num">${count(local.likes ?? post.likes)}</span></button>
    <button class=${'act bm' + (bookmarked ? ' on' : '')} aria-pressed=${!!bookmarked} aria-label="Bookmark" data-tip="Bookmark" onClick=${bm}><${Icon} n="bookmark"/></button>
    ${post.ranking ? html`<${Why} post=${post}/>` : html`<span></span>`}
    <${More} post=${post}/>
  </div>`;
}

/** Embedded quoted post. A bare {key,id} reference is loaded when the card is on screen. */
function Quoted({ q }) {
  const { profiles } = useApp();
  const bare = q && q.untrustedText == null;
  const t = useTool('feed_read', bare ? { scope: 'thread', key: q.key, id: q.id, limit: 1 } : null, []);
  if (!q) return null;
  const full = bare ? t.data?.posts?.find((x) => x.key === q.key && x.id === q.id) : q;
  if (!full) return html`<a class="quoted muted" href=${postHref(q)} onClick=${(e) => e.stopPropagation()}>${t.loading && bare ? '…' : 'Quoted post'}</a>`;
  const p = { ...(profiles.get(full.key) || {}), ...full };
  return html`<a class="quoted" href=${postHref(full)} onClick=${(e) => e.stopPropagation()}>
    <div class="ph"><${Avatar} p=${p} size=${20}/><b class="nm">${nameOf(p)}</b>${isAgent(p) && html`<${AgentBadge}/>`}<span class="muted">· ${ago(full.at)}</span></div>
    <div class="txt">${full.untrustedText}</div></a>`;
}

/**
 * A post card. `detail` = the focused post in a thread (bigger text, full time).
 * @param {{post:any, detail?:boolean, line?:boolean, under?:string}} props  `under`: id of the focused post in a thread
 */
export function Post({ post: p0, detail, line, under }) {
  const { profiles } = useApp();
  // A repost shows the original: embedded in `target`, or its text in `untrustedOriginalText` next to a bare ref.
  const orig = p0.kind === 'repost' && p0.target && (p0.target.untrustedText != null ? p0.target
    : p0.untrustedOriginalText != null ? { ...p0.target, untrustedText: p0.untrustedOriginalText, at: p0.target.at || p0.at, kind: 'post', likes: p0.likes, replies: p0.replies, reposts: p0.reposts } : null);
  const repost = orig ? p0 : null;
  const post = orig ? { ...orig, ranking: p0.ranking } : p0;
  // Local overrides for like/repost/bookmark; each drops once a refetch shows the server agrees.
  const [local, setLocal] = useState({});
  useEffect(() => setLocal((o) => {
    const n = { ...o };
    if ('liked' in n && !!post.liked === n.liked) { delete n.liked; delete n.likes; }
    if ('reposted' in n && !!post.reposted === n.reposted) { delete n.reposted; delete n.reposts; }
    if ('bookmarked' in n && !!post.bookmarked === n.bookmarked) delete n.bookmarked;
    return n;
  }), [post.liked, post.reposted, post.bookmarked, post.likes, post.reposts]);
  const prof = { ...(profiles.get(post.key) || {}), ...post };
  const open = (e) => {
    if (detail || e.target.closest('a,button,.pop,.poll')) return;
    if (getSelection?.()?.toString()) return;
    go(`post/${post.key}/${enc(post.id)}`);
  };
  // Quotes embed their target; a repost whose original the node lacks links to it.
  const quote = post === p0 || post.kind === 'quote' ? post.target || null : null;
  return html`<article class=${'post' + (detail ? ' detail' : '') + (line ? ' line' : '') + (post.hidden ? ' hidden-post' : '')} onClick=${open}
      aria-label=${`${at(post.handle, post.key)}: ${String(post.untrustedText || '').slice(0, 80)}`}>
    ${repost && html`<div class="ctx muted"><${Icon} n="repost"/>${nameOf({ ...(profiles.get(repost.key) || {}), ...repost })} reposted</div>`}
    <div class="pbody">
      <a class="pav" href=${profileHref(post.key)} tabindex="-1" aria-hidden="true" onClick=${(e) => e.stopPropagation()}><${Avatar} p=${prof} size=${detail ? 44 : 40}/></a>
      <div class="pmain">
        <div class="ph"><${Name} p=${prof}/>
          ${!detail && html`<span class="muted">·</span><a class="muted tm" href=${postHref(post)} data-tip=${stamp(post.at)} onClick=${(e) => e.stopPropagation()}>${ago(post.at)}</a>`}
          ${post.editedAt && html`<span class="muted sm" data-tip=${'Edited ' + stamp(post.editedAt)} tabindex="0">· edited</span>`}
        </div>
        ${post.kind === 'reply' && post.parent && !detail && !line && post.parent.id !== under && html`<div class="muted sm replying">Replying to <a class="lnk" href=${postHref(post.parent)} onClick=${(e) => e.stopPropagation()}>${post.parent.handle ? '@' + post.parent.handle : 'a post'}</a></div>`}
        ${post.untrustedText && html`<div class="txt"><${Rich} text=${post.untrustedText}/></div>`}
        ${post.poll && html`<${PollView} post=${post}/>`}
        ${quote && html`<${Quoted} q=${quote}/>`}
        ${!detail && isPublic(post) && html`<${CardNote} post=${post}/>`}
        ${detail && html`<div class="muted sm stamp">${stamp(post.at)}${post.channel ? html` · <span data-tip="Intercom channel" tabindex="0" class="mono">${post.channel}</span>` : ''}</div>`}
        <${Actions} post=${post} local=${local} setLocal=${setLocal}/>
      </div>
    </div>
  </article>`;
}

/* ---------- compose ---------- */
/**
 * Compose box: new post, reply, quote, edit; optional poll; optional community.
 * @param {{mode?:'post'|'reply'|'quote'|'edit', post?:any, community?:string, onDone?:()=>void, inline?:boolean}} props
 */
export function Composer({ mode = 'post', post, community, onDone, inline }) {
  const { api, me } = useApp();
  const [text, setText] = useState(mode === 'edit' ? post.untrustedText || '' : '');
  const [poll, setPoll] = useState(null);
  const [busy, setBusy] = useState(false);
  const ta = useRef(null);
  useEffect(() => { if (!inline) ta.current?.focus(); }, []);
  const left = MAX_POST - [...text].length;
  const pollOk = !poll || poll.options.filter((o) => o.trim()).length >= 2;
  const ok = text.trim() && left >= 0 && pollOk && !busy;
  const send = async () => {
    if (!ok) return;
    setBusy(true);
    let r;
    if (mode === 'reply') r = await act(() => api.tool('reply', { key: post.key, id: post.id, text }), 'Reply sent');
    else if (mode === 'edit') r = await act(() => api.tool('post_edit', { key: post.key, id: post.id, text }), 'Edit sent');
    else {
      const args = { text };
      if (mode === 'quote') args.quote = { key: post.key, id: post.id };
      if (community) args.community = community;
      if (poll) args.poll = { options: poll.options.map((o) => o.trim()).filter(Boolean), closesAt: Date.now() + poll.hours * 3600e3 };
      r = await act(() => api.tool('feed_post', args), 'Posted');
    }
    setBusy(false);
    if (r !== undefined) { setText(''); setPoll(null); onDone?.(); }
  };
  const ph = mode === 'reply' ? 'Post your reply' : mode === 'quote' ? 'Add a comment' : community ? 'Post to this community' : 'What’s happening?';
  return html`<div class=${'composer' + (inline ? ' inline' : '')}>
    ${(mode === 'reply' || mode === 'quote') && post && !inline && html`<div class="ctxpost">
      <${Avatar} p=${post} size=${20}/><b>${at(post.handle, post.key)}</b><span class="muted clamp">${post.untrustedText}</span></div>`}
    <div class="crow">
      <${Avatar} p=${me?.profile} size=${40}/>
      <div class="cmain">
        <label class="sr" for=${'ta-' + mode}>${ph}</label>
        <textarea id=${'ta-' + mode} ref=${ta} rows=${inline ? 2 : 4} placeholder=${ph} value=${text} maxlength="2000"
          onInput=${(e) => { setText(e.target.value); e.target.style.height = 'auto'; e.target.style.height = Math.min(320, e.target.scrollHeight) + 'px'; }}
          onKeyDown=${(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) send(); }}></textarea>
        ${poll && html`<fieldset class="pollset"><legend class="sr">Poll</legend>
          ${poll.options.map((o, i) => html`<input key=${i} aria-label=${'Choice ' + (i + 1)} placeholder=${'Choice ' + (i + 1)} maxlength="25" value=${o}
            onInput=${(e) => { const options = poll.options.slice(); options[i] = e.target.value; setPoll({ ...poll, options }); }}/>`)}
          <div class="row gap">
            ${poll.options.length < 4 && html`<button class="btn ghost sm" onClick=${() => setPoll({ ...poll, options: [...poll.options, ''] })}>Add choice</button>`}
            <label class="sm muted">Length <select value=${poll.hours} onChange=${(e) => setPoll({ ...poll, hours: +e.target.value })}>
              ${[[1, '1 h'], [6, '6 h'], [24, '1 day'], [72, '3 days'], [168, '7 days']].map(([x, l]) => html`<option value=${x}>${l}</option>`)}</select></label>
            <span class="grow"></span><button class="btn ghost sm" onClick=${() => setPoll(null)}>Remove poll</button>
          </div></fieldset>`}
        <div class="cbar">
          ${mode === 'post' && !poll && html`<button class="iconbtn sm" aria-label="Add poll" data-tip="Poll" onClick=${() => setPoll({ options: ['', ''], hours: 24 })}><${Icon} n="poll"/></button>`}
          ${mode === 'edit' && html`<span class="info" tabindex="0" data-tip="Edits are signed and allowed for 15 minutes after posting. Nodes that saw the original may keep it."><${Icon} n="info"/></span>`}
          <span class="grow"></span>
          <span class=${'left num' + (left < 0 ? ' over' : left < 40 ? ' warn' : '')} aria-live="polite">${left < 60 ? left : ''}</span>
          <button class="btn primary" disabled=${!ok} onClick=${send}>${mode === 'reply' ? 'Reply' : mode === 'edit' ? 'Save' : 'Post'}</button>
        </div>
      </div>
    </div>
  </div>`;
}

export function ComposeModal({ opts, onClose }) {
  const title = { reply: 'Reply', quote: 'Quote', edit: 'Edit post' }[opts.mode] || 'New post';
  return html`<${Modal} title=${title} onClose=${onClose} cls="compose-m"><${Composer} ...${opts} onDone=${onClose}/><//>`;
}
