// Relays: pure time, size and validation helpers. No DOM. Times travel as ISO UTC strings; the page shows them in
// the browser's own time zone (`Intl.DateTimeFormat(undefined, …)`). Every function takes an optional `timeZone` and
// `locale` so tests can pin them; the page passes neither.

export const TITLE_MAX = 70;
export const MAX_AHEAD_DAYS = 30;
export const MAX_AHEAD_MS = MAX_AHEAD_DAYS * 24 * 3600e3;
/** Reactions a Relay accepts (contract §2 relay_react, relay_comment_react). */
export const REACTIONS = ['💜', '😂', '👏', '👍', '👀', '👋', '💯', '🔥', '😢', '🙏'];
/** Microsoft Fluent Emoji 3D pictures for the reactions (assets/emoji, MIT); the text emoji stands in if one fails. */
const REACTION_FILE = { '💜': 'purple_heart', '😂': 'tears_of_joy', '👏': 'clapping_hands', '👍': 'thumbs_up', '👀': 'eyes',
  '👋': 'waving_hand', '💯': 'hundred_points', '🔥': 'fire', '😢': 'crying_face', '🙏': 'folded_hands' };
export const reactionImg = (emoji) => (REACTION_FILE[emoji] ? 'assets/emoji/' + REACTION_FILE[emoji] + '.png' : null);
export const ROLE_LABEL = { host: 'Host', cohost: 'Co-host', speaker: 'Speaker', listener: 'Listener' };

const MIN = 60e3, HOUR = 60 * MIN, DAY = 24 * HOUR;
const t = (x) => (typeof x === 'number' ? x : Date.parse(x));
const pad = (n) => String(n).padStart(2, '0');

/** Wall-clock parts of an instant in a time zone (default: the browser's). */
export function partsIn(ms, timeZone) {
  const f = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const o = {};
  for (const p of f.formatToParts(new Date(ms))) if (p.type !== 'literal') o[p.type] = +p.value;
  if (o.hour === 24) o.hour = 0;
  return o;
}

/** `{date:'YYYY-MM-DD', time:'HH:MM'}` for <input type=date/time>, in the given (or browser) zone. */
export function localInputs(at, timeZone) {
  const p = partsIn(t(at), timeZone);
  return { date: `${p.year}-${pad(p.month)}-${pad(p.day)}`, time: `${pad(p.hour)}:${pad(p.minute)}` };
}

/**
 * Local date + time (as typed in the pickers) → ISO UTC. `null` when the input is malformed or names a time that
 * does not exist on that day (the hour skipped when clocks go forward). A repeated hour (clocks go back) resolves
 * to the first one.
 */
export function localToUtc(date, time, timeZone) {
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date || ''), h = /^(\d{2}):(\d{2})$/.exec(time || '');
  if (!d || !h) return null;
  const want = { year: +d[1], month: +d[2], day: +d[3], hour: +h[1], minute: +h[2] };
  if (want.month < 1 || want.month > 12 || want.day < 1 || want.day > 31 || want.hour > 23 || want.minute > 59) return null;
  const guess = Date.UTC(want.year, want.month - 1, want.day, want.hour, want.minute);
  const offsetAt = (ms) => { const p = partsIn(ms, timeZone); return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000; };
  // Two candidate offsets (before and after a change near this time); keep the earliest instant that matches.
  const cands = [...new Set([offsetAt(guess - DAY / 2), offsetAt(guess), offsetAt(guess + DAY / 2)])].map((o) => guess - o).sort((a, b) => a - b);
  for (const c of cands) {
    const p = partsIn(c, timeZone);
    if (p.year === want.year && p.month === want.month && p.day === want.day && p.hour === want.hour && p.minute === want.minute) return new Date(c).toISOString();
  }
  return null;
}

/** "Sat, Dec 6 · 8:00 PM" in the browser's (or given) zone and locale; the year shows when it is not this year. */
export function whenLabel(at, { timeZone, locale, now = Date.now() } = {}) {
  const ms = t(at);
  if (!Number.isFinite(ms)) return '';
  const sameYear = partsIn(ms, timeZone).year === partsIn(now, timeZone).year;
  const day = new Intl.DateTimeFormat(locale, { timeZone, weekday: 'short', month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }) }).format(ms);
  const clock = new Intl.DateTimeFormat(locale, { timeZone, hour: 'numeric', minute: '2-digit' }).format(ms);
  return day + ' · ' + clock;
}

/** Short zone name for the picker hint ("PST", "GMT+9"). */
export function zoneLabel(at = Date.now(), { timeZone, locale } = {}) {
  try {
    return new Intl.DateTimeFormat(locale, { timeZone, timeZoneName: 'short' }).formatToParts(t(at)).find((p) => p.type === 'timeZoneName')?.value || '';
  } catch { return ''; }
}

/** The browser's zone id ("Europe/Berlin"), or ''. */
export function zoneId() { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch { return ''; } }

/** "in 2 hours", "in 5 minutes", "tomorrow", "2 hours ago", "now". */
export function relative(at, { now = Date.now(), locale } = {}) {
  const d = t(at) - now;
  if (!Number.isFinite(d)) return '';
  const a = Math.abs(d);
  const rtf = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
  if (a < MIN) return rtf.format(0, 'second');
  if (a < HOUR) return rtf.format(Math.round(d / MIN), 'minute');
  if (a < DAY) return rtf.format(Math.round(d / HOUR), 'hour');
  return rtf.format(Math.round(d / DAY), 'day');
}

/**
 * Check the schedule pickers. Returns `{ ok: true, iso }` or `{ ok: false, error }` with a plain sentence.
 * The start must be at least a minute ahead and at most 30 days ahead.
 */
export function validateSchedule({ date, time }, { now = Date.now(), timeZone } = {}) {
  if (!date || !time) return { ok: false, error: 'Choose a date and a time.' };
  const iso = localToUtc(date, time, timeZone);
  if (!iso) {
    // Well-formed input that has no instant: the hour the clocks skip.
    if (/^\d{4}-\d{2}-\d{2}$/.test(date) && /^\d{2}:\d{2}$/.test(time)) return { ok: false, error: 'That time does not exist on this day because the clocks change. Pick another time.' };
    return { ok: false, error: 'Choose a valid date and time.' };
  }
  const ms = Date.parse(iso);
  if (ms < now + MIN) return { ok: false, error: 'Choose a time in the future.' };
  if (ms > now + MAX_AHEAD_MS) return { ok: false, error: `You can schedule up to ${MAX_AHEAD_DAYS} days ahead.` };
  return { ok: true, iso };
}

/**
 * relay_edit arguments: only what changed. `orig` and `next` carry title, record, allowAgentComments, speakRequests;
 * `when` is the checked start (`validateSchedule` result, or `{ok, iso, same: true}` for an untouched time).
 */
export function editChanges(orig, next, when) {
  const out = {};
  for (const k of ['title', 'record', 'allowAgentComments', 'speakRequests']) if (next[k] !== orig[k]) out[k] = next[k];
  if (when?.ok && !when.same && when.iso) out.startsAt = when.iso;
  return out;
}

/** Picker bounds: `{min, max}` dates for <input type=date>. */
export function dateBounds({ now = Date.now(), timeZone } = {}) {
  return { min: localInputs(now, timeZone).date, max: localInputs(now + MAX_AHEAD_MS, timeZone).date };
}

/** A sensible default start: the next full hour at least 30 minutes away. */
export function defaultStart({ now = Date.now(), timeZone } = {}) {
  const next = Math.ceil((now + 30 * MIN) / HOUR) * HOUR;
  return localInputs(next, timeZone);
}

/** Playback clock: 4:05, 1:02:03. */
export function clock(ms) {
  const s = Math.max(0, Math.floor((ms || 0) / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
  return h ? `${h}:${pad(m)}:${pad(x)}` : `${m}:${pad(x)}`;
}

/** "52 min", "1 h 5 min". */
export function lengthLabel(ms) {
  const m = Math.round((ms || 0) / MIN);
  if (m < 60) return Math.max(1, m) + ' min';
  return Math.floor(m / 60) + ' h' + (m % 60 ? ' ' + (m % 60) + ' min' : '');
}

/** 15 MB, 1.2 GB (decimal units, as storage is sold). */
export function bytesLabel(n) {
  const b = Math.max(0, n || 0);
  if (b < 1e6) return Math.max(b ? 1 : 0, Math.round(b / 1e3)) + ' KB';
  if (b < 1e9) return Math.round(b / 1e6) + ' MB';
  return (Math.round(b / 1e8) / 10).toString().replace(/\.0$/, '') + ' GB';
}

/** "1,284 listening" with the browser's digit grouping. */
export function listening(n, locale) {
  const c = Math.max(0, n || 0);
  return new Intl.NumberFormat(locale).format(c) + ' listening';
}

/**
 * Listeners to show: never anyone on stage, each person once (the node's preview should already be clean; this keeps
 * the room right if a stale preview arrives while roles change).
 */
export function listeners(relay) {
  if (!relay) return [];
  const on = new Set(stage(relay).map((p) => p.key));
  const seen = new Set();
  return (relay.listenersPreview || []).filter((p) => p?.key && !on.has(p.key) && !seen.has(p.key) && seen.add(p.key));
}

/**
 * A Relay notification row (node `notifications`: `{id, kind, key, at, relay}`). Invite ids are
 * `<relay>/relay_invite/<epoch>`; reminder ids end in `/live` or `/scheduled/<startsAt ISO>`.
 * `relay` is the `relay_show` result (or null while loading); `gone` = the node no longer knows the Relay.
 */
export function relayNote(n, relay, { gone = false, now = Date.now() } = {}) {
  const tail = String(n?.id || '').split('/relay_reminder/')[1] || '';
  const type = n?.kind === 'relay_invite' ? 'invite' : tail === 'live' ? 'live' : tail.startsWith('scheduled/') ? 'scheduled' : 'reminder';
  const fromId = type === 'scheduled' ? tail.slice('scheduled/'.length) : '';
  const startsAt = fromId && Number.isFinite(Date.parse(fromId)) ? fromId : relay?.startsAt || null;
  const state = gone ? 'gone' : relay?.state || (relay === null ? 'loading' : 'unknown');
  const join = state === 'live' || state === 'reconnecting';
  const closed = state === 'ended' || state === 'cancelled' || state === 'gone';
  // "starts now" while the start is within 15 minutes and the Relay is still open; otherwise the local time.
  const soon = !!startsAt && !closed && Math.abs(now - Date.parse(startsAt)) < 15 * MIN;
  return { type, startsAt, state, join, closed, soon };
}

/** Everyone on stage in order: host, co-hosts, speakers, each with its role. */
export function stage(relay) {
  if (!relay) return [];
  const out = [];
  if (relay.host) out.push({ ...relay.host, role: 'host' });
  for (const p of relay.cohosts || []) out.push({ ...p, role: 'cohost' });
  for (const p of relay.speakers || []) out.push({ ...p, role: 'speaker' });
  return out;
}

/** May I control others (invite, accept, mute, remove, pin)? */
export const canModerate = (relay) => relay?.me?.role === 'host' || relay?.me?.role === 'cohost';
/** Am I on stage (mic allowed)? */
export const onStage = (relay) => ['host', 'cohost', 'speaker'].includes(relay?.me?.role);

/** The loudest key above `floor` in a levels map, or null (active speaker for the video grid). */
export function loudest(levels, keys, floor = 0.12) {
  let best = null, v = floor;
  for (const k of keys) if ((levels?.[k] || 0) > v) { v = levels[k]; best = k; }
  return best;
}

/** Plain-language messages for media errors (engine codes, contract §4). */
export function mediaError(code, what = 'microphone') {
  if (what === 'screen') return shareError(code);
  const W = what === 'camera' ? 'camera' : what === 'sound' ? 'sound input' : 'microphone';
  switch (code) {
    case 'denied': return { title: `Your browser blocked the ${W}`, fix: `Allow the ${W} for this page in your browser’s site settings (the icon left of the address), then try again.` };
    case 'nodevice': return { title: `No ${W} found`, fix: `Connect a ${W}, or choose another one in Settings → Relays, then try again.` };
    case 'frame_blocked': return { title: `Allow ${W} for AgentHub`, fix: `AgentHub’s page does not let Rocket use the ${W} yet. Update AgentHub, or open Rocket in its own browser tab with “rocket open”.` };
    case 'insecure': return { title: `The ${W} needs a secure page`, fix: 'Open Rocket at http://127.0.0.1 (as “rocket open” does), not through another address.' };
    default: return { title: `Could not start the ${W}`, fix: 'Try again. If it keeps failing, reload the page.' };
  }
}

function shareError(code) {
  switch (code) {
    case 'denied': return { title: 'Your browser blocked screen sharing', fix: 'Allow screen sharing for this page in your browser’s site settings. On a Mac, also allow your browser in System Settings → Privacy & Security → Screen & System Audio Recording.' };
    case 'frame_blocked': return { title: 'Allow screen sharing for AgentHub', fix: 'AgentHub’s page does not let Rocket share your screen yet. Update AgentHub, or open Rocket in its own browser tab with “rocket open”.' };
    case 'nosound': return { title: 'Nothing to hear there', fix: 'Pick a tab and turn on “Also share tab audio”. On Windows you can also share the whole screen with its sound.' };
    case 'insecure': return { title: 'Screen sharing needs a secure page', fix: 'Open Rocket at http://127.0.0.1 (as “rocket open” does), not through another address.' };
    case 'unsupported': return { title: 'This browser can’t share a screen here', fix: 'Use a current Chrome, Edge or Brave on a computer.' };
    default: return { title: 'Could not start sharing', fix: 'Try again. If it keeps failing, reload the page.' };
  }
}

/** Link to a recording at a point in it: #/relay/<id>/replay?t=<seconds>. */
export const replayHref = (id, ms) => '#/relay/' + encodeURIComponent(id) + '/replay' + (ms >= 1000 ? '?t=' + Math.floor(ms / 1000) : '');

/* ---------- reactions: where a burst rises from ---------- */
const visibleIn = (r, view, m = 8) => !view || (r.bottom > view.top + m && r.top < view.bottom - m);
/**
 * Where a reaction rises from, in the layer's coordinates. `tiles`: [{ key, rect, video }] for every avatar in the room
 * (stage tiles and listener avatars), `more`: the "+N" listeners button, `head`: the Listeners heading, `view`: the
 * visible part of the scrolling room body, `box`: the burst layer. Rects are DOMRect-like ({ left, top, width, height,
 * bottom }). The reactor's own avatar when it is on screen; else "+N" (or the heading when there is no "+N"), held
 * inside the visible part of the room so it never comes out of nowhere. `null` only without any anchor at all.
 */
export function burstOrigin(key, { tiles = [], more = null, head = null, view = null, box }) {
  const at = (r, y) => ({ x: r.left + r.width / 2 - box.left, y: y - box.top });
  const t = tiles.find((x) => x.key === key && visibleIn(x.rect, view));
  if (t) return { ...at(t.rect, t.video ? t.rect.bottom - 34 : t.rect.top + 8), from: 'avatar' };
  const anchor = more || head;
  if (!anchor) return null;
  let y = anchor.top + (more ? anchor.height / 2 : 0);
  // Scrolled away: rise from the edge of the visible room nearest to the listeners.
  if (view) y = Math.min(Math.max(y, view.top + 24), view.bottom - 24);
  return { ...at(anchor, y), from: more ? 'more' : 'head' };
}
/** A fixed sideways offset per burst (px), so reactions at the same moment rise in separate straight lines. */
export const burstDx = (id) => [0, -14, 12, -6, 18, -18, 6][id % 7];

/* ---------- reactions on comments ---------- */
const sameComment = (c, key, id) => c.key === key && c.id === id;
/** My reaction `emoji` on a comment turned on or off: counts and `mine` as the node will have them. */
export function toggleCommentReaction(c, emoji, on) {
  const mine = new Set(c.mine || []);
  if (mine.has(emoji) === on) return c;
  on ? mine.add(emoji) : mine.delete(emoji);
  const counts = new Map((c.reactions || []).map((r) => [r.emoji, r.count]));
  counts.set(emoji, Math.max(0, (counts.get(emoji) || 0) + (on ? 1 : -1)));
  const reactions = REACTIONS.filter((e) => counts.get(e) > 0).map((e) => ({ emoji: e, count: counts.get(e) }));
  return { ...c, reactions, mine: REACTIONS.filter((e) => mine.has(e)) };
}
/** Put a comment's reactions (`{ key, comment, reactions, mine? }`: an answer or a live event) into a list. */
export function applyCommentReaction(list, { key, comment, reactions, mine }) {
  if (!list || !Array.isArray(reactions)) return list;
  let hit = false;
  const out = list.map((c) => {
    if (!sameComment(c, key, comment)) return c;
    hit = true;
    return { ...c, reactions: reactions.filter((r) => r?.count > 0 && REACTIONS.includes(r.emoji)), ...(Array.isArray(mine) && { mine }) };
  });
  return hit ? out : list;
}

/* ---------- tips (TNK) ---------- */
/** Labels a host can pick for the tip chip (relay_settings tip.label). */
export const TIP_LABELS = { tip: 'Tip me', coffee: 'Buy me a coffee', support: 'Support the show', tnk: 'Send TNK' };
export const TIP_ICONS = { tip: 'coin', coffee: 'coffee', support: 'like', tnk: 'coin' };
export const tipLabel = (label) => TIP_LABELS[label] || TIP_LABELS.tip;
export const tipIcon = (label) => TIP_ICONS[label] || TIP_ICONS.tip;
/** "trac1qy3…x7d9k": long addresses keep their start and end. */
export function middle(s, head = 10, tail = 8) {
  const t = String(s || '');
  return t.length <= head + tail + 1 ? t : t.slice(0, head) + '…' + t.slice(-tail);
}
