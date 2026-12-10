// Relays: the replay page (#/relay/<id>/replay) and Settings → Relays.
import { nameOf as sharedName } from '../lib/names.js';
import { html, useApp, useState, useEffect, useRef, useTool, Icon, Avatar, Loading, Empty, Err, Switch, Confirm, act, toast, errText } from '../lib/ui.js';
import { ROLE_LABEL, stage, clock, lengthLabel, bytesLabel, whenLabel, replayHref, TIP_LABELS } from '../lib/relay-format.js';
import { loadEngine, useRelaySupport } from './relay-store.js';
import { RelayBadges, NO_RELAYS } from './relay.js';
import { CommentRow, MomentLink, TipChip } from './relay-room.js';
import { Head } from './feeds.js';
import { at } from '../lib/format.js';
import { pickDevices } from '../lib/bounded.js';

const nameOf = (p) => sharedName(p, { atHandle: true });


/** One canvas per person on stage; the tile shows the avatar until that person's video is drawing. */
function ReplayTile({ pl, p, main, live, talking }) {
  const c = useRef(null);
  useEffect(() => { if (!pl) return; pl.attachVideo(p.key, c.current); return () => pl.attachVideo(p.key, null); }, [pl, p.key]);
  return html`<div class=${'vt' + (main ? ' main' : '') + (live ? '' : ' off') + (talking ? ' speaking' : '')} role="listitem">
    <canvas ref=${c} role="img" aria-label=${'Video of ' + nameOf(p)} hidden=${!live}></canvas>
    ${!live && html`<div class="rtile"><div class=${'t-ring' + (talking ? ' speaking' : '')} style="--lv:.6"><span class="t-av"><${Avatar} p=${p} size=${48}/></span></div></div>`}
    <div class="vt-cap"><span class="vt-name"><span class="clamp">${nameOf(p)}</span></span><span class=${'t-role r-' + p.role}>${ROLE_LABEL[p.role]}</span></div>
  </div>`;
}

/** The host's shared screen in a recording: the canvas is always attached, shown while it draws. */
function ReplayShare({ pl, host, on }) {
  const c = useRef(null);
  useEffect(() => { if (!pl?.attachShare || !host) return; pl.attachShare(host.key, c.current); return () => pl.attachShare(host.key, null); }, [pl, host?.key]);
  return html`<div class="share-stage rp-share" hidden=${!on}>
    <canvas ref=${c} role="img" aria-label=${'Screen shared by ' + nameOf(host)}></canvas>
    <div class="vt-cap"><span class="vt-name"><${Icon} n="screen"/><span class="clamp">${nameOf(host)}</span></span></div>
  </div>`;
}

export function Replay({ id, query }) {
  const { api } = useApp();
  const sup = useRelaySupport();
  const s = useTool('relay_show', sup ? { id } : null, ['relays']);
  const cm = useTool('relay_comments', sup ? { id, limit: 100 } : null, []);
  const r = s.data?.relay;
  const [pl, setPl] = useState(null);
  const [st, setSt] = useState({ ms: 0, dur: 0, playing: false, buffering: true, error: null, talk: [] });
  const ok = !!r?.recording?.available;
  useEffect(() => {
    if (!ok) return;
    let player = null, gone = false;
    loadEngine(api).then((e) => {
      if (gone) return;
      player = e.replay(id);
      // The engine reports the position as a number of ms (the fake as { ms, durationMs }).
      player.on('time', (t) => setSt((o) => ({ ...o, ms: typeof t === 'number' ? t : t.ms, dur: (typeof t === 'object' && t.durationMs) || player.durationMs || o.dur })));
      player.on('buffering', (b) => setSt((o) => ({ ...o, buffering: typeof b === 'boolean' ? b : !!b?.on })));
      player.on('ended', () => setSt((o) => ({ ...o, playing: false })));
      player.on('error', (er) => setSt((o) => ({ ...o, error: er, buffering: false })));
      player.on('levels', (lv) => { const k = Object.keys(lv || {}).filter((x) => lv[x] > 0.12).sort(); setSt((o) => (o.talk.join() === k.join() ? o : { ...o, talk: k })); });
      // A comment time link opens the recording at that point (#/relay/<id>/replay?t=<seconds>).
      const t = Number(query?.get?.('t'));
      if (Number.isFinite(t) && t > 0) { player.seek(t * 1000); setSt((o) => ({ ...o, ms: t * 1000 })); }
      setPl(player);
    }, () => setSt((o) => ({ ...o, error: { message: 'Replays aren’t available on this node yet.' }, buffering: false })));
    return () => { gone = true; player?.destroy ? player.destroy() : player?.pause(); };
  }, [ok, id]);
  // Video: every person on stage has a tile; the loudest person with video is the large one. (One shared canvas
  // that followed the speaker froze on the last frame while someone without a camera spoke.)
  const people = r ? stage(r) : [];
  const [cams, setCams] = useState([]);
  const [shareOn, setShareOn] = useState(false);
  useEffect(() => {
    if (!pl || r?.kind !== 'video' || !pl.videoActive) return;
    const timer = setInterval(() => {
      const k = pl.videoActive().sort();
      setCams((o) => (o.join() === k.join() ? o : k));
      setShareOn(!!pl.shareActive?.());
    }, 500);
    return () => clearInterval(timer);
  }, [pl, r?.kind]);
  const [main, setMain] = useState(null);
  const scrolled = useRef(false);
  const scrollOnce = (el) => { if (el && !scrolled.current) { scrolled.current = true; el.scrollIntoView({ block: 'center' }); } };
  useEffect(() => {
    const k = st.talk.find((x) => cams.includes(x));
    if (k && k !== main) setMain(k);
    else if (!cams.includes(main)) setMain(cams.includes(r?.host?.key) ? r.host.key : cams[0] || null);
  }, [st.talk.join(), cams.join()]);
  if (sup === false) return html`<${Head} title="Recording" back/><${Empty} ...${NO_RELAYS}/>`;
  if (s.loading) return html`<${Head} title="Recording" back/><${Loading}/>`;
  if (!r) return html`<${Head} title="Recording" back/><${Empty} title="Recording not found" sub="It may be private, or your node has not seen it yet."/>`;
  const dur = st.dur || r.recording?.durationMs || 0;
  const comments = (cm.data?.comments || []).slice().sort((a, b) => a.atMs - b.atMs);
  const toggle = () => { if (!pl) return; if (st.playing) { pl.pause(); setSt((o) => ({ ...o, playing: false })); } else { pl.play(); setSt((o) => ({ ...o, playing: true })); } };
  const seek = (v) => { pl?.seek(v); setSt((o) => ({ ...o, ms: v })); };
  const lastShown = comments.filter((c) => c.atMs <= st.ms).at(-1);
  // A shared moment link (?t=<seconds>) marks the comment made at that second and scrolls to it once.
  const linkedT = Number(query?.get?.('t'));
  const linked = Number.isFinite(linkedT) && linkedT > 0 ? comments.find((c) => Math.floor(c.atMs / 1000) === linkedT) : null;
  return html`<${Head} title="Recording" back/>
    <section class="replay">
      <div class="rp-top"><span class="rc-kind"><${Icon} n=${r.kind === 'video' ? 'video' : 'relay'}/>Relay recording</span><${RelayBadges} relay=${r}/></div>
      <h2 class="rp-t">${r.title}</h2>
      <div class="muted sm rp-meta"><${Avatar} p=${r.host} size=${20}/>${nameOf(r.host)} · ${r.startedAt ? whenLabel(r.startedAt) : ''} · ${lengthLabel(dur)}</div>
      ${!ok ? html`<${Empty} title="No recording" sub=${r.record ? 'No peer has this recording right now. Try again later.' : 'This Relay wasn’t recorded.'}/>` : html`
        ${r.kind === 'video' ? html`<${ReplayShare} pl=${pl} host=${r.host} on=${shareOn}/>
          <div class=${'vidgrid rp-vid' + (main && !shareOn ? ' has-main' : '')} role="list" aria-label="Speakers">${people.map((p) => html`<${ReplayTile} key=${p.key}
          pl=${pl} p=${p} main=${!shareOn && p.key === main} live=${cams.includes(p.key)} talking=${st.talk.includes(p.key)}/>`)}</div>` : html`
        <div class="rp-stage" role="list" aria-label="Speakers">${people.map((p) => html`<div class="rtile" role="listitem" key=${p.key}>
          <div class=${'t-ring' + (st.talk.includes(p.key) ? ' speaking' : '')} style="--lv:.6"><span class="t-av"><${Avatar} p=${p} size=${48}/></span></div>
          <span class="t-name clamp">${nameOf(p)}</span><span class=${'t-role r-' + p.role}>${ROLE_LABEL[p.role]}</span></div>`)}</div>`}
        <div class="rp-player">
          <button class="rp-play" onClick=${toggle} disabled=${!pl || !!st.error} aria-label=${st.playing ? 'Pause' : 'Play'}><${Icon} n=${st.playing ? 'pause' : 'play'}/></button>
          <div class="rp-track">
            <div class="rp-marks" aria-hidden="true">${dur > 0 && comments.map((c) => html`<span key=${c.id} class="rp-mark" style=${`left:${Math.min(100, (c.atMs / dur) * 100)}%`}></span>`)}</div>
            <input type="range" class="rp-range" min="0" max=${dur} step="1000" value=${st.ms} aria-label="Position" aria-valuetext=${clock(st.ms) + ' of ' + clock(dur)}
              style=${`--p:${dur ? (st.ms / dur) * 100 : 0}%`} onInput=${(e) => seek(+e.target.value)} disabled=${!pl}/>
            <div class="rp-times muted sm num"><span>${clock(st.ms)}</span><span>${st.buffering && !st.error ? 'Loading…' : ''}</span><span>${clock(dur)}</span></div>
          </div>
        </div>
        ${st.error && html`<div class="room-note" role="alert"><${Icon} n="info"/>${st.error.message || 'Could not load the recording'}</div>`}
        <div class="rp-peers"><span><${Icon} n="users"/>Available from ${r.recording.seeders} ${r.recording.seeders === 1 ? 'peer' : 'peers'}</span>
          ${r.me?.role !== 'host' && html`<span class="grow"></span><label class="row gap-s sm">Keep a copy (helps others replay)
            <${Switch} on=${!!r.me?.keeping} label="Keep a copy (helps others replay)" onChange=${(on) => act(() => api.tool('relay_keep', { id: r.id, on }), on ? 'Keeping a copy' : 'Copy deleted').then(s.reload)}/></label>`}</div>
        <p class="muted sm rp-hint">Recordings play from peers who keep a copy; there is no download. Copies live in each node’s store.</p>
        <h3 class="sect">Comments</h3>
        <div class="rp-comments">${comments.length ? comments.map((c) => html`<div key=${c.id} ref=${c === linked ? scrollOnce : null} class=${'rp-c' + (c.atMs <= st.ms ? ' past' : '') + (c === lastShown ? ' now' : '') + (c === linked ? ' linked' : '')}>
            <a class="rp-at num" href=${replayHref(id, c.atMs)} onClick=${(e) => { e.preventDefault(); seek(c.atMs); if (pl && !st.playing) toggle(); }}
              aria-label=${'Play from ' + clock(c.atMs)}>${clock(c.atMs)}</a>
            <${CommentRow} c=${c} time=" " right=${html`<${MomentLink} r=${r} c=${c}/>`}/></div>`) : html`<p class="muted pad">No comments in this recording.</p>`}</div>`}
    </section>`;
}

// The node counts the cap in binary units (default 2 GiB, max 64 GiB): option values must match it exactly.
const GIB = 1024 ** 3;
const CAPS = [1, 2, 5, 10, 20, 50].map((n) => [n * GIB, n + ' GB']);
const capLabel = (b) => CAPS.find(([v]) => v === b)?.[1] ?? bytesLabel(b);

/** Select options for a device list: always a "System default" entry (the saved default is ''), a name for every
 * device even before the browser reveals labels, and the saved device when it is not connected now. */
// Bounded: at most DEVICES_SHOWN devices (the current one always among them); `q` narrows them down by name.
export const DEVICES_SHOWN = 10;
export function deviceOptions(list, saved, noun, q = '') {
  const devices = list.filter((d) => d.id && d.id !== 'default');
  const pick = pickDevices(devices, q, saved, DEVICES_SHOWN, (d, i) => d.label || noun + ' ' + (i + 1));
  const options = [['', 'System default'], ...pick.rows.map((x) => [x.d.id, x.l])];
  if (saved && !devices.some((d) => d.id === saved)) options.push([saved, 'Saved ' + noun.toLowerCase() + ' (not connected)']);
  options.more = pick.more;
  options.total = devices.length;
  return options;
}

/** A device select with a search next to it once there are more devices than it shows. */
function DeviceSelect({ id, list, saved, noun, onSave }) {
  const [q, setQ] = useState('');
  const opts = deviceOptions(list, saved, noun, q);
  return html`<div class="dev-pick">${opts.total > DEVICES_SHOWN && html`<input type="search" class="find sm" value=${q} maxlength="80" placeholder=${'Search ' + opts.total + ' ' + noun.toLowerCase() + 's'}
      aria-label=${'Search ' + noun.toLowerCase() + 's'} onInput=${(e) => setQ(e.target.value)}/>`}
    <select id=${id} value=${saved || ''} onChange=${(e) => onSave(e.target.value)}>${opts.map(([v, l]) => html`<option value=${v}>${l}</option>`)}</select>
    ${opts.more && html`<span class="muted sm">Showing ${DEVICES_SHOWN}; search for others</span>`}</div>`;
}

export function RelaySettings() {
  const { api } = useApp();
  const sup = useRelaySupport();
  const st = useTool('relay_settings', sup ? {} : null, ['relays']);
  const rec = useTool('relay_recordings', sup ? { limit: 50 } : null, ['relays']);
  const [dev, setDev] = useState(null);
  const [del, setDel] = useState(null);
  const loadDevices = () => loadEngine(api).then((e) => e.devices()).then(setDev, () => setDev(false));
  useEffect(() => { if (sup) loadDevices(); }, [sup]);
  // Device names stay empty until the page may use the microphone or camera: ask once, then list them again.
  const named = dev && [...dev.mics, ...dev.cameras].some((d) => d.label);
  const askNames = async () => {
    try { const st = await navigator.mediaDevices.getUserMedia({ audio: true, video: !!dev?.cameras.length }); st.getTracks().forEach((t) => t.stop()); }
    catch { try { const st = await navigator.mediaDevices.getUserMedia({ audio: true }); st.getTracks().forEach((t) => t.stop()); } catch { /* denied */ } }
    loadDevices();
  };
  if (sup === false) return html`<${Empty} ...${NO_RELAYS}/>`;
  if (st.loading) return html`<${Loading}/>`;
  if (st.error) return html`<${Err} e=${st.error} retry=${st.reload}/>`;
  const v = st.data;
  const save = (set, ok = 'Saved') => act(() => api.tool('relay_settings', { set }), ok).then(st.reload);
  const used = rec.data?.usedBytes || 0, cap = rec.data?.capBytes || v.capBytes;
  const rows = rec.data?.recordings || [];
  return html`
    <h2 class="sect">Kept copies</h2>
    <section class="card relay-set" aria-label="Kept copies">
      <label class="setrow" for="rs-cap"><div><b>Storage for kept copies</b><div class="muted sm">Using ${bytesLabel(used)} of ${capLabel(cap)}. The oldest copies are removed when you go over.</div></div>
        <select id="rs-cap" value=${v.capBytes} onChange=${(e) => save({ capBytes: +e.target.value })}>${(CAPS.some(([b]) => b === v.capBytes) ? CAPS : [...CAPS, [v.capBytes, capLabel(v.capBytes)]].sort((x, y) => x[0] - y[0])).map(([b, l]) => html`<option value=${b}>${l}</option>`)}</select></label>
      <div class="meter" role="meter" aria-label="Storage used" aria-valuemin="0" aria-valuemax=${cap} aria-valuenow=${used} aria-valuetext=${bytesLabel(used) + ' of ' + capLabel(cap)}><span style=${`width:${Math.min(100, (used / cap) * 100)}%`}></span></div>
      ${rec.loading ? html`<${Loading}/>` : rows.length ? rows.map(({ relay: r, bytes, seeders }) => html`<div class="setrow kept" key=${r.id}>
          <div class="grow"><a class="lnk" href=${'#/relay/' + encodeURIComponent(r.id) + '/replay'}><b class="clamp">${r.title}</b></a>
            <div class="muted sm">${nameOf(r.host)} · ${r.startedAt ? whenLabel(r.startedAt) : ''} · ${bytesLabel(bytes)} · ${seeders} ${seeders === 1 ? 'peer' : 'peers'}${r.recording?.progress != null && r.recording.progress < 1 ? ' · copying ' + Math.round(r.recording.progress * 100) + '%' : ''}</div></div>
          <button class="btn ghost sm danger-t" onClick=${() => setDel(r)}>Delete my copy</button></div>`)
        : html`<p class="muted">No kept copies. In a recorded Relay, turn on “Keep a copy” to help others replay it.</p>`}
    </section>
    <h2 class="sect">Microphone and camera</h2>
    <section class="card relay-set" aria-label="Microphone and camera">
      ${dev === null ? html`<${Loading}/>` : dev === false ? html`<p class="muted">Device choice needs Relays on your node.</p>` : html`
        <label class="setrow" for="rs-mic"><b>Microphone</b>${dev.mics.length ? html`<${DeviceSelect} id="rs-mic" list=${dev.mics} saved=${v.mic} noun="Microphone" onSave=${(mic) => save({ mic })}/>` : html`<span class="muted sm">No microphone found</span>`}</label>
        <label class="setrow" for="rs-cam"><b>Camera</b>${dev.cameras.length ? html`<${DeviceSelect} id="rs-cam" list=${dev.cameras} saved=${v.camera} noun="Camera" onSave=${(camera) => save({ camera })}/>` : html`<span class="muted sm">No camera found</span>`}</label>
        ${!named && html`<div class="setrow"><span class="muted sm">Device names show once Rocket may use your microphone and camera.</span><button class="btn ghost sm" onClick=${askNames}>Show device names</button></div>`}`}
      <div class="setrow"><div><b>Echo cancellation</b><div class="muted sm">Keeps your speakers out of your microphone.</div></div><${Switch} on=${v.echoCancellation} label="Echo cancellation" onChange=${(x) => save({ echoCancellation: x })}/></div>
      <div class="setrow"><div><b>Noise suppression</b><div class="muted sm">Filters steady background noise.</div></div><${Switch} on=${v.noiseSuppression} label="Noise suppression" onChange=${(x) => save({ noiseSuppression: x })}/></div>
    </section>
    <${TipSettings} tip=${v.tip || null} reload=${st.reload}/>
    ${del && html`<${Confirm} title="Delete your copy?" body="Your node stops serving this recording. Copies other people keep stay; you can’t delete those." action="Delete my copy" danger
      onClose=${() => setDel(null)} onYes=${() => act(() => api.tool('relay_keep', { id: del.id, on: false }), 'Copy deleted').then(rec.reload)}/>`}`;
}

/** Tips: my TNK address and the chip's label, shown on my avatar when I host. The node checks the address. */
function TipSettings({ tip, reload }) {
  const { api } = useApp();
  const [addr, setAddr] = useState(tip?.address || '');
  const [label, setLabel] = useState(tip?.label || 'tip');
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(false);
  const a = addr.trim();
  const dirty = a !== (tip?.address || '') || label !== (tip?.label || 'tip');
  const send = async (next) => {
    setBusy(true); setErr(null);
    try {
      await api.tool('relay_settings', { set: { tip: next } });
      toast(next ? 'Saved' : 'Tips removed');
      if (!next) { setAddr(''); setLabel('tip'); }
      reload();
    } catch (e) { setErr(errText(e)); } finally { setBusy(false); }
  };
  return html`<h2 class="sect">Tips</h2>
    <section class="card relay-set tip-set" aria-label="Tips">
      <div class="setrow tip-row"><label for="rs-tip"><b>TNK address</b><div class="muted sm">Listeners can send TNK to it from your Relays.</div></label>
        <input id="rs-tip" class="tip-in" value=${addr} placeholder="trac1…" spellcheck="false" autocomplete="off" autocapitalize="off" maxlength="120"
          aria-invalid=${!!err} aria-describedby=${err ? 'rs-tip-err' : null} onInput=${(e) => { setAddr(e.target.value); setErr(null); }}
          onKeyDown=${(e) => { if (e.key === 'Enter' && a && dirty && !busy) send({ address: a, label }); }}/></div>
      ${err && html`<div class="rs-err" id="rs-tip-err" role="alert">${err}</div>`}
      <div class="setrow tip-row"><b id="rs-tip-l">Label</b>
        <div class="seg tip-seg" role="radiogroup" aria-labelledby="rs-tip-l">${Object.entries(TIP_LABELS).map(([k, l]) => html`<button key=${k} type="button" role="radio"
          aria-checked=${label === k} class=${label === k ? 'on' : ''} onClick=${() => setLabel(k)}>${l}</button>`)}</div></div>
      <div class="setrow tip-row"><span class="muted sm">Preview</span><span class="tip-chip demo" aria-hidden="true"><${TipChip} label=${label}/></span></div>
      <div class="row end gap tip-acts">
        ${tip && html`<button class="btn ghost sm danger-t" disabled=${busy} onClick=${() => send(null)}>Remove</button>`}
        <button class="btn primary sm" disabled=${!a || !dirty || busy} onClick=${() => send({ address: a, label })}>Save</button></div>
    </section>`;
}
