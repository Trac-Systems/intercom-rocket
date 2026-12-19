import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { RELAYS } from '@gator/bundle/src/relays.js';
import { checkBootstrap } from '../packages/net/src/bootstrap.js';
import { relayKeys } from '../packages/net/vendor/intercom-blind-relay/config.js';
import { startAddon } from '../packages/social-addon/src/addon.js';
import { homeRouterSetting } from './home-router.js';
import { account, post as gatorPost } from '../packages/social-addon/src/tools.js';
import { shareInfo } from './share-link.js';
import { ENVELOPE_ALLOWANCE } from '../packages/social/src/avatar.js';
import { LANE_LIMITS } from '../packages/social/src/retention.js';
import { firstHttpUrl, linkCardUrl, rocketPostIdentity } from '../packages/social/src/validate.js';
import { AgentActivity } from './agent-activity.js';
import { Translations } from './translations.js';
import { AgentFilters } from './agent-filters.js';
import { CardImages } from './card-images.js';
import { queries, rocketMigrations } from './database.js';
import { DirectMessages } from './direct.js';
import { KEY_MESSAGE } from './direct-crypto.js';
import { FilterLists, normalizeFilterText as normalized } from './filter-lists.js';
import { LinkPreviews } from './link-preview.js';
import { Moderation } from './moderation.js';
import { COMMUNITY, PUBLIC, RocketNetwork } from './network.js';
import { optionsValid, PublicEvents } from './public.js';
import { comparePosition, mergeOrdered, position, postCursor, postPosition, readBatches, readPage } from './pagination.js';
import { Posting } from './posting.js';
import { Relays } from './relays.js';
import { RelayMedia } from './relay-media.js';
import { PUBLIC_TYPE, RELAY_PREFIX } from './relay-wire.js';
import { Ranking } from './ranking.js';
import { requireCallerRoom, requireRoom, STORAGE_LIMITS } from './storage-limits.js';
import { ApiError, DAY, HOUR, IMPRESSION_WINDOW, UNTRUSTED, iso, refKey, requireThat } from './shared.js';

const MAX_HISTORY = 30 * DAY;
const MINUTE = 60_000;
const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const OWNER = { kind: 'owner', id: 'owner' };
const when = row => Date.parse(row.at);
const compare = (a, b) => when(b) - when(a) || b.id.localeCompare(a.id) || b.key.localeCompare(a.key);
const data = items => ({ notice: UNTRUSTED, ...items });
const defaultRule = { posting: false, replies: false, follows: false, dm: false, postsPerHour: 30, dmsPerHour: 30 };
const ownerCaller = 'owner/owner';
const normalizedRule = rule => ({ ...defaultRule, replies: rule?.posting ?? false, follows: rule?.posting ?? false, ...rule });

function parseSearch(q) {
  const pieces = normalized(q).match(/[\p{L}\p{N}_]{1,64}/gu)?.slice(0, 10) ?? [];
  requireThat(pieces.length, 'invalid_argument', 'Enter a word, handle, hashtag or ticker');
  return pieces.map(part => '"' + part + '"*').join(' AND ');
}

class RocketService extends EventEmitter {
  #reactionQueue = Promise.resolve();
  #reactions = new Map();
  #reactionDepth = 0;
  #reactionWaiters = 0;

  constructor({ social, store, transport, wallet, tools, status, dataDir, log, limits, batchMs, previewOptions, relayTiming }) {
    super();
    this.social = social;
    this.store = store;
    this.me = social.publicKey;
    this.now = social.now;
    this.log = log;
    this.dataDir = dataDir;
    this.sql = queries(store.writer);
    this.changed = (...areas) => {
      if (this.filters?.settings().enabled && areas.some(area => ['feed', 'dm', 'notifications'].includes(area)) &&
          !areas.includes('filtering')) areas.push('filtering');
      this.emit('change', areas);
    };
    this.status = () => {
      const base = status();
      return { running: true, key: this.me, mode: base.mode, network: {
        peers: base.peers, channels: base.channels, relay: transport.relayStats?.() ?? null },
        homeRouter: base.homeRouter, homeRouterConfigured: base.homeRouterConfigured,
        filtering: this.filters.status(), posting: this.posting.status(), translations: this.translations.status(),
        ...(base.elsewhere && { elsewhere: base.elsewhere }) };
    };
    const blocked = key => this.blocked(key);
    const receiveBlocked = key => this.manuallyBlocked(key);
    const notify = value => this.notify(value);
    const { laneRows: rowLimit, laneBytes: byteLimit } = { ...LANE_LIMITS[store.profile], ...limits };
    this.publicEvents = new PublicEvents({ social, sql: this.sql, transaction: store.transaction, now: this.now, blocked, receiveBlocked, notify, changed: this.changed,
      onCommit: store.onCommit, log,
      rowLimit, byteLimit });
    this.linkPreviews = new LinkPreviews(previewOptions);
    this.cardImages = new CardImages({ sql: this.sql, store, transport, now: this.now, log,
      visible: hash => {
        for (const ref of this.sql('SELECT key,id FROM rocket_post_cards WHERE image=?').iterate(hash)) {
          if (this.getPost(ref)?.card?.image === hash) return true;
        }
        return false;
      },
      hidden: key => this.blocked(key) || !!this.sql('SELECT 1 FROM social_hidden WHERE key=?').get(key),
    });
    this.moderation = new Moderation({ sql: this.sql, transaction: store.transaction, me: this.me, social, publicEvents: this.publicEvents,
      now: this.now, post: ref => this.getPost(ref), changed: this.changed });
    this.publicEvents.moderation = this.moderation;
    const network = new RocketNetwork({ transport, social, now: this.now, log, batchMs,
      transaction: store.transaction, retry: () => this.direct.kick(),
      publicWant: author => {
        this.direct.scheduleKeyAnnouncement();
        this.relays.publicWant(author);
      },
      receive: (channel, envelope) => {
        try {
          store.transaction(() => {
            if (channel === this.direct.channel) this.direct.receive(envelope);
            else if (channel.startsWith(RELAY_PREFIX)) this.relays.receiveControl(channel, envelope);
            else if (channel === PUBLIC && envelope.message.t === PUBLIC_TYPE) this.relays.receivePublic(envelope);
            else if (channel === PUBLIC && envelope.message.t === KEY_MESSAGE) this.direct.receiveKey(envelope);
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
            OR EXISTS(SELECT 1 FROM rocket_filter_list_details d JOIN rocket_lists l ON l.key=d.key
              AND l.removed=0 AND l.purpose='mute' AND substr(l.name,-25,24)=d.digest WHERE d.key=e.key AND d.event=e.id)
            OR EXISTS(SELECT 1 FROM rocket_communities c WHERE c.key=e.key AND c.event=e.id)
            OR EXISTS(SELECT 1 FROM rocket_community_state c WHERE c.key=e.key AND c.event=e.id))
          ORDER BY e.ts DESC,e.id DESC LIMIT 8`)
          .all(this.me, cursor?.ts ?? Number.MAX_SAFE_INTEGER, cursor?.id ?? '', this.now() - DAY);
      },
      replayIdentity: () => {
        this.direct.announceKey();
        const rows = this.sql("SELECT envelope FROM social_outbox WHERE slot IN ('card','announce','banner_ref')").all();
        for (const row of rows) transport.rebroadcast(JSON.parse(row.envelope));
      },
      communityReplay: channel => this.sql(`SELECT envelope FROM rocket_extensions WHERE key=? AND channel=? AND ts>=?
        ORDER BY ts DESC,id DESC LIMIT 12`).all(this.me, channel, this.now() - DAY).reverse(),
      communityPostTime: channel => this.sql(`SELECT ts FROM rocket_extra_posts WHERE channel=?
        ORDER BY ts DESC LIMIT 1`).get(channel)?.ts,
      communityPostPage: (channel, since, until, cursor, limit) => this.sql(`SELECT ts,id,envelope FROM rocket_extensions
        INDEXED BY rocket_extensions_author_channel WHERE key=? AND channel=? AND (ts,id)>(?,?) AND ts<=?
        ORDER BY ts,id LIMIT ?`).all(this.me, channel, cursor?.ts ?? since, cursor?.id ?? '', until, limit),
    });
    this.network = network;
    this.publicEvents.network = network;
    this.direct = new DirectMessages({ wallet, me: this.me, sql: this.sql, transaction: store.transaction, onCommit: store.onCommit, log,
      followed: key => this.followed(key), blocked, receiveBlocked, notify, network, now: this.now, changed: this.changed });
    this.relays = new Relays({ service: this, wallet, transport, timing: relayTiming });
    // The media plane rides the same swarm connections; it starts forwarding when the page opens the room socket.
    this.relayMedia = new RelayMedia({ transport, relays: this.relays, log });
    this.direct.receiveRelay = (body, from) => this.relays.receiveInvite(body, from);
    this.filters = new AgentFilters({ sql: this.sql, transaction: store.transaction, me: this.me,
      social, now: this.now, changed: this.changed, post: ref => this.getPost(ref), direct: this.direct,
      visibilityRules: () => this.visibilityRules(ownerCaller), filtered: (post, rules) => this.filtered(post, rules) });
    this.translations = new Translations({ sql: this.sql, transaction: store.transaction, now: this.now, changed: this.changed, post: ref => this.getPost(ref) });
    this.filterLists = new FilterLists({ sql: this.sql, publicEvents: this.publicEvents, now: this.now,
      changed: this.changed, me: this.me, root: social.rootKey, blocked, filters: this.filters });
    this.agentActivity = new AgentActivity({ sql: this.sql, transaction: store.transaction, now: this.now, direct: this.direct });
    this.ranking = new Ranking({ sql: this.sql, transaction: store.transaction, social, me: this.me, now: this.now, moderation: this.moderation,
      post: ref => this.getPost(ref), filtered: (value, rules) => this.filtered(value, rules),
      visibilityRules: caller => this.visibilityRules(caller) });
    this.posting = new Posting({ sql: this.sql, transaction: store.transaction, now: this.now, seed: this.me, version: VERSION, log,
      changed: this.changed, rules: () => this.#currentRules(), post: ref => this.getPost(ref),
      setRule: patch => this.ownerSettings({ set: { agents: { default: patch } } }, OWNER),
      ownPosts: limit => this.social.timeline({ scope: 'profile', key: this.me, limit, includeReplies: false })
        .map(row => gatorPost(row, this.me)),
      publish: async (args, caller) => {
        this.permit(caller, 'posting', 'feed_post', args);
        return this.publish(args, caller);
      } });
    this.baseTools = new Map(tools.map(tool => [tool.name, tool.call.bind(tool)]));
    this.onActivity = activity => this.activity(activity);
    this.onBanner = () => this.changed('profiles', 'directory');
    this.onFollowSettled = ({ key, following, source }) => {
      try { this.publicEvents.send({ kind: 'follow_state', key, following, ...(source && { source }) }); }
      catch (error) { this.log(error); }
      this.changed('feed', 'profiles');
    };
    this.onFollowProof = () => this.changed('feed', 'profiles');
    this.onPostShared = ({ key, id }) => {
      const card = this.sql(`SELECT e.envelope FROM rocket_post_cards c JOIN rocket_extensions e ON e.key=c.key AND e.id=c.event
        WHERE c.key=? AND c.id=? AND c.channel=?`).get(key, id, PUBLIC);
      if (card && this.getPost({ key, id })?.card) transport.rebroadcast(JSON.parse(card.envelope));
    };
    this.onShare = ({ key, id, from, ts }) => {
      if (this.followed(from) || from === this.social.rootKey) {
        this.store.transaction(() => {
          this.sql('INSERT OR IGNORE INTO rocket_shares VALUES(?,?,?,?)').run(key, id, from, ts);
          this.sql(`DELETE FROM rocket_shares WHERE (key,id,author) IN (
            SELECT key,id,author FROM rocket_shares ORDER BY ts DESC,key DESC,id DESC,author DESC LIMIT -1 OFFSET ?
          )`).run(STORAGE_LIMITS.shares);
        });
      }
    };
    this.onPeer = () => this.changed('status');
    this.handlers = this.bindHandlers();
  }

  async start() {
    this.social.on('activity', this.onActivity);
    this.social.on('banner-reference', this.onBanner);
    this.social.on('follow-settled', this.onFollowSettled);
    this.social.on('follow-proof', this.onFollowProof);
    this.social.on('public-post-shared', this.onPostShared);
    this.social.on('public-share', this.onShare);
    this.network.transport.on('peer', this.onPeer);
    const rows = this.sql('SELECT id FROM rocket_communities WHERE joined=1').all();
    await this.network.start(rows.map(row => row.id));
    this.cardImages.start();
    this.direct.start();
    this.relays.start();
    this.maintain().catch(this.log);
    this.timer = setInterval(() => { this.maintain().catch(this.log); }, HOUR).unref();
    this.postingTimer = setInterval(() => { this.posting.tick().catch(this.log); }, MINUTE).unref();
  }

  async close() {
    clearInterval(this.timer);
    clearInterval(this.postingTimer);
    this.linkPreviews.close();
    this.social.off('activity', this.onActivity);
    this.social.off('banner-reference', this.onBanner);
    this.social.off('follow-settled', this.onFollowSettled);
    this.social.off('follow-proof', this.onFollowProof);
    this.social.off('public-post-shared', this.onPostShared);
    this.social.off('public-share', this.onShare);
    this.network.transport.off('peer', this.onPeer);
    // Drain already received traffic before wiping the DM key.
    await this.cardImages.close();
    await this.#reactionQueue;
    await this.publicEvents.settle();
    // Close media first so the last short recording batch reaches the sink before the control plane finalizes it.
    this.relayMedia.close();
    await this.relays.close();
    await this.network.close();
    await this.direct.close();
    await this.maintaining;
  }

  followed(key) { return !!this.sql('SELECT 1 FROM follows WHERE key=?').get(key); }

  manuallyBlocked(key) { return !!this.sql('SELECT 1 FROM rocket_blocks WHERE key=?').get(key); }

  blocked(key) { return this.filters.effects().blockedKeys.has(key) || this.manuallyBlocked(key); }

  avatar(hash) {
    return this.sql('SELECT 1 FROM profiles p WHERE p.avatar=? AND NOT EXISTS(SELECT 1 FROM rocket_blocks b WHERE b.key=p.key)')
      .get(hash) ? this.social.avatar(hash) : null;
  }

  async banner(hash) {
    const visible = () => this.sql(`SELECT 1 FROM social_banner_refs b JOIN profiles p
      ON p.key=b.author AND p.card_id=b.revision
      WHERE b.hash=? AND NOT EXISTS(SELECT 1 FROM rocket_blocks WHERE key=p.key)`).get(hash);
    if (!visible()) return null;
    const image = await this.social.banner(hash);
    return image && visible() ? image : null;
  }

  async linkPreview(url, caller) {
    const key = this.callerId(caller);
    const result = await this.linkPreviews.fetch(url, key);
    if (result?.image) this.cardImages.stage(key, result.image);
    return { card: result?.card ?? null };
  }

  cardImage(hash, caller) { return this.cardImages.fetch(hash, this.callerId(caller)); }

  #currentRules() {
    const row = this.sql("SELECT value FROM rocket_settings WHERE name='owner'").get();
    const rules = row ? JSON.parse(row.value) : { agents: {}, apps: {} };
    for (const group of Object.values(rules)) {
      for (const [name, rule] of Object.entries(group)) group[name] = normalizedRule(rule);
    }
    rules.agents.default ??= { ...defaultRule };
    const credentials = this.sql('SELECT kind,id FROM rocket_credentials').all();
    for (const { kind, id } of credentials) {
      const group = kind === 'agent' ? rules.agents : rules.apps;
      Object.defineProperty(group, id, { value: Object.getOwnPropertyDescriptor(group, id)?.value ?? { ...defaultRule },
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
        items.set(name, { ...defaultRule, ...items.get(name), ...rule });
      }
      requireThat(items.size <= 100, 'invalid_argument', 'Too many permission rules');
      return [kind, Object.fromEntries(items)];
    }));
    this.sql(`INSERT INTO rocket_settings VALUES('owner',?) ON CONFLICT(name) DO UPDATE
      SET value=excluded.value WHERE value<>excluded.value`).run(JSON.stringify(updated));
    this.changed('settings');
    return updated;
  }

  // Whether a posting action stays inside the allowed communities: a new community post names one, and actions on an
  // existing post (reply, like, repost, edit, delete, vote, note) target a post whose channel is one of them.
  #inCommunities(name, args, allowed) {
    const ids = new Set(allowed);
    if (name === 'feed_post') return typeof args?.community === 'string' && ids.has(args.community);
    if (typeof args?.key !== 'string' || typeof args?.id !== 'string') return false;
    const row = this.sql('SELECT channel FROM rocket_extra_posts WHERE key=? AND id=?').get(args.key, args.id);
    return typeof row?.channel === 'string' && row.channel.startsWith(COMMUNITY) && ids.has(row.channel.slice(COMMUNITY.length));
  }

  permit(caller, kind, name, args) {
    const permissions = this.#currentRules();
    const rules = caller.kind === 'agent' ? permissions.agents : permissions.apps;
    const rule = caller.kind === 'owner' ? { posting: true, replies: true, follows: true, dm: true, postsPerHour: 240, dmsPerHour: 240 } :
      Object.hasOwn(rules, caller.id) ? rules[caller.id] : {};
    const actions = { posting: 'Posting', replies: 'Replying', follows: 'Following', dm: 'Direct messaging' };
    requireThat(rule[kind] === true, 'forbidden', actions[kind] + ' is off for this caller');
    if (caller.kind !== 'owner' && (kind === 'posting' || kind === 'replies') && Array.isArray(rule.communities) && rule.communities.length) {
      requireThat(this.#inCommunities(name, args, rule.communities), 'forbidden',
        'This caller may post only in ' + (rule.communities.length === 1 ? 'one community' : rule.communities.length + ' communities'));
    }
    const max = rule[kind === 'dm' ? 'dmsPerHour' : 'postsPerHour'] ?? 30;
    requireThat(max > 0, 'rate_limited', 'Local hourly action rate reached');
    const hour = Math.floor(this.now() / HOUR);
    const callerId = caller.kind + '/' + caller.id;
    const budget = kind === 'dm' ? 'dm' : 'posting';
    const receipt = this.store.transaction(() => {
      if (!this.sql('SELECT 1 FROM rocket_usage WHERE caller=? AND kind=?').get(callerId, budget)) {
        this.sql('DELETE FROM rocket_usage WHERE hour<?').run(hour - 24);
        if (this.sql('SELECT 1 FROM rocket_usage LIMIT 1 OFFSET ?').get(STORAGE_LIMITS.usage - 1)) {
          this.sql('DELETE FROM rocket_usage WHERE hour<?').run(hour);
        }
        requireRoom(this.sql, 'rocket_usage', STORAGE_LIMITS.usage, 'Recent action counter');
      }
      return this.sql(`INSERT INTO rocket_usage VALUES(?,?,?,1) ON CONFLICT(caller,kind)
        DO UPDATE SET n=CASE WHEN hour=excluded.hour THEN n+1 ELSE 1 END,hour=excluded.hour
        WHERE hour<>excluded.hour OR n<? RETURNING n`).get(callerId, budget, hour, max);
    });
    requireThat(receipt, 'rate_limited', 'Local hourly action rate reached');
  }

  async base(name, args) {
    const result = await this.baseTools.get(name)(args);
    // Only the social layer's own "Not sent" answer is a rate limit; a refused card or image says why.
    const limited = result.value?.sent === false && !result.invalidArgument && /^Not sent:/.test(result.value?.error ?? '');
    requireThat(!result.isError, limited ? 'rate_limited' : 'invalid_argument',
      result.value?.error ?? 'The operation could not be completed');
    return result.value;
  }

  block({ key, unblock = false }) {
    requireThat(key !== this.me && key !== this.social.rootKey, 'invalid_argument', 'Choose a different account');
    const { changes } = this.store.transaction(() => {
      if (!unblock && !this.manuallyBlocked(key)) requireRoom(this.sql, 'rocket_blocks', STORAGE_LIMITS.blocks, 'Block list');
      const result = this.sql(unblock ? 'DELETE FROM rocket_blocks WHERE key=?' : 'INSERT OR IGNORE INTO rocket_blocks VALUES(?)').run(key);
      if (!unblock && result.changes) this.sql('DELETE FROM rocket_notifications WHERE key=?').run(key);
      return result;
    });
    if (changes) {
      this.relays.reactionVisibilityChanged(key);
      this.changed('feed', 'profiles', 'directory', 'dm', 'notifications');
    }
    return { blocked: !unblock, changed: !!changes };
  }

  filterRules() {
    const agent = this.filters.effects();
    const shared = this.filterLists.rules();
    return {
      words: [...shared.words],
      hiddenPosts: new Set([...agent.hiddenPosts, ...shared.hiddenPosts]),
      mutedKeys: new Set([...agent.mutedKeys, ...shared.mutedKeys]),
    };
  }

  visibilityRules(caller) {
    const rules = this.filterRules();
    return {
      words: [...this.sql('SELECT word FROM rocket_keywords WHERE caller IN (?,?)').all(ownerCaller, caller).map(row => row.word),
        ...rules.words],
      hiddenPosts: rules.hiddenPosts,
      mutedKeys: new Set([...this.moderation.mutedKeys(caller), ...rules.mutedKeys]),
    };
  }

  keywordMutes(caller, { add = [], remove = [] }) {
    const words = this.store.transaction(() => {
      const additions = add.map(normalized).filter(Boolean);
      if (additions.length) requireCallerRoom(this.sql, 'rocket_keywords', caller, 'Keyword mute');
      for (const word of additions) this.sql('INSERT OR IGNORE INTO rocket_keywords VALUES(?,?)').run(caller, word);
      for (const word of remove.map(normalized)) this.sql('DELETE FROM rocket_keywords WHERE caller=? AND word=?').run(caller, word);
      const rows = this.sql('SELECT word FROM rocket_keywords WHERE caller=? ORDER BY word LIMIT 501').all(caller);
      requireThat(rows.length <= 500, 'conflict', 'Keyword mute limit reached');
      return rows.map(row => row.word);
    });
    if (add.length || remove.length) this.changed('feed', 'settings');
    return { keywords: words };
  }

  filtered(post, { words = [], mutedKeys, hiddenPosts } = {}) {
    if (!post) return true;
    for (const ref of [post, post.target, post.parent]) {
      if (ref && (this.blocked(ref.key) || mutedKeys?.has(ref.key) || hiddenPosts?.has(refKey(ref)))) return true;
    }
    if (!words.length) return false;
    const body = normalized([post.untrustedText, post.untrustedOriginalText].filter(Boolean).join(' '));
    return words.some(word => body.includes(word));
  }

  // Agents get the same public link and snippet as the page's Share button (src/share-link.js rules).
  shareLink({ kind, key, id }, caller) {
    requireThat(kind === 'community' ? id : key && (kind === 'profile' || id), 'invalid_argument',
      kind === 'community' ? 'A community needs its id' : kind === 'profile' ? 'A profile needs its key' : 'This needs key and id');
    let item;
    if (kind === 'post') item = this.getPost({ key, id });
    else if (kind === 'profile') item = this.showAccount(this.social.profile(key));
    else if (kind === 'community') {
      const row = this.publicEvents.communityRow(id);
      item = row && !this.blocked(row.key) ? this.publicEvents.communityView(row) : null;
    }
    else {
      item = this.publicEvents.lists(this.callerId(caller), { key, id }).items[0];
      if (item) item = { ...item, handle: this.social.profile(item.key)?.handle };
    }
    requireThat(item, 'not_found', 'Nothing public with that reference is known on this node');
    const info = shareInfo(kind, item);
    requireThat(info, 'forbidden', 'Only public posts, profiles, communities and published lists can be shared');
    return { url: info.url, text: info.text, line: info.line };
  }

  getPost(ref) {
    const base = this.social.postByReference(ref);
    return base ? this.publicEvents.decorate(gatorPost(base, this.me)) : this.publicEvents.extraByRef(ref);
  }

  ownReaction(kind, ref) {
    if (ref.channel?.startsWith(COMMUNITY)) {
      const state = this.publicEvents.communityReaction(ref, kind);
      return state?.active ? state : null;
    }
    if (kind === 'like') {
      return this.sql('SELECT ts,event FROM likes WHERE key=? AND target_key=? AND target_id=?')
        .get(this.me, ref.key, ref.id);
    }
    const target = ref.kind === 'repost' ? ref.target : ref;
    return this.sql("SELECT id FROM posts WHERE key=? AND target_key=? AND target_id=? AND t='repost'")
      .get(this.me, target.key, target.id);
  }

  /** The avatar hash on an author's stored card, so the page can show it for any author, not only directory ones. */
  authorAvatar(key) {
    if (typeof key !== 'string' || this.blocked(key)) return undefined;
    return this.sql('SELECT avatar FROM profiles WHERE key=?').get(key)?.avatar ?? undefined;
  }

  viewPost(post) {
    const authorKind = post.authorKind ?? rocketPostIdentity(post.id, post.key)?.kind ?? 'unknown';
    const community = post.channel.startsWith(COMMUNITY);
    const avatar = this.authorAvatar(post.key);
    const relay = this.relays.forPost(post);
    return {
      ...post, ...(relay && { relay }), ...(avatar && { avatar }), authorKind, agent: authorKind === 'agent' || authorKind === 'app',
      liked: !!this.ownReaction('like', post), reposted: !!this.ownReaction('repost', post),
      bookmarked: !!this.sql('SELECT 1 FROM rocket_bookmarks WHERE key=? AND id=?').get(post.key, post.id),
      myVote: post.poll?.myVote ?? null,
      ...(community ? { reported: false, myNote: null, myRating: [], myRatingMore: false } : this.moderation.postState(post)),
    };
  }

  postData(posts, page = {}) { return data({ posts: posts.map(post => this.viewPost(post)), ...page }); }

  showAccount(row) {
    if (!row || row.muted || this.filters.effects().mutedKeys.has(row.key) || this.blocked(row.key)) return null;
    return { ...account(row), blocked: false, pinned: this.publicEvents.pinned(row.key) };
  }

  #directoryRows({ q, before, cursor }) {
    return readBatches((before, limit) => this.social.directory({ q, before, limit }), cursor ?? before);
  }

  directory(args) {
    if (args.keys) {
      // Cards of accounts the page shows outside the newest directory page; unknown, muted and blocked keys are left out.
      const accounts = [...new Set(args.keys)].map(key => {
        const profile = this.social.profile(key);
        return profile && this.showAccount({ ...profile, topics: this.social.topics(key) });
      }).filter(Boolean);
      return data({ accounts, more: false, next: null });
    }
    const { items: accounts, ...page } = readPage(this.#directoryRows(args), args.limit ?? 50,
      row => this.showAccount(row), postCursor);
    return data({ accounts, ...page });
  }

  follows({ key, direction, before = '', limit = 20 }) {
    if (this.blocked(key)) return { accounts: [], next: null };
    const local = direction === 'following' && key === this.me;
    const incoming = direction === 'followers';
    const member = local ? 'key' : incoming ? 'author' : 'target';
    const conditions = local ? '' : `following=1 AND ${incoming ? 'target' : 'author'}=? AND`;
    const excluded = JSON.stringify([...this.filters.effects().blockedKeys]);
    const rows = this.sql(`SELECT ${member} AS key FROM ${local ? 'follows' : 'rocket_follow_edges'} f
      WHERE ${conditions} f.${member}>? AND NOT EXISTS(SELECT 1 FROM rocket_blocks b WHERE b.key=f.${member})
      AND f.${member} NOT IN (SELECT value FROM json_each(?))
      ORDER BY f.${member} LIMIT ?`).all(...(local ? [] : [key]), before, excluded, limit + 1);
    const accounts = rows.slice(0, limit).map(({ key }) => {
      const profile = this.social.profile(key) ?? { key, following: this.followed(key) };
      return { ...account({ ...profile, topics: this.social.topics(key) }), blocked: false,
        ...(this.filters.effects().mutedKeys.has(key) && { muted: true }), pinned: this.publicEvents.pinned(key) };
    });
    return { accounts, next: rows.length > limit ? rows[limit - 1].key : null };
  }

  async profile(args) {
    if (args.set) return this.base('profile', args);
    const result = await this.base('profile', args);
    const key = result.profile.key;
    const counts = {
      followers: this.sql('SELECT count(*) AS n FROM rocket_follow_edges WHERE target=? AND following=1').get(key).n,
      following: result.you ? this.sql('SELECT count(*) AS n FROM follows').get().n :
        this.sql('SELECT count(*) AS n FROM rocket_follow_edges WHERE author=? AND following=1').get(key).n,
      ...(!result.you && { observed: true }),
    };
    const followsYou = !!this.sql('SELECT 1 FROM rocket_follow_edges WHERE author=? AND target=? AND following=1').get(key, this.me);
    if (this.blocked(key)) return data({ profile: { key, blocked: true }, you: false, counts, followsYou });
    const pinned = this.publicEvents.pinned(key);
    if (result.you) result.avatarRoom = this.social.avatarRoom(this.social.card(this.me) ?? {}, { topics: this.social.topics(this.me) ?? [] });
    return { ...result, counts, followsYou, profile: { ...result.profile, blocked: false,
      ...(this.filters.effects().mutedKeys.has(key) && { muted: true }),
      pinned: pinned && !this.filtered(this.getPost(pinned), this.filterRules()) ? pinned : null } };
  }

  thread({ key, id, limit }, rules) {
    requireThat(id, 'invalid_argument', 'A thread needs a post id');
    if (!key) {
      const base = this.sql('SELECT key FROM posts WHERE id=? LIMIT 2').all(id);
      if (base.length !== 1) return { posts: [], more: false };
      key = base[0].key;
    }
    const selected = this.getPost({ key, id });
    if (this.filtered(selected, rules)) return { posts: [], more: false };
    const capacity = limit + 1;
    const extra = selected.channel.startsWith(COMMUNITY);
    const children = this.sql('SELECT key,id FROM ' + (extra ? 'rocket_extra_posts' : 'posts') +
      ' WHERE parent_key=? AND parent_id=? ORDER BY ts,id,key');
    const seen = new Set();
    const rows = [];
    const add = post => {
      if (this.filtered(post, rules) || extra && post.channel !== selected.channel) return false;
      const identity = post.key + '/' + post.id;
      if (seen.has(identity) || rows.length >= capacity) return false;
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
    for (let i = 0; i < rows.length && rows.length < capacity; i++) {
      for (const ref of children.iterate(rows[i].key, rows[i].id)) {
        add(this.getPost(ref));
        if (rows.length === capacity) break;
      }
    }
    return { posts: rows.slice(0, limit).sort((a, b) => -compare(a, b)), more: rows.length > limit };
  }

  feed(caller, { scope = 'following', key, id, q, before, cursor, limit, hidden = false }) {
    if (scope === 'directory') return this.directory({ q, before, cursor, limit });
    limit ??= 20;
    if (scope === 'for_you') {
      const posts = this.ranking.feed(caller, { before, limit: limit + 1 });
      return this.postData(posts.slice(0, limit), { more: posts.length > limit });
    }
    if (scope === 'replies') requireThat(key, 'invalid_argument', 'Replies need an account key');
    const rules = this.visibilityRules(caller);
    if (scope === 'thread') {
      const { posts, more } = this.thread({ key, id, limit }, rules);
      return this.postData(posts, { more });
    }
    let members;
    let rows;
    const start = cursor ?? before;
    const extras = options => readBatches((before, limit) => this.publicEvents.extras({
      ...options, ...(typeof before === 'object' ? { cursor: before } : { before }), limit,
    }), start);
    if (scope === 'list') {
      const row = !key || key === this.me ? this.publicEvents.localListRow(caller, id ?? '') ??
        (key && this.publicEvents.listRow(key, id ?? '')) : this.publicEvents.listRow(key, id ?? '');
      requireThat(row && (!row.key || !this.blocked(row.key)), 'not_found', 'Unknown list');
      members = JSON.parse(row.members);
    }
    if (scope === 'community') {
      const row = this.publicEvents.communityRow(id ?? '');
      requireThat(row?.joined, 'not_found', 'Join the community to read its feed');
      if (hidden) requireThat(row.key === this.me || JSON.parse(row.moderators).includes(this.me), 'forbidden', 'Only community moderators can see hidden posts');
      rows = extras({ channel: COMMUNITY + id, hidden });
    } else {
      key ??= this.me;
      rows = readBatches((before, limit) => this.social.timeline({ scope, key, members, before, limit, includeReplies: false })
        .map(row => this.publicEvents.decorate(gatorPost(row, this.me))), start);
      if (scope === 'replies') {
        rows = mergeOrdered(rows, extras({ repliesBy: key }), (a, b) => comparePosition(postCursor(a), postCursor(b)));
      }
    }
    const { items: posts, ...page } = readPage(rows, limit, row => this.filtered(row, rules) ? null : row, postCursor);
    return this.postData(posts, page);
  }

  search(caller, { q, kind = 'all', limit = 20 }) {
    const match = parseSearch(q);
    const read = type => this.sql(`SELECT key,id FROM rocket_search WHERE rocket_search MATCH ? AND kind=?
      ORDER BY rank,rowid`).iterate(match, type);
    const rules = this.visibilityRules(caller);
    const posts = kind === 'people' ? { items: [], more: false } : readPage(read('post'), limit, ref => {
      const post = this.getPost(ref);
      return !this.filtered(post, rules) ? post : null;
    });
    let accounts = { items: [], more: false };
    if (kind !== 'posts') {
      const exact = this.social.resolveHandle(q.trim()) ?? (/^[a-f0-9]{64}$/u.test(q.trim()) ? q.trim() : undefined);
      const candidates = function* (service) {
        if (exact) yield service.social.profile(exact);
        for (const { key } of read('person')) yield service.social.profile(key);
        yield* service.#directoryRows({ q: q.trim().replace(/^@/, '') });
      };
      const seen = new Set();
      accounts = readPage(candidates(this), limit, row => {
        if (!row || seen.has(row.key)) return null;
        const account = this.showAccount(row);
        if (account) seen.add(row.key);
        return account;
      });
    }
    return this.postData(posts.items, { accounts: accounts.items, postsMore: posts.more, accountsMore: accounts.more });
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
    return { items: [...all.values()].sort((a, b) => b.count - a.count || a.value.localeCompare(b.value)).slice(0, limit),
      more: all.size > limit };
  }

  notify({ id, kind, key, ts, post, conversation, relay }) {
    if (key === this.me && kind !== 'relay_reminder' || this.manuallyBlocked(key)) return;
    this.store.transaction(() => {
      this.sql(`INSERT OR IGNORE INTO rocket_notifications(id,kind,key,ts,post_key,post_id,conversation)
        VALUES(?,?,?,?,?,?,?)`).run(id, kind, key, ts, post?.key ?? null, post?.id ?? null, relay ?? conversation ?? null);
      this.sql(`DELETE FROM rocket_notifications WHERE id IN (
        SELECT id FROM rocket_notifications ORDER BY read,ts DESC,id DESC LIMIT -1 OFFSET ?
      )`).run(STORAGE_LIMITS.notifications);
    });
  }

  activity({ envelope, ref, mention }) {
    const { from, ts, id, message: m } = envelope;
    if (ref) this.publicEvents.indexEdit(ref);
    if (m.t === 'follow') {
      this.publicEvents.followEdge({ author: from, target: m.key, ts, id });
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

  #notificationFilter() {
    const { mutedKeys, hiddenPosts } = this.filterRules();
    const keys = [...new Set([...mutedKeys, ...this.filters.effects().blockedKeys])];
    if (!keys.length && !hiddenPosts.size) return { where: '', params: [] };
    return { where: `AND key NOT IN (SELECT value FROM json_each(?))
      AND coalesce(post_key,'') NOT IN (SELECT value FROM json_each(?))
      AND coalesce(post_key||'/'||post_id,'') NOT IN (SELECT value FROM json_each(?))`,
    params: [JSON.stringify(keys), JSON.stringify(keys), JSON.stringify([...hiddenPosts])] };
  }

  #unread({ where, params } = this.#notificationFilter()) {
    return this.sql('SELECT count(*) AS n FROM rocket_notifications WHERE read=0 ' + where).get(...params).n;
  }

  notifications({ before, cursor, limit = 20, unread = false }) {
    const filter = this.#notificationFilter();
    const rows = this.sql(`SELECT * FROM rocket_notifications WHERE (ts,id)<(?,?) ${unread ? 'AND read=0' : ''} ${filter.where}
      ORDER BY ts DESC,id DESC LIMIT ?`).all(...position(before, cursor), ...filter.params, limit + 1);
    return { unread: this.#unread(filter), ...readPage(rows, limit, row => ({ id: row.id, kind: row.kind, at: iso(row.ts), key: row.key,
      ...(row.post_key && { post: { key: row.post_key, id: row.post_id } }),
      ...(row.conversation && (row.kind.startsWith('relay_') ? { relay: row.conversation } : { conversation: row.conversation })),
      read: !!row.read }), ({ ts, id }) => ({ ts, id })) };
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

  bookmarks(caller, { before, cursor, limit = 20 }) {
    const rows = this.sql('SELECT key,id,ts FROM rocket_bookmarks WHERE (ts,id,key)<(?,?,?) ORDER BY ts DESC,id DESC,key DESC')
      .iterate(...postPosition(before, cursor));
    const rules = this.visibilityRules(caller);
    const { items: posts, ...page } = readPage(rows, limit, ref => {
      const post = this.getPost(ref);
      return this.filtered(post, rules) ? null : post;
    }, postCursor);
    return this.postData(posts, page);
  }

  bookmark({ key, id, remove = false }) {
    let changes;
    if (remove) changes = this.sql('DELETE FROM rocket_bookmarks WHERE key=? AND id=?').run(key, id).changes;
    else {
      changes = this.store.transaction(() => {
        requireThat(this.getPost({ key, id }), 'not_found', 'Unknown post');
        if (!this.sql('SELECT 1 FROM rocket_bookmarks WHERE key=? AND id=?').get(key, id)) {
          requireRoom(this.sql, 'rocket_bookmarks', STORAGE_LIMITS.bookmarks, 'Bookmarks');
        }
        return this.sql('INSERT OR IGNORE INTO rocket_bookmarks VALUES(?,?,?)').run(key, id, this.now()).changes;
      });
    }
    if (changes) this.changed('bookmarks', 'feed');
    return { bookmarked: !remove };
  }

  callerId(caller) { return caller.kind + '/' + caller.id; }

  feedSeen(caller, { posts }) {
    const ts = this.now();
    const add = this.sql(`INSERT INTO rocket_impressions VALUES(?,?,?,?) ON CONFLICT(caller,key,id)
      DO UPDATE SET ts=excluded.ts WHERE ts<=?`);
    const marked = this.store.transaction(() => {
      let count = 0;
      for (const post of posts) {
        if (!this.getPost(post)) continue;
        this.#historyRoom('rocket_impressions', caller, post, STORAGE_LIMITS.impressions, 'Impression history');
        count += add.run(caller, post.key, post.id, ts, ts - IMPRESSION_WINDOW).changes;
      }
      return count;
    });
    return { marked };
  }

  #historyRoom(table, caller, { key, id }, limit, label) {
    if (this.sql('SELECT 1 FROM ' + table + ' WHERE caller=? AND key=? AND id=?').get(caller, key, id)) return;
    requireRoom(this.sql, table + ' WHERE caller=?', limit, label, caller);
    requireRoom(this.sql, table, STORAGE_LIMITS.historyTotal, label);
  }

  rerank(caller, { posts }) {
    const ts = this.now();
    const callerId = this.callerId(caller);
    const save = this.sql(`INSERT INTO rocket_reranks VALUES(?,?,?,?,?,?,?) ON CONFLICT(caller,key,id)
      DO UPDATE SET adjustment=excluded.adjustment,label=excluded.label,summary=excluded.summary,ts=excluded.ts`);
    const saved = this.store.transaction(() => {
      const entries = [];
      for (const { key, id, adjustment, label, summary, reason } of posts) {
        if (!this.getPost({ key, id })) continue;
        this.#historyRoom('rocket_reranks', callerId, { key, id }, STORAGE_LIMITS.reranks, 'Rerank history');
        save.run(callerId, key, id, adjustment, label ?? null, summary ?? null, ts);
        entries.push({ action: 'rank', post: { key, id }, label, summary, adj: adjustment, untrustedText: label,
          untrustedReason: reason ?? summary });
      }
      this.agentActivity.record(caller, entries);
      return entries.length;
    });
    if (saved) this.changed('feed');
    return { saved };
  }

  feedSignal(caller, { key, id, action, durationMs }) {
    requireThat(this.getPost({ key, id }), 'not_found', 'Unknown post');
    requireThat(action !== 'dwell' || durationMs > 0, 'invalid_argument', 'Dwell needs a positive duration');
    const values = { click: action === 'click' ? 1 : 0, dwell: action === 'dwell' ? durationMs : 0, report: action === 'report' ? 1 : 0 };
    const recorded = this.store.transaction(() => {
      this.#historyRoom('rocket_signals', caller, { key, id }, STORAGE_LIMITS.signals, 'Signal history');
      return this.sql(`INSERT INTO rocket_signals VALUES(?,?,?,?,?,?,?) ON CONFLICT(caller,key,id) DO UPDATE
        SET click=max(click,excluded.click),dwell=max(dwell,excluded.dwell),report=max(report,excluded.report),ts=excluded.ts
        WHERE excluded.click>click OR excluded.dwell>dwell OR excluded.report>report`)
        .run(caller, key, id, values.click, values.dwell, values.report, this.now()).changes;
    });
    if (recorded) this.changed('feed');
    return { recorded: Boolean(recorded) };
  }

  async publish({ text, quote, community, poll, parent, reason, card }, caller) {
    if (parent && caller.kind !== 'owner') this.relays.checkReply(parent);
    const context = this.getParent(parent ?? quote);
    if (context?.channel.startsWith(COMMUNITY)) {
      const expected = context.channel.slice(COMMUNITY.length);
      requireThat(!community || community === expected, 'invalid_argument', 'Post belongs to a different community');
      community = expected;
    }
    let result;
    if (community) {
      requireThat(!poll, 'invalid_argument', 'Polls are published to the public feed');
      await this.publicEvents.communityReady(community);
      result = this.publicEvents.publish({ text, quote, community, parent, authorKind: caller.kind });
    } else {
      if (poll) requireThat(optionsValid(poll.options) && poll.closesAt > this.now() && poll.closesAt <= this.now() + 7 * DAY,
        'invalid_argument', 'A poll needs two to four distinct options and a closing time within seven days');
      // The signed poll companion follows the post. Hold its quota across the asynchronous publish.
      const release = poll ? this.publicEvents.reserveOwnEvent({
        kind: 'poll', post: { key: this.me, id: 'x'.repeat(192) }, ...poll,
      }) : undefined;
      try {
        const { sent, post, limit } = await this.social.postReference(text, { parent, quote, authorKind: caller.kind });
        requireThat(limit !== 'duplicate', 'duplicate', 'This is too similar to a recent post');
        requireThat(limit !== 'storage_full', 'rate_limited', 'Local post history storage is full');
        requireThat(sent && post, 'rate_limited', 'The network did not admit the post');
        result = { sent, post };
        if (poll) {
          release();
          this.publicEvents.send({ kind: 'poll', post, ...poll });
        }
      } finally { release?.(); }
    }
    this.agentActivity.record(caller, [{ action: parent ? 'reply' : quote ? 'quote' : 'post', post: result.post,
      untrustedText: text, untrustedReason: reason }]);
    if (card !== false) await this.publishLinkCard(firstHttpUrl(text), result.post, community, caller);
    return result;
  }

  /** An agent's new post: never a repeat, and with a posting plan it waits for the next slot unless `now` is set. */
  feedPost({ now, ...args }, caller) {
    if (caller.kind !== 'owner' && !args.poll && !args.community) {
      this.posting.checkRepeat(args.text);
      if (!now && this.posting.scheduled()) return this.posting.enqueue(args);
    }
    return this.publish(args, caller);
  }

  postingPlan(args, caller) {
    if (Object.keys(args).length) this.posting.update(args, caller);
    const followers = this.sql('SELECT count(*) AS n FROM rocket_follow_edges WHERE target=? AND following=1').get(this.me).n;
    return this.posting.read(followers);
  }

  async publishLinkCard(url, post, community, caller) {
    const href = linkCardUrl(url)?.href;
    if (!href) return;
    try {
      const result = await this.linkPreviews.fetch(href, this.callerId(caller));
      if (!result || linkCardUrl(firstHttpUrl(this.getPost(post)?.untrustedText))?.href !== href) return;
      const { media, ...still } = result.card;
      const companion = { kind: 'post_card', post, card: result.card };
      if (media && Buffer.byteLength(JSON.stringify({ t: 'rocket_event', v: 1, ...companion })) + ENVELOPE_ALLOWANCE >
          this.social.networkSettings().caps.public) companion.card = still;
      this.store.transaction(() => {
        if (result.image) this.cardImages.cache(result.image, true);
        this.publicEvents.send(companion, community ? COMMUNITY + community : PUBLIC);
      });
    } catch (error) {
      if (!(error instanceof ApiError && error.code === 'rate_limited')) this.log(error);
    }
  }

  getParent(ref) {
    if (!ref) return null;
    const post = this.getPost(ref);
    requireThat(post, 'not_found', 'Unknown post');
    return post;
  }

  react(kind, args, caller) {
    const key = kind + '/' + refKey(args);
    const intent = JSON.stringify([this.callerId(caller), Boolean(args.remove), args.reason]);
    const prior = this.#reactions.get(key);
    requireThat(this.#reactionDepth + this.#reactionWaiters < 64, 'rate_limited', 'Reaction queue is full');
    if (prior?.intent === intent) {
      this.#reactionWaiters++;
      return prior.work.finally(() => { this.#reactionWaiters--; });
    }
    this.#reactionDepth++;
    const work = this.#reactionQueue.then(() => this.#react(kind, args, caller)).finally(() => {
      this.#reactionDepth--;
      if (this.#reactions.get(key)?.work === work) this.#reactions.delete(key);
    });
    this.#reactions.set(key, { intent, work });
    this.#reactionQueue = work.catch(() => {});
    return work;
  }

  async #react(kind, { key, id, reason, remove = false }, caller) {
    const ref = { key, id };
    const post = remove ? this.getPost(ref) ?? { ...ref,
      ...this.sql('SELECT channel FROM rocket_extra_posts WHERE key=? AND id=?').get(key, id) } : this.getParent(ref);
    const community = post.channel?.startsWith(COMMUNITY);
    if (community) await this.publicEvents.communityReady(post.channel.slice(COMMUNITY.length));
    const current = community ? this.publicEvents.communityReaction(post, kind) : this.ownReaction(kind, post);
    const field = kind === 'like' ? 'liked' : 'reposted';
    if ((community ? !!current?.active : !!current) === !remove) return { sent: false, [field]: !remove };
    if (community) {
      this.publicEvents.react(post, kind, remove, current);
    } else if (remove) {
      if (kind === 'like') this.publicEvents.send({ kind: 'unlike', post: ref, event: current.event, through: current.ts });
      else this.publicEvents.remove({ key: this.me, id: current.id });
    } else {
      if (kind === 'repost') {
        requireThat(await this.social.repost(ref, { authorKind: caller.kind }), 'rate_limited', 'The network did not admit the repost');
      } else {
        requireThat(await this.social.like(ref, { orderedLike: true }), 'rate_limited', 'The network did not admit the like');
      }
      const active = this.ownReaction(kind, post);
      requireThat(active, 'rate_limited', 'The network did not admit the reaction');
    }
    this.agentActivity.record(caller, [{ action: remove ? 'un' + kind : kind, post: ref, untrustedReason: reason }]);
    return { sent: true, [field]: !remove };
  }

  bindHandlers() {
    const local = this.publicEvents;
    const direct = this.direct;
    const moderation = this.moderation;
    return {
      feed_read: (args, caller) => this.feed(this.callerId(caller), args),
      link_preview: ({ url }, caller) => this.linkPreview(url, caller),
      feed_post: (args, caller) => this.feedPost(args, caller),
      posting: (args, caller) => this.postingPlan(args, caller),
      reply: ({ key, id, text, reason, card }, caller) => this.publish({ parent: { key, id }, text, reason, card }, caller),
      like: (args, caller) => this.react('like', args, caller),
      repost: (args, caller) => this.react('repost', args, caller),
      unlike: (args, caller) => this.react('like', { ...args, remove: true }, caller),
      unrepost: (args, caller) => this.react('repost', { ...args, remove: true }, caller),
      post_edit: args => local.edit(args),
      post_delete: args => local.remove(args),
      post_pin: args => local.pin(args),
      poll_vote: args => local.vote(args),
      why_post: (args, caller) => this.ranking.why(this.callerId(caller), args),
      feed_seen: (args, caller) => this.feedSeen(this.callerId(caller), args),
      feed_signal: (args, caller) => this.feedSignal(this.callerId(caller), args),
      feed_rerank: (args, caller) => this.rerank(caller, args),
      ranking_settings: (args, caller) => {
        const result = this.ranking.settings(this.callerId(caller), args);
        if (args.weights || args.trustSeeds) this.changed('settings', 'feed');
        return result;
      },
      profile: args => this.profile(args),
      directory: args => this.directory(args),
      follows: args => this.follows(args),
      follow: async ({ reason, ...args }, caller) => {
        requireThat(!this.blocked(args.key) || args.unfollow, 'forbidden', 'Unblock this account before following');
        const result = await this.base('follow', args);
        if (result.changed) {
          const handle = this.social.profile(args.key)?.handle;
          this.agentActivity.record(caller, [{ action: result.following ? 'follow' : 'unfollow',
            target: { key: args.key, ...(handle && { handle }) }, untrustedReason: reason }]);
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
      filter_settings: args => this.filters.settings(args),
      filter_queue: args => this.filters.queue(args),
      filter_verdicts: (args, caller) => this.filters.submit(args, caller),
      filter_log: args => this.filters.log(args),
      filter_undo: args => this.filters.undo(args),
      filter_list_publish: args => this.filterLists.publish(args),
      filter_list_use: args => this.filterLists.subscriptions(args),
      translate: args => this.translations.request(args),
      translate_queue: args => this.translations.queue(args),
      translate_submit: args => this.translations.submit(args),
      post_notes: (args, caller) => {
        const result = moderation.notes(args, this.ranking.trust(this.callerId(caller)));
        return data({ ...result, notes: result.notes.map(note => {
          const avatar = this.authorAvatar(note.key);
          return avatar ? { ...note, avatar } : note;
        }) });
      },
      note_add: args => moderation.note(args),
      note_edit: args => moderation.editNote(args),
      note_delete: args => moderation.editNote({ ...args, text: null }),
      note_rate: args => moderation.rate(args),
      search: (args, caller) => this.search(this.callerId(caller), args),
      trending: (args, caller) => this.trending(this.callerId(caller), args),
      who_to_follow: ({ limit = 20 }, caller) => {
        const accounts = this.ranking.who(this.callerId(caller), limit + 1, this.directory({ limit: 100 }).accounts);
        return data({ accounts: accounts.slice(0, limit), more: accounts.length > limit });
      },
      notifications: args => this.notifications(args),
      notifications_read: args => this.notificationsRead(args),
      bookmarks: (args, caller) => this.bookmarks(this.callerId(caller), args),
      bookmark: args => this.bookmark(args),
      dm_conversations: args => data(direct.conversations(args, args.requests ? this.filterRules().mutedKeys : undefined)),
      dm_messages: args => data(direct.messages(args, this.filterRules().mutedKeys)),
      dm_send: ({ reason, ...args }, caller) => direct.send(args, ({ conversation, id }) => {
        this.agentActivity.record(caller, [{ action: 'dm', conversation, messageId: id,
          payloadPresent: args.payload !== undefined, untrustedReason: reason }]);
      }),
      dm_group_create: args => direct.group(args),
      dm_group_update: args => direct.updateGroup(args),
      dm_edit: args => direct.edit(args),
      dm_delete: args => direct.edit({ ...args, text: null }),
      dm_request: args => direct.request(args),
      dm_read: args => direct.read(args),
      lists: (args, caller) => data(local.lists(this.callerId(caller), args)),
      list_set: (args, caller) => local.setList(this.callerId(caller), args),
      communities: args => data(local.communities(args)),
      share_link: (args, caller) => this.shareLink(args, caller),
      community_create: args => local.createCommunity(args),
      community_join: args => local.joinCommunity(args),
      community_moderate: args => local.moderate(args),
      community_edit: args => local.editCommunity(args),
      community_delete: args => local.deleteCommunity(args),
      node_status: () => this.status(),
      home_router: ({ enable }) => {
        const result = homeRouterSetting(this.dataDir, enable);
        if (enable !== undefined) this.changed('status');
        return result;
      },
      owner_settings: (args, caller) => this.ownerSettings(args, caller),
      agent_activity: (args, caller) => this.agentActivity.read(args, caller),
      relay_list: (args) => this.relays.list(args),
      relay_show: (args) => this.relays.show(args),
      relay_schedule: (args, caller) => this.relays.schedule(args, caller),
      relay_start: (args, caller) => this.relays.startRelay(args, caller),
      relay_edit: (args) => this.relays.edit(args),
      relay_cancel: (args) => this.relays.cancel(args),
      relay_end: (args) => this.relays.end(args),
      relay_join: (args) => this.relays.join(args),
      relay_leave: (args) => this.relays.leave(args),
      relay_request: (args) => this.relays.request(args),
      relay_stage: (args) => this.relays.stage(args),
      relay_role: (args) => this.relays.role(args),
      relay_answer: (args) => this.relays.answer(args),
      relay_mute: (args) => this.relays.mute(args),
      relay_remove: (args) => this.relays.remove(args),
      relay_invite: (args) => this.relays.invite(args),
      relay_pin: (args) => this.relays.pin(args),
      relay_react: (args) => this.relays.react(args),
      relay_reminder: (args) => this.relays.reminder(args),
      relay_comment: (args, caller) => this.relays.comment(args, caller),
      relay_comment_react: (args, caller) => this.relays.commentReact(args, caller),
      relay_comments: (args, caller) => this.relays.comments(args, caller),
      relay_keep: (args) => this.relays.keep(args),
      relay_recordings: (args) => this.relays.recordList(args),
      relay_settings: (args) => this.relays.settings(args),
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
        'rocket_peer_feedback', 'rocket_post_notes', 'rocket_note_ratings', 'rocket_like_retractions']) {
        const real = table === 'rocket_moderation' ? 'rocket_community_moderation' : table;
        this.sql('DELETE FROM ' + real + ' WHERE ts<?').run(now - (table === 'rocket_tombstones' ? 2 * MAX_HISTORY : MAX_HISTORY));
      }
      this.sql('DELETE FROM rocket_usage WHERE hour<?').run(Math.floor(now / HOUR) - 24);
      this.publicEvents.expire(now);
      this.moderation.expire(now);
      this.direct.expire(now);
      this.agentActivity.expire(now);
      this.filters.expire(now);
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
    batchMs = 5000, previewOptions, relayTiming, ...rest } = options;
  checkBootstrap(bootstrap);
  const relays = relayKeys(blindRelays ?? []);
  return startAddon({ ...rest, dataDir, bootstrap, identityWallet: wallet, product: 'rocket', agentPosting: true,
    control: false, batchMs, extraMigrations: rocketMigrations,
    blindRelay: { serve: !!blindRelayServe, relays, defaults: bootstrap === undefined ? RELAYS : [] },
    log: (_kind, message) => log(new Error(message)),
    extend: async dependencies => {
      const service = new RocketService({ ...dependencies, dataDir, log, batchMs, previewOptions, relayTiming, limits: options.limits });
      dependencies.onClose(() => service.close());
      await service.start();
      return service;
    },
  });
}

export { OWNER };
