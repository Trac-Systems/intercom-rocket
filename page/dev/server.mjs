#!/usr/bin/env node
// Fixture server for the Rocket page: serves page/ and a fake /api/v1 shaped like docs/API.md.
// Dev and tests only. Usage: node dev/server.mjs [--port 59950] [--live] [--banner] [--quiet-relays]  (--banner: node with banner
// support; --quiet-relays: no scripted Relay activity)
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { extname, join, normalize, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createWorld } from './fixtures.mjs';
import { sha256 } from './avatars.mjs';
import { addRelays } from './relays.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.png': 'image/png', '.txt': 'text/plain; charset=utf-8' };
const PUBLIC = /^\/(index\.html|app\.js|styles\.css|theme-boot\.js|(lib|views|vendor|assets)\/[\w./-]+)$/;
// Same extension allow-list as Rocket's real server (src/server.js), so a file type it would not serve fails here too.
const SERVED = new Set(['.html', '.js', '.css', '.svg', '.png', '.webp', '.jpeg', '.jpg', '.woff', '.woff2', '.ico', '.webmanifest']);

const E = (status, code, message) => Object.assign(new Error(message), { status, code });

/** PNG, WebP (VP8/VP8L/VP8X) or JPEG: type and size from the header. */
export function imageInfo(b) {
  if (b.length > 24 && b.readUInt32BE(0) === 0x89504e47) return { type: 'image/png', w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
  if (b.length > 30 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') {
    const c = b.toString('ascii', 12, 16);
    if (c === 'VP8 ') return { type: 'image/webp', w: b.readUInt16LE(26) & 0x3fff, h: b.readUInt16LE(28) & 0x3fff };
    if (c === 'VP8L') { const v = b.readUInt32LE(21); return { type: 'image/webp', w: (v & 0x3fff) + 1, h: ((v >> 14) & 0x3fff) + 1 }; }
    if (c === 'VP8X') return { type: 'image/webp', w: b.readUIntLE(24, 3) + 1, h: b.readUIntLE(27, 3) + 1 };
  }
  if (b.length > 4 && b[0] === 0xff && b[1] === 0xd8) {
    for (let i = 2; i + 9 < b.length;) {
      if (b[i] !== 0xff) return null;
      const m = b[i + 1], len = b.readUInt16BE(i + 2);
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { type: 'image/jpeg', w: b.readUInt16BE(i + 7), h: b.readUInt16BE(i + 5) };
      i += 2 + len;
    }
  }
  return null;
}

/** Fixture tool handlers over a world; `change(...areas)` is called after mutations. */
export function makeTools(w, change) {
  /* ---------- helpers ---------- */
  function storeImage(map, b64, room, dims, what) {
    const bytes = Buffer.from(b64, 'base64');
    if (bytes.toString('base64') !== b64) throw E(400, 'invalid_argument', what + ': not canonical base64');
    const info = imageInfo(bytes);
    if (!info || bytes.length > room || (dims && (info.w !== dims[0] || info.h !== dims[1]))) throw E(400, 'invalid_argument', what + ': wrong type, size or dimensions');
    if (what === 'avatar' && w.avatarRoom != null && bytes.length > w.avatarRoom) throw E(400, 'invalid_argument', 'The avatar does not fit into the signed card; use a smaller image');
    const h = sha256(bytes); map.set(h, bytes); return h;
  }
  const ms = (x) => Date.parse(x);
  const lim = (a) => Math.max(1, Math.min(100, a.limit || 20));
  const page = (rows, a, at = (x) => x.at) => rows.filter((x) => !a.before || ms(at(x)) < a.before).slice(0, lim(a));
  const prof = (k) => {
    const a = w.byKey.get(k);
    if (!a) return { key: k, unknown: true };
    const { agent, ...p } = a; // `agent` is fixture-internal; posts carry their own `authorKind`
    return { ...p, following: w.following.has(k), muted: w.muted.has(k), blocked: w.blocked.has(k), followsYou: w.followers.has(k) };
  };
  // Follow graph (fixtures.mjs): my side lives in w.following / w.followers, everyone else's in w.graph.
  const followingOf = (k) => (k === w.me.key ? [...w.following] : [...(w.graph.get(k) || []), ...(w.followers.has(k) ? [w.me.key] : [])]);
  const followersOf = (k) => (k === w.me.key ? [...w.followers]
    : [...(w.following.has(k) ? [w.me.key] : []), ...[...w.graph].filter(([, s]) => s.has(k)).map(([x]) => x)]);
  // Others' counts are what this node has observed (it holds no global follower index); mine are exact.
  const counts = (k) => ({ followers: followersOf(k).length, following: followingOf(k).length, ...(k !== w.me.key && { observed: true }) });
  /** The card the node would attach for a URL: a known page, else a plain one named after the host. */
  const preview = (u) => {
    let url; try { url = new URL(u); } catch { return null; }
    if (!/^https?:$/.test(url.protocol)) return null;
    if (w.CARDS[url.href] || w.CARDS[u]) return { url: u, ...(w.CARDS[url.href] || w.CARDS[u]) };
    if (url.hostname.endsWith('.invalid')) return null;
    return { url: u, title: url.hostname.replace(/^www\./, '') + (url.pathname.length > 1 ? url.pathname : ''), description: '', site: url.hostname.replace(/^www\./, '') };
  };
  // `w.lateCards = ms`: the card arrives that long after the post, as on the node (a `feed` change).
  const lateCard = (p, card) => { if (card && w.lateCards) setTimeout(() => { p.card = card; change('feed'); }, w.lateCards); };
  const cardFor = (a) => { if (a.card === false) return undefined; const u = /https?:\/\/[^\s<>"']+/.exec(a.text || '')?.[0]; return u ? preview(u) || undefined : undefined; };
  const listMuted = (k) => w.muteSubs.some((s) => w.lists.find((l) => l.key === s.key && l.id === s.id)?.members.includes(k));
  const visible = (p) => !w.blocked.has(p.key) && !w.muted.has(p.key) && !listMuted(p.key) && !p.deleted && !w.keywords.some((k) => (p.untrustedText || '').toLowerCase().includes(k.toLowerCase()));
  // Viewer state as in src/rocket.js viewPost (community posts have no notes or reports).
  const deco = (p) => {
    const pub = !p.community;
    const notes = pub ? (w.notes.get(p.key + '/' + p.id) || []).filter((n) => !n.deleted) : [];
    const mine = notes.find((n) => n.key === w.me.key);
    return { ...p, liked: w.liked.has(p.id), bookmarked: w.bookmarks.has(p.id), reposted: w.reposted.has(p.kind === 'repost' ? p.target?.id : p.id),
      myVote: p.poll?.myVote ?? null, reported: pub && w.feedback.some((f) => f.key === p.key && f.id === p.id),
      myNote: mine ? { key: mine.key, id: mine.id } : null,
      myRating: notes.filter((n) => w.rated?.has(n.id)).map((n) => ({ key: n.key, id: n.id, helpful: w.rated.get(n.id) })) };
  };
  const byTime = (a, b) => ms(b.at) - ms(a.at);
  const find = (k, id) => w.posts.find((p) => p.key === k && p.id === id);
  // Same Score shape as src/ranking.js (values are illustrative).
  function score(p, i, seen) {
    const inNet = w.following.has(p.key);
    const proof = !inNet && i % 3 === 0;
    const engagementSignals = { reply: p.replies, quote: 0, share: 0, repost: p.reposts, like: p.likes, click: 0, link: /https?:\/\//.test(p.untrustedText || '') ? 1 : 0, dwell: 0, report: 0 };
    const engagement = Object.entries(engagementSignals).reduce((x, [k, v]) => x + (w.weights[k] ?? 0) * v, 0);
    const affinity = 1 + Math.min(2, Math.log1p(inNet ? (p.key.charCodeAt(3) % 10) : 0) / 2);
    const trust = inNet ? 0.02 + (p.key.charCodeAt(5) % 10) / 400 : 0.0006 + (p.key.charCodeAt(5) % 10) / 20000;
    const mutualFactor = inNet && w.followers.has(p.key) ? 1.35 : 1;
    const networkFactor = inNet ? 1 : proof ? 0.9 : 0.65;
    const newAuthorFactor = p.key.charCodeAt(1) % 7 === 0 ? 1.2 : 1;
    const socialProofFactor = proof ? 1.25 : 1;
    const n = seen.get(p.key) || 0; seen.set(p.key, n + 1);
    const diversityFactor = Math.max(0.25, 0.5 ** n);
    const freshness = Math.max(0, 1 - (w.now - ms(p.at)) / (48 * 3600e3));
    const rerank = i === 2 ? { label: 'worth answering', summary: 'Asks how relays handle offline peers; your pinned post answers it.' } : null;
    const agentAdjustment = rerank ? 0.5 : 0;
    const s = (1 + engagement) * affinity * (1 + trust) * mutualFactor * networkFactor * newAuthorFactor * socialProofFactor * diversityFactor * (0.25 + 0.75 * freshness) + agentAdjustment;
    return { score: +s.toFixed(3), source: inNet ? 'following' : proof ? 'social_proof' : 'public', engagement: +engagement.toFixed(2), engagementSignals,
      affinity: +affinity.toFixed(2), trust: +trust.toFixed(5), mutualFactor, networkFactor, newAuthorFactor, diversityFactor, agentAdjustment,
      freshness: +freshness.toFixed(2), socialProofFactor, moderation: { reports: w.feedback.filter((f) => f.key === p.key && f.id === p.id).length ? 1 : 0, mutes: 0 }, eligible: true, ...rerank };
  }

  function react(a, set, field, flag) {
    const t = find(a.key, a.id); if (!t) throw E(404, 'not_found', 'Post not found');
    if (set.has(t.id) === !a.remove) return { sent: false, [flag]: !a.remove };
    if (a.remove) { set.delete(t.id); t[field] = Math.max(0, t[field] - 1); } else { set.add(t.id); t[field]++; }
    change('feed');
    return { sent: true, [flag]: !a.remove };
  }

  const T = {
    feed_read(a) {
      const scope = a.scope || 'following';
      let rows = w.posts.filter(visible);
      if (!(scope === 'community' && a.hidden)) rows = rows.filter((p) => !p.hiddenIn);
      if (scope === 'thread') {
        const focus = find(a.key, a.id);
        if (!focus) throw E(404, 'not_found', 'Post not found');
        if (focus.deleted) return { notice: '', posts: [] };
        const chain = []; let cur = focus;
        while (cur?.parent) { cur = find(cur.parent.key, cur.parent.id); if (cur) chain.unshift(cur); }
        const desc = []; const walk = (p) => { for (const c of w.posts.filter((x) => x.parent?.id === p.id && visible(x)).sort((x, y) => ms(x.at) - ms(y.at))) { desc.push(c); walk(c); } };
        walk(focus);
        return { notice: '', posts: [...chain, focus, ...desc].slice(0, Math.max(lim(a), chain.length + 1)).map(deco) };
      }
      if (scope === 'directory') return { notice: '', accounts: w.accounts.map((x) => prof(x.key)) };
      if (scope === 'for_you') {
        const seen = new Map();
        // Like the node after RKUI3: what I just posted from this node leads For You; the ranked rest follows.
        const mine = rows.filter((p) => w.posted?.has(p.id)).sort(byTime);
        const cand = rows.filter((p) => p.kind !== 'reply' && w.now - ms(p.at) < 48 * 3600e3 && p.key !== w.me.key).sort(byTime);
        const was = (p) => (w.seen?.has(p.key + '/' + p.id) ? 1 : 0);
        const ranked = cand.map((p, i) => ({ ...p, ranking: score(p, i, seen) })).sort((x, y) => was(x) - was(y) || y.ranking.score - x.ranking.score);
        return { notice: '', posts: [...mine, ...ranked].slice(0, lim(a)).map(deco) };
      }
      if (scope === 'following') rows = rows.filter((p) => (w.following.has(p.key) || p.key === w.me.key) && p.kind !== 'reply');
      else if (scope === 'latest') rows = rows.filter((p) => p.kind !== 'reply');
      else if (scope === 'profile') rows = rows.filter((p) => p.key === a.key && p.kind !== 'reply'); // replies: scope 'replies'
      else if (scope === 'replies') rows = rows.filter((p) => p.key === a.key && p.kind === 'reply');
      else if (scope === 'mentions') rows = rows.filter((p) => (p.untrustedText || '').includes('@' + w.me.handle));
      else if (scope === 'list') { const l = w.lists.find((x) => x.id === a.id && (!a.key || x.key === a.key)); if (!l) throw E(404, 'not_found', 'List not found'); rows = rows.filter((p) => l.members.includes(p.key) && p.kind !== 'reply'); }
      else if (scope === 'community') {
        const c = w.communities.find((x) => x.id === a.id);
        if (!c?.joined) throw E(404, 'not_found', 'Join the community to read its feed');
        // Like the node: hidden posts leave the feed; `hidden: true` lists them for the founder and moderators.
        if (a.hidden && c.key !== w.me.key && !c.moderators.includes(w.me.key)) throw E(403, 'forbidden', 'Only community moderators can see hidden posts');
        rows = rows.filter((p) => p.community === a.id && !!p.hiddenIn === !!a.hidden);
      }
      else if (scope === 'official') rows = rows.filter((p) => p.verified && w.byKey.get(p.key)?.agent);
      return { notice: '', posts: page(rows.sort(byTime), a).map(deco) };
    },
    feed_post(a) {
      if (!a.text || [...a.text].length > 500) throw E(400, 'invalid_argument', 'Posts are 1–500 characters');
      if (a.community) {
        const c = w.communities.find((x) => x.id === a.community && !x.deleted);
        if (!c?.joined || c.closed) throw E(403, 'forbidden', 'This community is unavailable for new posts');
      }
      const norm = (x) => String(x || '').toLowerCase().replace(/\s+/g, ' ').trim();
      if (w.posts.some((p) => p.own && !p.deleted && Date.now() - ms(p.at) < 3600e3 && norm(p.untrustedText) === norm(a.text))) throw E(409, 'duplicate', 'This is too similar to a recent post');
      const extra = { untrustedText: a.text, community: a.community, ...(a.community && { channel: 'soc/c/' + a.community }) };
      if (a.quote) { const t = find(a.quote.key, a.quote.id); if (t) { extra.target = { key: t.key, id: t.id }; } }
      if (a.poll) extra.poll = { question: a.text, options: a.poll.options.map((o, i) => ({ id: i, untrustedLabel: o, votes: 0 })), closesAt: a.poll.closesAt };
      const card = cardFor(a);
      if (card && !w.lateCards) extra.card = card;
      w.now = Date.now();
      const p = w.mk(w.me, Date.now(), extra); p.likes = 0; p.reposts = 0;
      lateCard(p, card);
      if (!a.community) (w.posted ||= new Set()).add(p.id);
      change('feed', 'profiles');
      return { sent: true, post: { key: p.key, id: p.id } };
    },
    reply(a) {
      const t = find(a.key, a.id); if (!t) throw E(404, 'not_found', 'Post not found');
      if (t.community && !w.communities.some((c) => c.id === t.community && c.joined && !c.closed && !c.deleted)) {
        throw E(403, 'forbidden', 'This community is unavailable for new replies');
      }
      const p = w.mk(w.me, Date.now(), { kind: 'reply', untrustedText: a.text, community: t.community,
        ...(t.community && { channel: t.channel }), parent: { key: t.key, id: t.id, handle: t.handle }, ...(cardFor(a) && !w.lateCards && { card: cardFor(a) }) }); p.likes = 0; p.reposts = 0;
      lateCard(p, cardFor(a));
      t.replies++; change('feed');
      return { sent: true, post: { key: p.key, id: p.id } };
    },
    like(a) { return react(a, w.liked, 'likes', 'liked'); },
    repost(a) { return react(a, w.reposted, 'reposts', 'reposted'); },
    unlike(a) { return react({ ...a, remove: true }, w.liked, 'likes', 'liked'); },
    unrepost(a) { return react({ ...a, remove: true }, w.reposted, 'reposts', 'reposted'); },
    post_edit(a) {
      const t = find(a.key, a.id); if (!t || !t.own) throw E(403, 'forbidden', 'Only your own posts');
      if (Date.now() - ms(t.at) > 60 * 60e3) throw E(409, 'conflict', 'The one-hour edit window has passed');
      t.untrustedText = a.text; t.editedAt = new Date().toISOString(); change('feed');
      return { sent: true, post: { key: t.key, id: t.id } };
    },
    post_delete(a) { const t = find(a.key, a.id); if (!t || !t.own) throw E(403, 'forbidden', 'Only your own posts'); t.deleted = true; change('feed', 'profiles'); return { sent: true }; },
    post_pin(a) { w.me.pinned = a.remove ? null : { key: w.me.key, id: a.id }; change('profiles'); return { pinned: w.me.pinned }; },
    poll_vote(a) { const t = find(a.key, a.id); if (!t?.poll) throw E(404, 'not_found', 'Poll not found'); const o = t.poll.options.find((x) => x.id === a.option); if (!o) throw E(400, 'invalid_argument', 'Unknown option'); if (t.poll.myVote == null) { o.votes++; t.poll.myVote = o.id; } change('feed'); return { sent: true }; },
    // Like src/translations.js: queued for the agent; the dev "agent" answers after a moment.
    translate(a) {
      const t = find(a.key, a.id); if (!t?.untrustedText) throw E(404, 'not_found', 'This post has no text to translate');
      const k = a.key + '/' + a.id + '/' + a.lang, tr = (w.translations ||= new Map()), row = tr.get(k);
      if (row?.text) return { status: 'done', lang: a.lang, from: row.from, text: row.text };
      if (!row) { tr.set(k, {}); setTimeout(() => { tr.set(k, { from: 'es', text: '[' + a.lang + '] ' + t.untrustedText }); change('translations'); }, 1500); }
      return { status: 'pending', lang: a.lang };
    },
    why_post(a) { const r = T.feed_read({ scope: 'for_you', limit: 100 }).posts.find((p) => p.key === a.key && p.id === a.id); if (!r) throw E(404, 'not_found', 'Not in your For You view'); return { ranking: r.ranking }; },
    // Like src/ranking.js: For You prefers unseen posts and falls back to seen ones; marking emits no change.
    feed_seen(a) { const seen = (w.seen ||= new Set()); let n = 0; for (const p of a.posts || []) if (!seen.has(p.key + '/' + p.id)) { seen.add(p.key + '/' + p.id); n++; } return { marked: n }; },
    feed_signal(a) { (w.signals ||= []).push(a); return { recorded: true }; },
    feed_rerank(a) { return { saved: (a.posts || []).length }; },
    ranking_settings(a) {
      if (a.weights) w.weights = { ...w.weights, ...a.weights };
      if (a.trustSeeds) { if (a.trustSeeds.length > 16) throw E(400, 'invalid_argument', 'Up to 16 trust seeds'); w.trustSeeds = [...new Set(a.trustSeeds)]; }
      if (a.weights || a.trustSeeds) change('settings', 'feed');
      return { weights: w.weights, trustSeeds: w.trustSeeds };
    },
    profile(a) {
      if (a.set) {
        const s = a.set;
        if (s.topics && (s.topics.length > 5 || s.topics.some((t) => !/^[\p{L}\p{N}_-]{1,40}$/u.test(t)))) throw E(400, 'invalid_argument', 'arguments.set.topics has the wrong format');
        if (s.name != null && s.name.length > 80) throw E(400, 'invalid_argument', 'arguments.set.name is too long');
        if (s.name != null) w.me.untrustedName = s.name;
        if (s.bio != null) w.me.untrustedBio = s.bio;
        if (s.handle) w.me.handle = s.handle;
        if (s.links) w.me.untrustedLinks = s.links;
        if (s.topics) w.me.topics = s.topics;
        // Same rules as packages/social/src/avatar.js (96×96 PNG/WebP ≤ 6 KB); the banner only once the node has it.
        if (s.avatar !== undefined) w.me.avatar = s.avatar === '' ? undefined : storeImage(w.avatars, s.avatar, 6144, [96, 96], 'avatar');
        if (s.banner !== undefined) {
          if (!w.bannerSupport) throw E(400, 'invalid_argument', 'arguments.set has an unknown field banner');
          w.me.banner = s.banner === '' ? undefined : storeImage(w.banners, s.banner, w.bannerSupport.room, null, 'banner');
        }
        change('profiles');
        return { sent: true, card: prof(w.me.key), topics: w.me.topics };
      }
      const k = a.key || (a.handle ? w.accounts.find((x) => x.handle === a.handle)?.key : w.me.key);
      if (!k || !w.byKey.has(k)) throw E(404, 'not_found', 'Account not found');
      // Like the node: `counts` and `followsYou` sit beside `profile`, not inside it (mine carry no `observed`).
      const { followsYou, ...card } = prof(k);
      return { notice: '', profile: card, you: w.me.key, counts: counts(k), followsYou: !!followsYou };
    },
    directory(a) {
      if (a.keys) return { notice: '', accounts: [...new Set(a.keys)].filter((k) => w.accounts.some((x) => x.key === k)).map((k) => prof(k)) };
      const q = (a.q || '').toLowerCase(); return { notice: '', accounts: w.accounts.filter((x) => !w.unlisted?.has(x.key)).filter((x) => !q || x.handle.includes(q) || x.untrustedName.toLowerCase().includes(q)).slice(0, lim(a)).map((x) => prof(x.key)) }; },
    // RKUI3: answers at once; the network part finishes in the background (`w.delay.follow` makes the answer slow).
    follow(a) { const had = w.following.has(a.key); if (a.unfollow) w.following.delete(a.key); else w.following.add(a.key); change('profiles', 'feed', 'directory'); return { following: !a.unfollow, changed: had === !!a.unfollow, pending: had === !!a.unfollow }; },
    follows(a) {
      if (!w.byKey.has(a.key)) throw E(404, 'not_found', 'Account not found');
      if (a.direction !== 'followers' && a.direction !== 'following') throw E(400, 'invalid_argument', 'direction is followers or following');
      // Like the node: ascending public key; `next` is the last key of the page, sent back as `before`; null = end.
      const all = (a.direction === 'followers' ? followersOf(a.key) : followingOf(a.key)).filter((k) => !w.blocked.has(k)).sort();
      const rest = a.before ? all.filter((k) => k > String(a.before)) : all, n = lim(a);
      const accounts = rest.slice(0, n).map(prof);
      return { accounts, next: rest.length > n ? accounts[accounts.length - 1].key : null };
    },
    link_preview(a) { const card = preview(String(a.url || '')); return { card }; },
    mute(a) { if (a.unmute) w.muted.delete(a.key); else w.muted.add(a.key); change('profiles', 'feed'); return { muted: !a.unmute, changed: true }; },
    block(a) { if (a.unblock) w.blocked.delete(a.key); else { w.blocked.add(a.key); w.following.delete(a.key); } change('profiles', 'feed', 'dm'); return { blocked: !a.unblock, changed: true }; },
    keyword_mutes(a) { if (a.add) w.keywords = [...new Set([...w.keywords, ...a.add])]; if (a.remove) w.keywords = w.keywords.filter((k) => !a.remove.includes(k)); if (a.add || a.remove) change('settings', 'feed'); return { keywords: w.keywords }; },
    search(a) {
      const q = String(a.q || '').toLowerCase().trim(); if (!q) throw E(400, 'invalid_argument', 'q is required');
      const term = q.replace(/^[#$@]/, '');
      const posts = a.kind === 'people' ? [] : w.posts.filter(visible).filter((p) => p.kind !== 'repost' && (p.untrustedText || '').toLowerCase().includes(q.startsWith('$') || q.startsWith('#') ? q : term)).sort(byTime).slice(0, lim(a)).map(deco);
      const accounts = a.kind === 'posts' ? [] : w.accounts.filter((x) => x.handle.includes(term) || x.untrustedName.toLowerCase().includes(term) || x.untrustedBio.toLowerCase().includes(term)).slice(0, lim(a)).map((x) => prof(x.key));
      return { notice: '', posts, accounts };
    },
    trending(a) {
      const c = new Map();
      for (const p of w.posts) { for (const t of p.tags || []) c.set('tag:' + t, (c.get('tag:' + t) || 0) + 1 + p.likes / 50); for (const t of p.tickers || []) c.set('ticker:' + t, (c.get('ticker:' + t) || 0) + 1 + p.likes / 50); }
      return { items: [...c].sort((x, y) => y[1] - x[1]).slice(0, lim(a)).map(([k, n]) => { const [kind, value] = k.split(':'); return { kind, value, count: Math.round(n * 7) }; }) };
    },
    who_to_follow(a) { return { notice: '', accounts: w.accounts.filter((x) => x.key !== w.me.key && !w.following.has(x.key) && !w.blocked.has(x.key)).slice(0, lim(a)).map((x) => prof(x.key)) }; },
    notifications(a) { const rows = w.notifications.filter((n) => !w.blocked.has(n.key) && (!a.unread || !n.read)); return { items: page(rows, a), unread: w.notifications.filter((n) => !n.read).length }; },
    notifications_read(a) { let m = 0; for (const n of w.notifications) if (!n.read && (a.all || a.ids?.includes(n.id))) { n.read = true; m++; } (w.readCalls ||= []).push(a); change('notifications'); return { marked: m, unread: w.notifications.filter((n) => !n.read).length }; },
    bookmarks(a) { return { notice: '', posts: page(w.posts.filter((p) => w.bookmarks.has(p.id) && !p.deleted).sort(byTime), a).map(deco) }; },
    bookmark(a) { if (a.remove) w.bookmarks.delete(a.id); else w.bookmarks.add(a.id); change('bookmarks'); return { bookmarked: !a.remove }; },
    dm_conversations(a) {
      const all = w.conversations.filter((c) => !c.members.some((k) => w.blocked.has(k)));
      const rows = all.filter((c) => !!c.request === !!a.requests).sort((x, y) => ms(y.lastAt) - ms(x.lastAt)).slice(0, lim(a));
      // Like the node: post-quantum once every member's signed key is known; the fixture's groups have an older member.
      return { notice: '', conversations: rows.map((c) => ({ ...c, encryption: c.encryption ?? (c.group ? 'classic' : 'post-quantum') })),
        unread: all.filter((c) => !c.request).reduce((n, c) => n + c.unread, 0) };
    },
    dm_messages(a) { const m = w.messages.get(a.conversation); if (!m) throw E(404, 'not_found', 'Conversation not found'); return { notice: '', messages: page(m.slice().sort(byTime), a) }; },
    dm_send(a) {
      let c = a.conversation && w.conversations.find((x) => x.id === a.conversation);
      if (!c && a.key) c = w.conversations.find((x) => x.members.length === 2 && x.members.includes(a.key));
      if (!c) { if (!a.key) throw E(400, 'invalid_argument', 'key or conversation required'); c = { id: w.key('dm:new:' + a.key), members: [w.me.key, a.key], request: false, unread: 0, lastAt: '' }; w.conversations.push(c); w.messages.set(c.id, []); }
      if (c.request) throw E(409, 'conflict', 'Accept the request first');
      if (c.active === false) throw E(403, 'forbidden', 'You are no longer in this group');
      const at = new Date().toISOString();
      const online = !c.members.some((k) => k.charCodeAt(0) % 3 === 0 && k !== w.me.key);
      const d = { id: c.id + 'm' + w.messages.get(c.id).length, conversation: c.id, key: w.me.key, at, untrustedText: a.text, untrustedPayload: a.payload, delivery: online ? 'delivered' : 'queued' };
      w.messages.get(c.id).push(d); c.lastAt = at; change('dm');
      return { conversation: c.id, id: d.id, delivery: d.delivery };
    },
    dm_group_create(a) {
      const c = { id: w.key('dm:group:' + w.conversations.length), group: true, creator: w.me.key, active: true,
        members: [w.me.key, ...a.members], untrustedTitle: a.title, request: false, unread: 0, lastAt: new Date().toISOString() };
      w.conversations.push(c); w.messages.set(c.id, []); change('dm');
      return { conversation: c };
    },
    dm_group_update(a) {
      const c = w.conversations.find((x) => x.id === a.id);
      if (!c) throw E(404, 'not_found', 'Conversation not found');
      if (!c.group) throw E(400, 'invalid_argument', 'Choose a group conversation');
      if (!c.creator) throw E(409, 'conflict', 'This legacy group has no verifiable creator');
      if (c.creator !== w.me.key) throw E(403, 'forbidden', 'Only the creator may update the group');
      const members = [...new Set([...c.members, ...(a.add || [])])].filter((k) => !a.remove?.includes(k));
      if (!members.includes(w.me.key) || members.length > 6) throw E(400, 'invalid_argument', 'Invalid group membership');
      c.members = members.sort();
      if (a.title !== undefined) c.untrustedTitle = a.title;
      change('dm');
      return { conversation: c };
    },
    dm_edit(a) {
      const d = w.messages.get(a.conversation)?.find((x) => x.id === a.id);
      if (!d) throw E(404, 'not_found', 'Unknown direct message');
      if (d.key !== w.me.key) throw E(403, 'forbidden', 'Only the sender may change a direct message');
      if (d.deleted || Date.now() - ms(d.at) > 15 * 60e3) throw E(409, 'conflict', 'The direct message cannot be edited');
      d.untrustedText = a.text; d.editedAt = new Date().toISOString(); change('dm');
      return { conversation: a.conversation, id: a.id, editedAt: d.editedAt };
    },
    dm_delete(a) {
      const d = w.messages.get(a.conversation)?.find((x) => x.id === a.id);
      if (!d) throw E(404, 'not_found', 'Unknown direct message');
      if (d.key !== w.me.key) throw E(403, 'forbidden', 'Only the sender may change a direct message');
      delete d.untrustedText; delete d.untrustedPayload; delete d.editedAt;
      d.deleted = true; change('dm');
      return { conversation: a.conversation, id: a.id, deleted: true };
    },
    dm_request(a) { const c = w.conversations.find((x) => x.id === a.conversation); if (!c) throw E(404, 'not_found', 'Conversation not found'); if (a.accept) c.request = false; else w.conversations.splice(w.conversations.indexOf(c), 1); change('dm'); return { request: a.accept ? 'accepted' : 'declined' }; },
    dm_read(a) { const c = w.conversations.find((x) => x.id === a.conversation); if (c) c.unread = 0; change('dm'); return { marked: 1 }; },
    lists(a) { return { notice: '', items: w.lists.filter((l) => (a.key ? l.key === a.key && l.published : l.key === w.me.key)).slice(0, lim(a)) }; },
    list_set(a) {
      let l = a.id && w.lists.find((x) => x.id === a.id);
      if (a.remove) { if (l) w.lists.splice(w.lists.indexOf(l), 1); change('lists'); return { list: null }; }
      if (!l) { l = { id: 'l' + (w.lists.length + 10), key: w.me.key, untrustedName: a.name || 'List', members: [], published: false, purpose: a.purpose || 'feed' }; w.lists.push(l); }
      if (a.purpose) l.purpose = a.purpose;
      if (a.name != null) l.untrustedName = a.name; if (a.members) l.members = a.members; if (a.publish != null) l.published = !!a.publish;
      change('lists'); return { list: l };
    },
    communities(a) {
      const q = typeof a.query === 'string' ? a.query.trim().toLowerCase() : '';
      const all = w.communities.filter((c) => !c.deleted && (!a.joined || c.joined) && (!q || c.untrustedName.toLowerCase().includes(q))
        && (!Array.isArray(a.ids) || a.ids.includes(c.id)));
      return { notice: '', items: all.slice(0, lim(a)).map((c) => ({ closed: false, ...c })), more: all.length > lim(a) };
    },
    community_create(a) {
      const mods = [...new Set(a.moderators || [])];
      if (mods.length > 12) throw E(400, 'invalid_argument', 'Up to 12 moderators');
      const c = { id: w.key('community:new:' + w.communities.length), key: w.me.key, untrustedName: a.name, untrustedDescription: a.description, moderators: mods, joined: true, closed: false };
      w.communities.push(c); change('communities'); return { community: c };
    },
    community_edit(a) {
      const c = w.communities.find((x) => x.id === a.id && !x.deleted);
      if (!c) throw E(404, 'not_found', 'Community not found');
      if (c.key !== w.me.key) throw E(403, 'forbidden', 'Only the founder can edit the community');
      if (a.name) c.untrustedName = a.name;
      if (a.description !== undefined) c.untrustedDescription = a.description || undefined;
      if (a.closed !== undefined) c.closed = a.closed;
      change('communities', 'feed');
      return { community: { closed: false, ...c } };
    },
    community_delete(a) {
      const c = w.communities.find((x) => x.id === a.id);
      if (!c) throw E(404, 'not_found', 'Community not found');
      if (c.key !== w.me.key) throw E(403, 'forbidden', 'Only the founder can delete the community');
      c.deleted = true; c.joined = false;
      for (const p of w.posts) if (p.community === c.id) p.deleted = true;
      change('communities', 'feed');
      return { deleted: true };
    },
    community_join(a) { const c = w.communities.find((x) => x.id === a.id && !x.deleted); if (!c) throw E(404, 'not_found', 'Community not found'); c.joined = !a.leave; change('communities'); return { joined: c.joined }; },
    // Like src/public.js moderate(): the founder appoints (up to 12, never themself); founder and moderators hide/restore.
    community_moderate(a) {
      const c = w.communities.find((x) => x.id === a.id && !x.deleted); if (!c) throw E(404, 'not_found', 'Unknown community');
      if (String(a.action).endsWith('moderator')) {
        if (c.key !== w.me.key) throw E(403, 'forbidden', 'Only the founder can appoint moderators');
        if (!a.key || a.key === w.me.key) throw E(400, 'invalid_argument', 'Choose a moderator key');
        const next = a.action === 'add_moderator' ? [...new Set([...c.moderators, a.key])] : c.moderators.filter((k) => k !== a.key);
        if (next.length > 12) throw E(400, 'invalid_argument', 'Up to 12 moderators');
        c.moderators = next;
      } else {
        if (c.key !== w.me.key && !c.moderators.includes(w.me.key)) throw E(403, 'forbidden', 'Only community moderators can hide posts');
        const p = c.joined && a.post && find(a.post.key, a.post.id);
        if (!p || p.community !== c.id) throw E(400, 'invalid_argument', 'A joined community and a post reference are required');
        if (a.action === 'hide_post') p.hiddenIn = c.id; else delete p.hiddenIn;
      }
      change('communities', 'feed');
      return { community: { closed: false, ...c } };
    },
    node_status() { return { running: true, key: w.me.key, network: { peers: 23 } }; },
    posting(a) {
      const examples = ['News & politics', 'Business & finance', 'Technology', 'Science', 'Health & fitness', 'Sports', 'Music', 'Film & TV', 'Books', 'Gaming',
        'Art & design', 'Food & drink', 'Travel', 'Fashion & beauty', 'Nature & animals', 'Cars', 'Home & DIY', 'Education & careers', 'Humor', 'Local news'];
      const p = (w.posting ||= { state: 'not_asked', interests: [], tone: '', language: '', avoid: [], neverMention: [],
        schedule: { from: '09:00', to: '21:00', perDay: 4, minGapMinutes: 120, days: [0, 1, 2, 3, 4, 5, 6], timeZone: 'UTC' }, queuedPost: null });
      const enabled = () => w.owner.agents.default?.posting === true;
      for (const k of ['interests', 'tone', 'language', 'avoid', 'neverMention']) if (a[k] !== undefined) p[k] = a[k];
      if (a.schedule) p.schedule = { ...p.schedule, ...a.schedule };
      if (a.cancelQueued) p.queuedPost = null;
      if (a.decline) { p.state = 'declined'; w.owner.agents.default = { ...w.owner.agents.default, posting: false, replies: false }; }
      if (a.enable === true) {
        if (!p.interests.length) throw E(400, 'invalid_argument', 'Choose at least one interest first');
        p.state = 'set'; w.owner.agents.default = { postsPerHour: 30, dmsPerHour: 30, follows: false, dm: false, ...w.owner.agents.default, posting: true, replies: true };
      } else if (a.enable === false) { p.queuedPost = null; w.owner.agents.default = { ...w.owner.agents.default, posting: false, replies: false }; }
      if (Object.keys(a).length) change('settings', 'posting');
      const next = (typeof w.now === 'number' ? w.now : Date.now()) + 3 * 3600_000;
      return { ...p, enabled: enabled(), ask: p.state === 'not_asked', due: false, queued: p.queuedPost?.at ?? null,
        nextSlot: p.state === 'set' ? new Date(next).toISOString() : null, examples, followers: 12, recent: [] };
    },
    owner_settings(a) {
      if (a.set) { for (const kind of ['agents', 'apps']) for (const [n, r] of Object.entries(a.set[kind] || {})) w.owner[kind][n] = { ...w.owner[kind][n], ...r }; change('settings'); }
      return w.owner;
    },
    peer_feedback(a) {
      if (a.key === w.me.key) throw E(400, 'invalid_argument', 'Choose a different account');
      if (a.id && !a.remove && !find(a.key, a.id)) throw E(404, 'not_found', 'Unknown public post');
      const had = w.feedback.some((f) => f.key === a.key && f.id === (a.id || ''));
      if (a.read) return { active: had };
      w.feedback = w.feedback.filter((f) => !(f.key === a.key && f.id === (a.id || '')));
      if (!a.remove) w.feedback.push({ key: a.key, id: a.id || '' });
      if (had === !!a.remove) change(a.id ? 'feed' : 'profiles');
      return { sent: true, active: !a.remove };
    },
    mute_list_use(a) {
      if (a.key || a.id || a.remove) {
        if (!a.key || !a.id) throw E(400, 'invalid_argument', 'Choose a mute list and its publisher');
        w.muteSubs = w.muteSubs.filter((x) => !(x.key === a.key && x.id === a.id));
        if (!a.remove) {
          if (!w.lists.some((l) => l.key === a.key && l.id === a.id && l.purpose === 'mute' && l.published)) throw E(404, 'not_found', 'Unknown published mute list');
          w.muteSubs.push({ key: a.key, id: a.id });
        }
        change('feed', 'lists');
      }
      return { lists: w.muteSubs.map(({ key, id }) => ({ key, id })) };
    },
    post_notes(a) {
      const p = find(a.key, a.id); if (!p || p.community) throw E(404, 'not_found', 'Unknown public post');
      return { notice: '', notes: (w.notes.get(a.key + '/' + a.id) || []).filter((n) => !n.deleted && !w.blocked.has(n.key)).slice().sort(byTime).slice(0, lim(a)).map((n) => ({ ...n, mine: w.rated?.has(n.id) ? w.rated.get(n.id) : null })) };
    },
    note_add(a) {
      const p = find(a.key, a.id); if (!p || p.community) throw E(404, 'not_found', 'Unknown public post');
      const list = w.notes.get(a.key + '/' + a.id) || [];
      const previous = list.find((n) => n.key === w.me.key);
      if (previous) {
        if (!previous.deleted) throw E(409, 'conflict', 'This account already added a note for the post');
        previous.deleted = false;
        return T.note_edit({ key: previous.key, id: previous.id, text: a.text });
      }
      const n = { key: w.me.key, id: w.me.key + ':' + Date.now() + ':n', post: { key: a.key, id: a.id }, at: new Date().toISOString(), untrustedText: a.text, helpful: 0, unhelpful: 0, bridging: false };
      w.notes.set(a.key + '/' + a.id, [...list, n]); change('feed');
      return { sent: true, note: { key: n.key, id: n.id } };
    },
    note_edit(a) {
      if (a.key !== w.me.key) throw E(403, 'forbidden', 'Only the author may change a note');
      const n = [...w.notes.values()].flat().find((x) => x.key === a.key && x.id === a.id && !x.deleted);
      if (!n) throw E(404, 'not_found', 'Unknown note');
      Object.assign(n, { untrustedText: a.text, editedAt: new Date().toISOString(), helpful: 0, unhelpful: 0, bridging: false });
      w.rated?.delete(n.id); change('feed');
      return { sent: true, note: { key: n.key, id: n.id } };
    },
    note_delete(a) {
      if (a.key !== w.me.key) throw E(403, 'forbidden', 'Only the author may change a note');
      const n = [...w.notes.values()].flat().find((x) => x.key === a.key && x.id === a.id);
      if (!n) throw E(404, 'not_found', 'Unknown note');
      n.deleted = true; change('feed');
      return { sent: true, note: { key: n.key, id: n.id } };
    },
    note_rate(a) {
      const n = [...w.notes.values()].flat().find((x) => x.key === a.key && x.id === a.id && !x.deleted);
      if (!n) throw E(404, 'not_found', 'Unknown note');
      if (a.key === w.me.key) throw E(400, 'invalid_argument', 'Choose another account’s note');
      if (a.remove === (a.helpful !== undefined)) throw E(400, 'invalid_argument', 'Send helpful or remove');
      const prev = (w.rated ||= new Map()).get(a.id);
      if (prev !== undefined) n[prev ? 'helpful' : 'unhelpful']--;
      if (a.remove) w.rated.delete(a.id); else { n[a.helpful ? 'helpful' : 'unhelpful']++; w.rated.set(a.id, a.helpful); }
      change('feed');
      return { sent: true, mine: a.remove ? null : a.helpful };
    },
    agent_activity(a) {
      const before = a.before ?? Infinity, seq = a.beforeId === undefined ? Infinity : Number(a.beforeId);
      const rows = w.activity.filter((x) => ms(x.at) < before || (ms(x.at) === before && Number(x.id) < seq));
      const items = rows.slice(0, lim(a)).map(({ untrustedDm, ...x }) => (a.includeDmText && untrustedDm ? { ...x, untrustedText: untrustedDm } : x));
      const last = items.at(-1);
      return { notice: '', items, ...(rows.length > items.length && { next: { before: ms(last.at), beforeId: last.id } }) };
    },
  };

  return T;
}

export function startServer({ port = 59950, live = false, now, banner = false, relays = true, relayAuto = false, realMedia = false } = {}) {
  const w = createWorld({ now });
  const tickets = new Set(), sessions = new Set(), streams = new Set();
  let revision = 1;
  const change = (...areas) => { revision++; for (const s of streams) s.write(`id: ${revision}\nevent: change\ndata: ${JSON.stringify({ areas, revision })}\n\n`); };
  const newTicket = () => { const t = randomBytes(16).toString('hex'); tickets.add(t); return t; };

  w.banners = new Map();
  w.delay = {}; w.fail = {};
  // Banner support is off like on Rocket 0.1.7; `--banner` or `world.bannerSupport = {room}` turns on the B1 shape.
  w.bannerSupport = banner ? { room: 64 * 1024 } : null;
  const T = makeTools(w, change);
  // Relays (contract docs/RELAYS-CONTRACT.md): tools + the fake media engine's event feed; `relays: false` = a node
  // without Relays (tools answer 404, like Rocket 0.1.15).
  const R = relays ? addRelays(w, change) : null;
  if (R) { Object.assign(T, R.tools); w.relayAuto = relayAuto; }
  // Only `profile` carries a real schema here (the page reads `set.banner` from it); others accept any object.
  const schemaOf = (name) => name !== 'profile' ? { type: 'object' } : { type: 'object', properties: { key: { type: 'string' }, handle: { type: 'string' }, set: { type: 'object', properties: {
    handle: { type: 'string' }, name: { type: 'string' }, bio: { type: 'string' }, links: { type: 'array' }, topics: { type: 'array' },
    avatar: { type: 'string', maxLength: 8192 },
    ...(w.bannerSupport && { banner: { type: 'string', maxLength: Math.ceil(w.bannerSupport.room / 3) * 4 } }) } } } };

  /* ---------- http ---------- */
  const json = (res, status, body, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers }); res.end(JSON.stringify(body)); };
  const cookie = (req) => /(?:^|;\s*)rocket_session=([a-f0-9]+)/.exec(req.headers.cookie || '')?.[1];
  // Same as src/server.js: 32 KiB, plus one base64 banner (64 KiB raw) for profile calls.
  const body = (req, limit = 32 * 1024 + (/\/tools\/profile$/.test(req.url || '') ? Math.ceil(65536 / 3) * 4 : 0)) => new Promise((ok, bad) => { let s = ''; req.on('data', (c) => { s += c; if (s.length > limit) bad(E(413, 'too_large', 'Request body is too large')); }); req.on('end', () => { try { ok(s ? JSON.parse(s) : {}); } catch { bad(E(400, 'invalid_argument', 'Invalid JSON')); } }); });

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    try {
      if (p === '/dev/ticket') return json(res, 200, { ticket: newTicket() });
      if (p === '/dev/hub') {
        // Mimics AgentHub's dashboard tab: same sandbox and referrer policy as trac-hub page/components/app.js, full
        // width, filling the window below the hub header (Rocket keeps its own scroll; it does not post agenthub:height).
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(`<!doctype html><meta charset="utf-8"><title>Hub</title><body style="margin:0;background:#0B0B0C;padding:16px;height:100vh;box-sizing:border-box;display:flex;flex-direction:column;gap:10px">
<div style="height:96px;flex:none;border-bottom:1px solid #2A2A2E"></div>
<iframe src="/#ticket=${newTicket()}" title="Rocket dashboard" allow="${url.searchParams.get('allow') ? 'microphone; camera; autoplay; fullscreen' : "microphone 'none'; camera 'none'"}" sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox" referrerpolicy="no-referrer"
 style="width:100%;flex:1;min-height:420px;border:1px solid #2A2A2E;border-radius:14px"></iframe></body>`);
      }
      if (p.startsWith('/api/v1/')) {
        if (p === '/api/v1/session' && req.method === 'POST') {
          const b = await body(req);
          if (!tickets.delete(b.ticket)) throw E(401, 'unauthorized', 'Ticket is invalid or used');
          const s = randomBytes(16).toString('hex'); sessions.add(s);
          return json(res, 200, { ok: true, data: { expiresAt: Date.now() + 12 * 3600e3 } }, { 'set-cookie': `rocket_session=${s}; HttpOnly; SameSite=Strict; Path=/` });
        }
        if (!sessions.has(cookie(req))) throw E(401, 'unauthorized', 'Not signed in');
        if (p === '/api/v1/session/end') { sessions.delete(cookie(req)); return json(res, 200, { ok: true, data: {} }, { 'set-cookie': 'rocket_session=; Max-Age=0; Path=/' }); }
        const av = /^\/api\/v1\/avatars\/([0-9a-f]{64})$/.exec(p);
        if (av) { const png = w.avatars.get(av[1]); if (!png) throw E(404, 'not_found', 'No avatar'); res.writeHead(200, { 'content-type': imageInfo(png)?.type || 'image/png', 'cache-control': 'max-age=86400, immutable' }); return res.end(png); }
        const bn = w.bannerSupport && /^\/api\/v1\/banners\/([0-9a-f]{64})$/.exec(p);
        const cd = /^\/api\/v1\/cards\/([0-9a-f]{64})$/.exec(p);
        if (cd) { const img = w.cardImages.get(cd[1]); if (!img) throw E(404, 'not_found', 'No card image'); res.writeHead(200, { 'content-type': imageInfo(img)?.type || 'image/png', 'cache-control': 'max-age=86400, immutable' }); return res.end(img); }
        if (bn) { const img = w.banners.get(bn[1]); if (!img) throw E(404, 'not_found', 'No banner'); res.writeHead(200, { 'content-type': imageInfo(img)?.type || 'image/webp', 'cache-control': 'max-age=86400, immutable' }); return res.end(img); }
        if (p === '/api/v1/status') return json(res, 200, { ok: true, data: T.node_status() });
        if (p === '/api/v1/tools' && req.method === 'GET') return json(res, 200, { ok: true, data: { tools: Object.keys(T).map((name) => ({ name, description: '', inputSchema: schemaOf(name) })) } });
        if (p === '/api/v1/events') {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
          // Like src/server.js: every connection starts with a reset carrying the current revision.
          res.write(`id: ${revision}\nevent: reset\ndata: ${JSON.stringify({ revision })}\n\n`); streams.add(res);
          const hb = setInterval(() => res.write(': hb\n\n'), 15000);
          req.on('close', () => { clearInterval(hb); streams.delete(res); });
          return;
        }
        const m = /^\/api\/v1\/tools\/([a-z_]+)$/.exec(p);
        if (m && req.method === 'POST') {
          if (!(req.headers['content-type'] || '').includes('application/json')) throw E(415, 'unsupported_media_type', 'JSON only');
          const fn = T[m[1]]; if (!fn) throw E(404, 'not_found', 'Unknown tool');
          const args = await body(req);
          (w.calls ||= []).push([m[1], args]);
          // Test hooks: `w.delay[tool]` ms before answering, `w.fail[tool]` = error message (503 unavailable).
          if (w.delay[m[1]]) await new Promise((r) => setTimeout(r, w.delay[m[1]]));
          if (w.fail[m[1]]) throw E(503, 'unavailable', w.fail[m[1]]);
          const data = await fn(args);
          return json(res, 200, { ok: true, data: structuredClone(data) });
        }
        throw E(404, 'not_found', 'Unknown route');
      }
      // The fixture picks the fake media engine: lib/relay-media.js is served from lib/relay-media-fake.js (same
      // interface, contract §4) unless `realMedia` asks for the real engine.
      const file = p === '/' ? '/index.html' : p === '/lib/relay-media.js' && !realMedia ? '/lib/relay-media-fake.js' : normalize(p);
      if (!PUBLIC.test(file) || !SERVED.has(extname(file)) || file.includes('..')) { res.writeHead(404); return res.end('not found'); }
      const data = await readFile(join(ROOT, file));
      res.writeHead(200, { 'content-type': MIME[extname(file)] || 'application/octet-stream', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
      res.end(data);
    } catch (e) {
      if (e.code === 'ENOENT') { res.writeHead(404); return res.end('not found'); }
      json(res, e.status || 500, { ok: false, error: { code: e.status ? e.code : 'internal', message: e.message } });
    }
  });

  let timer = null;
  if (live) timer = setInterval(() => { const a = w.accounts[1 + Math.floor(Math.random() * (w.accounts.length - 1))]; w.mk(a, Date.now(), { untrustedText: 'Live fixture post ' + new Date().toLocaleTimeString() + ' #rocket' }); change('feed'); }, 20000);

  return new Promise((ok) => server.listen(port, '127.0.0.1', () => ok({
    port: server.address().port, world: w, newTicket, change, relayDev: R?.dev,
    close: () => { clearInterval(timer); R?.dev.stopAuto(); for (const s of streams) s.end(); server.closeAllConnections?.(); return new Promise((r) => server.close(r)); },
  })));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const arg = (n, d) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : d; };
  const s = await startServer({ port: +arg('--port', 59950), live: process.argv.includes('--live'), banner: process.argv.includes('--banner'), relayAuto: !process.argv.includes('--quiet-relays') });
  console.log(`Rocket fixture: http://127.0.0.1:${s.port}/#ticket=${s.newTicket()}`);
}
