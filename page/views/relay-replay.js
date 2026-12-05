// Relays: the replay page (#/relay/<id>/replay) and Settings → Relays.
import { html, useApp, useState, useEffect, useRef, useTool, Icon, Avatar, Loading, Empty, Err, Switch, Confirm, act } from '../lib/ui.js';
import { ROLE_LABEL, stage, clock, lengthLabel, bytesLabel, whenLabel } from '../lib/relay-format.js';
import { loadEngine, useRelaySupport } from './relay-store.js';
import { RelayBadges, NO_RELAYS } from './relay.js';
import { CommentRow } from './relay-room.js';
import { Head } from './feeds.js';
import { at } from '../lib/format.js';

const nameOf = (p) => p?.author || (p?.handle ? '@' + p.handle : at(p?.handle, p?.key));

export function Replay({ id }) {
  const { api } = useApp();
  const sup = useRelaySupport();
  const s = useTool('relay_show', sup ? { id } : null, ['relays']);
  const cm = useTool('relay_comments', sup ? { id, limit: 100 } : null, []);
  const r = s.data?.relay;
  const [pl, setPl] = useState(null);
  const [st, setSt] = useState({ ms: 0, dur: 0, playing: false, buffering: true, error: null, talk: [] });
  const canvas = useRef(null);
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
      setPl(player);
    }, () => setSt((o) => ({ ...o, error: { message: 'Replays aren’t available on this node yet.' }, buffering: false })));
    return () => { gone = true; player?.destroy ? player.destroy() : player?.pause(); };
  }, [ok, id]);
  // Video: draw the person speaking (or the host) on the big canvas.
  const people = r ? stage(r) : [];
  const shown = r?.kind === 'video' ? (st.talk[0] || r.host?.key) : null;
  useEffect(() => { if (!pl || !shown) return; pl.attachVideo(shown, canvas.current); return () => pl.attachVideo(shown, null); }, [pl, shown]);
  if (sup === false) return html`<${Head} title="Recording" back/><${Empty} ...${NO_RELAYS}/>`;
  if (s.loading) return html`<${Head} title="Recording" back/><${Loading}/>`;
  if (!r) return html`<${Head} title="Recording" back/><${Empty} title="Recording not found" sub="It may be private, or your node has not seen it yet."/>`;
  const dur = st.dur || r.recording?.durationMs || 0;
  const comments = (cm.data?.comments || []).slice().sort((a, b) => a.atMs - b.atMs);
  const toggle = () => { if (!pl) return; if (st.playing) { pl.pause(); setSt((o) => ({ ...o, playing: false })); } else { pl.play(); setSt((o) => ({ ...o, playing: true })); } };
  const seek = (v) => { pl?.seek(v); setSt((o) => ({ ...o, ms: v })); };
  const lastShown = comments.filter((c) => c.atMs <= st.ms).at(-1);
  return html`<${Head} title="Recording" back/>
    <section class="replay">
      <div class="rp-top"><span class="rc-kind"><${Icon} n=${r.kind === 'video' ? 'video' : 'relay'}/>Relay recording</span><${RelayBadges} relay=${r}/></div>
      <h2 class="rp-t">${r.title}</h2>
      <div class="muted sm rp-meta"><${Avatar} p=${r.host} size=${20}/>${nameOf(r.host)} · ${r.startedAt ? whenLabel(r.startedAt) : ''} · ${lengthLabel(dur)}</div>
      ${!ok ? html`<${Empty} title="No recording" sub=${r.record ? 'No peer has this recording right now. Try again later.' : 'This Relay wasn’t recorded.'}/>` : html`
        ${r.kind === 'video' && html`<div class="rp-video"><canvas ref=${canvas} role="img" aria-label=${'Video of ' + nameOf(people.find((p) => p.key === shown))}></canvas></div>`}
        <div class="rp-stage" role="list" aria-label="Speakers">${people.map((p) => html`<div class="rtile" role="listitem" key=${p.key}>
          <div class=${'t-ring' + (st.talk.includes(p.key) ? ' speaking' : '')} style="--lv:.6"><span class="t-av"><${Avatar} p=${p} size=${48}/></span></div>
          <span class="t-name clamp">${nameOf(p)}</span><span class=${'t-role r-' + p.role}>${ROLE_LABEL[p.role]}</span></div>`)}</div>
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
        <div class="rp-comments">${comments.length ? comments.map((c) => html`<div key=${c.id} class=${'rp-c' + (c.atMs <= st.ms ? ' past' : '') + (c === lastShown ? ' now' : '')}>
            <button class="rp-at num" onClick=${() => seek(c.atMs)} aria-label=${'Jump to ' + clock(c.atMs)}>${clock(c.atMs)}</button>
            <${CommentRow} c=${c} time=" "/></div>`) : html`<p class="muted pad">No comments in this recording.</p>`}</div>`}
    </section>`;
}

// The node counts the cap in binary units (default 2 GiB, max 64 GiB): option values must match it exactly.
const GIB = 1024 ** 3;
const CAPS = [1, 2, 5, 10, 20, 50].map((n) => [n * GIB, n + ' GB']);
const capLabel = (b) => CAPS.find(([v]) => v === b)?.[1] ?? bytesLabel(b);

export function RelaySettings() {
  const { api } = useApp();
  const sup = useRelaySupport();
  const st = useTool('relay_settings', sup ? {} : null, ['relays']);
  const rec = useTool('relay_recordings', sup ? { limit: 50 } : null, ['relays']);
  const [dev, setDev] = useState(null);
  const [del, setDel] = useState(null);
  useEffect(() => { if (sup) loadEngine(api).then((e) => e.devices()).then(setDev, () => setDev(false)); }, [sup]);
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
        <label class="setrow" for="rs-mic"><b>Microphone</b>${dev.mics.length ? html`<select id="rs-mic" value=${v.mic} onChange=${(e) => save({ mic: e.target.value })}>${dev.mics.map((d) => html`<option value=${d.id}>${d.label}</option>`)}</select>` : html`<span class="muted sm">No microphone found</span>`}</label>
        <label class="setrow" for="rs-cam"><b>Camera</b>${dev.cameras.length ? html`<select id="rs-cam" value=${v.camera} onChange=${(e) => save({ camera: e.target.value })}>${dev.cameras.map((d) => html`<option value=${d.id}>${d.label}</option>`)}</select>` : html`<span class="muted sm">No camera found</span>`}</label>`}
      <div class="setrow"><div><b>Echo cancellation</b><div class="muted sm">Keeps your speakers out of your microphone.</div></div><${Switch} on=${v.echoCancellation} label="Echo cancellation" onChange=${(x) => save({ echoCancellation: x })}/></div>
      <div class="setrow"><div><b>Noise suppression</b><div class="muted sm">Filters steady background noise.</div></div><${Switch} on=${v.noiseSuppression} label="Noise suppression" onChange=${(x) => save({ noiseSuppression: x })}/></div>
    </section>
    ${del && html`<${Confirm} title="Delete your copy?" body="Your node stops serving this recording. Copies other people keep stay; you can’t delete those." action="Delete my copy" danger
      onClose=${() => setDel(null)} onYes=${() => act(() => api.tool('relay_keep', { id: del.id, on: false }), 'Copy deleted').then(rec.reload)}/>`}`;
}
