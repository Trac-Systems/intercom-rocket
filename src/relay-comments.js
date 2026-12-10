import { randomBytes } from 'node:crypto';
import { authorKind, fields, id, iso, key, short } from './shared.js';
import { MAX_EPOCH, bytes, commentReactionValue, emojis, open, readJson, seal, serial, signValue, uint, utc,
  validReactionWire, verifyValue } from './relay-wire.js';

const MAX_COMMENTS = 256;
const PAGE = 8;
export const MAX_COMMENT_REACTORS = 64;
const REACTION_PAGE = 64;
// 20 KiB of JSON leaves room for private sealing, base64url and the signed transport envelope (32 KiB).
const REACTION_PAGE_BYTES = 20 * 1024;
const FIRST_REACTION_CURSOR = [-1, '', '', -1];
const signingValue = (relayId, from, wire) =>
  ['rocket-relay-comment/1', relayId, from, wire.epoch, wire.id, wire.at, wire.authorKind, wire.text];

export class RelayComments {
  constructor(relays) {
    this.relays = relays;
    this.sql = relays.sql;
    this.now = relays.now;
    this.transaction = relays.service.store.transaction;
  }

  author(data, text, kind) {
    const { meta } = data;
    const wire = { id: randomBytes(18).toString('base64url'), text, at: iso(this.now()), authorKind: kind, epoch: meta.epoch };
    wire.signature = signValue(this.relays.wallet, signingValue(meta.id, this.relays.me, wire));
    return wire;
  }

  valid(data, from, wire, historic) {
    if (!fields(wire, ['id', 'text', 'at', 'authorKind', 'epoch', 'signature']) || !id(wire.id) || !short(wire.text, 500) ||
        !utc(wire.at) || !authorKind(wire.authorKind) || !uint(wire.epoch, MAX_EPOCH)) return false;
    return this.#validAuthor(data, wire, historic) && verifyValue(from, wire.signature, signingValue(data.meta.id, from, wire));
  }

  #validAuthor(data, wire, historic) {
    const { meta } = data;
    // Private rooms count epochs from 1; public rooms (room chat since 0.1.32) stay at epoch 0.
    const isPublic = meta.audience !== 'private';
    if (isPublic ? wire.epoch !== 0 : !wire.epoch) return false;
    const at = Date.parse(wire.at);
    return historic ? wire.epoch <= meta.epoch && wire.epoch >= (isPublic ? 0 : data.memberSince ?? 1) && at <= this.now() + 60_000 :
      wire.epoch === meta.epoch && Math.abs(at - this.now()) <= 60_000 && (wire.authorKind === 'owner' || meta.allowAgentComments);
  }

  #read(relayId, row) {
    const raw = open(Buffer.from(row.body, 'base64url'), this.relays.storageKey, relayId);
    return raw && readJson(raw);
  }

  #seal(relay, value) {
    return seal(Buffer.from(serial(value)), this.relays.storageKey, relay).toString('base64url');
  }

  #prune(relay) {
    this.sql(`DELETE FROM rocket_relay_comments WHERE relay=? AND (ts,id) IN
      (SELECT ts,id FROM rocket_relay_comments WHERE relay=? ORDER BY ts DESC,id DESC LIMIT -1 OFFSET ?)`)
      .run(relay, relay, MAX_COMMENTS);
  }

  #storedTarget(relay, name) {
    return this.sql('SELECT ts,epoch,body,reply FROM rocket_relay_comments WHERE relay=? AND id=? ORDER BY ts DESC LIMIT 1')
      .get(relay, name);
  }

  stored(relay, from, wire) {
    if (!id(wire.id) || !utc(wire.at)) return false;
    return !!this.sql('SELECT 1 FROM rocket_relay_comments WHERE relay=? AND ts=? AND id=?')
      .get(relay, Date.parse(wire.at), from + '/' + wire.id);
  }

  put(data, from, wire) {
    const { id: relay, startedAt } = data.meta;
    const profile = this.relays.service.social.profile(from);
    const handle = profile?.handle ?? from.slice(0, 12);
    const { id, at, text, authorKind } = wire;
    const ts = Date.parse(at);
    const comment = { id, relay, key: from, handle, author: profile?.name ?? handle, at, text, authorKind,
      atMs: startedAt ? Math.max(0, ts - Date.parse(startedAt)) : 0 };
    const name = from + '/' + id;
    const stored = this.transaction(() => {
      if (this.#storedTarget(relay, name)) return false;
      this.sql('INSERT INTO rocket_relay_comments(relay,ts,id,epoch,body) VALUES(?,?,?,?,?)')
        .run(relay, ts, name, wire.epoch, this.#seal(relay, { comment, wire }));
      this.#prune(relay);
      return true;
    });
    return { comment, stored };
  }

  target(data, author, comment) {
    const { id: relay, post } = data.meta;
    const name = author + '/' + comment;
    const stored = this.#storedTarget(relay, name);
    if (stored) return { ...stored, name, stored: true };
    if (!post) return null;
    // Public comments written outside the room also appear as signed replies to its announcement.
    const reply = this.sql("SELECT ts FROM posts WHERE key=? AND id=? AND t='reply' AND parent_key=? AND parent_id=?")
      .get(author, comment, post.key, post.id);
    return reply ? { ts: reply.ts, name, epoch: 0, reply: true } : null;
  }

  readable(data, target, reactor) {
    if (!target || data.blocked.includes(reactor)) return false;
    if (data.meta.audience !== 'private') return true;
    const index = data.members.indexOf(reactor);
    return index >= 0 && target.epoch >= data.memberEpochs[index];
  }

  visible(data, target, author, comment, rules) {
    const service = this.relays.service;
    if (service.blocked(author)) return false;
    if (target.reply) {
      const post = service.getPost({ key: author, id: comment });
      return !!post?.untrustedText && !service.filtered(post, rules);
    }
    return !rules || !service.filtered({ key: author, untrustedText: this.#read(data.meta.id, target)?.comment?.text }, rules);
  }

  authorReaction(data, { key, comment, emoji, on }, at) {
    const wire = { key, comment, emoji, on, at: iso(at), epoch: data.meta.epoch, authorKind: 'owner' };
    wire.signature = signValue(this.relays.wallet, commentReactionValue(data.meta.id, this.relays.me, wire));
    return wire;
  }

  validReaction(data, from, wire, historic) {
    return validReactionWire(wire) && this.#validAuthor(data, wire, historic) &&
      verifyValue(from, wire.signature, commentReactionValue(data.meta.id, from, wire));
  }

  reactionTime(relay, target, reactor, emoji) {
    return this.#reactionRow(relay, target, reactor, emojis.indexOf(emoji))?.at ?? -1;
  }

  #reactionRow(relay, target, reactor, emoji) {
    return this.sql('SELECT at,body FROM rocket_relay_comment_reactions WHERE relay=? AND ts=? AND comment=? AND reactor=? AND emoji=?')
      .get(relay, target.ts, target.name, reactor, emoji);
  }

  putReaction(data, from, wire, historic = false) {
    const relay = data.meta.id;
    return this.transaction(() => {
      const target = this.target(data, wire.key, wire.comment);
      if (!target || historic && target.epoch < (data.memberSince ?? 0)) return 'not_found';
      if (historic ? target.epoch > wire.epoch : !this.readable(data, target, from)) return 'forbidden';
      if (!target.stored) {
        this.sql('INSERT INTO rocket_relay_comments(relay,ts,id,epoch,body,reply) VALUES(?,?,?,?,?,1)')
          .run(relay, target.ts, target.name, 0, this.#seal(relay, {}));
        this.#prune(relay);
        if (!this.#storedTarget(relay, target.name)) return 'conflict';
      }
      const emoji = emojis.indexOf(wire.emoji);
      const at = Date.parse(wire.at);
      const prior = this.#reactionRow(relay, target, from, emoji);
      if (prior && (prior.at > at || prior.at === at && this.#read(relay, prior)?.signature >= wire.signature))
        return 'unchanged';
      // An inactive state still holds its slot. Eviction could restore an older signed toggle on another peer.
      if (!prior && !this.sql(`SELECT 1 FROM rocket_relay_comment_reactions WHERE relay=? AND ts=? AND comment=? AND reactor=? LIMIT 1`)
        .get(relay, target.ts, target.name, from) &&
        this.sql(`SELECT reactor FROM rocket_relay_comment_reactions WHERE relay=? AND ts=? AND comment=?
          GROUP BY reactor LIMIT 1 OFFSET ?`).get(relay, target.ts, target.name, MAX_COMMENT_REACTORS - 1)) return 'conflict';
      this.sql(`INSERT INTO rocket_relay_comment_reactions(relay,ts,comment,reactor,emoji,at,epoch,body) VALUES(?,?,?,?,?,?,?,?)
        ON CONFLICT(relay,ts,comment,reactor,emoji) DO UPDATE SET at=excluded.at,epoch=excluded.epoch,body=excluded.body`)
        .run(relay, target.ts, target.name, from, emoji, at, wire.epoch, this.#seal(relay, wire));
      return 'updated';
    });
  }

  reactionSummary(relay, author, comment) {
    const name = author + '/' + comment;
    const rows = this.sql(`SELECT reactor,emoji,body FROM rocket_relay_comment_reactions WHERE relay=? AND ts=(
      SELECT max(ts) FROM rocket_relay_comments WHERE relay=? AND id=?) AND comment=? ORDER BY reactor,emoji`)
      .iterate(relay, relay, name, name);
    const counts = Array(emojis.length).fill(0);
    const mine = new Set();
    let reactor, blocked;
    for (const row of rows) {
      if (row.reactor !== reactor) {
        reactor = row.reactor;
        blocked = this.relays.service.blocked(reactor);
      }
      if (blocked || !this.#read(relay, row)?.on) continue;
      counts[row.emoji]++;
      if (reactor === this.relays.me) mine.add(row.emoji);
    }
    return { reactions: emojis.flatMap((emoji, index) => counts[index] ? [{ emoji, count: counts[index] }] : []),
      mine: emojis.filter((_, index) => mine.has(index)) };
  }

  present(comment) {
    return { ...comment, ...this.reactionSummary(comment.relay, comment.key, comment.id) };
  }

  *reactedComments(relay, reactor) {
    const rows = this.sql(`SELECT comment FROM rocket_relay_comment_reactions
      WHERE relay=? AND reactor=? GROUP BY comment LIMIT ?`).iterate(relay, reactor, MAX_COMMENTS);
    for (const { comment } of rows) yield { key: comment.slice(0, 64), comment: comment.slice(65) };
  }

  *timeline(relay, since, position, comparison) {
    const rows = this.sql(`SELECT body FROM rocket_relay_comments WHERE relay=? AND reply=0 AND epoch>=? AND
      (ts,substr(id,66),substr(id,1,64))${comparison}(?,?,?)
      ORDER BY ts DESC,substr(id,66) DESC,substr(id,1,64) DESC`).iterate(relay, since, ...position);
    for (const row of rows) {
      const comment = this.#read(relay, row)?.comment;
      if (comment && !this.relays.service.blocked(comment.key)) yield comment;
    }
  }

  page(data, requester, cursor, { reactionHistory, reactionCursor } = {}) {
    const relay = data.meta.id;
    // Public rooms: everyone in the room reads the whole chat. Private: members from the epoch they joined.
    const index = data.meta.audience === 'private' ? data.members.indexOf(requester) : -2;
    if (index === -1) return null;
    const since = index >= 0 ? data.memberEpochs[index] : 0;
    if (reactionCursor !== undefined) return this.#reactionPage(relay, since, reactionCursor);
    if (!this.validCursor(cursor)) return null;
    const rows = this.sql(`SELECT ts,id,body FROM rocket_relay_comments WHERE relay=? AND reply=0 AND epoch>=? AND (ts,id)<(?,?)
      ORDER BY ts DESC,id DESC LIMIT ?`).all(relay, since, ...cursor, PAGE);
    const comments = rows.flatMap(row => {
      const entry = this.#read(relay, row);
      return entry ? [[entry.comment.key, entry.wire]] : [];
    });
    const tail = rows.at(-1);
    return { comments, ...(rows.length === PAGE && { next: [tail.ts, tail.id] }),
      ...(reactionHistory === true && { reactionHistory: true }) };
  }

  validCursor(value) {
    return Array.isArray(value) && value.length === 2 && uint(value[0]) &&
      typeof value[1] === 'string' && value[1].length <= 257;
  }

  validPage(body) {
    if (body?.reactionCursor !== undefined) return this.#validReactionPage(body);
    return fields(body, ['comments', 'next', 'reactionHistory']) && Array.isArray(body.comments) && body.comments.length <= PAGE &&
      body.comments.every(row => Array.isArray(row) && row.length === 2 && key(row[0])) &&
      (body.next === undefined || this.validCursor(body.next)) &&
      (body.reactionHistory === undefined || body.reactionHistory === true);
  }

  #reactionPage(relay, since, cursor) {
    if (cursor !== null && !this.#validReactionCursor(cursor)) return null;
    const rows = this.sql(`SELECT r.ts,r.comment,r.reactor,r.emoji,r.body FROM rocket_relay_comment_reactions r
      JOIN rocket_relay_comments c ON (c.relay,c.ts,c.id)=(r.relay,r.ts,r.comment)
      WHERE r.relay=? AND (r.ts,r.comment,r.reactor,r.emoji)>(?,?,?,?) AND r.epoch>=? AND c.epoch>=?
      ORDER BY r.ts,r.comment,r.reactor,r.emoji LIMIT ?`)
      .iterate(relay, ...(cursor ?? FIRST_REACTION_CURSOR), since, since, REACTION_PAGE + 1);
    const page = { comments: [], reactionCursor: cursor, reactions: [] };
    let tail, scanned = 0, size = bytes(page) + 512; // Reserve space for the continuation.
    for (const row of rows) {
      if (scanned++ === REACTION_PAGE) {
        page.nextReaction = tail;
        break;
      }
      const wire = this.#read(relay, row);
      if (wire) {
        const entry = [row.reactor, wire];
        size += bytes(entry) + 1;
        if (size > REACTION_PAGE_BYTES) {
          page.nextReaction = tail;
          break;
        }
        page.reactions.push(entry);
      }
      tail = [row.ts, row.comment, row.reactor, row.emoji];
    }
    return page;
  }

  #validReactionCursor(cursor) {
    if (!Array.isArray(cursor) || cursor.length !== 4 || !uint(cursor[0]) || typeof cursor[1] !== 'string' ||
        !key(cursor[2]) || !uint(cursor[3], emojis.length - 1)) return false;
    return key(cursor[1].slice(0, 64)) && cursor[1][64] === '/' && id(cursor[1].slice(65));
  }

  #validReactionPage(body) {
    const { reactionCursor, nextReaction, reactions } = body;
    const advances = () => {
      if (reactionCursor === null) return true;
      const position = nextReaction.findIndex((part, index) => part !== reactionCursor[index]);
      return position >= 0 && nextReaction[position] > reactionCursor[position];
    };
    return fields(body, ['comments', 'reactionCursor', 'nextReaction', 'reactions']) &&
      Array.isArray(body.comments) && body.comments.length === 0 &&
      (reactionCursor === null || this.#validReactionCursor(reactionCursor)) &&
      (nextReaction === undefined || this.#validReactionCursor(nextReaction) && advances()) &&
      Array.isArray(reactions) && reactions.length <= REACTION_PAGE && bytes(body) <= REACTION_PAGE_BYTES &&
      reactions.every(row => Array.isArray(row) && row.length === 2 && key(row[0]) && validReactionWire(row[1]));
  }
}
