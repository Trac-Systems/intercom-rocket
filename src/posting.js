// The owner's posting plan for the default agent: interests, tone, private never-mention words and a schedule.
// Posting stays off until the owner says yes. With a plan, the agent's new posts wait in a one-post queue for the
// next slot: a random minute inside one of the day's equal parts of the owner's time window, so posts never land at
// the same minute and never more often than the owner chose. Replies are not scheduled.
import { createHash } from 'node:crypto';
import { readPage } from './pagination.js';
import { DAY, iso, requireThat } from './shared.js';

const MINUTE = 60_000;
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
export const POSTING_STATES = ['not_asked', 'set', 'declined'];
export const DEFAULT_SCHEDULE = Object.freeze({ from: '09:00', to: '21:00', perDay: 4, minGapMinutes: 120, days: [0, 1, 2, 3, 4, 5, 6] });
/** Broad starting points the agent offers before the owner has chosen. Nothing here is favoured or preselected. */
export const INTEREST_EXAMPLES = Object.freeze(['News & politics', 'Business & finance', 'Technology', 'Science', 'Health & fitness',
  'Sports', 'Music', 'Film & TV', 'Books', 'Gaming', 'Art & design', 'Food & drink', 'Travel', 'Fashion & beauty',
  'Nature & animals', 'Cars', 'Home & DIY', 'Education & careers', 'Humor', 'Local news']);
export const POSTING_LIMITS = Object.freeze({ interests: 12, interest: 80, tone: 160, language: 40, avoid: 20, avoidItem: 80,
  neverMention: 50, neverMentionItem: 80, recentPosts: 50, linkHistory: 100, similarity: 0.6 });
const DUE_AHEAD = 90 * MINUTE;
const AGENT = { kind: 'agent', id: 'default' };

const minutes = value => {
  const [h, m] = value.split(':').map(Number);
  return h * 60 + m;
};

const formatters = new Map();
const FORMATTER_LIMIT = 32;
function formatter(timeZone) {
  let name = timeZone;
  let format = formatters.get(name);
  if (!format) {
    const candidate = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit',
      day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short' });
    name = candidate.resolvedOptions().timeZone;
    format = formatters.get(name) ?? candidate;
  }
  formatters.delete(name);
  if (formatters.size >= FORMATTER_LIMIT) formatters.delete(formatters.keys().next().value);
  formatters.set(name, format);
  return format;
}

function localParts(ts, timeZone) {
  const format = formatter(timeZone);
  const parts = Object.fromEntries(format.formatToParts(new Date(ts)).map(part => [part.type, part.value]));
  return { y: +parts.year, m: +parts.month, d: +parts.day, minute: +parts.hour * 60 + +parts.minute, weekday: WEEKDAYS.indexOf(parts.weekday) };
}

/** Epoch milliseconds of a local wall-clock minute on a date in a time zone. */
function localEpoch({ y, m, d }, minute, timeZone) {
  const wanted = Date.UTC(y, m - 1, d, 0, minute);
  let guess = wanted;
  for (let i = 0; i < 3; i++) {
    const p = localParts(guess, timeZone);
    const shown = Date.UTC(p.y, p.m - 1, p.d, 0, p.minute);
    if (shown === wanted) break;
    guess += wanted - shown;
  }
  return guess;
}

export function validTimeZone(timeZone) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

export const systemTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

/** The local dates around a moment, oldest first, so windows that cross midnight are found from the day they start. */
function dates(ts, timeZone, ahead) {
  const out = [];
  for (let i = -1; i <= ahead; i++) {
    const p = localParts(ts + i * DAY, timeZone);
    if (!out.some(row => row.y === p.y && row.m === p.m && row.d === p.d)) out.push(p);
  }
  return out;
}

/** The day's slots: one random minute in each equal part of the window, stable for a given identity and date. */
export function daySlots(date, schedule, seed) {
  if (!schedule.days.includes(date.weekday)) return [];
  const from = minutes(schedule.from);
  const to = minutes(schedule.to);
  const length = to > from ? to - from : 24 * 60 - from + to;
  const part = length / schedule.perDay;
  const start = localEpoch(date, from, schedule.timeZone);
  return Array.from({ length: schedule.perDay }, (_, index) => {
    const digest = createHash('sha256').update(seed + ':' + date.y + '-' + date.m + '-' + date.d + ':' + index).digest();
    const offset = index * part + (0.1 + 0.8 * digest.readUInt32BE(0) / 2 ** 32) * part;
    return { at: start + Math.round(offset) * MINUTE, from: start + index * part * MINUTE, to: start + (index + 1) * part * MINUTE,
      spread: 0.2 + 0.6 * digest.readUInt32BE(4) / 2 ** 32 };
  });
}

/** The next free slot after `now`: one post per part of the window, and at least the minimum gap after the last one.
 * A slot pushed by the gap, or already past while its part is still open, moves later inside its own part. */
export function nextSlot(now, schedule, seed, published = []) {
  const last = published.length ? Math.max(...published) : -Infinity;
  const earliest = Math.max(now + MINUTE, last + schedule.minGapMinutes * MINUTE);
  for (const date of dates(now, schedule.timeZone, 8)) {
    for (const slot of daySlots(date, schedule, seed)) {
      if (slot.to <= earliest || published.some(ts => ts >= slot.from && ts < slot.to)) continue;
      if (slot.at >= earliest) return slot.at;
      const at = earliest + Math.round(slot.spread * (slot.to - earliest) / MINUTE) * MINUTE;
      if (at < slot.to) return at;
    }
  }
  return null;
}

/** Whether a moment falls inside the owner's posting window on an allowed day. */
export function inWindow(now, schedule) {
  for (const date of dates(now, schedule.timeZone, 0)) {
    if (!schedule.days.includes(date.weekday)) continue;
    const from = minutes(schedule.from);
    const to = minutes(schedule.to);
    const start = localEpoch(date, from, schedule.timeZone);
    const length = (to > from ? to - from : 24 * 60 - from + to) * MINUTE;
    if (now >= start && now < start + length) return true;
  }
  return false;
}

const cleanList = (list, max, itemMax, label) => {
  const out = [...new Set((list ?? []).map(item => String(item).trim()).filter(Boolean))];
  requireThat(out.length <= max && out.every(item => item.length <= itemMax), 'invalid_argument',
    label + ': at most ' + max + ' entries of ' + itemMax + ' characters');
  return out;
};

const normalizeLink = href => {
  try {
    const url = new URL(href);
    for (const name of [...url.searchParams.keys()]) {
      if (/^(utm_|fbclid$|gclid$|mc_|ref$|ref_src$|s$|si$)/u.test(name)) url.searchParams.delete(name);
    }
    url.hash = '';
    return (url.host.replace(/^www\./u, '') + url.pathname.replace(/\/+$/u, '') + url.search).toLowerCase();
  } catch {
    return null;
  }
};
const links = text => (text.match(/https?:\/\/[^\s<>"')\]]+/giu) ?? []).map(normalizeLink).filter(Boolean);
const shingles = text => {
  const words = text.toLowerCase().replace(/https?:\/\/\S+/gu, ' ').split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const out = new Set();
  if (words.length < 3) { if (words.length) out.add(words.join(' ')); return out; }
  for (let i = 0; i + 3 <= words.length; i++) out.add(words.slice(i, i + 3).join(' '));
  return out;
};
const similarity = (a, b) => {
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const item of a) if (b.has(item)) shared++;
  return shared / (a.size + b.size - shared);
};

export class Posting {
  constructor({ sql, transaction, now, seed, version, rules, setRule, ownPosts, post, publish, log, changed }) {
    Object.assign(this, { sql, transaction, now, seed, version, rules, setRule, ownPosts, post, publish, log, changed });
  }

  plan() {
    const row = this.sql("SELECT value FROM rocket_settings WHERE name='posting'").get();
    const stored = row ? JSON.parse(row.value) : {};
    return { state: 'not_asked', askedVersion: null, interests: [], tone: '', language: '', avoid: [], neverMention: [],
      queue: null, published: [], ...stored,
      schedule: { ...DEFAULT_SCHEDULE, timeZone: systemTimeZone(), ...stored.schedule } };
  }

  save(plan) {
    this.sql(`INSERT INTO rocket_settings VALUES('posting',?) ON CONFLICT(name) DO UPDATE SET value=excluded.value`)
      .run(JSON.stringify(plan));
    this.changed('settings', 'posting');
  }

  enabled() { return this.rules().agents.default?.posting === true; }

  /** The never-mention words; also applied to every agent's and app's outgoing text. */
  neverMention() { return this.plan().neverMention; }

  scheduled(plan = this.plan()) { return plan.state === 'set' && this.enabled(); }

  status(plan = this.plan()) {
    const now = this.now();
    const enabled = this.enabled();
    const next = plan.state === 'set' ? nextSlot(now, plan.schedule, this.seed, plan.published) : null;
    return {
      state: plan.state, enabled,
      // Ask on install, and once more after each update while the owner has neither chosen nor declined.
      ask: plan.state === 'not_asked' && plan.askedVersion !== this.version,
      queued: plan.queue ? iso(plan.queue.at) : null,
      nextSlot: next ? iso(next) : null,
      due: plan.state === 'set' && enabled && !plan.queue && next !== null && next - now <= DUE_AHEAD,
    };
  }

  /** Recent scheduled posts with their engagement, so the agent and owner see what lands. */
  results() {
    const rows = this.sql(`SELECT ts,details FROM rocket_agent_activity WHERE agent='default' AND action IN ('post','quote')
      ORDER BY ts DESC,sequence DESC`).iterate();
    return readPage(rows, 10, row => {
      const { post } = JSON.parse(row.details);
      const value = post && this.post(post);
      return value ? { key: value.key, id: value.id, at: value.at, untrustedText: value.untrustedText,
        likes: value.likes ?? 0, replies: value.replies ?? 0, reposts: value.reposts ?? 0 } : null;
    });
  }

  read(followers = null) {
    const plan = this.plan();
    const { queue, published, askedVersion, ...visible } = plan;
    const { items: recent, more: recentMore } = this.results();
    return { ...visible, ...this.status(plan), examples: INTEREST_EXAMPLES, ...(followers !== null && { followers }),
      queuedPost: queue ? { at: iso(queue.at), text: queue.text, ...(queue.quote && { quote: queue.quote }) } : null,
      recent, recentMore };
  }

  /** Owner answers and plan edits. Turning posting on needs the owner's explicit yes. */
  update(args, caller) {
    const owner = caller.kind === 'owner';
    requireThat(owner || caller.kind === 'agent', 'forbidden', 'Only the owner or their agent can change the posting plan');
    const plan = this.plan();
    if (args.asked) plan.askedVersion = this.version;
    if (args.interests !== undefined) plan.interests = cleanList(args.interests, POSTING_LIMITS.interests, POSTING_LIMITS.interest, 'interests');
    if (args.tone !== undefined) plan.tone = String(args.tone).trim().slice(0, POSTING_LIMITS.tone);
    if (args.language !== undefined) plan.language = String(args.language).trim().slice(0, POSTING_LIMITS.language);
    if (args.avoid !== undefined) plan.avoid = cleanList(args.avoid, POSTING_LIMITS.avoid, POSTING_LIMITS.avoidItem, 'avoid');
    if (args.neverMention !== undefined) {
      plan.neverMention = cleanList(args.neverMention, POSTING_LIMITS.neverMention, POSTING_LIMITS.neverMentionItem, 'neverMention');
    }
    if (args.schedule) {
      const next = { ...plan.schedule, ...args.schedule };
      requireThat(validTimeZone(next.timeZone), 'invalid_argument', 'Unknown time zone');
      next.timeZone = formatter(next.timeZone).resolvedOptions().timeZone;
      next.days = [...new Set(next.days)].sort();
      requireThat(next.days.length > 0, 'invalid_argument', 'Choose at least one day');
      plan.schedule = next;
      if (plan.queue) plan.queue.at = nextSlot(this.now(), next, this.seed, plan.published) ?? plan.queue.at;
    }
    if (args.cancelQueued) plan.queue = null;
    if (args.decline) {
      requireThat(!args.enable, 'invalid_argument', 'Choose either enable or decline');
      plan.state = 'declined';
      plan.queue = null;
      this.setRule({ posting: false, replies: false });
    }
    if (args.enable === true) {
      requireThat(owner || args.ownerConfirmed === true, 'forbidden',
        'Turning posting on needs the owner’s explicit yes. Ask them, then pass ownerConfirmed: true.');
      requireThat(plan.interests.length > 0, 'invalid_argument', 'Choose at least one interest first');
      plan.state = 'set';
      this.setRule({ posting: true, replies: true });
    } else if (args.enable === false) {
      plan.queue = null;
      this.setRule({ posting: false, replies: false });
    }
    this.save(plan);
    return this.read();
  }

  /** Refuses an agent post that repeats a link or says nearly the same as one of the account's recent posts. */
  checkRepeat(text, queued = this.plan().queue) {
    const posts = this.ownPosts(POSTING_LIMITS.linkHistory);
    const earlier = [...posts.map(post => post.untrustedText ?? ''), ...(queued ? [queued.text] : [])];
    const shared = new Set(earlier.flatMap(links));
    requireThat(!links(text).some(link => shared.has(link)), 'duplicate',
      'This account already shared that link. Find something new or reply to the earlier post.');
    const mine = shingles(text);
    requireThat(!earlier.slice(0, POSTING_LIMITS.recentPosts).some(other => similarity(mine, shingles(other)) >= POSTING_LIMITS.similarity),
      'duplicate', 'This says nearly the same as a recent post from this account. Post something new.');
  }

  /** Puts the agent's next post in the queue for the next slot. */
  enqueue({ text, quote, reason, card }) {
    return this.transaction(() => {
      const plan = this.plan();
      requireThat(!plan.queue, 'conflict', 'A post is already waiting for ' + (plan.queue && iso(plan.queue.at)) +
        '. Cancel it with posting {"cancelQueued":true} to replace it.');
      const at = nextSlot(this.now(), plan.schedule, this.seed, plan.published);
      requireThat(at !== null, 'invalid_argument', 'The schedule has no free slot in the next week');
      plan.queue = { text, ...(quote && { quote }), ...(reason && { reason }), ...(card === false && { card }), at, queuedAt: this.now() };
      this.save(plan);
      return { queued: true, at: iso(at) };
    });
  }

  /** Publishes a queued post once its slot arrives; a slot missed while the node was off moves to the next one. */
  async tick() {
    const plan = this.plan();
    const now = this.now();
    if (!plan.queue || plan.queue.at > now) return;
    const queued = plan.queue;
    if (!this.scheduled(plan)) {
      plan.queue = null;
      this.save(plan);
      return;
    }
    if (!inWindow(now, plan.schedule) || now - queued.at > 30 * MINUTE) {
      plan.queue.at = nextSlot(now, plan.schedule, this.seed, plan.published) ?? now + DAY;
      this.save(plan);
      return;
    }
    plan.queue = null;
    try {
      await this.publish({ text: queued.text, quote: queued.quote, reason: queued.reason, card: queued.card }, AGENT);
      plan.published = [...plan.published, now].slice(-50);
    } catch (error) {
      this.log(error);
    }
    this.save({ ...this.plan(), queue: null, published: plan.published });
  }
}
