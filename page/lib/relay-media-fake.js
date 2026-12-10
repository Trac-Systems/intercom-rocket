// Fake Relay media engine with exactly the interface of lib/relay-media.js (contract §4), for the fixture server,
// screenshots and UI tests. No microphone, camera, socket or codec: speaking levels follow a script, video is a
// moving gradient with the speaker's name, room events come from the fixture's `relay_dev_events` tool.
//
// Dev switch (localStorage `rocket.relayFake`, JSON): { mic?: code, camera?: code, share?: code, join?: 'error', replay?: 'error',
// replaySpeed?: n, quiet?: true }, code = 'denied' | 'nodevice' | 'insecure' | 'frame_blocked'. Inside a frame the
// engine also asks the browser's permissions policy, like the real engine: an iframe without
// `allow="microphone; camera"` gets 'frame_blocked'.

const FEATURE = { mic: 'microphone', camera: 'camera', share: 'display-capture' };

function readConfig() {
  try { return JSON.parse(globalThis.localStorage?.getItem('rocket.relayFake') || '{}') || {}; } catch { return {}; }
}

/** Does the page's permissions policy let us use the feature (false inside a frame that was not granted it)? */
function policyAllows(feature) {
  const d = globalThis.document;
  if (!d) return true;
  const p = d.permissionsPolicy || d.featurePolicy;
  try { return p?.allowsFeature ? p.allowsFeature(feature) : true; } catch { return true; }
}

const hueOf = (key) => { let h = 0; for (const c of String(key || '')) h = (h * 31 + c.charCodeAt(0)) % 360; return h; };
const stageKeys = (r) => (r ? [r.host, ...(r.cohosts || []), ...(r.speakers || [])].filter(Boolean) : []);

/**
 * @param {{ api: { tool: (op: string, args?: any) => Promise<any> }, config?: () => any, pollMs?: number, levelMs?: number, now?: () => number }} opts
 */
export function createRelayEngine({ api, config = readConfig, pollMs = 250, levelMs = 100, now = () => Date.now() } = /** @type {any} */ ({})) {
  const listeners = new Map();
  const emit = (type, v) => { for (const fn of listeners.get(type) || []) { try { fn(v); } catch (e) { console.error(e); } } };
  const state = { relayId: null, mic: false, camera: false, share: false, shareParts: null, shareSound: null, volume: { mic: 1, sound: 1 }, listen: { voices: 1, sound: 1 }, pip: { on: true, corner: 'br', size: 'm' }, pipActive: false, status: 'idle' };
  const syncPip = () => { state.pipActive = !!(state.pip.on && state.camera && state.shareParts?.picture === true); };
  const granted = { mic: false, camera: false, share: false };
  const device = { mic: 'default', camera: 'facetime' };
  const canvases = new Map();
  let relay = null, lastMuted = false, since = null, pollT = 0, levelT = 0, drawT = 0, liveT = 0, gen = 0;

  const on = (type, fn) => { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(fn); return () => listeners.get(type)?.delete(fn); };
  const off = (type, fn) => listeners.get(type)?.delete(fn);
  const setStatus = (s, extra = {}) => { state.status = s; emit('status', { state: s, latencyMs: s === 'live' ? 180 : 0, peers: s === 'live' ? 6 : 0, relayed: false, ...extra }); };

  async function refresh() {
    if (!state.relayId) return;
    const my = gen;
    try {
      const d = await api.tool('relay_show', { id: state.relayId });
      if (my !== gen) return;
      relay = d.relay;
      // The host muted me, or I left the stage: the microphone and camera stop.
      const role = relay?.me?.role;
      const mutedNow = !!relay?.me?.muted, wasMuted = lastMuted;
      lastMuted = mutedNow;
      if (state.mic && ((mutedNow && !wasMuted) || !['host', 'cohost', 'speaker'].includes(role))) { state.mic = false; emit('status', { state: state.status, latencyMs: 180, peers: 6, relayed: false }); }
      if (state.camera && !['host', 'cohost', 'speaker'].includes(role)) state.camera = false;
      if (state.share && role !== 'host') { state.share = false; emit('share', false); }
    } catch { /* keep the last roster */ }
  }

  async function poll() {
    const my = gen;
    if (!state.relayId) return;
    try {
      const d = await api.tool('relay_dev_events', { id: state.relayId, since });
      if (my !== gen) return;
      since = d.seq ?? since;
      let roster = false;
      for (const ev of d.events || []) {
        if (['state', 'roles', 'presence', 'request', 'recording'].includes(ev.type)) roster = true;
        if (ev.type === 'ended') { emit('event', ev); setStatus('ended'); stopTimers(); return; }
        emit('event', ev);
      }
      if (roster) await refresh();
    } catch (e) {
      // A node without the fixture tool: no scripted events, the room still works.
      if (e?.status === 404) { clearInterval(pollT); pollT = 0; }
    }
  }

  /** One talker at a time, changing every ~2.6 s; my own level while my microphone is on. */
  function levels() {
    if (!relay || state.status !== 'live') return;
    const t = now() / 1000;
    const keys = stageKeys(relay).filter((p) => !p.muted && p.key !== relay.me?.key).map((p) => p.key);
    const out = {};
    const quiet = config().quiet;
    if (keys.length && !quiet) {
      const talker = keys[Math.floor(t / 2.6) % keys.length];
      for (const k of keys) out[k] = k === talker ? 0.35 + 0.45 * Math.abs(Math.sin(t * 7.3)) : 0;
    }
    if (state.mic && relay.me?.key) out[relay.me.key] = 0.25 + 0.4 * Math.abs(Math.sin(t * 5.1 + 1));
    emit('levels', out);
  }

  function nameOf(key) {
    key = String(key).replace(/#share$/, '');
    const p = stageKeys(relay).find((x) => x.key === key) || (replayRelay ? stageKeys(replayRelay).find((x) => x.key === key) : null);
    return p ? p.author || p.handle || '' : '';
  }

  /** A shared screen: a dark game-like scene with a moving bar, 16:9. */
  function drawShare(canvas, key, t) {
    const ctx = canvas.getContext?.('2d');
    if (!ctx) return;
    const w = canvas.width = 1280, h = canvas.height = 720;
    const hue = hueOf(key);
    ctx.fillStyle = `hsl(${hue} 30% 10%)`;
    ctx.fillRect(0, 0, w, h);
    for (let i = 0; i < 12; i++) {
      ctx.fillStyle = `hsl(${(hue + i * 25) % 360} 55% ${20 + (i % 3) * 8}%)`;
      ctx.fillRect(((i * 137 + t * 90) % (w + 200)) - 200, h * 0.55 + (i % 4) * 40, 180, 26);
    }
    ctx.fillStyle = 'rgba(255,255,255,.85)';
    ctx.beginPath(); ctx.arc(w * (0.5 + 0.3 * Math.sin(t)), h * 0.35, 38, 0, Math.PI * 2); ctx.fill();
    ctx.font = '600 28px system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText('Level 3 · Score ' + (1200 + Math.floor(t * 10) % 900), 28, 24);
    const mine = relay?.me?.key && String(key).startsWith(relay.me.key);
    if (mine ? state.pipActive : relay?.host?.share === 'screen') {
      const { corner = 'br', size = 'm' } = mine ? state.pip : {};
      const cw = Math.round(w * ({ s: 0.2, m: 0.28, l: 0.4 }[size] || 0.28)), ch = Math.round(cw * 9 / 16), m = 18;
      const x = corner[1] === 'l' ? m : w - cw - m, y = corner[0] === 't' ? m : h - ch - m;
      const g = ctx.createLinearGradient(x, y, x + cw, y + ch);
      g.addColorStop(0, 'hsl(280 55% 35%)'); g.addColorStop(1, 'hsl(320 60% 45%)');
      ctx.fillStyle = g; ctx.beginPath(); ctx.roundRect(x, y, cw, ch, 14); ctx.fill();
      ctx.fillStyle = 'rgba(255,255,255,.3)'; ctx.beginPath(); ctx.arc(x + cw / 2, y + ch * 0.42, ch * 0.18, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,.55)'; ctx.lineWidth = 3; ctx.beginPath(); ctx.roundRect(x, y, cw, ch, 14); ctx.stroke();
    }
  }

  /** Moving gradient + name: stands in for decoded video frames. */
  function drawFrame(canvas, key, t) {
    if (String(key).endsWith('#share')) return drawShare(canvas, key, t);
    const ctx = canvas.getContext?.('2d');
    if (!ctx) return;
    const w = canvas.width = canvas.clientWidth ? Math.round(canvas.clientWidth * (globalThis.devicePixelRatio || 1)) : 640;
    const h = canvas.height = canvas.clientHeight ? Math.round(canvas.clientHeight * (globalThis.devicePixelRatio || 1)) : 360;
    const hue = hueOf(key);
    const x = (Math.sin(t / 1.7) * 0.5 + 0.5) * w;
    const g = ctx.createLinearGradient(x - w, 0, x + w, h);
    g.addColorStop(0, `hsl(${hue} 55% 22%)`);
    g.addColorStop(0.5, `hsl(${(hue + 40) % 360} 60% 38%)`);
    g.addColorStop(1, `hsl(${(hue + 80) % 360} 55% 24%)`);
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = 'rgba(255,255,255,.18)';
    ctx.beginPath(); ctx.arc(w / 2, h * 0.42, Math.min(w, h) * 0.16, 0, Math.PI * 2); ctx.fill();
    ctx.fillRect(w / 2 - Math.min(w, h) * 0.26, h * 0.62, Math.min(w, h) * 0.52, h * 0.5);
    ctx.fillStyle = 'rgba(255,255,255,.92)';
    ctx.font = `600 ${Math.max(12, Math.round(h / 14))}px system-ui, sans-serif`;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'top';
    ctx.fillText(nameOf(key), w - Math.round(h / 20), Math.round(h / 20));
  }
  function drawAll() {
    const t = now() / 1000;
    for (const [key, c] of canvases) drawFrame(c, key, t);
    for (const [key, c] of replayCanvases) drawFrame(c, key, t);
  }
  function ensureDraw() {
    if (!drawT && (canvases.size || replayCanvases.size)) { drawAll(); drawT = setInterval(drawAll, 83); }
    if (drawT && !canvases.size && !replayCanvases.size) { clearInterval(drawT); drawT = 0; }
  }

  function stopTimers() {
    clearInterval(pollT); clearInterval(levelT); clearTimeout(liveT);
    pollT = levelT = liveT = 0;
  }

  async function join(id) {
    if (state.relayId) leave();
    const my = ++gen;
    state.relayId = id; since = null;
    setStatus('connecting');
    if (config().join === 'error') { state.relayId = null; setStatus('idle'); const e = { code: 'unavailable', message: 'Could not reach this Relay' }; emit('error', e); throw e; }
    let d;
    try { d = await api.tool('relay_join', { id }); } catch (e) { if (my === gen) { state.relayId = null; setStatus('idle'); } throw e; }
    if (my !== gen) return d;
    relay = d.relay; lastMuted = !!relay?.me?.muted;
    liveT = setTimeout(() => { if (my === gen) setStatus('live'); }, 250);
    levelT = setInterval(levels, levelMs);
    pollT = setInterval(poll, pollMs);
    return d;
  }

  function leave() {
    if (!state.relayId) return;
    const id = state.relayId;
    gen++;
    stopTimers();
    canvases.clear(); ensureDraw();
    state.relayId = null; state.mic = false; state.camera = false; state.share = false; relay = null;
    setStatus('idle');
    api.tool('relay_leave', { id }).catch(() => {});
  }

  async function grant(kind) {
    const cfg = config();
    const fail = (code) => { const e = { code, message: code }; throw e; };
    if (cfg[kind]) fail(cfg[kind]);
    if (globalThis.isSecureContext === false) fail('insecure');
    if (globalThis.window && globalThis.window.top !== globalThis.window.self && !policyAllows(FEATURE[kind])) fail('frame_blocked');
    granted[kind] = true;
  }

  async function setMic(on) {
    if (on && !granted.mic) await grant('mic');
    state.mic = !!on;
    // The page keeps `me.muted` in step with `relay_mute {id}` (a toggle); my own change is not a host mute.
    if (state.relayId) lastMuted = !on;
    if (state.relayId) emit('status', { state: state.status, latencyMs: 180, peers: 6, relayed: false });
  }
  async function setCamera(on) {
    if (on && !granted.camera) await grant('camera');
    state.camera = !!on;
    syncPip();
    if (state.relayId) emit('status', { state: state.status, latencyMs: 180, peers: 6, relayed: false });
  }

  async function setShare(on, source = 'screen') {
    if (on && relay?.me?.role !== 'host') { const e = { code: 'forbidden', message: 'Only the host can share' }; throw e; }
    if (on && !granted.share) await grant(source?.device ? 'mic' : 'share');
    state.share = on ? (source === 'screen' ? 'screen' : 'sound') : false;
    // A window shares no sound in the fake either (like Chrome on a Mac); ?shareSound=1 gives the screen its sound.
    state.shareParts = on ? { picture: source === 'screen' ? true : null, sound: source !== 'screen' || config().shareSound === '1' ? true : null } : null;
    state.shareSound = null;
    syncPip();
    emit('share', state.share);
    if (state.relayId) emit('status', { state: state.status, latencyMs: 180, peers: 6, relayed: false });
  }

  async function devices() {
    const cfg = config();
    // `devices: n` (rocket.relayFake): n extra inputs of each kind, to check the pickers stay bounded.
    const many = (kind, label) => Array.from({ length: Math.min(500, cfg.devices | 0) }, (_, i) => ({ id: kind + '-' + i, label: label + ' ' + (i + 1) }));
    if (cfg.devices) return { mics: [{ id: 'default', label: 'Default' }, ...many('mic', 'Virtual input')], cameras: many('cam', 'Virtual camera') };
    return {
      mics: cfg.mic === 'nodevice' ? [] : [{ id: 'default', label: 'MacBook Pro Microphone' }, { id: 'usb', label: 'USB Podcast Mic' }],
      cameras: cfg.camera === 'nodevice' ? [] : [{ id: 'facetime', label: 'FaceTime HD Camera' }, { id: 'desk', label: 'Desk Camera 4K' }],
    };
  }
  const useDevice = (d = {}) => { if (d.mic) device.mic = d.mic; if (d.camera) device.camera = d.camera; };

  function attachVideo(key, canvas) {
    if (canvas) canvases.set(key, canvas); else canvases.delete(key);
    ensureDraw();
  }

  /* ---------- replay ---------- */
  const replayCanvases = new Map();
  let replayRelay = null;
  function replay(id) {
    const pl = new Map();
    const pemit = (type, v) => { for (const fn of pl.get(type) || []) { try { fn(v); } catch (e) { console.error(e); } } };
    let pos = 0, duration = 0, timer = 0, ready = false, playing = false, gone = false;
    const speed = () => +config().replaySpeed || 1;
    pemit('buffering', { on: true });
    const loaded = api.tool('relay_show', { id }).then((d) => {
      if (gone) return;
      replayRelay = d.relay;
      duration = d.relay?.recording?.durationMs || 0;
      if (config().replay === 'error' || !d.relay?.recording?.available) { pemit('error', { code: 'unavailable', message: 'No peer has this recording right now' }); return; }
      ready = true;
      pemit('buffering', { on: false });
      pemit('time', { ms: pos, durationMs: duration });
      if (playing) start();
    }, (e) => pemit('error', { code: e?.code || 'unavailable', message: e?.message || 'Could not load the recording' }));
    const tick = () => {
      pos = Math.min(duration, pos + 250 * speed());
      pemit('time', { ms: pos, durationMs: duration });
      const keys = stageKeys(replayRelay).map((p) => p.key);
      if (keys.length) { const tk = keys[Math.floor(pos / 9000) % keys.length]; pemit('levels', { [tk]: 0.3 + 0.5 * Math.abs(Math.sin(pos / 130)) }); }
      if (pos >= duration) { stop(); playing = false; pemit('levels', {}); pemit('ended', {}); }
    };
    const start = () => { if (!timer) timer = setInterval(tick, 250); };
    const stop = () => { clearInterval(timer); timer = 0; };
    return {
      get durationMs() { return duration; },
      get positionMs() { return pos; },
      get playing() { return playing; },
      loaded,
      on(type, fn) { if (!pl.has(type)) pl.set(type, new Set()); pl.get(type).add(fn); return () => pl.get(type)?.delete(fn); },
      play() { if (pos >= duration && duration) pos = 0; playing = true; if (ready) start(); },
      pause() { playing = false; stop(); pemit('levels', {}); },
      seek(ms) { pos = Math.max(0, Math.min(duration || ms, ms)); pemit('time', { ms: pos, durationMs: duration }); },
      attachVideo(key, canvas) { if (canvas) replayCanvases.set(key, canvas); else replayCanvases.delete(key); ensureDraw(); },
      attachShare(key, canvas) { this.attachVideo(key + '#share', canvas); },
      videoActive() { return playing && replayRelay?.kind === 'video' ? [...replayCanvases.keys()].filter((k) => !k.endsWith('#share')) : []; },
      shareActive() { return playing && replayRelay?.host?.share === 'screen' ? replayRelay.host.key : null; },
      destroy() { gone = true; stop(); playing = false; replayCanvases.clear(); ensureDraw(); pl.clear(); },
    };
  }

  const attachShare = (key, canvas) => attachVideo(key + '#share', canvas);
  function setShareParts(next = {}) {
    if (!state.shareParts) return;
    for (const k of ['picture', 'sound']) if (typeof next[k] === 'boolean' && state.shareParts[k] !== null) state.shareParts = { ...state.shareParts, [k]: next[k] };
    syncPip(); emit('share', state.share);
  }
  async function setShareSound(id) {
    if (state.share !== 'screen') return;
    state.shareSound = id || null;
    state.shareParts = { ...state.shareParts, sound: id ? true : null };
    emit('share', state.share);
  }
  function setVolume(next = {}) {
    const volume = { ...state.volume };
    for (const part of ['mic', 'sound']) { const v = Number(next[part]); if (Number.isFinite(v)) volume[part] = Math.min(2, Math.max(0, v)); }
    state.volume = volume;
    emit('share', state.share);
  }
  function setListenVolume(next = {}) {
    const listen = { ...state.listen };
    for (const part of ['voices', 'sound']) { const v = Number(next[part]); if (Number.isFinite(v)) listen[part] = Math.min(2, Math.max(0, v)); }
    state.listen = listen;
    emit('share', state.share);
  }
  function setPip(next = {}) { state.pip = { ...state.pip, ...next }; syncPip(); emit('share', state.share); }
  return { join, leave, setMic, setCamera, setShare, setShareParts, setShareSound, setVolume, setListenVolume, setPip, devices, useDevice, attachVideo, attachShare, on, off, replay, get state() { return { ...state }; }, fake: true };
}
