import { account } from '../packages/social-addon/src/tools.js';
import { FILTER_CATEGORY, FILTER_LIST_ACCOUNTS, FILTER_LIST_POSTS } from './filter-lists.js';
import { DAY, digest, iso, refKey, requireThat, short, UNTRUSTED } from './shared.js';

export const FILTER_QUEUE_BATCH = 50;
export const FILTER_VERDICT_BATCH = 20;
export const FILTER_CUSTOM_CATEGORIES = 12;
export const FILTER_BUILTINS = Object.freeze([
  { id: 'spam-scams', label: 'Spam and scams' },
  { id: 'bots-noise', label: 'Bots and automated noise' },
  { id: 'nsfw', label: 'NSFW' },
  { id: 'politics', label: 'Politics' },
  { id: 'rage-harassment', label: 'Rage-bait and harassment' },
  { id: 'crypto-shilling', label: 'Crypto shilling' },
]);
export const FILTER_CATEGORY_COUNT = FILTER_BUILTINS.length + FILTER_CUSTOM_CATEGORIES;
const builtinIds = new Set(FILTER_BUILTINS.map(({ id }) => id));
const categoryId = new RegExp(FILTER_CATEGORY, 'u');
const QUEUE_AGE = 7 * DAY;
const QUEUE_DEPTH = 200;
const SCAN_LIMIT = 400;
const ISSUED_LIMIT = 1000;
const ISSUED_AGE = 15 * 60_000;
const LOG_LIMIT = 10_000;
const LOG_AGE = 30 * DAY;
const actions = ['keep', 'mute_account', 'block_account'];
const defaultSettings = { enabled: false, categories: [], customCategories: [] };
const defaultEffects = () => ({ hiddenPosts: new Set(), mutedKeys: new Set(), blockedKeys: new Set() });
const unseen = (source, scope) => `NOT EXISTS(SELECT 1 FROM rocket_filter_verdicts v
  WHERE v.source='${source}' AND v.scope=${scope} AND v.id=p.id)`;
const visible = `p.key NOT IN (?,?) AND NOT EXISTS(SELECT 1 FROM rocket_blocks b WHERE b.key=p.key)
  AND p.key NOT IN (SELECT value FROM json_each(?))`;
const itemId = ({ source, scope, id }) => digest(JSON.stringify([source, scope, id]));

function logView(row) {
  const { sequence, item, source, scope, id, key, action, category, reason, caller, ts, undone_at } = row;
  return { id: sequence, item, source, key, action, category, untrustedReason: reason, caller, at: iso(ts),
    ...(source === 'post' && { post: { key, id } }), ...(source === 'notification' && { notificationId: id }),
    ...(source === 'dm_request' && { conversation: scope, messageId: id }),
    undoneAt: undone_at === null ? null : iso(undone_at) };
}

export class AgentFilters {
  #settings;
  #effects;
  #issued = new Map();

  constructor({ sql, transaction, me, social, now, changed, post, direct, visibilityRules, filtered }) {
    Object.assign(this, { sql, transaction, me, social, now, changed, post, direct, visibilityRules, filtered });
  }

  #readSetting(name) {
    const row = this.sql('SELECT value FROM rocket_settings WHERE name=?').get(name);
    return row && JSON.parse(row.value);
  }

  #writeSetting(name, value) {
    this.sql('INSERT INTO rocket_settings VALUES(?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value')
      .run(name, JSON.stringify(value));
  }

  settings({ set } = {}) {
    this.#settings ??= this.#readSetting('filtering') ?? defaultSettings;
    if (set) {
      const next = { ...this.#settings, ...set };
      next.customCategories = next.customCategories.map(({ id, description }) => ({ id, description: description.trim() }));
      const valid = new Set(builtinIds);
      for (const { id, description } of next.customCategories) {
        requireThat(categoryId.test(id) && !valid.has(id) && short(description, 240), 'invalid_argument',
          'Custom categories need distinct ids and descriptions');
        valid.add(id);
      }
      requireThat(new Set(next.categories).size === next.categories.length && next.categories.every(id => valid.has(id)),
        'invalid_argument', 'Choose distinct built-in or custom categories');
      if (JSON.stringify(this.#settings) !== JSON.stringify(next)) {
        this.#writeSetting('filtering', next);
        this.#settings = next;
        this.#issued.clear();
        this.#invalidate();
      }
    }
    return { ...this.#settings, builtins: FILTER_BUILTINS };
  }

  effects() {
    if (this.#effects) return this.#effects;
    const { enabled, categories } = this.settings();
    const effects = defaultEffects();
    if (enabled && categories.length) {
      const rows = this.sql(`SELECT action,key,id FROM rocket_filter_verdicts WHERE undone_at IS NULL AND action<>'keep'
        AND category IN (SELECT value FROM json_each(?))`).all(JSON.stringify(categories));
      for (const row of rows) {
        if (row.action === 'hide_post') effects.hiddenPosts.add(refKey(row));
        if (row.action === 'mute_account') effects.mutedKeys.add(row.key);
        if (row.action === 'block_account') effects.blockedKeys.add(row.key);
      }
    }
    return this.#effects = effects;
  }

  #invalidate() {
    this.#effects = undefined;
    this.changed('filtering', 'settings', 'status', 'feed', 'profiles', 'directory', 'dm', 'notifications');
  }

  #candidates(rules) {
    const since = this.now() - QUEUE_AGE;
    const hidden = JSON.stringify([...new Set([...rules.mutedKeys, ...this.effects().blockedKeys])]);
    return [
      ...this.sql(`SELECT 'post' AS source,p.key AS scope,p.key,p.id,p.ts FROM social_unmuted_posts p
        WHERE p.ts>=? AND ${visible} AND p.t IN ('post','repost','reply') AND ${unseen('post', 'p.key')}
        AND NOT EXISTS(SELECT 1 FROM rocket_tombstones t WHERE t.key=p.key AND t.id=p.id)
        ORDER BY p.ts DESC,p.id DESC,p.key DESC LIMIT ?`).all(since, this.me, this.social.rootKey, hidden, SCAN_LIMIT),
      ...this.sql(`SELECT 'post' AS source,p.key AS scope,p.key,p.id,p.ts FROM rocket_extra_posts p
        JOIN rocket_communities c ON c.id=substr(p.channel,7) AND c.joined=1 WHERE p.ts>=? AND ${visible}
        AND ${unseen('post', 'p.key')} ORDER BY p.ts DESC,p.id DESC,p.key DESC LIMIT ?`)
        .all(since, this.me, this.social.rootKey, hidden, SCAN_LIMIT),
      ...this.sql(`SELECT 'notification' AS source,p.key AS scope,p.key,p.id,p.ts
        FROM rocket_notifications p WHERE p.ts>=? AND ${visible} AND p.conversation IS NULL AND p.post_key IS NOT p.key
        AND ${unseen('notification', 'p.key')} ORDER BY p.ts DESC,p.id DESC LIMIT ?`)
        .all(since, this.me, this.social.rootKey, hidden, SCAN_LIMIT),
      ...this.sql(`SELECT 'dm_request' AS source,p.conversation AS scope,p.key,p.id,p.ts FROM rocket_dm_messages p
        JOIN rocket_dm_conversations c ON c.id=p.conversation WHERE c.request=1 AND c.rejected=0 AND p.deleted=0
        AND p.ts>=? AND ${visible} AND ${unseen('dm_request', 'p.conversation')}
        ORDER BY p.ts DESC,p.id DESC,p.conversation DESC LIMIT ?`).all(since, this.me, this.social.rootKey, hidden, SCAN_LIMIT),
    ].sort((a, b) => b.ts - a.ts || b.id.localeCompare(a.id) || b.scope.localeCompare(a.scope));
  }

  #item(row, rules) {
    if (row.ts < this.now() - QUEUE_AGE || rules.mutedKeys.has(row.key) || this.effects().blockedKeys.has(row.key)) return;
    const common = { item: itemId(row), source: row.source, key: row.key, at: iso(row.ts), actions };
    if (row.source === 'post') {
      const post = this.post(row);
      if (this.filtered(post, rules)) return;
      const { untrustedText, untrustedOriginalText, channel, kind, authorKind } = post;
      return { ...common, actions: [...actions, 'hide_post'], post: { key: row.key, id: row.id },
        channel, kind, authorKind, untrustedText, untrustedOriginalText };
    }
    if (row.source === 'notification') {
      const current = this.sql('SELECT kind,post_key,post_id FROM rocket_notifications WHERE id=?').get(row.id);
      if (!current || this.sql('SELECT 1 FROM rocket_blocks WHERE key=?').get(row.key) ||
          this.sql('SELECT 1 FROM social_hidden WHERE key=?').get(row.key)) return;
      return { ...common, notification: { id: row.id, kind: current.kind,
        ...(current.post_key && { post: { key: current.post_key, id: current.post_id } }) } };
    }
    const message = this.direct.filterRequestMessage(row.scope, row.id, rules);
    if (message) return { ...common, message: { conversation: row.scope, id: row.id }, untrustedText: message.text };
  }

  #pending(settings) {
    if (!settings.enabled || !settings.categories.length) return [];
    const rules = this.visibilityRules();
    const pending = [];
    for (const row of this.#candidates(rules)) {
      const item = this.#item(row, rules);
      if (item) pending.push({ row, item });
      if (pending.length === QUEUE_DEPTH) break;
    }
    return pending;
  }

  status() {
    const settings = this.settings();
    return { enabled: settings.enabled, queueSize: this.#pending(settings).length, queueCap: QUEUE_DEPTH,
      lastRunAt: this.#readSetting('filtering.lastRun') ?? null };
  }

  queue({ limit = 20 }) {
    const settings = this.settings();
    const pending = this.#pending(settings);
    const now = this.now();
    for (const [id, issued] of this.#issued) if (now - issued.at >= ISSUED_AGE) this.#issued.delete(id);
    const items = pending.slice(0, limit).map(({ row, item }) => {
      this.#issued.delete(item.item);
      this.#issued.set(item.item, { row, at: now, fingerprint: JSON.stringify(item) });
      const author = this.social.profile(row.key);
      return { ...item, author: account(author) ?? { key: row.key } };
    });
    while (this.#issued.size > ISSUED_LIMIT) this.#issued.delete(this.#issued.keys().next().value);
    return { notice: UNTRUSTED, settings, queueSize: pending.length, queueCap: QUEUE_DEPTH, items };
  }

  submit({ verdicts }, caller) {
    const settings = this.settings();
    requireThat(settings.enabled, 'forbidden', 'Agent filtering is off');
    const { categories } = settings;
    requireThat(new Set(verdicts.map(v => v.item)).size === verdicts.length, 'invalid_argument', 'Submit each queue item once per batch');
    const rules = this.visibilityRules();
    const now = this.now();
    const existing = this.sql('SELECT * FROM rocket_filter_verdicts WHERE item=?');
    const prepared = verdicts.map(({ item, action, category, reason }) => {
      reason = reason.trim();
      requireThat(short(reason, 240), 'invalid_argument', 'Enter a short verdict reason');
      const prior = existing.get(item);
      if (prior) {
        requireThat(prior.undone_at === null && prior.action === action && prior.category === category && prior.reason === reason,
          'conflict', 'This item already has a verdict');
        return { prior };
      }
      requireThat(categories.includes(category), 'invalid_argument', 'Choose an enabled filter category');
      const issued = this.#issued.get(item);
      requireThat(issued && now - issued.at < ISSUED_AGE, 'conflict', 'Fetch the queue again before submitting this verdict');
      const current = this.#item(issued.row, rules);
      requireThat(current && JSON.stringify(current) === issued.fingerprint, 'conflict', 'The item changed; fetch the queue again');
      requireThat(current.actions.includes(action), 'invalid_argument', 'This verdict does not apply to the queue item');
      return { item, action, category, reason, row: issued.row };
    });
    const added = prepared.filter(entry => !entry.prior).length;
    const items = this.transaction(() => {
      requireThat(!added || this.sql('SELECT count(*) AS n FROM rocket_filter_verdicts').get().n + added <= LOG_LIMIT,
        'rate_limited', 'Local filter verdict log is full');
      const insert = this.sql(`INSERT INTO rocket_filter_verdicts(item,source,scope,id,key,action,category,reason,caller,ts)
        VALUES(?,?,?,?,?,?,?,?,?,?) RETURNING *`);
      const items = prepared.map(({ prior, item, action, category, reason, row }) => logView(prior ??
        insert.get(item, row.source, row.scope, row.id, row.key, action, category, reason, caller.kind + '/' + caller.id, now)));
      if (added) this.#writeSetting('filtering.lastRun', iso(now));
      return items;
    });
    for (const { item } of items) this.#issued.delete(item);
    if (added) this.#invalidate();
    return { items };
  }

  log({ before = Number.MAX_SAFE_INTEGER, limit = 20 }) {
    const rows = this.sql('SELECT * FROM rocket_filter_verdicts WHERE sequence<? ORDER BY sequence DESC LIMIT ?').all(before, limit + 1);
    const more = rows.length > limit;
    if (more) rows.pop();
    return { notice: UNTRUSTED, items: rows.map(logView), ...(more && { next: { before: rows.at(-1).sequence } }) };
  }

  undo({ id }) {
    const row = this.sql(`UPDATE rocket_filter_verdicts SET undone_at=coalesce(undone_at,?) WHERE sequence=? RETURNING *`)
      .get(this.now(), id);
    requireThat(row, 'not_found', 'Unknown filter verdict');
    this.#invalidate();
    return { verdict: logView(row) };
  }

  exportVerdicts(category) {
    const accounts = this.sql(`SELECT key,max(sequence) AS recent FROM rocket_filter_verdicts WHERE source='post'
      AND category=? AND undone_at IS NULL AND action IN ('mute_account','block_account') GROUP BY key
      ORDER BY recent DESC LIMIT ?`).all(category, FILTER_LIST_ACCOUNTS + 1).map(row => row.key);
    const posts = this.sql(`SELECT key,id FROM rocket_filter_verdicts WHERE source='post' AND category=? AND undone_at IS NULL
      AND action='hide_post' ORDER BY sequence DESC LIMIT ?`).all(category, FILTER_LIST_POSTS + 1).map(row => ({ ...row }));
    return { accounts, posts };
  }

  expire(now) {
    this.sql(`DELETE FROM rocket_filter_verdicts WHERE action='keep' AND ts<? OR undone_at<?`)
      .run(now - LOG_AGE, now - LOG_AGE);
  }
}
