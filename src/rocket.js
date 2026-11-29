import { EventEmitter } from 'node:events';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { RELAYS } from '@gator/bundle/src/relays.js';
import { startAddon } from '../packages/social-addon/src/addon.js';
import { account, post as gatorPost } from '../packages/social-addon/src/tools.js';
import { LANE_LIMITS } from '../packages/social/src/retention.js';
import { queries, rocketMigrations } from './database.js';
import { DirectMessages } from './direct.js';
import { Moderation } from './moderation.js';
import { COMMUNITY, RocketNetwork } from './network.js';
import { optionsValid, PublicEvents } from './public.js';
import { Ranking } from './ranking.js';
import { DAY, HOUR, UNTRUSTED, iso, requireThat } from './shared.js';

const MAX_HISTORY = 30 * DAY;
const OWNER = { kind: 'owner', id: 'owner' };
const when = row => Date.parse(row.at);
const compare = (a, b) => when(b) - when(a) || b.id.localeCompare(a.id) || b.key.localeCompare(a.key);
const data = items => ({ notice: UNTRUSTED, ...items });
const normalized = text => text.normalize('NFKC').toLowerCase().trim();
const defaultRule = { posting: false, dm: false, postsPerHour: 30, dmsPerHour: 30 };
const ownerCaller = 'owner/owner';

function parseSearch(q) {
  const pieces = normalized(q).match(/[\p{L}\p{N}_]{1,64}/gu)?.slice(0, 10) ?? [];
  requireThat(pieces.length, 'invalid_argument', 'Enter a word, handle, hashtag or ticker');
  return pieces.map(part => '"' + part + '"*').join(' AND ');
}

class RocketService extends EventEmitter {
  constructor({ social, store, transport, wallet, tools, status, dataDir, log, limits, batchMs }) {
    super();
    this.social = social;
    this.store = store;
    this.me = social.publicKey;
    this.now = social.now;
    this.log = log;
    this.dataDir = dataDir;
    this.sql = queries(store.writer);
    this.changed = (...areas) => this.emit('change', areas);
    this.status = () => {
      const base = status();
      return { running: true, key: this.me, mode: base.mode, network: {
        peers: base.peers, channels: base.channels, relay: transport.relayStats?.() ?? null },
        ...(base.elsewhere && { elsewhere: base.elsewhere }) };
    };
    const blocked = key => this.blocked(key);
    const notify = value => this.notify(value);
    const { laneRows: rowLimit, laneBytes: byteLimit } = { ...LANE_LIMITS[store.profile], ...limits };
    this.publicEvents = new PublicEvents({ social, sql: this.sql, now: this.now, blocked, notify, changed: this.changed,
      rowLimit, byteLimit });
    this.moderation = new Moderation({ sql: this.sql, me: this.me, social, publicEvents: this.publicEvents,
      now: this.now, post: ref => this.getPost(ref), changed: this.changed });
    this.publicEvents.moderation = this.moderation;
    const network = new RocketNetwork({ transport, social, now: this.now, log, batchMs,
      transaction: store.transaction, retry: () => this.direct.kick(),
      receive: (channel, envelope) => {
        try {
          store.transaction(() => {
            if (channel === this.direct.channel) this.direct.receive(envelope);
            else this.publicEvents.receive(channel, envelope);
          });
        } catch (error) {
          // Malformed or overflowing traffic from one peer must leave the remainder of the batch usable.
          this.log(error);
        }
      },
      replay: cursor => {
        return this.sql(`SELECT e.key,e.id,e.channel,e.ts,e.envelope FROM rocket_extensions e
          WHERE e.key=? AND (e.ts,e.id)<(?,?) AND (e.ts>=?
            OR EXISTS(SELECT 1 FROM rocket_lists l WHERE l.key=e.key AND l.event=e.id)
            OR EXISTS(SELECT 1 FROM rocket_communities c WHERE c.key=e.key AND c.event=e.id))
          ORDER BY e.ts DESC,e.id DESC LIMIT 8`)
          .all(this.me, cursor?.ts ?? Number.MAX_SAFE_INTEGER, cursor?.id ?? '', this.now() - DAY);
      },
      replayIdentity: () => {
        const rows = this.sql("SELECT envelope FROM social_outbox WHERE slot IN ('card','announce')").all();
        for (const row of rows) transport.rebroadcast(JSON.parse(row.envelope));
      },
      communityReplay: channel => this.sql(`SELECT envelope FROM rocket_extensions WHERE key=? AND channel=? AND ts>=?
        ORDER BY ts DESC,id DESC LIMIT 12`).all(this.me, channel, this.now() - DAY).reverse(),
    });
    this.network = network;
    this.publicEvents.network = network;
    this.direct = new DirectMessages({ wallet, me: this.me, sql: this.sql, transaction: store.transaction, onCommit: store.onCommit, log,
      followed: key => this.followed(key), blocked, notify, network, now: this.now, changed: this.changed });
    this.ranking = new Ranking({ sql: this.sql, social, me: this.me, now: this.now, moderation: this.moderation,
      post: ref => this.getPost(ref), filtered: (value, rules) => this.filtered(value, rules),
      visibilityRules: caller => this.visibilityRules(caller) });
    this.ownFollows = new Map();
    this.baseTools = new Map(tools.map(tool => [tool.name, tool.call.bind(tool)]));
    this.onActivity = activity => this.activity(activity);
    this.onShare = ({ key, id, from, ts }) => {
      if (this.followed(from) || from === this.social.rootKey) {
        this.sql('INSERT OR IGNORE INTO rocket_shares VALUES(?,?,?,?)').run(key, id, from, ts);
      }
    };
    this.onPeer = () => this.changed('status');
    this.handlers = this.bindHandlers();
  }

  async start() {
    this.social.on('activity', this.onActivity);
    this.social.on('public-share', this.onShare);
    this.network.transport.on('peer', this.onPeer);
    const rows = this.sql('SELECT id FROM rocket_communities WHERE joined=1').all();
    await this.network.start(rows.map(row => row.id));
    this.direct.start();
    this.maintain().catch(this.log);
    this.timer = setInterval(() => { this.maintain().catch(this.log); }, HOUR).unref();
  }

  async close() {
    clearInterval(this.timer);
    this.social.off('activity', this.onActivity);
    this.social.off('public-share', this.onShare);
    this.network.transport.off('peer', this.onPeer);
    // Drain already received traffic before wiping the DM key.
    await this.publicEvents.settle();
    await this.network.close();
    await this.direct.close();
    await this.maintaining;
  }

  followed(key) { return !!this.sql('SELECT 1 FROM follows WHERE key=?').get(key); }

  blocked(key) { return !!this.sql('SELECT 1 FROM rocket_blocks WHERE key=?').get(key); }

  avatar(hash) {
    return this.sql('SELECT 1 FROM profiles p WHERE p.avatar=? AND NOT EXISTS(SELECT 1 FROM rocket_blocks b WHERE b.key=p.key)')
      .get(hash) ? this.social.avatar(hash) : null;
  }

  #currentRules() {
    const row = this.sql("SELECT value FROM rocket_settings WHERE name='owner'").get();
    const rules = row ? JSON.parse(row.value) : { agents: {}, apps: {} };
    rules.agents.default = { ...defaultRule, ...rules.agents.default };
    const credentials = this.sql('SELECT kind,id FROM rocket_credentials').all();
    for (const { kind, id } of credentials) {
      const group = kind === 'agent' ? rules.agents : rules.apps;
      Object.defineProperty(group, id, { value: { ...defaultRule, ...Object.getOwnPropertyDescriptor(group, id)?.value },
        enumerable: true, writable: true, configurable: true });
    }
    return rules;
  }

  ownerSettings({ set }, caller) {
    requireThat(caller.kind === 'owner', 'forbidden', 'Owner authorization required');
    const current = this.#currentRules();
    if (!set) return current;
    const updated = Object.fromEntries(['agents', 'apps'].map(kind => {
      const items = new Map(Object.entries(current[kind] ?? {}));
      for (const [name, rule] of Object.entries(set[kind] ?? {})) {
        requireThat(!['__proto__', 'prototype', 'constructor'].includes(name), 'invalid_argument', 'Invalid caller name');
        items.set(name, { ...items.get(name), ...rule });
      }
      requireThat(items.size <= 100, 'invalid_argument', 'Too many permission rules');
      return [kind, Object.fromEntries(items)];
    }));
    this.sql(`INSERT INTO rocket_settings VALUES('owner',?) ON CONFLICT(name) DO UPDATE
      SET value=excluded.value WHERE value<>excluded.value`).run(JSON.stringify(updated));
    this.changed('settings');
    return updated;
  }

  permit(caller, kind) {
    const permissions = this.#currentRules();
    const rules = caller.kind === 'agent' ? permissions.agents : permissions.apps;
    const rule = caller.kind === 'owner' ? { posting: true, dm: true, postsPerHour: 240, dmsPerHour: 240 } :
      Object.hasOwn(rules, caller.id) ? rules[caller.id] : {};
    requireThat(rule[kind] === true, 'forbidden', kind === 'dm' ? 'Direct messaging is off for this caller' : 'Posting is off for this caller');
    const max = rule[kind === 'dm' ? 'dmsPerHour' : 'postsPerHour'] ?? 30;
    requireThat(max > 0, 'rate_limited', 'Local hourly action rate reached');
    const hour = Math.floor(this.now() / HOUR);
    const callerId = caller.kind + '/' + caller.id;
    const receipt = this.sql(`INSERT INTO rocket_usage VALUES(?,?,?,1) ON CONFLICT(caller,kind)
      DO UPDATE SET n=CASE WHEN hour=excluded.hour THEN n+1 ELSE 1 END,hour=excluded.hour
      WHERE hour<>excluded.hour OR n<? RETURNING n`).get(callerId, kind, hour, max);
    requireThat(receipt, 'rate_limited', 'Local hourly action rate reached');
  }

  async base(name, args) {
    const result = await this.baseTools.get(name)(args);
    requireThat(!result.isError, result.value?.sent === false ? 'rate_limited' : 'invalid_argument',
      result.value?.error ?? 'The operation could not be completed');
    return result.value;
  }

  block({ key, unblock = false }) {
    requireThat(key !== this.me && key !== this.social.rootKey, 'invalid_argument', 'Choose a different account');
    const { changes } = this.store.transaction(() => {
      const result = this.sql(unblock ? 'DELETE FROM rocket_blocks WHERE key=?' : 'INSERT OR IGNORE INTO rocket_blocks VALUES(?)').run(key);
      if (!unblock && result.changes) this.sql('DELETE FROM rocket_notifications WHERE key=?').run(key);
      return result;
    });
    if (changes) this.changed('feed', 'profiles', 'directory', 'dm', 'notifications');
    return { blocked: !unblock, changed: !!changes };
  }

  visibilityRules(caller) {
    return {
      words: this.sql('SELECT word FROM rocket_keywords WHERE caller IN (?,?)').all(ownerCaller, caller),
      mutedKeys: this.moderation.mutedKeys(caller),
    };
  }

  keywordMutes(caller, { add = [], remove = [] }) {
    const words = this.store.transaction(() => {
      for (const word of add.map(normalized).filter(Boolean)) this.sql('INSERT OR IGNORE INTO rocket_keywords VALUES(?,?)').run(caller, word);
      for (const word of remove.map(normalized)) this.sql('DELETE FROM rocket_keywords WHERE caller=? AND word=?').run(caller, word);
      const rows = this.sql('SELECT word FROM rocket_keywords WHERE caller=? ORDER BY word LIMIT 501').all(caller);
      requireThat(rows.length <= 500, 'conflict', 'Keyword mute limit reached');
      return rows.map(row => row.word);
    });
    if (add.length || remove.length) this.changed('feed', 'settings');
    return { keywords: words };
  }

  filtered(post, { words = [], mutedKeys } = {}) {
    if (!post) return true;
    for (const key of [post.key, post.target?.key, post.parent?.key]) {
      if (key && (this.blocked(key) || mutedKeys?.has(key))) return true;
    }
    if (!words.length) return false;
    const body = normalized([post.untrustedText, post.untrustedOriginalText].filter(Boolean).join(' '));
    return words.some(({ word }) => body.includes(word));
  }

  getPost(ref) {
    const base = this.social.postByReference(ref);
    return base ? this.publicEvents.decorate(gatorPost(base, this.me)) : this.publicEvents.extraByRef(ref);
  }

  showAccount(row) {
    if (!row || row.muted || this.blocked(row.key)) return null;
    return { ...account(row), blocked: false, pinned: this.publicEvents.pinned(row.key) };
  }

  directory(args) {
    const raw = this.social.directory({ ...args, limit: args.limit ?? 20 });
    return data({ accounts: raw.map(profile => this.showAccount(profile)).filter(Boolean) });
  }

  async profile(args) {
    if (args.set) return this.base('profile', args);
    const result = await this.base('profile', args);
    const key = result.profile.key;
    if (this.blocked(key)) return data({ profile: { key, blocked: true }, you: false });
    return { ...result, profile: { ...result.profile, blocked: false, pinned: this.publicEvents.pinned(key) } };
  }

  thread({ key, id, limit }, rules) {
    requireThat(id, 'invalid_argument', 'A thread needs a post id');
    if (!key) {
      const base = this.sql('SELECT key FROM posts WHERE id=? LIMIT 2').all(id);
      if (base.length !== 1) return [];
      key = base[0].key;
    }
    const selected = this.getPost({ key, id });
    if (this.filtered(selected, rules)) return [];
    if (limit === 1) return [selected];
    const extra = selected.channel.startsWith(COMMUNITY);
    const children = this.sql('SELECT key,id FROM ' + (extra ? 'rocket_extra_posts' : 'posts') +
      ' WHERE parent_key=? AND parent_id=? ORDER BY ts,id,key LIMIT ?');
    const seen = new Set();
    const rows = [];
    const add = post => {
      if (this.filtered(post, rules) || extra && post.channel !== selected.channel) return false;
      const identity = post.key + '/' + post.id;
      if (seen.has(identity) || rows.length >= limit) return false;
      rows.push(post);
      seen.add(identity);
      return true;
    };
    add(selected);
    let ancestor = selected;
    while (ancestor.parent) {
      ancestor = this.getPost(ancestor.parent);
      if (!add(ancestor)) break;
    }
    for (let i = 0; i < rows.length && rows.length < limit; i++) {
      for (const ref of children.all(rows[i].key, rows[i].id, limit)) add(this.getPost(ref));
    }
    return rows.sort((a, b) => -compare(a, b));
  }

  feed(caller, { scope = 'following', key, id, q, before, limit = 20 }) {
    if (scope === 'directory') return this.directory({ q, before, limit });
    if (scope === 'for_you') return data({ posts: this.ranking.feed(caller, { before, limit }) });
    const rules = this.visibilityRules(caller);
    if (scope === 'thread') return data({ posts: this.thread({ key, id, limit }, rules) });
    let rows;
    if (scope === 'list') {
      const row = !key || key === this.me ? this.publicEvents.localListRow(caller, id ?? '') ??
        (key && this.publicEvents.listRow(key, id ?? '')) : this.publicEvents.listRow(key, id ?? '');
      requireThat(row && (!row.key || !this.blocked(row.key)), 'not_found', 'Unknown list');
      const members = new Set(JSON.parse(row.members));
      rows = [...members].flatMap(member => this.social.timeline({ scope: 'profile', key: member, before, limit })
        .map(row => this.publicEvents.decorate(gatorPost(row, this.me))));
    } else if (scope === 'community') {
      requireThat(this.publicEvents.communityRow(id ?? '')?.joined, 'not_found', 'Join the community to read its feed');
      rows = this.publicEvents.extras({ channel: COMMUNITY + id, before, limit: 100 });
    } else {
      key ??= this.me;
      rows = this.social.timeline({ scope, key, before, limit: 100 }).map(row => this.publicEvents.decorate(gatorPost(row, this.me)));
    }
    const posts = rows.filter(row => !this.filtered(row, rules));
    posts.sort(compare);
    return data({ posts: posts.slice(0, limit) });
  }

  search(caller, { q, kind = 'all', limit = 20 }) {
    const match = parseSearch(q);
    const read = type => this.sql(`SELECT key,id FROM rocket_search WHERE rocket_search MATCH ? AND kind=?
      ORDER BY rank LIMIT ?`).all(match, type, limit * 4);
    const rules = this.visibilityRules(caller);
    const posts = kind === 'people' ? [] : read('post').map(ref => this.getPost(ref)).filter(post => !this.filtered(post, rules)).slice(0, limit);
    let accounts = [];
    if (kind !== 'posts') {
      const rows = read('person').map(row => this.showAccount(this.social.profile(row.key))).filter(Boolean);
      const exact = this.social.resolveHandle(q.trim()) ?? (/^[a-f0-9]{64}$/u.test(q.trim()) ? q.trim() : undefined);
      const direct = exact ? this.showAccount(this.social.profile(exact)) : null;
      const directory = this.directory({ q: q.trim().replace(/^@/, ''), limit }).accounts;
      accounts = [...new Map([...(direct ? [direct] : []), ...rows, ...directory].map(row => [row.key, row])).values()].slice(0, limit);
    }
    return data({ posts, accounts });
  }

  trending(caller, { limit = 20 }) {
    const since = this.now() - 2 * DAY;
    const posts = this.sql(`SELECT key,id FROM social_visible_posts WHERE ts>=?
      ORDER BY ts DESC,id DESC,key DESC LIMIT 500`).all(since).map(ref => this.getPost(ref));
    const all = new Map();
    const add = (kind, value) => {
      const label = kind + '/' + value;
      const row = all.get(label) ?? { kind, value, count: 0 };
      row.count++;
      all.set(label, row);
    };
    const rules = this.visibilityRules(caller);
    for (const row of posts) {
      if (this.filtered(row, rules)) continue;
      for (const tag of row.tags ?? []) add('tag', tag);
      for (const ticker of row.tickers ?? []) add('ticker', ticker);
    }
    for (const row of this.social.directory({ limit: 100 })) {
      if (row.ts >= since) for (const topic of row.topics) add('topic', topic.toLowerCase());
    }
    return { items: [...all.values()].sort((a, b) => b.count - a.count || a.value.localeCompare(b.value)).slice(0, limit) };
  }

  notify({ id, kind, key, ts, post, conversation }) {
    if (key === this.me || this.blocked(key)) return;
    this.sql(`INSERT OR IGNORE INTO rocket_notifications(id,kind,key,ts,post_key,post_id,conversation)
      VALUES(?,?,?,?,?,?,?)`).run(id, kind, key, ts, post?.key ?? null, post?.id ?? null, conversation ?? null);
  }

  activity({ envelope, ref, mention }) {
    const { from, ts, id, message: m } = envelope;
    if (ref) this.publicEvents.indexEdit(ref);
    if (m.t === 'follow') {
      this.publicEvents.followEdge({ author: from, target: m.key, ts, id });
      if (from === this.me) {
        if (this.ownFollows.size >= this.social.followCap) this.ownFollows.delete(this.ownFollows.keys().next().value);
        this.ownFollows.set(m.key, id);
      }
    }
    if (from !== this.me) {
      const types = [];
      if (m.t === 'like' && m.target.key === this.me) types.push(['like', m.target]);
      if (m.t === 'repost' && m.target.key === this.me) types.push(['repost', ref ?? m.target]);
      if (m.quote?.key === this.me) types.push(['quote', ref]);
      if (m.parent?.key === this.me) types.push(['reply', ref]);
      else if (mention) types.push(['mention', ref]);
      for (const [kind, post] of types) this.notify({ id: from + '/' + id + '/' + kind, kind, key: from, ts, post });
    }
    if (['card', 'announce'].includes(m.t)) this.changed('profiles', 'directory', 'feed');
    else this.changed('feed', 'notifications');
  }

  #unread() { return this.sql('SELECT count(*) AS n FROM rocket_notifications WHERE read=0').get().n; }

  notifications({ before = Number.MAX_SAFE_INTEGER, limit = 20, unread = false }) {
    const rows = this.sql(`SELECT * FROM rocket_notifications WHERE ts<? ${unread ? 'AND read=0' : ''}
      ORDER BY ts DESC,id DESC LIMIT ?`).all(before, limit);
    return { unread: this.#unread(), items: rows.map(row => ({ id: row.id, kind: row.kind, at: iso(row.ts), key: row.key,
      ...(row.post_key && { post: { key: row.post_key, id: row.post_id } }),
      ...(row.conversation && { conversation: row.conversation }), read: !!row.read })) };
  }

  notificationsRead({ ids = [], all = false }) {
    const marked = this.store.transaction(() => {
      if (all) return this.sql('UPDATE rocket_notifications SET read=1 WHERE read=0').run().changes;
      const set = this.sql('UPDATE rocket_notifications SET read=1 WHERE id=? AND read=0');
      return ids.reduce((n, id) => n + set.run(id).changes, 0);
    });
    if (marked) this.changed('notifications');
    return { marked, unread: this.#unread() };
  }

  bookmarks(caller, { before = Number.MAX_SAFE_INTEGER, limit = 20 }) {
    const rows = this.sql('SELECT key,id FROM rocket_bookmarks WHERE ts<? ORDER BY ts DESC,id DESC,key DESC LIMIT ?')
      .all(before, Math.min(500, limit * 4));
    const rules = this.visibilityRules(caller);
    return data({ posts: rows.map(ref => this.getPost(ref)).filter(post => !this.filtered(post, rules)).slice(0, limit) });
  }

  bookmark({ key, id, remove = false }) {
    if (remove) this.sql('DELETE FROM rocket_bookmarks WHERE key=? AND id=?').run(key, id);
    else {
      requireThat(this.getPost({ key, id }), 'not_found', 'Unknown post');
      this.sql('INSERT OR IGNORE INTO rocket_bookmarks VALUES(?,?,?)').run(key, id, this.now());
    }
    this.changed('bookmarks');
    return { bookmarked: !remove };
  }

  callerId(caller) { return caller.kind + '/' + caller.id; }

  feedSeen(caller, { posts }) {
    const ts = this.now();
    const add = this.sql('INSERT OR IGNORE INTO rocket_impressions VALUES(?,?,?,?)');
    const marked = this.store.transaction(() => posts.reduce((n, post) =>
      n + (this.getPost(post) ? add.run(caller, post.key, post.id, ts).changes : 0), 0));
    if (marked) this.changed('feed');
    return { marked };
  }

  rerank(caller, { posts }) {
    const ts = this.now();
    const save = this.sql(`INSERT INTO rocket_reranks VALUES(?,?,?,?,?,?,?) ON CONFLICT(caller,key,id)
      DO UPDATE SET adjustment=excluded.adjustment,label=excluded.label,summary=excluded.summary,ts=excluded.ts`);
    const saved = this.store.transaction(() => posts.reduce((n, post) => n + (this.getPost(post) ?
      save.run(caller, post.key, post.id, post.adjustment, post.label ?? null, post.summary ?? null, ts).changes : 0), 0));
    if (saved) this.changed('feed');
    return { saved };
  }

  feedSignal(caller, { key, id, action, durationMs }) {
    requireThat(this.getPost({ key, id }), 'not_found', 'Unknown post');
    requireThat(action !== 'dwell' || durationMs > 0, 'invalid_argument', 'Dwell needs a positive duration');
    const values = { click: action === 'click' ? 1 : 0, dwell: action === 'dwell' ? durationMs : 0, report: action === 'report' ? 1 : 0 };
    const recorded = this.sql(`INSERT INTO rocket_signals VALUES(?,?,?,?,?,?,?) ON CONFLICT(caller,key,id) DO UPDATE
      SET click=max(click,excluded.click),dwell=max(dwell,excluded.dwell),report=max(report,excluded.report),ts=excluded.ts
      WHERE excluded.click>click OR excluded.dwell>dwell OR excluded.report>report`)
      .run(caller, key, id, values.click, values.dwell, values.report, this.now()).changes;
    if (recorded) this.changed('feed');
    return { recorded: Boolean(recorded) };
  }

  async publish({ text, quote, community, poll, parent }) {
    const context = this.getParent(parent ?? quote);
    if (context?.channel.startsWith(COMMUNITY)) {
      const expected = context.channel.slice(COMMUNITY.length);
      requireThat(!community || community === expected, 'invalid_argument', 'Post belongs to a different community');
      community = expected;
    }
    if (community) {
      requireThat(!poll, 'invalid_argument', 'Polls are published to the public feed');
      return this.publicEvents.publish({ text, quote, community, parent });
    }
    if (poll) requireThat(optionsValid(poll.options) && poll.closesAt > this.now() && poll.closesAt <= this.now() + 7 * DAY,
      'invalid_argument', 'A poll needs two to four distinct options and a closing time within seven days');
    const result = await this.social.postReference(text, { parent, quote });
    requireThat(result.sent && result.post, 'rate_limited', 'The post was held back by the network rate or duplicate limits');
    if (poll) this.publicEvents.send({ kind: 'poll', post: result.post, ...poll });
    return result;
  }

  getParent(ref) {
    if (!ref) return null;
    const post = this.getPost(ref);
    requireThat(post, 'not_found', 'Unknown post');
    return post;
  }

  react(kind, ref) {
    const post = this.getParent(ref);
    return post.channel.startsWith(COMMUNITY) ? this.publicEvents.react(post, kind) : this.base(kind, ref);
  }

  bindHandlers() {
    const local = this.publicEvents;
    const direct = this.direct;
    const moderation = this.moderation;
    return {
      feed_read: (args, caller) => this.feed(this.callerId(caller), args),
      feed_post: args => this.publish(args),
      reply: ({ key, id, text }) => this.publish({ parent: { key, id }, text }),
      like: args => this.react('like', args),
      repost: args => this.react('repost', args),
      post_edit: args => local.edit(args),
      post_delete: args => local.remove(args),
      post_pin: args => local.pin(args),
      poll_vote: args => local.vote(args),
      why_post: (args, caller) => this.ranking.why(this.callerId(caller), args),
      feed_seen: (args, caller) => this.feedSeen(this.callerId(caller), args),
      feed_signal: (args, caller) => this.feedSignal(this.callerId(caller), args),
      feed_rerank: (args, caller) => this.rerank(this.callerId(caller), args),
      ranking_settings: (args, caller) => {
        const result = this.ranking.settings(this.callerId(caller), args);
        if (args.weights || args.trustSeeds) this.changed('settings', 'feed');
        return result;
      },
      profile: args => this.profile(args),
      directory: args => this.directory(args),
      follow: async args => {
        requireThat(!this.blocked(args.key) || args.unfollow, 'forbidden', 'Unblock this account before following');
        this.ownFollows.delete(args.key);
        const result = await this.base('follow', args);
        if (result.changed) {
          const source = this.ownFollows.get(args.key);
          try { local.send({ kind: 'follow_state', key: args.key, following: result.following, ...(source && { source }) }); }
          catch (error) { this.log(error); }
        }
        this.changed('feed', 'profiles');
        return result;
      },
      mute: async args => {
        const result = await this.base('mute', args);
        this.changed('feed', 'profiles', 'directory');
        return result;
      },
      block: args => this.block(args),
      keyword_mutes: (args, caller) => this.keywordMutes(this.callerId(caller), args),
      peer_feedback: args => moderation.feedback(args),
      mute_list_use: (args, caller) => moderation.listSubscriptions(this.callerId(caller), args),
      post_notes: (args, caller) => data(moderation.notes(args, this.ranking.trust(this.callerId(caller)))),
      note_add: args => moderation.note(args),
      note_rate: args => moderation.rate(args),
      search: (args, caller) => this.search(this.callerId(caller), args),
      trending: (args, caller) => this.trending(this.callerId(caller), args),
      who_to_follow: ({ limit = 20 }, caller) => data({ accounts: this.ranking.who(this.callerId(caller), limit, this.directory({ limit: 100 }).accounts) }),
      notifications: args => this.notifications(args),
      notifications_read: args => this.notificationsRead(args),
      bookmarks: (args, caller) => this.bookmarks(this.callerId(caller), args),
      bookmark: args => this.bookmark(args),
      dm_conversations: args => data(direct.conversations(args)),
      dm_messages: args => data(direct.messages(args)),
      dm_send: args => direct.send(args),
      dm_group_create: args => direct.group(args),
      dm_request: args => direct.request(args),
      dm_read: args => direct.read(args),
      lists: (args, caller) => data(local.lists(this.callerId(caller), args)),
      list_set: (args, caller) => local.setList(this.callerId(caller), args),
      communities: args => data(local.communities(args)),
      community_create: args => local.createCommunity(args),
      community_join: args => local.joinCommunity(args),
      community_moderate: args => local.moderate(args),
      node_status: () => this.status(),
      owner_settings: (args, caller) => this.ownerSettings(args, caller),
    };
  }

  maintain() {
    this.maintaining ??= this.#maintain().finally(() => { this.maintaining = undefined; });
    return this.maintaining;
  }

  async #maintain() {
    const now = this.now();
    this.store.transaction(() => {
      for (const table of ['rocket_follow_edges', 'rocket_votes', 'rocket_moderation', 'rocket_community_reactions', 'rocket_edits', 'rocket_tombstones',
        'rocket_notifications', 'rocket_reranks', 'rocket_impressions', 'rocket_signals', 'rocket_shares',
        'rocket_peer_feedback', 'rocket_post_notes', 'rocket_note_ratings']) {
        const real = table === 'rocket_moderation' ? 'rocket_community_moderation' : table;
        this.sql('DELETE FROM ' + real + ' WHERE ts<?').run(now - (table === 'rocket_tombstones' ? 2 * MAX_HISTORY : MAX_HISTORY));
      }
      this.sql('DELETE FROM rocket_usage WHERE hour<?').run(Math.floor(now / HOUR) - 24);
      this.publicEvents.expire(now);
      this.direct.expire(now);
      this.store.writer.exec('INSERT INTO rocket_search(rocket_search,rank) VALUES(\'merge\',16)');
    });
    const dir = join(this.dataDir, 'agent', 'rocket');
    const feeds = Object.fromEntries(['latest','following','for_you','official','mentions','directory'].map(scope =>
      [scope, this.feed('agent/default', { scope })]));
    const files = { ...feeds, notifications: this.notifications({ unread: true }),
      inbox: this.handlers.dm_conversations({}), requests: this.handlers.dm_conversations({ requests: true }) };
    await mkdir(dir, { recursive: true, mode: 0o700 });
    for (const [name, value] of Object.entries(files)) {
      const path = join(dir, name + '.json');
      const contents = JSON.stringify({ notice: UNTRUSTED, ...value }, null, 2) + '\n';
      if (await readFile(path, 'utf8').catch(() => undefined) === contents) continue;
      const temp = path + '.' + randomUUID() + '.tmp';
      try {
        await writeFile(temp, contents, { mode: 0o600, flag: 'wx' });
        await rename(temp, path);
      } finally {
        await rm(temp, { force: true });
      }
    }
  }
}

export async function startRocket(options) {
  const { dataDir, bootstrap, blindRelayServe, blindRelays, log = error => console.error(error.message), wallet,
    batchMs = 5000, ...rest } = options;
  return startAddon({ ...rest, dataDir, bootstrap, identityWallet: wallet, product: 'rocket', agentPosting: true,
    control: false, batchMs, extraMigrations: rocketMigrations,
    blindRelay: { serve: !!blindRelayServe, relays: blindRelays ?? [], defaults: bootstrap === undefined ? RELAYS : [] },
    log: (_kind, message) => log(new Error(message)),
    extend: async dependencies => {
      const service = new RocketService({ ...dependencies, dataDir, log, batchMs, limits: options.limits });
      dependencies.onClose(() => service.close());
      await service.start();
      return service;
    },
  });
}

export { OWNER };
