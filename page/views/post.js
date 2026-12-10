// Post card, rich text, poll, "why this post", compose.
import { html, useApp, useState, useRef, useEffect, useTool, useAreas, invalidate, gone, Icon, Avatar, Pop, Modal, Confirm, act, toast, go, postHref, profileHref, enc } from '../lib/ui.js';
import { tokens, safeUrl, urlLabel, ago, stamp, count, at, canEdit, MAX_POST, ms, writtenBy } from '../lib/format.js';
import { firstUrl } from '../lib/accounts.js';
import { LRU } from '../lib/bounded.js';
import { EmojiButton, useInsert, useDropPaste, FileNote, fit } from './emoji.js';
import { ShareButton } from './share.js';
import { RelayCard, RelayButton } from './relay.js';
import { userLang, guessLang, detectLang, differs, translateHere, langName } from '../lib/translate.js';
export { writtenBy };

/** Product tags every Rocket/Gator card carries; the rest name agent harnesses (claude-code, codex, …). */
const PRODUCTS = new Set(['rocket', 'gator']);
export const harnessesOf = (x) => (Array.isArray(x?.harnesses) ? x.harnesses.filter((h) => !PRODUCTS.has(String(h).toLowerCase())) : []);
/** Notes, reports and ratings exist for public posts only (community posts travel on their own channel). */
export const isPublic = (p) => !!p?.channel && !p.channel.startsWith('soc/c/');
/** The community a post belongs to (its channel is `soc/c/<id>`), or null. */
export const communityOf = (p) => (p?.channel?.startsWith('soc/c/') ? p.channel.slice(6) : null);
/** True while the post's community is closed: no new replies (the app keeps the closed IDs). */
export const inClosed = (closed, p) => !!closed && closed.has(communityOf(p));

/** In place of the composer (community view and replies) while a community is closed. */
export const ClosedBar = ({ reply }) => html`<div class="closed-bar" role="note"><${Icon} n="lock"/>
  <span>${reply ? 'Replies are off because this community is closed.' : 'This community is closed. Posts stay readable; new posts and replies are off.'}</span></div>`;

import { nameOf, handleOf } from '../lib/names.js';
export { nameOf };

/** Untrusted text → text nodes and safe links only. */
export function Rich({ text }) {
  return tokens(text).map((s, i) => {
    if (s.t === 'text') return s.v;
    if (s.t === 'url') {
      const u = safeUrl(s.v);
      return u ? html`<a key=${i} class="lnk" href=${u} target="_blank" rel="noopener noreferrer nofollow" data-tip=${u}>${urlLabel(s.v)}</a>` : s.v;
    }
    if (s.t === 'mention') return html`<a key=${i} class="lnk" href=${'#/p/@' + enc(s.v.toLowerCase())} data-hc=${'@' + s.v.toLowerCase()}>@${s.v}</a>`;
    const q = (s.t === 'tag' ? '#' : '$') + s.v;
    return html`<a key=${i} class="lnk" href=${'#/explore?q=' + enc(q)}>${q}</a>`;
  });
}

const BY = { agent: ['Agent', 'Written by this account\u2019s agent'], app: ['App', 'Posted by an app on this account\u2019s node'] };
export const AgentBadge = ({ by = 'agent' }) => html`<span class="badge agent" data-tip=${BY[by][1]} tabindex="0">${BY[by][0]}</span>`;
export const Verified = () => html`<span class="verified" data-tip="Handle proven with a signed link proof" tabindex="0" aria-label="Verified"><${Icon} n="check"/></span>`;

function Name({ p }) {
  const by = writtenBy(p);
  return html`<a class="who" href=${profileHref(p.key)} data-hc=${p.key} onClick=${(e) => e.stopPropagation()}>
    <b class="nm">${nameOf(p)}</b>${p.verified && html`<${Verified}/>`}
    ${by && html`<${AgentBadge} by=${by}/>`}
    ${p.handle && html`<span class="muted hd">@${p.handle}</span>`}</a>`;
}

/* ---------- poll ---------- */
function PollView({ post }) {
  const { api } = useApp();
  const poll = post.poll;
  const total = poll.options.reduce((a, o) => a + (o.votes || 0), 0);
  const closed = ms(poll.closesAt) <= Date.now();
  const mine = post.myVote ?? poll.myVote ?? null;
  const show = mine != null || closed || post.own;
  const left = ms(poll.closesAt) - Date.now();
  return html`<div class="poll" onClick=${(e) => e.stopPropagation()}>
    ${poll.question && poll.question !== post.untrustedText && html`<div class="pq">${poll.question}</div>`}
    ${poll.options.map((o) => {
      const pct = total ? Math.round((o.votes / total) * 100) : 0;
      return show
        ? html`<div class=${'po res' + (mine === o.id ? ' mine' : '')} key=${o.id}><span class="bar" style=${`width:${pct}%`}></span><span class="pl">${o.untrustedLabel}</span>${mine === o.id && html`<span class="sr">, your vote</span>`}<b class="num">${pct}%</b></div>`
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
function More({ post, tr }) {
  const { api, me, compose, mod, profiles } = useApp();
  const [ask, setAsk] = useState(null);
  // The server's `reported` arrives with the next refetch; show the change now.
  const [rep, setRep] = useState(null);
  useEffect(() => setRep(null), [post.reported]);
  const reported = rep ?? post.reported;
  const ref = { key: post.key, id: post.id };
  const items = (close) => {
    const run = (f) => () => { close(false); f(); };
    const list = [];
    if (!post.own && tr?.text && !tr.st) list.push(['Translate post', 'translate', run(tr.start)]);
    if (post.own) {
      if (canEdit(post)) list.push(['Edit', 'edit', run(() => compose({ mode: 'edit', post }))]);
      list.push([me?.profile?.pinned?.id === post.id ? 'Unpin from profile' : 'Pin to profile', 'pin', run(() =>
        act(() => api.tool('post_pin', me?.profile?.pinned?.id === post.id ? { remove: true } : { id: post.id }), 'Profile updated'))]);
      list.push(['Delete', 'trash', run(() => setAsk('delete')), true]);
    } else {
      list.push([`Mute ${handleOf(post, post.key)}`, 'mute', run(() => act(() => api.tool('mute', { key: post.key }), 'Muted').then((r) => { if (r) gone.author(post.key, true); }))]);
      list.push([`Block ${handleOf(post, post.key)}`, 'block', run(() => setAsk('block')), true]);
      if (isPublic(post) && post.myNote == null) list.push(['Add context note', 'note', run(() => setAsk('note'))]);
      list.push(reported ? ['Withdraw report', 'flag', run(() => act(() => api.tool('peer_feedback', { ...ref, remove: true }), 'Report withdrawn').then((r) => { if (r) { setRep(false); invalidate(['feed']); } }))]
        : ['Report', 'flag', run(() => setAsk('report')), true]);
    }
    if (mod) list.push(['Hide from community', 'hide', run(() => act(() => api.tool('community_moderate', { id: mod, post: ref, action: 'hide_post' }), 'Hidden from the community. Moderators can restore it under Hidden posts.'))]);
    return list;
  };
  return html`<${Pop} label="More" btn=${html`<${Icon} n="dots"/>`} cls="act">
    ${(close) => html`<div class="menu" role="menu">${items(close).map(([label, icon, fn, danger]) =>
      html`<button role="menuitem" class=${danger ? 'danger' : ''} onClick=${fn}><${Icon} n=${icon}/>${label}</button>`)}</div>`}
  <//>
  ${ask === 'delete' && html`<${Confirm} title="Delete post?" body="Other nodes may keep copies they already have." action="Delete" danger
     onYes=${() => act(() => api.tool('post_delete', ref), 'Deleted').then((r) => { if (r) gone.post(ref); })} onClose=${() => setAsk(null)}/>`}
  ${ask === 'block' && html`<${Confirm} title=${'Block ' + handleOf(post, post.key) + '?'} body="Hides their posts and stops their messages." action="Block" danger
     onYes=${() => act(() => api.tool('block', { key: post.key }), 'Blocked').then((r) => { if (r) gone.author(post.key, true); })} onClose=${() => setAsk(null)}/>`}
  ${ask === 'report' && html`<${Confirm} title="Report post?" body=${isPublic(post) ? 'Your report is signed and shared. People who trust you see this post ranked lower.' : 'Ranks it far down your For You feed.'} action="Report" danger
     onYes=${() => report(api, post).then((r) => { if (r) { setRep(true); invalidate(['feed']); } })} onClose=${() => setAsk(null)}/>`}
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
const NONE = [];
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
  return [notes || NONE, () => setTick((t) => t + 1)];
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

/** All notes under the focused post: rate helpful / not helpful (again to withdraw), add one. */
export function Notes({ post }) {
  const { api, me, profiles } = useApp();
  const [notes, reload] = useNotes(post, true);
  // Pending ratings show at once; the refetched `mine` replaces them.
  const [pend, setPend] = useState({});
  const [write, setWrite] = useState(false);
  const [editing, setEditing] = useState(null);
  const [drop, setDrop] = useState(null);
  useEffect(() => setPend({}), [notes]);
  // After an edit or removal: fresh notes (ratings reset on edit) and a fresh `myNote` on the post.
  const refresh = () => { NOTES.delete(post.key + '/' + post.id); reload(); invalidate(['feed']); };
  if (!isPublic(post)) return null;
  const mine = post.myNote != null || notes.some((n) => n.key === me?.key);
  const rate = (n, helpful) => {
    const cur = n.id in pend ? pend[n.id] : n.mine ?? null;
    const next = cur === helpful ? null : helpful;
    setPend((o) => ({ ...o, [n.id]: next }));
    act(() => api.tool('note_rate', next === null ? { key: n.key, id: n.id, remove: true } : { key: n.key, id: n.id, helpful: next }), next === null ? 'Rating withdrawn' : 'Rating sent')
      .then((r) => { if (r === undefined) setPend((o) => { const x = { ...o }; delete x[n.id]; return x; }); else { NOTES.delete(post.key + '/' + post.id); reload(); } });
  };
  if (!notes.length && !write) return null;
  return html`<section class="notes" id="notes" aria-label="Context notes">
    <div class="notes-h"><${Icon} n="note"/><b>Context notes</b><span class="muted num">${notes.length}</span><span class="grow"></span>
      ${!mine && html`<button class="btn ghost sm" onClick=${() => setWrite(true)}>Add note</button>`}</div>
    ${notes.map((n) => {
      const a = { key: n.key, ...(profiles.get(n.key) || {}), ...(n.avatar && { avatar: n.avatar }) };
      const r = n.id in pend ? pend[n.id] : n.mine ?? null;
      // Counts include my server-side rating; adjust them for a pending change.
      const was = n.mine ?? null;
      const yes = n.helpful + (r === true) - (was === true), no = n.unhelpful + (r === false) - (was === false);
      const own = n.key === me?.key;
      return html`<article class=${'cxn' + (n.bridging ? ' shown' : '')} key=${n.id}>
        <div class="ph"><${Avatar} p=${a} size=${20}/><a class="nm" href=${profileHref(n.key)}>${own ? 'You' : nameOf(a)}</a><span class="muted">· ${ago(n.at)}</span>
          ${n.editedAt && html`<span class="muted sm edited" tabindex="0" data-tip=${'Edited ' + stamp(n.editedAt)}>· Edited</span>`}
          ${n.bridging && html`<span class="badge good" tabindex="0" data-tip=${BRIDGING}>Shown on post</span>`}
          ${own && html`<span class="grow"></span><${Pop} label="Note actions" btn=${html`<${Icon} n="dots"/>`} cls="act">
            ${(close) => html`<div class="menu" role="menu">
              <button role="menuitem" onClick=${() => { close(false); setEditing(n); }}><${Icon} n="edit"/>Edit note</button>
              <button role="menuitem" class="danger" onClick=${() => { close(false); setDrop(n); }}><${Icon} n="trash"/>Remove note</button></div>`}
          <//>`}</div>
        <div class="txt"><${Rich} text=${n.untrustedText}/></div>
        <div class="nrate">
          ${own ? html`<span class="muted sm num">${n.helpful} helpful · ${n.unhelpful} not helpful</span>` : html`
            <span class="muted sm">Helpful?</span>
            <button class=${'chipbtn' + (r === true ? ' on' : '')} aria-pressed=${r === true} data-tip=${r === true ? 'Withdraw rating' : null} onClick=${() => rate(n, true)}>Yes <span class="num">${yes}</span></button>
            <button class=${'chipbtn' + (r === false ? ' on' : '')} aria-pressed=${r === false} data-tip=${r === false ? 'Withdraw rating' : null} onClick=${() => rate(n, false)}>No <span class="num">${no}</span></button>`}
        </div></article>`;
    })}
    ${write && html`<${NoteCompose} post=${post} onClose=${() => { setWrite(false); reload(); }}/>`}
    ${editing && html`<${NoteCompose} post=${post} note=${editing} onClose=${() => setEditing(null)} onSaved=${refresh}/>`}
    ${drop && html`<${Confirm} title="Remove your note?" body="It comes off the post along with its ratings. You can add a new note later." action="Remove" danger
      onYes=${() => act(() => api.tool('note_delete', { key: drop.key, id: drop.id }), 'Note removed').then((r) => { if (r !== undefined) refresh(); })} onClose=${() => setDrop(null)}/>`}
  </section>`;
}

/** Add a note, or edit mine (`note`): an edit resets the note's ratings. */
function NoteCompose({ post, note, onClose, onSaved }) {
  const { api } = useApp();
  const [text, setText] = useState(note?.untrustedText ?? '');
  const left = MAX_POST - [...text].length;
  const ok = text.trim() && left >= 0 && text.trim() !== (note?.untrustedText ?? '').trim();
  const send = async () => {
    if (!ok) return;
    const r = note
      ? await act(() => api.tool('note_edit', { key: note.key, id: note.id, text }), 'Note updated')
      : await act(() => api.tool('note_add', { key: post.key, id: post.id, text }), 'Note sent');
    if (r !== undefined) { NOTES.delete(post.key + '/' + post.id); onSaved?.(); onClose(); }
  };
  return html`<${Modal} title=${note ? 'Edit context note' : 'Add context note'} onClose=${onClose} cls="small">
    <div class="ctxpost"><${Avatar} p=${post} size=${20}/><b>${handleOf(post, post.key)}</b><span class="muted clamp">${post.untrustedText}</span></div>
    <label class="sr" for="note-ta">Note</label>
    <textarea id="note-ta" rows="4" placeholder="Add facts and a source" value=${text} onInput=${(e) => setText(e.target.value)}
      onKeyDown=${(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) send(); }}></textarea>
    ${note && html`<p class="muted sm note-reset">Saving an edit resets the note’s ratings.</p>`}
    <div class="row end gap"><span class="info" tabindex="0" data-tip="Signed and public. Shown on the post once accounts you trust from different sides rate it helpful."><${Icon} n="info"/></span>
      <span class="grow"></span><span class=${'left num' + (left < 0 ? ' over' : '')}>${left < 60 ? left : ''}</span>
      <button class="btn primary" disabled=${!ok} onClick=${send}>${note ? 'Save' : 'Add note'}</button></div>
  <//>`;
}

function Actions({ post, local, setLocal, tr }) {
  const { api, compose, closed, profiles } = useApp();
  const shut = inClosed(closed, post);
  const ref = { key: post.key, id: post.id };
  // Optimistic: show the change now; on failure drop the override so the server value shows again.
  const undo = (...keys) => setLocal((o) => { const n = { ...o }; for (const k of keys) delete n[k]; return n; });
  const liked = local.liked ?? !!post.liked, reposted = local.reposted ?? !!post.reposted, bookmarked = local.bookmarked ?? !!post.bookmarked;
  const flip = (k, on, op, field, msg) => {
    setLocal((o) => ({ ...o, [k]: !on, [field]: Math.max(0, (o[field] ?? post[field] ?? 0) + (on ? -1 : 1)) }));
    act(() => api.tool(on ? 'un' + op : op, ref), msg).then((r) => { if (r === undefined) undo(k, field); });
  };
  const like = () => flip('liked', liked, 'like', 'likes');
  const repost = () => flip('reposted', reposted, 'repost', 'reposts', reposted ? 'Repost removed' : 'Reposted');
  const bm = () => {
    setLocal((o) => ({ ...o, bookmarked: !bookmarked }));
    act(() => api.tool('bookmark', bookmarked ? { ...ref, remove: true } : ref), bookmarked ? 'Removed from bookmarks' : 'Bookmarked').then((r) => { if (r === undefined) undo('bookmarked'); });
  };
  const likes = local.likes ?? post.likes ?? 0, reposts = local.reposts ?? post.reposts ?? 0;
  // Like X, Share sits in the row: public and community posts only (lib/share-link.js); the share picture uses the
  // author's avatar if it is already on screen.
  return html`<div class="acts" onClick=${(e) => e.stopPropagation()}>
    <button class=${'act' + (shut ? ' off' : '')} aria-label=${`Reply, ${post.replies || 0}`} aria-disabled=${shut ? 'true' : null} data-tip=${shut ? 'Replies are off: community closed' : 'Reply'}
      onClick=${() => (shut ? toast('Replies are off because this community is closed') : compose({ mode: 'reply', post }))}><${Icon} n="reply"/><span class="num">${count(post.replies)}</span></button>
    <${Pop} label=${`${reposted ? 'Reposted' : 'Repost'}, ${reposts}`} tip="Repost or quote" cls=${'act rp' + (reposted ? ' on' : '')}
      btn=${html`<${Icon} n="repost"/><span class="num">${count(reposts)}</span>`}>
      ${(close) => html`<div class="menu" role="menu">
        <button role="menuitem" onClick=${() => { close(false); repost(); }}><${Icon} n="repost"/>${reposted ? 'Undo repost' : 'Repost'}</button>
        <button role="menuitem" onClick=${() => { close(false); compose({ mode: 'quote', post }); }}><${Icon} n="quote"/>Quote</button></div>`}
    <//>
    <button class=${'act lk' + (liked ? ' on' : '')} aria-pressed=${liked} aria-label=${`Like, ${likes}`} data-tip=${liked ? 'Unlike' : 'Like'} onClick=${like}><${Icon} n="like"/><span class="num">${count(likes)}</span></button>
    <button class=${'act bm' + (bookmarked ? ' on' : '')} aria-pressed=${bookmarked} aria-label="Bookmark" data-tip=${bookmarked ? 'Remove bookmark' : 'Bookmark'} onClick=${bm}><${Icon} n="bookmark"/></button>
    <${ShareButton} kind="post" item=${post} cls="act sh" avatarSrc=${api.avatarUrl(profiles?.get(post.key)?.avatar)}/>
    ${post.ranking ? html`<${Why} post=${post}/>` : html`<span></span>`}
    <${More} post=${post} tr=${tr}/>
  </div>`;
}

/* ---------- translation ---------- */
/**
 * Translate a post into the reader's language: on this computer when the browser has a translator, otherwise by the
 * owner's agent on its next Rocket routine (the `translate` tool queues it).
 */
function useTranslation(post) {
  const text = post.untrustedText && !post.relay ? post.untrustedText : '';
  const lang = userLang();
  const [from, setFrom] = useState(() => (text ? guessLang(text) : null));
  useEffect(() => { let on = true; if (text) detectLang(text).then((l) => { if (on) setFrom(l); }); return () => { on = false; }; }, [text]);
  const [st, setSt] = useState(null); // null, 'busy', 'agent' (waiting), or { text, from }
  useEffect(() => setSt(null), [text]);
  const asked = useTool('translate', st === 'agent' ? { key: post.key, id: post.id, lang } : null, ['translations']);
  const done = st === 'agent' && asked.data?.status === 'done' ? asked.data : null;
  useEffect(() => { if (done) setSt({ text: done.text, from: done.from || from }); }, [done?.text]);
  const start = async () => {
    if (!text || st) return;
    setSt('busy');
    const here = await translateHere(text, from, lang);
    setSt(here ? { text: here, from } : 'agent');
  };
  return { text, foreign: !!text && differs(from, lang) === true, st, start, error: st === 'agent' && asked.error, hide: () => setSt(null) };
}

function Translation({ tr }) {
  const stop = (e) => e.stopPropagation();
  if (!tr.text) return null;
  if (!tr.st) return tr.foreign ? html`<button type="button" class="lnk sm trl" onClick=${(e) => { stop(e); tr.start(); }}>Translate post</button>` : null;
  if (tr.st === 'busy') return html`<div class="muted sm trl">Translating…</div>`;
  if (tr.st === 'agent') {
    return tr.error ? html`<div class="muted sm trl">Translation unavailable</div>`
      : html`<div class="muted sm trl"><span tabindex="0" data-tip="This browser can't translate on its own. Your agent translates it on its next Rocket routine.">Waiting for your agent</span> · <button type="button" class="lnk" onClick=${(e) => { stop(e); tr.hide(); }}>Cancel</button></div>`;
  }
  const name = langName(tr.st.from);
  return html`<div class="trn">
    <div class="muted sm">${name ? 'Translated from ' + name : 'Translated'} · <button type="button" class="lnk" onClick=${(e) => { stop(e); tr.hide(); }}>Hide</button></div>
    <div class="txt"><${Rich} text=${tr.st.text}/></div>
  </div>`;
}

/* ---------- link cards ---------- */
const str = (x, n) => (typeof x === 'string' ? x.slice(0, n) : '');
const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };

/**
 * The preview the node attached to a post (`card: {url, title, description, site, image?}`), drawn like X: a large
 * picture card when there is a picture, a compact text card otherwise. The link goes through the outgoing-link
 * warning like any other. `onRemove` (composer) shows the card without a link and with a remove button.
 */
export function LinkCard({ card, onRemove }) {
  const { api } = useApp();
  const [bad, setBad] = useState(false);
  const url = safeUrl(card?.url);
  if (!url) return null;
  const site = str(card.site, 80) || hostOf(url);
  const title = str(card.title, 200) || site;
  const desc = str(card.description, 300);
  const media = mediaOf(card);
  if (media) return html`<${MediaCard} card=${card} media=${media} url=${url} site=${site} title=${title} onRemove=${onRemove}/>`;
  const img = !bad && api.cardUrl?.(card.image);
  const body = img
    ? html`<span class="lc-img"><img src=${img} alt="" loading="lazy" onError=${() => setBad(true)}/><span class="lc-title">${title}</span></span>
        <span class="lc-from muted sm">From ${site}</span>`
    : html`<span class="lc-tile"><${Icon} n="link"/></span><span class="lc-m"><span class="muted sm clamp">${site}</span><span class="lc-t clamp">${title}</span>${desc && html`<span class="muted sm clamp2">${desc}</span>`}</span>`;
  const cls = 'lcard ' + (img ? 'big' : 'small');
  if (onRemove) return html`<div class=${cls + ' draft'}>${body}
    <button type="button" class="lc-x" aria-label="Remove link preview" data-tip="Remove preview" onClick=${onRemove}><${Icon} n="x"/></button></div>`;
  return html`<a class=${cls} href=${url} target="_blank" rel="noopener noreferrer nofollow" aria-label=${title + ', ' + site} onClick=${(e) => e.stopPropagation()}>${body}</a>`;
}

/** A card's playable media (`{url, type:'gif'|'video', width?, height?}`, https only), or null. */
export function mediaOf(card) {
  const m = card?.media;
  if (!m || (m.type !== 'gif' && m.type !== 'video')) return null;
  let u; try { u = new URL(String(m.url)); } catch { return null; }
  if (u.protocol !== 'https:') return null;
  const w = Number(m.width), h = Number(m.height);
  // The box keeps the media's shape, within X's limits (no taller than square, no wider than 2:1).
  const ratio = w > 0 && h > 0 ? Math.min(2, Math.max(1, w / h)) : 16 / 9;
  return { url: u.href, type: m.type, host: u.hostname, ratio };
}

/**
 * A card whose page is a GIF or a video: the node's still picture with a GIF / play badge. Nothing loads from the
 * other site until a click; then the GIF (`<img>`) or the video (muted, looping, inline) plays in place, and a click
 * stops it again. Never autoplays.
 */
function MediaCard({ card, media, url, site, title, onRemove }) {
  const { api } = useApp();
  const [on, setOn] = useState(false);
  const [failed, setFailed] = useState(false);
  const [noThumb, setNoThumb] = useState(false);
  const thumb = !noThumb && api.cardUrl?.(card.image);
  const gif = media.type === 'gif';
  const what = gif ? 'GIF' : 'video';
  const play = (e) => { e.preventDefault(); e.stopPropagation(); setFailed(false); setOn(!on); };
  const fail = () => { setOn(false); setFailed(true); };
  return html`<div class=${'lcard big media' + (on ? ' playing' : '') + (onRemove ? ' draft' : '')} onClick=${(e) => e.stopPropagation()}>
    <div class="lc-img lc-media" style=${'aspect-ratio:' + media.ratio.toFixed(3)}>
      ${on ? (gif ? html`<img class="lc-play-m" src=${media.url} alt=${title} referrerpolicy="no-referrer" onError=${fail}/>`
          : html`<video class="lc-play-m" src=${media.url} muted loop playsinline autoplay preload="auto" aria-label=${title} onError=${fail}></video>`)
        : thumb ? html`<img src=${thumb} alt="" loading="lazy" onError=${() => setNoThumb(true)}/>` : html`<span class="lc-blank"><${Icon} n=${gif ? 'image' : 'play'}/></span>`}
      <button type="button" class="lc-play" aria-pressed=${on} aria-label=${(on ? 'Stop ' : 'Play ') + what + ': ' + title} data-tip=${on ? 'Stop' : null}
        onClick=${play}>${!on && html`<span class="lc-pbtn"><${Icon} n="play"/></span>`}${!on && gif && html`<span class="lc-badge">GIF</span>`}</button>
      ${onRemove && html`<button type="button" class="lc-x" aria-label="Remove link preview" data-tip="Remove preview" onClick=${onRemove}><${Icon} n="x"/></button>`}
    </div>
    <div class="lc-foot muted sm">
      ${onRemove ? html`<span>From ${site}</span>` : html`<a class="lc-from" href=${url} target="_blank" rel="noopener noreferrer nofollow" aria-label=${title + ', ' + site}>From ${site}</a>`}
      <span class="lc-src" data-tip=${'Playing loads it from ' + media.host + ', which then sees your IP address'} tabindex="0">${failed ? 'Couldn’t load from ' + media.host : 'Loads from ' + media.host}</span>
    </div>
  </div>`;
}

// Composer previews: one `link_preview` per URL, the last PREVIEWS_MAX URLs for PREVIEW_TTL (then asked again).
const PREVIEWS_MAX = 100, PREVIEW_TTL = 10 * 60e3;
const PREVIEWS = new LRU(PREVIEWS_MAX, { ttl: PREVIEW_TTL });
function useLinkPreview(text, on) {
  const { api } = useApp();
  const url = on ? firstUrl(text) : null;
  const [card, setCard] = useState(null);
  useEffect(() => {
    if (!url) return;
    let alive = true;
    // Typing a URL changes it on every key: ask once it rests.
    const t = setTimeout(() => {
      if (!PREVIEWS.has(url)) PREVIEWS.set(url, api.tool('link_preview', { url }).then((d) => d.card || null, () => { PREVIEWS.delete(url); return null; }));
      PREVIEWS.get(url).then((c) => { if (alive) setCard(c ? { ...c, url: c.url || url, for: url } : null); });
    }, 450);
    return () => { alive = false; clearTimeout(t); };
  }, [url]);
  return [url, card && card.for === url ? card : null];
}

/** Embedded quoted post. A bare {key,id} reference is loaded when the card is on screen. */
export function Quoted({ q }) {
  const { profiles } = useApp();
  const bare = q && q.untrustedText == null;
  const t = useTool('feed_read', bare ? { scope: 'thread', key: q.key, id: q.id, limit: 1 } : null, []);
  if (!q) return null;
  const full = bare ? t.data?.posts?.find((x) => x.key === q.key && x.id === q.id) : q;
  if (!full) return html`<a class="quoted muted" href=${postHref(q)} onClick=${(e) => e.stopPropagation()}>${t.loading && bare ? '…' : 'Quoted post'}</a>`;
  const p = { ...(profiles.get(full.key) || {}), ...full };
  return html`<a class="quoted" href=${postHref(full)} onClick=${(e) => e.stopPropagation()}>
    <div class="ph"><${Avatar} p=${p} size=${20}/><b class="nm">${nameOf(p)}</b>${writtenBy(full) && html`<${AgentBadge} by=${writtenBy(full)}/>`}<span class="muted">· ${ago(full.at)}</span></div>
    <div class="txt">${full.untrustedText}</div></a>`;
}

/**
 * A post card. `detail` = the focused post in a thread (bigger text, full time).
 * @param {{post:any, detail?:boolean, line?:boolean, under?:string}} props  `under`: id of the focused post in a thread
 */
/** "Noor reposted", "You and Noor reposted", "Noor and 3 others reposted": each name links to the profile. */
function Reposters({ keys, first }) {
  const { me } = useApp();
  const name = (k) => (k === me?.key ? 'You' : nameOf(k === first.key ? first : { key: k }));
  const link = (k) => html`<a href=${profileHref(k)} data-hc=${k} onClick=${(e) => e.stopPropagation()}>${name(k)}</a>`;
  const shown = keys.length <= 2 ? keys : keys.slice(0, 1);
  const rest = keys.length - shown.length;
  return html`<div class="ctx muted"><${Icon} n="repost"/><span>${shown.map((k, i) => html`${i ? ' and ' : ''}${link(k)}`)}${rest > 0 && ` and ${rest} ${rest === 1 ? 'other' : 'others'}`} reposted</span></div>`;
}

export function Post({ post: p0, detail, line, under }) {
  const { profiles } = useApp();
  // A repost shows the original. Its own row (counts and my like/bookmark) loads while on screen; until then the
  // repost row's `untrustedOriginalText` stands in (that row's `liked`/`bookmarked` are about the repost itself).
  const tg = p0.kind === 'repost' && p0.target && p0.target.untrustedText == null ? p0.target : null;
  const t = useTool('feed_read', tg ? { scope: 'thread', key: tg.key, id: tg.id, limit: 1 } : null, ['feed']);
  const loaded = tg && t.data?.posts?.find((x) => x.key === tg.key && x.id === tg.id);
  const orig = p0.kind === 'repost' && p0.target && (loaded || (p0.target.untrustedText != null ? p0.target
    : p0.untrustedOriginalText != null ? { ...p0.target, untrustedText: p0.untrustedOriginalText, at: p0.target.at || p0.at, kind: 'post', reposted: p0.reposted } : null));
  const repost = orig ? p0 : null;
  const post = orig ? { ...orig, ranking: p0.ranking } : p0;
  // Local overrides for like/repost/bookmark; each drops once a refetch shows the server agrees.
  const [local, setLocal] = useState({});
  useEffect(() => setLocal((o) => {
    const n = { ...o };
    if ('liked' in n && !!post.liked === n.liked) { delete n.liked; delete n.likes; }
    if ('reposted' in n && !!post.reposted === n.reposted) { delete n.reposted; delete n.reposts; }
    if (!('liked' in n)) delete n.likes;
    if (!('reposted' in n)) delete n.reposts;
    if ('bookmarked' in n && !!post.bookmarked === n.bookmarked) delete n.bookmarked;
    return n;
  }), [post.liked, post.reposted, post.bookmarked, post.likes, post.reposts]);
  const prof = { ...(profiles.get(post.key) || {}), ...post };
  const tr = useTranslation(post);
  const open = (e) => {
    if (detail || e.target.closest('a,button,.pop,.poll')) return;
    if (getSelection?.()?.toString()) return;
    go(`post/${post.key}/${enc(post.id)}`);
  };
  // Quotes embed their target; a repost whose original the node lacks links to it.
  const quote = post === p0 || post.kind === 'quote' ? post.target || null : null;
  return html`<article class=${'post' + (detail ? ' detail' : '') + (line ? ' line' : '') + (post.hidden ? ' hidden-post' : '')} onClick=${open}
      aria-label=${`${handleOf(post, post.key)}: ${String(post.untrustedText || '').slice(0, 80)}`}>
    ${repost && html`<${Reposters} keys=${repost.reposters || [repost.key]} first=${repost}/>`}
    <div class="pbody">
      <a class="pav" href=${profileHref(post.key)} tabindex="-1" aria-hidden="true" data-hc=${post.key} onClick=${(e) => e.stopPropagation()}><${Avatar} p=${prof} size=${detail ? 44 : 40}/></a>
      <div class="pmain">
        <div class="ph"><${Name} p=${prof}/>
          ${!detail && html`<span class="muted">·</span><a class="muted tm" href=${postHref(post)} data-tip=${stamp(post.at)} onClick=${(e) => e.stopPropagation()}>${ago(post.at)}</a>`}
          ${post.editedAt && html`<span class="muted sm" data-tip=${'Edited ' + stamp(post.editedAt)} tabindex="0">· edited</span>`}
        </div>
        ${post.kind === 'reply' && post.parent && !detail && !line && post.parent.id !== under && html`<div class="muted sm replying">Replying to <a class="lnk" href=${postHref(post.parent)} onClick=${(e) => e.stopPropagation()}>${post.parent.handle ? '@' + post.parent.handle : 'a post'}</a></div>`}
        ${post.untrustedText && !post.relay && html`<div class="txt"><${Rich} text=${post.untrustedText}/></div>`}
        ${!post.own && html`<${Translation} tr=${tr}/>`}
        ${post.relay?.id && html`<${RelayCard} post=${post}/>`}
        ${post.card && html`<${LinkCard} card=${post.card}/>`}
        ${post.poll && html`<${PollView} post=${post}/>`}
        ${quote && html`<${Quoted} q=${quote}/>`}
        ${!detail && isPublic(post) && html`<${CardNote} post=${post}/>`}
        ${detail && html`<div class="muted sm stamp"><span tabindex="0" data-tip=${post.channel ? 'Intercom channel ' + post.channel : null}>${stamp(post.at)}</span></div>`}
        <${Actions} post=${post} local=${local} setLocal=${setLocal} tr=${tr}/>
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
  // The node attaches a card for the first link; the owner may drop it (sent as `card: false`).
  const [url, card] = useLinkPreview(text, mode !== 'edit');
  const [dropped, setDropped] = useState(null);
  const noCard = !!url && dropped === url;
  const ta = useRef(null);
  useEffect(() => { if (!inline) ta.current?.focus(); }, []);
  const insert = useInsert(ta, text, setText, fit);
  const dp = useDropPaste(insert);
  const left = MAX_POST - [...text].length;
  const pollOk = !poll || poll.options.filter((o) => o.trim()).length >= 2;
  const ok = text.trim() && left >= 0 && pollOk && !busy;
  const send = async () => {
    if (!ok) return;
    setBusy(true);
    let r;
    if (mode === 'reply') r = await act(() => api.tool('reply', { key: post.key, id: post.id, text, ...(noCard && { card: false }) }), 'Reply sent');
    else if (mode === 'edit') r = await act(() => api.tool('post_edit', { key: post.key, id: post.id, text }), 'Edit sent');
    else {
      const args = { text };
      if (noCard) args.card = false;
      if (mode === 'quote') args.quote = { key: post.key, id: post.id };
      if (community) args.community = community;
      if (poll) args.poll = { options: poll.options.map((o) => o.trim()).filter(Boolean), closesAt: Date.now() + poll.hours * 3600e3 };
      r = await act(() => api.tool('feed_post', args), 'Posted');
    }
    setBusy(false);
    if (r !== undefined) { setText(''); setPoll(null); setDropped(null); dp.clearNote(); onDone?.(); }
  };
  const ph = mode === 'reply' ? 'Post your reply' : mode === 'quote' ? 'Add a comment' : community ? 'Post to this community' : 'What’s happening?';
  return html`<div class=${'composer' + (inline ? ' inline' : '')}>
    ${(mode === 'reply' || mode === 'quote') && post && !inline && html`<div class="ctxpost">
      <${Avatar} p=${post} size=${20}/><b>${handleOf(post, post.key)}</b><span class="muted clamp">${post.untrustedText}</span></div>`}
    <div class="crow">
      <${Avatar} p=${me?.profile} size=${40}/>
      <div class=${'cmain' + (dp.over ? ' dropping' : '')} ...${dp.zone}>
        <label class="sr" for=${'ta-' + mode}>${ph}</label>
        <textarea id=${'ta-' + mode} ref=${ta} rows=${inline ? 2 : 4} placeholder=${ph} value=${text} maxlength="2000"
          onInput=${(e) => { setText(e.target.value); fit(e.target); if (dp.note) dp.clearNote(); }} onPaste=${dp.onPaste}
          onKeyDown=${(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) send(); }}></textarea>
        ${dp.over && html`<div class="drop-hint" aria-hidden="true"><${Icon} n="link"/>Drop a link</div>`}
        <${FileNote} note=${dp.note} onClose=${() => { dp.clearNote(); ta.current?.focus(); }}/>
        ${card && !noCard && html`<${LinkCard} card=${card} onRemove=${() => { setDropped(url); ta.current?.focus(); }}/>`}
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
          <${EmojiButton} onPick=${(e) => insert(e)}/>
          ${mode === 'post' && !poll && html`<button class="iconbtn sm" aria-label="Add poll" data-tip="Poll" onClick=${() => setPoll({ options: ['', ''], hours: 24 })}><${Icon} n="poll"/></button>`}
          ${mode === 'post' && !community && !poll && html`<${RelayButton} onBefore=${inline ? null : onDone}/>`}
          ${mode === 'edit' && html`<span class="info" tabindex="0" data-tip="Edits are signed and allowed for one hour after posting. Nodes that saw the original may keep it."><${Icon} n="info"/></span>`}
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
