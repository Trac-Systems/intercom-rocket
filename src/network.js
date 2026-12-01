import { DAY } from './shared.js';

const PUBLIC = 'soc/x';
const DIRECT = 'soc/d/';
export const COMMUNITY = 'soc/c/';
const TRANSIENT = 8;

export class RocketNetwork {
  #joined = new Set();
  #transient = new Map();
  #pending = { public: [], direct: [] };
  #timers = new Map();
  #replayTimer;
  #replayCursor;
  #communityReplay = new Map();
  #lastReplay = -Infinity;
  #lastWant = -Infinity;
  #closed = false;
  #rate = new Map();
  #byAuthor = new Map();

  constructor({ transport, social, now, receive, retry, replay, replayIdentity, communityReplay, log, transaction, batchMs }) {
    this.transport = transport;
    this.social = social;
    this.now = now;
    this.receive = receive;
    this.replay = replay;
    this.replayIdentity = replayIdentity;
    this.communityReplay = communityReplay;
    this.log = log;
    this.transaction = transaction;
    this.inbox = DIRECT + social.publicKey;
    this.onMessage = (channel, envelope) => {
      if (this.#closed || !this.#joined.has(channel) || this.#transient.has(channel) && envelope.from !== social.publicKey) return;
      const now = this.now();
      const metadata = channel === PUBLIC && envelope.message.t === 'rocket_event' &&
        ['list', 'community', 'community_state'].includes(envelope.message.kind);
      if (envelope.ts > now + 300_000 || !metadata && envelope.ts < now - 30 * DAY) return;
      const cap = this.#policy(channel).maxReceiveBytes;
      if (Buffer.byteLength(JSON.stringify(envelope)) > cap) return;
      if (envelope.from === social.publicKey) return this.receive(channel, envelope);
      if (!this.#admit(channel, envelope.from, now)) return;
      if ((channel === PUBLIC || channel.startsWith(COMMUNITY)) && envelope.message.t === 'rocket_want' && envelope.message.v === 1) {
        if (channel === PUBLIC) this.#scheduleReplay();
        else this.#answerCommunity(channel, now);
        return;
      }
      const kind = channel === this.inbox ? 'direct' : 'public';
      const batch = this.#pending[kind];
      batch.push([channel, envelope]);
      if (!batchMs || batch.length >= 128) this.flush(kind);
      else if (!this.#timers.has(kind)) {
        const ms = kind === 'direct' ? Math.min(1000, batchMs) : batchMs;
        this.#timers.set(kind, setTimeout(() => this.flush(kind), ms).unref());
      }
    };
    this.onPeer = count => {
      if (!count || this.#closed) return;
      retry();
      this.#scheduleReplay();
      const now = this.now();
      if (now - this.#lastWant < 60_000) return;
      this.#lastWant = now;
      setTimeout(() => {
        if (!this.#closed) this.transport.send(PUBLIC, { t: 'rocket_want', v: 1 });
      }, 1200).unref();
    };
    this.onSettings = () => {
      for (const channel of this.#joined) this.transport.join(channel, this.#policy(channel)).catch(this.log);
    };
  }

  #policy(channel) {
    const { caps, pow } = this.social.networkSettings();
    const isDirect = channel.startsWith(DIRECT);
    return { verifySignature: true, maxReceiveBytes: isDirect ? 4096 : caps.public,
      powDifficulty: isDirect ? pow.reply : pow.public };
  }

  #admit(channel, author, now) {
    const kind = channel === this.inbox ? 'direct' : 'public';
    const minute = Math.floor(now / 60_000);
    const use = this.#rate.get(kind);
    if (use?.minute !== minute) {
      this.#rate.set(kind, { minute, n: 0 });
      this.#byAuthor.set(kind, new Map());
    }
    const counter = this.#rate.get(kind);
    const authors = this.#byAuthor.get(kind);
    const seen = authors.get(author) ?? 0;
    if (counter.n >= 300 || seen >= (kind === 'direct' ? 24 : 40)) return false;
    counter.n++;
    authors.set(author, seen + 1);
    return true;
  }

  async start(communities) {
    this.transport.on('message', this.onMessage);
    this.transport.on('peer', this.onPeer);
    this.social.on('network-settings', this.onSettings);
    await Promise.all([this.join(PUBLIC), this.join(this.inbox), ...communities.map(id => this.join(COMMUNITY + id))]);
    this.onPeer(this.transport.peerCount());
  }

  peerCount() { return this.transport.peerCount(); }

  async join(channel) {
    if (this.#joined.has(channel)) return true;
    const joined = await this.transport.join(channel, this.#policy(channel));
    if (joined) this.#joined.add(channel);
    return joined;
  }

  async leave(channel) {
    await this.transport.leave(channel);
    this.#joined.delete(channel);
    const replay = this.#communityReplay.get(channel);
    if (replay) clearTimeout(replay.timer);
    this.#communityReplay.delete(channel);
  }

  send(message, channel = PUBLIC) {
    return this.transport.sendEnvelope(channel, { t: 'rocket_event', v: 1, ...message });
  }

  requestCommunity(channel) {
    for (const delay of [750, 6500]) {
      setTimeout(() => {
        if (!this.#closed && this.#joined.has(channel)) this.transport.send(channel, { t: 'rocket_want', v: 1 });
      }, delay).unref();
    }
  }

  #answerCommunity(channel, now) {
    if (now - (this.#communityReplay.get(channel)?.at ?? -Infinity) < 5000) return;
    const timer = setTimeout(() => {
      if (this.#closed || !this.#joined.has(channel)) return;
      try {
        for (const row of this.communityReplay(channel)) this.transport.rebroadcast(JSON.parse(row.envelope));
      } catch (error) {
        this.log(error);
      }
    }, 800 + Math.floor(Math.random() * 800)).unref();
    this.#communityReplay.set(channel, { at: now, timer });
  }

  async sendDirect(recipient, box, canSend = () => true) {
    if (this.#closed) return false;
    const channel = DIRECT + recipient;
    const old = this.#transient.get(channel);
    if (old) {
      clearTimeout(old);
      this.#transient.delete(channel);
    } else if (this.#transient.size >= TRANSIENT) {
      const [eldest, timer] = this.#transient.entries().next().value;
      clearTimeout(timer);
      this.#transient.delete(eldest);
      await this.leave(eldest);
    }
    if (!await this.join(channel) || this.#closed) return false;
    this.#transient.set(channel, setTimeout(() => {
      this.#transient.delete(channel);
      this.leave(channel).catch(this.log);
    }, 30_000).unref());
    return canSend() && this.transport.send(channel, { t: 'rocket_dm', v: 1, box });
  }

  #scheduleReplay() {
    if (this.#replayTimer || this.now() - this.#lastReplay < 45_000) return;
    const step = () => {
      if (this.#closed) return;
      let items = [];
      try {
        if (!this.#replayCursor) this.replayIdentity();
        items = this.replay(this.#replayCursor);
        for (const row of items) {
          if (this.#joined.has(row.channel)) this.transport.rebroadcast(JSON.parse(row.envelope));
        }
      } catch (error) {
        this.log(error);
      }
      if (!items.length) {
        this.#replayCursor = undefined;
        this.#replayTimer = undefined;
        this.#lastReplay = this.now();
        return;
      }
      this.#replayCursor = items.at(-1);
      this.#replayTimer = setTimeout(step, 2500).unref();
    };
    this.#replayTimer = setTimeout(step, 1700).unref();
  }

  flush(kind) {
    clearTimeout(this.#timers.get(kind));
    this.#timers.delete(kind);
    const batch = this.#pending[kind].splice(0);
    if (!batch.length) return;
    try {
      this.transaction(() => {
        for (const [channel, envelope] of batch) this.receive(channel, envelope);
      });
    } catch (error) {
      this.log(error);
    }
  }

  async close() {
    this.#closed = true;
    clearTimeout(this.#replayTimer);
    this.flush('public');
    this.flush('direct');
    this.transport.off('message', this.onMessage);
    this.transport.off('peer', this.onPeer);
    this.social.off('network-settings', this.onSettings);
    for (const timer of this.#transient.values()) clearTimeout(timer);
    for (const replay of this.#communityReplay.values()) clearTimeout(replay.timer);
    await Promise.allSettled([...this.#joined].map(channel => this.leave(channel)));
  }
}
