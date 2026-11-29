// Lists and communities.
import { html, useApp, useState, useEffect, useTool, Icon, Loading, Err, Empty, Modal, Switch, act, toast, go, enc } from '../lib/ui.js';
import { Head, Feed } from './feeds.js';
import { Composer } from './post.js';
import { Account } from './people.js';
import { at } from '../lib/format.js';

/* ---------- lists ---------- */
export function Lists({ parts }) {
  return parts[1] ? html`<${ListView} id=${parts[1]}/>` : html`<${ListIndex}/>`;
}

function ListIndex() {
  const { me, profiles } = useApp();
  const l = useTool('lists', {}, ['lists']);
  const [edit, setEdit] = useState(null);
  const items = l.data?.items || [];
  return html`<${Head} title="Lists" right=${html`<button class="btn ghost sm" onClick=${() => setEdit({})}><${Icon} n="plus"/>New list</button>`}/>
    ${l.loading ? html`<${Loading}/>` : l.error ? html`<${Err} e=${l.error} retry=${l.reload}/>` : items.length ? items.map((x) => html`
      <a class="rowlink" key=${x.id} href=${'#/lists/' + enc(x.id)}><span class="tile"><${Icon} n="list"/></span>
        <div class="grow"><b>${x.untrustedName}</b><div class="muted sm">${x.members.length} members${x.key !== me?.key ? ' · by ' + at(profiles.get(x.key)?.handle, x.key) : ''}</div></div>
        ${x.published && html`<span class="badge" data-tip="Signed and shared on your channel">Published</span>`}</a>`)
      : html`<${Empty} title="No lists yet" sub="Group accounts into a timeline of their own."/>`}
    ${edit && html`<${ListEdit} list=${edit} onClose=${() => setEdit(null)}/>`}`;
}

function ListEdit({ list, onClose }) {
  const { api } = useApp();
  const [name, setName] = useState(list.untrustedName || '');
  const [pub, setPub] = useState(!!list.published);
  const [add, setAdd] = useState('');
  const save = async () => {
    let members = list.members || [];
    for (const h of add.split(/[\s,]+/).map((x) => x.replace(/^@/, '')).filter(Boolean)) {
      const r = await api.tool('profile', /^[0-9a-f]{64}$/.test(h) ? { key: h } : { handle: h }).catch(() => null);
      if (r?.profile && !members.includes(r.profile.key)) members = [...members, r.profile.key];
    }
    if (pub && members.length > 20) { toast('Published lists hold up to 20 members'); return; }
    const r = await act(() => api.tool('list_set', { id: list.id, name, members, publish: pub }), list.id ? 'List saved' : 'List created');
    if (r) { onClose(); if (!list.id && r.list) go('lists/' + enc(r.list.id)); }
  };
  return html`<${Modal} title=${list.id ? 'Edit list' : 'New list'} onClose=${onClose} cls="small">
    <label class="field"><span>Name</span><input value=${name} maxlength="40" onInput=${(e) => setName(e.target.value)}/></label>
    <label class="field"><span>Add members</span><input value=${add} placeholder="@handle, @handle" onInput=${(e) => setAdd(e.target.value)}/></label>
    <div class="setrow"><div><b>Publish</b><div class="muted sm">Signed and shared, up to 20 members</div></div><${Switch} on=${pub} label="Publish" onChange=${setPub}/></div>
    <div class="row end gap">${list.id && html`<button class="btn ghost danger-t" onClick=${() => act(() => api.tool('list_set', { id: list.id, remove: true }), 'List deleted').then(() => { onClose(); go('lists'); })}>Delete</button>`}
      <span class="grow"></span><button class="btn primary" disabled=${!name.trim()} onClick=${save}>Save</button></div>
  <//>`;
}

function ListView({ id }) {
  const { api, me } = useApp();
  const l = useTool('lists', {}, ['lists']);
  const x = (l.data?.items || []).find((i) => i.id === id);
  const [tab, setTab] = useState('posts');
  const [edit, setEdit] = useState(false);
  const mine = !x || x.key === me?.key;
  const members = useTool('directory', { limit: 100 }, ['directory']);
  const accts = (members.data?.accounts || []).filter((a) => x?.members.includes(a.key));
  return html`<${Head} title=${x?.untrustedName || 'List'} sub=${x ? x.members.length + ' members' : ''} back
      right=${x && mine && html`<button class="btn ghost sm" onClick=${() => setEdit(true)}>Edit</button>`}
      tabs=${html`<div class="tabs" role="tablist" aria-label="List">${[['posts', 'Posts'], ['members', 'Members']].map(([k, lb]) =>
        html`<button role="tab" aria-selected=${tab === k} class=${tab === k ? 'on' : ''} onClick=${() => setTab(k)}>${lb}</button>`)}</div>`}/>
    ${tab === 'posts' ? html`<${Feed} args=${{ scope: 'list', id }} empty=${{ title: 'No posts from this list yet' }}/>`
      : accts.length ? accts.map((a) => html`<div class="row member" key=${a.key}><${Account} p=${a} compact/>
          ${mine && html`<button class="iconbtn" aria-label=${'Remove ' + at(a.handle, a.key)} data-tip="Remove" onClick=${() => act(() => api.tool('list_set', { id, members: x.members.filter((k) => k !== a.key) }), 'Removed')}><${Icon} n="x"/></button>`}</div>`)
      : html`<${Empty} title="No members"/>`}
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
      ${!items.length && html`<${Empty} title="No communities seen yet" sub="Create one, or wait for others to appear on the network."/>`}`}
    ${make && html`<${CommunityCreate} onClose=${() => setMake(false)}/>`}`;
}

function CommunityRow({ c }) {
  const { api } = useApp();
  return html`<a class="rowlink" href=${'#/communities/' + enc(c.id)}><span class="tile grad"><${Icon} n="users"/></span>
    <div class="grow"><b>${c.untrustedName}</b>${c.untrustedDescription && html`<div class="muted sm clamp">${c.untrustedDescription}</div>`}
      <div class="muted sm">${c.moderators.length} ${c.moderators.length === 1 ? 'moderator' : 'moderators'}</div></div>
    <button class=${'btn sm ' + (c.joined ? 'ghost' : 'light')} onClick=${(e) => { e.preventDefault(); act(() => api.tool('community_join', c.joined ? { id: c.id, leave: true } : { id: c.id }), c.joined ? 'Left' : 'Joined'); }}>${c.joined ? 'Joined' : 'Join'}</button></a>`;
}

function CommunityCreate({ onClose }) {
  const { api } = useApp();
  const [name, setName] = useState(''), [desc, setDesc] = useState('');
  return html`<${Modal} title="Create community" onClose=${onClose} cls="small">
    <label class="field"><span>Name</span><input value=${name} maxlength="40" onInput=${(e) => setName(e.target.value)}/></label>
    <label class="field"><span>Description</span><textarea rows="3" maxlength="200" value=${desc} onInput=${(e) => setDesc(e.target.value)}></textarea></label>
    <div class="row end"><button class="btn primary" disabled=${!name.trim()} onClick=${async () => {
      const r = await act(() => api.tool('community_create', { name, description: desc || undefined }), 'Community created');
      if (r) { onClose(); go('communities/' + enc(r.community.id)); }
    }}>Create</button></div>
  <//>`;
}

function CommunityView({ id }) {
  const { api, me, setMod } = useApp();
  const c = useTool('communities', { limit: 100 }, ['communities']);
  const x = (c.data?.items || []).find((i) => i.id === id);
  const isMod = !!x && x.moderators.includes(me?.key);
  // Post menus offer "Hide from community" while a community I moderate is open.
  useEffect(() => { setMod(isMod ? id : null); return () => setMod(null); }, [isMod, id]);
  return html`<${Head} title=${x?.untrustedName || 'Community'} sub=${x ? x.moderators.length + (x.moderators.length === 1 ? ' moderator' : ' moderators') : ''} back
      right=${x && html`<button class=${'btn sm ' + (x.joined ? 'ghost' : 'light')} onClick=${() => act(() => api.tool('community_join', x.joined ? { id, leave: true } : { id }))}>${x.joined ? 'Joined' : 'Join'}</button>`}/>
    ${x?.untrustedDescription && html`<p class="pad muted">${x.untrustedDescription}</p>`}
    ${x?.joined && html`<${Composer} inline community=${id}/>`}
    <${Feed} args=${{ scope: 'community', id }} empty=${{ title: 'No posts yet', sub: x?.joined ? 'Start the conversation.' : 'Join to post.' }}/>`;
}
