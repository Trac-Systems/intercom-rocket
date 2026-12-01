import { digest, HOUR, key, refKey, requireThat, short } from './shared.js';
import { isRef } from '../packages/social/src/validate.js';

export const FILTER_LIST_ACCOUNTS = 20;
export const FILTER_LIST_POSTS = 4;
export const FILTER_LIST_KEYWORDS = 4;
export const FILTER_LIST_KEYWORD_LENGTH = 40;
export const FILTER_LIST_NAME = 53;
const MAX_SUBSCRIPTIONS = 20;
const UPDATES_PER_HOUR = 6;
const prefix = 'rocket-filter-v1.';
const categoryPattern = '[a-z0-9][a-z0-9-]{0,31}';
export const FILTER_CATEGORY = '^' + categoryPattern + '$';
const listId = new RegExp('^rocket-filter-v1\\.(' + categoryPattern + ')\\.[a-f0-9-]{36}$', 'u');
const marker = / \[([a-f0-9]{24})\]$/u;

export const filterListId = (category, uuid) => prefix + category + '.' + uuid;
export const filterListCategory = id => listId.exec(id)?.[1];
export const normalizeFilterText = text => text.normalize('NFKC').toLowerCase().trim();
const detailDigest = (id, posts, keywords) => digest(JSON.stringify([id, posts, keywords])).slice(0, 24);

export function filterDetailsValid({ list, posts, keywords }) {
  return typeof list === 'string' && !!filterListCategory(list) &&
    Array.isArray(posts) && posts.length <= FILTER_LIST_POSTS && posts.every(isRef) &&
    new Set(posts.map(refKey)).size === posts.length && Array.isArray(keywords) &&
    keywords.length <= FILTER_LIST_KEYWORDS && keywords.every(word => short(word, FILTER_LIST_KEYWORD_LENGTH) &&
      word === normalizeFilterText(word)) && new Set(keywords).size === keywords.length &&
    posts.length + keywords.length > 0 && Buffer.byteLength(JSON.stringify({ list, posts, keywords })) <= 1500;
}

// The v1 list remains valid for 0.1.7. The name suffix commits to optional signed details.
export function filterListParts(name, list, posts, keywords) {
  requireThat(!marker.test(name), 'invalid_argument', 'Choose a name without a filter details suffix');
  if (!posts.length && !keywords.length) return { name };
  const details = { kind: 'filter_list_details', list, posts, keywords };
  requireThat(filterDetailsValid(details), 'invalid_argument', 'Invalid or oversized filter list details');
  return { name: name + ' [' + detailDigest(list, posts, keywords) + ']', details };
}

export function receiveFilterDetails(sql, { from, id, message: { list, posts, keywords } }) {
  sql('INSERT OR IGNORE INTO rocket_filter_list_details VALUES(?,?,?,?,?)')
    .run(from, detailDigest(list, posts, keywords), id, JSON.stringify(posts), JSON.stringify(keywords));
}

// Keep the signed content already received for opted-in lists when the network cache ages out.
export function preserveFilterDetails(sql, window) {
  sql(`UPDATE rocket_filter_list_subscriptions AS s SET digest=d.digest,posts=d.posts,keywords=d.keywords
    FROM rocket_lists l JOIN rocket_filter_list_details d ON d.key=l.key AND substr(l.name,-25,24)=d.digest
    JOIN rocket_extensions e ON e.key=d.key AND e.id=d.event
    WHERE l.key=s.key AND l.id=s.id AND l.purpose='mute' AND l.removed=0 AND e.receipt_window=?`).run(window);
}

export function filterListView(sql, row) {
  const category = row.purpose === 'mute' && filterListCategory(row.id);
  if (!category) return {};
  const match = marker.exec(row.name);
  const details = match && sql(`SELECT posts,keywords FROM rocket_filter_list_details WHERE key=? AND digest=?
    UNION ALL SELECT posts,keywords FROM rocket_filter_list_subscriptions WHERE key=? AND id=? AND digest=? LIMIT 1`)
    .get(row.key, match[1], row.key, row.id, match[1]);
  // Recheck the list binding even when a publisher copies another list's marker.
  const posts = details ? JSON.parse(details.posts) : [];
  const keywords = details ? JSON.parse(details.keywords) : [];
  const ready = !match || !!details && detailDigest(row.id, posts, keywords) === match[1];
  return { category, untrustedName: match ? row.name.slice(0, match.index) : row.name,
    posts: ready ? posts : [], untrustedKeywords: ready ? keywords : [], detailsPending: !ready };
}

export class FilterLists {
  constructor({ sql, publicEvents, now, changed, me, root, blocked, filters }) {
    Object.assign(this, { sql, publicEvents, now, changed, me, root, blocked, filters });
  }

  publish({ category, name, accounts, posts, keywords, id, remove = false, fromVerdicts = false }) {
    const prior = id && this.publicEvents.localListRow('owner/owner', id);
    requireThat(!id || prior?.purpose === 'mute' && filterListCategory(id) === category,
      'not_found', 'Unknown owned filter list in this category');
    requireThat(!remove || id, 'invalid_argument', 'Choose a list to withdraw');
    requireThat(!remove || name === undefined && accounts === undefined && posts === undefined && keywords === undefined && !fromVerdicts,
      'invalid_argument', 'Withdraw or publish a list in a single call');
    const view = prior && this.publicEvents.listView(prior);
    // For ordinary edits, omitted fields retain the previous list contents.
    name ??= view?.untrustedName;
    accounts ??= fromVerdicts ? [] : view?.members ?? [];
    posts ??= fromVerdicts ? [] : view?.posts ?? [];
    keywords = (keywords ?? (fromVerdicts ? [] : view?.untrustedKeywords ?? [])).map(normalizeFilterText);
    requireThat(remove || short(name, FILTER_LIST_NAME), 'invalid_argument', 'Choose a filter list name');
    requireThat(new Set(accounts).size === accounts.length && accounts.every(key) &&
      new Set(posts.map(refKey)).size === posts.length && new Set(keywords).size === keywords.length &&
      keywords.every(word => short(word, FILTER_LIST_KEYWORD_LENGTH)), 'invalid_argument', 'Use distinct accounts, posts and keywords');
    let truncated = false;
    if (fromVerdicts) {
      const entries = this.filters.exportVerdicts(category);
      const combinedAccounts = [...new Set([...accounts, ...entries.accounts])];
      const combinedPosts = [...new Map([...posts, ...entries.posts].map(post => [refKey(post), post])).values()];
      truncated = combinedAccounts.length > FILTER_LIST_ACCOUNTS || combinedPosts.length > FILTER_LIST_POSTS;
      accounts = combinedAccounts.slice(0, FILTER_LIST_ACCOUNTS);
      posts = combinedPosts.slice(0, FILTER_LIST_POSTS);
    }
    requireThat(remove || accounts.length + posts.length + keywords.length > 0, 'invalid_argument', 'Add at least one filter to publish');
    const now = this.now();
    requireThat(!prior || now > prior.ts, 'rate_limited', 'Retry this list update in the next clock tick');
    const hour = Math.floor(now / HOUR);
    const admission = this.sql(`INSERT INTO rocket_usage VALUES('owner/owner','filter-list',?,1) ON CONFLICT(caller,kind)
      DO UPDATE SET n=CASE WHEN hour=excluded.hour THEN n+1 ELSE 1 END,hour=excluded.hour
      WHERE hour<>excluded.hour OR n<? RETURNING n`).get(hour, UPDATES_PER_HOUR);
    requireThat(admission, 'rate_limited', 'Filter list publishing rate reached');
    const result = this.publicEvents.setList('owner/owner', { id, name, members: accounts, publish: true, remove, purpose: 'mute' },
      { category, posts, keywords });
    return { ...result, ...(fromVerdicts && { truncated }) };
  }

  subscriptions({ key, id, category, remove = false }) {
    if (key || id || category || remove) {
      requireThat(key && id && category && filterListCategory(id) === category,
        'invalid_argument', 'Choose a publisher, list id and its category');
      if (remove) this.sql('DELETE FROM rocket_filter_list_subscriptions WHERE key=? AND id=?').run(key, id);
      else {
        const row = this.publicEvents.listRow(key, id);
        requireThat(row?.purpose === 'mute' && this.visiblePublisher(key), 'not_found', 'Unknown published filter list');
        const existing = this.sql('SELECT 1 FROM rocket_filter_list_subscriptions WHERE key=? AND id=?').get(key, id);
        requireThat(existing || !this.sql('SELECT 1 FROM rocket_filter_list_subscriptions LIMIT 1 OFFSET ?').get(MAX_SUBSCRIPTIONS - 1),
          'rate_limited', 'Filter list subscription limit reached');
        this.sql('INSERT OR IGNORE INTO rocket_filter_list_subscriptions(key,id,category) VALUES(?,?,?)').run(key, id, category);
      }
      this.changed('lists', 'feed', 'notifications', 'dm', 'status');
    }
    const lists = this.sql('SELECT * FROM rocket_filter_list_subscriptions ORDER BY category,key,id').all().map(row => {
      const published = this.publicEvents.listRow(row.key, row.id);
      return { key: row.key, id: row.id, category: row.category,
        ...(published?.purpose === 'mute' && this.visiblePublisher(row.key) ? this.publicEvents.listView(published) : { unavailable: true }) };
    });
    return { lists };
  }

  visiblePublisher(key) {
    return !this.blocked(key) && !this.sql('SELECT 1 FROM social_hidden WHERE key=?').get(key);
  }

  rules() {
    const mutedKeys = new Set();
    const hiddenPosts = new Set();
    const words = new Set();
    const rows = this.sql(`SELECT l.* FROM rocket_filter_list_subscriptions s JOIN rocket_lists l USING(key,id)
      WHERE l.purpose='mute' AND l.removed=0`).all();
    for (const row of rows) {
      if (!this.visiblePublisher(row.key)) continue;
      const { posts, untrustedKeywords } = filterListView(this.sql, row);
      for (const key of JSON.parse(row.members)) if (key !== this.me && key !== this.root) mutedKeys.add(key);
      for (const post of posts) if (post.key !== this.me && post.key !== this.root) hiddenPosts.add(refKey(post));
      for (const word of untrustedKeywords) words.add(word);
    }
    return { mutedKeys, hiddenPosts, words };
  }
}
