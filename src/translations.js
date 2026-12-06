// Post translations by the owner's agent: the page asks for one, the agent's routine translates the queue.
// Browsers with an on-device translator never get here; the page translates those itself.
import { DAY, UNTRUSTED, digest, iso, requireThat, short } from './shared.js';

export const TRANSLATE_QUEUE_BATCH = 20;
export const TRANSLATE_SUBMIT_BATCH = 20;
export const TRANSLATION_MAX = 2000;
const PENDING_CAP = 50;
const PENDING_AGE = 7 * DAY;
const KEEP_AGE = 30 * DAY;

export class Translations {
  constructor({ sql, now, changed, post }) {
    Object.assign(this, { sql, now, changed, post });
  }

  #text(ref) {
    const post = this.post(ref);
    const text = post?.untrustedText;
    return typeof text === 'string' && text.trim() ? text : null;
  }

  #prune() {
    const now = this.now();
    this.sql('DELETE FROM rocket_translations WHERE requested_at<?').run(now - KEEP_AGE);
    this.sql('DELETE FROM rocket_translations WHERE done_at IS NULL AND requested_at<?').run(now - PENDING_AGE);
  }

  #pending() {
    return this.sql('SELECT key,id,lang,source,requested_at FROM rocket_translations WHERE done_at IS NULL AND requested_at>=? ' +
      'ORDER BY requested_at,key,id,lang').all(this.now() - PENDING_AGE);
  }

  status() { return { pending: this.#pending().length }; }

  request({ key, id, lang }) {
    const text = this.#text({ key, id });
    requireThat(text, 'not_found', 'This post has no text to translate');
    const source = digest(text);
    const row = this.sql('SELECT * FROM rocket_translations WHERE key=? AND id=? AND lang=?').get(key, id, lang);
    if (row?.source === source && row.done_at !== null) {
      return { status: 'done', lang, from: row.from_lang, text: row.text, at: iso(row.done_at) };
    }
    if (row?.source !== source || row.done_at !== null) {
      this.#prune();
      const pending = this.#pending();
      if (pending.length >= PENDING_CAP) {
        const oldest = pending[0];
        this.sql('DELETE FROM rocket_translations WHERE key=? AND id=? AND lang=?').run(oldest.key, oldest.id, oldest.lang);
      }
      this.sql(`INSERT INTO rocket_translations(key,id,lang,source,requested_at,text,from_lang,done_at) VALUES(?,?,?,?,?,NULL,NULL,NULL)
        ON CONFLICT(key,id,lang) DO UPDATE SET source=excluded.source,requested_at=excluded.requested_at,
        text=NULL,from_lang=NULL,done_at=NULL`).run(key, id, lang, source, this.now());
      this.changed('translations', 'status');
    }
    return { status: 'pending', lang };
  }

  queue({ limit = TRANSLATE_QUEUE_BATCH } = {}) {
    const items = [];
    for (const row of this.#pending()) {
      const text = this.#text(row);
      if (!text) {
        this.sql('DELETE FROM rocket_translations WHERE key=? AND id=? AND lang=?').run(row.key, row.id, row.lang);
        continue;
      }
      if (digest(text) !== row.source) {
        this.sql('UPDATE rocket_translations SET source=? WHERE key=? AND id=? AND lang=?').run(digest(text), row.key, row.id, row.lang);
      }
      items.push({ post: { key: row.key, id: row.id }, lang: row.lang, untrustedText: text, requestedAt: iso(row.requested_at) });
      if (items.length === limit) break;
    }
    return { notice: UNTRUSTED, queueSize: this.#pending().length, items };
  }

  submit({ translations }) {
    const seen = new Set(translations.map(t => `${t.key}/${t.id}/${t.lang}`));
    requireThat(seen.size === translations.length, 'invalid_argument', 'Submit each queue item once per batch');
    const prepared = translations.map(({ key, id, lang, text, from }) => {
      text = text.trim();
      requireThat(short(text, TRANSLATION_MAX), 'invalid_argument', 'Enter the translated text');
      const row = this.sql('SELECT source,done_at FROM rocket_translations WHERE key=? AND id=? AND lang=?').get(key, id, lang);
      requireThat(row && row.done_at === null, 'not_found', 'No translation was requested for this post');
      const current = this.#text({ key, id });
      requireThat(current && digest(current) === row.source, 'conflict', 'The post changed; read the queue again');
      return { key, id, lang, text, from: from ?? null };
    });
    const at = this.now();
    const save = this.sql('UPDATE rocket_translations SET text=?,from_lang=?,done_at=? WHERE key=? AND id=? AND lang=?');
    for (const t of prepared) save.run(t.text, t.from, at, t.key, t.id, t.lang);
    this.changed('translations', 'status');
    return { saved: prepared.length, queueSize: this.#pending().length };
  }
}
