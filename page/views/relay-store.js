// Relays: the one Relay this page is in (room open or docked), the media engine and room events.
// The engine is lib/relay-media.js (contract §4), loaded on first use; the fixture server serves the fake engine there.
import { useState, useEffect, useRef, useApp, toast, act } from '../lib/ui.js';
import { onStage, toggleCommentReaction, applyCommentReaction } from '../lib/relay-format.js';

const S = {
  id: null, open: false, relay: null, status: 'idle', mic: false, camera: false, share: false, shareParts: null, shareSound: null, volume: { mic: 1, sound: 1 }, listen: { voices: 1, sound: 1 }, pip: null, pipActive: false,
  error: null, mediaErr: null,
  ended: false, comments: null, bursts: [], panel: null, start: null, confirmRec: false,
};
const subs = new Set();
const levelSubs = new Set();
let levels = {};
let engineP = null, engine = null, api = null, refreshT = 0, burstId = 0;

export const session = () => S;

// Does this node have Relays? Asked once per page load from GET /tools (a 0.1.15 node has no relay_* tools; the page
// then makes no Relay calls and hides the Relay button).
let supportP = null, support = null;
export function loadSupport(a) {
  supportP ??= a.tools().then((l) => { support = !!l?.tools?.some((t) => t.name === 'relay_list' || t.name === 'rocket_relay_list'); return support; },
    () => { supportP = null; return false; });
  return supportP;
}
/** true / false once known, null while asking. */
export function useRelaySupport() {
  const { api } = useApp();
  const [v, setV] = useState(support);
  useEffect(() => { if (v === null) loadSupport(api).then(setV); }, []);
  return v;
}
export function patch(p) { Object.assign(S, p); for (const f of [...subs]) f(); }
export function useSession() {
  const [, force] = useState(0);
  useEffect(() => { const f = () => force((x) => x + 1); subs.add(f); return () => subs.delete(f); }, []);
  return S;
}

/** Speaking level of `key` (0..1) written straight to the element as `--lv` and `.speaking`: no re-render at 10/s. */
export function useLevelRef(key) {
  const ref = useRef(null);
  useEffect(() => {
    const f = (lv) => {
      const el = ref.current; if (!el) return;
      const v = lv[key] || 0;
      el.style.setProperty('--lv', v.toFixed(2));
      el.classList.toggle('speaking', v > 0.12);
    };
    f(levels);
    levelSubs.add(f);
    return () => levelSubs.delete(f);
  }, [key]);
  return ref;
}
/** Re-render when the set of speaking keys changes (dock, video grid's active speaker). */
export function useSpeaking() {
  const [s, setS] = useState('');
  useEffect(() => {
    const f = (lv) => { const k = Object.keys(lv).filter((x) => lv[x] > 0.12).sort().join(','); setS((o) => (o === k ? o : k)); };
    f(levels); levelSubs.add(f); return () => levelSubs.delete(f);
  }, []);
  return s ? s.split(',') : [];
}
export const currentLevels = () => levels;

/** Load the media engine once. Rejects when this node serves no engine (Relays not available). */
export function loadEngine(a) {
  api = a;
  if (!engineP) {
    engineP = import('../lib/relay-media.js').then((m) => {
      engine = m.createRelayEngine({ api: a });
      // Diagnostics from the browser console (and tests): audio buffer events and decoded video frames per speaker.
      globalThis.rocketRelayStats = () => engine.stats?.();
      engine.on('levels', (lv) => { levels = lv || {}; for (const f of levelSubs) f(levels); });
      engine.on('status', (st) => { if (!S.id) return; patch({ status: st.state === 'ended' ? 'ended' : st.state, mic: !!engine.state.mic, camera: !!engine.state.camera, ...(st.state === 'ended' && { ended: true }) }); });
      engine.on('error', (e) => { if (S.id) patch({ error: e }); });
      // Sharing can stop outside the page (the browser's "Stop sharing" bar); picture, sound and camera corner change here.
      engine.on('share', () => { if (S.id) patch(shareState()); });
      try { const pip = JSON.parse(localStorage.getItem('rocket.relayPip') || 'null'); if (pip) engine.setPip?.(pip); } catch { /* defaults */ }
      try { const v = JSON.parse(localStorage.getItem('rocket.relayVolume') || 'null'); if (v) engine.setVolume?.(v); } catch { /* defaults */ }
      try { const v = JSON.parse(localStorage.getItem('rocket.relayListen') || 'null'); if (v) engine.setListenVolume?.(v); } catch { /* defaults */ }
      engine.on('event', onEvent);
      return engine;
    }, (e) => { engineP = null; throw e; });
  }
  return engineP;
}
export const getEngine = () => engine;

let live = [];
const commentKey = (c) => (c.post?.key || c.key || '') + '/' + c.id;
/** Comments kept in memory for the open Relay: the newest COMMENTS_MAX, plus the pinned ones (at most 3). */
export const COMMENTS_MAX = 200;
const pinKey = (c) => (c.post ? c.post.key + '/' + c.post.id : null);
/** Comments in time order, each once (a live comment and its synced reply share the post id); bounded to `max`
 * newest, keeping the pinned (`pinned`: the Relay's pin refs) however old. */
export function mergeComments(list, more, pinned = S.relay?.pinned, max = COMMENTS_MAX) {
  const seen = new Map();
  for (const c of [...(list || []), ...more]) if (c && !seen.has(commentKey(c))) seen.set(commentKey(c), c);
  const all = [...seen.values()].sort((a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0));
  if (all.length <= max) return all;
  const pins = new Set((pinned || []).slice(0, 3).map((p) => p.key + '/' + p.id));
  const keep = new Set(all.filter((c) => !pins.has(pinKey(c))).slice(-max));
  return all.filter((c) => keep.has(c) || pins.has(pinKey(c)));
}
/** The loaded comment list plus live comments that arrived before it. */
export function withLive(list) {
  const merged = mergeComments(list, live);
  live = [];
  return merged;
}

function onEvent(ev) {
  if (!S.id || (ev.relay && ev.relay !== S.id)) return;
  if (ev.type === 'reaction') {
    const b = { id: ++burstId, key: ev.key, emoji: ev.emoji };
    patch({ bursts: [...S.bursts.slice(-11), b] });
    setTimeout(() => patch({ bursts: S.bursts.filter((x) => x.id !== b.id) }), 1600);
    return;
  }
  if (ev.type === 'comment') {
    if (!ev.comment) return;
    // Before the panel has loaded the list, keep live comments so they are merged in when it opens.
    if (S.comments) patch({ comments: mergeComments(S.comments, [ev.comment]) });
    else live = mergeComments(live, [ev.comment], [], 100);
    return;
  }
  if (ev.type === 'comment_reaction') {
    if (S.comments) patch({ comments: applyCommentReaction(S.comments, ev) });
    else live = applyCommentReaction(live, ev);
    return;
  }
  if (ev.type === 'ended') { patch({ ended: true, status: 'ended', mic: false, camera: false, share: false }); refresh(); return; }
  refresh();
}

/**
 * My reaction on a comment, on or off: shown at once, then set to what the node answers (or put back when it fails).
 * Returns the answer ({ reactions, mine }) so a page of older comments outside the store can follow.
 */
export async function reactComment(c, emoji, on) {
  const id = S.id;
  if (!id || !api) return undefined;
  const ref = { key: c.key, comment: c.id };
  const mine = toggleCommentReaction(c, emoji, on);
  if (S.comments) patch({ comments: applyCommentReaction(S.comments, { ...ref, reactions: mine.reactions, mine: mine.mine }) });
  const d = await act(() => api.tool('relay_comment_react', { id, key: c.key, comment: c.id, emoji, on }));
  if (S.id !== id) return d;
  const now = d && Array.isArray(d.reactions) ? { ...ref, reactions: d.reactions, mine: d.mine } : { ...ref, reactions: c.reactions || [], mine: c.mine || [] };
  if (S.comments) patch({ comments: applyCommentReaction(S.comments, now) });
  return now;
}

/** Re-read the room (debounced): roles, requests, presence, pins. */
export function refresh() {
  clearTimeout(refreshT);
  refreshT = setTimeout(async () => {
    const id = S.id; if (!id || !api) return;
    try {
      const d = await api.tool('relay_show', { id });
      if (S.id !== id) return;
      const before = S.relay;
      patch({ relay: d.relay });
      noticeChanges(before, d.relay);
    } catch { /* keep the last state */ }
  }, 60);
}

function noticeChanges(a, b) {
  if (!a || !b) return;
  const was = a.me?.role, now = b.me?.role;
  if (was === 'listener' && (now === 'speaker' || now === 'cohost')) toast(now === 'cohost' ? 'You’re a co-host now' : 'You’re a speaker now. Turn on your mic when you’re ready.');
  if (onStage(a) && now === 'listener') { toast('You’re a listener again'); if (S.mic) engine?.setMic(false).catch(() => {}); if (S.camera) engine?.setCamera(false).catch(() => {}); patch({ mic: false, camera: false }); }
  if (!a.me?.muted && b.me?.muted && S.mic) { engine?.setMic(false).catch(() => {}); patch({ mic: false }); toast('A host muted your microphone'); }
  if (!a.me?.removed && b.me?.removed) { toast('The host removed you from this Relay'); leaveRelay(); }
  if (b.state === 'ended' && !S.ended) patch({ ended: true, status: 'ended', mic: false });
}

/** Join a Relay (one at a time) and open the room sheet. */
export async function joinRelay(a, id, { open = true } = {}) {
  if (S.id === id) { patch({ open }); return; }
  if (S.id) leaveRelay();
  live = [];
  patch({ id, open, relay: null, status: 'connecting', mic: false, camera: false, share: false, error: null, mediaErr: null, ended: false, comments: null, bursts: [], panel: null, confirmRec: false });
  levels = {};
  let eng;
  try { eng = await loadEngine(a); } catch {
    if (S.id === id) patch({ status: 'unavailable' });
    return;
  }
  try {
    const d = await eng.join(id);
    const relay = d?.relay || (await a.tool('relay_show', { id })).relay;
    if (S.id === id) patch({ relay, status: eng.state.status === 'live' ? 'live' : S.status });
  } catch (e) {
    if (S.id === id) patch({ status: 'failed', error: e });
  }
}

export function leaveRelay() {
  if (!S.id) return;
  try { engine?.leave(); } catch { /* */ }
  levels = {};
  for (const f of levelSubs) f(levels);
  patch({ id: null, open: false, relay: null, status: 'idle', mic: false, camera: false, share: false, error: null, mediaErr: null, ended: false, comments: null, bursts: [], panel: null, confirmRec: false });
}

/** Open the Start / Schedule sheet (composer Relay button). */
export const openStart = (opts = {}) => patch({ start: opts });

// Recorded Relays: each speaker confirms once per Relay before the first mic-on.
const REC_KEY = 'rocket.relayRecOk';
export function recConfirmed(id) { try { return JSON.parse(localStorage.getItem(REC_KEY) || '[]').includes(id); } catch { return false; } }
export function rememberRec(id) { try { const l = JSON.parse(localStorage.getItem(REC_KEY) || '[]').filter((x) => x !== id); l.push(id); localStorage.setItem(REC_KEY, JSON.stringify(l.slice(-50))); } catch { /* */ } }

/** Turn my microphone on or off (with the one-time recording confirm). */
export async function setMic(on, { confirmed = false } = {}) {
  if (!engine || !S.relay) return;
  if (on && S.relay.record && !confirmed && !recConfirmed(S.relay.id)) { patch({ confirmRec: true }); return; }
  try {
    await engine.setMic(on);
    patch({ mic: !!engine.state.mic, mediaErr: null });
  } catch (e) { patch({ mic: false, mediaErr: { code: e?.code || 'error', what: 'mic' } }); return; }
  await syncMute(!!engine.state.mic);
}

/** `relay_mute {id}` without `key` toggles my own mute on the node: call it when the node's state differs. */
async function syncMute(micOn) {
  const r = S.relay;
  if (!api || !r || !onStage(r) || !!r.me?.muted !== micOn) return;
  try {
    const d = await api.tool('relay_mute', { id: r.id });
    if (S.id === r.id && d?.relay) patch({ relay: d.relay });
  } catch { refresh(); }
}
const shareState = () => ({ share: engine?.state.share || false, shareParts: engine?.state.shareParts || null,
  shareSound: engine?.state.shareSound || null, volume: engine?.state.volume || { mic: 1, sound: 1 }, listen: engine?.state.listen || { voices: 1, sound: 1 },
  pip: engine?.state.pip || null, pipActive: !!engine?.state.pipActive, camera: !!engine?.state.camera });

/** Host only: share a screen, window or tab ('screen'), only a tab's sound ('sound'), or a sound input ({ device }). */
export async function setShare(on, source) {
  if (!engine?.setShare || !S.relay) return;
  try {
    await engine.setShare(on, source);
    patch({ ...shareState(), mediaErr: null });
  } catch (e) {
    // Closing the browser's picker is not an error.
    if (e?.code === 'cancelled') return;
    patch({ ...shareState(), mediaErr: { code: e?.code || 'error', what: source?.device ? 'sound' : 'screen', source } });
  }
}

/** Host, during a screen share: send a sound input's sound (a game through a loopback device) with the picture. */
export async function setShareSound(id) {
  if (!engine?.setShareSound) return;
  try {
    await engine.setShareSound(id);
    patch({ ...shareState(), mediaErr: null });
  } catch (e) {
    patch({ ...shareState(), mediaErr: { code: e?.code || 'error', what: 'sound', source: { device: id } } });
  }
}

/** Host: turn the shared picture or sound off and on ({ picture?, sound? }). */
export function setShareParts(next) { engine?.setShareParts?.(next); patch(shareState()); }

/** Host: the camera's corner and size in the shared screen, or on: false for a separate video. Remembered. */
/** Speaker: how loud the mic and the shared sound go out to everyone ({ mic?, sound? }, 0..2). Remembered on this device. */
export function setVolume(next) {
  engine?.setVolume?.(next);
  try { localStorage.setItem('rocket.relayVolume', JSON.stringify(engine?.state.volume)); } catch { /* private window */ }
  patch(shareState());
}

/** Anyone: how loud others' voices and shared sound are for me only ({ voices?, sound? }, 0..2). Remembered on this device. */
export function setListenVolume(next) {
  engine?.setListenVolume?.(next);
  try { localStorage.setItem('rocket.relayListen', JSON.stringify(engine?.state.listen)); } catch { /* private window */ }
  patch(shareState());
}

export function setPip(next) {
  engine?.setPip?.(next);
  try { localStorage.setItem('rocket.relayPip', JSON.stringify(engine?.state.pip)); } catch { /* private window */ }
  patch(shareState());
}

export async function setCamera(on) {
  if (!engine || !S.relay) return;
  try {
    await engine.setCamera(on);
    patch({ camera: !!engine.state.camera, mediaErr: null });
  } catch (e) { patch({ camera: false, mediaErr: { code: e?.code || 'error', what: 'camera' } }); }
}
