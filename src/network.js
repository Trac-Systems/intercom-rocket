import { CATCHUP_AGE, CATCHUP_ANSWER_ROWS, CATCHUP_PAGE_INTERVAL, CATCHUP_PAGE_ROWS, RECONNECT_GAP, catchupSince } from '../packages/social/src/catchup.js';
import { MAX_CONTROL, PUBLIC_TYPE, RELAY_PREFIX, ROOM_TYPE } from './relay-wire.js';
import { DAY, fields, time } from './shared.js';

export const PUBLIC = 'soc/x';
const DIRECT = 'soc/d/';
export const COMMUNITY = 'soc/c/';
const TRANSIENT = 8;
const COMMUNITY_ANSWER_INTERVAL = 60_000;

export class RocketNetwork {
  #joined = new Set();
  #transient = new Map();
  #pending = { public: [], direct: [] };
  #timers = new Map();
  #replayTimer;
  #replayCursor;
  #communityReplay = new Map();
  #communityWants = new Map();
  #communityCatchups = new Map();
  #communityAnsweredAt = new Map();
  #communityCatchupTimer;
  #lastCommunityPage = -Infinity;
  #offlineAt;
  #offlineCommunities = new Map();
  #hasHadPeers = false;
  #started = false;
  #lastReplay = -Infinity;
  #lastWant = -Infinity;
  #closed = false;
  #rate = new Map();
  #byAuthor = new Map();

  constructor({ transport, social, now, receive, retry, replay, replayIdentity, publicWant, communityReplay, communityPostTime,
    communityPostPage, log, transaction, batchMs }) {
    this.transport = transport;
    this.social = social;
    this.now = now;
    this.receive = receive;
    this.replay = replay;
    this.replayIdentity = replayIdentity;
    this.communityReplay = communityReplay;
    this.communityPostTime = communityPostTime;
    this.communityPostPage = communityPostPage;
    this.log = log;
    this.transaction = transaction;
    this.inbox = DIRECT + social.publicKey;
    this.onMessage = (channel, envelope) => {
      if (this.#closed || !this.#joined.has(channel) || this.#transient.has(channel) && envelope.from !== social.publicKey) return;
      const now = this.now();
      const relay = channel.startsWith(RELAY_PREFIX);
      if (relay && (envelope.message.t !== ROOM_TYPE || Math.abs(envelope.ts - now) > 60_000)) return;
      const relayStatus = channel === PUBLIC && envelope.message.t === PUBLIC_TYPE;
      const metadata = channel === PUBLIC && envelope.message.t === 'rocket_event' &&
        ['list', 'filter_list_details', 'community', 'community_state'].includes(envelope.message.kind);
      if (envelope.ts > now + 300_000 || !metadata && envelope.ts < now - 30 * DAY) return;
      const cap = this.#policy(channel).maxReceiveBytes;
      const size = Buffer.byteLength(JSON.stringify(envelope));
      if (size > cap) return;
      if (envelope.from === social.publicKey) return this.receive(channel, envelope);
      if (!this.#admit(channel, envelope.from, now, relayStatus, size)) return;
      if (relay) return this.receive(channel, envelope);
      if ((channel === PUBLIC || channel.startsWith(COMMUNITY)) && envelope.message.t === 'rocket_want' && envelope.message.v === 1) {
        if (channel === PUBLIC) {
          publicWant(envelope.from);
          this.#scheduleReplay();
        }
        else if (envelope.message.since === undefined) this.#answerCommunity(channel, now);
        else if (fields(envelope.message, ['t', 'v', 'since']) && time(envelope.message.since)) {
          this.#scheduleCommunityCatchup(channel, envelope.message.since, now);
        }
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
      if (!this.#started || this.#closed) return;
      const now = this.now();
      if (!count) {
        if (this.#offlineAt === undefined) {
          this.#offlineAt = now;
          if (this.#hasHadPeers) this.#offlineCommunities = this.#communityWatermarks();
          clearTimeout(this.#communityCatchupTimer);
          this.#communityCatchupTimer = undefined;
          this.#communityCatchups.clear();
        }
        return;
      }
      if (!this.#hasHadPeers || now - this.#offlineAt >= RECONNECT_GAP) {
        for (const channel of this.#joined) {
          if (channel.startsWith(COMMUNITY)) this.requestCommunity(channel, this.#offlineCommunities.get(channel));
        }
      }
      this.#hasHadPeers = true;
      this.#offlineAt = undefined;
      this.#offlineCommunities.clear();
      for (const [channel, request] of this.#communityWants) this.#sendCommunityWant(channel, request);
      retry();
      this.#scheduleReplay();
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
    if (channel.startsWith(RELAY_PREFIX)) return { verifySignature: true, maxReceiveBytes: MAX_CONTROL, powDifficulty: 6 };
    const { caps, pow } = this.social.networkSettings();
    const isDirect = channel.startsWith(DIRECT);
    return { verifySignature: true, maxReceiveBytes: isDirect ? 8192 : caps.public,
      powDifficulty: isDirect ? pow.reply : pow.public };
  }

  #admit(channel, author, now, relayStatus, size) {
    const room = channel.startsWith(RELAY_PREFIX);
    const kind = room ? channel : relayStatus ? 'relay-status' : channel === this.inbox ? 'direct' : 'public';
    const window = Math.floor(now / (room ? 1_000 : 60_000));
    let counter = this.#rate.get(kind);
    if (counter?.window !== window) {
      counter = { window, n: 0, bytes: 0 };
      this.#rate.set(kind, counter);
      this.#byAuthor.set(kind, new Map());
    }
    const authors = this.#byAuthor.get(kind);
    const seen = authors.get(author) ?? { n: 0, bytes: 0 };
    const total = room ? 768 : 300;
    const perAuthor = room ? 24 : relayStatus ? 20 : kind === 'direct' ? 24 : 40;
    if (counter.n >= total || seen.n >= perAuthor ||
        room && (counter.bytes + size > 512 * 1024 || seen.bytes + size > 96 * 1024)) return false;
    counter.n++;
    counter.bytes += size;
    authors.set(author, { n: seen.n + 1, bytes: seen.bytes + size });
    return true;
  }

  async start(communities) {
    this.transport.on('message', this.onMessage);
    this.transport.on('peer', this.onPeer);
    this.social.on('network-settings', this.onSettings);
    const channels = communities.map(id => COMMUNITY + id);
    this.#offlineCommunities = this.#communityWatermarks(channels);
    await Promise.all([this.join(PUBLIC), this.join(this.inbox), ...channels.map(channel => this.join(channel))]);
    this.#started = true;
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
    this.#rate.delete(channel);
    this.#byAuthor.delete(channel);
    const replay = this.#communityReplay.get(channel);
    if (replay) clearTimeout(replay.timer);
    this.#communityReplay.delete(channel);
    clearTimeout(this.#communityWants.get(channel)?.timer);
    this.#communityWants.delete(channel);
    this.#offlineCommunities.delete(channel);
    this.#communityCatchups.delete(channel);
    this.#communityAnsweredAt.delete(channel);
  }

  send(message, channel = PUBLIC) {
    return this.transport.sendEnvelope(channel, { t: 'rocket_event', v: 1, ...message });
  }

  announceDirectKey(message) {
    return this.transport.send(PUBLIC, message);
  }

  #communityWatermarks(channels = this.#joined) {
    const since = new Map();
    for (const channel of channels) {
      if (channel.startsWith(COMMUNITY)) since.set(channel, catchupSince(this.now(), this.communityPostTime(channel)));
    }
    return since;
  }

  requestCommunity(channel, since = catchupSince(this.now(), this.communityPostTime(channel))) {
    const pending = this.#communityWants.get(channel);
    clearTimeout(pending?.timer);
    const request = { since: Math.min(pending?.since ?? Infinity, since), sent: 0 };
    this.#communityWants.set(channel, request);
    if (this.peerCount()) this.#sendCommunityWant(channel, request);
  }

  #sendCommunityWant(channel, request) {
    if (request.timer) return;
    request.timer = setTimeout(() => {
      request.timer = undefined;
      if (this.#closed || !this.#joined.has(channel) || !this.peerCount()) return;
      const since = Math.max(this.now() - CATCHUP_AGE, request.since);
      this.transport.send(channel, { t: 'rocket_want', v: 1, since });
      if (++request.sent === 2) this.#communityWants.delete(channel);
      else this.#sendCommunityWant(channel, request);
    }, request.sent ? 5750 : 750).unref();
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

  #scheduleCommunityCatchup(channel, since, now) {
    if (since > now) return;
    const from = Math.max(since, now - CATCHUP_AGE);
    const pending = this.#communityCatchups.get(channel);
    if (pending) {
      if (!pending.cursor) {
        pending.since = Math.min(pending.since, from);
        pending.until = now;
      }
      return;
    }
    if (now - (this.#communityAnsweredAt.get(channel) ?? -Infinity) < COMMUNITY_ANSWER_INTERVAL) return;
    this.#communityCatchups.set(channel, { since: from, until: now, remaining: CATCHUP_ANSWER_ROWS });
    this.#queueCommunityPage(800 + Math.floor(Math.random() * 800));
  }

  #queueCommunityPage(delay = 0) {
    if (this.#closed || this.#communityCatchupTimer || !this.#communityCatchups.size) return;
    const wait = this.#lastCommunityPage + CATCHUP_PAGE_INTERVAL - this.now();
    this.#communityCatchupTimer = setTimeout(() => {
      this.#communityCatchupTimer = undefined;
      this.#sendCommunityPage();
      this.#queueCommunityPage();
    }, Math.max(delay, wait)).unref();
  }

  #sendCommunityPage() {
    const next = this.#communityCatchups.entries().next().value;
    if (!next || this.#closed) return;
    if (!this.peerCount()) {
      this.#communityCatchups.clear();
      return;
    }
    const [channel, answer] = next;
    this.#communityCatchups.delete(channel);
    const now = this.now();
    if (!answer.cursor) this.#communityAnsweredAt.set(channel, now);
    try {
      const limit = Math.min(CATCHUP_PAGE_ROWS, answer.remaining);
      const rows = this.communityPostPage(channel, answer.since, answer.until, answer.cursor, limit);
      if (rows.length) this.#lastCommunityPage = now;
      for (const row of rows) this.transport.rebroadcast(JSON.parse(row.envelope));
      answer.remaining -= rows.length;
      if (rows.length === limit && answer.remaining) {
        answer.cursor = rows.at(-1);
        // Rotate channels so one busy community cannot block another community's first page.
        this.#communityCatchups.set(channel, answer);
      }
    } catch (error) {
      this.log(error);
    }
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
    if (!canSend()) return false;
    // Resolve queued packets after joining so a pin learned during the join takes effect.
    const packet = typeof box === 'function' ? box() : box;
    return typeof packet === 'string' && this.transport.send(channel, { t: 'rocket_dm', v: 1, box: packet });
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
    clearTimeout(this.#communityCatchupTimer);
    this.flush('public');
    this.flush('direct');
    this.transport.off('message', this.onMessage);
    this.transport.off('peer', this.onPeer);
    this.social.off('network-settings', this.onSettings);
    for (const timer of this.#transient.values()) clearTimeout(timer);
    for (const replay of this.#communityReplay.values()) clearTimeout(replay.timer);
    for (const request of this.#communityWants.values()) clearTimeout(request.timer);
    await Promise.allSettled([...this.#joined].map(channel => this.leave(channel)));
  }
}
