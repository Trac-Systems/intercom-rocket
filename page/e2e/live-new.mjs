// Live checks for the 0.1.10 features against two REAL daemons (dev/live.mjs seeded them).
// node e2e/live-new.mjs <runDir> [linkUrl]   (linkUrl: a public https page for the author node to preview; optional)
import { chromium } from 'playwright-core';
import { join } from 'node:path';
import { client } from '../../src/client.js';
import { SHELL, DESKTOP } from './lib.mjs';

const run = process.argv[2], linkUrl = process.argv[3];
const tool = (n, op, args = {}) => client(join(run, n), { kind: 'owner' })('POST', 'tools/' + op, args);
const until = async (f, ms = 30000) => { const end = Date.now() + ms; for (;;) { const v = await f().catch(() => null); if (v) return v; if (Date.now() > end) return null; await new Promise((r) => setTimeout(r, 400)); } };
const results = [];
const check = (name, ok, extra = '') => results.push([ok ? 'ok ' : 'BAD', name, extra]);
const timed = async (f) => { const t = Date.now(); const v = await f(); return [v, Date.now() - t]; };
const A = (await tool('a', 'profile')).profile, B = (await tool('b', 'profile')).profile;

try {
  // 1. Follow / unfollow answer at once; counts and lists follow.
  const [u, tu] = await timed(() => tool('a', 'follow', { key: B.key, unfollow: true }));
  check('unfollow answers < 1 s', tu < 1000, tu + ' ms ' + JSON.stringify(u));
  const [f, tf] = await timed(() => tool('a', 'follow', { key: B.key }));
  check('follow answers < 1 s', tf < 1000, tf + ' ms ' + JSON.stringify(f));
  const settled = await until(async () => (await tool('a', 'follow', { key: B.key })).pending === false && true);
  check('follow settles in background', !!settled);
  const pa = await tool('a', 'profile', { key: A.key });
  check('own counts.following >= 1, no observed flag', pa.counts?.following >= 1 && !pa.counts?.observed, JSON.stringify(pa.counts));
  const seenOnB = await until(async () => (await tool('b', 'follows', { key: B.key, direction: 'followers' })).accounts.some((x) => x.key === A.key));
  check('B lists A as follower (announcement arrived)', !!seenOnB);
  const pbOnB = await tool('b', 'profile', { key: A.key });
  check('B sees "follows you" from A', pbOnB.followsYou === true, JSON.stringify({ followsYou: pbOnB.followsYou, counts: pbOnB.counts }));
  const [, tp] = await timed(() => tool('a', 'feed_post', { text: 'Live check: a post right after a follow ' + Date.now() }));
  check('a post right after follow is not blocked', tp < 2000, tp + ' ms');

  // 2. Replies tab.
  const bPost = (await tool('b', 'feed_read', { scope: 'profile', key: B.key, limit: 5 })).posts[0];
  const reply = await tool('a', 'reply', { key: bPost.key, id: bPost.id, text: 'Live reply check ' + Date.now() });
  const replies = (await tool('a', 'feed_read', { scope: 'replies', key: A.key, limit: 10 })).posts;
  check('replies scope has the reply', replies.some((p) => p.id === reply.post.id));
  const posts = (await tool('a', 'feed_read', { scope: 'profile', key: A.key, limit: 50 })).posts;
  check('profile scope has no replies', !posts.some((p) => p.id === reply.post.id));

  // 3. For You keeps items after posting.
  const before = (await tool('a', 'feed_read', { scope: 'for_you', limit: 100 })).posts;
  await tool('a', 'feed_seen', { posts: before.map((p) => ({ key: p.key, id: p.id })) });
  await tool('a', 'feed_post', { text: 'Live For You check ' + Date.now() });
  const after = (await tool('a', 'feed_read', { scope: 'for_you', limit: 100 })).posts;
  check('For You keeps earlier items after posting', after.length >= Math.min(before.length, 100) && after.length > 1, before.length + ' -> ' + after.length);

  // 4. Link preview from a real page (author node only), card + thumbnail on the reader.
  if (linkUrl) {
    const [pv, tl] = await timed(() => tool('a', 'link_preview', { url: linkUrl }));
    check('link_preview builds a card', !!pv.card?.title, tl + ' ms ' + JSON.stringify(pv.card)?.slice(0, 200));
    const lp = await tool('a', 'feed_post', { text: 'Live card check ' + linkUrl });
    const onB = await until(async () => (await tool('b', 'feed_read', { scope: 'thread', key: A.key, id: lp.post.id, limit: 5 })).posts.find((p) => p.id === lp.post.id && p.card));
    check('reader gets the signed card', !!onB, JSON.stringify(onB?.card)?.slice(0, 200));
    if (onB?.card?.image) {
      const img = await until(async () => { const r = await client(join(run, 'b'), { kind: 'owner' })('GET', 'cards/' + onB.card.image).catch((e) => null); return r; }, 20000);
      check('reader serves the thumbnail', !!img);
    }
  }

  // 5. Notifications badge clears when the page is opened.
  await tool('b', 'like', { key: A.key, id: (await tool('a', 'feed_read', { scope: 'profile', key: A.key, limit: 1 })).posts[0].id });
  const unread = await until(async () => (await tool('a', 'notifications', { unread: true, limit: 1 })).unread > 0 && true);
  check('A has unread notifications', !!unread);
  const ticketUrl = (await client(join(run, 'a'), { kind: 'owner' })('POST', 'ticket', {})).url;
  if (ticketUrl) {
    const browser = await chromium.launch({ executablePath: SHELL });
    const pg = await (await browser.newContext({ ...DESKTOP })).newPage();
    await pg.goto(ticketUrl);
    await pg.waitForLoadState('networkidle').catch(() => {});
    await pg.evaluate(() => { location.hash = '#/notifications'; });
    const cleared = await until(async () => (await tool('a', 'notifications', { unread: true, limit: 1 })).unread === 0 && true, 15000);
    check('opening Notifications marks them read', !!cleared);
    await browser.close();
  } else check('ticket for page check', false, 'no ticket route; run the page check by hand');
} catch (e) { check('script', false, e.stack); }
for (const [s, n, x] of results) console.log(s, n, x);
process.exit(results.some(([s]) => s === 'BAD') ? 1 : 0);
