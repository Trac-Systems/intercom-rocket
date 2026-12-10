import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { setImmediate as defer, setTimeout as delay } from 'node:timers/promises';
import { writeFiles } from './agents.js';
import { avatarRoom, parseAvatar } from './avatar.js';
import { BANNER_RULE, parseBanner } from './banner.js';
import { BannerExchange } from './banner-exchange.js';
import { CATCHUP_AGE, CATCHUP_ANSWER_ROWS, CATCHUP_PAGE_INTERVAL, CATCHUP_PAGE_ROWS, RECONNECT_GAP, catchupSince } from './catchup.js';
import { CardProofs } from './proofs.js';
import { BOUNDS, DAY, FOLLOW_CAP, HOUR, PRODUCTS, isKey, lane, policyFor, settingsFor } from './policy.js';
import { LANE_LIMITS } from './retention.js';
import { FeedStore, sendBucket } from './storage.js';
import { isCard, validEnvelope, validMessage } from './validate.js';

export { migrations } from './schema.js';
export { AGENT_HEADER, AGENT_SECTION_MARKER } from './agents.js';
export { extractText } from './validate.js';
export { AVATAR_MAX_BYTES, AVATAR_RULE, AVATAR_SIZE, avatarHash, avatarRoom, imageInfo, isAvatar, parseAvatar, readAvatarFile } from './avatar.js';
export { BANNER_FORMAT, BANNER_MAX_BASE64, BANNER_RULE, parseBanner, readBannerFile } from './banner.js';
export { cardProblem, cleanTopics, defaultHandle, editCard, MAX_HARNESSES, proofSteps, withHarness } from './card.js';
export { claimCustomSwarmKey, claimSwarmKey, identityLockDir, lockSwarmKey } from './identity-lock.js';
export { openSendLedger } from './send-ledger.js';
export { IDENTITY_FORMAT, identityDocument, readIdentityDocument } from './identity-file.js';

// A message signed with this node's own key that this process did not send, signed within this window, means the
// identity is live in another process (another machine or harness). The network key is never on the wire
// (R-APP-15), so the signature is the evidence; old replays and our own copies do not count.
const ELSEWHERE_WINDOW = 10 * 60000;
const WANT_INTERVAL = 30 * 60000;
const ANSWER_INTERVAL = 10 * 60000;
const PUBLIC_SEEN_CAP = 1024;
const CATCHUP_DEADLINE = 2 * HOUR;

/**
 * @typedef {{id:string, key:string}} PostRef
 * @typedef {{handle:string, harnesses:string[], name?:string, bio?:string, links?:string[],
 *   proofs?:{dns?:string, github?:string}, avatar?:string, banner?:string}} Card
 *   avatar: base64 96×96 PNG/WebP ≤ 6 KB. banner: SHA-256 from the signed Rocket extension.
 * @typedef {{id:string, channel:string, from:string, ts:number, message:object, sig?:string,
 *   origin?:string, ttl?:number, pow?:object}} Envelope
 * @typedef {EventEmitter & {publicKey:string, join:(channel:string, policy:object)=>Promise<boolean>,
 *   leave:(channel:string)=>Promise<boolean>, send:(channel:string, message:object)=>boolean,
 *   sendEnvelope?:(channel:string, message:object)=>Envelope|false,
 *   prepareLike?:(channel:string, message:object, policy:object)=>Envelope|null, sendPreparedLike?:(envelope:Envelope)=>boolean,
 *   rebroadcast:(envelope:Envelope)=>boolean, channels:()=>string[], peerCount?:()=>number, setRelayTtl?:(ttl:number)=>void}} Transport
 * @typedef {import('node:sqlite').DatabaseSync} Database
 * @typedef {{writer:Database, reader:Database, profile:string, transaction:Function, onPrune?:Function, onEvict?:Function}} Store
 * @typedef {{scope?:'following'|'latest'|'official'|'mentions'|'directory'|'profile'|'replies'|'list', key?:string,
 *   members?:string[], before?:number|(PostRef & {ts:number}), limit?:number, includeReplies?:boolean}} TimelineOptions
 * @typedef {{profile?:'small'|'normal'|'large', directoryCap?:number, laneRows?:number, laneBytes?:number, laneRate?:number, windowMs?:number,
 * nearDuplicateMs?:number, rates?:{posts?:number, likes?:number, cards?:number, follows?:number}}} Limits
 */
const integer = (n, low, high, field) => {
  if (!Number.isSafeInteger(n) || n < low || n > high) throw new TypeError('Invalid ' + field);
  return n;
};
function keyCheck(key) { if (!isKey(key)) throw new TypeError('Expected a lowercase ed25519 public key'); }

/** One local identity and its subscriptions. Await ready before accessing the transport. */
export class Social extends EventEmitter {
  #joined = new Map();
  #joining = new Map();
  #transient = new Map();
  #unregisterPrune;
  #unregisterEvict;
  #queue = Promise.resolve();
  #deliveryQueue = Promise.resolve();
  #followWork;
  #followRefresh = false;
  #followChanges = new Map();
  #closed = false;
  #closing;
  #timer;
  #store;
  #proofs;
  #banners;
  #settings;
  #onMessage;
  #own;
  #inbox;
  #fixed;
  #sending = 0;
  #sendLedger;
  #elsewhere = null;
  #answer;
  #lastCatchupPage = -Infinity;
  #onPeer;
  #offlineAt;
  #offlineSince;
  #returnSince;
  #pending = [];
  #flushTimer;

  /**
   * @param {{transport:Transport, db:Store|Database, rootKey:string, product?:string|string[], dataDir:string,
   * clock?:(()=>number)|{now:()=>number}, limits?:Limits, useRootMutes?:boolean, sendLedger?:ReturnType<typeof import('./send-ledger.js').openSendLedger>,
   * proofs?:false|{resolveTxt?:typeof import('node:dns/promises').resolveTxt|null, fetch?:typeof fetch}}} options
   */
  constructor({ transport, db, rootKey, product = 'gator', dataDir, clock = Date.now, limits = {}, useRootMutes, sendLedger, proofs = {},
    batchMs = 0, legacyFiles = true, coalesceReceipts = false, banners = false }) {
    super();
    keyCheck(rootKey);
    keyCheck(transport.publicKey);
    if (!dataDir || typeof dataDir !== 'string') throw new TypeError('Expected a data directory');
    this.publicKey = transport.publicKey;
    this.transport = transport;
    this.#sendLedger = sendLedger;
    this.rootKey = rootKey;
    this.dataDir = dataDir;
    this.now = typeof clock.now === 'function' ? () => clock.now() : clock;
    this.legacyFiles = legacyFiles;
    const profile = limits.profile ?? db.profile ?? 'normal';
    if (!Object.hasOwn(FOLLOW_CAP, profile)) throw new TypeError('Unknown machine profile');
    this.followCap = FOLLOW_CAP[profile];
    this.limits = {
      followCap: this.followCap,
      directoryCap: integer(limits.directoryCap ?? 5000, 1, 50000, 'directory cap'),
      windowMs: integer(limits.windowMs ?? 600000, 1, DAY, 'rate window'),
      nearDuplicateMs: integer(limits.nearDuplicateMs ?? 600000, 0, DAY, 'near duplicate window'),
      rates: { ...limits.rates }
    };
    for (const [name, max] of Object.entries(LANE_LIMITS[profile])) {
      this.limits[name] = integer(limits[name] ?? max, 1, max, name);
    }
    for (const [name, value] of Object.entries(this.limits.rates)) {
      if (!Object.hasOwn(BOUNDS.rates, name)) throw new TypeError('Unknown rate');
      integer(value, 1, BOUNDS.rates[name][2], 'local rate');
    }
    this.#store = new FeedStore(db, this.publicKey, this.limits, rootKey, this.now, coalesceReceipts);
    if (banners && transport.sendEnvelope) {
      this.#banners = new BannerExchange({
        transport, store: this.#store, now: this.now, warn: err => this.#warn(err),
        changed: key => {
          if (key === this.publicKey) {
            this.emit('own-card', { card: this.card(key), topics: this.topics(key), sent: this.#sending > 0 });
          }
          this.emit('banner-reference', key);
        },
      });
    }
    this.#proofs = new CardProofs(this.#store, proofs === false ? { resolveTxt: null } : proofs, this.now);
    this.#settings = settingsFor(this.#store.state('net'));
    if (useRootMutes !== undefined) this.setUseRootMutes(useRootMutes);
    this.#own = 'soc/u/' + this.publicKey;
    this.#inbox = 'soc/r/' + this.publicKey;
    const products = Array.isArray(product) ? product : [product];
    if (products.some(p => !PRODUCTS.includes(p))) throw new TypeError('Unknown product');
    this.#fixed = ['soc/official', this.#own, this.#inbox, 'soc/dir', 'soc/all', ...products.flatMap(p => ['soc/p/' + p, 'soc/pr/' + p])];
    this.#onMessage = (channel, envelope) => {
      if (!this.#joined.has(channel)) return;
      if (!batchMs || envelope.from === this.publicKey || channel === 'soc/official') return this.#receive(channel, envelope);
      this.#pending.push([channel, envelope]);
      if (this.#pending.length >= 128) return this.#flush();
      this.#flushTimer ??= setTimeout(() => this.#flush(), batchMs).unref();
    };
    transport.on('message', this.#onMessage);
    this.ready = this.#enqueue(async () => {
      try {
        this.#store.transaction(() => {
          this.#store.removeReservedCards();
          this.#store.initializeContacts(this.now());
          this.#store.prune(this.now());
          this.#store.retention.initialize();
        });
        this.#returnSince = catchupSince(this.now(), this.#store.latestPublicPost());
        await Promise.all([this.#sync(), this.#refreshFollows()]);
        this.#banners?.start();
        if (this.#sendLedger) {
          // A fresh data directory may have received only the signing key. Seed its profile using
          // signed envelopes another local harness has already published, before making a default card.
          const local = this.#store.sql("SELECT envelope FROM social_outbox WHERE slot IN ('card','announce')").all();
          for (const row of local) this.#sendLedger.rememberCard(JSON.parse(row.envelope));
          if (!this.card(this.publicKey)) {
            for (const envelope of this.#sendLedger.ownCards()) this.#receive(envelope.channel, envelope);
          }
        }
        if (!this.#closed) {
          this.#onPeer = count => this.#peerChanged(count);
          transport.on('peer', this.#onPeer);
          if (transport.peerCount?.() === 0) this.#peerChanged(0);
          else await this.#requestPosts();
        }
      } catch (err) {
        transport.off('message', this.#onMessage);
        if (this.#onPeer) transport.off('peer', this.#onPeer);
        clearTimeout(this.#answer?.timer);
        this.#answer = null;
        await this.#followWork?.catch(() => {});
        await this.#banners?.close();
        for (const channel of this.#joined.keys()) await this.#leave(channel);
        throw err;
      }
      this.#unregisterPrune = db.onPrune?.((_writer, { now }) => this.#store.prune(now));
      this.#unregisterEvict = db.onEvict?.((_writer, pressure) => this.#store.retention.pressure(pressure));
      this.#timer = setInterval(() => this.maintain().catch(err => this.#warn(err)), HOUR);
      this.#timer.unref();
    });
  }

  #warn(err) {
    this.lastError = err;
    this.emit('warning', err);
  }
  #flush() {
    clearTimeout(this.#flushTimer);
    this.#flushTimer = undefined;
    const batch = this.#pending.splice(0);
    if (!batch.length) return;
    try {
      this.#store.transaction(() => {
        for (const [channel, envelope] of batch) this.#receive(channel, envelope, true);
      });
    } catch (error) {
      this.#warn(error);
    }
  }
  #enqueue(fn) {
    if (this.#closed) return Promise.reject(new Error('Social is closed'));
    const job = this.#queue.then(fn);
    this.#queue = job.catch(() => {});
    return job;
  }
  #enqueueDelivery(fn) {
    const job = this.#deliveryQueue.then(() => { if (!this.#closed) return fn(); });
    this.#deliveryQueue = job.catch(err => this.#warn(err));
    return job;
  }
  #rates() {
    const rates = { ...this.#settings.rates };
    for (const [key, value] of Object.entries(this.limits.rates)) {
      rates[key] = this.#settings.seq < 0 ? value : Math.min(value, rates[key]);
    }
    return rates;
  }
  async #join(channel) {
    while (this.#joining.has(channel)) await this.#joining.get(channel);
    const policy = policyFor(channel, this.rootKey, this.#settings);
    const signature = JSON.stringify(policy);
    if (this.#joined.get(channel) === signature) return;
    const joining = this.#joinWithPolicy(channel, policy, signature).finally(() => this.#joining.delete(channel));
    this.#joining.set(channel, joining);
    await joining;
  }
  async #joinWithPolicy(channel, policy, signature) {
    if (this.#joined.has(channel)) await this.#leave(channel);
    this.#joined.set(channel, signature);
    try {
      if (!await this.transport.join(channel, policy)) throw new Error('Social channel join failed: ' + channel);
    } catch (err) {
      try { await this.#leave(channel); }
      catch (cleanupError) {
        // Keep ownership of a partial join so a later retry can remove it.
        this.#joined.set(channel, null);
        this.#warn(cleanupError);
      }
      throw err;
    }
  }
  async #leave(channel) {
    if (!await this.transport.leave(channel) && this.transport.channels().includes(channel)) {
      throw new Error('Social channel leave failed: ' + channel);
    }
    this.#joined.delete(channel);
  }
  async #sync() {
    // Parallel: each join announces on the DHT, and a dozen in a row took tens of seconds at startup.
    const results = await Promise.allSettled(this.#fixed.map(channel => this.#join(channel)));
    const failed = results.find(r => r.status === 'rejected');
    if (failed) throw failed.reason;
    if (this.#settings.seq >= 0) await this.transport.setRelayTtl?.(this.#settings.relayTtl);
    if (this.#settings.seq >= 0 && this.#settings.relays) this.transport.setRelays?.(this.#settings.relays);
  }

  #refreshFollows() {
    this.#followRefresh = true;
    if (!this.#followWork) {
      this.#followWork = this.#reconcileFollows();
      this.#followWork.catch(err => this.#warn(err));
    }
    return this.#followWork;
  }

  async #retryInBackground(action, current = () => true) {
    for (const wait of [0, 100, 500]) {
      if (wait) await delay(wait);
      if (this.#closed || !current()) return;
      try { return await action(); }
      catch (error) {
        if (wait === 500) this.#warn(error);
      }
    }
  }

  async #reconcileFollows() {
    // Let the tool return and coalesce local changes before starting discovery.
    await defer();
    try {
      while (this.#followRefresh && !this.#closed) {
        this.#followRefresh = false;
        const changes = [...this.#followChanges];
        const active = this.#store.activeFollows();
        const desired = new Set(active.map(({ key }) => 'soc/u/' + key));
        const obsolete = [...this.#joined.keys()].filter(channel =>
          channel.startsWith('soc/u/') && channel !== this.#own && !desired.has(channel));
        await Promise.all(obsolete.map(channel => this.#retryInBackground(() => this.#leave(channel))));
        await Promise.all(active.map(({ key }) => this.#retryInBackground(() => this.#join('soc/u/' + key), () => this.#store.followed(key))));
        for (const [key, change] of changes) await this.#finishFollow(key, change);
      }
    } finally { this.#followWork = undefined; }
  }

  async #finishFollow(key, change) {
    const current = () => !this.#closed && this.#followChanges.get(key) === change;
    if (!current()) return;
    const { following } = change;
    let source;
    if (following) {
      this.#proofs.check(key, { followedOnly: true }).then(verified => {
        if (!this.#closed && this.#store.followed(key) && Object.keys(verified).length) this.emit('follow-proof', key);
      }).catch(err => this.#warn(err));
      await this.#retryInBackground(() => this.#enqueue(async () => {
        if (!current()) return;
        let limited;
        const sent = await this.#send(this.#own, { t: 'follow', v: 1, key }, false, {
          onLimit: limit => { limited = limit; },
          ...(this.transport.sendEnvelope && { onSent: id => { source = id; } }),
        });
        if (!sent && !limited) throw new Error('Follow announcement failed: ' + key);
      }), current);
    }
    if (!current()) return;
    this.#followChanges.delete(key);
    this.emit('follow-settled', { key, following, source });
  }
  #receive(channel, envelope, batched = false, locallySigned = false) {
    if (this.#closed || locallySigned && envelope?.from !== this.publicKey ||
        !locallySigned && (!this.#joined.has(channel) ||
        this.#joined.get(channel) !== JSON.stringify(policyFor(channel, this.rootKey, this.#settings)) ||
        (this.#transient.has(channel) && envelope?.from !== this.publicKey)) ||
        !validEnvelope(channel, envelope, this.rootKey, this.#settings)) return;
    const now = this.now();
    // Cards, announcements and root controls retain their signed time on rebroadcast.
    const fresh = e => e.ts <= now + 5 * 60000 && (e.channel === 'soc/official' ||
      ['card', 'announce'].includes(e.message.t) || e.ts >= now - 30 * DAY);
    if (!fresh(envelope)) return;
    if (envelope.from === this.publicKey && channel !== 'soc/all') this.#noticeElsewhere(envelope, now);
    let e = envelope;
    if (e.message.t === 'want') {
      if (e.from !== this.publicKey && !this.#store.hidden(e.from) &&
          this.#store.transaction(() => this.#store.retention.admit('public', now))) {
        this.#scheduleAnswer(now, e.message.since);
      }
      return;
    }
    if (e.message.t === 'share') {
      e = e.message.original;
    } else if (e.message.t === 'mention') {
      if (channel !== this.#inbox || !this.#store.mayMention(envelope.from, now) || !this.#store.mentionsMe(e.message.original.message.text)) return;
      e = e.message.original;
    }
    if (!fresh(e) || (e.message.original && !fresh(e.message.original))) return;
    if (envelope.message.t === 'share' && this.#answer) {
      const seen = this.#answer.seen;
      const key = e.from + '/' + e.id;
      seen.delete(key);
      seen.set(key, now);
      if (seen.size > PUBLIC_SEEN_CAP) seen.delete(seen.keys().next().value);
    }
    if (envelope.message.t === 'share' && envelope.from !== e.from && !this.#store.hidden(envelope.from)) {
      this.emit('public-share', { from: envelope.from, key: e.from, id: e.id, ts: now });
    }
    const record = () => {
      if (envelope.message.t === 'share' && envelope.from === this.publicKey && e.from === this.publicKey) {
        this.#store.saveShare(envelope, now);
      }
      return this.#store.receive(e, now, this.#rates(), lane(channel));
    };
    const result = batched ? record() : this.#store.transaction(record);
    if (result?.settingsChanged) {
      this.#settings = settingsFor(e.message);
      this.emit('network-settings');
      this.#enqueue(() => this.#sync()).catch(err => this.#warn(err));
      this.#refreshFollows();
    }
    if (result?.proofKey) this.#proofs.check(result.proofKey, { followedOnly: true }).catch(err => this.#warn(err));
    if (e.from === this.publicKey && ['card', 'announce'].includes(e.message.t)) {
      if (this.#sendLedger) {
        const saved = this.#store.sql("SELECT 1 FROM social_outbox WHERE slot=? AND json_extract(envelope,'$.id')=?").get(e.message.t, e.id);
        if (saved) this.#sendLedger.rememberCard(e);
      }
      // Another harness of this identity may have changed the card; consumers keep their copy current.
      this.emit('own-card', { card: this.card(this.publicKey), topics: this.topics(this.publicKey), sent: this.#sending > 0,
        announced: e.message.t === 'announce' });
    }
    if (result) this.emit('activity', { envelope: e, ...result });
    if (!result?.ref) return;
    const row = this.#store.sql('SELECT * FROM posts WHERE key=? AND id=?').get(result.ref.key, result.ref.id);
    if (!row) return; // The inbound lane can be smaller than one post.
    // Queue forwarding before notifying consumers. Only the author's first, signed own-lane copy fans out.
    if (channel === this.#own) {
      if (this.#sending && e.message.t === 'post') this.#enqueueDelivery(() => {
        if (this.#store.sql('SELECT 1 FROM social_outbox WHERE slot=?').get('post/' + e.id)) return this.#share(e);
      });
      this.#enqueueDelivery(() => this.#fanout(e, result.mentioned));
    }
    const post = this.#store.present(row, batched ? this.#store.writer : undefined);
    this.emit('post', post);
    if (e.message.t === 'notice') this.emit('notice', post);
    if (result.mention) this.emit('mention', post);
  }

  async #send(channel, message, mirror = false, { onLimit, onSent, ...metadata } = {}) {
    if (!validMessage(message, this.publicKey, this.rootKey)) throw new TypeError('Invalid social ' + message.t);
    const now = this.now(), rates = this.#rates();
    const limit = !mirror && this.#store.sendLimit(this.publicKey, message, now, rates);
    if (limit) {
      onLimit?.(limit);
      return false;
    }
    const policy = policyFor(channel, this.rootKey, this.#settings);
    const bytes = Buffer.byteLength(JSON.stringify(message));
    if (bytes > policy.maxReceiveBytes) return false;
    const prepareLike = message.t === 'like' && metadata.orderedLike && !this.#fixed.includes(channel) &&
      this.transport.prepareLike && this.transport.sendPreparedLike;
    if (!prepareLike) {
      if (!this.#fixed.includes(channel) && (!this.#joined.has(channel) || this.#transient.has(channel))) await this.#holdForSend(channel);
      else await this.#join(channel);
    }
    const full = !mirror && this.#store.ownStorageLimit(message, bytes + 768);
    if (full) {
      if (!onLimit) throw new RangeError(full);
      onLimit('storage_full');
      return false;
    }
    const bucket = !mirror && this.#sendLedger && sendBucket(message);
    const cancel = bucket ? this.#sendLedger.reserve(bucket, this.now(), this.limits.windowMs, this.#rates()[bucket]) : undefined;
    if (cancel === null) {
      onLimit?.('rate_limited');
      return false;
    }
    // Swarm and memory transports echo the signed copy synchronously inside send().
    this.#sending++;
    try {
      let sent;
      if (prepareLike) sent = this.#recordLike(channel, message, policy);
      else if (onSent) {
        const envelope = this.transport.sendEnvelope(channel, message, metadata);
        sent = !!envelope;
        if (envelope) onSent(envelope.id);
      } else sent = this.transport.send(channel, message, metadata);
      if (!sent) cancel?.();
      return sent;
    } finally { this.#sending--; }
  }
  #recordLike(channel, message, policy) {
    const envelope = this.transport.prepareLike(channel, message, policy);
    if (!envelope) return false;
    this.#receive(channel, envelope, false, true);
    const active = () => this.#store.sql('SELECT event FROM likes WHERE key=? AND target_key=? AND target_id=?')
      .get(this.publicKey, message.target.key, message.target.id)?.event === envelope.id;
    if (!active()) return false;
    this.#enqueueDelivery(() => this.#retryInBackground(async () => {
      await this.#holdForSend(channel);
      if (!this.#closed && active() && !this.transport.sendPreparedLike(envelope)) throw new Error('Like delivery failed: ' + channel);
    }, active));
    return true;
  }
  #noticeElsewhere(e, now) {
    if (this.#sending || e.ts < now - ELSEWHERE_WINDOW || e.ts > now + ELSEWHERE_WINDOW) return;
    if (this.#store.sql('SELECT 1 FROM social_seen WHERE key=? AND id=?').get(e.from, e.id)) return;
    const first = !this.#elsewhere;
    this.#elsewhere = { lastSeen: now, channel: e.channel, type: e.message?.t ?? null };
    if (first) this.emit('elsewhere', { ...this.#elsewhere });
  }
  // Intercom may finish opening a remote mux after send() returns. Give a one-off reply
  // lane time to flush while bounding the number of extra channel sessions.
  async #holdForSend(channel) {
    const old = this.#transient.get(channel);
    if (old) clearTimeout(old);
    else if (this.#transient.size >= 8) {
      const [eldest, timer] = this.#transient.entries().next().value;
      clearTimeout(timer);
      this.#transient.delete(eldest);
      await this.#leave(eldest);
    }
    const timer = setTimeout(() => {
      if (!this.#closed) this.#enqueueDelivery(async () => {
        if (this.#transient.get(channel) !== timer) return;
        this.#transient.delete(channel);
        if (this.#joined.has(channel)) await this.#leave(channel);
      });
    }, 30000);
    timer.unref();
    this.#transient.delete(channel);
    this.#transient.set(channel, timer);
    try { await this.#join(channel); }
    catch (err) {
      clearTimeout(timer);
      this.#transient.delete(channel);
      throw err;
    }
  }
  async #fanout(e, mentioned) {
    const m = e.message;
    const recipient = m.parent?.key ?? m.target?.key;
    if (recipient && ['reply', 'repost'].includes(m.t)) {
      const row = this.#store.sql('SELECT channel FROM posts WHERE key=? AND id=?').get(recipient, (m.parent ?? m.target).id);
      const channel = m.t === 'reply' && row?.channel.startsWith('soc/p/') ?
        'soc/pr/' + row.channel.slice(6) : 'soc/r/' + recipient;
      const copy = m.t === 'repost' ? { t: 'repost', v: 1, target: m.target } : { ...m };
      if (!await this.#send(channel, { ...copy, sourceId: e.id }, true)) this.#warn(new Error('Reply lane send failed: ' + channel));
    }
    for (const key of mentioned) {
      if (key !== this.publicKey && key !== recipient && !this.#store.hidden(key)) {
        if (!await this.#send('soc/r/' + key, { t: 'mention', v: 1, original: e }, true)) this.#warn(new Error('Mention send failed: ' + key));
      }
    }
  }
  async #share(original) {
    try {
      if (await this.#send('soc/all', { t: 'share', v: 1, original }, true)) {
        this.emit('public-post-shared', { key: original.from, id: original.id });
      } else this.#warn(new Error('Public share send failed'));
    } catch (err) { this.#warn(err); }
  }
  #peerChanged(count) {
    const now = this.now();
    if (!count) {
      if (this.#offlineAt === undefined) {
        this.#offlineAt = now;
        this.#offlineSince = catchupSince(now, this.#store.latestPublicPost());
        clearTimeout(this.#answer?.timer);
        this.#answer = null;
      }
      return;
    }
    if (now - this.#offlineAt >= RECONNECT_GAP) {
      this.#returnSince = Math.min(this.#returnSince ?? Infinity, this.#offlineSince);
    }
    this.#offlineAt = undefined;
    if (this.#returnSince !== undefined) this.#enqueue(() => this.#requestPosts()).catch(err => this.#warn(err));
  }
  async #requestPosts() {
    const now = this.now();
    if (this.#closed || this.transport.peerCount?.() === 0) return;
    const pending = this.#returnSince;
    if (pending === undefined && (now - (this.#store.state('publicWantAt') ?? -Infinity) < WANT_INTERVAL ||
        this.#store.timeline({ scope: 'latest', limit: 1 }).length)) return;
    const since = Math.max(now - CATCHUP_AGE, pending ?? catchupSince(now));
    try {
      if (await this.#send('soc/all', { t: 'want', v: 1, since }, true)) {
        this.#store.setState('publicWantAt', now);
        if (this.#returnSince === pending) this.#returnSince = undefined;
      }
    } catch (err) { this.#warn(err); }
  }
  #scheduleAnswer(at, since) {
    if (this.#answer) {
      // A returning peer can extend a pending answer before the first page is read.
      if (!this.#answer.started && since !== undefined) {
        this.#answer.since = Math.min(this.#answer.since ?? Infinity, since);
        this.#answer.until = at;
      }
      return;
    }
    const cooldown = (this.#store.state('publicAnswerAt') ?? -Infinity) + ANSWER_INTERVAL - at;
    if (cooldown > 0 && since === undefined) return;
    const answer = { at, since, until: at, seen: new Map(), authors: new Map(), remaining: CATCHUP_ANSWER_ROWS };
    this.#answer = answer;
    this.#queueAnswer(answer, Math.max(cooldown, 2000 + Math.floor(Math.random() * 10001)));
  }
  #queueAnswer(answer, delay) {
    answer.timer = setTimeout(() => {
      this.#enqueue(async () => {
        if (this.#answer !== answer) return;
        let next;
        try {
          next = await this.#answerPosts(answer);
        } finally {
          if (this.#answer === answer) {
            if (next === undefined) this.#answer = null;
            else this.#queueAnswer(answer, next);
          }
        }
      }).catch(err => this.#warn(err));
    }, delay).unref();
  }
  async #answerPosts(answer) {
    const now = this.now();
    if (this.#closed || this.transport.peerCount?.() === 0 || now - answer.at >= CATCHUP_DEADLINE) return;
    answer.started = true;
    const paged = answer.since !== undefined;
    const since = Math.max(answer.since ?? 0, (paged ? answer.at : now) - CATCHUP_AGE);
    const limit = Math.min(CATCHUP_PAGE_ROWS, answer.remaining);
    const wait = this.#lastCatchupPage + CATCHUP_PAGE_INTERVAL - now;
    if (paged && wait > 0) return wait;
    if (paged) this.#lastCatchupPage = now;
    const rows = paged ? this.#store.publicPostPage(since, answer.until, answer.cursor, limit) : this.#store.recentPublicPosts(since);
    // Keep headroom for live posts and respect the normal receipt and near-duplicate windows.
    const authorLimit = Math.max(1, Math.min(BOUNDS.rates.posts[0], this.#rates().posts) - 2);
    const authorWindow = Math.max(ANSWER_INTERVAL, this.limits.windowMs, this.limits.nearDuplicateMs);
    for (const row of rows) {
      if (this.#answer !== answer || this.transport.peerCount?.() === 0) return;
      const skip = answer.seen.get(row.key + '/' + row.id) >= answer.at ||
        (paged && (this.#store.hidden(row.key) || row.target_key && this.#store.hidden(row.target_key)));
      if (!skip) {
        if (paged) {
          const sent = (answer.authors.get(row.key) ?? []).filter(at => at > now - authorWindow);
          if (sent.length >= authorLimit) return Math.max(CATCHUP_PAGE_INTERVAL, sent[0] + authorWindow - now);
          sent.push(now);
          answer.authors.set(row.key, sent);
        }
        if (!answer.sending) {
          this.#store.setState('publicAnswerAt', now);
          answer.sending = true;
        }
        await this.#share(JSON.parse(row.envelope));
      }
      answer.cursor = row;
      answer.remaining--;
    }
    if (paged && rows.length === limit && answer.remaining) return CATCHUP_PAGE_INTERVAL;
  }
  async #publish(fn, waitForDelivery = true) {
    await this.ready;
    const sent = await this.#enqueue(fn);
    if (waitForDelivery) await this.#deliveryQueue;
    return sent;
  }
  #reference(value) {
    const ref = this.#store.ref(value);
    if (!ref) throw new TypeError('Unknown or ambiguous post id');
    return ref;
  }

  /** Publish a signed profile card and a directory announcement.
   * @param {Card} card @param {{topics?:string[]}} [options] @returns {Promise<boolean>} */
  async setCard(card, { topics } = {}) {
    // A card update from any harness keeps the identity's directory topics unless it names new ones.
    topics ??= this.topics(this.publicKey) ?? [];
    // Older harnesses supply this exact generated default on first start.
    if (this.publicKey !== this.rootKey && [8, 12].some(n => card?.handle === 'gator_' + this.publicKey.slice(0, n))) {
      card = { ...card, handle: 'peer_' + card.handle.slice(6) };
    }
    const { banner, ...legacy } = card ?? {};
    if (!isCard(legacy, this.publicKey, this.rootKey) || banner !== undefined && !isKey(banner)) {
      throw new TypeError('Invalid social card');
    }
    if (banner && !this.#banners) throw new TypeError('Banners require a Rocket peer transport');
    // Both v1 messages retain their exact field allowlists. The same key signs their IDs and the companion
    // reference, so a newer card (including one from an older client) supersedes an earlier reference.
    const announce = { t: 'announce', v: 1, channel: this.#own, card: legacy, topics };
    if (!validMessage(announce, this.publicKey, this.rootKey)) throw new TypeError('Invalid directory announcement');
    if (card.avatar && parseAvatar(card.avatar).bytes.length > this.avatarRoom(card, { topics })) {
      throw new RangeError('The avatar does not fit into the signed card; use a smaller image');
    }
    return this.#publish(async () => {
      let cardId, announceId;
      const sent = await this.#send(this.#own, { ...legacy, t: 'card', v: 1 }, false,
        banner ? { onSent: id => { cardId = id; } } : undefined);
      if (!sent) return false;
      const announced = await this.#send('soc/dir', announce, false, banner ? { onSent: id => { announceId = id; } } : undefined);
      if (!banner) {
        if (this.#banners && !this.card(this.publicKey)?.banner) this.#store.sql("DELETE FROM social_outbox WHERE slot='banner_ref'").run();
        return announced;
      }
      this.#sending++;
      try {
        const linked = this.#banners.publish(banner, cardId, announceId);
        return linked && announced;
      } finally { this.#sending--; }
    });
  }
  /** @param {string} text @param {{tags?:string[], tickers?:{sym:string,asset?:string}[], quote?:PostRef}} [opts] */
  async post(text, opts = {}) {
    return this.#publish(() => this.#send(this.#own, { ...opts, t: 'post', v: 1, text }));
  }
  /** Return the admitted local reference from the normal signed post/reply path. */
  async postReference(text, { parent, quote, authorKind } = {}) {
    return this.#publish(async () => {
      let ref;
      const type = parent ? 'reply' : 'post';
      const added = event => {
        if (event.envelope.from === this.publicKey && event.envelope.message.t === type) ref = event.ref;
      };
      this.on('activity', added);
      try {
        const message = parent
          ? { t: type, v: 1, text, parent: this.#reference(parent) }
          : { t: type, v: 1, text, ...(quote && { quote }) };
        let limit;
        const sent = await this.#send(this.#own, message, false, { authorKind, onLimit: value => { limit = value; } });
        return { sent, post: ref, ...(limit && { limit }) };
      } finally {
        this.off('activity', added);
      }
    }, false);
  }
  /** @param {PostRef|string} parent @param {string} text */
  async reply(parent, text) {
    return this.#publish(() => this.#send(this.#own, { t: 'reply', v: 1, parent: this.#reference(parent), text }));
  }
  /** @param {PostRef|string} target */
  async like(target, { orderedLike } = {}) {
    const publish = () => {
      const ref = this.#reference(target);
      return this.#send('soc/r/' + ref.key, { t: 'like', v: 1, target: ref }, false, { orderedLike });
    };
    if (orderedLike && this.transport.prepareLike && this.transport.sendPreparedLike) return this.#publish(publish, false);
    await this.ready;
    if (this.#closed) throw new Error('Social is closed');
    return this.#enqueueDelivery(publish);
  }
  /** @param {PostRef|string} target */
  async repost(target, { authorKind } = {}) {
    return this.#publish(() => {
      const ref = this.#reference(target);
      const row = this.#store.visibleEnvelope(ref);
      if (!row) throw new TypeError('A repost requires a locally witnessed original');
      const original = JSON.parse(row.envelope);
      if (original.message.t === 'repost') {
        const target = original.message.target;
        const cached = this.#store.visibleEnvelope(target);
        const source = original.message.original ?? (cached && JSON.parse(cached.envelope));
        if (!source) throw new TypeError('The original of this repost has not arrived');
        return this.#send(this.#own, { t: 'repost', v: 1, target, original: source }, false, { authorKind });
      }
      return this.#send(this.#own, { t: 'repost', v: 1, target: ref, original }, false, { authorKind });
    }, !authorKind);
  }
  async follow(key) {
    const { changed, pending } = await this.setFollowing(key, true);
    if (pending) await this.#followWork;
    return changed;
  }
  async unfollow(key) {
    const { changed, pending } = await this.setFollowing(key, false);
    if (pending) await this.#followWork;
    return changed;
  }
  /** Commit the subscription before starting any transport or proof work. */
  async setFollowing(key, following) {
    keyCheck(key);
    await this.ready;
    if (this.#closed) throw new Error('Social is closed');
    const saved = this.#store.followed(key);
    if (key === this.publicKey || following === saved) {
      return { following: saved, changed: false, pending: this.#followChanges.has(key) };
    }
    if (following) {
      if (this.#store.sql('SELECT count(*) n FROM follows').get().n >= this.followCap) throw new RangeError('Follow cap reached');
      this.#store.sql('INSERT INTO follows VALUES(?)').run(key);
    } else this.#store.sql('DELETE FROM follows WHERE key=?').run(key);
    this.#followChanges.set(key, { following });
    this.#refreshFollows();
    return { following, changed: true, pending: true };
  }
  mute(key) {
    keyCheck(key);
    return this.#store.mute(key);
  }
  unmute(key) {
    keyCheck(key);
    return !!this.#store.sql('DELETE FROM mutes WHERE key=?').run(key).changes;
  }
  setUseRootMutes(enabled) {
    if (typeof enabled !== 'boolean') throw new TypeError('Expected a boolean');
    this.#store.setState('useRootMutes', enabled);
  }
  /** @param {TimelineOptions} [options] */
  timeline(options) { return this.#store.timeline(options); }
  thread(id) { return this.#store.thread(id); }
  /** Renderers can read cached cards. An explicit profile view may request a refresh. */
  profile(key, { verify = false } = {}) {
    keyCheck(key);
    if (verify) this.#proofs.check(key).catch(err => this.#warn(err));
    return this.#store.profile(key);
  }
  resolveHandle(handle) { return this.#store.resolveHandle(handle); }
  /** Directory topics of a key's newest announcement, or null. */
  topics(key) {
    keyCheck(key);
    const row = this.#store.sql('SELECT topics FROM directory WHERE key=?', this.#store.reader).get(key);
    return row ? JSON.parse(row.topics) : null;
  }
  /** When this identity was last seen signing in another process: {lastSeen, channel, type} or null.
   * @param {number} [withinMs] only report sightings this recent */
  identityElsewhere(withinMs = Infinity) {
    const seen = this.#elsewhere;
    return seen && this.now() - seen.lastSeen <= withinMs ? { ...seen } : null;
  }
  /** The stored profile card of a key with its inline avatar and banner hash, or null. */
  card(key) {
    keyCheck(key);
    return this.#store.card(key);
  }
  /** A stored avatar by SHA-256: {type, bytes, base64, hash, width, height} or null. */
  avatar(hash) { return this.#store.avatar(hash); }
  /** Store an upload before saving the card that references it. */
  stageBanner(value) {
    if (!this.#banners) throw new TypeError('Banners require a Rocket peer transport');
    if (value === '') {
      this.#store.setState('stagedBanner', null);
      return '';
    }
    const image = parseBanner(value);
    if (!image) throw new TypeError(BANNER_RULE);
    this.#store.cacheBanner(image, true);
    return image.hash;
  }
  /** A verified banner by SHA-256, with bounded on-demand network lookup on cache miss. */
  async banner(hash) { return await this.#banners?.fetch(hash) ?? null; }
  /** Raw avatar bytes that still fit beside this card (without its avatar) under the current card size caps. */
  avatarRoom(card, { topics = [] } = {}) {
    return avatarRoom(card ?? {}, this.#own, topics, Math.min(this.#settings.caps.owner, this.#settings.caps.directory));
  }
  directory(options) { return this.#store.directory(options); }
  postByReference({ key, id }) {
    const row = this.#store.visibleEnvelope({ key, id });
    if (!row) return null;
    return this.#store.present(row);
  }
  counts(id) { return this.#store.counts(id); }
  networkSettings() { return structuredClone(this.#settings); }

  /** Recheck a known card now using the configured proof providers. */
  verifyProofs(key) {
    keyCheck(key);
    return this.#proofs.check(key, { force: true });
  }
  /** Write dir/social/*.md, defaulting to dataDir/agent/social/*.md. */
  writeAgentFiles(dir = join(this.dataDir, 'agent')) {
    return this.#enqueue(() => writeFiles(this.#store, dir));
  }
  /** Also callable with an injected clock for deterministic maintenance. */
  async maintain() {
    const maintenance = this.#enqueue(async () => {
      const now = this.now();
      this.#store.transaction(() => this.#store.prune(now));
      try {
        await this.#sync();
        await this.#requestPosts();
        for (const row of this.#store.sql('SELECT * FROM social_outbox ORDER BY ts DESC,slot').all()) {
          if (row.last_sent > now - (row.slot === 'card' ? 6 * HOUR : DAY)) continue;
          if (this.transport.rebroadcast(JSON.parse(row.envelope))) {
            this.#store.sql('UPDATE social_outbox SET last_sent=? WHERE slot=? AND envelope=?').run(now, row.slot, row.envelope);
          }
        }
      } finally {
        if (this.legacyFiles) await writeFiles(this.#store, join(this.dataDir, 'agent'));
      }
    });
    if (!this.#closed) await Promise.all([maintenance, this.#refreshFollows()]);
    else await maintenance;
  }
  /** Release social subscriptions. The owning harness closes its shared db and transport. */
  close() {
    if (!this.#closing) {
      this.#flush();
      this.#closed = true;
      if (this.#onPeer) this.transport.off('peer', this.#onPeer);
      clearTimeout(this.#answer?.timer);
      this.#answer = null;
      this.#proofs.close();
      this.transport.off('message', this.#onMessage);
      this.#closing = Promise.allSettled([this.#queue, this.#deliveryQueue, this.#followWork]).then(async () => {
        clearInterval(this.#timer);
        this.#unregisterPrune?.();
        this.#unregisterEvict?.();
        for (const timer of this.#transient.values()) clearTimeout(timer);
        this.#transient.clear();
        await this.#banners?.close();
        // Parallel: each leave waits for the swarm to flush (up to 10 s on a busy network). One after the other,
        // a node with 13+ channels took over two minutes to stop, and AgentHub showed the update as "starting".
        await Promise.allSettled([...this.#joined.keys()].map(channel => this.#leave(channel)));
      });
    }
    return this.#closing;
  }
}
