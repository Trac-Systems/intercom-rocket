import { randomUUID } from 'node:crypto';
import { position, postPosition, readPage } from './pagination.js';
import { nearPostText } from '../packages/social/src/storage.js';
import { extractText, firstHttpUrl, isLinkCard, isRef, isText, linkCardUrl, textProblem } from '../packages/social/src/validate.js';
import { COMMUNITY, PUBLIC } from './network.js';
import { filterDetailsValid, filterListCategory, filterListId, filterListParts, filterListView, preserveFilterDetails,
  receiveFilterDetails } from './filter-lists.js';
import { hasRoom, requireCallerRoom, requireRoom } from './storage-limits.js';
import { DAY, EDIT_WINDOW, authorKind, digest, fields, id, iso, keys, newerRevision, nextRevision, requireThat,
  revisionValid, short, time } from './shared.js';

const kinds = {
  edit: ['id', 'text', 'originalAt'], delete: ['id'], pin: ['id'], poll: ['post', 'options', 'closesAt'],
  vote: ['post', 'option'], list: ['id', 'name', 'members', 'remove', 'purpose'],
  filter_list_details: ['list', 'posts', 'keywords'],
  community: ['id', 'nonce', 'name', 'description', 'moderators'],
  community_state: ['id', 'nonce', 'closed', 'deleted', 'revision'],
  community_post: ['text', 'quote', 'parent', 'authorKind'], community_moderation: ['post', 'hidden'],
  community_reaction: ['post', 'reaction', 'active', 'revision'], follow_state: ['key', 'following', 'source'],
  feedback: ['key', 'id', 'active', 'revision'], note: ['post', 'text'], note_rate: ['note', 'helpful', 'revision'],
  note_change: ['id', 'text', 'revision'], note_rate_version: ['note', 'helpful', 'version', 'revision'],
  unlike: ['post', 'event', 'through'], post_card: ['post', 'card'],
};
const cap = 30 * DAY;
const RECEIPT_WINDOW = 300_000;
const OWN_EXTENSION_ROWS = 12_000;
const OWN_EXTENSION_BYTES = 32 * 1024 * 1024;
const PEER_COMMUNITIES = 5000;
const OWN_COMMUNITIES = 512;
const PIN_ROWS = 5000;
const PUBLISHED_LISTS = 5000;
const LISTS_PER_PUBLISHER = 100;
const OWN_LIST_IDS = 2500;
const COMMUNITY_JOBS = 40;
// Undo markers (row 46/61/64/67/68): never evicted before their time expiry; new ones are refused when a lane is full.
// own = this node's own markers, peer = all other authors, author/scope = one author or community, early = markers
// that arrived before the post, like, note or community they refer to.
export const UNDO_LIMITS = Object.freeze({
  delete: { own: 50_000, peer: 50_000, author: 5000, early: 5000 },
  unlike: { own: 30_000, peer: 50_000, author: 5000, early: 5000 },
  note_change: { own: 5000, peer: 20_000, author: 1000, early: 2000 },
  community_state: { own: OWN_COMMUNITIES, peer: PEER_COMMUNITIES, author: 100, early: 1000 },
  community_moderation: { own: 50_000, peer: 50_000, author: 20_000, early: 5000 },
});
const communityId = (author, nonce) => digest(JSON.stringify(['rocket-community-v1', author, nonce]));
export const optionsValid = options => Array.isArray(options) && options.length >= 2 && options.length <= 4 &&
  options.every(option => short(option, 80)) && options.length === new Set(options.map(text => text.trim().toLowerCase())).size;

function valid(m, event) {
  if (!m || m.t !== 'rocket_event' || m.v !== 1 || typeof m.kind !== 'string' || !Object.hasOwn(kinds, m.kind) ||
    !fields(m, ['t', 'v', 'kind', ...kinds[m.kind]])) return false;
  if (!revisionValid(m.revision, event.ts)) return false;
  switch (m.kind) {
    case 'edit': return id(m.id) && isText(m.text) && time(m.originalAt) &&
      event.ts >= m.originalAt && event.ts - m.originalAt <= EDIT_WINDOW;
    case 'delete': return id(m.id);
    case 'pin': return m.id === null || id(m.id);
    case 'poll': return isRef(m.post) && m.post.key === event.from && optionsValid(m.options) && time(m.closesAt) &&
      m.closesAt > event.ts && m.closesAt <= event.ts + 7 * DAY;
    case 'vote': return isRef(m.post) && Number.isInteger(m.option) && m.option >= 0 && m.option < 4;
    case 'list': return id(m.id) && (m.purpose === undefined || ['feed','mute'].includes(m.purpose)) &&
      (m.remove === true ? m.name === undefined && m.members === undefined :
      m.remove === undefined && short(m.name, 80) && keys(m.members, 20));
    case 'filter_list_details': return filterDetailsValid(m);
    case 'community': return id(m.nonce) && m.id === communityId(event.from, m.nonce) &&
      short(m.name, 80) && (m.description === undefined || short(m.description, 160)) && keys(m.moderators, 12);
    case 'community_state': return id(m.nonce) && m.id === communityId(event.from, m.nonce) && time(m.revision) &&
      typeof m.closed === 'boolean' && (m.deleted === undefined || m.deleted === true && m.closed);
    case 'community_post': return isText(m.text) && (m.authorKind === undefined || authorKind(m.authorKind)) &&
      (m.quote === undefined || isRef(m.quote)) &&
      (m.parent === undefined || isRef(m.parent)) && !(m.parent && m.quote);
    case 'community_moderation': return isRef(m.post) && typeof m.hidden === 'boolean';
    case 'community_reaction': return isRef(m.post) && ['like', 'repost'].includes(m.reaction) &&
      (m.active === undefined || typeof m.active === 'boolean');
    case 'follow_state': return /^[a-f0-9]{64}$/u.test(m.key) && m.key !== event.from &&
      typeof m.following === 'boolean' && (m.source === undefined || id(m.source));
    case 'feedback': return /^[a-f0-9]{64}$/u.test(m.key) && typeof m.active === 'boolean' &&
      m.key !== event.from && (m.id === undefined || id(m.id));
    case 'note': return isRef(m.post) && isText(m.text);
    case 'note_change': return id(m.id) && time(m.revision) && (m.text === null || isText(m.text));
    case 'note_rate_version':
      if (!id(m.version)) return false;
      // Same authorship and rating bounds as the unversioned rating.
    case 'note_rate': return isRef(m.note) && m.note.key !== event.from && (typeof m.helpful === 'boolean' || m.helpful === null);
    case 'unlike': return isRef(m.post) && (m.event === null || id(m.event)) && time(m.through) && m.through <= event.ts + 300_000;
    case 'post_card': return isRef(m.post) && m.post.key === event.from && isLinkCard(m.card);
  }
}

const newer = (table, incoming = 'excluded') =>
  '(' + incoming + '.ts,' + incoming + '.event)>(' + table + '.ts,' + table + '.event)';

function closedAt(community, ts, includeClosingTick = false) {
  // Keep history already visible in the closing millisecond. New arrivals in that tick follow the closure.
  const bound = `ts<=${ts}` + (includeClosingTick ? '' : ` AND (ts<${ts} OR closed=0)`);
  return `coalesce(
    (SELECT closed FROM rocket_community_state WHERE id=${community} AND ${bound}),
    (SELECT closed FROM rocket_community_transitions WHERE id=${community} AND ${bound}
      ORDER BY ts DESC,revision DESC,event DESC LIMIT 1),0)`;
}

export class PublicEvents {
  #subscriptions = Promise.resolve();
  #reservedOwnRows = 0;
  #reservedOwnBytes = 0;

  constructor({ social, sql, transaction, now, blocked, receiveBlocked = blocked, notify, changed, rowLimit, byteLimit, onCommit, log }) {
    Object.assign(this, { social, sql, transaction, now, blocked, receiveBlocked, notify, changed, rowLimit, byteLimit, onCommit, log });
    this.me = social.publicKey;
  }

  receive(channel, envelope) {
    const { from, message: m, ts, id: event } = envelope;
    if (!valid(m, envelope) || this.receiveBlocked(from)) return;
    const isCommunity = channel.startsWith(COMMUNITY);
    const onlyCommunity = ['community_post', 'community_moderation', 'community_reaction'].includes(m.kind);
    if (onlyCommunity && !isCommunity || isCommunity && !onlyCommunity && !['edit', 'delete', 'post_card'].includes(m.kind)) return;
    const community = isCommunity && this.communityRow(channel.slice(COMMUNITY.length));
    if (isCommunity && (!community || !community.joined)) return;
    if (m.kind === 'community_post' &&
      this.sql(`SELECT ${closedAt(':community', ':postedAt', true)} AS closed`)
        .get({ ':community': community.id, ':postedAt': ts }).closed) return;
    if (m.kind === 'community_moderation' && community.key !== from && !JSON.parse(community.moderators).includes(from)) return;
    if (m.kind === 'edit') {
      const originalAt = this.originalTime({ key: from, id: m.id });
      if (originalAt !== undefined && originalAt !== m.originalAt) return;
    }
    if (m.kind === 'vote') {
      const poll = this.sql('SELECT ts,closes,options FROM rocket_polls WHERE key=? AND id=?').get(m.post.key, m.post.id);
      if (poll && (ts < poll.ts || ts > poll.closes || m.option >= JSON.parse(poll.options).length)) return;
    }
    if (!this.#stateRoom(m, from, community?.id)) return;
    const text = JSON.stringify(envelope);
    if (from === this.me && !this.#ownEnvelopeRoom(Buffer.byteLength(text))) return;
    let window = null;
    if (from !== this.me) {
      if (this.sql('SELECT 1 FROM rocket_extensions WHERE key=? AND id=?').get(from, event)) return;
      window = Math.floor(this.now() / RECEIPT_WINDOW);
      if (!this.#reserve(window, 128 + Buffer.byteLength(text))) return;
    }
    if (!this.sql('INSERT OR IGNORE INTO rocket_extensions(key,id,ts,channel,envelope,receipt_window) VALUES(?,?,?,?,?,?)')
      .run(from, event, ts, channel, text, window).changes) return;
    switch (m.kind) {
      case 'post_card':
        this.sql(`INSERT INTO rocket_post_cards VALUES(?,?,?,?,?,?,?) ON CONFLICT(key,id,channel)
          DO UPDATE SET event=excluded.event,ts=excluded.ts,card=excluded.card,image=excluded.image
          WHERE ${newer('rocket_post_cards')}`)
          .run(from, m.post.id, channel, event, ts, JSON.stringify(m.card), m.card.image ?? null);
        this.changed('feed');
        return;
      case 'edit': {
        if (!this.sql(`INSERT INTO rocket_edits VALUES(?,?,?,?,?) ON CONFLICT(key,id)
          DO UPDATE SET text=excluded.text,ts=excluded.ts,event=excluded.event WHERE ${newer('rocket_edits')}`)
          .run(from, m.id, m.text, ts, event).changes) break;
        this.indexEdit({ key: from, id: m.id });
        break;
      }
      case 'delete':
        this.sql('INSERT OR IGNORE INTO rocket_tombstones(key,id,ts,early) VALUES(?,?,?,?)')
          .run(from, m.id, ts, +!this.#undoTarget(m, from));
        this.sql("DELETE FROM posts WHERE key=? AND id=? AND t='repost'").run(from, m.id);
        if (from === this.me) this.sql('DELETE FROM social_outbox WHERE slot IN (?,?)').run('post/' + m.id, 'share/' + m.id);
        break;
      case 'unlike':
        this.sql(`INSERT INTO rocket_like_retractions(author,key,id,event,through,ts,early) VALUES(?,?,?,?,?,?,?) ON CONFLICT(author,key,id)
          DO UPDATE SET event=excluded.event,through=excluded.through,ts=excluded.ts
          WHERE (excluded.through,excluded.event)>(rocket_like_retractions.through,rocket_like_retractions.event)`)
          .run(from, m.post.key, m.post.id, m.event ?? '', m.through, ts, +!this.#undoTarget(m, from));
        this.sql(`DELETE FROM likes WHERE key=? AND target_key=? AND target_id=?
          AND (ts<? OR ts=? AND (? IS NULL OR event=?))`)
          .run(from, m.post.key, m.post.id, m.through, m.through, m.event, m.event);
        break;
      case 'pin':
        this.sql(`INSERT INTO rocket_pins VALUES(?,?,?,?) ON CONFLICT(key)
          DO UPDATE SET id=excluded.id,ts=excluded.ts,event=excluded.event WHERE ${newer('rocket_pins')}`)
          .run(from, m.id, ts, event);
        break;
      case 'poll':
        this.sql('INSERT OR IGNORE INTO rocket_polls VALUES(?,?,?,?,?,?)').run(from, m.post.id, JSON.stringify(m.options), m.closesAt, event, ts);
        break;
      case 'vote':
        this.sql(`INSERT INTO rocket_votes VALUES(?,?,?,?,?,?) ON CONFLICT(key,id,voter)
          DO UPDATE SET option=excluded.option,ts=excluded.ts,event=excluded.event WHERE ${newer('rocket_votes')}`)
          .run(m.post.key, m.post.id, from, m.option, ts, event);
        break;
      case 'list':
        this.sql(`INSERT INTO rocket_lists VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(key,id)
          DO UPDATE SET name=excluded.name,members=excluded.members,published=1,removed=excluded.removed,
          ts=excluded.ts,event=excluded.event,purpose=excluded.purpose WHERE ${newer('rocket_lists')}`)
          .run(from, m.id, m.name ?? '', JSON.stringify(m.members ?? []), 1, +!!m.remove, ts, event, m.purpose ?? 'feed');
        if (filterListCategory(m.id)) this.changed('lists', 'feed', 'notifications', 'dm', 'status');
        else this.changed('lists', 'feed');
        return;
      case 'filter_list_details':
        receiveFilterDetails(this.sql, envelope);
        this.changed('lists', 'feed', 'notifications', 'dm', 'status');
        return;
      case 'community':
        this.sql(`INSERT INTO rocket_communities(id,key,name,description,moderators,ts,event) VALUES(?,?,?,?,?,?,?) ON CONFLICT(id)
          DO UPDATE SET name=excluded.name,description=excluded.description,moderators=excluded.moderators,
          ts=excluded.ts,event=excluded.event WHERE ${newer('rocket_communities')}`)
          .run(m.id, from, m.name, m.description ?? null, JSON.stringify(m.moderators), ts, event);
        if (from !== this.me) this.sql(`DELETE FROM rocket_communities WHERE id IN (
          SELECT id FROM rocket_communities WHERE key<>? ORDER BY joined DESC,ts DESC,id DESC LIMIT -1 OFFSET ?
        )`).run(this.me, PEER_COMMUNITIES);
        this.changed('communities');
        return;
      case 'community_state': {
        this.sql('INSERT INTO rocket_community_transitions VALUES(?,?,?,?,?,?)')
          .run(from, event, m.id, ts, m.revision, +m.closed);
        const state = this.sql(`INSERT INTO rocket_community_state(id,key,closed,deleted,ts,event,revision,early)
          VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id)
          DO UPDATE SET closed=excluded.closed,deleted=excluded.deleted,ts=excluded.ts,event=excluded.event,revision=excluded.revision
          WHERE (excluded.deleted,excluded.revision,excluded.ts,excluded.event)>
            (rocket_community_state.deleted,rocket_community_state.revision,rocket_community_state.ts,rocket_community_state.event)`)
          .run(m.id, from, +m.closed, +!!m.deleted, ts, event, m.revision, +!this.#undoTarget(m, from));
        if (m.deleted && state.changes) this.onCommit(() => this.#syncDeletedCommunities());
        this.changed('communities', 'feed');
        return;
      }
      case 'community_post':
        this.sql('INSERT INTO rocket_extra_posts VALUES(?,?,?,?,?,?,?)')
          .run(from, event, channel, m.text, ts, m.parent?.key ?? null, m.parent?.id ?? null);
        this.indexEdit({ key: from, id: event });
        break;
      case 'community_reaction':
        if (this.sql(`INSERT INTO rocket_community_reactions(community,key,id,author,kind,ts,active,event,revision)
          VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(community,key,id,author,kind) DO UPDATE SET
          ts=excluded.ts,active=excluded.active,event=excluded.event,revision=excluded.revision
          WHERE ${newerRevision('rocket_community_reactions')}`)
          .run(community.id, m.post.key, m.post.id, from, m.reaction, ts, +(m.active !== false), event, m.revision ?? null).changes &&
          m.active !== false && m.post.key === this.me) {
          this.notify({ id: from + '/' + event, kind: m.reaction, key: from, ts, post: m.post });
        }
        break;
      case 'follow_state':
        this.followEdge({ author: from, target: m.key, ts, id: m.source ?? event, following: m.following });
        break;
      case 'feedback':
      case 'note':
      case 'note_change':
      case 'note_rate':
      case 'note_rate_version':
        this.moderation.receive(envelope);
        break;
      case 'community_moderation':
        this.sql(`INSERT INTO rocket_community_moderation(community,key,id,hidden,ts,event,early) VALUES(?,?,?,?,?,?,?)
          ON CONFLICT(community,key,id)
          DO UPDATE SET hidden=excluded.hidden,ts=excluded.ts,event=excluded.event WHERE ${newer('rocket_community_moderation')}`)
          .run(community.id, m.post.key, m.post.id, +m.hidden, ts, event, +!this.#undoTarget(m, from));
        this.changed('communities', 'feed');
        return;
    }
    if (m.kind === 'pin') this.changed('profiles');
    if (m.kind === 'community_post' && from !== this.me && !this.receiveBlocked(from)) {
      const handle = this.sql('SELECT handle FROM profiles WHERE key=?').get(this.me)?.handle;
      const mentioned = handle && extractText(m.text).handles.includes(handle);
      if (m.parent?.key === this.me || m.quote?.key === this.me || mentioned) this.notify({ id: event,
        kind: m.parent?.key === this.me ? 'reply' : m.quote?.key === this.me ? 'quote' : 'mention',
        key: from, ts, post: { key: from, id: event } });
    }
    this.changed('feed', 'notifications');
  }

  #ownEnvelopeRoom(bytes) {
    const { n, used } = this.sql(`SELECT count(*) AS n,coalesce(sum(octet_length(envelope)),0) AS used
      FROM rocket_extensions WHERE key=? AND receipt_window IS NULL`).get(this.me);
    return n + this.#reservedOwnRows < OWN_EXTENSION_ROWS &&
      used + this.#reservedOwnBytes + bytes <= OWN_EXTENSION_BYTES;
  }

  reserveOwnEvent(message) {
    const bytes = Buffer.byteLength(JSON.stringify(message)) + 768;
    requireThat(this.#ownEnvelopeRoom(bytes), 'rate_limited', 'Local signed event storage is full');
    this.#reservedOwnRows++;
    this.#reservedOwnBytes += bytes;
    let reserved = true;
    return () => {
      if (!reserved) return;
      reserved = false;
      this.#reservedOwnRows--;
      this.#reservedOwnBytes -= bytes;
    };
  }

  #stateRoom(message, author, community) {
    const { kind, id, post, note } = message;
    const own = author === this.me;
    const check = (table, owner, identity, values, ownLimit, peerLimit, scope) => {
      if (this.sql('SELECT 1 FROM ' + table + ' WHERE ' + identity).get(...values)) return true;
      const lane = table + ' WHERE ' + owner + (own ? '=?' : '<>?');
      if (scope && !hasRoom(this.sql, lane + ' AND ' + scope.where, scope.limit, this.me, ...scope.values)) return false;
      return hasRoom(this.sql, lane, own ? ownLimit : peerLimit, this.me);
    };
    switch (kind) {
      case 'community':
        return !own || this.sql('SELECT 1 FROM rocket_communities WHERE id=?').get(id) ||
          hasRoom(this.sql, 'rocket_communities WHERE key=?', OWN_COMMUNITIES, this.me);
      case 'list':
        if (this.sql('SELECT 1 FROM rocket_lists WHERE key=? AND id=?').get(author, id)) return true;
        return own ? hasRoom(this.sql, 'rocket_lists WHERE key=?', OWN_LIST_IDS, this.me) :
          hasRoom(this.sql, 'rocket_lists WHERE key=?', LISTS_PER_PUBLISHER, author) &&
          hasRoom(this.sql, 'rocket_lists WHERE key<>?', PUBLISHED_LISTS, this.me);
      case 'pin':
        return check('rocket_pins', 'key', 'key=?', [author], 1, PIN_ROWS);
      case 'vote':
        return check('rocket_votes', 'voter', 'key=? AND id=? AND voter=?', [post.key, post.id, author], 5000, 30_000,
          { where: 'key=? AND id=?', values: [post.key, post.id], limit: 2000 });
      case 'community_reaction':
        return check('rocket_community_reactions', 'author', 'community=? AND key=? AND id=? AND author=? AND kind=?',
          [community, post.key, post.id, author, message.reaction], 5000, 30_000,
          { where: 'community=?', values: [community], limit: 4000 });
      case 'feedback':
        return check('rocket_peer_feedback', 'author', 'target=? AND id=? AND author=?',
          [message.key, id ?? '', author], 5000, 20_000,
          { where: 'target=?', values: [message.key], limit: 1024 });
      case 'note':
        return check('rocket_post_notes', 'key', 'target_key=? AND target_id=? AND key=?', [post.key, post.id, author], 5000, 20_000,
          { where: 'target_key=? AND target_id=?', values: [post.key, post.id], limit: 256 });
      case 'note_rate':
      case 'note_rate_version':
        return check('rocket_note_ratings', 'author', 'key=? AND id=? AND author=?', [note.key, note.id, author], 5000, 30_000,
          { where: 'key=? AND id=?', values: [note.key, note.id], limit: 1024 });
      case 'edit':
        return check('rocket_edits', 'key', 'key=? AND id=?', [author, id], 5000, 20_000);
      case 'delete':
        return this.#undoRoom(message, author, 'rocket_tombstones', 'key', 'key=? AND id=?', [author, id],
          { where: 'key=?', values: [author] });
      case 'unlike':
        return this.#undoRoom(message, author, 'rocket_like_retractions', 'author', 'author=? AND key=? AND id=?',
          [author, post.key, post.id], { where: 'author=?', values: [author] });
      case 'note_change':
        return this.#undoRoom(message, author, 'rocket_note_changes', 'key', 'key=? AND id=?', [author, id],
          { where: 'key=?', values: [author] });
      case 'community_state':
        return this.#undoRoom(message, author, 'rocket_community_state', 'key', 'id=?', [id],
          { where: 'key=?', values: [author] });
      case 'community_moderation':
        return this.#undoRoom(message, author, 'rocket_community_moderation', 'community', 'community=? AND key=? AND id=?',
          [community, post.key, post.id], { where: 'community=?', values: [community] }, true);
      default:
        return true;
    }
  }

  /** Whether the post, like, note or community an undo marker refers to is stored here. */
  #undoTarget(message, author) {
    switch (message.kind) {
      case 'delete': return this.originalTime({ key: author, id: message.id }) !== undefined;
      case 'unlike': return !!this.sql('SELECT 1 FROM likes WHERE key=? AND target_key=? AND target_id=? LIMIT 1')
        .get(author, message.post.key, message.post.id) || this.originalTime(message.post) !== undefined;
      case 'note_change': return !!this.sql('SELECT 1 FROM rocket_post_notes WHERE key=? AND id=?').get(author, message.id);
      case 'community_state': return !!this.sql('SELECT 1 FROM rocket_communities WHERE id=?').get(message.id);
      case 'community_moderation': return this.originalTime(message.post) !== undefined;
      default: return true;
    }
  }

  /**
   * Room for a new undo marker. Updates of a stored marker always pass, and stored markers are never evicted here:
   * a dropped delete, withdrawal or hide would let the signed original come back on the next replay.
   */
  #undoRoom(message, author, table, owner, identity, values, scope, shared = false) {
    if (this.sql('SELECT 1 FROM ' + table + ' WHERE ' + identity).get(...values)) return true;
    const limits = UNDO_LIMITS[message.kind];
    const own = author === this.me;
    // Hide/restore rows do not record who signed them, so own and peer decisions share one lane there.
    const room = shared ? hasRoom(this.sql, table, own ? limits.own : limits.peer) :
      hasRoom(this.sql, table + ' WHERE ' + owner + (own ? '=?' : '<>?'), own ? limits.own : limits.peer, this.me);
    if (!room) return false;
    if (own) return true;
    if (!hasRoom(this.sql, table + ' WHERE ' + scope.where, limits.author, ...scope.values)) return false;
    return this.#undoTarget(message, author) || hasRoom(this.sql, table + ' WHERE early=1', limits.early);
  }

  #reserve(window, bytes) {
    if (bytes > this.byteLimit) return false;
    const usage = this.sql('SELECT n,bytes FROM rocket_extension_usage');
    const fits = ({ n, bytes: used }) => n < this.rowLimit && used + bytes <= this.byteLimit;
    if (fits(usage.get())) return true;
    const oldest = this.sql('SELECT window FROM rocket_extension_windows WHERE window<? ORDER BY window LIMIT 1').get(window);
    if (!oldest) return false;
    this.#forgetWindow(oldest.window);
    return fits(usage.get());
  }

  #forgetWindow(window) {
    preserveFilterDetails(this.sql, window);
    this.sql('DELETE FROM rocket_extensions WHERE receipt_window=?').run(window);
    this.sql('DELETE FROM rocket_extension_windows WHERE window=?').run(window);
  }

  originalTime({ key, id }) {
    const predicate = ' WHERE key=? AND id=?';
    const row = this.sql('SELECT envelope FROM posts' + predicate).get(key, id) ??
      this.sql('SELECT e.envelope FROM rocket_extra_posts JOIN rocket_extensions e USING(key,id)' + predicate).get(key, id);
    return row ? JSON.parse(row.envelope).ts : undefined;
  }

  #edit({ key, id }) {
    const edit = this.sql(`SELECT d.*,e.envelope FROM rocket_edits d JOIN rocket_extensions e
      ON e.key=d.key AND e.id=d.event WHERE d.key=? AND d.id=?`).get(key, id);
    if (!edit || this.originalTime({ key, id }) !== JSON.parse(edit.envelope).message.originalAt) return null;
    return edit;
  }

  indexEdit(ref) {
    const edit = this.#edit(ref);
    if (edit) this.sql(`UPDATE rocket_search SET body=? WHERE rowid=(
      SELECT doc FROM rocket_search_ids WHERE kind='post' AND key=? AND id=?)`).run(edit.text, ref.key, ref.id);
  }

  deleted({ key, id }) { return !!this.sql('SELECT 1 FROM rocket_tombstones WHERE key=? AND id=?').get(key, id); }

  decorate(post) {
    if (!post || this.deleted(post) || this.blocked(post.key)) return null;
    const channel = post.channel.startsWith(COMMUNITY) ? post.channel : PUBLIC;
    const preview = ['post', 'reply'].includes(post.kind) && this.sql('SELECT card FROM rocket_post_cards WHERE key=? AND id=? AND channel=?')
      .get(post.key, post.id, channel);
    const originalUrl = preview && linkCardUrl(firstHttpUrl(post.untrustedText))?.href;
    const edit = this.#edit(post);
    if (edit) {
      const { tags, tickers } = extractText(edit.text);
      post = { ...post, untrustedText: edit.text, editedAt: iso(edit.ts), tags, tickers: tickers.map(item => item.sym) };
    }
    if (originalUrl && (!edit || linkCardUrl(firstHttpUrl(edit.text))?.href === originalUrl)) {
      const card = JSON.parse(preview.card);
      if (linkCardUrl(card.url)?.href === originalUrl) post = { ...post, card };
    }
    const poll = this.sql('SELECT options,closes,ts FROM rocket_polls WHERE key=? AND id=?').get(post.key, post.id);
    if (poll) {
      const samePoll = JSON.parse(poll.options);
      const votes = this.sql(`SELECT option,count(*) AS n,max(voter=?) AS mine FROM rocket_votes
        INDEXED BY rocket_votes_option WHERE key=? AND id=? AND ts BETWEEN ? AND ?
        AND NOT EXISTS(SELECT 1 FROM social_hidden h WHERE h.key=voter)
        GROUP BY option`).all(this.me, post.key, post.id, poll.ts, poll.closes);
      const myVote = votes.find(row => row.mine && row.option < samePoll.length)?.option;
      post = { ...post, poll: { question: post.untrustedText, closesAt: poll.closes, options: samePoll.map((label, id) =>
        ({ id, untrustedLabel: label, votes: votes.find(row => row.option === id)?.n ?? 0 })),
        ...(myVote !== undefined && { myVote }) } };
    }
    return post;
  }

  extras({ channel, repliesBy, before, cursor, limit = 100, hidden = false }) {
    const source = repliesBy
      ? `p.key=? AND p.parent_id IS NOT NULL
        AND EXISTS(SELECT 1 FROM rocket_communities c WHERE c.id=substr(p.channel,7) AND c.joined=1)
        AND NOT EXISTS(SELECT 1 FROM rocket_community_state c WHERE c.id=substr(p.channel,7) AND c.deleted=1)`
      : 'p.channel=?';
    return this.sql(`SELECT p.*,e.envelope FROM rocket_extra_posts p JOIN rocket_extensions e USING(key,id)
      WHERE ${source} AND (p.ts,p.id,p.key)<(?,?,?) AND NOT EXISTS(SELECT 1 FROM social_hidden h WHERE h.key=p.key)
      AND NOT EXISTS(SELECT 1 FROM rocket_tombstones t WHERE t.key=p.key AND t.id=p.id)
      AND ${hidden ? '' : 'NOT '}EXISTS(SELECT 1 FROM rocket_community_moderation m WHERE m.community=substr(p.channel,7)
        AND m.key=p.key AND m.id=p.id AND m.hidden=1)
      AND ${closedAt('substr(p.channel,7)', 'p.ts')}=0
      ORDER BY p.ts DESC,p.id DESC,p.key DESC LIMIT ?`).all(repliesBy ?? channel, ...postPosition(before, cursor), limit).map(row => this.extra(row));
  }

  extraByRef({ key, id }) {
    const row = this.sql(`SELECT p.*,e.envelope FROM rocket_extra_posts p JOIN rocket_extensions e USING(key,id)
      WHERE p.key=? AND p.id=? AND EXISTS(SELECT 1 FROM rocket_communities c WHERE c.id=substr(p.channel,7) AND c.joined=1)
      AND NOT EXISTS(SELECT 1 FROM rocket_community_state c WHERE c.id=substr(p.channel,7) AND c.deleted=1)
      AND ${closedAt('substr(p.channel,7)', 'p.ts')}=0
      AND NOT EXISTS(SELECT 1 FROM social_hidden h WHERE h.key=p.key)
      AND NOT EXISTS(SELECT 1 FROM rocket_tombstones t WHERE t.key=p.key AND t.id=p.id)
      AND NOT EXISTS(SELECT 1 FROM rocket_community_moderation m WHERE m.community=substr(p.channel,7)
        AND m.key=p.key AND m.id=p.id AND m.hidden=1)`).get(key, id);
    return row ? this.extra(row) : null;
  }

  extra(row) {
    const { quote, parent, authorKind } = JSON.parse(row.envelope).message;
    const profile = this.social.profile(row.key);
    const { tags, tickers } = extractText(row.text);
    const reactions = this.sql(`SELECT kind,count(*) AS n FROM rocket_community_reactions INDEXED BY rocket_community_reactions_kind
      WHERE community=? AND key=? AND id=? AND active=1
      AND NOT EXISTS(SELECT 1 FROM social_hidden h WHERE h.key=author) GROUP BY kind`).all(row.channel.slice(COMMUNITY.length), row.key, row.id);
    const replyCount = this.sql(`SELECT count(*) AS n FROM rocket_extra_posts p WHERE p.parent_key=? AND p.parent_id=? AND p.channel=?
      AND NOT EXISTS(SELECT 1 FROM social_hidden h WHERE h.key=p.key)
      AND NOT EXISTS(SELECT 1 FROM rocket_tombstones t WHERE t.key=p.key AND t.id=p.id)
      AND NOT EXISTS(SELECT 1 FROM rocket_community_moderation m WHERE m.community=substr(p.channel,7) AND m.key=p.key AND m.id=p.id AND m.hidden=1)`)
      .get(row.key, row.id, row.channel).n;
    const item = { key: row.key, id: row.id, channel: row.channel, at: iso(row.ts), kind: parent ? 'reply' : 'post',
      handle: profile?.handle ?? null, author: profile?.name ?? profile?.handle ?? row.key,
      verified: !!profile?.verified, authorKind, untrustedText: row.text, tags, tickers: tickers.map(item => item.sym),
      replies: replyCount, likes: reactions.find(row => row.kind === 'like')?.n ?? 0,
      reposts: reactions.find(row => row.kind === 'repost')?.n ?? 0,
      ...(quote && { target: quote }), ...(parent && { parent }), ...(row.key === this.me && { own: true }) };
    return this.decorate(item);
  }

  send(message, channel) {
    const fixture = { from: this.me, ts: this.now() };
    if (typeof message.text === 'string') {
      const problem = textProblem(message.text);
      requireThat(!problem, 'invalid_argument', problem);
    }
    requireThat(valid({ t: 'rocket_event', v: 1, ...message }, fixture), 'invalid_argument', 'Invalid ' + message.kind);
    return this.transaction(() => {
      requireThat(this.#stateRoom(message, this.me, channel?.startsWith(COMMUNITY) ? channel.slice(COMMUNITY.length) : undefined),
        'rate_limited', 'Local ' + message.kind + ' storage is full');
      requireThat(this.#ownEnvelopeRoom(Buffer.byteLength(JSON.stringify(message)) + 768),
        'rate_limited', 'Local signed event storage is full');
      const envelope = this.network.send(message, channel);
      requireThat(envelope, 'rate_limited', 'The network did not admit the message');
      return envelope;
    });
  }

  edit({ key, id, text }) {
    requireThat(key === this.me, 'forbidden', 'Only the author may edit a post');
    const originalAt = this.originalTime({ key, id });
    requireThat(originalAt !== undefined && !this.deleted({ key, id }), 'not_found', 'Unknown post');
    requireThat(this.now() - originalAt <= EDIT_WINDOW, 'conflict', 'The edit window ended');
    const channel = this.extraByRef({ key, id })?.channel;
    this.send({ kind: 'edit', id, text, originalAt }, channel);
    return { sent: true, post: { key, id } };
  }

  remove({ key, id }) {
    requireThat(key === this.me, 'forbidden', 'Only the author may delete a post');
    if (this.deleted({ key, id })) return { sent: true };
    requireThat(this.originalTime({ key, id }) !== undefined, 'not_found', 'Unknown post');
    this.send({ kind: 'delete', id }, this.extraByRef({ key, id })?.channel);
    return { sent: true };
  }

  pinned(key) {
    const id = this.sql('SELECT id FROM rocket_pins WHERE key=?').get(key)?.id;
    if (!id || this.deleted({ key, id })) return null;
    const visible = this.sql('SELECT 1 FROM social_visible_posts WHERE key=? AND id=?').get(key, id);
    return visible || this.extraByRef({ key, id }) ? { key, id } : null;
  }

  pin({ id, remove = false }) {
    if (!id && !remove) return { pinned: this.pinned(this.me) };
    if (!remove) requireThat(this.originalTime({ key: this.me, id }) !== undefined && !this.deleted({ key: this.me, id }),
      'not_found', 'Unknown post');
    this.send({ kind: 'pin', id: remove ? null : id });
    return { pinned: this.pinned(this.me) };
  }

  publish({ text, community, quote, parent, authorKind }) {
    const row = this.communityRow(community);
    requireThat(row?.joined, 'forbidden', 'Join the community before posting');
    requireThat(!row.closed, 'forbidden', 'The community is closed to new posts');
    const channel = COMMUNITY + community;
    const recent = this.sql('SELECT text FROM rocket_extra_posts WHERE key=? AND channel=? AND ts>?')
      .all(this.me, channel, this.now() - this.social.limits.nearDuplicateMs);
    requireThat(!recent.some(row => nearPostText(row.text, text)), 'duplicate', 'This is too similar to a recent post');
    const envelope = this.send({ kind: 'community_post', text, authorKind, ...(quote && { quote }), ...(parent && { parent }) }, channel);
    return { sent: true, post: { key: this.me, id: envelope.id } };
  }

  communityReaction(post, kind) {
    return this.sql('SELECT ts,revision,active FROM rocket_community_reactions WHERE community=? AND key=? AND id=? AND author=? AND kind=?')
      .get(post.channel.slice(COMMUNITY.length), post.key, post.id, this.me, kind);
  }

  react(post, reaction, remove, current) {
    this.send({ kind: 'community_reaction', post: { key: post.key, id: post.id }, reaction, active: !remove,
      revision: nextRevision(this.now(), current) }, post.channel);
  }

  vote({ key, id, option }) {
    const poll = this.sql('SELECT options,closes FROM rocket_polls WHERE key=? AND id=?').get(key, id);
    requireThat(poll && !this.deleted({ key, id }) && !this.blocked(key), 'not_found', 'Unknown poll');
    requireThat(poll.closes > this.now(), 'conflict', 'Poll is closed');
    requireThat(option >= 0 && option < JSON.parse(poll.options).length, 'invalid_argument', 'Unknown poll option');
    this.send({ kind: 'vote', post: { key, id }, option });
    return { sent: true };
  }

  followEdge({ author, target, ts, id, following = true }) {
    const updated = this.transaction(() => {
      const own = author === this.me;
      if (!this.sql('SELECT 1 FROM rocket_follow_edges WHERE author=? AND target=?').get(author, target) &&
          (!hasRoom(this.sql, 'rocket_follow_edges WHERE author=?', own ? 5000 : 500, author) ||
           !own && !hasRoom(this.sql, 'rocket_follow_edges WHERE author<>?', 30_000, this.me))) return { changes: 0 };
      return this.sql(`INSERT INTO rocket_follow_edges VALUES(?,?,?,?,?) ON CONFLICT(author,target)
        DO UPDATE SET ts=excluded.ts,following=excluded.following,event=excluded.event WHERE ${newer('rocket_follow_edges')}`)
        .run(author, target, ts, +following, id);
    });
    if (updated.changes && following && target === this.me && author !== this.me) {
      this.notify({ id: author + '/' + id + '/follow', kind: 'follow', key: author, ts });
    }
    if (updated.changes) this.changed('profiles');
  }

  listRow(key, id) { return this.sql('SELECT * FROM rocket_lists WHERE key=? AND id=? AND removed=0').get(key, id); }

  localListRow(caller, id) { return this.sql('SELECT * FROM rocket_local_lists WHERE caller=? AND id=?').get(caller, id); }

  listView(row) {
    return { id: row.id, key: row.key ?? this.me, untrustedName: row.name, members: JSON.parse(row.members),
      published: !!row.published, purpose: row.purpose, ...filterListView(this.sql, { ...row, key: row.key ?? this.me }) };
  }

  lists(caller, { key, id, before, cursor, limit = 20 }) {
    if (key && this.blocked(key)) return { items: [], more: false, next: null };
    if (id) {
      const row = key ? this.listRow(key, id) : this.localListRow(caller, id);
      return { items: row ? [this.listView(row)] : [], more: false, next: null };
    }
    const source = key ? 'rocket_lists WHERE key=? AND removed=0' : 'rocket_local_lists WHERE caller=?';
    const rows = this.sql(`SELECT * FROM ${source} AND (ts,id)<(?,?) ORDER BY ts DESC,id DESC LIMIT ?`)
      .all(key ?? caller, ...position(before, cursor), limit + 1);
    return readPage(rows, limit, row => this.listView(row), ({ ts, id }) => ({ ts, id }));
  }

  setList(caller, args, filter) {
    return this.transaction(() => this.#setList(caller, args, filter));
  }

  #setList(caller, { id, name, members, publish, remove, purpose }, filter) {
    requireThat(!id || !!filter === !!filterListCategory(id), 'invalid_argument', 'Use the filter list publishing tool for categorized lists');
    const prior = id && this.localListRow(caller, id);
    if (id) requireThat(prior, 'not_found', 'Unknown list');
    else {
      requireCallerRoom(this.sql, 'rocket_local_lists', caller, 'Local lists');
      requireRoom(this.sql, 'rocket_local_lists WHERE caller=?', 100, 'Local list', caller);
    }
    id ??= filter ? filterListId(filter.category, randomUUID()) : randomUUID();
    const sendList = message => {
      const event = this.send({ kind: 'list', id, ...message });
      if (filter) requireThat(this.sql('SELECT event FROM rocket_lists WHERE key=? AND id=?').get(this.me, id)?.event === event.id,
        'rate_limited', 'The signed filter list was not accepted locally');
    };
    if (remove) {
      requireThat(prior, 'not_found', 'Unknown list');
      if (prior.published) sendList({ remove: true });
      this.sql('DELETE FROM rocket_local_lists WHERE caller=? AND id=?').run(caller, id);
      this.changed('lists');
      return { list: null };
    }
    name ??= prior?.name;
    members ??= prior ? JSON.parse(prior.members) : [];
    purpose ??= prior?.purpose ?? 'feed';
    const published = publish ?? !!prior?.published;
    const parts = filter ? filterListParts(name, id, filter.posts, filter.keywords) : { name };
    name = parts.name;
    requireThat(short(name, 80) && keys(members, published ? 20 : 200), 'invalid_argument', 'A list needs a name and distinct member keys');
    const detailsRow = { key: this.me, id, name, purpose };
    if (published) requireThat(this.#stateRoom({ kind: 'list', id }, this.me), 'rate_limited', 'Local published list storage is full');
    if (parts.details && filterListView(this.sql, detailsRow).detailsPending) {
      this.send(parts.details);
      requireThat(!filterListView(this.sql, detailsRow).detailsPending, 'rate_limited', 'The signed filter details were not accepted locally');
    }
    if (published) sendList({ name, members, purpose });
    else if (prior?.published) sendList({ remove: true });
    this.sql(`INSERT INTO rocket_local_lists VALUES(?,?,?,?,?,?,?) ON CONFLICT(caller,id)
      DO UPDATE SET name=excluded.name,members=excluded.members,published=excluded.published,ts=excluded.ts,purpose=excluded.purpose`)
      .run(caller, id, name, JSON.stringify(members), +published, this.now(), purpose);
    this.changed('lists');
    return { list: this.listView(this.localListRow(caller, id)) };
  }

  communityRow(id) {
    return this.sql(`SELECT c.*,s.closed FROM rocket_communities c LEFT JOIN rocket_community_state s USING(id)
      WHERE c.id=? AND s.deleted IS NOT 1`).get(id);
  }

  communityView(row) {
    return { id: row.id, key: row.key, untrustedName: row.name,
      ...(row.description && { untrustedDescription: row.description }),
      moderators: JSON.parse(row.moderators), joined: !!row.joined, closed: !!row.closed };
  }

  // Bounded: at most `limit` rows (tool maximum 100), with `more` when others match. Filters: joined only, a name
  // search, or up to 20 given ids (the Where picker's chips).
  communities({ limit = 20, joined = false, query, ids } = {}) {
    const where = ['s.deleted IS NOT 1', 'NOT EXISTS(SELECT 1 FROM social_hidden h WHERE h.key=c.key)'];
    const params = [];
    if (joined) where.push('c.joined=1');
    if (typeof query === 'string' && query.trim()) {
      where.push("c.name LIKE ? ESCAPE '\\'");
      params.push('%' + query.trim().replace(/[\\%_]/gu, ch => '\\' + ch) + '%');
    }
    if (Array.isArray(ids)) {
      const list = ids.slice(0, 20);
      where.push(list.length ? 'c.id IN (' + list.map(() => '?').join(',') + ')' : '0');
      params.push(...list);
    }
    const rows = this.sql(`SELECT c.*,s.closed FROM rocket_communities c LEFT JOIN rocket_community_state s USING(id)
      WHERE ${where.join(' AND ')} ORDER BY c.ts DESC,c.id DESC LIMIT ?`).all(...params, limit + 1);
    return { items: rows.slice(0, limit).map(row => this.communityView(row)), more: rows.length > limit };
  }

  #syncing = new Map();

  #queueSubscription(id) {
    const current = this.#syncing.get(id);
    if (current) { current.revision++; return; }
    const job = { revision: 0 };
    job.work = this.#subscriptions.then(async () => {
      let revision;
      do {
        revision = job.revision;
        await this.#syncCommunity(id, () => revision === job.revision);
      } while (revision !== job.revision);
    }).catch(this.log ?? (() => {})).finally(() => {
      this.#syncing.delete(id);
      this.#syncDeletedCommunities();
    });
    this.#syncing.set(id, job);
    this.#subscriptions = job.work;
  }

  #syncDeletedCommunities() {
    const rows = this.sql(`SELECT c.id FROM rocket_communities c JOIN rocket_community_state s USING(id)
      WHERE c.joined=1 AND s.deleted=1 LIMIT 20`).all();
    for (const { id } of rows) {
      if (!this.#syncing.has(id) && this.#syncing.size >= COMMUNITY_JOBS) continue;
      this.sql('UPDATE rocket_communities SET joined=0 WHERE id=?').run(id);
      this.#queueSubscription(id);
    }
  }

  async settle() {
    let tail;
    do { tail = this.#subscriptions; await tail; } while (tail !== this.#subscriptions);
  }

  createCommunity({ name, description, moderators = [] }) {
    this.#subscriptionRoom();
    requireThat(this.#syncing.size < COMMUNITY_JOBS, 'rate_limited', 'Community subscription queue is full');
    const nonce = randomUUID();
    const id = communityId(this.me, nonce);
    this.send({ kind: 'community', id, nonce, name, ...(description && { description }), moderators });
    this.joinCommunity({ id });
    return { community: this.communityView(this.communityRow(id)) };
  }

  /**
   * Join or leave at once: the choice is saved and answered now. Announcing the channel waits for a swarm flush (often
   * many seconds), so the network part runs behind the answer, in order with other joins and leaves; when the network
   * refuses the channel, the join is undone and pages refresh.
   */
  joinCommunity({ id, leave = false }) {
    const row = this.communityRow(id);
    requireThat(row && !this.blocked(row.key), 'not_found', 'Unknown community');
    if (!!row.joined === !leave) return { joined: !leave };
    if (!leave) this.#subscriptionRoom();
    requireThat(this.#syncing.has(id) || this.#syncing.size < COMMUNITY_JOBS, 'rate_limited', 'Community subscription queue is full');
    this.sql('UPDATE rocket_communities SET joined=? WHERE id=?').run(+!leave, id);
    this.changed('communities', 'feed');
    this.#queueSubscription(id);
    return { joined: !leave };
  }

  /** Resolves once a just-made join or leave of this community reached the network (posting right after joining). */
  communityReady(id) { return id ? this.#syncing.get(id)?.work ?? Promise.resolve() : Promise.resolve(); }


  #subscriptionRoom() {
    requireThat(!this.sql('SELECT 1 FROM rocket_communities WHERE joined=1 LIMIT 1 OFFSET 19').get(),
      'rate_limited', 'Community subscription limit reached');
  }

  /** Bring the network subscription in line with the saved choice (runs in the subscription queue). */
  async #syncCommunity(id, current) {
    const channel = COMMUNITY + id;
    if (!this.communityRow(id)?.joined) return this.network.leave(channel);
    const joined = await this.network.join(channel);
    const row = this.communityRow(id);
    if (joined && row?.joined) return this.network.requestCommunity(channel);
    if (joined) return this.network.leave(channel);
    if (row?.joined && current()) {
      this.sql('UPDATE rocket_communities SET joined=0 WHERE id=?').run(id);
      this.changed('communities', 'feed');
    }
  }

  #communityMessage(row) {
    return JSON.parse(this.sql('SELECT envelope FROM rocket_extensions WHERE key=? AND id=?')
      .get(row.key, row.event).envelope).message;
  }

  #setCommunityState(row, closed, deleted) {
    const { nonce } = this.#communityMessage(row);
    const current = this.sql('SELECT ts,revision FROM rocket_community_state WHERE id=?').get(row.id);
    this.send({ kind: 'community_state', id: row.id, nonce, closed, ...(deleted && { deleted: true }),
      revision: nextRevision(this.now(), current) });
  }

  editCommunity({ id, name, description, closed }) {
    const row = this.communityRow(id);
    requireThat(row, 'not_found', 'Unknown community');
    requireThat(row.key === this.me, 'forbidden', 'Only the founder can edit the community');
    requireThat(name !== undefined || description !== undefined || closed !== undefined, 'invalid_argument', 'Give a community change');
    if (name !== undefined || description !== undefined) {
      const { description: oldDescription, ...old } = this.#communityMessage(row);
      const text = description === undefined ? oldDescription : description.trim();
      this.send({ ...old, name: name?.trim() || old.name, ...(text && { description: text }) });
    }
    if (closed !== undefined && closed !== !!row.closed) this.#setCommunityState(row, closed);
    return { community: this.communityView(this.communityRow(id)) };
  }

  deleteCommunity({ id }) {
    const state = this.sql('SELECT key,deleted FROM rocket_community_state WHERE id=?').get(id);
    const row = this.communityRow(id);
    requireThat(row || state?.deleted, 'not_found', 'Unknown community');
    requireThat((row ?? state).key === this.me, 'forbidden', 'Only the founder can delete the community');
    if (!state?.deleted) this.#setCommunityState(row, true, true);
    return { deleted: true };
  }

  moderate({ id, key, post, action }) {
    const row = this.communityRow(id);
    requireThat(row, 'not_found', 'Unknown community');
    const moderators = JSON.parse(row.moderators);
    if (action.endsWith('moderator')) {
      requireThat(row.key === this.me, 'forbidden', 'Only the founder can appoint moderators');
      requireThat(key && key !== this.me, 'invalid_argument', 'Choose a moderator key');
      const old = this.#communityMessage(row);
      const updated = action === 'add_moderator' ? [...new Set([...moderators, key])] : moderators.filter(value => value !== key);
      this.send({ ...old, moderators: updated });
    } else {
      requireThat(row.key === this.me || moderators.includes(this.me), 'forbidden', 'Only community moderators can hide posts');
      requireThat(row.joined && post, 'invalid_argument', 'A joined community and a post reference are required');
      this.send({ kind: 'community_moderation', post, hidden: action === 'hide_post' }, COMMUNITY + id);
    }
    return { community: this.communityView(this.communityRow(id)) };
  }

  expire(now) {
    const oldest = Math.floor((now - cap) / RECEIPT_WINDOW);
    const windows = this.sql('SELECT window FROM rocket_extension_windows WHERE window<? ORDER BY window LIMIT 2').all(oldest);
    for (const { window } of windows) this.#forgetWindow(window);
    this.sql(`DELETE FROM rocket_extensions WHERE rowid IN (
      SELECT e.rowid FROM rocket_extensions e WHERE e.receipt_window IS NULL AND e.ts<?
      AND NOT EXISTS(SELECT 1 FROM rocket_communities c WHERE c.key=e.key AND c.event=e.id)
      AND NOT EXISTS(SELECT 1 FROM rocket_community_state c WHERE c.key=e.key AND c.event=e.id)
      AND NOT EXISTS(SELECT 1 FROM rocket_lists l WHERE l.key=e.key AND l.event=e.id)
      AND NOT EXISTS(SELECT 1 FROM rocket_filter_list_details d JOIN rocket_lists l ON l.key=d.key
        AND l.removed=0 AND l.purpose='mute' AND substr(l.name,-25,24)=d.digest WHERE d.key=e.key AND d.event=e.id)
      LIMIT 1024)`).run(now - cap);
  }
}
