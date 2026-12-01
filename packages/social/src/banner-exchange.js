import { randomBytes } from 'node:crypto';
import { BANNER_MAX_BASE64, parseBanner } from './banner.js';
import { isKey } from './policy.js';
import { isId, signed } from './validate.js';

export const BANNER_CONTROL = 'soc/all';
export const BANNER_DATA = 'rocket/banner/1';
const POLICY = { verifySignature: true, maxReceiveBytes: 88 * 1024, powDifficulty: 10, powBitsPerKiB: 1 };
const REQUEST = /^[a-f0-9]{24}$/;
const TIMEOUT = 1800;
const MISS_COOLDOWN = 15_000;
const DATA_IDLE = 10_000;

/** Transport and verified cache for the optional, versioned Rocket profile extension. */
export class BannerExchange {
  #requests = new Map();
  #answers = new Map();
  #misses = new Map();
  #rate = new Map();
  #closed = false;
  #open = false;
  #opening;
  #leaving;
  #idle;

  constructor({ transport, store, now, changed, warn }) {
    this.transport = transport;
    this.store = store;
    this.now = now;
    this.changed = changed;
    this.warn = warn;
    this.onMessage = (channel, envelope) => {
      if (this.#closed || channel !== BANNER_CONTROL && channel !== BANNER_DATA) return;
      if (typeof envelope?.message?.t !== 'string' || !envelope.message.t.startsWith('banner_')) return;
      try { this.#receive(envelope); } catch (error) { this.warn(error); }
    };
  }

  start() {
    this.transport.on('message', this.onMessage);
  }

  async close() {
    this.#closed = true;
    this.transport.off('message', this.onMessage);
    clearTimeout(this.#idle);
    for (const request of this.#requests.values()) request.finish(null);
    for (const answer of this.#answers.values()) clearTimeout(answer.timer);
    this.#answers.clear();
    await this.#opening;
    await this.#leaving;
    if (this.#open) await this.transport.leave(BANNER_DATA);
  }

  publish(hash, cardId, announceId) {
    return this.transport.send(BANNER_CONTROL, { t: 'banner_ref', v: 1, hash, cardId, ...(announceId && { announceId }) });
  }

  async fetch(hash) {
    if (this.#closed || !isKey(hash)) return null;
    const stored = this.store.banner(hash);
    if (stored) return stored;
    const pending = this.#requests.get(hash);
    if (pending) return pending.promise;
    if (this.#requests.size >= 4 || this.transport.peerCount?.() === 0 ||
        (this.#misses.get(hash) ?? 0) > performance.now() || !this.#admit('request', 12)) return null;

    let resolve;
    const promise = new Promise(done => { resolve = done; });
    const request = {
      token: randomBytes(12).toString('hex'),
      promise,
      finish: image => {
        clearTimeout(request.timer);
        this.#requests.delete(hash);
        this.#considerLeaving();
        if (!image && !this.#closed) {
          this.#misses.delete(hash);
          this.#misses.set(hash, performance.now() + MISS_COOLDOWN);
          if (this.#misses.size > 64) this.#misses.delete(this.#misses.keys().next().value);
        }
        resolve(image);
      }
    };
    this.#requests.set(hash, request);
    const trySend = retry => {
      try {
        void this.#joinData();
        const sent = this.transport.send(BANNER_CONTROL, { t: 'banner_want', v: 1, hash, request: request.token });
        if (!sent && retry) return request.finish(null);
        request.timer = setTimeout(() => {
          if (retry) request.finish(null);
          else trySend(true);
        }, TIMEOUT).unref();
      } catch (error) {
        request.finish(null);
        this.warn(error);
      }
    };
    trySend(false);
    return promise;
  }

  async #joinData() {
    clearTimeout(this.#idle);
    this.#idle = undefined;
    if (this.#leaving) await this.#leaving;
    if (this.#closed || this.#open) return this.#open && !this.#closed;
    this.#opening ??= Promise.resolve().then(() => this.transport.join(BANNER_DATA, POLICY))
      .then(joined => { this.#open = joined; return joined; })
      .catch(error => { this.warn(error); return false; })
      .finally(() => {
        this.#opening = undefined;
        this.#considerLeaving();
      });
    return this.#opening;
  }

  #considerLeaving() {
    if (this.#closed || !this.#open || this.#idle || this.#requests.size || this.#answers.size) return;
    this.#idle = setTimeout(() => {
      this.#idle = undefined;
      this.#open = false;
      this.#leaving = Promise.resolve().then(() => this.transport.leave(BANNER_DATA))
        .catch(this.warn).finally(() => { this.#leaving = undefined; });
    }, DATA_IDLE).unref();
  }

  #admit(kind, limit) {
    const minute = Math.floor(performance.now() / 60_000);
    let window = this.#rate.get(kind);
    if (window?.minute !== minute) this.#rate.set(kind, window = { minute, count: 0 });
    if (window.count >= limit) return false;
    window.count++;
    return true;
  }

  #receive(e) {
    const m = e?.message, now = this.now(), me = this.transport.publicKey;
    if (e?.channel !== (m?.t === 'banner_blob' ? BANNER_DATA : BANNER_CONTROL) ||
        !isKey(e.from) || !isId(e.id) || !Number.isSafeInteger(e.ts) || e.ts < 0 ||
        e.ts > now + 300_000 || e.origin !== undefined && !isKey(e.origin) ||
        !m || m.v !== 1 || !isKey(m.hash)) return;
    if (m.t === 'banner_ref') {
      if (!isId(m.cardId) || m.announceId !== undefined && !isId(m.announceId) ||
          !Object.keys(m).every(key => ['t', 'v', 'hash', 'cardId', 'announceId'].includes(key)) ||
          e.from !== me && (!this.#admit('ref', 240) || this.store.hidden(e.from)) || !signed(e)) return;
      const changed = this.store.transaction(() => this.store.receiveBannerReference(e, now));
      if (changed) this.changed(e.from);
      return;
    }
    if (e.from === me || e.ts < now - 300_000 || typeof m.request !== 'string' || !REQUEST.test(m.request)) return;
    if (m.t === 'banner_want') {
      if (Object.keys(m).length === 4 && this.#answers.size < 16 && !this.#answers.has(m.request) &&
          this.#admit('want', 120) && !this.store.hidden(e.from) && signed(e)) this.#scheduleAnswer(m);
      return;
    }
    const request = this.#requests.get(m.hash), answer = this.#answers.get(m.request);
    const wanted = request?.token === m.request, answering = answer?.hash === m.hash;
    if (m.t !== 'banner_blob' || !wanted && !answering || Object.keys(m).length !== 5 ||
        typeof m.data !== 'string' || m.data.length > BANNER_MAX_BASE64 || !this.#admit('blob', 120) ||
        this.store.hidden(e.from) || !signed(e)) return;
    const image = parseBanner(m.data);
    if (image?.hash !== m.hash) return;
    if (answering) {
      clearTimeout(answer.timer);
      this.#answers.delete(m.request);
      this.#considerLeaving();
    }
    if (wanted) {
      this.store.cacheBanner(image);
      request.finish(image);
    }
  }

  #scheduleAnswer({ hash, request }) {
    if (!this.store.sql('SELECT 1 FROM social_banner_cache WHERE hash=?').get(hash)) return;
    const owner = this.store.card(this.transport.publicKey)?.banner === hash;
    const opening = this.#joinData();
    const timer = setTimeout(async () => {
      try {
        if (!await opening || this.#answers.get(request)?.timer !== timer || !this.#admit('answer', 16)) return;
        const image = this.store.banner(hash);
        if (image) this.transport.send(BANNER_DATA, {
          t: 'banner_blob', v: 1, hash, request, data: image.bytes.toString('base64')
        });
      } catch (error) { this.warn(error); }
      finally {
        if (this.#answers.get(request)?.timer === timer) this.#answers.delete(request);
        this.#considerLeaving();
      }
    }, owner ? 25 + Math.random() * 50 : 150 + Math.random() * 350).unref();
    this.#answers.set(request, { hash, timer });
  }
}
