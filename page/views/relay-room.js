// Relays: the room sheet (voice and video), host controls, people, comments, private info, the dock (mini player)
import { nameOf as sharedName, handleOf } from '../lib/names.js';
// and local reminders. One Relay at a time (relay-store.js).
import { html, useApp, useState, useEffect, useRef, useMemo, useTool, useAreas, usePage, Icon, Avatar, Pop, Modal, Confirm, Switch, Loading, act, toast, go, Fragment } from '../lib/ui.js';
import { ago, count, at } from '../lib/format.js';
import { pickDevices, BoundedSet } from '../lib/bounded.js';
import { REACTIONS, ROLE_LABEL, stage, listeners, canModerate, onStage, listening, mediaError, loudest, whenLabel, clock, replayHref, reactionImg, burstOrigin, burstDx, toggleCommentReaction, applyCommentReaction, tipLabel, tipIcon, middle } from '../lib/relay-format.js';
import { useSession, patch, session, useLevelRef, useSpeaking, currentLevels, getEngine, leaveRelay, refresh, setMic, setCamera, setShare, setShareParts, setShareSound, setVolume, setListenVolume, setPip, rememberRec, loadSupport, mergeComments, withLive, reactComment } from './relay-store.js';
import { RelayBadges, RelayStartModal, InvitePicker, Faces } from './relay.js';
import { Rich } from './post.js';
import { ShareButton, copyLink, copyText } from './share.js';
import { qrEncode, qrPath } from '../vendor/qr.js';
import { shareInfo } from '../lib/share-link.js';

const nameOf = (p) => sharedName(p, { atHandle: true });


/* ---------- AgentHub: keep running while the person uses other hub pages ---------- */
// Inside AgentHub, Rocket asks the hub to keep this page running while a Relay is live (AgentHub page/lib/kept.js):
// leaving Rocket's tab then moves the page into the hub's dock instead of closing it, so sound, mic and camera keep
// going. While docked the page shows only the mini player; its open button brings the person back to Rocket.
const APP_ID = 'intercom-rocket';
const inHub = typeof window !== 'undefined' && window.parent !== window;
let hubDocked = false;
let roomWasOpen = false;
export const isHubDocked = () => hubDocked;
function tellHub(data) { if (inHub) { try { window.parent.postMessage(data, '*'); } catch { /* not framed */ } } }
if (inHub) {
  addEventListener('message', (e) => {
    if (e.source !== window.parent || e.data?.type !== 'agenthub:docked' || typeof e.data.on !== 'boolean') return;
    if (e.data.on === hubDocked) return;
    hubDocked = e.data.on;
    document.body.classList.toggle('hub-docked', hubDocked);
    if (hubDocked) { roomWasOpen = !!session().open; if (roomWasOpen) patch({ open: false }); }
    else if (roomWasOpen && session().id) patch({ open: true });
    else patch({});
  });
}
/** From the dock inside AgentHub: back to Rocket's tab, with the room open. */
export function openFromHubDock() {
  roomWasOpen = true;
  tellHub({ type: 'agenthub:navigate', route: '#/app/' + APP_ID });
}
function useKeepInHub(live) {
  useEffect(() => { tellHub({ type: 'agenthub:keep', on: live, label: live ? 'In a Relay' : '' }); }, [live]);
}

/** Mounted once by the app: room sheet or dock, start sheet, reminders. */
export function RelayHost() {
  const { api } = useApp();
  const s = useSession();
  useAreas(['relays'], () => { if (session().id) refresh(); });
  useReminders();
  useKeepInHub(!!s.id && !s.ended);
  return html`<${Fragment}>
    ${s.id && s.open && html`<${Room} key=${s.id}/>`}
    ${s.id && !s.open && html`<${Dock}/>`}
    ${s.start && html`<${RelayStartModal} key=${s.start.edit?.id || 'new'} edit=${s.start.edit} onClose=${() => patch({ start: null })}/>`}
  <//>`;
}

/* ---------- room ---------- */
function Room() {
  const { api, me } = useApp();
  const s = useSession();
  const d = useRef(null);
  const r = s.relay;
  useEffect(() => {
    const el = d.current;
    const prev = /** @type {HTMLElement} */ (document.activeElement);
    el.showModal();
    el.querySelector('.room-h .iconbtn')?.focus();
    return () => { if (el.open) el.close(); if (prev?.isConnected) prev.focus?.(); };
  }, []);
  const minimize = () => patch({ open: false });
  const [ask, setAsk] = useState(null);
  const mod = canModerate(r);
  const role = r?.me?.role;
  const live = s.status === 'live' || s.status === 'reconnecting';
  const panel = s.panel;
  return html`<dialog class=${'room-d' + (panel === 'comments' ? ' with-panel' : '')} ref=${d} aria-labelledby="room-title"
      onCancel=${(e) => { e.preventDefault(); minimize(); }}>
    <div class="room">
      <section class="room-main">
        <header class="room-h">
          <button class="iconbtn" aria-label="Minimize" data-tip="Minimize" onClick=${minimize}><${Icon} n="down"/></button>
          <div class="rh-mid">${r && html`<${RelayBadges} relay=${r} live=${live && !s.ended}/>`}${r && !s.ended && html`<span class="muted sm num rh-count">${listening(r.listenerCount)}</span>`}</div>
          ${r?.record && !s.ended && role !== 'host' && html`<${KeepSwitch} r=${r}/>`}
          ${r && html`<${Pop} label="More" btn=${html`<${Icon} n="dots"/>`}>${(close) => html`<div class="menu" role="menu">
            ${r.audience === 'private' && html`<button role="menuitem" onClick=${() => { close(false); setAsk('info'); }}><${Icon} n="lock"/>Encryption and limits</button>`}
            <button role="menuitem" onClick=${() => { close(false); patch({ panel: 'people' }); }}><${Icon} n="users"/>People</button>
            <button role="menuitem" onClick=${() => { close(false); minimize(); go('settings/relays'); }}><${Icon} n="settings"/>Relay settings</button>
          </div>`}<//>`}
        </header>
        ${r ? html`<h2 id="room-title" class="room-t">${r.title}</h2>` : html`<h2 id="room-title" class="room-t muted">Relay</h2>`}
        ${r?.audience === 'private' && html`<button class="e2e" onClick=${() => setAsk('info')}><${Icon} n="lock"/>End-to-end encrypted · post-quantum<${Icon} n="info"/></button>`}
        <${RoomState} s=${s}/>
        ${r && !s.ended && html`<${Fragment}>
          ${s.mediaErr && html`<${MediaError} err=${s.mediaErr}/>`}
          ${mod && r.requests?.length > 0 && html`<button class="reqbar" onClick=${() => patch({ panel: 'people', peopleTab: 'requests' })}>
            <${Faces} people=${r.requests} size=${22} max=${3}/><b>${r.requests.length} ${r.requests.length === 1 ? 'request' : 'requests'} to speak</b><span class="grow"></span><span class="lnk">Review</span></button>`}
          <div class="room-body">
            <${ShareStage} r=${r}/>
            ${r.kind === 'video' ? html`<${VideoGrid} r=${r}/>` : html`<${VoiceGrid} r=${r}/>`}
            <${Listeners} r=${r}/>
          </div>
          <${Bursts}/>
          <${Bar} r=${r} onEnd=${() => setAsk('end')}/>
        <//>`}
      </section>
      ${panel === 'comments' && r && html`<${Comments} r=${r}/>`}
    </div>
    ${panel === 'people' && r && html`<${People} r=${r} onClose=${() => patch({ panel: null, peopleTab: null })}/>`}
    ${ask === 'info' && r && html`<${PrivateInfo} r=${r} onClose=${() => setAsk(null)}/>`}
    ${ask === 'end' && r && html`<${Confirm} title="End this Relay?" action="End Relay" danger onClose=${() => setAsk(null)}
      body=${'Everyone leaves the room and it can’t be restarted.' + (r.record ? ' The recording stays available from people who keep a copy.' : '')}
      onYes=${() => act(() => api.tool('relay_end', { id: r.id }), 'Relay ended').then((x) => { if (x) { patch({ ended: true, status: 'ended', mic: false, ...(x.relay && { relay: x.relay }) }); refresh(); } })}/>`}
    ${s.confirmRec && html`<${Modal} title="This Relay is recorded" cls="small" onClose=${() => patch({ confirmRec: false })}>
      <p>This Relay is recorded. Copies other people keep cannot be deleted.</p>
      <div class="row end gap"><button class="btn ghost" onClick=${() => patch({ confirmRec: false })}>Not now</button>
        <button class="btn primary" onClick=${() => { rememberRec(r.id); patch({ confirmRec: false }); setMic(true, { confirmed: true }); }}>Turn on mic</button></div>
    <//>`}
  </dialog>`;
}

function RoomState({ s }) {
  const { api } = useApp();
  if (s.status === 'unavailable') return html`<div class="room-msg" role="alert"><b>Relays aren’t available on this node yet</b><span class="muted">Update Rocket to join Relays.</span>
    <button class="btn ghost sm" onClick=${leaveRelay}>Close</button></div>`;
  if (s.status === 'failed') return html`<div class="room-msg" role="alert"><b>Couldn’t join this Relay</b><span class="muted">${s.error?.message || 'Try again in a moment.'}</span>
    <div class="row gap"><button class="btn ghost sm" onClick=${leaveRelay}>Close</button></div></div>`;
  if (s.ended) {
    const rec = s.relay?.recording;
    return html`<div class="room-msg ended" role="status"><b>This Relay has ended</b>
      <span class="muted">${rec?.available ? 'The recording is ready. People who keep a copy help others replay it.' : s.relay?.record ? 'The recording will be ready in a moment.' : 'It wasn’t recorded.'}</span>
      <div class="row gap">${rec?.available && html`<button class="btn primary sm" onClick=${() => { const id = s.id; leaveRelay(); go('relay/' + encodeURIComponent(id) + '/replay'); }}><${Icon} n="play"/>Play recording</button>`}
        <button class="btn ghost sm" onClick=${leaveRelay}>Close</button></div></div>`;
  }
  if (!s.relay || s.status === 'connecting') return html`<div class="room-msg" role="status" aria-live="polite"><${Loading}/><span class="muted">Connecting…</span></div>`;
  if (s.status === 'reconnecting') return html`<div class="room-note" role="status"><${Icon} n="clock"/>Reconnecting… audio continues when the connection is back.</div>`;
  return null;
}

function MediaError({ err }) {
  const share = err.what === 'screen' || err.what === 'sound';
  const m = mediaError(err.code, share || err.what === 'camera' ? err.what : 'microphone');
  const retry = () => (share ? setShare(true, err.source) : err.what === 'camera' ? setCamera(true) : setMic(true, { confirmed: true }));
  return html`<div class=${'merr' + (err.code === 'frame_blocked' ? ' hub' : '')} role="alert">
    <${Icon} n=${share ? (err.what === 'screen' ? 'screen' : 'sound') : err.what === 'camera' ? 'videooff' : 'micoff'}/>
    <div class="grow"><b>${m.title}</b><div class="sm">${m.fix}</div></div>
    <div class="merr-b"><button class="btn sm ghost" onClick=${retry}>Try again</button>
      <button class="iconbtn" aria-label="Dismiss" onClick=${() => patch({ mediaErr: null })}><${Icon} n="x"/></button></div>
  </div>`;
}

/* ---------- shared screen or sound (host only) ---------- */
/** What the host shares: 'screen', 'sound' or nothing. My own share from the engine, the host's from its signed presence. */
function shareOf(r, s, me) {
  const mine = !!me && r.host?.key === me.key;
  return { mine, kind: (mine ? s.share : r.host?.share) || null };
}

function ShareStage({ r }) {
  const { me } = useApp();
  const s = useSession();
  const { mine, kind } = shareOf(r, s, me);
  const c = useRef(null);
  const box = useRef(null);
  const key = r.host?.key;
  useEffect(() => {
    if (kind !== 'screen' || !key || !c.current) return;
    const e = getEngine();
    e?.attachShare?.(key, c.current);
    return () => e?.attachShare?.(key, null);
  }, [key, kind]);
  if (!kind) return null;
  const parts = mine ? s.shareParts || {} : {};
  if (kind === 'sound') {
    return html`<div class="share-note" role="status"><${Icon} n=${parts.sound === false ? 'soundoff' : 'sound'}/>
      <span>${mine ? (parts.sound === false ? 'Your shared sound is off' : 'You’re sharing sound') : nameOf(r.host) + ' is sharing sound'}</span>
      ${!mine && html`<${VolumePop} r=${r} s=${s} cls="iconbtn"/>`}
      ${mine && html`<${PartToggle} part="sound" on=${parts.sound !== false}/><${VolumePop} r=${r} s=${s} cls="share-tg"/><button class="btn ghost sm" onClick=${() => setShare(false)}>Stop</button>`}</div>`;
  }
  const full = () => {
    const el = box.current;
    const done = document.fullscreenElement ? document.exitFullscreen?.() : el?.requestFullscreen?.();
    done?.catch?.(() => {});
  };
  const pictureOff = mine && parts.picture === false;
  return html`<div class="share-wrap">
    <div class=${'share-stage' + (pictureOff ? ' paused' : '')} ref=${box}>
      <canvas ref=${c} role="img" aria-label=${mine ? 'Your shared screen' : 'Screen shared by ' + nameOf(r.host)}></canvas>
      ${pictureOff && html`<div class="share-paused">Picture off · only you see this</div>`}
      <div class="vt-cap"><span class="vt-name"><${Icon} n="screen"/><span class="clamp">${mine ? 'Your screen' : nameOf(r.host)}</span></span>
        <span class="grow"></span>
        ${!mine && html`<${VolumePop} r=${r} s=${s} cls="iconbtn share-full"/>`}
        <button class="iconbtn share-full" aria-label="Full screen" data-tip="Full screen" onClick=${full}><${Icon} n="expand"/></button></div>
    </div>
    ${mine && html`<div class="share-bar" role="group" aria-label="Your share">
      <${PartToggle} part="picture" on=${parts.picture !== false}/>
      ${parts.sound !== null && parts.sound !== undefined && html`<${PartToggle} part="sound" on=${parts.sound !== false}/>`}
      <${SoundFrom} s=${s} none=${parts.sound === null || parts.sound === undefined}/>
      <${VolumePop} r=${r} s=${s} cls="share-tg"/>
      ${s.camera && parts.picture !== false && html`<${PipControl} s=${s}/>`}
      <span class="grow"></span>
      <button class="btn ghost sm" onClick=${() => setShare(false)}>Stop sharing</button>
    </div>`}
  </div>`;
}

const hasSound = (s) => !!s.share && s.shareParts?.sound !== null && s.shareParts?.sound !== undefined;

/**
 * Volume: what everyone hears of my mic and my shared sound (a game), and what I alone hear of others' voices and
 * of a shared screen's sound (a stream's video). Both remembered on this device.
 */
function VolumePop({ r, s, cls }) {
  const { me } = useApp();
  const { mine, kind } = shareOf(r, s, me);
  const out = s.volume || { mic: 1, sound: 1 };
  const listen = s.listen || { voices: 1, sound: 1 };
  const row = (value, set, label, icon) => html`<label class="vol-row">
    <span class="vol-l"><${Icon} n=${icon}/>${label}</span>
    <input type="range" min="0" max="200" step="5" value=${Math.round(value * 100)} aria-label=${label + ' volume'}
      aria-valuetext=${Math.round(value * 100) + '%'} onInput=${(e) => set(+e.target.value / 100)}/>
    <span class="vol-n">${Math.round(value * 100)}%</span></label>`;
  const sending = s.mic || (mine && hasSound(s));
  return html`<${Pop} label="Volume" tip="Volume" cls=${cls} pcls="vol-pop" btn=${html`<${Icon} n="volume"/>`}>${() => html`<div class="vol">
    ${sending && html`<div class="menu-h">Everyone hears</div>`}
    ${s.mic && row(out.mic, (v) => setVolume({ mic: v }), 'Your mic', 'mic')}
    ${mine && hasSound(s) && row(out.sound, (v) => setVolume({ sound: v }), 'Your shared sound', 'sound')}
    <div class="menu-h">You hear</div>
    ${row(listen.voices, (v) => setListenVolume({ voices: v }), 'Voices', 'users')}
    ${!mine && kind && row(listen.sound, (v) => setListenVolume({ sound: v }), 'Shared sound', 'sound')}
  </div>`}<//>`;
}

/** One switch for the shared picture or sound: filled while it goes out, crossed out while it is off. */
function PartToggle({ part, on }) {
  const name = part === 'picture' ? 'Picture' : 'Sound';
  return html`<button class=${'share-tg' + (on ? ' on' : '')} aria-pressed=${on}
    aria-label=${on ? `Turn shared ${name.toLowerCase()} off` : `Turn shared ${name.toLowerCase()} on`}
    onClick=${() => setShareParts({ [part]: !on })}><${Icon} n=${part === 'picture' ? (on ? 'screen' : 'screenoff') : (on ? 'sound' : 'soundoff')}/>
    <span>${on ? name : name + ' off'}</span></button>`;
}

/** The computer's sound inputs (not the default entries): loopback devices, mixers, other microphones. */
function useInputs() {
  const [inputs, setInputs] = useState([]);
  const load = () => { getEngine()?.devices?.().then((d) => setInputs((d?.mics || []).filter((m) => m.id && m.id !== 'default' && m.id !== 'communications'))).catch(() => {}); };
  return [inputs, load];
}

// Bounded: a sound input menu shows at most INPUTS_SHOWN inputs (the chosen one always), with a search past that.
const INPUTS_SHOWN = 10;
function InputItems({ inputs, current, item }) {
  const [q, setQ] = useState('');
  const pick = pickDevices(inputs, q, current, INPUTS_SHOWN, (m, i) => m.label || 'Sound input ' + (i + 1));
  return html`${inputs.length > INPUTS_SHOWN && html`<input type="search" class="find sm" value=${q} maxlength="80" placeholder=${'Search ' + inputs.length + ' sound inputs'}
      aria-label="Search sound inputs" onInput=${(e) => setQ(e.target.value)} onKeyDown=${(e) => e.stopPropagation()}/>`}
    ${pick.rows.map((x) => item(x.d, x.l))}
    ${pick.more && html`<div class="menu-h">Search to see the others</div>`}
    ${q && !pick.rows.length && html`<button role="menuitem" disabled>No sound input matches</button>`}`;
}

/** Host, during a screen share: take the sound from a sound input (a game through a loopback device). */
function SoundFrom({ s, none }) {
  const [inputs, load] = useInputs();
  const [help, setHelp] = useState(null);
  const btn = none ? html`<${Icon} n="plus"/><span>Add sound</span>` : html`<${Icon} n="down"/>`;
  return html`<${Pop} label=${none ? 'Add sound' : 'Choose the sound'} tip=${none ? null : 'Choose the sound'} cls="share-tg" start pcls="snd-pop"
      onOpen=${() => { setHelp(null); load(); }} btn=${btn}>${(close) => help ? html`<${SoundHelp} os=${help} setOs=${setHelp}/>` : html`<div class="menu" role="menu">
    <div class="menu-h">Sound from</div>
    <${InputItems} inputs=${inputs} current=${s.shareSound} item=${(m, l) => html`<button role="menuitemradio" aria-checked=${s.shareSound === m.id} key=${m.id} onClick=${() => { close(false); setShareSound(m.id); }}>
      <${Icon} n=${s.shareSound === m.id ? 'check' : 'sound'}/><span class="clamp">${l}</span></button>`}/>
    ${inputs.length === 0 && html`<button role="menuitem" disabled>No sound inputs</button>`}
    <button role="menuitem" class="snd-how" onClick=${() => setHelp(ownOs())}><${Icon} n="info"/>How to add a game’s sound</button>
  </div>`}<//>`;
}

/** The streamer's system, to open the matching steps first. */
function ownOs() {
  const p = (navigator.userAgentData?.platform || navigator.platform || navigator.userAgent || '').toLowerCase();
  return p.includes('win') ? 'win' : p.includes('mac') ? 'mac' : p.includes('linux') || p.includes('cros') ? 'linux' : 'mac';
}

const ext = (href, text) => html`<a href=${href} target="_blank" rel="noopener noreferrer">${text}</a>`;
const SOUND_HELP = {
  mac: ['Mac', () => html`<ol>
    <li>Install ${ext('https://existential.audio/blackhole/', 'BlackHole 2ch')} (free).</li>
    <li>Set the game’s sound output to BlackHole 2ch, in the game or in System Settings › Sound › Output.</li>
    <li>Pick BlackHole 2ch under Add sound.</li></ol>
    <p>To hear the game yourself too: in Audio MIDI Setup, make a Multi-Output Device with your speakers and BlackHole 2ch, and use it as the output.</p>`],
  win: ['Windows', () => html`<p>Easiest: share the Entire screen and turn on “Also share system audio”.</p>
    <p>Only one window:</p><ol>
    <li>Install ${ext('https://vb-audio.com/Cable/', 'VB-CABLE')} (free).</li>
    <li>Set the game’s sound output to CABLE Input.</li>
    <li>Pick CABLE Output under Add sound.</li></ol>`],
  linux: ['Linux', () => html`<p>Nothing to install: pick “Monitor of …” under Add sound. It is what your speakers play.</p>`],
};

/** Steps per system for getting a game's sound into a sound input. Only the streamer needs them. */
function SoundHelp({ os, setOs }) {
  return html`<div class="snd-help">
    <div class="seg" role="tablist" aria-label="System">${Object.entries(SOUND_HELP).map(([k, [label]]) => html`<button key=${k} role="tab"
      aria-selected=${os === k} class=${os === k ? 'on' : ''} onClick=${() => setOs(k)}>${label}</button>`)}</div>
    <div class="snd-steps" role="tabpanel">${SOUND_HELP[os][1]()}</div>
    <p class="snd-note">Only you need this. Viewers hear the sound without installing anything.</p>
  </div>`;
}

const CORNERS = [['tl', 'Top left'], ['tr', 'Top right'], ['bl', 'Bottom left'], ['br', 'Bottom right']];
const SIZES = [['s', 'Small'], ['m', 'Medium'], ['l', 'Large']];

/** Host: where the camera sits in the shared screen (everyone sees one video), or as its own video. */
function PipControl({ s }) {
  const pip = s.pip || { on: true, corner: 'br', size: 'm' };
  return html`<${Pop} label="Camera in the shared screen" cls=${'share-tg' + (pip.on ? ' on' : '')} start
      btn=${html`<${Icon} n="pip"/><span>Camera</span>`}>${() => html`<div class="pip-pop">
    <b>Your camera</b>
    <div class="pip-screen" role="radiogroup" aria-label="Corner">${CORNERS.map(([k, l]) => html`<button key=${k} role="radio" class=${'pip-c ' + k}
      aria-checked=${pip.on && pip.corner === k} aria-label=${l} onClick=${() => setPip({ on: true, corner: k })}><span style=${'--w:' + ({ s: 30, m: 40, l: 54 }[pip.size] || 40) + '%'}></span></button>`)}</div>
    <div class="seg" role="radiogroup" aria-label="Size">${SIZES.map(([k, l]) => html`<button key=${k} role="radio" aria-checked=${pip.size === k}
      class=${pip.size === k ? 'on' : ''} onClick=${() => setPip({ on: true, size: k })}>${l}</button>`)}</div>
    <button class=${'pip-sep' + (!pip.on ? ' on' : '')} role="radio" aria-checked=${!pip.on} onClick=${() => setPip({ on: false })}>Show as its own video</button>
  </div>`}<//>`;
}

/** Host: share a screen, window or tab (video Relays), only a tab's sound, or a sound input such as a mixer. */
function ShareControl({ r }) {
  const s = useSession();
  const [inputs, load] = useInputs();
  if (s.share) {
    return html`<button class="rb icon on share" aria-pressed="true" onClick=${() => setShare(false)} aria-label="Stop sharing" data-tip="Stop sharing">
      <${Icon} n=${s.share === 'screen' ? 'screen' : 'sound'}/></button>`;
  }
  const label = r.kind === 'video' ? 'Share screen or sound' : 'Share sound';
  return html`<${Pop} label=${label} tip=${label} cls="rb icon share" onOpen=${load}
      btn=${html`<${Icon} n=${r.kind === 'video' ? 'screen' : 'sound'}/>`}>${(close) => html`<div class="menu" role="menu">
    ${r.kind === 'video' && html`<button role="menuitem" onClick=${() => { close(false); setShare(true, 'screen'); }}><${Icon} n="screen"/>Screen, window or tab</button>`}
    <button role="menuitem" onClick=${() => { close(false); setShare(true, 'sound'); }}><${Icon} n="sound"/>Only a tab’s sound</button>
    ${inputs.length > 0 && html`<div class="menu-h">Sound input</div>`}
    <${InputItems} inputs=${inputs} item=${(m, l) => html`<button role="menuitem" key=${m.id} onClick=${() => { close(false); setShare(true, { device: m.id }); }}>
      <${Icon} n="sound"/><span class="clamp">${l}</span></button>`}/>
  </div>`}<//>`;
}

/* ---------- stage ---------- */
function VoiceGrid({ r }) {
  const people = stage(r);
  return html`<div class="vgrid" role="list" aria-label="Speakers">${people.map((p) => html`<${Tile} key=${p.key} r=${r} p=${p}/>`)}</div>`;
}

function Tile({ r, p, size = 64, tip = true }) {
  const { me } = useApp();
  const s = useSession();
  const ring = useLevelRef(p.key);
  const mine = p.key === me?.key;
  const muted = mine ? !s.mic : !!p.muted;
  return html`<div class="rtile" role="listitem" data-rk=${p.key}>
    <div class="t-ring" ref=${ring}>
      <${PersonMenu} r=${r} p=${p} label=${`${nameOf(p)}, ${ROLE_LABEL[p.role]}${muted ? ', muted' : ''}`}>
        <${Avatar} p=${p} size=${size}/>
      <//>
      ${muted && html`<span class="t-mute" aria-hidden="true"><${Icon} n="micoff"/></span>`}
      ${tip && p.role === 'host' && html`<${HostTip} r=${r}/>`}
    </div>
    <span class="t-name clamp">${mine ? 'You' : nameOf(p)}${p.authorKind === 'agent' ? '' : ''}</span>
    <span class=${'t-role r-' + p.role}>${ROLE_LABEL[p.role]}</span>
  </div>`;
}

function VideoGrid({ r }) {
  const { me } = useApp();
  const s = useSession();
  const speaking = useSpeaking();
  const people = stage(r);
  // My camera inside my shared screen is not a second tile.
  const camOn = (p) => (p.key === me?.key ? s.camera && !s.pipActive : !!p.camera);
  const cams = people.filter(camOn).map((p) => p.key);
  // A shared screen is the big picture; cameras stay small next to it.
  const sharing = shareOf(r, s, me).kind === 'screen';
  const [active, setActive] = useState(null);
  useEffect(() => {
    const k = loudest(currentLevels(), cams);
    if (k && k !== active) setActive(k);
    else if (!cams.includes(active)) setActive(cams[0] || null);
  }, [speaking.join(','), cams.join(',')]);
  return html`<div class=${'vidgrid' + (active && !sharing ? ' has-main' : '')} role="list" aria-label="Speakers">${people.map((p) => camOn(p)
    ? html`<${VideoTile} key=${p.key} r=${r} p=${p} main=${!sharing && p.key === active}/>`
    : html`<div key=${p.key} class="vt off"><${Tile} r=${r} p=${p} size=${40} tip=${false}/>${p.role === 'host' && html`<${HostTip} r=${r}/>`}</div>`)}</div>`;
}

/** True while this person's video is arriving (new frames in the last second or so); my own preview always draws. */
function useDrawing(key, mine) {
  const [live, setLive] = useState(mine);
  useEffect(() => {
    if (mine) { setLive(true); return undefined; }
    let last = -1;
    const check = () => {
      const stats = getEngine()?.stats?.();
      const frames = stats ? stats.videoFrames?.[key] ?? 0 : null;
      setLive(frames === null || last >= 0 && frames > last);
      last = frames ?? 0;
    };
    check();
    const t = setInterval(check, 1200);
    return () => clearInterval(t);
  }, [key, mine]);
  return live;
}

function VideoTile({ r, p, main }) {
  const { me } = useApp();
  const s = useSession();
  const c = useRef(null);
  const ring = useLevelRef(p.key);
  useEffect(() => { const e = getEngine(); e?.attachVideo(p.key, c.current); return () => e?.attachVideo(p.key, null); }, [p.key]);
  const mine = p.key === me?.key;
  const muted = mine ? !s.mic : !!p.muted;
  // Until the video arrives (or while it is stuck) the tile shows the person, not a black box.
  const live = useDrawing(p.key, mine);
  return html`<div class=${'vt' + (main ? ' main' : '') + (live ? '' : ' waiting')} role="listitem" ref=${ring} data-rk=${p.key}>
    <canvas ref=${c} aria-label=${'Video of ' + nameOf(p)} role="img" hidden=${!live}></canvas>
    ${!live && html`<div class="vt-wait"><${Avatar} p=${p} size=${56}/></div>`}
    <div class="vt-cap"><${PersonMenu} r=${r} p=${p} cls="vt-name" label=${`${nameOf(p)}, ${ROLE_LABEL[p.role]}`}><span class="clamp">${mine ? 'You' : nameOf(p)}</span><//>
      <span class=${'t-role r-' + p.role}>${ROLE_LABEL[p.role]}</span>${muted && html`<${Icon} n="micoff"/>`}</div>
    ${p.role === 'host' && html`<${HostTip} r=${r}/>`}
  </div>`;
}

/* ---------- tips (TNK) ---------- */
/** The chip itself (also the preview in Settings → Relays). */
export const TipChip = ({ label }) => html`<${Icon} n=${tipIcon(label)}/><span>${tipLabel(label)}</span>`;

/** On the host's avatar or video: their TNK address with Copy and a QR code. Only when the host set one; Rocket
 * moves no money, the listener pays from their own wallet. */
function HostTip({ r }) {
  const t = r.hostTip;
  if (!t?.address) return null;
  const who = nameOf(r.host);
  return html`<${Pop} label=${tipLabel(t.label) + ': ' + who + '’s TNK address'} tip=${'Send TNK to ' + who + ' from your wallet'} cls="tip-chip" pcls="tip-pop" start
      btn=${html`<${TipChip} label=${t.label}/>`}>${() => html`<${TipCard} t=${t} who=${who}/>`}<//>`;
}

function TipCard({ t, who }) {
  const qr = useMemo(() => { try { return qrEncode(t.address, 'M'); } catch { return null; } }, [t.address]);
  const n = qr ? qr.size + 4 : 0;
  const copy = async () => toast((await copyText(t.address)) ? 'Address copied' : 'Could not copy the address');
  return html`<div class="tip-card">
    <b class="clamp">${tipLabel(t.label)} · ${who}</b>
    ${qr && html`<svg class="tip-qr" viewBox=${`0 0 ${n} ${n}`} role="img" aria-label="QR code of the TNK address" shape-rendering="crispEdges">
      <rect width=${n} height=${n} fill="#fff"/><path d=${qrPath(qr, 2)} fill="#000"/></svg>`}
    <div class="tip-addr" title=${t.address}><span class="muted sm">TNK</span><code>${middle(t.address, 10, 8)}</code></div>
    <button class="btn primary sm" onClick=${copy}><${Icon} n="copy"/>Copy address</button>
  </div>`;
}

/** Listener avatars under the stage. */
function Listeners({ r }) {
  const { me } = useApp();
  const ls = listeners(r);
  const more = Math.max(0, (r.listenerCount || 0) - ls.length);
  return html`<div class="lsn">
    <div class="lsn-h"><b>Listeners</b><span class="muted sm num">${count(r.listenerCount) || '0'}</span></div>
    ${ls.length ? html`<div class="lsn-row" role="list" aria-label="Listeners">${ls.map((p) => html`<div class="lsn-i" role="listitem" key=${p.key} data-rk=${p.key}>
        <${PersonMenu} r=${r} p=${{ ...p, role: 'listener' }} label=${nameOf(p) + ', listener'}><${Avatar} p=${p} size=${40}/><//>
        <span class="sm clamp">${p.key === me?.key ? 'You' : nameOf(p)}</span></div>`)}
      ${more > 0 && html`<button class="lsn-more" onClick=${() => patch({ panel: 'people', peopleTab: 'listeners' })} aria-label=${'Show listeners, ' + count(more) + ' more'}>+${count(more)}</button>`}</div>`
      : html`<p class="muted sm">No listeners yet. Share the Relay to invite people.</p>`}
  </div>`;
}

/** Click an avatar: profile, and host controls for hosts and co-hosts. */
function PersonMenu({ r, p, label, children, cls = 't-av' }) {
  const { api, me } = useApp();
  const [ask, setAsk] = useState(null);
  const myRole = r.me?.role;
  const mod = canModerate(r);
  const self = p.key === me?.key;
  const tool = (op, args, ok) => act(() => api.tool(op, { id: r.id, ...args }), ok).then((x) => { if (x) refresh(); return x; });
  const items = (close) => {
    const out = [html`<button role="menuitem" onClick=${() => { close(false); patch({ open: false }); go('p/' + p.key); }}><${Icon} n="user"/>View profile</button>`];
    if (mod && !self && p.role !== 'host') {
      if (p.role === 'listener') out.push(html`<button role="menuitem" onClick=${() => { close(); tool('relay_role', { key: p.key, role: 'speaker' }, 'Invited to speak'); }}><${Icon} n="mic"/>Invite to speak</button>`);
      if (p.role === 'speaker' && myRole === 'host') out.push(html`<button role="menuitem" disabled=${(r.cohosts || []).length >= 2} onClick=${() => { close(); tool('relay_role', { key: p.key, role: 'cohost' }, 'Made co-host'); }}><${Icon} n="shield"/>Make co-host</button>`);
      if (p.role === 'cohost' && myRole === 'host') out.push(html`<button role="menuitem" onClick=${() => { close(); tool('relay_role', { key: p.key, role: 'speaker' }, 'Now a speaker'); }}><${Icon} n="mic"/>Make speaker</button>`);
      if ((p.role === 'speaker' || p.role === 'cohost') && !(p.role === 'cohost' && myRole !== 'host')) {
        if (!p.muted) out.push(html`<button role="menuitem" onClick=${() => { close(); tool('relay_mute', { key: p.key }, 'Muted ' + nameOf(p)); }}><${Icon} n="micoff"/>Mute</button>`);
        out.push(html`<button role="menuitem" onClick=${() => { close(); tool('relay_role', { key: p.key, role: 'listener' }, 'Moved to listeners'); }}><${Icon} n="down"/>Back to listener</button>`);
      }
      if (!(p.role === 'cohost' && myRole !== 'host')) out.push(html`<button role="menuitem" class="danger" onClick=${() => { close(false); setAsk('remove'); }}><${Icon} n="block"/>Remove from Relay</button>`);
    }
    return out;
  };
  return html`<${Fragment}>
    <${Pop} label=${label} cls=${cls} btn=${children}>${(close) => html`<div class="menu" role="menu">${items(close)}</div>`}<//>
    ${ask === 'remove' && html`<${RemoveAsk} r=${r} p=${p} onClose=${() => setAsk(null)} onYes=${(block) => tool('relay_remove', { key: p.key, block }, block ? 'Removed and blocked from this Relay' : 'Removed')}/>`}
  <//>`;
}

function RemoveAsk({ r, p, onClose, onYes }) {
  const [block, setBlock] = useState(true);
  return html`<${Modal} title=${'Remove ' + nameOf(p) + '?'} cls="small" onClose=${onClose}>
    <p class="muted">They leave this Relay now.</p>
    <label class="checkrow"><input type="checkbox" checked=${block} onChange=${(e) => setBlock(e.target.checked)}/> Also block them from rejoining this Relay</label>
    <div class="row end gap"><button class="btn ghost" onClick=${onClose}>Cancel</button><button class="btn danger" onClick=${() => { onYes(block); onClose(); }}>Remove</button></div>
  <//>`;
}

/** The Relay post to share (public Relays): the same link works live and for the recording afterwards. */
export const relayShare = (r) => (r.post && r.audience === 'public'
  ? { key: r.post.key, id: r.post.id, channel: 'soc/u/' + r.post.key, untrustedText: r.title, handle: r.host?.handle } : null);

/** Keep a copy of the recording: a small switch in the header; the explanation is in its tooltip. */
const KEEP_TIP = 'Keep a copy: saves this recording on your node (within your storage limit) so others can replay it from you. You can delete your copy later; copies other people keep stay.';
function KeepSwitch({ r, onDone = refresh }) {
  const { api } = useApp();
  const on = !!r.me?.keeping;
  return html`<span class=${'keep-s' + (on ? ' on' : '')} data-tip=${KEEP_TIP}><${Icon} n="keep"/>
    <${Switch} on=${on} label="Keep a copy (helps others replay)"
      onChange=${(next) => act(() => api.tool('relay_keep', { id: r.id, on: next }), next ? 'Keeping a copy' : 'Not keeping a copy').then(onDone)}/></span>`;
}

/* ---------- reactions ---------- */
/** A reaction as its Fluent 3D picture (assets/emoji); the text emoji when the picture is missing or fails. */
export function ReactionImg({ emoji, size = 28 }) {
  const [bad, setBad] = useState(false);
  const src = reactionImg(emoji);
  const st = `width:${size}px;height:${size}px;font-size:${Math.round(size * 0.82)}px;line-height:${size}px`;
  return !src || bad ? html`<span class="remoji" style=${st}>${emoji}</span>`
    : html`<img class="remoji" src=${src} alt=${emoji} draggable="false" style=${st} onError=${() => setBad(true)}/>`;
}
// The pictures load once, before the first reaction rises.
let preloaded = false;
const preloadReactions = () => { if (preloaded) return; preloaded = true; for (const e of REACTIONS) { const i = new Image(); i.src = reactionImg(e); } };

/** The 10 reactions (bar and comments). */
export function ReactionPicker({ onPick, mine = [] }) {
  return html`<div class="reacts" role="menu">${REACTIONS.map((e) => html`<button role="menuitem" key=${e} aria-label=${'React ' + e}
    class=${mine.includes(e) ? 'on' : ''} onClick=${() => onPick(e)}><${ReactionImg} emoji=${e} size=${32}/></button>`)}</div>`;
}

/** Reactions rise straight up from the reacting person's avatar (stage tile or listener), in a layer over the whole
 * room so neither a video tile nor the scrolling stage clips them. Someone without a visible avatar (behind "+N",
 * scrolled away) rises from "+N" or the Listeners heading (lib/relay-format.js burstOrigin). */
const burstSpots = new Map();
const rectOf = (el) => el?.getBoundingClientRect() || null;
function burstSpot(b, layer) {
  if (burstSpots.has(b.id)) return burstSpots.get(b.id);
  const room = layer?.parentElement;
  const spot = room ? burstOrigin(b.key, {
    tiles: [...room.querySelectorAll('[data-rk]')].map((el) => ({ key: el.dataset.rk, rect: el.getBoundingClientRect(), video: el.classList.contains('vt') }))
      .filter((t) => t.rect.width > 0),
    more: rectOf(room.querySelector('.lsn-more')), head: rectOf(room.querySelector('.lsn-h')),
    view: rectOf(room.querySelector('.room-body')), box: layer.getBoundingClientRect(),
  }) : null;
  if (burstSpots.size > 64) burstSpots.delete(burstSpots.keys().next().value);
  burstSpots.set(b.id, spot);
  return spot;
}
function Bursts() {
  const s = useSession();
  const layer = useRef(null);
  const [, redraw] = useState(0);
  useEffect(preloadReactions, []);
  useEffect(() => { if (s.bursts.some((b) => !burstSpots.has(b.id))) redraw((n) => n + 1); }, [s.bursts]);
  return html`<div class="burst-layer" ref=${layer} aria-hidden="true">${layer.current && s.bursts.map((b) => {
    const spot = burstSpot(b, layer.current);
    if (!spot) return null;
    return html`<span key=${b.id} class=${'burst from-' + spot.from} data-who=${b.key} style=${`left:${spot.x}px;top:${spot.y}px;--dx:${burstDx(b.id)}px`}>
      <${ReactionImg} emoji=${b.emoji} size=${36}/></span>`;
  })}</div>`;
}

/* ---------- bottom bar ---------- */
function Bar({ r, onEnd }) {
  const { api } = useApp();
  const s = useSession();
  const role = r.me?.role;
  const speaker = onStage(r);
  const pending = canModerate(r) ? (r.requests || []).length : 0;
  const share = relayShare(r);
  const req = (on) => act(() => api.tool('relay_request', { id: r.id, on }), on ? 'Request sent' : 'Request cancelled').then(refresh);
  // Speakers and co-hosts leave the stage themselves; a co-host who left comes back without asking.
  const stage = (on) => act(() => api.tool('relay_stage', { id: r.id, on }), on ? 'You’re back on stage' : 'You left the stage').then(refresh);
  return html`<footer class="room-bar">
    ${speaker && html`<button class=${'rb mic' + (s.mic ? ' on' : '')} aria-pressed=${s.mic} onClick=${() => setMic(!s.mic)} aria-label=${s.mic ? 'Turn microphone off' : 'Turn microphone on'}>
      <${Icon} n=${s.mic ? 'mic' : 'micoff'}/><span class="rb-l">${s.mic ? 'Mic on' : 'Mic off'}</span></button>`}
    <${VolumePop} r=${r} s=${s} cls="rb icon"/>
    ${speaker && r.kind === 'video' && html`<button class=${'rb' + (s.camera ? ' on' : '')} aria-pressed=${s.camera} onClick=${() => setCamera(!s.camera)} aria-label=${s.camera ? 'Turn camera off' : 'Turn camera on'}>
      <${Icon} n=${s.camera ? 'video' : 'videooff'}/><span class="rb-l">Camera</span></button>`}
    ${role === 'listener' && r.me.backstage && html`<button class="rb req" onClick=${() => stage(true)}>
      <${Icon} n="up"/><span class="rb-l">Back on stage</span></button>`}
    ${role === 'listener' && !r.me.backstage && html`<button class=${'rb req' + (r.me.requested ? ' on' : '')} aria-pressed=${!!r.me.requested} onClick=${() => req(!r.me.requested)}>
      <${Icon} n="hand"/><span class="rb-l">${r.me.requested ? 'Cancel request' : 'Request to speak'}</span></button>`}
    <span class="grow"></span>
    ${role === 'host' && html`<${ShareControl} r=${r}/>`}
    <button class="rb icon" aria-label=${'People' + (pending ? `, ${pending} requests` : '')} data-tip="People" onClick=${() => patch({ panel: 'people', peopleTab: pending ? 'requests' : null })}>
      <${Icon} n="users"/>${pending > 0 && html`<span class="nbadge">${pending}</span>`}</button>
    <${Pop} label="React" tip="React" cls="rb icon" pcls="react-pop" btn=${html`<${Icon} n="smile"/>`}>${(close) => html`<${ReactionPicker}
      onPick=${(e) => { act(() => api.tool('relay_react', { id: r.id, emoji: e })); close(false); }}/>`}<//>
    <button class=${'rb icon' + (s.panel === 'comments' ? ' on' : '')} aria-pressed=${s.panel === 'comments'} aria-label="Comments" data-tip="Comments"
      onClick=${() => patch({ panel: s.panel === 'comments' ? null : 'comments' })}><${Icon} n="reply"/></button>
    ${share && html`<${ShareButton} kind="post" item=${share} cls="rb icon"/>`}
    ${role === 'host' ? html`<button class="btn danger sm rb-end" onClick=${onEnd}>End</button>`
      : speaker ? html`<${Pop} label="Leave" cls="btn ghost sm rb-leave" btn="Leave">${(close) => html`<div class="menu" role="menu">
          <button role="menuitem" onClick=${() => { close(false); stage(false); }}><${Icon} n="down"/>Leave the stage</button>
          <button role="menuitem" onClick=${() => { close(false); leaveRelay(); }}><${Icon} n="x"/>Leave the Relay</button>
        </div>`}<//>`
      : html`<button class="btn ghost sm rb-leave" onClick=${leaveRelay}>Leave</button>`}
  </footer>`;
}

/* ---------- people ---------- */
function People({ r, onClose }) {
  const { api, me } = useApp();
  const s = useSession();
  const mod = canModerate(r);
  const [tab, setTab] = useState(s.peopleTab || (mod && r.requests?.length ? 'requests' : 'speakers'));
  const [inv, setInv] = useState(null);
  // Bounded: REQUESTS_SHOWN pending requests at once (the node keeps up to 64), with the total and Show more.
  const reqs = usePage(r.requests || [], REQUESTS_SHOWN);
  const tabs = [...(mod ? [['requests', 'Requests' + (r.requests?.length ? ` (${r.requests.length})` : '')]] : []), ['speakers', 'Speakers'], ['listeners', 'Listeners']];
  const answer = (k, accept) => act(() => api.tool('relay_answer', { id: r.id, key: k, accept }), accept ? 'Now a speaker' : 'Declined').then(refresh);
  const row = (p, right) => html`<div class="prow" key=${p.key}><${Avatar} p=${p} size=${40}/>
    <div class="grow"><b class="clamp">${p.key === me?.key ? 'You' : nameOf(p)}</b><span class="muted sm clamp">${handleOf(p, p.key)}${p.role ? ' · ' + ROLE_LABEL[p.role] : ''}</span></div>${right}</div>`;
  return html`<${Modal} title="People" onClose=${onClose} cls="relay-people"
      action=${r.me?.role === 'host' && html`<button class="btn ghost sm" onClick=${() => setInv(inv ? null : [])}>${inv ? 'Done' : 'Invite'}</button>`}>
    ${inv && html`<div class="inv-box"><${InvitePicker} chosen=${inv} onChange=${setInv} exclude=${me?.key} label=${r.audience === 'private' ? 'Invite members (sealed invite)' : 'Invite people to listen'}/>
      <div class="row end"><button class="btn primary sm" disabled=${!inv.length} onClick=${() => act(() => api.tool('relay_invite', { id: r.id, keys: inv }), inv.length === 1 ? 'Invite sent' : inv.length + ' invites sent').then((x) => { if (x) { setInv(null); refresh(); } })}>Send invites</button></div></div>`}
    <div class="tabs" role="tablist" aria-label="People">${tabs.map(([k, l]) => html`<button role="tab" key=${k} aria-selected=${tab === k} class=${tab === k ? 'on' : ''} onClick=${() => setTab(k)}>${l}</button>`)}</div>
    <div class="plist">
      ${tab === 'requests' && ((r.requests || []).length ? html`${reqs.rows.map((p) => row(p, html`<div class="row gap-s">
          <button class="btn ghost sm" onClick=${() => answer(p.key, false)} aria-label=${'Decline ' + nameOf(p)}>Decline</button>
          <button class="btn primary sm" onClick=${() => answer(p.key, true)} aria-label=${'Accept ' + nameOf(p)}>Accept</button></div>`))}${reqs.bar}`
        : html`<p class="muted pad">No requests right now. ${r.speakRequests === 'everyone' ? 'Everyone can ask to speak.' : r.speakRequests === 'following' ? 'People you follow can ask to speak.' : 'Only people you invite can speak.'}</p>`)}
      ${tab === 'speakers' && stage(r).map((p) => row(p, html`<${PersonMenu} r=${r} p=${p} cls="iconbtn" label=${'Options for ' + nameOf(p)}><${Icon} n="dots"/><//>`))}
      ${tab === 'listeners' && html`${listeners(r).map((p) => row({ ...p, role: 'listener' }, html`<${PersonMenu} r=${r} p=${{ ...p, role: 'listener' }} cls="iconbtn" label=${'Options for ' + nameOf(p)}><${Icon} n="dots"/><//>`))}
        ${r.listenerCount > listeners(r).length && html`<p class="muted sm pad">and ${count(r.listenerCount - listeners(r).length)} more listening</p>`}`}
    </div>
    ${r.audience === 'private' && r.private && html`<p class="muted sm pad"><${Icon} n="lock"/> ${r.private.memberCount} members can join this private Relay.</p>`}
  <//>`;
}

const REQUESTS_SHOWN = 12;

/* ---------- comments ---------- */
const COMMENTS_SHOWN = 50;
function Comments({ r }) {
  const { api, me } = useApp();
  const s = useSession();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const list = useRef(null);
  const priv = r.audience === 'private';
  // Bounded view: COMMENTS_SHOWN rows at once. "Earlier comments" pages back through what is kept (200), then asks the
  // node for older pages (one page held at a time); "Newer" / "Latest" go back.
  const [back, setBack] = useState(0);
  const [old, setOld] = useState(null);
  const [noMore, setNoMore] = useState(false);
  useEffect(() => {
    if (s.comments) return;
    api.tool('relay_comments', { id: r.id, limit: 100 }).then((d) => { if (session().id === r.id) patch({ comments: withLive(d.comments || []) }); }, () => patch({ comments: withLive([]) }));
  }, [r.id]);
  useEffect(() => { const el = list.current; if (el && !back && !old) el.scrollTop = el.scrollHeight; }, [s.comments?.length, back, old]);
  useEffect(() => { document.getElementById('rc-ta')?.focus(); }, []);
  const send = async (e) => {
    e?.preventDefault();
    const t = text.trim(); if (!t || busy) return;
    setBusy(true);
    const d = await act(() => api.tool('relay_comment', { id: r.id, text: t }));
    setBusy(false);
    if (d?.comment) { setText(''); patch({ comments: mergeComments(session().comments || [], [d.comment]) }); }
  };
  const mod = canModerate(r);
  const pinned = new Set((r.pinned || []).map((p) => p.key + '/' + p.id));
  const pin = (c, on) => act(() => api.tool('relay_pin', { id: r.id, post: c.post, on }), on ? 'Pinned' : 'Unpinned').then(refresh);
  const isPin = (c) => !!c.post && pinned.has(c.post.key + '/' + c.post.id);
  const pins = (s.comments || []).filter(isPin);
  const kept = (s.comments || []).filter((c) => !isPin(c));
  const end = Math.max(0, kept.length - back * COMMENTS_SHOWN), start = Math.max(0, end - COMMENTS_SHOWN);
  const rows = old ? old.rows : kept.slice(start, end);
  const earlier = async () => {
    if (!old && start > 0) { setBack(back + 1); list.current?.scrollTo(0, 0); return; }
    const first = rows[0];
    if (!first) return;
    const d = await act(() => api.tool('relay_comments', { id: r.id, limit: COMMENTS_SHOWN, before: Date.parse(first.at) }));
    const got = mergeComments([], d?.comments || [], [], COMMENTS_SHOWN);
    if (got.length) { setOld({ rows: got }); list.current?.scrollTo(0, 0); } else if (d) setNoMore(true);
  };
  const latest = () => { setOld(null); setBack(0); setNoMore(false); };
  // My reaction on a comment; a page of older comments (held here, not in the store) follows too.
  const react = (c) => (emoji, on) => {
    const ref = { key: c.key, comment: c.id };
    const t = toggleCommentReaction(c, emoji, on);
    if (old) setOld((o) => o && { rows: applyCommentReaction(o.rows, { ...ref, reactions: t.reactions, mine: t.mine }) });
    reactComment(c, emoji, on).then((now) => { if (now && old) setOld((o) => o && { rows: applyCommentReaction(o.rows, now) }); });
  };
  const noOlder = noMore || (!old && start === 0 && kept.length < COMMENTS_SHOWN);
  return html`<aside class="rcom" aria-label="Comments">
    <div class="rcom-h"><b>Comments</b><span class="grow"></span><button class="iconbtn" aria-label="Close comments" onClick=${() => patch({ panel: null })}><${Icon} n="x"/></button></div>
    ${priv ? html`<div class="rcom-note"><${Icon} n="lock"/>Only members see these comments.${r.record ? ' They are part of the recording.' : ''}</div>`
      : html`<div class="rcom-note muted">Public replies to the Relay post.${r.allowAgentComments ? '' : ' Agent comments are off.'}</div>`}
    ${pins.length > 0 && html`<div class="rcom-pins">${pins.map((c) => html`<div class="rcom-pin" key=${'pin' + c.id}><span class="muted sm"><${Icon} n="pin"/>Pinned</span>
      <${CommentRow} c=${c} onReact=${react(c)} right=${mod && html`<button class="iconbtn xs" aria-label="Unpin" data-tip="Unpin" onClick=${() => pin(c, false)}><${Icon} n="x"/></button>`}/></div>`)}</div>`}
    <div class="rcom-list" ref=${list} role="log" aria-live="polite" aria-label="Comment list">
      ${(rows.length > 0 && !noOlder) && html`<div class="rcom-pg"><button type="button" class="btn ghost sm" onClick=${earlier}>Earlier comments</button></div>`}
      ${s.comments === null ? html`<${Loading}/>` : rows.length || pins.length ? rows.map((c) => html`<${CommentRow} key=${c.key + '/' + c.id} c=${c} mine=${c.key === me?.key} onReact=${react(c)}
          ...${atLink(r, c)}
          right=${html`<${MomentLink} r=${r} c=${c}/>${mod && c.post && !priv && html`<button class="iconbtn xs" aria-label=${pinned.has(c.post.key + '/' + c.post.id) ? 'Unpin' : 'Pin'} data-tip=${pinned.has(c.post.key + '/' + c.post.id) ? 'Unpin' : 'Pin to the Relay'}
            onClick=${() => pin(c, !pinned.has(c.post.key + '/' + c.post.id))}><${Icon} n="pin"/></button>`}`}/>`)
        : html`<div class="rcom-empty"><b>No comments yet</b><span class="muted sm">Say something. ${priv ? 'Only members will see it.' : 'It posts as a public reply.'}</span></div>`}
      ${(old || back > 0) && html`<div class="rcom-pg">${!old && html`<button type="button" class="btn ghost sm" onClick=${() => setBack(back - 1)}>Newer</button>`}
        <button type="button" class="btn ghost sm" onClick=${latest}>Latest</button></div>`}
    </div>
    <form class="rcom-f" onSubmit=${send}>
      <label class="sr" for="rc-ta">Write a comment</label>
      <textarea id="rc-ta" rows="1" maxlength="1000" placeholder=${priv ? 'Comment for members' : 'Add a comment'} value=${text}
        onInput=${(e) => setText(e.target.value)} onKeyDown=${(e) => { if (e.key === 'Enter' && !e.shiftKey) send(e); }}></textarea>
      <button class="iconbtn" aria-label="Send comment" disabled=${!text.trim() || busy}><${Icon} n="send"/></button>
    </form>
  </aside>`;
}

/** In a recorded Relay a comment shows its time into the Relay; once the recording is ready it links there. */
function atLink(r, c) {
  if (!r.record || !Number.isFinite(c.atMs) || !r.startedAt) return {};
  const time = clock(c.atMs);
  return r.recording?.available ? { time, href: replayHref(r.id, c.atMs) } : { time };
}

/** Copy a public link that opens the recording at this comment's second (public, recorded Relays only). */
export function MomentLink({ r, c }) {
  const info = r?.audience === 'public' && (r.record || r.recording) && Number.isFinite(c?.atMs) && c.atMs >= 0
    ? shareInfo('replay', { id: r.id, t: Math.floor(c.atMs / 1000), untrustedText: c.text, handle: c.handle }) : null;
  if (!info) return null;
  return html`<button class="iconbtn xs c-link" aria-label=${'Copy link to ' + clock(c.atMs) + ' in the recording'} data-tip="Copy link to this moment"
    onClick=${(e) => { e.stopPropagation(); copyLink(info); }}><${Icon} n="link"/></button>`;
}

/** A comment. With `onReact(emoji, on)` it takes reactions (hover, or the small button on touch) and its chips toggle
 * mine; without (the replay page) the chips only show. */
export function CommentRow({ c, right, time, href, onReact }) {
  return html`<div class="crow2">
    <${Avatar} p=${{ key: c.key, handle: c.handle, untrustedName: c.author }} size=${28}/>
    <div class="grow"><div class="ch2"><b class="clamp">${c.author || handleOf(c, c.key)}</b>
      ${c.authorKind === 'agent' && html`<span class="badge agent" data-tip="Written by an agent" tabindex="0">Agent</span>`}
      ${href ? html`<a class="muted sm num c-at" href=${href} data-tip=${'Play the recording from ' + time}>${time}</a>`
        : html`<span class="muted sm">${time || ago(c.at)}</span>`}</div>
      <div class="ctext"><${Rich} text=${c.text}/></div>
      <${ReactChips} c=${c} onReact=${onReact}/></div>
    ${onReact && html`<${Pop} label="React to this comment" tip="React" cls="iconbtn xs c-react" pcls="react-pop" btn=${html`<${Icon} n="smile"/>`}>${(close) => html`<${ReactionPicker}
      mine=${c.mine || []} onPick=${(e) => { close(false); onReact(e, !(c.mine || []).includes(e)); }}/>`}<//>`}${right}
  </div>`;
}

/** Reaction counts under a comment (Fluent pictures); mine are highlighted and toggle. At most the 10 reactions. */
function ReactChips({ c, onReact }) {
  const rows = (c.reactions || []).filter((x) => x?.count > 0 && REACTIONS.includes(x.emoji));
  if (!rows.length) return null;
  const mine = c.mine || [];
  return html`<div class="c-reacts">${rows.map((x) => {
    const on = mine.includes(x.emoji);
    const inner = html`<${ReactionImg} emoji=${x.emoji} size=${18}/><span class="num">${count(x.count)}</span>`;
    return onReact ? html`<button key=${x.emoji} class=${'c-rx' + (on ? ' on' : '')} aria-pressed=${on}
        aria-label=${`${x.emoji} ${x.count}${on ? ', yours' : ''}`} data-tip=${on ? 'Remove your reaction' : 'React ' + x.emoji}
        onClick=${() => onReact(x.emoji, !on)}>${inner}</button>`
      : html`<span key=${x.emoji} class=${'c-rx' + (on ? ' on' : '')} aria-label=${`${x.emoji} ${x.count}`}>${inner}</span>`;
  })}</div>`;
}

/* ---------- private info ---------- */
function PrivateInfo({ r, onClose }) {
  return html`<${Modal} title="Private Relay" cls="small relay-info" onClose=${onClose}>
    <p class="e2e big"><${Icon} n="lock"/>End-to-end encrypted · post-quantum</p>
    <ul class="info-l">
      <li>Only people the host invited can find this Relay, join it and read its comments.</li>
      <li>Voice, video and comments are encrypted with a key only members have. The key is delivered with post-quantum encryption (ML-KEM-768 with X25519) and is replaced when someone leaves or is removed.</li>
    </ul>
    <h3 class="sect-s">What it doesn’t hide</h3>
    <ul class="info-l">
      <li>Signatures are classic (Ed25519), not post-quantum.</li>
      <li>People your node connects to directly can see your IP address and that you are in this Relay.</li>
      <li>Members hear and see everything. They could record it with other tools${r.record ? ', and copies kept of the host’s recording cannot be deleted' : ''}.</li>
    </ul>
    ${r.private && html`<p class="muted sm">${r.private.memberCount} members · key version ${r.private.epoch}</p>`}
    <div class="row end"><button class="btn primary" onClick=${onClose}>Got it</button></div>
  <//>`;
}

/* ---------- dock ---------- */
function Dock() {
  const { me } = useApp();
  const s = useSession();
  const speaking = useSpeaking();
  const r = s.relay;
  const people = r ? stage(r) : [];
  const talking = people.filter((p) => speaking.includes(p.key));
  const shown = talking.length ? talking : people.slice(0, 1);
  const line = s.ended ? 'Ended' : s.status === 'connecting' ? 'Connecting…' : s.status === 'reconnecting' ? 'Reconnecting…' : talking.length ? nameOf(talking[0]) + ' is speaking' : r ? listening(r.listenerCount) : '';
  return html`<div class="dock" role="region" aria-label="Relay player">
    <button class="dock-open" onClick=${() => { if (isHubDocked()) openFromHubDock(); else patch({ open: true }); }} aria-label=${'Open Relay: ' + (r?.title || '')}>
      <span class=${'dock-faces' + (talking.length ? ' speaking' : '')}><${Faces} people=${shown} size=${32} max=${3}/></span>
      <span class="grow"><b class="clamp">${r?.title || 'Relay'}</b><span class="muted sm clamp">${!s.ended && (s.status === 'live') && html`<span class="rdot" aria-hidden="true"></span>`}${line}</span></span>
    </button>
    ${r && onStage(r) && !s.ended && html`<button class=${'iconbtn dock-mic' + (s.mic ? ' on' : '')} aria-pressed=${s.mic} aria-label=${s.mic ? 'Turn microphone off' : 'Turn microphone on'} onClick=${() => { if (r.record && !s.mic) patch({ open: true }); setMic(!s.mic); }}><${Icon} n=${s.mic ? 'mic' : 'micoff'}/></button>`}
    <button class="iconbtn" aria-label="Leave Relay" data-tip=${r?.me?.role === 'host' ? 'Leave (the Relay keeps going until you end it)' : 'Leave'} onClick=${leaveRelay}><${Icon} n="x"/></button>
  </div>`;
}

/* ---------- reminders ---------- */
/** Local reminders: a toast (and a browser notification when allowed) when a Relay I set a reminder for starts. */
function useReminders() {
  const { api } = useApp();
  // Bounded: the last 512 reminded Relays (the node keeps 512 reminders).
  const seen = useRef(new BoundedSet(512));
  useEffect(() => {
    let stop = false;
    const check = async () => {
      if (stop || document.hidden || !(await loadSupport(api))) return;
      let rows = [];
      try { rows = (await api.tool('relay_list', { scope: 'live', limit: 50 })).relays || []; } catch { return; }
      for (const r of rows) {
        if (!r.reminder || seen.current.has(r.id)) continue;
        seen.current.add(r.id);
        toast(`${r.title} is live`);
        try { if (typeof Notification === 'function' && Notification.permission === 'granted') new Notification('Relay is live', { body: r.title, tag: r.id }); } catch { /* */ }
      }
    };
    const t = setInterval(check, 30000);
    return () => { stop = true; clearInterval(t); };
  }, []);
}
