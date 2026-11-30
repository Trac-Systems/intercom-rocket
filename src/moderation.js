import { COMMUNITY } from './network.js';
import { DAY, iso, newerRevision, nextRevision, requireThat } from './shared.js';

const callerOwner = 'owner/owner';
const trustWeight = (trust, key) => Math.min(1, (trust.get(key) ?? 0) * 20);

export class Moderation {
  constructor({ sql, me, social, publicEvents, now, post, changed }) {
    Object.assign(this, { sql, me, social, publicEvents, now, post, changed });
  }

  #publicPost(ref) {
    const post = this.post(ref);
    requireThat(post && !post.channel.startsWith(COMMUNITY), 'not_found', 'Unknown public post');
    return post;
  }

  receive({ from, message, id: event, ts }) {
    if (message.kind === 'feedback') {
      if (message.key === this.social.rootKey) return;
      this.sql(`INSERT INTO rocket_peer_feedback(target,id,author,ts,event,active,revision) VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(target,id,author) DO UPDATE SET ts=excluded.ts,event=excluded.event,active=excluded.active,revision=excluded.revision
        WHERE ${newerRevision('rocket_peer_feedback')}`)
        .run(message.key, message.id ?? '', from, ts, event, +message.active, message.revision ?? null);
      return;
    }
    if (message.kind === 'note') {
      this.sql('INSERT OR IGNORE INTO rocket_post_notes VALUES(?,?,?,?,?,?)')
        .run(from, event, message.post.key, message.post.id, message.text, ts);
      return;
    }
    this.sql(`INSERT INTO rocket_note_ratings(key,id,author,helpful,ts,event,active,revision) VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(key,id,author) DO UPDATE SET helpful=excluded.helpful,ts=excluded.ts,event=excluded.event,
      active=excluded.active,revision=excluded.revision WHERE ${newerRevision('rocket_note_ratings')}`)
      .run(message.note.key, message.note.id, from, +!!message.helpful, ts, event, +(message.helpful !== null), message.revision ?? null);
  }

  ownFeedback(key, id = '') {
    return this.sql('SELECT active,ts,revision FROM rocket_peer_feedback WHERE target=? AND id=? AND author=?').get(key, id, this.me);
  }

  feedback({ key, id, remove = false, read = false }) {
    requireThat(!(read && remove), 'invalid_argument', 'Choose either reading or withdrawing feedback');
    const current = this.ownFeedback(key, id);
    if (read) return { active: !!current?.active };
    requireThat(key !== this.me && key !== this.social.rootKey, 'invalid_argument', 'Choose a different account');
    if (id && !remove) this.#publicPost({ key, id });
    if (!!current?.active !== !remove) {
      this.publicEvents.send({ kind: 'feedback', key, ...(id && { id }), active: !remove,
        revision: nextRevision(this.now(), current) });
    }
    if (remove && id && this.sql('UPDATE rocket_signals SET report=0 WHERE key=? AND id=? AND report<>0').run(key, id).changes) {
      this.changed('feed');
    }
    return { sent: true, active: !remove };
  }

  scores({ key, id }, trust) {
    const read = this.sql(`SELECT author FROM rocket_peer_feedback WHERE target=? AND id=? AND ts>=? AND active=1 AND author<>?
      AND NOT EXISTS(SELECT 1 FROM social_hidden h WHERE h.key=author) ORDER BY ts DESC,author LIMIT 128`);
    const since = this.now() - 7 * DAY;
    const own = id => {
      const row = this.ownFeedback(key, id);
      return row?.active && row.ts >= since ? 1 : 0;
    };
    const count = (id, initial) => Math.min(3,
      read.all(key, id, since, this.me).reduce((sum, row) => sum + trustWeight(trust, row.author), initial));
    const ownReport = own(id);
    return { reports: count(id, ownReport), mutes: count('', own('')), ownReport };
  }

  listSubscriptions(caller, { key, id, remove = false }) {
    if (key || id || remove) {
      requireThat(key && id, 'invalid_argument', 'Choose a mute list and its publisher');
      if (remove) this.sql('DELETE FROM rocket_mute_list_subscriptions WHERE caller=? AND key=? AND id=?').run(caller, key, id);
      else {
        const row = this.publicEvents.listRow(key, id);
        requireThat(row?.purpose === 'mute', 'not_found', 'Unknown published mute list');
        requireThat(!this.sql('SELECT 1 FROM rocket_mute_list_subscriptions WHERE caller=? LIMIT 1 OFFSET 19').get(caller),
          'rate_limited', 'Mute list subscription limit reached');
        this.sql('INSERT OR IGNORE INTO rocket_mute_list_subscriptions VALUES(?,?,?)').run(caller, key, id);
      }
      this.changed('feed', 'lists');
    }
    return { lists: this.sql('SELECT key,id FROM rocket_mute_list_subscriptions WHERE caller=? ORDER BY key,id').all(caller)
      .map(({ key, id }) => ({ key, id })) };
  }

  mutedKeys(caller) {
    const rows = this.sql(`SELECT l.members FROM rocket_mute_list_subscriptions s JOIN rocket_lists l USING(key,id)
      WHERE s.caller IN (?,?) AND l.purpose='mute' AND l.removed=0
      AND NOT EXISTS(SELECT 1 FROM social_hidden h WHERE h.key=l.key)`).all(callerOwner, caller);
    const keys = new Set(rows.flatMap(({ members }) => JSON.parse(members)));
    keys.delete(this.me);
    keys.delete(this.social.rootKey);
    return keys;
  }

  note({ key, id, text }) {
    this.#publicPost({ key, id });
    requireThat(!this.sql('SELECT 1 FROM rocket_post_notes WHERE key=? AND target_key=? AND target_id=?').get(this.me, key, id),
      'conflict', 'This account already added a note for the post');
    const result = this.publicEvents.send({ kind: 'note', post: { key, id }, text });
    return { sent: true, note: { key: result.from, id: result.id } };
  }

  ownRating(key, id) {
    return this.sql('SELECT helpful,active,ts,revision FROM rocket_note_ratings WHERE key=? AND id=? AND author=?').get(key, id, this.me);
  }

  rate({ key, id, helpful, remove = false }) {
    requireThat(remove !== (helpful !== undefined), 'invalid_argument', 'Set helpful or withdraw the rating');
    const note = this.sql('SELECT key,target_key,target_id FROM rocket_post_notes WHERE key=? AND id=?').get(key, id);
    requireThat(note, 'not_found', 'Unknown note');
    requireThat(key !== this.me, 'invalid_argument', 'Choose another account’s note');
    if (!remove) this.#publicPost({ key: note.target_key, id: note.target_id });
    const current = this.ownRating(key, id);
    const mine = remove ? null : helpful;
    if ((current?.active ? !!current.helpful : null) !== mine) {
      this.publicEvents.send({ kind: 'note_rate', note: { key, id }, helpful: mine,
        revision: nextRevision(this.now(), current) });
    }
    return { sent: true, mine };
  }

  postState({ key, id }) {
    const note = this.sql('SELECT id FROM rocket_post_notes WHERE key=? AND target_key=? AND target_id=?')
      .get(this.me, key, id);
    const myRating = this.sql(`SELECT r.key,r.id,r.helpful FROM rocket_post_notes n JOIN rocket_note_ratings r USING(key,id)
      WHERE n.target_key=? AND n.target_id=? AND r.author=? AND r.active=1
        AND NOT EXISTS(SELECT 1 FROM social_hidden h WHERE h.key=r.key)
      ORDER BY n.ts DESC,n.id DESC,n.key DESC LIMIT 100`).all(key, id, this.me)
      .map(row => ({ ...row, helpful: !!row.helpful }));
    return { reported: !!this.ownFeedback(key, id)?.active, myNote: note ? { key: this.me, id: note.id } : null, myRating };
  }

  notes({ key, id, limit = 20 }, trust) {
    this.#publicPost({ key, id });
    const rows = this.sql(`SELECT * FROM rocket_post_notes n WHERE target_key=? AND target_id=?
      AND NOT EXISTS(SELECT 1 FROM social_hidden h WHERE h.key=n.key) ORDER BY ts DESC,id DESC,key DESC LIMIT ?`).all(key, id, limit);
    const ratings = this.sql(`SELECT r.author,r.helpful,EXISTS(SELECT 1 FROM rocket_follow_edges f
      WHERE f.author=r.author AND following=1 AND f.ts>=?) AS knownGraph,
      EXISTS(SELECT 1 FROM rocket_follow_edges f WHERE f.author=r.author AND f.target=? AND following=1 AND f.ts>=?) AS linked
      FROM rocket_note_ratings r WHERE r.key=? AND r.id=? AND r.active=1 AND NOT EXISTS(SELECT 1 FROM social_hidden h WHERE h.key=r.author)
      LIMIT 256`);
    const since = this.now() - 7 * DAY;
    const notes = rows.map(row => {
      const votes = ratings.all(since, key, since, row.key, row.id);
      let helpful = 0;
      let trustedHelpful = 0;
      let helpfulWeight = 0;
      let totalWeight = 0;
      const groups = new Set();
      for (const vote of votes) {
        const weight = trustWeight(trust, vote.author);
        totalWeight += weight;
        if (!vote.helpful) continue;
        helpful++;
        if (weight <= 0) continue;
        helpfulWeight += weight;
        trustedHelpful++;
        if (vote.knownGraph) groups.add(vote.linked);
      }
      const bridging = groups.size > 1 && trustedHelpful >= 3 && helpfulWeight >= 2 * totalWeight / 3;
      const mine = this.ownRating(row.key, row.id);
      return { key: row.key, id: row.id, post: { key, id }, at: iso(row.ts), untrustedText: row.text,
        helpful, unhelpful: votes.length - helpful, bridging, mine: mine?.active ? !!mine.helpful : null };
    });
    return { notes };
  }
}
