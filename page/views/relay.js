// Relays in the feed: the Relay card on a Relay post (scheduled / live / ended), the live bar above Home, the
import { nameOf as sharedName, handleOf } from '../lib/names.js';
// composer's Start / Schedule sheet and the deep-link page (#/relay/<id>).
import { html, useApp, useState, useEffect, useMemo, useTool, usePage, Icon, Avatar, Modal, Confirm, Switch, Loading, Empty, act, toast, go } from '../lib/ui.js';
import { count, at } from '../lib/format.js';
import { TITLE_MAX, whenLabel, relative, validateSchedule, dateBounds, defaultStart, localInputs, editChanges, zoneId, zoneLabel, lengthLabel, stage, listening } from '../lib/relay-format.js';
import { joinRelay, session, useSession, patch, openStart, useRelaySupport } from './relay-store.js';
import { ShareButton } from './share.js';
import { Head } from './feeds.js';
export { openStart };

const KIND = { voice: ['relay', 'Voice'], video: ['video', 'Video'] };
const nameOf = (p) => sharedName(p, { atHandle: true });


/** Small badges: kind, private, REC. */
export function RelayBadges({ relay, live }) {
  if (!relay) return null;
  return html`<span class="rbadges">
    ${live && html`<span class="rpill onair"><span class="rdot" aria-hidden="true"></span>Live</span>`}
    <span class="badge rk"><${Icon} n=${KIND[relay.kind]?.[0] || 'relay'}/>${KIND[relay.kind]?.[1] || 'Voice'}</span>
    ${relay.audience === 'private' && html`<span class="badge rk" data-tip="Private Relay: invited people only, end-to-end encrypted" tabindex="0"><${Icon} n="lock"/>Private</span>`}
    ${relay.record && relay.state !== 'ended' && html`<span class="badge rec" data-tip="The host records this Relay" tabindex="0"><span class="rdot" aria-hidden="true"></span>REC</span>`}
  </span>`;
}

/** Overlapping avatars (stage or listeners). */
export const Faces = ({ people, size = 24, max = 4 }) => html`<span class="faces" aria-hidden="true">${(people || []).slice(0, max).map((p) => html`<${Avatar} key=${p.key} p=${p} size=${size}/>`)}</span>`;

/**
 * The card on a Relay post. Reads the live state with `relay_show` (refreshed on the `relays` area); a node without
 * Relays still shows what the post carries.
 */
export function RelayCard({ post, compact }) {
  const { api } = useApp();
  const att = post.relay;
  const ok = useRelaySupport();
  const s = useTool('relay_show', att?.id && ok ? { id: att.id } : null, ['relays']);
  const sess = useSession();
  const [busy, setBusy] = useState(false);
  const [ask, setAsk] = useState(null);
  const relay = s.data?.relay || null;
  const r = relay || { id: att.id, title: att.title, kind: att.kind, startsAt: att.startsAt, record: att.record, state: att.startsAt && Date.parse(att.startsAt) > Date.now() ? 'scheduled' : 'unknown', audience: 'public' };
  const state = r.state;
  const isLive = state === 'live' || state === 'reconnecting';
  const inIt = sess.id === r.id;
  const stop = (e) => e.stopPropagation();
  const remind = async () => {
    setBusy(true);
    const on = !r.reminder;
    const d = await act(() => api.tool('relay_reminder', { id: r.id, on }), on ? 'We’ll remind you when it starts' : 'Reminder removed');
    setBusy(false);
    if (d) { s.reload(); if (on) askNotify(); }
  };
  const people = relay ? stage(relay) : [];
  return html`<div class=${'rcard s-' + state + (compact ? ' compact' : '')} onClick=${stop} role="group" aria-label=${'Relay: ' + r.title}>
    <div class="rc-top">
      <span class="rc-kind"><${Icon} n=${KIND[r.kind]?.[0] || 'relay'}/>Relay</span>
      <${RelayBadges} relay=${r} live=${isLive}/>
      ${state === 'ended' && html`<span class="badge">Ended</span>`}
      ${state === 'cancelled' && html`<span class="badge bad">Cancelled</span>`}
    </div>
    <div class="rc-title">${r.title}</div>
    ${state === 'scheduled' && html`<div class="rc-when"><${Icon} n="clock"/><span><b>${whenLabel(r.startsAt)}</b><span class="muted"> · ${relative(r.startsAt)}</span></span></div>`}
    ${relay && html`<div class="rc-host">
      ${isLive ? html`<${Faces} people=${people} size=${26}/><span class="muted sm">${people.length > 1 ? nameOf(relay.host) + ' and ' + (people.length - 1) + ' more' : nameOf(relay.host)} · ${listening(relay.listenerCount)}</span>`
        : html`<${Avatar} p=${relay.host} size=${22}/><span class="muted sm">${nameOf(relay.host)} ${state === 'scheduled' ? 'is hosting' : 'hosted'}</span>`}
    </div>`}
    <div class="rc-acts">
      ${state === 'scheduled' && relay && html`
        <button class=${'btn sm ' + (r.reminder ? 'ghost on' : 'light')} aria-pressed=${!!r.reminder} disabled=${busy} onClick=${remind}>
          <${Icon} n=${r.reminder ? 'check' : 'bell'}/>${r.reminder ? 'Reminder set' : 'Set reminder'}</button>
        ${r.reminderCount > 0 && html`<span class="muted sm">${count(r.reminderCount)} ${r.reminderCount === 1 ? 'person' : 'people'} set a reminder</span>`}
        ${relay.me?.role === 'host' && html`<button class="btn sm primary" onClick=${() => act(() => api.tool('relay_start', { id: r.id })).then((d) => d && joinRelay(api, r.id))}>Start now</button>
          <button class="btn sm ghost" onClick=${() => openStart({ edit: relay })}><${Icon} n="edit"/>Edit</button>
          <button class="btn sm ghost danger-t" onClick=${() => setAsk('cancel')}>Cancel Relay</button>`}`}
      ${isLive && html`<button class="btn sm primary" onClick=${() => joinRelay(api, r.id)}><${Icon} n=${r.kind === 'video' ? 'video' : 'relay'}/>${inIt ? 'Open' : 'Join'}</button>`}
      ${state === 'ended' && (relay?.recording?.available
        ? html`<a class="btn sm light" href=${'#/relay/' + encodeURIComponent(r.id) + '/replay'}><${Icon} n="play"/>Play recording</a><span class="muted sm">${lengthLabel(relay.recording.durationMs)}</span>`
        : html`<span class="muted sm">No recording</span>`)}
      <span class="grow"></span>
      ${!compact && html`<${ShareButton} kind="post" item=${post} cls="iconbtn"/>`}
    </div>
    ${ask === 'cancel' && html`<${Confirm} title="Cancel this Relay?" body="People who set a reminder see it as cancelled." action="Cancel Relay" danger
      onClose=${() => setAsk(null)} onYes=${() => act(() => api.tool('relay_cancel', { id: r.id }), 'Relay cancelled').then(s.reload)}/>`}
  </div>`;
}

/** Ask once for browser notifications (reminders); inside a frame the browser may refuse quietly. */
function askNotify() {
  try { if (typeof Notification === 'function' && Notification.permission === 'default') Notification.requestPermission().catch(() => {}); } catch { /* */ }
}

/** Bubbles of live Relays above Home: people I follow first, my private Relays too. Hidden when there are none. */
export function LiveBar() {
  const { api } = useApp();
  const ok = useRelaySupport();
  const l = useTool('relay_list', ok ? { scope: 'live', limit: 12 } : null, ['relays']);
  const sess = useSession();
  const rows = l.data?.relays || [];
  if (!rows.length) return null;
  return html`<section class="livebar" aria-label="Live Relays">
    <div class="lb-h"><span class="rdot" aria-hidden="true"></span><b>Live on Rocket</b></div>
    <div class="lb-row" role="list">${rows.map((r) => html`<button key=${r.id} role="listitem" class=${'lb-i' + (sess.id === r.id ? ' on' : '')}
        onClick=${() => joinRelay(api, r.id)} aria-label=${`${r.title}, hosted by ${nameOf(r.host)}, ${listening(r.listenerCount)}${r.audience === 'private' ? ', private' : ''}. Join`}>
      <span class="lb-av"><${Avatar} p=${r.host} size=${52}/>${r.audience === 'private' && html`<span class="lb-lock"><${Icon} n="lock"/></span>`}</span>
      <span class="lb-t clamp2">${r.title}</span>
      <span class="muted sm lb-c"><${Icon} n=${r.kind === 'video' ? 'video' : 'relay'}/>${count(r.listenerCount) || '0'}</span>
    </button>`)}</div>
  </section>`;
}

/** Composer button (mic-wave icon). */
export function RelayButton({ onBefore }) {
  if (useRelaySupport() !== true) return null;
  return html`<button class="iconbtn sm" type="button" aria-label="Start a Relay" data-tip="Relay"
    onClick=${() => { onBefore?.(); openStart({}); }}><${Icon} n="relay"/></button>`;
}

/** Shown on a node without Relays (Rocket 0.1.15 and older). */
export const NO_RELAYS = { title: 'Relays aren’t available on this node yet', sub: 'Update Rocket to start, join and replay Relays.' };

const SPEAK = [['everyone', 'Everyone'], ['following', 'People you follow'], ['invited', 'Only people you invite']];

/**
 * Start now | Schedule. Times are typed in local time and sent as ISO UTC.
 * `edit` (a scheduled Relay I host): edit mode with `relay_edit` — title, start time, record, agent comments and who
 * can ask to speak; kind and audience are fixed after creation and shown read-only. Only changed fields are sent; an
 * unchanged start time is not re-checked (a host who is running late can still fix the title).
 */
export function RelayStartModal({ onClose, edit }) {
  const { api, profiles, me } = useApp();
  const orig = useMemo(() => edit && { title: edit.title, record: !!edit.record, allowAgentComments: edit.allowAgentComments !== false,
    speakRequests: edit.speakRequests || 'everyone', ...(edit.startsAt ? localInputs(edit.startsAt) : defaultStart()) }, [edit?.id]);
  const [f, setF] = useState(() => (edit ? { ...orig, kind: edit.kind, audience: edit.audience, when: 'later', invite: [] }
    : { title: '', kind: 'voice', audience: 'public', record: false, allowAgentComments: true, speakRequests: 'everyone', when: 'now', ...defaultStart(), invite: [] }));
  const [busy, setBusy] = useState(false);
  const [tried, setTried] = useState(false);
  const set = (p) => setF((o) => ({ ...o, ...p }));
  const n = [...f.title].length;
  const titleOk = f.title.trim().length > 0 && n <= TITLE_MAX;
  const timeSame = !!edit && f.date === orig.date && f.time === orig.time;
  const v = f.when !== 'later' ? { ok: true } : timeSame ? { ok: true, iso: edit.startsAt, same: true } : validateSchedule({ date: f.date, time: f.time });
  const changes = edit ? editChanges(orig, { ...f, title: f.title.trim() }, v) : null;
  const ok = titleOk && v.ok && !busy && (edit ? Object.keys(changes).length > 0 : f.audience === 'public' || f.invite.length > 0 || f.when === 'now');
  const bounds = dateBounds();
  const zone = zoneId();
  const submit = async (e) => {
    e?.preventDefault();
    setTried(true);
    if (!ok) return;
    setBusy(true);
    if (edit) {
      const d = await act(() => api.tool('relay_edit', { id: edit.id, ...changes }), 'Relay updated');
      setBusy(false);
      if (d) onClose();
      return;
    }
    const base = { title: f.title.trim(), kind: f.kind, audience: f.audience, record: f.record, allowAgentComments: f.allowAgentComments, speakRequests: f.speakRequests, ...(f.audience === 'private' && { invite: f.invite }) };
    if (f.when === 'later') {
      const d = await act(() => api.tool('relay_schedule', { ...base, startsAt: v.iso }), 'Relay scheduled for ' + whenLabel(v.iso));
      setBusy(false);
      if (d) onClose();
    } else {
      const d = await act(() => api.tool('relay_start', base));
      setBusy(false);
      if (d?.relay) { onClose(); joinRelay(api, d.relay.id); }
    }
  };
  const seg = (name, val, opts) => html`<div class="seg" role="radiogroup" aria-label=${name}>${opts.map(([k, l, ic]) => html`<button type="button" role="radio" key=${k}
      aria-checked=${val === k} class=${val === k ? 'on' : ''} onClick=${() => set({ [name === 'Kind' ? 'kind' : name === 'Audience' ? 'audience' : 'when']: k })}>${ic && html`<${Icon} n=${ic}/>`}${l}</button>`)}</div>`;
  const fixed = (label, icon, text, hint) => html`<div class="rs-f"><span class="rs-l">${label}</span>
    <div class="rs-ro" aria-label=${label + ': ' + text + '. ' + hint}><${Icon} n=${icon}/><b>${text}</b><span class="muted sm">${hint}</span></div></div>`;
  return html`<${Modal} title=${edit ? 'Edit Relay' : f.when === 'later' ? 'Schedule a Relay' : 'Start a Relay'} onClose=${onClose} cls="relay-start">
    <form class="rs" onSubmit=${submit}>
      <label class="rs-f" for="rs-title"><span class="rs-l">Title</span>
        <input id="rs-title" value=${f.title} maxlength=${TITLE_MAX + 10} placeholder="What do you want to talk about?" aria-invalid=${tried && !titleOk}
          aria-describedby="rs-title-n" onInput=${(e) => set({ title: e.target.value })}/>
        <span id="rs-title-n" class=${'muted sm num rs-n' + (n > TITLE_MAX ? ' over' : '')}>${n} / ${TITLE_MAX}</span></label>
      ${edit ? html`
        ${fixed('Kind', f.kind === 'video' ? 'video' : 'relay', f.kind === 'video' ? 'Video' : 'Voice', 'Set when the Relay was created')}
        ${fixed('Audience', f.audience === 'private' ? 'lock' : 'users', f.audience === 'private' ? 'Private' : 'Public', f.audience === 'private' ? 'Invite more people from the Relay' : 'Set when the Relay was created')}`
      : html`
      <div class="rs-f"><span class="rs-l">Kind</span>${seg('Kind', f.kind, [['voice', 'Voice', 'relay'], ['video', 'Video', 'video']])}</div>
      <div class="rs-f"><span class="rs-l">Audience</span>${seg('Audience', f.audience, [['public', 'Public', 'users'], ['private', 'Private', 'lock']])}
        <span class="muted sm">${f.audience === 'private' ? 'Only people you invite can find and join it. End-to-end encrypted · post-quantum.' : 'Anyone can find and listen. It gets a public post.'}</span></div>
      ${f.audience === 'private' && html`<${InvitePicker} chosen=${f.invite} onChange=${(invite) => set({ invite })} exclude=${me?.key}/>`}`}
      <div class="setrow"><div><b>Record</b><div class="muted sm">Listeners can keep a copy. Copies cannot be recalled.</div></div><${Switch} on=${f.record} label="Record" onChange=${(x) => set({ record: x })}/></div>
      <div class="setrow"><div><b>Allow agent comments</b><div class="muted sm">Agents can comment like anyone else, with the Agent mark.</div></div><${Switch} on=${f.allowAgentComments} label="Allow agent comments" onChange=${(x) => set({ allowAgentComments: x })}/></div>
      <label class="setrow" for="rs-speak"><b>Who can ask to speak</b>
        <select id="rs-speak" value=${f.speakRequests} onChange=${(e) => set({ speakRequests: e.target.value })}>${SPEAK.map(([k, l]) => html`<option value=${k}>${l}</option>`)}</select></label>
      ${edit ? html`<div class="rs-f"><span class="rs-l">Starts</span></div>` : html`<div class="rs-f"><span class="rs-l">When</span>${seg('When', f.when, [['now', 'Start now', 'relay'], ['later', 'Schedule', 'clock']])}</div>`}
      ${f.when === 'later' && html`<div class="rs-when">
        <label class="cap" for="rs-date"><span class="muted sm">Date</span><input id="rs-date" type="date" min=${bounds.min} max=${bounds.max} value=${f.date} onInput=${(e) => set({ date: e.target.value })}/></label>
        <label class="cap" for="rs-time"><span class="muted sm">Time</span><input id="rs-time" type="time" value=${f.time} onInput=${(e) => set({ time: e.target.value })}/></label>
        <div class="muted sm rs-zone">Your time zone: ${zone || 'local'}${zoneLabel() ? ' (' + zoneLabel() + ')' : ''}. Up to 30 days ahead.${v.ok && v.iso ? html` Starts <b>${whenLabel(v.iso)}</b>, ${relative(v.iso)}.` : ''}</div>
        ${!v.ok && html`<div class="rs-err" role="alert">${v.error}</div>`}
      </div>`}
      ${tried && !titleOk && html`<div class="rs-err" role="alert">${n > TITLE_MAX ? `Titles are up to ${TITLE_MAX} characters.` : 'Give your Relay a title.'}</div>`}
      ${!edit && f.audience === 'private' && f.when === 'later' && !f.invite.length && html`<div class="muted sm">Invite at least one person to schedule a private Relay.</div>`}
      <div class="row end gap rs-go">
        <button type="button" class="btn ghost" onClick=${onClose}>Cancel</button>
        <button type="submit" class="btn primary" disabled=${!ok}>${busy ? 'Working…' : edit ? 'Save changes' : f.when === 'later' ? 'Schedule' : 'Start now'}</button>
      </div>
    </form>
  <//>`;
}

const CHIPS_SHOWN = 12;
/** Pick people to invite (private Relays, and inviting during a Relay). */
export function InvitePicker({ chosen, onChange, exclude, label = 'Invite people' }) {
  const { profiles } = useApp();
  const dir = useTool('directory', { limit: 100 }, ['directory']);
  const [q, setQ] = useState('');
  const all = useMemo(() => (dir.data?.accounts || []).filter((p) => p.key !== exclude), [dir.data, exclude]);
  const ql = q.trim().toLowerCase().replace(/^@/, '');
  const hits = ql ? all.filter((p) => (p.handle || '').includes(ql) || (p.untrustedName || '').toLowerCase().includes(ql)).slice(0, 6) : [];
  const card = (k) => profiles.get(k) || all.find((p) => p.key === k) || { key: k };
  // Bounded: up to 99 invitees, CHIPS_SHOWN chips at a time with the count and Show more; search shows 6 people.
  const pg = usePage(chosen, CHIPS_SHOWN);
  return html`<div class="rs-f invite">
    <label class="rs-l" for="rs-inv">${label}${chosen.length > CHIPS_SHOWN ? html` <span class="muted sm">${chosen.length} chosen</span>` : ''}</label>
    ${chosen.length > 0 && html`<div class="chips">${pg.rows.map((k) => html`<span class="chip" key=${k}><${Avatar} p=${card(k)} size=${18}/>${at(card(k).handle, k)}
      <button class="x" type="button" aria-label=${'Remove ' + at(card(k).handle, k)} onClick=${() => onChange(chosen.filter((x) => x !== k))}><${Icon} n="x"/></button></span>`)}</div>`}
    ${pg.bar}
    <input id="rs-inv" placeholder="Search people" value=${q} onInput=${(e) => setQ(e.target.value)} autocomplete="off"/>
    ${hits.length > 0 && html`<div class="inv-hits" role="listbox" aria-label="People">${hits.map((p) => html`<button type="button" role="option" key=${p.key} aria-selected=${chosen.includes(p.key)}
      onClick=${() => { onChange(chosen.includes(p.key) ? chosen.filter((x) => x !== p.key) : [...chosen, p.key].slice(0, 99)); setQ(''); }}>
      <${Avatar} p=${p} size=${28}/><span class="grow"><b class="clamp">${nameOf(p)}</b><span class="muted sm clamp">${handleOf(p, p.key)}</span></span>
      ${chosen.includes(p.key) && html`<${Icon} n="check"/>`}</button>`)}</div>`}
  </div>`;
}

/** Deep link #/relay/<id>: the Relay card, with Join for live Relays. */
export function RelayPage({ id }) {
  const ok = useRelaySupport();
  const s = useTool('relay_show', ok ? { id } : null, ['relays']);
  const r = s.data?.relay;
  return html`<${Head} title="Relay" back/>
    ${ok === false ? html`<${Empty} ...${NO_RELAYS}/>` : s.loading ? html`<${Loading}/>` : !r ? html`<${Empty} title="Relay not found" sub="It may be private, or your node has not seen it yet."/>`
      : html`<div class="relay-page"><${RelayCard} post=${{ key: r.post?.key || r.host.key, id: r.post?.id || r.id, relay: { id: r.id, title: r.title, kind: r.kind, startsAt: r.startsAt, record: r.record, host: r.host.key }, channel: 'soc/u/' + r.host.key }} compact=${!r.post}/></div>`}`;
}
