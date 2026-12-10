// Notifications and direct messages.
import { handleOf } from '../lib/names.js';
import { html, useApp, gone as removed, useState, useEffect, useLayoutEffect, useRef, useCallback, useAreas, useTool, usePaged, VList, Avatar, Icon, Loading, Err, Empty, Confirm, Modal, Pop, act, go, enc, toast, errText, profileHref, postHref } from '../lib/ui.js';
import { Head } from './feeds.js';
import { nameOf } from './post.js';
import { EmojiButton, useInsert, useDropPaste, FileNote } from './emoji.js';
import { ago, at, stamp, ms, canEditDm, canDeleteDm } from '../lib/format.js';
import { groupNotes } from '../lib/group.js';
import { LRU, chunks } from '../lib/bounded.js';
import { relayNote, whenLabel } from '../lib/relay-format.js';
import { joinRelay, useRelaySupport } from './relay-store.js';

/* ---------- notifications ---------- */
const KIND = {
  mention: ['at', 'mentioned you'], reply: ['reply', 'replied'], quote: ['quote', 'quoted your post'],
  like: ['like', 'liked your post'], repost: ['repost', 'reposted your post'], follow: ['user', 'followed you'], dm: ['mail', 'sent you a message'],
};

const VERB_MANY = { like: 'liked your post', repost: 'reposted your post', follow: 'followed you' };

function Note({ n, mine }) {
  const { profiles, me } = useApp();
  const people = n.keys.map((k) => ({ key: k, ...(profiles.get(k) || {}) }));
  const p = people[0];
  const [icon, verb] = KIND[n.kind] || ['bell', n.kind];
  const href = n.kind === 'dm' && n.conversation ? '#/messages/' + enc(n.conversation) : n.post ? postHref(n.post) : n.kind === 'follow' && people.length > 1 ? '#/explore?tab=people' : profileHref(n.key || p.key);
  const name = nameOf;
  const others = people.length - 1;
  // Likes and reposts point at my post (preview from my recent posts); replies, quotes and mentions point at
  // theirs, fetched only while the row is on screen (the list is virtual).
  const theirs = n.post && n.post.untrustedText == null && n.post.key !== me?.key && (n.kind === 'reply' || n.kind === 'quote' || n.kind === 'mention');
  const t = useTool('feed_read', theirs ? { scope: 'thread', key: n.post.key, id: n.post.id, limit: 1 } : null, []);
  const text = n.post?.untrustedText ?? (theirs ? t.data?.posts?.find((x) => x.id === n.post.id)?.untrustedText : n.post && mine.get(n.post.id));
  const showText = text && (n.kind === 'reply' || n.kind === 'mention' || n.kind === 'quote' || n.kind === 'like' || n.kind === 'repost');
  return html`<a class=${'note k-' + n.kind + (n.read ? '' : ' unread')} href=${href}>
    <span class="nk"><${Icon} n=${icon}/></span>
    <div class="nm-m">
      <div class="row gap-s">${people.slice(0, 6).map((x) => html`<${Avatar} key=${x.key} p=${x} size=${28}/>`)}${!n.read && html`<span class="dot" aria-label="Unread"></span>`}</div>
      <div><b>${name(p)}</b>${others > 0 && html` and ${others === 1 ? html`<b>${name(people[1])}</b>` : others + ' others'}`}
        <span> ${others > 0 ? VERB_MANY[n.kind] || verb : verb}</span> <span class="muted" data-tip=${stamp(n.at)}>· ${ago(n.at)}</span></div>
      ${showText && html`<div class="muted clamp2">${text}</div>`}
    </div></a>`;
}

/* ---------- Relay notifications (relay_invite, relay_reminder) ---------- */
// relay_show results shared by rows (the list is virtual: rows mount and unmount while scrolling). Dropped when the
// `relays` area changes, then re-read once per Relay.
// Bounded: RELAY_ROWS results (a missing Relay is retried after a minute), RELAY_PARALLEL reads at once, and at most
// RELAY_WAITING waiting (the oldest give way; their rows read again when they mount).
const RELAY_ROWS = 200, RELAY_PARALLEL = 8, RELAY_WAITING = 32, GONE_TTL = 60e3;
const relayRows = new LRU(RELAY_ROWS);
const relayReads = new Map();
const relayWait = [];
let relayBusy = 0;
function pumpRelays() {
  while (relayBusy < RELAY_PARALLEL && relayWait.length) {
    const job = relayWait.shift();
    relayBusy++;
    job.run().then(job.done, () => job.done(null)).finally(() => { relayBusy--; pumpRelays(); });
  }
}
function readRelay(api, id) {
  if (!relayReads.has(id)) {
    const p = new Promise((done) => {
      relayWait.push({ id, done, run: () => api.tool('relay_show', { id }).then((d) => ({ relay: d.relay || null, gone: !d.relay }),
        (e) => (e?.code === 'not_found' || e?.status === 404 ? { relay: null, gone: true } : null)) });
      while (relayWait.length > RELAY_WAITING) { const old = relayWait.shift(); relayReads.delete(old.id); old.done(null); }
    }).then((v) => { if (relayReads.get(id) === p) relayReads.delete(id); if (v) relayRows.set(id, v, v.gone ? GONE_TTL : 0); return v; });
    relayReads.set(id, p);
    pumpRelays();
  }
  return relayReads.get(id);
}
const clearRelayRows = () => relayRows.clear();
function useRelayRow(id) {
  const { api } = useApp();
  const ok = useRelaySupport();
  const [v, setV] = useState(() => relayRows.get(id) || null);
  const load = useCallback(() => { if (ok && id) readRelay(api, id).then((x) => { if (x) setV(x); }); }, [ok, id]);
  useEffect(() => { if (!relayRows.has(id)) load(); }, [load]);
  useAreas(['relays'], useCallback(() => { relayRows.delete(id); load(); }, [load]));
  return { ok, ...(v || { relay: null, gone: ok === false }) };
}

function RelayNote({ n }) {
  const { api, profiles } = useApp();
  const { relay, gone } = useRelayRow(n.relay);
  const info = relayNote(n, relay, { gone });
  const key = n.key || n.keys?.[0];
  const p = { key, ...(profiles.get(key) || {}) };
  const title = relay?.title;
  const href = '#/relay/' + encodeURIComponent(n.relay || '');
  const t = title ? html`<b>${title}</b>` : html`<b>This Relay</b>`;
  const lead = info.type === 'invite' ? html`<b>${nameOf(p)}</b> invited you to a private Relay`
    : info.type === 'live' ? html`${t} is live now`
    : info.type === 'scheduled' ? html`${t} starts ${info.soon || !info.startsAt ? 'now' : 'at ' + whenLabel(info.startsAt)}`
    : html`${t}: reminder`;
  const status = info.state === 'gone' ? 'This Relay is gone' : info.state === 'ended' ? 'Ended' : info.state === 'cancelled' ? 'Cancelled'
    : info.state === 'scheduled' && info.type === 'invite' && relay?.startsAt ? 'Starts ' + whenLabel(relay.startsAt)
    : info.state === 'scheduled' && info.type === 'scheduled' ? 'Waiting for the host to start' : '';
  return html`<div class=${'note rnote k-' + n.kind + (n.read ? '' : ' unread') + (info.closed ? ' closed' : '')}>
    <span class="nk"><${Icon} n=${info.type === 'invite' ? 'lock' : 'bell'}/></span>
    <div class="nm-m">
      <div class="row gap-s"><${Avatar} p=${p} size=${28}/>${!n.read && html`<span class="dot" aria-label="Unread"></span>`}</div>
      <a class="rn-link" href=${href}><span>${lead}</span> <span class="muted" data-tip=${stamp(n.at)}>· ${ago(n.at)}</span></a>
      ${info.type === 'invite' && (title ? html`<div class="rn-title clamp2">${title}</div>` : !gone && html`<div class="muted sm">…</div>`)}
      ${(status || info.join) && html`<div class="row gap-s rn-acts">
        ${info.join && html`<button class="btn sm primary" onClick=${() => joinRelay(api, n.relay)}><${Icon} n=${relay?.kind === 'video' ? 'video' : 'relay'}/>Join</button>`}
        ${status && html`<span class=${'muted sm' + (info.state === 'gone' ? ' rn-gone' : '')}>${status}</span>`}
      </div>`}
    </div></div>`;
}

export function Notifications() {
  const { api, me } = useApp();
  // Notifications carry {key,id}; previews of my own posts come from my recent posts.
  const own = useTool('feed_read', { scope: 'profile', key: me?.key, limit: 100 }, ['feed']);
  const mine = new Map((own.data?.posts || []).map((p) => [p.id, p.untrustedText]));
  const [tab, setTab] = useState('all');
  const n = usePaged('notifications', {}, (d) => d.items, ['notifications']);
  // Relay rows: fresh on every visit, and dropped for rows scrolled out of view when a Relay changes.
  useState(() => relayRows.clear());
  useAreas(['relays'], clearRelayRows);
  // Like X: what this page shows counts as read (the nav badge drops at once, see app.js); rows that came in unread
  // keep their highlight for this visit. New ones arriving while the page is open are marked too.
  const sent = useRef(new Set());
  const fresh = useRef(new Set());
  useEffect(() => {
    // Both sets follow the rows kept (at most ROWS_MAX); read marks go out in requests of up to 100 ids.
    if (sent.current.size > n.rows.length) { const keep = new Set(n.rows.map((x) => x.id)); for (const s of [sent.current, fresh.current]) for (const id of s) if (!keep.has(id)) s.delete(id); }
    const ids = n.rows.filter((x) => !x.read && !sent.current.has(x.id)).map((x) => x.id);
    if (!ids.length) return;
    for (const id of ids) { sent.current.add(id); fresh.current.add(id); }
    for (const part of chunks(ids, 100)) api.tool('notifications_read', { ids: part }).catch(() => { for (const id of part) sent.current.delete(id); });
  }, [n.rows]);
  const rows = groupNotes(tab === 'mentions' ? n.rows.filter((x) => x.kind === 'mention' || x.kind === 'reply' || x.kind === 'quote') : n.rows)
    .map((g) => (g.read && g.items.some((x) => fresh.current.has(x.id)) ? { ...g, read: false } : g));
  const unread = n.data?.unread || 0;
  return html`<${Head} title="Notifications"
      right=${unread > 0 && html`<button class="btn ghost sm" onClick=${() => act(() => api.tool('notifications_read', { all: true }))}>Mark all read</button>`}
      tabs=${html`<div class="tabs" role="tablist" aria-label="Notifications">${[['all', 'All'], ['mentions', 'Mentions']].map(([k, l]) =>
        html`<button role="tab" aria-selected=${tab === k} class=${tab === k ? 'on' : ''} onClick=${() => setTab(k)}>${l}</button>`)}</div>`}/>
    ${n.loading ? html`<${Loading}/>` : n.error ? html`<${Err} e=${n.error} retry=${n.reload}/>` : rows.length
      ? html`<${VList} items=${rows} keyOf=${(x) => x.id} estimate=${88} label="Notifications" onEnd=${n.more} row=${(x) => (x.relay && x.kind.startsWith('relay_') ? html`<${RelayNote} n=${x}/>` : html`<${Note} n=${x} mine=${mine}/>`)}/>`
      : html`<${Empty} title="No notifications yet"/>`}`;
}

/* ---------- direct messages ---------- */
const DELIVERY = {
  queued: ['clock', 'Queued', 'Waiting in your node’s encrypted outbox until their node is online'],
  delivered: ['check', 'Delivered', 'Their node received it'],
  read: ['check2', 'Read', 'They opened it'],
};

function convTitle(c, profiles, me) {
  if (c.untrustedTitle) return c.untrustedTitle;
  const others = c.members.filter((k) => k !== me);
  return others.map((k) => nameOf({ key: k, ...(profiles.get(k) || {}) })).join(', ') || 'Note to self';
}

function ConvRow({ c: c0, active }) {
  const { profiles, me } = useApp();
  // The open conversation is being read: no unread pill while dm_read is on its way.
  const c = active && c0.unread ? { ...c0, unread: 0 } : c0;
  const others = c.members.filter((k) => k !== me?.key);
  const p = { key: others[0], ...(profiles.get(others[0]) || {}) };
  return html`<a class=${'conv' + (active ? ' on' : '') + (c.unread ? ' unread' : '')} href=${'#/messages/' + enc(c.id)} aria-current=${active ? 'page' : null}>
    ${others.length > 1 ? html`<span class="av-group"><${Avatar} p=${p} size=${28}/><${Avatar} p=${{ key: others[1], ...(profiles.get(others[1]) || {}) }} size=${28}/></span>` : html`<${Avatar} p=${p} size=${44}/>`}
    <div class="conv-m"><div class="row gap-s"><b class="nm">${convTitle(c, profiles, me?.key)}</b><span class="grow"></span><span class="muted sm">${ago(c.lastAt)}</span></div>
      <div class="muted sm clamp">${c.active === false ? 'You’re no longer in this group' : others.length > 1 ? others.length + 1 + ' people' : handleOf(p, p.key)}</div></div>
    ${c.unread > 0 && html`<span class="pill" aria-label=${c.unread + ' unread'}>${c.unread}</span>`}
  </a>`;
}

export function Messages({ parts }) {
  const [tab, setTab] = useState('inbox');
  const cid = parts[1] === 'new' ? null : parts[1];
  const newKey = parts[1] === 'new' ? parts[2] : null;
  const list = useTool('dm_conversations', { limit: 100, requests: tab === 'requests' }, ['dm']);
  const req = useTool('dm_conversations', { limit: 100, requests: true }, ['dm']);
  const convs = list.data?.conversations || [];
  const nreq = (req.data?.conversations || []).length;
  const open = cid || newKey;
  return html`<div class=${'dm' + (open ? ' has-open' : '')}>
    <div class="dm-list">
      <${Head} title="Messages" right=${html`<${NewGroup}/>`}
        tabs=${html`<div class="tabs" role="tablist" aria-label="Messages">
          <button role="tab" aria-selected=${tab === 'inbox'} class=${tab === 'inbox' ? 'on' : ''} onClick=${() => setTab('inbox')}>Inbox</button>
          <button role="tab" aria-selected=${tab === 'requests'} class=${tab === 'requests' ? 'on' : ''} onClick=${() => setTab('requests')}>Requests${nreq > 0 && html` <span class="pill">${nreq}</span>`}</button></div>`}/>
      ${list.loading ? html`<${Loading}/>` : list.error ? html`<${Err} e=${list.error} retry=${list.reload}/>` : convs.length
        ? html`<${VList} items=${convs} keyOf=${(c) => c.id} estimate=${72} label="Conversations" row=${(c) => html`<${ConvRow} c=${c} active=${c.id === cid}/>`}/>`
        : html`<${Empty} title=${tab === 'requests' ? 'No requests' : 'No messages yet'} sub=${tab === 'requests' ? 'Messages from accounts you don’t follow wait here.' : 'Message someone from their profile.'}/>`}
    </div>
    <div class="dm-conv">${open ? html`<${Conversation} key=${open} id=${cid} newKey=${newKey} conv=${convs.find((c) => c.id === cid)}/>` : html`<div class="dm-none"><${Empty} title="Select a conversation"/></div>`}</div>
  </div>`;
}

function NewGroup() {
  const [open, setOpen] = useState(false);
  return html`<button class="iconbtn" aria-label="New group" data-tip="New group" onClick=${() => setOpen(true)}><${Icon} n="users"/></button>
    ${open && html`<${GroupModal} onClose=${() => setOpen(false)}/>`}`;
}

const handleList = (s) => [...new Set(s.split(/[\s,]+/).map((x) => x.replace(/^@/, '').toLowerCase()).filter(Boolean))];

/** Handles or keys → account keys; toasts and returns null on the first unknown handle. */
async function resolveKeys(api, names) {
  const keys = [];
  for (const n of names) {
    if (/^[0-9a-f]{64}$/.test(n)) { keys.push(n); continue; }
    const r = await api.tool('profile', { handle: n }).catch(() => null);
    if (!r?.profile) { toast('Unknown account @' + n); return null; }
    keys.push(r.profile.key);
  }
  return keys;
}

function GroupModal({ onClose }) {
  const { api } = useApp();
  const [title, setTitle] = useState('');
  const [handles, setHandles] = useState('');
  const create = async () => {
    const names = handleList(handles);
    if (names.length < 2 || names.length > 5) { toast('A group has 2 to 5 other members'); return; }
    const keys = await resolveKeys(api, names);
    if (!keys) return;
    const r = await act(() => api.tool('dm_group_create', { members: keys, title: title || undefined }));
    if (r) { onClose(); go('messages/' + enc(r.conversation.id)); }
  };
  return html`<${Modal} title="New group" onClose=${onClose} cls="small">
    <label class="field"><span>Name</span><input value=${title} maxlength="60" onInput=${(e) => setTitle(e.target.value)}/></label>
    <label class="field"><span>Members <span class="muted sm">2 to 5</span></span><input value=${handles} placeholder="@handle, @handle" onInput=${(e) => setHandles(e.target.value)}/></label>
    <div class="row end gap"><button class="btn primary" disabled=${!handles.trim()} onClick=${create}>Create</button></div>
  <//>`;
}

const MAX_GROUP = 6;
const WHY_LOCKED = {
  legacy: 'This group was made before groups could be edited, so its name and members stay as they are.',
  removed: 'You’re no longer in this group. Earlier messages stay here.',
  member: 'Only the person who created this group can rename it or change who’s in it.',
};

/** Group info: members for everyone; the creator renames, adds and removes (dm_group_update). */
function GroupInfo({ conv, onClose }) {
  const { api, me, profiles } = useApp();
  const [title, setTitle] = useState(conv.untrustedTitle || '');
  const [add, setAdd] = useState('');
  const [busy, setBusy] = useState(false);
  const [drop, setDrop] = useState(null);
  // Older groups carry no creator; the node also answers `conflict` for them.
  const [legacy, setLegacy] = useState(!conv.creator);
  const locked = legacy ? 'legacy' : conv.active === false ? 'removed' : conv.creator !== me?.key ? 'member' : null;
  const members = conv.members.slice().sort((a, b) => (b === conv.creator) - (a === conv.creator) || (b === me?.key) - (a === me?.key));
  const update = async (args, ok) => {
    setBusy(true);
    try { const r = await api.tool('dm_group_update', { id: conv.id, ...args }); toast(ok); return r; }
    catch (e) { if (e.code === 'conflict') setLegacy(true); toast(errText(e)); return undefined; }
    finally { setBusy(false); }
  };
  const rename = () => { const t = title.trim(); if (t !== (conv.untrustedTitle || '')) update({ title: t }, 'Group renamed'); };
  const addPeople = async () => {
    const names = handleList(add);
    if (!names.length) return;
    // Bounded before any lookup: no more names than the group has free seats (at most five).
    const seats = MAX_GROUP - conv.members.length;
    if (names.length > seats) { toast(seats > 0 ? 'Room for ' + seats + (seats === 1 ? ' more person' : ' more people') : 'A group has up to ' + MAX_GROUP + ' people'); return; }
    const keys = await resolveKeys(api, names);
    if (!keys) return;
    const fresh = keys.filter((k) => !conv.members.includes(k));
    if (!fresh.length) { toast('Already in this group'); return; }
    if (conv.members.length + fresh.length > MAX_GROUP) { toast('A group has up to ' + MAX_GROUP + ' people'); return; }
    if (await update({ add: fresh }, fresh.length === 1 ? 'Added 1 person' : 'Added ' + fresh.length + ' people')) setAdd('');
  };
  const person = (k) => ({ key: k, ...(profiles.get(k) || {}) });
  return html`<${Modal} title="Group info" onClose=${onClose} cls="small">
    ${locked ? html`<div class="gi-name"><b>${conv.untrustedTitle || 'Group'}</b></div>`
      : html`<label class="field"><span>Name</span><div class="row gap-s">
          <input class="grow" value=${title} maxlength="80" placeholder="Name this group" onInput=${(e) => setTitle(e.target.value)}
            onKeyDown=${(e) => { if (e.key === 'Enter') { e.preventDefault(); rename(); } }}/>
          <button class="btn ghost sm" disabled=${busy || title.trim() === (conv.untrustedTitle || '')} onClick=${rename}>Save</button></div></label>`}
    <div class="gi-h"><b>People</b><span class="muted sm num">${locked ? conv.members.length : conv.members.length + ' of ' + MAX_GROUP}</span></div>
    <ul class="gi-list" aria-label="People">${members.map((k) => {
      const p = person(k);
      return html`<li key=${k} class="gi-row"><${Avatar} p=${p} size=${36}/>
        <div class="acct-m"><b class="nm clamp">${k === me?.key ? 'You' : nameOf(p)}</b><div class="muted sm clamp">${handleOf(p, k)}</div></div>
        ${k === conv.creator && html`<span class="badge">Creator</span>`}
        ${!locked && k !== me?.key && html`<button class="iconbtn" aria-label=${'Remove ' + handleOf(p, k)} data-tip="Remove" disabled=${busy} onClick=${() => setDrop(k)}><${Icon} n="x"/></button>`}
      </li>`;
    })}</ul>
    ${!locked && conv.members.length < MAX_GROUP && html`<label class="field"><span>Add people</span><div class="row gap-s">
      <input class="grow" value=${add} placeholder="@handle, @handle" onInput=${(e) => setAdd(e.target.value)}
        onKeyDown=${(e) => { if (e.key === 'Enter') { e.preventDefault(); addPeople(); } }}/>
      <button class="btn ghost sm" disabled=${busy || !add.trim()} onClick=${addPeople}>Add</button></div></label>`}
    ${!locked && html`<p class="muted sm gi-why">New people start with an empty history. People you remove keep earlier messages.</p>`}
    ${locked && html`<p class="muted sm gi-why" role="note"><${Icon} n=${locked === 'member' ? 'info' : 'lock'}/><span>${WHY_LOCKED[locked]}</span></p>`}
    ${drop && html`<${Confirm} title=${'Remove ' + at(person(drop).handle, drop) + '?'} body="They keep earlier messages but won’t get new ones." action="Remove" danger
      onYes=${() => update({ remove: [drop] }, 'Removed from group')} onClose=${() => setDrop(null)}/>`}
  <//>`;
}

function Conversation({ id, newKey, conv }) {
  const { api, me, profiles } = useApp();
  const m = useTool('dm_messages', id ? { conversation: id, limit: 100 } : null, ['dm']);
  const [text, setText] = useState('');
  const [ask, setAsk] = useState(false);
  const [info, setInfo] = useState(false);
  const end = useRef(null);
  const dmTa = useRef(null);
  const insert = useInsert(dmTa, text, setText);
  const dp = useDropPaste(insert, !!conv?.request);
  const msgs = (m.data?.messages || []).slice().sort((a, b) => ms(a.at) - ms(b.at));
  const others = conv ? conv.members.filter((k) => k !== me?.key) : newKey ? [newKey] : [];
  const p = { key: others[0], ...(profiles.get(others[0]) || {}) };
  const group = !!conv && (conv.group || others.length > 1);
  // A removed member keeps the history; sending, editing and deleting are off.
  const gone = conv?.active === false;
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }); }, [msgs.length]);
  useEffect(() => { if (id && conv?.unread) api.tool('dm_read', { conversation: id }).catch(() => {}); }, [id, conv?.unread]);
  // The encrypted wire packet carries up to 2,300 bytes including routing; keep text well inside it.
  const bytes = new TextEncoder().encode(text).length;
  const tooLong = bytes > 2000;
  const send = async () => {
    const t = text.trim(); if (!t || tooLong) return;
    setText(''); dp.clearNote();
    const r = await act(() => api.tool('dm_send', id ? { conversation: id, text: t } : { key: newKey, text: t }));
    if (r === undefined) setText(t);
    else if (!id) go('messages/' + enc(r.conversation));
  };
  const title = conv ? convTitle(conv, profiles, me?.key) : nameOf(p);
  return html`<div class="conv-wrap">
    <header class="chead"><div class="ch-row">
      <a class="iconbtn only-narrow" href="#/messages" aria-label="Back to messages"><${Icon} n="back"/></a>
      <${Avatar} p=${p} size=${32}/>
      <div class="ch-t"><h1 class="h-sm">${title}</h1><div class="muted sm">${others.length === 1 ? handleOf(p, p.key) : others.length + 1 + ' people'}${conv?.encryption && html` · <${Encryption} mode=${conv.encryption}/>`}</div></div>
      <span class="grow"></span>
      ${others.length === 1 && html`<a class="iconbtn" href=${profileHref(others[0])} aria-label="Profile" data-tip="Profile"><${Icon} n="user"/></a>
        <button class="iconbtn" aria-label="Block" data-tip="Block" onClick=${() => setAsk(true)}><${Icon} n="block"/></button>`}
      ${group && html`<button class="iconbtn" aria-label="Group info" data-tip="Group info" onClick=${() => setInfo(true)}><${Icon} n="info"/></button>`}
    </div></header>
    ${conv?.request && html`<div class="request-bar"><span>${handleOf(p, p.key)} is not someone you follow.</span><span class="grow"></span>
      <button class="btn ghost sm" onClick=${() => act(() => api.tool('dm_request', { conversation: id, accept: false }), 'Declined').then(() => go('messages'))}>Decline</button>
      <button class="btn primary sm" onClick=${() => act(() => api.tool('dm_request', { conversation: id, accept: true }), 'Accepted')}>Accept</button></div>`}
    <div class="msgs scroller" role="log" aria-label="Messages" aria-live="polite">
      ${m.loading && id ? html`<${Loading}/>` : m.error ? html`<${Err} e=${m.error} retry=${m.reload}/>` : !msgs.length ? html`<${Empty} title="Start the conversation" sub="Messages wait in your outbox until their node is online."/>`
        : html`<${VList} items=${msgs} keyOf=${(x) => x.id} estimate=${64} label="Messages" row=${(x, i) => html`<${Bubble} d=${x} mine=${x.key === me?.key} prev=${msgs[i - 1]} group=${group} gone=${gone}/>`}/>`}
      <div ref=${end}></div>
    </div>
    ${gone ? html`<div class="dm-ended" role="note"><${Icon} n="lock"/><span>You’re no longer in this group</span></div>` : html`<form class="dm-compose" onSubmit=${(e) => { e.preventDefault(); send(); }}>
      <label class="sr" for="dm-in">Message</label>
      ${!conv?.request && html`<${EmojiButton} onPick=${(e) => insert(e)} cls="iconbtn sm"/>`}
      <div class=${'dm-box' + (dp.over ? ' dropping' : '')} ...${dp.zone}>
      <${FileNote} note=${dp.note} onClose=${() => { dp.clearNote(); dmTa.current?.focus(); }}/>
      <textarea id="dm-in" ref=${dmTa} rows="1" placeholder="Start a message" value=${text} disabled=${conv?.request} onPaste=${dp.onPaste}
        onInput=${(e) => { setText(e.target.value); if (dp.note) dp.clearNote(); }} onKeyDown=${(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } }}></textarea></div>
      ${bytes > 1700 && html`<span class=${'left num' + (tooLong ? ' over' : ' warn')} aria-live="polite">${2000 - bytes}</span>`}
      <button class="iconbtn send" aria-label="Send" disabled=${!text.trim() || tooLong}><${Icon} n="send"/></button>
    </form>`}
    ${info && conv && html`<${GroupInfo} conv=${conv} onClose=${() => setInfo(false)}/>`}
    ${ask && html`<${Confirm} title=${'Block ' + handleOf(p, p.key) + '?'} body="They can no longer message you or see your replies on your node." action="Block" danger
      onYes=${() => act(() => api.tool('block', { key: others[0] }), 'Blocked').then((r) => { if (r) removed.author(others[0], true); })} onClose=${() => setAsk(false)}/>`}
  </div>`;
}

// Every message is end-to-end encrypted. Post-quantum = the hybrid X25519 + ML-KEM-768 key exchange is used with every
// member; otherwise someone still runs an older Rocket and gets the classic encryption until they update.
function Encryption({ mode }) {
  const pq = mode === 'post-quantum';
  return html`<span class="enc" tabindex="0" data-tip=${pq ? 'End-to-end encrypted and safe against future quantum computers'
    : 'End-to-end encrypted. Becomes quantum-safe once everyone here runs the latest Rocket'}><${Icon} n="lock"/>${pq ? 'Quantum-safe' : 'Encrypted'}</span>`;
}

function Bubble({ d, mine, prev, group, gone }) {
  const { api, me, profiles } = useApp();
  const [editing, setEditing] = useState(false);
  const [ask, setAsk] = useState(false);
  // Touch screens have no hover: a tap on the bubble shows its menu button.
  const [sel, setSel] = useState(false);
  const st = mine && !d.deleted && DELIVERY[d.delivery];
  const gap = !prev || ms(d.at) - ms(prev.at) > 30 * 60e3;
  const showName = group && !mine && (!prev || prev.key !== d.key);
  const p = profiles.get(d.key);
  const ref = { conversation: d.conversation, id: d.id };
  const items = [];
  if (!gone && !d.deleted && canEditDm(d, me?.key)) items.push(['Edit', 'edit', () => setEditing(true)]);
  if (!gone && canDeleteDm(d, me?.key)) items.push(['Delete for everyone', 'trash', () => setAsk(true), true]);
  return html`<div class=${'bub-row' + (mine ? ' mine' : '') + (sel ? ' sel' : '')}>
    ${gap && html`<div class="day muted sm">${stamp(d.at)}</div>`}
    ${showName && html`<div class="muted sm bub-name">${nameOf({ key: d.key, ...(p || {}) })}</div>`}
    ${editing ? html`<${BubbleEdit} d=${d} onDone=${() => { setEditing(false); setSel(false); }}/>` : html`<div class="bub-line" onClick=${(e) => { if (items.length && !e.target.closest('button,summary,a')) setSel(!sel); }}>
      ${d.deleted ? html`<div class="bub gone"><${Icon} n="block"/>This message was deleted</div>` : html`<div class="bub">
        ${d.untrustedText && html`<div class="bt">${d.untrustedText}</div>`}
        ${d.untrustedPayload != null && html`<details class="payload"><summary data-tip="Structured data sent by an agent">Data</summary><pre>${JSON.stringify(d.untrustedPayload, null, 2)}</pre></details>`}
      </div>`}
      ${items.length > 0 && html`<${Pop} label="Message actions" btn=${html`<${Icon} n="dots"/>`} cls="iconbtn bub-more">
        ${(close) => html`<div class="menu" role="menu">${items.map(([label, icon, fn, danger]) =>
          html`<button role="menuitem" class=${danger ? 'danger' : ''} onClick=${() => { close(false); fn(); }}><${Icon} n=${icon}/>${label}</button>`)}</div>`}
      <//>`}
    </div>`}
    <div class="bub-meta muted sm"><span data-tip=${stamp(d.at)}>${ago(d.at)}</span>
      ${d.editedAt && !d.deleted && html` · <span class="edited" tabindex="0" data-tip=${'Edited ' + stamp(d.editedAt)}>Edited</span>`}
      ${st && html` · <span class=${'dl dl-' + d.delivery} data-tip=${st[2]} tabindex="0"><${Icon} n=${st[0]}/>${st[1]}</span>`}</div>
    ${ask && html`<${Confirm} title="Delete for everyone?" body="The message is replaced with “This message was deleted” for everyone in this conversation. Older Rocket versions may still show it." action="Delete" danger
      onYes=${() => act(() => api.tool('dm_delete', ref), 'Message deleted')} onClose=${() => setAsk(false)}/>`}
  </div>`;
}

/** Inline edit in place of the bubble: Enter saves, Escape cancels. */
function BubbleEdit({ d, onDone }) {
  const { api } = useApp();
  const [text, setText] = useState(d.untrustedText || '');
  const [busy, setBusy] = useState(false);
  const ta = useRef(null);
  const fit = (el) => { el.style.height = 'auto'; el.style.height = Math.min(220, el.scrollHeight + 2) + 'px'; };
  useLayoutEffect(() => { const el = ta.current; if (!el) return; fit(el); el.focus(); el.setSelectionRange(el.value.length, el.value.length); }, []);
  const t = text.trim();
  const save = async () => {
    if (!t || busy) return;
    if (t === d.untrustedText) { onDone(); return; }
    setBusy(true);
    const r = await act(() => api.tool('dm_edit', { conversation: d.conversation, id: d.id, text: t }));
    setBusy(false);
    if (r !== undefined) onDone();
  };
  return html`<div class="bub-edit">
    <label class="sr" for=${'ed-' + d.id}>Edit message</label>
    <textarea id=${'ed-' + d.id} ref=${ta} rows="1" maxlength="1000" value=${text}
      onInput=${(e) => { setText(e.target.value); fit(e.target); }}
      onKeyDown=${(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); save(); } else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onDone(); } }}></textarea>
    <div class="row gap-s end"><span class="muted sm grow">Editing message</span>
      <button class="btn ghost sm" onClick=${onDone}>Cancel</button>
      <button class="btn primary sm" disabled=${!t || busy} onClick=${save}>Save</button></div>
  </div>`;
}
