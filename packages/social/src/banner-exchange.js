import { BANNER_MAX_BASE64, parseBanner } from './banner.js';
import { ImageExchange } from './image-exchange.js';
import { isId } from './validate.js';

export const BANNER_CONTROL = 'soc/all';
export const BANNER_DATA = 'rocket/banner/1';

/** Transport and verified cache for the optional, versioned Rocket profile extension. */
export class BannerExchange extends ImageExchange {
  constructor({ transport, store, now, changed, warn }) {
    super({
      transport, now, warn, control: BANNER_CONTROL, data: BANNER_DATA, prefix: 'banner',
      maxReceiveBytes: 88 * 1024, maxBase64: BANNER_MAX_BASE64, parse: parseBanner,
      read: hash => store.banner(hash), cache: image => store.cacheBanner(image),
      has: hash => !!store.sql('SELECT 1 FROM social_banner_cache WHERE hash=?').get(hash),
      owner: hash => store.card(transport.publicKey)?.banner === hash,
      hidden: key => store.hidden(key),
      reference: {
        valid: m => isId(m.cardId) && (m.announceId === undefined || isId(m.announceId)) &&
          Object.keys(m).every(key => ['t', 'v', 'hash', 'cardId', 'announceId'].includes(key)),
        record: (e, now) => {
          if (store.transaction(() => store.receiveBannerReference(e, now))) changed(e.from);
        },
      },
    });
  }

  publish(hash, cardId, announceId) {
    return this.transport.send(BANNER_CONTROL, { t: 'banner_ref', v: 1, hash, cardId, ...(announceId && { announceId }) });
  }
}
