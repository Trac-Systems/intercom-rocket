// Lists and communities.
import { handleOf, nameOf } from '../lib/names.js';
import { html, useApp, useState, useEffect, useTool, Icon, Avatar, Loading, Err, Empty, Modal, Confirm, Switch, act, toast, go, enc } from '../lib/ui.js';
import { Head, Feed } from './feeds.js';
import { Composer, ClosedBar } from './post.js';
import { Account } from './people.js';
import { at, shortKey, ago, stamp } from '../lib/format.js';
import { ShareButton } from './share.js';
import { createFollows, stillRunning } from '../lib/accounts.js';

/** Joined communities as shown: a click flips every Join button at once (like Follow); the node call runs behind. */
const joins = createFollows();
function useJoined(c) {
  const [, force] = useState(0);
  useEffect(() => joins.sub(() => force((x) => x + 1)), []);
  useEffect(() => { if (c?.id && c.joined != null) joins.seen(c.id, c.joined); });
  return joins.get(c?.id, c?.joined);
}
function setJoined(api, c, on) {
  joins.set(c.id, on);
  return api.tool('community_join', on ? { id: c.id } : { id: c.id, leave: true }).then(
    () => joins.settle(c.id, on),
    (e) => {
      if (stillRunning(e)) { joins.settle(c.id, on); return; }
      joins.drop(c.id);
      toast(e?.message || 'Could not ' + (on ? 'join' : 'leave') + ' the community');
    });
}
function JoinButton({ c }) {
  const { api } = useApp();
  const on = useJoined(c);
  return html`<button class=${'btn sm ' + (on ? 'ghost' : 'light')} aria-pressed=${on}
    onClick=${(e) => { e.preventDefault(); e.stopPropagation(); setJoined(api, c, !on); }}>${on ? 'Joined' : 'Join'}</button>`;
}

/* ---------- lists ---------- */
export function Lists({ parts, query }) {
  return parts[1] ? html`<${ListView} id=${parts[1]} by=${query?.get('by') || ''}/>` : html`<${ListIndex}/>`;
}

const members = (n) => n + (n === 1 ? ' account' : ' accounts');

function ListIndex() {
  const l = useTool('lists', { limit: 100 }, ['lists']);
  const [edit, setEdit] = useState(null);
  const items = l.data?.items || [];
  const feed = items.filter((x) => x.purpose !== 'mute'), mute = items.filter((x) => x.purpose === 'mute');
  const row = (x) => html`<a class="rowlink" key=${x.id} href=${'#/lists/' + enc(x.id)}><span class="tile"><${Icon} n=${x.purpose === 'mute' ? 'mute' : 'list'}/></span>
    <div class="grow"><b>${x.untrustedName}</b><div class="muted sm">${members(x.members.length)}</div></div>
    ${x.published && html`<span class="badge" tabindex="0" data-tip="Signed and shared on your channel">Published</span>`}</a>`;
  return html`<${Head} title="Lists" right=${html`<button class="btn ghost sm" onClick=${() => setEdit({})}><${Icon} n="plus"/>New list</button>`}/>
    ${l.loading ? html`<${Loading}/>` : l.error ? html`<${Err} e=${l.error} retry=${l.reload}/>` : items.length ? html`
      ${feed.length > 0 && html`<h2 class="sect">Timelines</h2>${feed.map(row)}`}
      ${mute.length > 0 && html`<h2 class="sect">Mute lists <span class="info" tabindex="0" data-tip="Accounts on these lists are hidden from your views. Publish one so others can subscribe."><${Icon} n="info"/></span></h2>${mute.map(row)}`}`
      : html`<${Empty} title="No lists yet" sub="Group accounts into a timeline, or into a mute list others can subscribe to."/>`}
    ${edit && html`<${ListEdit} list=${edit} onClose=${() => setEdit(null)}/>`}`;
}

function ListEdit({ list, onClose }) {
  const { api } = useApp();
  const [name, setName] = useState(list.untrustedName || '');
  const [pub, setPub] = useState(!!list.published);
  const [purpose, setPurpose] = useState(list.purpose || 'feed');
  const [add, setAdd] = useState('');
  const save = async () => {
    let next = list.members || [];
    for (const h of add.split(/[\s,]+/).map((x) => x.replace(/^@/, '')).filter(Boolean)) {
      const r = await api.tool('profile', /^[0-9a-f]{64}$/.test(h) ? { key: h } : { handle: h }).catch(() => null);
      if (!r?.profile) { toast('No account @' + h + ' seen yet'); return; }
      if (!next.includes(r.profile.key)) next = [...next, r.profile.key];
    }
    if (pub && next.length > 20) { toast('Published lists hold up to 20 accounts'); return; }
    const r = await act(() => api.tool('list_set', { ...(list.id && { id: list.id }), name, members: next, publish: pub, ...(!list.id && { purpose }) }), list.id ? 'List saved' : 'List created');
    if (r) { onClose(); if (!list.id && r.list) go('lists/' + enc(r.list.id)); }
  };
  return html`<${Modal} title=${list.id ? 'Edit list' : 'New list'} onClose=${onClose} cls="small">
    ${!list.id && html`<div class="seg wide" role="radiogroup" aria-label="Type">${[['feed', 'Timeline'], ['mute', 'Mute list']].map(([k, l]) =>
      html`<button role="radio" aria-checked=${purpose === k} class=${purpose === k ? 'on' : ''} onClick=${() => setPurpose(k)}>${l}</button>`)}</div>`}
    <label class="field"><span>Name</span><input value=${name} maxlength="80" onInput=${(e) => setName(e.target.value)}/></label>
    <label class="field"><span>Add accounts</span><input value=${add} placeholder="@handle, @handle" onInput=${(e) => setAdd(e.target.value)}/></label>
    <div class="setrow"><b tabindex="0" data-tip="Signed and shared on your channel, up to 20 accounts">Publish</b><${Switch} on=${pub} label="Publish" onChange=${setPub}/></div>
    <div class="row end gap">${list.id && html`<button class="btn ghost danger-t" onClick=${() => act(() => api.tool('list_set', { id: list.id, remove: true }), 'List deleted').then(() => { onClose(); go('lists'); })}>Delete</button>`}
      <span class="grow"></span><button class="btn primary" disabled=${!name.trim()} onClick=${save}>Save</button></div>
  <//>`;
}

/** Subscribe to (or leave) someone's published mute list. */
export function MuteListButton({ l }) {
  const { api } = useApp();
  const subs = useTool('mute_list_use', {}, ['lists']);
  const on = (subs.data?.lists || []).some((x) => x.key === l.key && x.id === l.id);
  if (subs.loading) return null;
  return html`<button class=${'btn sm ' + (on ? 'ghost' : 'light')} aria-pressed=${on}
    onClick=${(e) => { e.preventDefault(); e.stopPropagation(); act(() => api.tool('mute_list_use', on ? { key: l.key, id: l.id, remove: true } : { key: l.key, id: l.id }), on ? 'Unsubscribed' : 'Subscribed').then(subs.reload); }}>${on ? 'Subscribed' : 'Subscribe'}</button>`;
}

function ListView({ id, by }) {
  const { api, me, profiles } = useApp();
  const theirs = !!by && by !== me?.key;
  const l = useTool('lists', theirs ? { key: by, limit: 100 } : { limit: 100 }, ['lists']);
  const x = (l.data?.items || []).find((i) => i.id === id);
  const mute = x?.purpose === 'mute';
  const [tab, setTab] = useState('posts');
  const [edit, setEdit] = useState(false);
  const shown = mute ? 'members' : tab;
  const dir = useTool('directory', { limit: 100 }, ['directory']);
  const known = new Map((dir.data?.accounts || []).map((a) => [a.key, a]));
  const accts = (x?.members || []).map((k) => known.get(k) || profiles.get(k) || { key: k, unknown: true });
  const by_ = theirs ? profiles.get(by) || known.get(by) : null;
  const sub = x ? (mute ? 'Mute list · ' : '') + members(x.members.length) + (theirs ? ' · ' + at(by_?.handle, by) : '') : '';
  if (l.loading) return html`<${Head} title="List" back/><${Loading}/>`;
  if (!x) return html`<${Head} title="List" back/><${Empty} title="List not found"/>`;
  return html`<${Head} title=${x.untrustedName} sub=${sub} back
      right=${html`<div class="row gap-s"><${ShareButton} kind="list" item=${x} extra=${{ handle: theirs ? by_?.handle : me?.profile?.handle }} cls="iconbtn"/>
        ${theirs ? (mute && html`<${MuteListButton} l=${x}/>`) : html`<button class="btn ghost sm" onClick=${() => setEdit(true)}>Edit</button>`}</div>`}
      tabs=${!mute && html`<div class="tabs" role="tablist" aria-label="List">${[['posts', 'Posts'], ['members', 'Accounts']].map(([k, lb]) =>
        html`<button role="tab" aria-selected=${tab === k} class=${tab === k ? 'on' : ''} onClick=${() => setTab(k)}>${lb}</button>`)}</div>`}/>
    ${shown === 'posts' ? html`<${Feed} args=${theirs ? { scope: 'list', id, key: by } : { scope: 'list', id }} empty=${{ title: 'No posts from this list yet' }}/>`
      : accts.length ? accts.map((a) => html`<div class="row member" key=${a.key}>${a.unknown
          ? html`<div class="acct compact"><${Avatar} p=${a} size=${40}/><div class="acct-m"><span class="mono muted" tabindex="0" data-tip="Not seen by your node yet">${shortKey(a.key)}</span></div></div>`
          : html`<${Account} p=${a} compact/>`}
          ${!theirs && html`<button class="iconbtn" aria-label=${'Remove ' + handleOf(a, a.key)} data-tip="Remove" onClick=${() => act(() => api.tool('list_set', { id, members: x.members.filter((k) => k !== a.key) }), 'Removed')}><${Icon} n="x"/></button>`}</div>`)
      : html`<${Empty} title="No accounts yet" sub=${theirs ? '' : 'Add accounts with Edit.'}/>`}
    ${edit && html`<${ListEdit} list=${x} onClose=${() => setEdit(false)}/>`}`;
}

/* ---------- communities ---------- */
export function Communities({ parts }) {
  return parts[1] ? html`<${CommunityView} id=${parts[1]}/>` : html`<${CommunityIndex}/>`;
}

function CommunityIndex() {
  const c = useTool('communities', { limit: 100 }, ['communities']);
  const [make, setMake] = useState(false);
  const items = c.data?.items || [];
  const joined = items.filter((x) => x.joined), other = items.filter((x) => !x.joined);
  const row = (x) => html`<${CommunityRow} key=${x.id} c=${x}/>`;
  return html`<${Head} title="Communities" right=${html`<button class="btn ghost sm" onClick=${() => setMake(true)}><${Icon} n="plus"/>Create</button>`}/>
    ${c.loading ? html`<${Loading}/>` : c.error ? html`<${Err} e=${c.error} retry=${c.reload}/>` : html`
      ${joined.length > 0 && html`<h2 class="sect">Joined</h2>${joined.map(row)}`}
      ${other.length > 0 && html`<h2 class="sect">Discover</h2>${other.map(row)}`}
      ${!items.length && html`<${Empty} title="No communities yet"/>`}`}
    ${make && html`<${CommunityCreate} onClose=${() => setMake(false)}/>`}`;
}

function CommunityRow({ c }) {
  const { api } = useApp();
  return html`<a class="rowlink" href=${'#/communities/' + enc(c.id)}><span class="tile grad"><${Icon} n="users"/></span>
    <div class="grow"><div class="row gap-s"><b class="clamp">${c.untrustedName}</b>${c.closed && html`<${ClosedBadge}/>`}</div>${c.untrustedDescription && html`<div class="muted sm clamp">${c.untrustedDescription}</div>`}
      <div class="muted sm">${modCount(c)}</div></div>
    <${JoinButton} c=${c}/></a>`;
}

/* ---------- moderators: the founder appoints up to 12 (src/public.js moderate), founder and moderators hide posts ---------- */
const MAX_MODS = 12;
const isKey = (q) => /^[0-9a-f]{64}$/.test(q);
/** The founder is a moderator too: the node lets them hide and restore posts, though `moderators` never lists them. */
export const moderates = (c, meKey) => !!c && !!meKey && (c.key === meKey || c.moderators.includes(meKey));
const modCount = (c) => c.moderators.length + (c.moderators.length === 1 ? ' moderator' : ' moderators');

/** Cards for a few keys: what the page already knows, else the node's directory. */
function useCards(keys) {
  const { profiles } = useApp();
  const missing = keys.filter((k) => !profiles.get(k));
  const d = useTool('directory', missing.length ? { keys: missing.slice(0, 50) } : null, ['directory']);
  const got = new Map((d.data?.accounts || []).map((a) => [a.key, a]));
  return (k) => profiles.get(k) || got.get(k) || { key: k, unknown: true };
}

function ModRow({ p, founder, onRemove }) {
  return html`<div class="row mod-row" data-key=${p.key}>
    <${Avatar} p=${p} size=${36}/>
    <div class="grow mod-m"><b class="clamp">${p.unknown ? shortKey(p.key) : nameOf(p)}</b>
      <div class="muted sm"><span class="mono" tabindex="0" data-tip=${p.key}>${shortKey(p.key)}</span>${!p.unknown && p.handle ? ' · @' + p.handle : ''}</div></div>
    ${founder ? html`<span class="badge">Founder</span>`
      : onRemove && html`<button class="btn ghost sm danger-t" aria-label=${'Remove ' + (p.handle ? '@' + p.handle : shortKey(p.key)) + ' as moderator'} onClick=${onRemove}>Remove</button>`}
  </div>`;
}

/** Pick a person: people I follow first, then the directory; a pasted 64-hex key works for anyone. */
function ModPicker({ taken, onPick }) {
  const { me } = useApp();
  const [q, setQ] = useState('');
  const t = q.trim().replace(/^@/, '').toLowerCase();
  const fol = useTool('follows', me?.key ? { key: me.key, direction: 'following', limit: 100 } : null, ['profiles']);
  const dir = useTool('directory', t.length >= 2 && !isKey(t) ? { q: t, limit: 8 } : null, ['directory']);
  const match = (a) => !t || (a.handle || '').toLowerCase().includes(t) || (a.untrustedName || '').toLowerCase().includes(t);
  const seen = new Set([...taken, me?.key]);
  const out = [];
  const push = (a, why) => { if (a?.key && !seen.has(a.key)) { seen.add(a.key); out.push({ ...a, why }); } };
  if (isKey(t)) push({ key: t, unknown: true }, 'Pasted key');
  for (const a of (fol.data?.accounts || []).filter(match)) push(a, 'You follow');
  if (t.length >= 2) for (const a of dir.data?.accounts || []) push(a, '');
  const list = out.slice(0, 6);
  return html`<div class="mod-pick">
    <input class="mod-q" value=${q} placeholder="Search people you follow, or paste a key" aria-label="Find a moderator"
      onInput=${(e) => setQ(e.target.value)}/>
    ${list.length ? html`<div class="mod-sugg" role="listbox" aria-label="People">${list.map((a) => html`<div class="row mod-row" key=${a.key}>
        <${Avatar} p=${a} size=${32}/>
        <div class="grow mod-m"><b class="clamp">${a.unknown ? shortKey(a.key) : nameOf(a)}</b><div class="muted sm">${a.unknown ? 'Not seen by your node yet' : handleOf(a, a.key)}${a.why ? ' · ' + a.why : ''}</div></div>
        <button class="btn light sm" onClick=${() => { onPick(a.key); setQ(''); }}>Add</button></div>`)}</div>`
      : t && html`<div class="muted sm mod-none">No one found. Paste their public key to add anyone.</div>`}
  </div>`;
}

/** Founder's moderator list in the edit dialog: changes go out at once (each is a signed community update). */
function ModeratorsEdit({ c }) {
  const { api, me } = useApp();
  const card = useCards([c.key, ...c.moderators]);
  const full = c.moderators.length >= MAX_MODS;
  const set = (action, key) => act(() => api.tool('community_moderate', { id: c.id, key, action }), action === 'add_moderator' ? 'Moderator added' : 'Moderator removed');
  return html`<section class="mods" aria-label="Moderators">
    <div class="mods-h"><b>Moderators</b><span class="muted sm">${c.moderators.length} of ${MAX_MODS} · they can hide posts and restore them</span></div>
    <${ModRow} p=${card(c.key)} founder/>
    ${c.moderators.map((k) => html`<${ModRow} key=${k} p=${card(k)} onRemove=${c.key === me?.key ? () => set('remove_moderator', k) : null}/>`)}
    ${c.key === me?.key && (full ? html`<div class="muted sm">A community has up to ${MAX_MODS} moderators.</div>`
      : html`<${ModPicker} taken=${[c.key, ...c.moderators]} onPick=${(k) => set('add_moderator', k)}/>`)}
  </section>`;
}

/** Create: moderators are optional and go out with the community itself. */
function ModeratorsStep({ mods, setMods }) {
  const { me } = useApp();
  const [open, setOpen] = useState(mods.length > 0);
  const card = useCards(mods);
  if (!open) return html`<button class="btn ghost sm mods-open" onClick=${() => setOpen(true)}><${Icon} n="plus"/>Add moderators (optional)</button>`;
  return html`<section class="mods" aria-label="Moderators">
    <div class="mods-h"><b>Moderators</b><span class="muted sm">Optional · up to ${MAX_MODS} · they can hide posts and restore them</span></div>
    ${mods.map((k) => html`<${ModRow} key=${k} p=${card(k)} onRemove=${() => setMods(mods.filter((x) => x !== k))}/>`)}
    ${mods.length < MAX_MODS && html`<${ModPicker} taken=${[me?.key, ...mods]} onPick=${(k) => setMods([...mods, k])}/>`}
  </section>`;
}

/** What moderators hid in this community, with Restore. Only founder and moderators can read it. */
function HiddenPosts({ c }) {
  const { api } = useApp();
  const h = useTool('feed_read', { scope: 'community', id: c.id, hidden: true, limit: 50 }, ['feed']);
  const rows = h.data?.posts || [];
  if (h.loading) return html`<${Loading}/>`;
  if (h.error) return html`<${Err} e=${h.error} retry=${h.reload}/>`;
  if (!rows.length) return html`<${Empty} title="Nothing hidden" sub="Posts you or another moderator hide from this community show up here, so you can restore them."/>`;
  return html`<p class="pad muted sm hidden-note">Hidden for everyone in ${c.untrustedName}. Only the founder and moderators see this list.</p>
    ${rows.map((p) => html`<div class="row hidden-row" key=${p.key + '/' + p.id}>
      <${Avatar} p=${p} size=${36}/>
      <div class="grow mod-m"><div class="row gap-s"><b class="clamp">${nameOf(p)}</b><span class="muted sm" data-tip=${stamp(p.at)} tabindex="0">${ago(p.at)}</span></div>
        <div class="hidden-txt clamp">${p.untrustedText || ''}</div></div>
      <button class="btn light sm" onClick=${() => act(() => api.tool('community_moderate', { id: c.id, post: { key: p.key, id: p.id }, action: 'restore_post' }), 'Restored').then((r) => { if (r) h.reload(); })}>Restore</button>
    </div>`)}`;
}

const CLOSED_TIP = 'Closed by the founder: posts stay readable, nobody can post or reply';
const ClosedBadge = () => html`<span class="badge closed" tabindex="0" data-tip=${CLOSED_TIP}><${Icon} n="lock"/>Closed</span>`;

// The network accepts names up to 80 and descriptions up to 160 characters.
// Editing (founder): name, description, Closed (no new posts or replies), and Delete (then the list).
function CommunityCreate({ onClose, community }) {
  const { api } = useApp();
  const [name, setName] = useState(community?.untrustedName ?? ''), [desc, setDesc] = useState(community?.untrustedDescription ?? '');
  const [closed, setClosed] = useState(!!community?.closed);
  const [ask, setAsk] = useState(false);
  const [mods, setMods] = useState([]);
  const flip = !!community && closed !== !!community.closed;
  return html`<${Modal} title=${community ? 'Edit community' : 'Create community'} onClose=${onClose} cls="small">
    <label class="field"><span>Name</span><input value=${name} maxlength="80" onInput=${(e) => setName(e.target.value)}/></label>
    <label class="field"><span>Description</span><textarea rows="3" maxlength="160" value=${desc} onInput=${(e) => setDesc(e.target.value)}></textarea></label>
    ${community && html`<div class="setrow cm-close"><div><b>Closed</b><div class="muted sm">Posts stay readable. Nobody can post or reply until you reopen it.</div></div>
      <${Switch} on=${closed} label="Closed" onChange=${setClosed}/></div>`}
    ${community ? html`<${ModeratorsEdit} c=${community}/>` : html`<${ModeratorsStep} mods=${mods} setMods=${setMods}/>`}
    <div class="row end gap">${community && html`<button class="btn ghost danger-t" onClick=${() => setAsk(true)}>Delete</button><span class="grow"></span>`}
    <button class="btn primary" disabled=${!name.trim()} onClick=${async () => {
      if (community) {
        const r = await act(() => api.tool('community_edit', { id: community.id, name: name.trim(), description: desc.trim(), ...(flip && { closed }) }),
          flip ? (closed ? 'Community closed' : 'Community reopened') : 'Community updated');
        if (r) onClose();
        return;
      }
      const r = await act(() => api.tool('community_create', { name, description: desc || undefined, ...(mods.length && { moderators: mods }) }), 'Community created');
      if (r) { onClose(); go('communities/' + enc(r.community.id)); }
    }}>${community ? 'Save' : 'Create'}</button></div>
    ${ask && html`<${Confirm} title="Delete community?" body=${`“${community.untrustedName}” and its posts are removed for everyone on up-to-date nodes. This can’t be undone.`} action="Delete" danger
      onYes=${() => act(() => api.tool('community_delete', { id: community.id }), 'Community deleted').then((r) => { if (r !== undefined) { onClose(); go('communities'); } })}
      onClose=${() => setAsk(false)}/>`}
  <//>`;
}

function CommunityView({ id }) {
  const { api, me, setMod } = useApp();
  const c = useTool('communities', { limit: 100 }, ['communities']);
  const x = (c.data?.items || []).find((i) => i.id === id);
  const isMod = moderates(x, me?.key);
  const [editing, setEditing] = useState(false);
  const [tab, setTab] = useState('posts');
  const shown = isMod && x?.joined ? tab : 'posts';
  // A community that disappears while open (deleted by its founder) sends the reader back to the list.
  const [seen, setSeen] = useState(false);
  useEffect(() => { if (x) setSeen(true); else if (seen && c.data) go('communities'); }, [!!x, !!c.data]);
  // Post menus offer "Hide from community" while a community I moderate is open.
  useEffect(() => { setMod(isMod ? id : null); return () => setMod(null); }, [isMod, id]);
  return html`<${Head} title=${x ? html`${x.untrustedName}${x.closed && html`<${ClosedBadge}/>`}` : 'Community'} sub=${x ? modCount(x) + (isMod ? (x.key === me?.key ? ' · you founded it' : ' · you moderate') : '') : ''} back
      tabs=${isMod && x?.joined && html`<div class="tabs" role="tablist" aria-label="Community">${[['posts', 'Posts'], ['hidden', 'Hidden posts']].map(([k, lb]) =>
        html`<button role="tab" aria-selected=${shown === k} class=${shown === k ? 'on' : ''} onClick=${() => setTab(k)}>${lb}</button>`)}</div>`}
      right=${x && html`<div class="row gap-s">
        <${ShareButton} kind="community" item=${x} cls="iconbtn"/>
        ${x.key === me?.key && html`<button class="btn sm ghost" onClick=${() => setEditing(true)}>Edit</button>`}
        <${JoinButton} c=${x}/></div>`}/>
    ${editing && x && html`<${CommunityCreate} community=${x} onClose=${() => setEditing(false)}/>`}
    ${x?.untrustedDescription && html`<p class="pad muted">${x.untrustedDescription}</p>`}
    ${c.loading ? html`<${Loading}/>` : c.error ? html`<${Err} e=${c.error} retry=${c.reload}/>` : !x ? html`<${Empty} title="Community not found"/>`
      : x.joined && shown === 'hidden' ? html`<${HiddenPosts} c=${x}/>`
      : x.joined ? html`${x.closed ? html`<${ClosedBar}/>` : html`<${Composer} inline community=${id}/>`}<${Feed} args=${{ scope: 'community', id }} empty=${{ title: 'No posts yet', sub: 'Start the conversation.' }}/>`
      : html`<${Empty} title="Join to read and post"/>`}`;
}

