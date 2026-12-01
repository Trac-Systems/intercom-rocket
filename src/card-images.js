import { ImageExchange } from '../packages/social/src/image-exchange.js';
import { CARD_IMAGE_BASE64, parseCardImage } from './card-thumbnail.js';

const PREVIEW_COUNT = 60;
const PREVIEW_AGE = 5 * 60_000;
export const CARD_CONTROL = 'soc/all';
export const CARD_DATA = 'rocket/card/1';

export class CardImages {
  #exchange;
  #staged = new Map();

  constructor({ sql, store, transport, now, log, visible, hidden }) {
    Object.assign(this, { sql, store, visible });
    this.#exchange = new ImageExchange({
      transport, now, warn: log, control: CARD_CONTROL, data: CARD_DATA, prefix: 'card',
      maxReceiveBytes: 56 * 1024, maxBase64: CARD_IMAGE_BASE64, parse: parseCardImage,
      read: hash => visible(hash) ? this.#read(hash) : null, cache: image => this.cache(image),
      has: hash => !!sql('SELECT 1 FROM rocket_card_images WHERE hash=?').get(hash) && visible(hash),
      owner: hash => !!sql('SELECT owned FROM rocket_card_images WHERE hash=?').get(hash)?.owned,
      hidden,
    });
  }

  start() { this.#exchange.start(); }

  async close() {
    this.#staged.clear();
    await this.#exchange.close();
  }

  stage(caller, image) {
    const key = caller + '/' + image.hash;
    this.#staged.delete(key);
    this.#staged.set(key, { image, expires: performance.now() + PREVIEW_AGE });
    if (this.#staged.size > PREVIEW_COUNT) this.#staged.delete(this.#staged.keys().next().value);
  }

  async fetch(hash, caller) {
    const key = caller + '/' + hash;
    const staged = this.#staged.get(key);
    if (staged?.expires > performance.now()) return staged.image;
    if (staged) this.#staged.delete(key);
    if (!this.visible(hash)) return null;
    const image = await this.#exchange.fetch(hash);
    return image && this.visible(hash) ? image : null;
  }

  #read(hash) {
    const row = this.sql('SELECT bytes FROM rocket_card_images WHERE hash=?').get(hash);
    const image = row && parseCardImage(Buffer.from(row.bytes));
    if (image?.hash === hash) return image;
    if (row) this.sql('DELETE FROM rocket_card_images WHERE hash=?').run(hash);
    return null;
  }

  cache(image, owned = false) {
    this.store.transaction(() => {
      const current = this.sql('SELECT owned FROM rocket_card_images WHERE hash=?').get(image.hash);
      const local = +(owned || !!current?.owned);
      this.sql('INSERT OR REPLACE INTO rocket_card_images VALUES(?,?,?)').run(image.hash, image.bytes, local);
      this.sql(`DELETE FROM rocket_card_images WHERE rowid IN (SELECT rowid FROM rocket_card_images
        WHERE owned=? ORDER BY rowid DESC LIMIT -1 OFFSET ?)`).run(local, local ? 512 : 128);
    });
  }
}
