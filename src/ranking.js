import { requireCallerRoom } from './storage-limits.js';
import { DAY, IMPRESSION_WINDOW, refKey, requireThat } from './shared.js';
import { extractText } from '../packages/social/src/validate.js';

export const WEIGHTS = Object.freeze({
  reply: 5, quote: 5, share: 2.118, repost: 1, like: 0.708, click: 0.274, link: 0.2, dwell: 0.05, report: -234,
});
const AGE = 48 * 60 * 60_000;
const CANDIDATES = 300;
const TELEPORT = 0.2;
// min(4, log2(1 + n)) without SQLite math functions: Node 22.13's bundled SQLite has no log2. The value reaches 4 at n = 15.
const ENGAGEMENT_LOG = `CASE ${Array.from({ length: 14 }, (_, i) => `WHEN e.n<=${i + 1} THEN ${Math.log2(i + 2)}`).join(' ')} ELSE 4.0 END`;

function trustFrom(edges, seeds) {
  const outgoing = new Map();
  for (const { author, target, strength = 1 } of edges) {
    if (author === target) continue;
    const neighbors = outgoing.get(author) ?? new Map();
    if (neighbors.size >= 200 && !neighbors.has(target)) continue;
    neighbors.set(target, (neighbors.get(target) ?? 0) + strength);
    outgoing.set(author, neighbors);
  }
  const initial = new Map(seeds.map(seed => [seed, 1 / seeds.length]));
  let trust = initial;
  for (let i = 0; i < 9; i++) {
    const next = new Map([...initial].map(([seed, weight]) => [seed, TELEPORT * weight]));
    let dangling = 0;
    for (const [author, weight] of trust) {
      const neighbors = outgoing.get(author);
      if (!neighbors?.size) { dangling += weight; continue; }
      const total = [...neighbors.values()].reduce((sum, n) => sum + n, 0);
      for (const [target, strength] of neighbors) {
        next.set(target, (next.get(target) ?? 0) + weight * (1 - TELEPORT) * strength / total);
      }
    }
    for (const [seed, weight] of initial) next.set(seed, next.get(seed) + (1 - TELEPORT) * dangling * weight);
    trust = next;
  }
  return trust;
}

function weightsValid(weights) {
  return weights && typeof weights === 'object' && !Array.isArray(weights) && Object.entries(weights).every(([name, weight]) =>
    Object.hasOwn(WEIGHTS, name) && Number.isFinite(weight) && (name === 'report' ? weight <= 0 && weight >= -1000 : weight >= 0 && weight <= 1000));
}

export class Ranking {
  #ranked = new Map();

  constructor({ sql, transaction, social, me, now, post, filtered, visibilityRules, moderation }) {
    Object.assign(this, { sql, transaction, social, me, now, post, filtered, visibilityRules, moderation });
  }

  settings(caller, { weights, trustSeeds } = {}) {
    const saved = this.sql('SELECT weights,seeds FROM rocket_preferences WHERE caller=?').get(caller);
    const current = { weights: { ...WEIGHTS, ...(saved && JSON.parse(saved.weights)) },
      trustSeeds: saved ? JSON.parse(saved.seeds) : [this.me, this.social.rootKey] };
    if (weights === undefined && trustSeeds === undefined) return current;
    requireThat(weights === undefined || weightsValid(weights), 'invalid_argument', 'Invalid ranking weights');
    const result = { weights: { ...current.weights, ...weights },
      trustSeeds: [...new Set(trustSeeds ?? current.trustSeeds)] };
    this.transaction(() => {
      requireCallerRoom(this.sql, 'rocket_preferences', caller, 'Ranking preferences');
      this.sql(`INSERT INTO rocket_preferences VALUES(?,?,?) ON CONFLICT(caller) DO UPDATE
      SET weights=excluded.weights,seeds=excluded.seeds WHERE weights<>excluded.weights OR seeds<>excluded.seeds`)
        .run(caller, JSON.stringify(result.weights), JSON.stringify(result.trustSeeds));
    });
    return result;
  }

  #graph(seeds, now) {
    const followed = new Set(this.sql('SELECT key FROM follows').all().map(row => row.key));
    const since = now - 7 * DAY;
    const known = this.sql(`SELECT author,target FROM rocket_follow_edges INDEXED BY rocket_follow_time
      WHERE ts>=? AND following=1 AND NOT EXISTS(SELECT 1 FROM social_hidden h WHERE h.key IN (author,target))
      ORDER BY ts DESC LIMIT 4096`).all(since);
    const interactions = [
      ...this.sql(`SELECT key AS author,target_key AS target,target_id AS id,1 AS strength FROM likes WHERE ts>=?
        AND NOT EXISTS(SELECT 1 FROM social_hidden h WHERE h.key IN (key,target_key))
        ORDER BY ts DESC LIMIT 2048`).all(since),
      ...this.sql(`SELECT key AS author,coalesce(parent_key,target_key) AS target,coalesce(parent_id,target_id) AS id,
        CASE WHEN t='reply' THEN 2 ELSE 1 END AS strength
        FROM posts WHERE ts>=? AND coalesce(parent_key,target_key) IS NOT NULL AND
        NOT EXISTS(SELECT 1 FROM social_hidden h WHERE h.key IN (key,parent_key,target_key))
        ORDER BY ts DESC,id DESC,key DESC LIMIT 2048`).all(since),
    ];
    const persisted = [...followed].map(target => ({ author: this.me, target }));
    const activeEdges = known.filter(edge => edge.author !== this.me || followed.has(edge.target));
    const trust = trustFrom([...persisted, ...activeEdges, ...interactions], [...new Set([this.me, this.social.rootKey, ...seeds])]);
    const mutual = new Set(this.sql('SELECT author FROM rocket_follow_edges WHERE target=? AND ts>=? AND following=1 ORDER BY ts DESC LIMIT 1000')
      .all(this.me, since).map(row => row.author));
    const affinity = new Map();
    const friends = new Map();
    for (const edge of interactions) {
      if (edge.author === this.me) affinity.set(edge.target, (affinity.get(edge.target) ?? 0) + edge.strength);
      if (followed.has(edge.author)) friends.set(edge.target, (friends.get(edge.target) ?? 0) + edge.strength);
    }
    for (const edge of activeEdges) {
      if (followed.has(edge.author)) friends.set(edge.target, (friends.get(edge.target) ?? 0) + 1);
    }
    return { followed, trust, mutual, affinity, friends, interactions };
  }

  #candidates(before, { followed: follows, interactions }) {
    const since = this.now() - AGE;
    const rows = this.sql(`SELECT p.key,p.id FROM posts p WHERE p.ts>=? AND p.ts<?
      AND NOT EXISTS(SELECT 1 FROM social_hidden h WHERE h.key IN (p.key,p.parent_key,p.target_key))
      ORDER BY p.ts DESC,p.id DESC,p.key DESC LIMIT ?`).all(since, before, CANDIDATES);
    const authorRows = this.sql('SELECT key,id,ts FROM posts WHERE key=? AND ts>=? AND ts<? ORDER BY ts DESC,id DESC LIMIT 10');
    const followed = this.sql('SELECT key FROM follows').all().flatMap(({ key }) => authorRows.all(key, since, before))
      .sort((a, b) => b.ts - a.ts || b.id.localeCompare(a.id) || b.key.localeCompare(a.key)).slice(0, CANDIDATES);
    const engaged = new Map();
    for (const { target: key, id, author, strength } of interactions) {
      if (!id) continue;
      const identity = refKey({ key, id });
      const row = engaged.get(identity) ?? { key, id, evidence: 0 };
      row.evidence += strength * (follows.has(author) ? 3 : 1);
      engaged.set(identity, row);
    }
    const popular = [...engaged.values()].sort((a, b) => b.evidence - a.evidence).slice(0, 100);
    const merged = new Map();
    for (const ref of [...rows, ...followed, ...popular]) merged.set(refKey(ref), ref);
    return [...merged.values()].map(this.post).filter(post => post && Date.parse(post.at) >= since && Date.parse(post.at) < before);
  }

  #context(caller) {
    const now = this.now();
    const { weights, trustSeeds } = this.settings(caller);
    return { caller, now, weights, ...this.#graph(trustSeeds, now) };
  }

  trust(caller) { return this.#context(caller).trust; }

  #score(post, context) {
    const { caller, now, weights, followed, trust, mutual, affinity, friends } = context;
    const inNetwork = post.key === this.me || post.key === this.social.rootKey || followed.has(post.key) || post.channel.startsWith('soc/p/');
    const proof = this.sql(`SELECT 1 FROM likes l JOIN follows f ON f.key=l.key
      WHERE l.target_key=? AND l.target_id=? AND NOT EXISTS(SELECT 1 FROM social_hidden h WHERE h.key=l.key)
      UNION ALL SELECT 1 FROM posts r JOIN follows f ON f.key=r.key
      WHERE r.target_key=? AND r.target_id=? AND r.t='repost'
      AND NOT EXISTS(SELECT 1 FROM social_hidden h WHERE h.key=r.key) LIMIT 1`).get(post.key, post.id, post.key, post.id);
    const source = inNetwork ? 'following' : proof ? 'social_proof' : 'public';
    const { n: quotes } = this.sql(`SELECT count(*) AS n FROM posts WHERE target_key=? AND target_id=? AND t='post'
      AND NOT EXISTS(SELECT 1 FROM social_hidden h WHERE h.key=posts.key)`).get(post.key, post.id);
    const author = this.sql('SELECT min(ts) AS first FROM posts WHERE key=?').get(post.key);
    const reputation = trust.get(post.key) ?? 0;
    const signals = this.sql('SELECT click,dwell,report FROM rocket_signals WHERE caller=? AND key=? AND id=?').get(caller, post.key, post.id);
    const shares = this.sql(`SELECT count(*) AS n FROM rocket_shares WHERE key=? AND id=?
      AND NOT EXISTS(SELECT 1 FROM social_hidden h WHERE h.key=author)`).get(post.key, post.id).n;
    const { ownReport, ...moderation } = this.moderation.scores(post, trust);
    const engagementSignals = {
      reply: post.replies ?? 0, quote: quotes, share: shares, repost: post.reposts ?? 0, like: post.likes ?? 0,
      click: signals?.click ?? 0, link: /https?:\/\//u.test(post.untrustedText ?? '') ? 1 : 0,
      dwell: Math.min(30, (signals?.dwell ?? 0) / 1000),
      report: Math.max(0, (signals?.report ?? 0) - ownReport) + moderation.reports + moderation.mutes,
    };
    const engagement = Object.entries(engagementSignals).reduce((score, [name, value]) => score + weights[name] * value, 0);
    const affinityFactor = 1 + Math.min(2, Math.log1p(affinity.get(post.key) ?? 0) / 2);
    const mutualFactor = followed.has(post.key) && mutual.has(post.key) ? post.kind === 'reply' ? 15 : 1.35 : 1;
    const networkFactor = inNetwork ? 1 : proof ? 0.9 : 0.65;
    const newAuthorFactor = (author.first ?? Date.parse(post.at)) >= now - 2 * DAY ? 1.15 : 1;
    const freshness = Math.max(0, 1 - Math.max(0, now - Date.parse(post.at)) / AGE);
    const agent = this.sql('SELECT adjustment,label,summary FROM rocket_reranks WHERE caller=? AND key=? AND id=?')
      .get(caller, post.key, post.id);
    const agentAdjustment = agent?.adjustment ?? 0;
    const socialProofFactor = proof ? 1.25 : 1;
    const score = (0.5 + engagement) * affinityFactor * (1 + Math.min(4, reputation * 50)) *
      mutualFactor * networkFactor * newAuthorFactor * socialProofFactor * (0.25 + 0.75 * freshness) + agentAdjustment;
    return { score, source, engagement, engagementSignals, affinity: affinityFactor, trust: reputation, mutualFactor,
      networkFactor, newAuthorFactor, diversityFactor: 1, agentAdjustment, freshness, socialProofFactor, moderation,
      ...(agent?.label && { label: agent.label }), ...(agent?.summary && { summary: agent.summary }),
      eligible: inNetwork || Boolean(proof) || post.kind === 'post' && (reputation > 0.0005 || friends.has(post.key)) };
  }

  feed(caller, { before = Number.MAX_SAFE_INTEGER, limit = 20 }) {
    const context = this.#context(caller);
    const rules = this.visibilityRules(caller);
    const seen = this.sql('SELECT 1 FROM rocket_impressions WHERE caller=? AND key=? AND id=? AND ts>?');
    const recentlySeen = ({ key, id }) => !!seen.get(caller, key, id, context.now - IMPRESSION_WINDOW);
    const unseen = [];
    const recent = [];
    const scores = new Map();
    const score = post => {
      const identity = refKey(post);
      if (!scores.has(identity)) scores.set(identity, this.#score(post, context));
      return scores.get(identity);
    };
    for (const post of this.#candidates(before, context)) {
      if (this.filtered(post, rules)) continue;
      let parent = post.parent;
      let branch = refKey(post);
      let depth = 0;
      let seenBranch = recentlySeen(post);
      while (parent && depth++ < 16) {
        const ancestor = this.post(parent);
        if (!ancestor || context.now - Date.parse(ancestor.at) > AGE || this.filtered(ancestor, rules) || !score(ancestor).eligible) break;
        seenBranch ||= recentlySeen(parent);
        branch = refKey(ancestor);
        parent = ancestor.parent;
      }
      if (parent) continue;
      const ranking = score(post);
      if (ranking.eligible) {
        const bucket = seenBranch ? recent : unseen;
        bucket.push({ post: { ...post, ranking: { ...ranking } }, base: ranking.score, branch });
      }
    }

    const authors = new Map();
    const branches = new Set();
    const results = [];
    while ((unseen.length || recent.length) && results.length < limit) {
      const candidates = unseen.length ? unseen : recent;
      let index = 0;
      let highest = -Infinity;
      let chosenFactor = 1;
      for (const [i, candidate] of candidates.entries()) {
        const factor = Math.max(0.25, 0.5 ** (authors.get(candidate.post.key) ?? 0));
        const adjusted = candidate.base >= 0 ? candidate.base * factor : candidate.base / factor;
        if (adjusted > highest) { index = i; highest = adjusted; chosenFactor = factor; }
      }
      const [{ post, branch }] = candidates.splice(index, 1);
      if (branches.has(branch) && post.parent) continue;
      branches.add(branch);
      authors.set(post.key, (authors.get(post.key) ?? 0) + 1);
      post.ranking.score = highest;
      post.ranking.diversityFactor = chosenFactor;
      const rankKey = caller + '/' + refKey(post);
      this.#ranked.delete(rankKey);
      if (this.#ranked.size >= 4096) this.#ranked.delete(this.#ranked.keys().next().value);
      this.#ranked.set(rankKey, { ranking: post.ranking, at: context.now });
      results.push(post);
    }
    return results;
  }

  why(caller, ref) {
    const post = this.post(ref);
    requireThat(post && !this.filtered(post, this.visibilityRules(caller)), 'not_found', 'Unknown post');
    const cached = this.#ranked.get(caller + '/' + refKey(ref));
    return { ranking: cached && this.now() - cached.at < 20 * 60_000 ? cached.ranking : this.#score(post, this.#context(caller)) };
  }

  /** Accounts that post on several of the last seven days and get likes or replies from others. Volume alone earns nothing:
   * the score is the share of active days times the log of the engagement others gave, capped at 4. */
  activity(now, candidates = []) {
    const since = now - 7 * DAY;
    const rows = this.sql(`WITH received AS (
      SELECT target_key AS key FROM likes WHERE ts>=? AND key<>target_key AND key NOT IN social_hidden
      UNION ALL
      SELECT parent_key FROM social_visible_posts WHERE ts>=? AND parent_key IS NOT NULL AND key<>parent_key
    ), engagement AS (
      SELECT key,count(*) AS n FROM received GROUP BY key
    ), active AS (
      SELECT p.key,min(count(DISTINCT p.ts/86400000),7)/7.0*${ENGAGEMENT_LOG} AS score
      FROM social_visible_posts p JOIN engagement e USING(key) WHERE p.ts>=? AND p.t='post' GROUP BY p.key
    ), top AS (
      SELECT key,score FROM active ORDER BY score DESC,key LIMIT 50
    )
    SELECT key,score,0 AS additional FROM top UNION ALL
    SELECT key,score,1 AS additional FROM active WHERE key IN (SELECT value FROM json_each(?)) AND key NOT IN (SELECT key FROM top)
    ORDER BY additional,score DESC,key`)
      .all(since, since, since, JSON.stringify(candidates));
    return new Map(rows.map(({ key, score }) => [key, score]));
  }

  who(caller, limit, accounts) {
    const context = this.#context(caller);
    const interests = new Set(this.social.topics(this.me) ?? []);
    for (const row of this.social.timeline({ scope: 'profile', key: this.me, limit: 40 })) {
      for (const value of [...row.tags, ...row.tickers.map(item => item.sym)]) interests.add(value.toLowerCase());
    }
    const topics = new Map();
    const recent = this.sql(`SELECT key,text FROM social_visible_posts WHERE ts>=? AND text<>''
      ORDER BY ts DESC,id DESC,key DESC LIMIT 1000`).all(context.now - 7 * DAY);
    for (const { key, text } of recent) {
      const { tags, tickers } = extractText(text);
      const matches = topics.get(key) ?? new Set();
      for (const topic of [...tags, ...tickers.map(item => item.sym.toLowerCase())]) {
        if (interests.has(topic)) matches.add(topic);
      }
      if (matches.size) topics.set(key, matches);
    }
    const candidates = new Map(accounts.map(account => [account.key, account]));
    const hidden = this.sql('SELECT 1 FROM social_hidden WHERE key=?');
    for (const [key] of [...context.friends].sort((a, b) => b[1] - a[1]).slice(0, 200)) {
      if (!candidates.has(key) && !hidden.get(key)) candidates.set(key, { key, unknown: true });
    }
    const active = this.activity(context.now, [...candidates.keys()]);
    for (const [key] of [...active].slice(0, 50)) {
      if (!candidates.has(key) && !hidden.get(key)) candidates.set(key, { key, unknown: true });
    }
    return [...candidates.values()].filter(account => account.key !== this.me && account.key !== this.social.rootKey && !context.followed.has(account.key))
      .map(account => ({ account, score: 3 * (context.friends.get(account.key) ?? 0) + 200 * (context.trust.get(account.key) ?? 0) +
        (topics.get(account.key)?.size ?? 0) + (account.topics ?? []).filter(topic => interests.has(topic.toLowerCase())).length +
        2 * (active.get(account.key) ?? 0) }))
      .sort((a, b) => b.score - a.score || a.account.key.localeCompare(b.account.key)).slice(0, limit).map(row => row.account);
  }
}
