// Agent activity and settings (owner controls, feed tuning, profile, display).
import { handleOf } from '../lib/names.js';
import { EditProfileInline } from './profile-edit.js';
import { html, useApp, useState, useEffect, useTool, usePaged, usePage, Find, VList, Icon, Avatar, Loading, Err, Empty, Switch, act, toast, enc, postHref, profileHref } from '../lib/ui.js';
import { Head } from './feeds.js';
import { PostingNudge, PostingSettings } from './posting.js';
import { RelaySettings } from './relay-replay.js';
import { Rich, Quoted, nameOf } from './post.js';
import { ago, stamp, at, shortKey } from '../lib/format.js';

/* ---------- agent activity ---------- */
const ACTION = {
  post: ['edit', 'Posted'], reply: ['reply', 'Replied'], quote: ['quote', 'Quoted'], repost: ['repost', 'Reposted'], unrepost: ['repost', 'Removed repost'],
  like: ['like', 'Liked'], unlike: ['like', 'Removed like'], follow: ['user', 'Followed'], unfollow: ['user', 'Unfollowed'], dm: ['mail', 'Messaged'], rank: ['spark', 'Ranked'],
};
const AF = [['all', 'All', null], ['posts', 'Posts', ['post', 'reply', 'quote']], ['engage', 'Reactions', ['like', 'unlike', 'repost', 'unrepost', 'follow', 'unfollow']], ['dm', 'Messages', ['dm']], ['rank', 'Ranking', ['rank']]];

export function Agent() {
  const [f, setF] = useState('all');
  const [dmText, setDmText] = useState(false);
  const a = usePaged('agent_activity', dmText ? { includeDmText: true } : {}, (d) => d.items, ['feed', 'dm', 'settings'], (x) => ({ before: Date.parse(x.at), beforeId: x.id }));
  const only = AF.find((x) => x[0] === f)[2];
  const rows = only ? a.rows.filter((x) => only.includes(x.action)) : a.rows;
  // A filter can hide a whole page; keep paging while it shows too little.
  useEffect(() => { if (only && rows.length < 10 && !a.done && !a.loading) a.more(); }, [f, a.rows.length, a.done, a.loading]);
  return html`<${Head} title="Agent activity" right=${html`<a class="btn ghost sm" href="#/settings/agents">Controls</a>`}
      tabs=${html`<div class="tabs" role="tablist" aria-label="Filter">${AF.map(([k, l]) => html`<button role="tab" aria-selected=${f === k} class=${f === k ? 'on' : ''} onClick=${() => setF(k)}>${l}</button>`)}</div>`}/>
    ${f === 'all' && html`<${PostingNudge}/>`}
    ${f === 'dm' && html`<div class="setrow inset"><b tabindex="0" data-tip="Read from the encrypted message store on this node">Show message text</b><${Switch} on=${dmText} label="Show message text" onChange=${setDmText}/></div>`}
    ${a.loading ? html`<${Loading}/>` : a.error ? html`<${Err} e=${a.error} retry=${a.reload}/>`
      : rows.length ? html`<${VList} items=${rows} keyOf=${(x) => x.id} estimate=${110} label="Agent activity" onEnd=${a.more} row=${(x) => html`<${Act} x=${x}/>`}/>`
      : html`<${Empty} title=${only ? 'Nothing here yet' : 'Your agents have not acted yet'}/>`}`;
}

function Act({ x }) {
  const { profiles } = useApp();
  const [icon, verb] = ACTION[x.action] || ['bot', x.action];
  const who = (k) => at(profiles.get(k)?.handle, k);
  const target = x.target ? at(x.target.handle || profiles.get(x.target.key)?.handle, x.target.key)
    : x.recipients?.length ? x.recipients.slice(0, 3).map(who).join(', ') + (x.recipients.length > 3 ? ' +' + (x.recipients.length - 3) : '') : null;
  const href = x.post ? postHref(x.post) : x.conversation ? '#/messages/' + enc(x.conversation) : x.target ? profileHref(x.target.key) : null;
  const own = x.action === 'post' || x.action === 'reply' || x.action === 'quote';
  const text = x.action === 'rank' ? null : x.untrustedText;
  return html`<div class=${'activity a-' + x.action}><span class="nk"><${Icon} n=${icon}/></span>
    <div class="act-m">
      <div class="row gap-s"><b>${verb}</b>${target && html`<span class="muted clamp">${target}</span>`}
        ${x.action === 'rank' && x.label && html`<span class="badge agent">${x.label}</span>`}
        ${x.adj != null && x.adj !== 0 && html`<span class="num muted sm" tabindex="0" data-tip="Score adjustment">${(x.adj > 0 ? '+' : '') + Number(x.adj).toFixed(2)}</span>`}
        <span class="grow"></span>
        <span class="badge" tabindex="0" data-tip=${x.credentialKind === 'app' ? 'Local app credential' : 'Local agent credential'}>${x.agent}</span>
        ${href ? html`<a class="muted sm" href=${href} data-tip=${stamp(x.at)}>${ago(x.at)}</a>` : html`<span class="muted sm" data-tip=${stamp(x.at)}>${ago(x.at)}</span>`}</div>
      ${text && html`<div class="txt"><${Rich} text=${text}/></div>`}
      ${x.action === 'dm' && !text && x.payloadPresent && html`<div class="muted sm">Structured payload</div>`}
      ${x.post && !own && html`<${Quoted} q=${x.post}/>`}
      ${x.untrustedReason && html`<div class="reason"><span class="muted sm">Why</span>${x.untrustedReason}</div>`}
      ${x.action === 'rank' && x.summary && x.summary !== x.untrustedReason && html`<div class="muted sm">${x.summary}</div>`}
    </div></div>`;
}

/* ---------- settings ---------- */
const SECTIONS = [['agents', 'Agents and apps'], ['feed', 'Feed'], ['profile', 'Profile'], ['relays', 'Relays'], ['display', 'Display']];

export function Settings({ parts }) {
  const sec = parts[1] || 'agents';
  return html`<${Head} title="Settings"
      tabs=${html`<div class="tabs" role="tablist" aria-label="Settings">${SECTIONS.map(([k, l]) => html`<a role="tab" aria-selected=${sec === k} class=${sec === k ? 'on' : ''} href=${'#/settings/' + k}>${l}</a>`)}</div>`}/>
    <div class="settings">${sec === 'feed' ? html`<${FeedSettings}/>` : sec === 'profile' ? html`<${ProfileSettings}/>` : sec === 'display' ? html`<${Display}/>` : sec === 'relays' ? html`<${RelaySettings}/>` : html`<${Owner}/>`}</div>`;
}

/* owner controls */
const RULES = [
  ['posting', 'Posting', 'Post, quote, like, repost and vote'],
  ['replies', 'Replies', 'Reply to posts'],
  ['follows', 'Follows', 'Follow and unfollow accounts'],
  ['dm', 'Messages', 'Send direct messages'],
];

function Owner() {
  const { api } = useApp();
  const o = useTool('owner_settings', {}, ['settings']);
  if (o.loading) return html`<${Loading}/>`;
  if (o.error) return html`<${Err} e=${o.error} retry=${o.reload}/>`;
  const { agents = {}, apps = {} } = o.data || {};
  const save = (kind, name, patch) => act(() => api.tool('owner_settings', { set: { [kind]: { [name]: { ...(kind === 'agents' ? agents : apps)[name], ...patch } } } }), 'Saved').then(o.reload);
  const card = (kind, name, r) => html`<section class="card" key=${name} aria-label=${name}>
      <div class="card-h"><${Icon} n=${kind === 'agents' ? 'bot' : 'link'}/><b>${name}</b></div>
      ${RULES.map(([k, l, tip]) => html`<div class="setrow" key=${k}>
        <b tabindex="0" data-tip=${tip}>${l}</b><${Switch} on=${r[k] === true} label=${name + ' ' + l} onChange=${(v) => save(kind, name, { [k]: v })}/></div>`)}
      <${Where} r=${r} label=${name} onSave=${(communities) => save(kind, name, { communities })}/>
      <div class="caps">
        <${Cap} label="Public actions per hour" tip="Posts, replies, reactions and follows share this cap" value=${r.postsPerHour} onSave=${(v) => save(kind, name, { postsPerHour: v })}/>
        <${Cap} label="Messages per hour" value=${r.dmsPerHour} onSave=${(v) => save(kind, name, { dmsPerHour: v })}/>
      </div></section>`;
  return html`
    <${PostingSettings}/>
    <h2 class="sect">Agents</h2>
    <${Cards} map=${agents} kind="agents" card=${card} none="No agents yet."/>
    <h2 class="sect">Apps <span class="info" tabindex="0" data-tip="Other local apps that act through Rocket"><${Icon} n="info"/></span></h2>
    <${Cards} map=${apps} kind="apps" card=${card} none="No apps yet."/>`;
}

// Bounded: at most CARDS_PAGE permission cards at once (each holds a Where picker); a search finds the others by name.
const CARDS_PAGE = 10;
function Cards({ map, kind, card, none }) {
  const [q, setQ] = useState('');
  const all = Object.entries(map);
  const t = q.trim().toLowerCase();
  const hit = t ? all.filter(([name]) => name.toLowerCase().includes(t)) : all;
  const pg = usePage(hit, CARDS_PAGE, t);
  if (!all.length) return html`<p class="muted pad">${none}</p>`;
  return html`${all.length > CARDS_PAGE && html`<div class="find-row"><${Find} value=${q} set=${setQ} label=${'Search ' + kind} placeholder=${'Search ' + kind + ' by name'}/></div>`}
    ${pg.rows.map(([name, r]) => card(kind, name, r))}
    ${!hit.length && html`<p class="muted pad">No ${kind === 'agents' ? 'agent' : 'app'} matches.</p>`}
    ${pg.bar}`;
}

// Where posts and replies may go: everywhere, or only inside chosen communities (for example Kempt's community).
// Bounded: the chosen ones show as chips (at most 20, the rule's limit); adding one is a search over joined
// communities that shows at most 8 matches. Never one row per community.
const WHERE_MAX = 20;
const WHERE_MATCHES = 8;
function Where({ r, label, onSave }) {
  const chosen = Array.isArray(r.communities) ? r.communities.slice(0, WHERE_MAX) : [];
  const [only, setOnly] = useState(chosen.length > 0);
  const [q, setQ] = useState('');
  useEffect(() => setOnly(chosen.length > 0 || only), [chosen.length]);
  const named = useTool('communities', chosen.length ? { ids: chosen, limit: WHERE_MAX } : null, ['communities']);
  // The tool has no exclude: ask for 8 more than are chosen (at most 28), drop the chosen ones, keep 8.
  const found = useTool('communities', only ? { joined: true, limit: WHERE_MATCHES + chosen.length, ...(q.trim() && { query: q.trim() }) } : null, ['communities']);
  if (!(r.posting || r.replies)) return null;
  const nameOf = (id) => (named.data?.items || []).find((x) => x.id === id)?.untrustedName || 'Community ' + id.slice(0, 8) + '…';
  const eligible = (found.data?.items || []).filter((x) => !chosen.includes(x.id));
  const options = eligible.slice(0, WHERE_MATCHES);
  const moreFound = !!found.data?.more || eligible.length > WHERE_MATCHES;
  const add = (id) => { setQ(''); onSave([...chosen, id]); };
  const everywhere = () => { setOnly(false); if (chosen.length) onSave([]); };
  return html`<div class="setrow where"><b tabindex="0" data-tip="With communities picked, posts, replies, likes and reposts work only inside them">Where</b>
    <div class="where-opts">
      <div class="seg sm" role="group" aria-label=${label + ' where'}>
        <button type="button" class=${!only ? 'on' : ''} aria-pressed=${String(!only)} onClick=${everywhere}>Everywhere</button>
        <button type="button" class=${only ? 'on' : ''} aria-pressed=${String(only)} onClick=${() => setOnly(true)}>Only in chosen communities</button>
      </div>
      ${only && html`<div class="where-chips">${chosen.map((id) => html`<span class="chip" key=${id}>${nameOf(id)}
          <button type="button" class="x" aria-label=${'Remove ' + nameOf(id)} onClick=${() => onSave(chosen.filter((x) => x !== id))}><${Icon} n="x"/></button></span>`)}
        ${!chosen.length && html`<span class="muted sm">Until you pick one, agents may still post everywhere.</span>`}</div>
      ${chosen.length < WHERE_MAX ? html`<div class="where-add">
        <input type="search" class="sm" placeholder="Add a community you joined" aria-label=${label + ' add community'} value=${q} maxlength="80" onInput=${(e) => setQ(e.target.value)}/>
        ${options.length ? html`<div class="where-found">${options.map((x) => html`<button type="button" class="btn ghost sm" key=${x.id} onClick=${() => add(x.id)}>${x.untrustedName}</button>`)}
          ${moreFound ? html`<span class="muted sm">Type to narrow down</span>` : null}</div>`
          : html`<span class="muted sm">${found.loading ? '' : q.trim() ? 'No joined community matches' : 'No other joined communities'}</span>`}</div>`
        : html`<span class="muted sm">${WHERE_MAX} communities is the most</span>`}`}
    </div></div>`;
}

function Cap({ label, tip, value, onSave }) {
  const [v, setV] = useState(value ?? '');
  useEffect(() => setV(value ?? ''), [value]);
  const id = 'cap-' + label.replace(/\W/g, '');
  return html`<label class="cap" for=${id}><span class="muted sm" data-tip=${tip}>${label}</span>
    <input id=${id} type="number" min="0" max="1000" inputmode="numeric" value=${v} onInput=${(e) => setV(e.target.value)}
      onChange=${() => { const n = Math.max(0, Math.min(1000, parseInt(v, 10) || 0)); if (n !== value) onSave(n); }}/></label>`;
}

/* feed tuning */
const WORDS_PAGE = 25; // muted word chips at once (the node keeps up to 500)
const OWN_LISTS_PAGE = 20;
const WEIGHTS = [
  ['reply', 'Replies', 5], ['quote', 'Quotes', 5], ['share', 'Shares', 2.118], ['repost', 'Reposts', 1], ['like', 'Likes', 0.708],
  ['click', 'Opens', 0.274], ['link', 'Link clicks', 0.2], ['dwell', 'Dwell', 0.05], ['report', 'Reports', -234],
];

function FeedSettings() {
  const { api } = useApp();
  const r = useTool('ranking_settings', {}, ['settings']);
  const k = useTool('keyword_mutes', {}, ['settings']);
  const [w, setW] = useState(null);
  const [word, setWord] = useState('');
  useEffect(() => { if (r.data) setW(r.data.weights); }, [r.data]);
  const words = k.data?.keywords || [];
  const [wq, setWq] = useState('');
  const wt = wq.trim().toLowerCase();
  const shownWords = usePage(wt ? words.filter((x) => x.toLowerCase().includes(wt)) : words, WORDS_PAGE, wt);
  const dirty = w && r.data && WEIGHTS.some(([n]) => w[n] !== r.data.weights[n]);
  return html`
    <h2 class="sect">Muted words</h2>
    <section class="card">
      <form class="row gap" onSubmit=${(e) => { e.preventDefault(); const x = word.trim(); if (x) act(() => api.tool('keyword_mutes', { add: [x] })).then(() => { setWord(''); k.reload(); }); }}>
        <label class="sr" for="mw">Add muted word</label>
        <input id="mw" class="grow" placeholder="Word, #tag or $ticker" value=${word} maxlength="60" onInput=${(e) => setWord(e.target.value)}/>
        <button class="btn light" disabled=${!word.trim()}>Mute</button>
      </form>
      ${words.length > WORDS_PAGE && html`<div class="find-row"><${Find} value=${wq} set=${setWq} label="Search muted words" placeholder=${'Search ' + words.length + ' muted words'}/></div>`}
      ${shownWords.rows.length > 0 && html`<div class="chips">${shownWords.rows.map((x) => html`<span class="chip" key=${x}>${x}<button class="x" aria-label=${'Unmute ' + x}
        onClick=${() => act(() => api.tool('keyword_mutes', { remove: [x] })).then(k.reload)}><${Icon} n="x"/></button></span>`)}</div>`}
      ${wt && !shownWords.rows.length && html`<p class="muted sm">No muted word matches.</p>`}
      ${shownWords.bar}
    </section>
    <${MuteLists}/>
    <${TrustSeeds} r=${r}/>
    <h2 class="sect">For you ranking <span class="info" tabindex="0" data-tip="Each signal your node sees is multiplied by its weight. Defaults follow X's published ratios."><${Icon} n="info"/></span></h2>
    <section class="card">
      ${!w ? html`<${Loading}/>` : WEIGHTS.map(([n, label, def]) => html`<div class="wrow" key=${n}>
        <label for=${'w-' + n}>${label}</label>
        <input id=${'w-' + n} type="range" min=${n === 'report' ? -500 : 0} max=${n === 'report' ? 0 : 20} step=${n === 'report' ? 1 : 0.05}
          value=${w[n] ?? def} onInput=${(e) => setW({ ...w, [n]: +e.target.value })}/>
        <span class="num wv">${Number(w[n] ?? def).toFixed(n === 'report' ? 0 : 2)}</span></div>`)}
      <div class="row end gap">
        <button class="btn ghost" onClick=${() => setW(Object.fromEntries(WEIGHTS.map(([n, , d]) => [n, d])))}>Defaults</button>
        <button class="btn primary" disabled=${!dirty} onClick=${() => act(() => api.tool('ranking_settings', { weights: w }), 'Ranking saved').then(r.reload)}>Save</button>
      </div>
    </section>`;
}

/** Mute lists this node subscribes to (yours and others'), with unsubscribe. */
function MuteLists() {
  const { api, me, profiles } = useApp();
  const subs = useTool('mute_list_use', {}, ['lists']);
  const mine = useTool('lists', { limit: 100 }, ['lists']);
  const rows = subs.data?.lists || [];
  const own = (mine.data?.items || []).filter((l) => l.purpose === 'mute');
  const ownPage = usePage(own, OWN_LISTS_PAGE);
  return html`<h2 class="sect">Mute lists <span class="info" tabindex="0" data-tip="Accounts on these lists are hidden from your views"><${Icon} n="info"/></span>
      <span class="grow"></span><a class="btn ghost sm" href="#/lists">Lists</a></h2>
    <section class="card">
      ${subs.loading ? html`<${Loading}/>` : subs.error ? html`<${Err} e=${subs.error} retry=${subs.reload}/>`
        : rows.length || own.length ? html`
          ${ownPage.rows.map((l) => html`<a class="setrow lrow" key=${'o' + l.id} href=${'#/lists/' + enc(l.id)}><div><b>${l.untrustedName}</b><div class="muted sm">Yours · ${l.members.length} ${l.members.length === 1 ? 'account' : 'accounts'}</div></div><${Icon} n="back" cls="fwd"/></a>`)}
          ${ownPage.bar}
          ${rows.filter((x) => x.key !== me?.key).map((x) => html`<${SubRow} key=${x.key + x.id} x=${x} by=${profiles.get(x.key)} onDone=${subs.reload}/>`)}`
        : html`<p class="muted sm">Subscribe to a mute list from someone's profile.</p>`}
    </section>`;
}

function SubRow({ x, by, onDone }) {
  const { api } = useApp();
  const l = useTool('lists', { key: x.key, limit: 100 }, ['lists']);
  const list = (l.data?.items || []).find((i) => i.id === x.id);
  return html`<div class="setrow">
    <a class="grow lrow" href=${'#/lists/' + enc(x.id) + '?by=' + x.key}><b>${list?.untrustedName || 'Mute list'}</b><div class="muted sm">${at(by?.handle, x.key)}${list ? ' · ' + list.members.length + (list.members.length === 1 ? ' account' : ' accounts') : ''}</div></a>
    <button class="btn ghost sm" onClick=${() => act(() => api.tool('mute_list_use', { key: x.key, id: x.id, remove: true }), 'Unsubscribed').then(onDone)}>Unsubscribe</button></div>`;
}

/** Trust seeds: the accounts personal trust starts from (whose reports, notes and posts count). */
function TrustSeeds({ r }) {
  const { api, me, profiles } = useApp();
  const [add, setAdd] = useState('');
  const seeds = r.data?.trustSeeds || [];
  const save = async (next) => { const x = await act(() => api.tool('ranking_settings', { trustSeeds: next }), 'Trust updated'); if (x !== undefined) r.reload(); return x; };
  const submit = async (e) => {
    e.preventDefault();
    const h = add.trim().replace(/^@/, '');
    if (!h) return;
    const p = await api.tool('profile', /^[0-9a-f]{64}$/.test(h) ? { key: h } : { handle: h }).then((d) => d.profile, () => null);
    if (!p) { toast('No account @' + h + ' seen yet'); return; }
    if (seeds.includes(p.key)) { setAdd(''); return; }
    if (seeds.length >= 16) { toast('Up to 16 accounts'); return; }
    if (await save([...seeds, p.key]) !== undefined) setAdd('');
  };
  return html`<h2 class="sect">Trusted accounts <span class="info" tabindex="0" data-tip="Trust starts from these accounts and spreads to whom they follow. It decides whose reports, notes and mute lists count."><${Icon} n="info"/></span></h2>
    <section class="card">
      ${r.loading ? html`<${Loading}/>` : html`
        ${seeds.map((k) => {
          const p = { key: k, ...(profiles.get(k) || {}) };
          const known = !!(p.handle || p.untrustedName);
          return html`<div class="setrow seed" key=${k}>
            <a class="row gap-s grow" href=${profileHref(k)}><${Avatar} p=${p} size=${28}/>
              ${k === me?.key ? html`<b>You</b>` : known ? html`<span><b>${nameOf(p)}</b> <span class="muted sm">${handleOf(p, k)}</span></span>` : html`<span class="mono muted" tabindex="0" data-tip="Not seen by your node yet">${shortKey(k)}</span>`}</a>
            <button class="iconbtn" aria-label=${'Stop trusting ' + (k === me?.key ? 'yourself' : handleOf(p, k))} data-tip="Remove" onClick=${() => save(seeds.filter((x) => x !== k))}><${Icon} n="x"/></button></div>`;
        })}
        <form class="row gap" onSubmit=${submit}>
          <label class="sr" for="ts">Add trusted account</label>
          <input id="ts" class="grow" placeholder="@handle or key" value=${add} onInput=${(e) => setAdd(e.target.value)}/>
          <button class="btn light" disabled=${!add.trim()}>Trust</button>
        </form>`}
    </section>`;
}

function ProfileSettings() {
  return html`<${EditProfileInline}/>`;
}

function Display() {
  const { theme, setTheme, api } = useApp();
  return html`<section class="card">
    <div class="setrow"><div><b>Theme</b></div>
      <div class="seg" role="radiogroup" aria-label="Theme">${[['system', 'System'], ['dark', 'Dark'], ['light', 'Light']].map(([k, l]) =>
        html`<button role="radio" aria-checked=${theme === k} class=${theme === k ? 'on' : ''} onClick=${() => setTheme(k)}>${l}</button>`)}</div></div>
    <div class="setrow"><b tabindex="0" data-tip="Open Rocket from AgentHub or run rocket open to sign in again">Sign out of this browser</b>
      <button class="btn ghost" onClick=${() => act(() => api.endSession()).then(() => location.reload())}>Sign out</button></div>
  </section>`;
}
