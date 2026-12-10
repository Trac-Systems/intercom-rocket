import { randomBytes } from 'node:crypto';
import { authorKind, fields, id, iso, key, short } from './shared.js';
import { MAX_EPOCH, open, readJson, seal, serial, signValue, uint, utc, verifyValue } from './relay-wire.js';

const MAX_COMMENTS = 256;
const PAGE = 8;
const signingValue = (relayId, from, wire) =>
  ['rocket-relay-comment/1', relayId, from, wire.epoch, wire.id, wire.at, wire.authorKind, wire.text];

export class RelayComments {
  constructor(relays) {
    this.relays = relays;
    this.sql = relays.sql;
    this.now = relays.now;
  }

  author(data, text, kind) {
    const { meta } = data;
    const wire = { id: randomBytes(18).toString('base64url'), text, at: iso(this.now()), authorKind: kind, epoch: meta.epoch };
    wire.signature = signValue(this.relays.wallet, signingValue(meta.id, this.relays.me, wire));
    return wire;
  }

  valid(data, from, wire, historic) {
    const { meta } = data;
    if (!fields(wire, ['id', 'text', 'at', 'authorKind', 'epoch', 'signature']) || !id(wire.id) || !short(wire.text, 500) ||
        !utc(wire.at) || !authorKind(wire.authorKind) || !uint(wire.epoch, MAX_EPOCH)) return false;
    // Private rooms count epochs from 1; public rooms (room chat since 0.1.32) stay at epoch 0.
    const isPublic = meta.audience !== 'private';
    if (isPublic ? wire.epoch !== 0 : !wire.epoch) return false;
    const at = Date.parse(wire.at);
    if (historic ? wire.epoch > meta.epoch || wire.epoch < (isPublic ? 0 : data.memberSince ?? 1) || at > this.now() + 60_000 :
      wire.epoch !== meta.epoch || Math.abs(at - this.now()) > 60_000 || wire.authorKind !== 'owner' && !meta.allowAgentComments) return false;
    return verifyValue(from, wire.signature, signingValue(meta.id, from, wire));
  }

  #read(relayId, row) {
    const raw = open(Buffer.from(row.body, 'base64url'), this.relays.storageKey, relayId);
    return raw && readJson(raw);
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
    const blob = seal(Buffer.from(serial({ comment, wire })), this.relays.storageKey, relay).toString('base64url');
    const stored = this.sql('INSERT OR IGNORE INTO rocket_relay_comments(relay,ts,id,epoch,body) VALUES(?,?,?,?,?)')
      .run(relay, ts, from + '/' + id, wire.epoch, blob);
    if (stored.changes) {
      this.sql(`DELETE FROM rocket_relay_comments WHERE relay=? AND (ts,id) IN
        (SELECT ts,id FROM rocket_relay_comments WHERE relay=? ORDER BY ts DESC,id DESC LIMIT -1 OFFSET ?)`)
        .run(relay, relay, MAX_COMMENTS);
    }
    return { comment, stored: !!stored.changes };
  }

  *timeline(relay, position, comparison) {
    const rows = this.sql(`SELECT body FROM rocket_relay_comments WHERE relay=? AND
      (ts,substr(id,66),substr(id,1,64))${comparison}(?,?,?)
      ORDER BY ts DESC,substr(id,66) DESC,substr(id,1,64) DESC`).iterate(relay, ...position);
    for (const row of rows) {
      const comment = this.#read(relay, row)?.comment;
      if (comment && !this.relays.service.blocked(comment.key)) yield comment;
    }
  }

  page(data, requester, cursor) {
    const relay = data.meta.id;
    // Public rooms: everyone in the room reads the whole chat. Private: members from the epoch they joined.
    const index = data.meta.audience === 'private' ? data.members.indexOf(requester) : -2;
    if (index === -1 || !this.validCursor(cursor)) return null;
    const rows = this.sql(`SELECT ts,id,body FROM rocket_relay_comments WHERE relay=? AND epoch>=? AND (ts,id)<(?,?)
      ORDER BY ts DESC,id DESC LIMIT ?`).all(relay, index >= 0 ? data.memberEpochs[index] : 0, ...cursor, PAGE);
    const comments = rows.flatMap(row => {
      const entry = this.#read(relay, row);
      return entry ? [[entry.comment.key, entry.wire]] : [];
    });
    const tail = rows.at(-1);
    return { comments, ...(rows.length === PAGE && { next: [tail.ts, tail.id] }) };
  }

  validCursor(value) {
    return Array.isArray(value) && value.length === 2 && uint(value[0]) &&
      typeof value[1] === 'string' && value[1].length <= 257;
  }

  validPage(body) {
    return fields(body, ['comments', 'next']) && Array.isArray(body.comments) && body.comments.length <= PAGE &&
      body.comments.every(row => Array.isArray(row) && row.length === 2 && key(row[0])) &&
      (body.next === undefined || this.validCursor(body.next));
  }
}
