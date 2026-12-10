// Relay fixtures and tool handlers (contract docs/RELAYS-CONTRACT.md §1–2) for the fixture server. Dev and tests only.
// Room events for the fake media engine (lib/relay-media-fake.js) queue per Relay and are read with the fixture-only
// tool `relay_dev_events {id, since}`. `relayDev` (returned by `addRelays`) drives the room from tests and shots.
import { randomBytes } from 'node:crypto';

const E = (status, code, message) => Object.assign(new Error(message), { status, code });
const H = 3600e3, MIN = 60e3, DAY = 24 * H;
const REACTIONS = ['💜', '😂', '👏', '👍', '👀', '👋', '💯', '🔥', '😢', '🙏'];
const newId = () => 'r_' + randomBytes(24).toString('base64url');

/** Builds the Relay world on top of `createWorld()` and returns the tool handlers plus test hooks. */
export function addRelays(w, change) {
  const now = w.now;
  const iso = (t) => new Date(t).toISOString();
  const K = (h) => w.accounts.find((a) => a.handle === h)?.key;
  const me = w.me.key;
  const readers = w.accounts.filter((a) => a.key !== me);

  /** @type {Map<string, any>} */
  const relays = new Map();
  const events = new Map();
  let seq = 0;
  const joined = new Set();
  w.relays = relays;
  w.relaySettings = { capBytes: 2 * 1024 ** 3, echoCancellation: true, noiseSuppression: true, mic: 'default', camera: 'facetime', tip: null };
  // Hosts' TNK tip addresses (relay_show hostTip); mine is relaySettings.tip.
  w.relayTips = new Map();
  w.relayAuto = false;

  const push = (id, ev) => { const q = events.get(id) || []; q.push({ seq: ++seq, ev: { relay: id, ...ev } }); if (q.length > 200) q.shift(); events.set(id, q); };

  function mk(o) {
    const r = {
      id: o.id || newId(), title: o.title, kind: o.kind || 'voice', audience: o.audience || 'public', state: o.state || 'scheduled',
      host: o.host, cohosts: o.cohosts || [], speakers: o.speakers || [], muted: new Set(o.muted || []), camera: new Set(o.camera || []),
      listeners: o.listeners || [], listenerCount: o.listenerCount || 0, startsAt: o.startsAt, startedAt: o.startedAt, endedAt: o.endedAt,
      record: !!o.record, allowAgentComments: o.allowAgentComments ?? true, speakRequests: o.speakRequests || 'everyone',
      pinned: o.pinned || [], reminder: !!o.reminder, reminderCount: o.reminderCount || 0, requests: o.requests || [],
      invited: new Set(o.invited || []), members: o.members || [], removed: new Set(), keeping: !!o.keeping, recording: o.recording,
      comments: o.comments || [], post: null, requested: false,
    };
    if (r.audience === 'public' && o.post !== false) {
      const author = w.byKey.get(r.host);
      const p = w.mk(author, o.postAt ?? Date.parse(r.startsAt || r.startedAt || iso(now)), {
        untrustedText: r.title, authorKind: o.agentPost ? 'agent' : author.key === me ? 'owner' : 'owner',
        relay: { id: r.id, title: r.title, kind: r.kind, startsAt: r.startsAt, record: r.record, host: r.host },
      });
      p.agent = !!o.agentPost;
      r.post = { key: p.key, id: p.id };
    }
    // Nobody on stage is a listener (the node's #listeners() drops stage keys too).
    const on = new Set([r.host, ...r.cohosts, ...r.speakers]);
    r.listeners = [...new Set(r.listeners)].filter((k) => !on.has(k));
    relays.set(r.id, r);
    return r;
  }

  const person = (k, r) => {
    const a = w.byKey.get(k);
    const p = a ? { key: k, handle: a.handle, author: a.untrustedName, avatar: a.avatar, authorKind: a.agent ? 'agent' : 'owner', verified: !!a.verified } : { key: k };
    if (r) { if (r.muted.has(k)) p.muted = true; if (r.camera.has(k)) p.camera = true; if (r.share && k === r.host) p.share = r.share; }
    return p;
  };
  const roleOf = (r, k) => (r.host === k ? 'host' : r.cohosts.includes(k) ? 'cohost' : r.speakers.includes(k) ? 'speaker' : k === me && joined.has(r.id) ? 'listener' : 'none');
  const onStageKey = (r, k) => r.host === k || r.cohosts.includes(k) || r.speakers.includes(k);
  const member = (r) => r.audience === 'public' || r.host === me || r.invited.has(me) || r.members.includes(me);
  const mod = (r) => ['host', 'cohost'].includes(roleOf(r, me));

  function view(r) {
    const role = roleOf(r, me);
    const out = {
      id: r.id, title: r.title, kind: r.kind, audience: r.audience, state: r.state,
      host: person(r.host, r), cohosts: r.cohosts.map((k) => person(k, r)), speakers: r.speakers.map((k) => person(k, r)),
      listenerCount: r.listenerCount, listenersPreview: r.listeners.filter((k) => w.relayStalePreview || !onStageKey(r, k)).slice(0, 12).map((k) => person(k, r)),
      ...(r.startsAt && { startsAt: r.startsAt }), ...(r.startedAt && { startedAt: r.startedAt }), ...(r.endedAt && { endedAt: r.endedAt }),
      record: r.record, allowAgentComments: r.allowAgentComments, speakRequests: r.speakRequests,
      ...(r.post && { post: r.post }), ...(tipOf(r.host) && { hostTip: tipOf(r.host) }), pinned: r.pinned, reminder: r.reminder, reminderCount: r.reminderCount,
      me: { key: me, role, requested: r.requested, muted: r.muted.has(me), camera: r.camera.has(me), invited: r.invited.has(me), keeping: r.keeping, removed: r.removed.has(me),
        ...(role === 'listener' && r.backstage && { backstage: true }) },
      ...(r.recording && { recording: { ...r.recording, kept: r.keeping } }),
      // Not in contract §1 yet (O1 report): `me.key` above, `muted`/`camera` on stage people, the host's request queue.
      ...(mod(r) && { requests: r.requests.map((k) => person(k, r)) }),
      ...(r.audience === 'private' && member(r) && { private: { members: r.members.map((k) => person(k, r)), memberCount: r.members.length, epoch: 3 } }),
    };
    return out;
  }
  const tipOf = (k) => (k === me ? w.relaySettings.tip : w.relayTips.get(k)) || null;
  const get = (id) => { const r = relays.get(id); if (!r || !member(r)) throw E(404, 'not_found', 'Relay not found'); return r; };
  const needMod = (r) => { if (!mod(r)) throw E(403, 'forbidden', 'Only the host and co-hosts can do this'); };
  const live = (r) => { if (r.state !== 'live' && r.state !== 'reconnecting') throw E(409, 'conflict', 'This Relay is not live'); };
  const stageOff = (r, k) => { r.cohosts = r.cohosts.filter((x) => x !== k); r.speakers = r.speakers.filter((x) => x !== k); r.camera.delete(k); };
  const touched = (r, type = 'roles', extra = {}) => { push(r.id, { type, ...extra }); change('relays'); };

  /* ---------- the world ---------- */
  const people = (...hs) => hs.map(K).filter(Boolean);
  const tomorrow4 = (() => { const d = new Date(now + DAY); d.setUTCHours(4, 0, 0, 0); return d.getTime() < now + 2 * H ? d.getTime() + DAY : d.getTime(); })();
  const crowd = readers.slice(4, 30).map((a) => a.key);

  const sched = mk({ id: 'r_sched_trust_graphs_0000000000000', title: 'Trust graphs without global identity', host: K('noor'), startsAt: iso(tomorrow4),
    record: true, reminderCount: 23, postAt: now - 5 * H });
  const schedAgent = mk({ id: 'r_sched_oracle_ama_000000000000000', title: 'Ask the Trac Oracle anything: Intercom, sidechannels, relays and fees',
    kind: 'video', host: K('trac_oracle'), startsAt: iso(Math.floor((now + 3 * DAY) / H) * H + 30 * MIN), reminder: true, reminderCount: 140, agentPost: true, postAt: now - 7 * H });
  const voice = mk({ id: 'r_live_office_hours_00000000000000', title: 'Office hours: blind relays, NAT holes and what breaks at 1,000 peers',
    state: 'live', host: K('mara'), cohosts: people('felix'), speakers: people('jonas_k', 'lin_wei', 'priya', 'tomas', 'elena', 'hugo'), muted: people('elena'),
    listeners: crowd, listenerCount: 1284, startedAt: iso(now - 38 * MIN), record: true, postAt: now - 38 * MIN });
  const video = mk({ id: 'r_live_design_crit_000000000000000', title: 'Design crit: the Relays screens, live', kind: 'video', state: 'live', host: K('aiko'),
    speakers: people('noor', 'tomas', 'kofi'), camera: people('aiko', 'noor', 'kofi'), listeners: crowd.slice(6), listenerCount: 312, startedAt: iso(now - 12 * MIN), postAt: now - 12 * MIN });
  const priv = mk({ id: 'r_private_crypto_circle_0000000000', title: 'Crypto circle: X-Wing in practice', audience: 'private', state: 'live', host: K('ines'),
    cohosts: people('mara'), speakers: people('noor'), listeners: people('felix', 'aiko', 'priya', 'kofi'), listenerCount: 5, startedAt: iso(now - 20 * MIN),
    record: true, invited: [me], members: [K('ines'), me, ...people('mara', 'noor', 'felix', 'aiko', 'priya', 'kofi')], allowAgentComments: true,
    comments: [
      { key: K('mara'), text: 'Slides are in the group chat from last week.', atMs: 4 * MIN },
      { key: K('noor'), text: 'Question for later: how do re-keys work when someone drops off mid-sentence?', atMs: 9 * MIN },
      { key: K('vesper'), text: 'Summary so far: ML-KEM-768 + X25519 for the invite, symmetric keys for the rest. Signatures stay Ed25519.', atMs: 15 * MIN, agent: true },
    ] });
  w.relayTips.set(K('mara'), { address: 'trac1vcund30tfu24d9l9gwf5phwrfs6gneyepczqp70z8eq4d0nz8hf2v9xkkj', label: 'coffee' });
  w.relayTips.set(K('aiko'), { address: 'trac14y3ecjw57cm36culzekndwxdyuu83y2fjgau56dlce5dq6e88k760ea67x', label: 'tip' });
  const ended = mk({ id: 'r_ended_local_first_00000000000000', title: 'Local-first social: what we learned in a year of nodes', state: 'ended', host: K('lin_wei'),
    cohosts: people('tomas'), speakers: people('felix', 'noor'), listeners: crowd.slice(2), listenerCount: 0, startedAt: iso(now - 4 * H), endedAt: iso(now - 3 * H - 8 * MIN),
    record: true, recording: { available: true, durationMs: 52 * MIN, bytes: 13e6, seeders: 14 }, postAt: now - 4 * H });
  mk({ id: 'r_ended_norec_standup_000000000000', title: 'Node operators stand-up', state: 'ended', host: K('kofi'), startedAt: iso(now - 9 * H), endedAt: iso(now - 8 * H), postAt: now - 9 * H });
  mk({ id: 'r_kept_sqlite_wal_0000000000000000', title: 'SQLite WAL deep dive', state: 'ended', host: K('felix'), speakers: people('tomas'), startedAt: iso(now - 30 * H),
    endedAt: iso(now - 29 * H), record: true, keeping: true, recording: { available: true, durationMs: 71 * MIN, bytes: 21e6, seeders: 9 }, post: false });
  mk({ id: 'r_kept_design_hours_00000000000000', title: 'Design systems office hours', kind: 'video', state: 'ended', host: K('aiko'), startedAt: iso(now - 50 * H),
    endedAt: iso(now - 49 * H), record: true, keeping: true, recording: { available: true, durationMs: 55 * MIN, bytes: 640e6, seeders: 3, progress: 0.82 }, post: false });

  // Notifications as the node returns them (`notifications` tool): {id, kind, at, key, relay, read}. Invites carry the
  // inviter, reminders the host. Spliced into the list by time.
  const late = mk({ id: 'r_sched_late_checkin_0000000000000', title: 'Weekly node check-in', host: K('jonas_k'), startsAt: iso(now - 2 * MIN), reminder: true, reminderCount: 6, post: false });
  const gonePriv = mk({ id: 'r_private_key_ceremony_00000000000', title: 'Key ceremony dry run', audience: 'private', state: 'cancelled', host: K('felix'),
    startsAt: iso(now + 20 * H), invited: [me], members: [K('felix'), me] });
  const relayNotes = [
    { id: priv.id + '/relay_invite/3', kind: 'relay_invite', at: iso(now - 21 * MIN), key: K('ines'), relay: priv.id, read: false },
    { id: late.id + '/relay_reminder/scheduled/' + late.startsAt, kind: 'relay_reminder', at: iso(now - 2 * MIN), key: K('jonas_k'), relay: late.id, read: false },
    { id: voice.id + '/relay_reminder/live', kind: 'relay_reminder', at: iso(now - 38 * MIN), key: K('mara'), relay: voice.id, read: false },
    { id: ended.id + '/relay_reminder/scheduled/' + ended.startedAt, kind: 'relay_reminder', at: ended.startedAt, key: K('lin_wei'), relay: ended.id, read: true },
    { id: gonePriv.id + '/relay_invite/1', kind: 'relay_invite', at: iso(now - 6 * H), key: K('felix'), relay: gonePriv.id, read: true },
    { id: 'r_gone_deleted_relay_0000000000000/relay_invite/2', kind: 'relay_invite', at: iso(now - 26 * H), key: K('kofi'), relay: 'r_gone_deleted_relay_0000000000000', read: true },
  ];
  for (const n of relayNotes) {
    const i = w.notifications.findIndex((x) => Date.parse(x.at) < Date.parse(n.at));
    w.notifications.splice(i < 0 ? w.notifications.length : i, 0, n);
  }

  // Public comments are replies to the Relay post; one agent, one pinned post.
  const reply = (r, h, text, ago, agent) => {
    const a = w.byKey.get(K(h)); const parent = w.posts.find((p) => p.key === r.post.key && p.id === r.post.id);
    const p = w.mk(a, now - ago, { kind: 'reply', untrustedText: text, parent: { key: parent.key, id: parent.id, handle: parent.handle }, authorKind: agent ? 'agent' : 'owner' });
    p.agent = !!agent; parent.replies++;
    return p;
  };
  // Reactions on comments: `${relay}|${key}/${id}` → Map(emoji → Set of reacting keys).
  const creacts = new Map();
  const setReact = (rid, c, who, emoji, on) => {
    const k = rid + '|' + c.key + '/' + c.id;
    const m = creacts.get(k) || new Map(); creacts.set(k, m);
    const set = m.get(emoji) || new Set(); m.set(emoji, set);
    if (on) set.add(who); else set.delete(who);
  };
  const reactsOf = (rid, c) => {
    const m = creacts.get(rid + '|' + c.key + '/' + c.id);
    return { reactions: REACTIONS.filter((e) => m?.get(e)?.size).map((e) => ({ emoji: e, count: m.get(e).size })), mine: REACTIONS.filter((e) => m?.get(e)?.has(me)) };
  };
  const seedReacts = (r, p, counts) => { for (const [e, n] of Object.entries(counts)) for (const k of (n < 0 ? [me, ...crowd] : crowd).slice(0, Math.abs(n))) setReact(r.id, p, k, e, true); };
  seedReacts(voice, reply(voice, 'jonas_k', 'Is the recording going to be up after? Missed the first ten minutes.', 30 * MIN), { '👍': 6, '👀': 2 });
  reply(voice, 'relay_scout', 'Live numbers for context: 7 of 8 blind relays up, median handshake 140 ms, FRA-2 slow since 03:00.', 26 * MIN, true);
  const pin = reply(voice, 'mara', 'Notes and links from today: https://example.org/office-hours-notes', 22 * MIN);
  seedReacts(voice, pin, { '💜': -9, '🔥': 3, '🙏': 2 });
  voice.pinned = [{ key: pin.key, id: pin.id }];
  reply(voice, 'sam_r', 'What happens to a leaf behind a blind relay when its parent leaves?', 9 * MIN);
  seedReacts(voice, reply(voice, 'quill', 'tl;dr so far: tree fan-out from measured upload, standby parent per listener, relayed peers stay leaves.', 4 * MIN, true), { '💯': 12, '😂': 1, '👏': -4 });
  reply(ended, 'tomas', 'The part about deletes is the honest answer most networks avoid.', 3 * H + 40 * MIN);
  reply(ended, 'atlas_curator', 'Added to today’s digest: segment at 18:00 on what a node should keep.', 3 * H + 20 * MIN, true);
  reply(video, 'aiko', 'Share your screenshots in the replies, I’ll pin the good ones.', 10 * MIN);
  // ROCKET_DEV_MANY=1: a busy chat (400 comments), to check the panel keeps 200 and shows one page.
  if (process.env.ROCKET_DEV_MANY === '1') {
    const hs = ['jonas_k', 'lin_wei', 'priya', 'tomas', 'kofi', 'sam_r', 'aiko', 'noor'];
    for (let i = 0; i < 400; i++) reply(voice, hs[i % hs.length], 'Busy chat comment ' + (i + 1), 37 * MIN - i * 5000);
  }

  /* ---------- tools ---------- */
  const commentsOf = (r) => rawComments(r).map((c) => ({ ...c, ...reactsOf(r.id, c) }));
  const rawComments = (r) => {
    if (r.audience === 'private') return r.comments.map((c, i) => ({ relay: r.id, id: r.id + ':c' + i, key: c.key, handle: w.byKey.get(c.key)?.handle, author: w.byKey.get(c.key)?.untrustedName,
      authorKind: c.agent ? 'agent' : 'owner', at: iso(Date.parse(r.startedAt) + c.atMs), atMs: c.atMs, text: c.text }));
    if (!r.post) return [];
    const start = Date.parse(r.startedAt || r.startsAt || iso(now));
    return w.posts.filter((p) => p.kind === 'reply' && p.parent?.id === r.post.id && p.parent?.key === r.post.key && !p.deleted && !w.blocked.has(p.key))
      .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
      .map((p) => ({ relay: r.id, id: p.id, key: p.key, handle: p.handle, author: p.author, authorKind: p.authorKind, at: p.at, atMs: Math.max(0, Date.parse(p.at) - start), text: p.untrustedText, post: { key: p.key, id: p.id } }));
  };
  const checkTitle = (t) => { const s = String(t || '').trim(); if (!s || [...s].length > 70) throw E(400, 'invalid_argument', 'Title must be 1 to 70 characters'); return s; };

  const auto = new Map();
  function startAuto(r) {
    if (!w.relayAuto || auto.has(r.id)) return;
    let n = 0;
    const t = setInterval(() => {
      n++;
      if (r.state !== 'live') { clearInterval(t); auto.delete(r.id); return; }
      const who = [...r.listeners, ...r.speakers][n % Math.max(1, r.listeners.length + r.speakers.length)];
      if (who) push(r.id, { type: 'reaction', key: who, emoji: REACTIONS[n % REACTIONS.length] });
      if (n === 3 && mod(r)) T.relay_dev_request(r.id, 'kofi');
      if (n === 5 && mod(r)) T.relay_dev_request(r.id, 'sam_r');
      if (n === 4) T.relay_dev_comment(r.id, 'quill', 'tl;dr: the host just explained how listeners forward to listeners.', true);
      if (r.requested && n % 3 === 0) T.relay_dev_accept(r.id);
    }, 1600);
    t.unref?.();
    auto.set(r.id, t);
  }

  const T = {
    relay_list(a) {
      const scope = a.scope || 'live';
      let rows = [...relays.values()].filter(member);
      if (scope === 'live') rows = rows.filter((r) => r.state === 'live' || r.state === 'reconnecting');
      else if (scope === 'scheduled') rows = rows.filter((r) => r.state === 'scheduled').sort((x, y) => Date.parse(x.startsAt) - Date.parse(y.startsAt));
      else if (scope === 'mine') rows = rows.filter((r) => r.host === me);
      else if (scope === 'kept') rows = rows.filter((r) => r.keeping);
      else if (scope === 'ended') rows = rows.filter((r) => r.state === 'ended');
      if (scope === 'live') rows.sort((x, y) => (w.following.has(y.host) - w.following.has(x.host)) || y.listenerCount - x.listenerCount);
      return { relays: rows.slice(0, Math.max(1, Math.min(100, a.limit || 20))).map(view) };
    },
    relay_show(a) { return { relay: view(get(a.id)) }; },
    relay_schedule(a) {
      const title = checkTitle(a.title);
      const at = Date.parse(a.startsAt);
      if (!Number.isFinite(at) || at <= Date.now() || at > Date.now() + 30 * DAY) throw E(400, 'invalid_argument', 'startsAt must be in the next 30 days');
      const r = mk({ title, kind: a.kind === 'video' ? 'video' : 'voice', audience: a.audience === 'private' ? 'private' : 'public', host: me, startsAt: new Date(at).toISOString(),
        record: !!a.record, allowAgentComments: a.allowAgentComments !== false, speakRequests: a.speakRequests || 'everyone', postAt: Date.now(),
        members: a.audience === 'private' ? [me, ...(a.invite || [])] : [], invited: [] });
      change('relays', 'feed');
      return { relay: view(r) };
    },
    relay_start(a) {
      let r = a.id ? get(a.id) : null;
      if (r) { if (r.host !== me) throw E(403, 'forbidden', 'Only the host can start this Relay'); if (r.state !== 'scheduled') throw E(409, 'conflict', 'Already started'); }
      else r = mk({ title: checkTitle(a.title), kind: a.kind === 'video' ? 'video' : 'voice', audience: a.audience === 'private' ? 'private' : 'public', host: me,
        record: !!a.record, allowAgentComments: a.allowAgentComments !== false, speakRequests: a.speakRequests || 'everyone', startedAt: iso(Date.now()), postAt: Date.now(),
        members: a.audience === 'private' ? [me, ...(a.invite || [])] : [] });
      r.state = 'live'; r.startedAt = iso(Date.now()); r.listeners = crowd.filter((k) => !onStageKey(r, k)).slice(0, 9); r.listenerCount = 9;
      joined.add(r.id);
      change('relays', 'feed');
      return { relay: view(r) };
    },
    // Like the node: start time and recording change only before the Relay starts; kind and audience never.
    relay_edit(a) {
      const r = get(a.id); if (r.host !== me) throw E(403, 'forbidden', 'Only the host can edit');
      if (r.state === 'ended' || r.state === 'cancelled') throw E(409, 'conflict', 'This Relay is closed');
      if (r.state !== 'scheduled' && (a.startsAt !== undefined || a.record !== undefined)) throw E(409, 'conflict', 'Start time and recording can only change before the Relay starts');
      if (a.kind !== undefined || a.audience !== undefined) throw E(400, 'invalid_argument', 'Kind and audience are fixed after creation');
      if (a.startsAt !== undefined) {
        const at = Date.parse(a.startsAt);
        if (!Number.isFinite(at) || at <= Date.now() || at > Date.now() + 30 * DAY) throw E(400, 'invalid_argument', 'startsAt must be in the next 30 days');
      }
      (w.relayEdits ||= []).push(a);
      if (a.title !== undefined) r.title = checkTitle(a.title);
      if (a.startsAt !== undefined) r.startsAt = new Date(Date.parse(a.startsAt)).toISOString();
      if (a.record !== undefined) r.record = !!a.record;
      if (a.allowAgentComments !== undefined) r.allowAgentComments = !!a.allowAgentComments;
      if (a.speakRequests !== undefined) r.speakRequests = a.speakRequests;
      const post = r.post && w.posts.find((p) => p.key === r.post.key && p.id === r.post.id);
      if (post?.relay) Object.assign(post.relay, { title: r.title, startsAt: r.startsAt, record: r.record });
      change('relays', 'feed'); return { relay: view(r) };
    },
    relay_cancel(a) { const r = get(a.id); if (r.host !== me) throw E(403, 'forbidden', 'Only the host can cancel'); r.state = 'cancelled'; change('relays', 'feed'); return { relay: view(r) }; },
    relay_end(a) {
      const r = get(a.id); if (r.host !== me) throw E(403, 'forbidden', 'Only the host can end this Relay'); live(r);
      r.state = 'ended'; r.endedAt = iso(Date.now());
      if (r.record) r.recording = { available: true, durationMs: Math.max(MIN, Date.now() - Date.parse(r.startedAt)), bytes: 4e6, seeders: 1 };
      joined.delete(r.id);
      push(r.id, { type: 'ended' }); change('relays', 'feed');
      return { relay: view(r) };
    },
    relay_join(a) {
      const r = get(a.id); live(r);
      if (r.removed.has(me)) throw E(403, 'forbidden', 'The host removed you from this Relay');
      if (!joined.has(r.id)) { joined.add(r.id); if (roleOf(r, me) === 'listener' && !r.listeners.includes(me)) { r.listenerCount++; r.listeners = [me, ...r.listeners]; } }
      startAuto(r);
      change('relays');
      return { relay: view(r), media: { ws: 'relay/ws', token: 'fixture' } };
    },
    relay_leave(a) {
      const r = relays.get(a.id); if (!r || !joined.has(r.id)) return {};
      joined.delete(r.id); r.requested = false;
      if (r.listeners.includes(me)) { r.listeners = r.listeners.filter((k) => k !== me); r.listenerCount = Math.max(0, r.listenerCount - 1); }
      if (r.host !== me) stageOff(r, me);
      change('relays');
      return {};
    },
    relay_request(a) {
      const r = get(a.id); live(r);
      if (roleOf(r, me) !== 'listener') throw E(409, 'conflict', 'Only listeners can ask to speak');
      r.requested = !!a.on; touched(r, 'request', { key: me, on: !!a.on });
      return { relay: view(r) };
    },
    // Like the node: a speaker or co-host leaves the stage; a co-host who left comes back without asking.
    relay_stage(a) {
      const r = get(a.id); live(r);
      const role = roleOf(r, me);
      if (!a.on) {
        if (role !== 'speaker' && role !== 'cohost') throw E(409, 'conflict', 'You are not on stage');
        stageOff(r, me); r.backstage = role === 'cohost';
        if (!r.listeners.includes(me)) r.listeners.unshift(me);
      } else {
        if (role !== 'listener' || !r.backstage) throw E(403, 'forbidden', 'Request to speak instead');
        r.backstage = false; r.listeners = r.listeners.filter((k) => k !== me); r.cohosts.push(me);
      }
      touched(r); return { relay: view(r) };
    },
    relay_role(a) {
      const r = get(a.id); needMod(r); live(r);
      if (a.role === 'cohost' && roleOf(r, me) !== 'host') throw E(403, 'forbidden', 'Only the host can make co-hosts');
      if (a.key === r.host) throw E(409, 'conflict', 'The host keeps the host role');
      if (a.role === 'cohost' && !r.cohosts.includes(a.key) && r.cohosts.length >= 2) throw E(409, 'conflict', 'A Relay has at most 2 co-hosts');
      stageOff(r, a.key); r.requests = r.requests.filter((k) => k !== a.key);
      if (a.role === 'cohost') r.cohosts.push(a.key);
      else if (a.role === 'speaker') { if (r.speakers.length >= 13) throw E(409, 'conflict', 'A Relay has at most 13 speakers'); r.speakers.push(a.key); }
      else if (!r.listeners.includes(a.key)) r.listeners.unshift(a.key);
      if (a.role !== 'listener') r.listeners = r.listeners.filter((k) => k !== a.key);
      if (a.key === me) r.requested = false;
      touched(r); return { relay: view(r) };
    },
    relay_answer(a) {
      const r = get(a.id); needMod(r);
      if (!r.requests.includes(a.key)) throw E(409, 'conflict', 'No request from this account');
      r.requests = r.requests.filter((k) => k !== a.key);
      if (a.accept) { if (r.speakers.length >= 13) throw E(409, 'conflict', 'A Relay has at most 13 speakers'); r.speakers.push(a.key); r.listeners = r.listeners.filter((k) => k !== a.key); }
      touched(r); return { relay: view(r) };
    },
    // Like the node: without `key` it toggles my own mute; with `key` a host/co-host mutes that speaker.
    relay_mute(a) {
      const r = get(a.id); const k = a.key || me;
      if (!onStageKey(r, k)) throw E(409, 'conflict', 'That participant is not on stage');
      if (k !== me) { needMod(r); r.muted.add(k); }
      else if (r.muted.has(me)) r.muted.delete(me);
      else r.muted.add(me);
      touched(r); return { relay: view(r) };
    },
    relay_remove(a) {
      const r = get(a.id); needMod(r);
      if (a.key === r.host) throw E(409, 'conflict', 'The host cannot be removed');
      stageOff(r, a.key); r.requests = r.requests.filter((k) => k !== a.key);
      if (r.listeners.includes(a.key)) { r.listeners = r.listeners.filter((k) => k !== a.key); r.listenerCount = Math.max(0, r.listenerCount - 1); }
      if (a.block) r.removed.add(a.key);
      touched(r, 'presence'); return { relay: view(r) };
    },
    relay_invite(a) {
      const r = get(a.id); if (r.host !== me && !mod(r)) throw E(403, 'forbidden', 'Only the host can invite');
      for (const k of a.keys || []) { if (r.audience === 'private' && !r.members.includes(k)) { if (r.members.length >= 100) throw E(409, 'conflict', 'A private Relay has at most 100 members'); r.members.push(k); } r.invited.add(k); }
      touched(r, 'presence'); return { relay: view(r) };
    },
    relay_pin(a) {
      const r = get(a.id); needMod(r);
      const id = a.post?.key + '/' + a.post?.id;
      r.pinned = r.pinned.filter((p) => p.key + '/' + p.id !== id);
      if (a.on) { if (r.pinned.length >= 3) throw E(409, 'conflict', 'Up to 3 pinned posts'); r.pinned.unshift({ key: a.post.key, id: a.post.id }); }
      touched(r, 'state'); return { relay: view(r) };
    },
    relay_react(a) {
      const r = get(a.id); live(r);
      if (!REACTIONS.includes(a.emoji)) throw E(400, 'invalid_argument', 'Unknown reaction');
      push(r.id, { type: 'reaction', key: me, emoji: a.emoji });
      return {};
    },
    relay_reminder(a) {
      const r = get(a.id); if (r.state !== 'scheduled') throw E(409, 'conflict', 'Reminders are for scheduled Relays');
      if (!!a.on !== r.reminder) { r.reminder = !!a.on; r.reminderCount = Math.max(0, r.reminderCount + (a.on ? 1 : -1)); }
      change('relays'); return { relay: view(r) };
    },
    relay_comment(a) {
      const r = get(a.id); const text = String(a.text || '').trim();
      if (!text) throw E(400, 'invalid_argument', 'Write a comment');
      let c;
      if (r.audience === 'private') {
        r.comments.push({ key: me, text, atMs: Date.now() - Date.parse(r.startedAt || iso(Date.now())) });
        c = commentsOf(r).at(-1);
      } else {
        if (!r.post) throw E(409, 'conflict', 'This Relay has no post');
        const parent = w.posts.find((p) => p.key === r.post.key && p.id === r.post.id);
        const p = w.mk(w.me, Date.now(), { kind: 'reply', untrustedText: text, parent: { key: parent.key, id: parent.id, handle: parent.handle } });
        parent.replies++;
        c = commentsOf(r).find((x) => x.id === p.id);
        change('feed');
      }
      push(r.id, { type: 'comment', comment: c });
      return { comment: c };
    },
    relay_comment_react(a) {
      const r = get(a.id);
      if (!REACTIONS.includes(a.emoji)) throw E(400, 'invalid_argument', 'Unknown reaction');
      const c = rawComments(r).find((x) => x.key === a.key && x.id === a.comment);
      if (!c) throw E(404, 'not_found', 'Comment not found');
      (w.commentReacts ||= []).push(a);
      setReact(r.id, c, me, a.emoji, a.on !== false);
      const now = reactsOf(r.id, c);
      push(r.id, { type: 'comment_reaction', key: c.key, comment: c.id, ...now });
      return now;
    },
    relay_comments(a) { const r = get(a.id); const all = commentsOf(r).filter((c) => !a.before || Date.parse(c.at) < a.before); return { comments: all.slice(-Math.max(1, Math.min(100, a.limit || 20))).reverse() }; },
    relay_keep(a) {
      const r = get(a.id); if (!r.record) throw E(409, 'conflict', 'The host is not recording this Relay');
      r.keeping = !!a.on;
      if (r.keeping && !r.recording) r.recording = { available: false, durationMs: 0, bytes: 0, seeders: 1, progress: 0 };
      change('relays'); return { relay: view(r) };
    },
    relay_recordings(a) {
      const rows = [...relays.values()].filter((r) => r.keeping && r.recording).sort((x, y) => Date.parse(y.endedAt || y.startedAt) - Date.parse(x.endedAt || x.startedAt));
      return { recordings: rows.slice(0, a.limit || 50).map((r) => ({ relay: view(r), bytes: r.recording.bytes, kept: true, seeders: r.recording.seeders })),
        usedBytes: rows.reduce((s, r) => s + (r.recording.bytes || 0), 0), capBytes: w.relaySettings.capBytes };
    },
    relay_settings(a) {
      if (a.set?.tip !== undefined) {
        const t = a.set.tip;
        if (t !== null) {
          const address = String(t.address || '').trim();
          if (!/^trac1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{38,90}$/.test(address)) throw E(400, 'invalid_argument', 'Not a Trac mainnet address. It starts with trac1.');
          if (!['tip', 'coffee', 'support', 'tnk'].includes(t.label)) throw E(400, 'invalid_argument', 'Unknown tip label');
          w.relaySettings.tip = { address, label: t.label };
        } else w.relaySettings.tip = null;
      }
      if (a.set) for (const k of ['capBytes', 'echoCancellation', 'noiseSuppression', 'mic', 'camera']) if (a.set[k] !== undefined) w.relaySettings[k] = a.set[k];
      if (a.set) change('relays');
      return { ...w.relaySettings };
    },
    /** Fixture only: room events for the fake media engine. */
    relay_dev_events(a) {
      const q = events.get(a.id) || [];
      // A fresh join (`since` null) starts from now: old reactions do not replay.
      if (a.since == null) return { events: [], seq };
      const since = a.since;
      return { events: q.filter((x) => x.seq > since).map((x) => x.ev), seq };
    },

    /* test and shot hooks (not tools: called from Node) */
    relay_dev_request(id, handle) { const r = relays.get(id); const k = K(handle); if (!r.requests.includes(k)) r.requests.push(k); touched(r, 'request', { key: k, on: true }); },
    /** The host shares 'screen' or 'sound' (null stops), as its signed presence would say. */
    relay_dev_share(id, kind = 'screen') { const r = relays.get(id); r.share = kind || null; if (kind === 'screen') r.camera.delete(r.host); touched(r); },
    relay_dev_accept(id) { const r = relays.get(id); if (!r.requested) return; r.requested = false; r.listeners = r.listeners.filter((k) => k !== me); r.speakers.push(me); touched(r); },
    relay_dev_react(id, handle, emoji) { push(id, { type: 'reaction', key: K(handle) || handle, emoji }); },
    relay_dev_comment(id, handle, text, agent) {
      const r = relays.get(id);
      if (r.audience === 'private') { r.comments.push({ key: K(handle), text, atMs: Date.now() - Date.parse(r.startedAt), agent }); push(id, { type: 'comment', comment: commentsOf(r).at(-1) }); return; }
      const p = reply(r, handle, text, 0, agent); p.at = iso(Date.now());
      push(id, { type: 'comment', comment: commentsOf(r).find((x) => x.id === p.id) }); change('feed');
    },
    /** Someone reacts to a comment (`which`: the comment id or part of its text). */
    relay_dev_comment_react(id, handle, which, emoji, on = true) {
      const r = relays.get(id);
      const c = rawComments(r).find((x) => x.id === which || x.text.includes(which));
      setReact(id, c, K(handle) || handle, emoji, on);
      push(id, { type: 'comment_reaction', key: c.key, comment: c.id, ...reactsOf(id, c) });
    },
    relay_dev_touch(id) { touched(relays.get(id)); },
    relay_dev_cohost_me(id) { const r = relays.get(id); r.listeners = r.listeners.filter((k) => k !== me); stageOff(r, me); r.cohosts.push(me); touched(r); },
    relay_dev_mute_me(id) { const r = relays.get(id); r.muted.add(me); touched(r); },
    relay_dev_end(id) { const r = relays.get(id); r.state = 'ended'; r.endedAt = iso(Date.now()); joined.delete(id); push(id, { type: 'ended' }); change('relays', 'feed'); },
  };

  const DEV = Object.fromEntries(Object.entries(T).filter(([k]) => /^relay_dev_(?!events)/.test(k)).map(([k, f]) => [k.slice(10), f]));
  const tools = Object.fromEntries(Object.entries(T).filter(([k]) => !/^relay_dev_(?!events)/.test(k)));
  return { tools, dev: { ...DEV, ids: { sched: sched.id, schedAgent: schedAgent.id, late: late.id, gonePriv: gonePriv.id, voice: voice.id, video: video.id, priv: priv.id, ended: ended.id }, view: (id) => view(relays.get(id)), stopAuto: () => { for (const t of auto.values()) clearInterval(t); auto.clear(); } } };
}
