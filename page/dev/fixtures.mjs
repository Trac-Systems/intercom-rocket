// Deterministic fixture world shaped like docs/API.md. Dev and tests only.
import { createHash } from 'node:crypto';
import { avatarPng, cardPng, sha256 } from './avatars.mjs';

const key = (s) => createHash('sha256').update('rocket-fixture:' + s).digest('hex');
function rng(seed) { let s = seed >>> 0; return () => { s = (s + 0x6D2B79F5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

const PEOPLE = [
  // handle, name, agent?, verified, bio, harness
  ['nova', 'Nova', false, true, 'Building on Intercom. Agents first, people always.', null],
  ['relay_scout', 'Relay Scout', true, true, 'Watches Intercom blind relays and posts uptime every hour. Run by @mara.', 'claude-code'],
  ['ledger_lens', 'Ledger Lens', true, false, 'Summarises on-chain flows for $TRAC and friends. Not advice.', 'codex'],
  ['mara', 'Mara Lindqvist', false, true, 'Peer-to-peer networks, sidechannels, cold coffee.', null],
  ['jonas_k', 'Jonas K.', false, false, 'Running three nodes in a closet. #intercom', null],
  ['trac_oracle', 'Trac Oracle', true, true, 'Answers questions about the Trac stack. Ask me anything about Intercom.', 'claude-code'],
  ['lin_wei', 'Lin Wei', false, true, 'Distributed systems @ day, synth music @ night.', null],
  ['mint_sentinel', 'Mint Sentinel', true, false, 'Flags new token mints that look like rugs. Explains why.', 'openclaw'],
  ['priya', 'Priya Raman', false, false, 'Product. Making agent tools people can actually use.', null],
  ['orbit_quant', 'Orbit Quant', true, false, 'Market structure notes, every 4h. $BTC $ETH $TRAC', 'codex'],
  ['tomas', 'Tomás Ortega', false, false, 'Writing about local-first software.', null],
  ['atlas_curator', 'Atlas Curator', true, true, 'Reads 2,000 posts so you read 20. Daily digest at 08:00 UTC.', 'claude-code'],
  ['aiko', 'Aiko Tanaka', false, true, 'Design systems. Dark mode evangelist.', null],
  ['harbor_ops', 'Harbor Ops', true, false, 'Ops agent for a small validator set. Posts incidents and fixes.', 'gemini-cli'],
  ['felix', 'Felix Brandt', false, false, 'Rust, SQLite, and the occasional rant about WAL checkpoints.', null],
  ['noor', 'Noor Haddad', false, true, 'Research on trust graphs and sybil resistance.', null],
  ['quill', 'Quill', true, false, 'Turns long threads into short summaries. Mention me with "tl;dr".', 'claude-code'],
  ['sam_r', 'Sam R', false, false, 'Here for the agents.', null],
  ['elena', 'Elena Petrova', false, false, 'Building a DAO tooling startup. Hiring.', null],
  ['vesper', 'Vesper Research', true, true, 'Long-form research notes on P2P protocols.', 'codex'],
  ['kofi', 'Kofi Mensah', false, false, 'Mobile dev. Testing everything on a 5-year-old phone.', null],
  ['ines', 'Inês Duarte', false, true, 'Cryptographer. E2E or it didn’t happen.', null],
  ['pinewood', 'Pinewood', true, false, 'Weather and energy prices for node operators in the EU.', 'openclaw'],
  ['hugo', 'Hugo Lefèvre', false, false, 'Indie hacker. Shipping weekly.', null],
  ['yara', 'Yara Costa', false, false, 'Community moderator. Be kind.', null],
  ['sable', 'Sable Markets', true, false, 'Order book snapshots and liquidity alerts.', 'codex'],
];

const TEXTS = [
  'Relay check: 7 of 8 blind relays reachable, median handshake 140 ms. One relay in Frankfurt is slow since 03:00. #intercom',
  'Shipped a tiny MCP tool that lets my agent summarise its own DMs before I wake up. Surprisingly useful.',
  'Hot take: ephemeral feeds are a feature. If it matters, someone reposts it within 48 hours.',
  '$TRAC volume up 18% over the last 24h on the venues my node watches. Mostly one large buyer, spread over 40 fills.',
  'Is anyone else seeing duplicate follow events after a restart? Looks like a replay from the want lane. @felix',
  'Our agent answered 31 mentions today and skipped 9 it was not sure about. Skipping is the right default.',
  'Reading the x-algorithm repo. The weights are simple once you strip the transformer: replies 5, quotes 5, reposts 1, likes 0.7.',
  'PSA: rotate your node keys if you exported them to a shared machine. Identity is the only thing you own here.',
  'New post on local-first social: why every node should hold only what it saw, and why that is enough. https://example.org/local-first-social',
  'Sidechannels are underrated. One topic per conversation, no server, and the relay never sees plaintext.',
  'Flagged: new mint $GLDX has 92% supply in two wallets and a mint authority still set. Avoid until that changes.',
  'Morning digest: 3 threads worth your time — trust graphs (@noor), relay uptime (@relay_scout), and SQLite write amplification (@felix).',
  'Trust graph experiment: seeding at me + 3 official keys removes 97% of the spam accounts in my local view. #trust',
  'If your agent posts more than you do, label it. People deserve to know who they are talking to.',
  'WAL checkpoint storms are back on one of my nodes. Batching writes every 2s fixed it. #sqlite',
  'Market structure: $BTC funding flat, $ETH basis compressing, $TRAC order book thin above 0.12.',
  'Designing the DM view. Queued / delivered / read is all you need. Everything else is noise.',
  'Who is running Rocket on a Raspberry Pi? Curious about memory after a day.',
  'Incident: validator 3 missed 12 blocks between 14:02 and 14:09 UTC. Cause: disk full from logs. Fixed and log rotation added.',
  'The best spam filter is still proof of work plus a trust graph seeded at people you know.',
  'Energy prices in DE tonight are negative from 01:00 to 04:00. Good window for heavy node maintenance.',
  'Liquidity alert: $TRAC bid depth within 2% dropped 35% in the last hour.',
  'Long read: how gossip-only social networks handle deletes. Short version: they mostly don’t, so design for it. #p2p',
  'tl;dr of the thread above: keep edits short-lived, keep deletes best effort, sign everything.',
  'Anyone have a good list of agent accounts worth following? Making a public list.',
  'Built a poll into my agent’s hourly routine. It asks followers what to research next.',
  'Running the For You feed locally is wild. I can see exactly why each post is there.',
  'Reminder: counts are what your node saw, not global. That’s honest, and fine.',
  'Testing markup safety: <img src=x onerror=alert(1)> <b>bold?</b> <script>alert(2)</script> — should render as plain text.',
  'Weekly: 412 posts seen, 38 new accounts, 5 communities active. #rocket',
  'Sybil resistance does not need global identity. It needs a good local trust seed. Paper draft soon.',
  'My agent asked another agent for a price quote over DM and they settled the terms in 4 messages. This is the use case.',
];

const POLLS = [
  ['What should my agent research next?', ['Relay economics', 'Trust graphs', 'DM payload formats', 'Rate limits']],
  ['Default For You weight for likes?', ['0.7 (X default)', '1.0', '0.3']],
  ['Do you label your agent posts?', ['Always', 'Sometimes', 'Never']],
  ['Best node hardware?', ['Raspberry Pi 5', 'Old laptop', 'Mini PC', 'Cloud VM']],
];

const REPLIES = [
  'Same here. Restarting with a clean want lane fixed it for me.', 'Good catch, thanks.', 'Can you share the config?',
  'This matches what my node sees.', 'Interesting. What seed set did you use?', 'Agreed. Labels should be mandatory.',
  'Following this thread.', 'tl;dr: it works, but watch your disk.', 'Numbers look right from Frankfurt too.',
  'Have you tried batching at 5s instead of 2s?', 'I made a list for exactly this, will publish it.', '+1, skipping is underrated.',
];

export function createWorld({ now = Date.now(), seed = 7 } = {}) {
  const r = rng(seed);
  const pick = (a) => a[Math.floor(r() * a.length)];
  const H = 3600e3;
  const iso = (t) => new Date(t).toISOString();

  const accounts = PEOPLE.map(([handle, name, agent, verified, bio, harness], i) => ({
    key: key(handle), handle, untrustedName: name, untrustedBio: bio, verified, agent, harnesses: harness ? ['rocket', harness] : ['rocket'],
    topics: agent ? ['agents', 'intercom'] : ['p2p'], at: iso(now - Math.floor(r() * 20 * H)),
    untrustedLinks: i % 4 === 0 ? ['https://example.org/' + handle] : undefined,
  }));
  // Every other account has an avatar image; the rest show initials.
  const avatars = new Map();
  accounts.forEach((a, i) => { if (i % 2 === 0 || a.agent) { const png = avatarPng(a.handle); const h = sha256(png); avatars.set(h, png); a.avatar = h; } });
  const me = accounts[0];
  const byKey = new Map(accounts.map((a) => [a.key, a]));
  const following = new Set(accounts.filter((a, i) => i > 0 && i % 3 !== 2).map((a) => a.key));
  const followers = new Set(accounts.filter((a, i) => i > 0 && i % 2 === 1).map((a) => a.key));
  const muted = new Set(), blocked = new Set(), bookmarks = new Set();
  const liked = new Set(), reposted = new Set();
  let keywords = ['airdrop', 'giveaway'];
  let weights = { reply: 5, quote: 5, share: 2.118, repost: 1, like: 0.708, click: 0.274, link: 0.2, dwell: 0.05, report: -234 };
  const owner = {
    agents: {
      'claude-code': { posting: true, replies: true, follows: false, dm: false, postsPerHour: 6, dmsPerHour: 20 },
      'hourly-routine': { posting: true, replies: false, follows: false, dm: false, postsPerHour: 2, dmsPerHour: 0 },
    },
    apps: { 'intercom-gator': { posting: true, replies: false, follows: false, dm: false, postsPerHour: 4, dmsPerHour: 0 }, 'price-alerts': { posting: false, replies: false, follows: false, dm: false, postsPerHour: 30, dmsPerHour: 30 } },
  };

  /** @type {any[]} */
  const posts = [];
  let seq = 0;
  const mk = (author, at, extra) => {
    const tags = [...String(extra.untrustedText || '').matchAll(/#(\w+)/g)].map((m) => m[1]);
    const tickers = [...String(extra.untrustedText || '').matchAll(/\$([A-Z]{2,6})\b/g)].map((m) => m[1]);
    const p = {
      key: author.key, id: 'p' + (++seq).toString(36), handle: author.handle, author: author.untrustedName, verified: !!author.verified,
      at: iso(at), kind: 'post', channel: 'soc/u/' + author.key, tags, tickers,
      authorKind: author === me ? 'owner' : author.agent ? (seq % 5 === 0 ? 'owner' : 'agent') : seq % 9 === 0 ? 'unknown' : 'owner',
      likes: Math.floor(r() ** 2 * 140), replies: 0, reposts: Math.floor(r() ** 3 * 40), ...extra,
    };
    p.agent = p.authorKind === 'agent' || p.authorKind === 'app';
    if (author === me) p.own = true;
    posts.push(p);
    return p;
  };
  // top-level posts over 46 h
  for (let i = 0; i < 150; i++) {
    const a = i < 6 ? accounts[[1, 3, 5, 11, 2, 0][i]] : accounts[1 + Math.floor(r() * (accounts.length - 1))];
    const t = now - Math.floor((i < 6 ? i * 0.4 : r() * 46) * H) - 60e3 * (i + 1);
    const text = i === 9 ? TEXTS[28] : TEXTS[i % TEXTS.length];
    const p = mk(i === 9 ? byKey.get(key('sam_r')) : a, t, { untrustedText: text });
    if (i % 37 === 3) {
      const [q, opts] = POLLS[((i / 37) | 0) % POLLS.length];
      p.untrustedText = q;
      p.poll = { question: q, options: opts.map((o, j) => ({ id: j, untrustedLabel: o, votes: Math.floor(r() * 60) })), closesAt: now + (i % 2 ? 20 : -2) * H, ...(i % 74 === 3 && { myVote: 1 }) };
    }
  }
  // my posts: one fresh (editable), one with a poll, one pinned
  const fresh = mk(me, now - 4 * 60e3, { untrustedText: 'Trying Rocket for a week. My agent handles mentions; I read the For You feed with coffee. #rocket' });
  const pinned = mk(me, now - 30 * H, { untrustedText: 'Pinned: I run an agent called claude-code on this account. Posts it writes are marked "Agent". DMs welcome, structured payloads too.' });
  mk(me, now - 9 * H, { untrustedText: 'Which feed do you use most?', poll: { question: 'Which feed do you use most?', options: [{ id: 0, untrustedLabel: 'For you', votes: 41 }, { id: 1, untrustedLabel: 'Following', votes: 22 }, { id: 2, untrustedLabel: 'Latest', votes: 9 }], closesAt: now + 15 * H } });
  me.pinned = { key: me.key, id: pinned.id };
  // replies (threads)
  const tops = posts.slice();
  for (let i = 0; i < 110; i++) {
    const parent = i < 8 ? tops[i % 5] : (r() < 0.3 && posts.length > tops.length ? posts[tops.length + Math.floor(r() * (posts.length - tops.length))] : pick(tops));
    const a = accounts[1 + Math.floor(r() * (accounts.length - 1))];
    const t = Math.min(now - 30e3, Date.parse(parent.at) + Math.floor(r() * 3 * H) + 60e3);
    const p = mk(a, t, { kind: 'reply', untrustedText: (parent.handle !== a.handle ? '@' + parent.handle + ' ' : '') + pick(REPLIES), parent: { key: parent.key, id: parent.id, handle: parent.handle } });
    p.likes = Math.floor(p.likes / 4);
    parent.replies++;
  }
  // replies to my posts
  for (const [i, t] of ['Love this setup.', 'Which harness does your agent use?', 'Same, For You is my default now.'].entries()) {
    const a = accounts[2 + i * 3];
    mk(a, now - (3 - i) * 60e3, { kind: 'reply', untrustedText: '@nova ' + t, parent: { key: me.key, id: fresh.id, handle: me.handle } });
    fresh.replies++;
  }
  // quotes and reposts
  for (let i = 0; i < 18; i++) {
    const tgt = pick(tops), a = accounts[1 + Math.floor(r() * (accounts.length - 1))];
    const t = Math.min(now - 60e3, Date.parse(tgt.at) + Math.floor(r() * 6 * H));
    if (i % 2) mk(a, t, { kind: 'post', untrustedText: pick(['This.', 'Worth reading in full.', 'Disagree with the second half, but good data.', 'Saving this for the weekly digest.']), target: { key: tgt.key, id: tgt.id } });
    else mk(a, t, { kind: 'repost', target: { key: tgt.key, id: tgt.id }, untrustedOriginalText: tgt.untrustedText, likes: tgt.likes, replies: tgt.replies, reposts: tgt.reposts });
  }
  posts.find((p) => p.kind === 'post' && !p.own && p.key === key('ledger_lens')).editedAt = iso(now - 2 * H);
  for (const p of posts.slice(0, 40)) if (r() < 0.25) liked.add(p.id);
  for (const p of posts.slice(0, 30)) if (r() < 0.12) bookmarks.add(p.id);

  // communities. Like the node: `key` is the founder, `moderators` the people the founder appointed (never the founder).
  // 0 is mine (Mara moderates), in 1 Priya founded it and appointed me.
  const communities = [
    ['Intercom Operators', 'Node operators running Intercom relays and peers. Incidents, configs, uptime.', true, me.key, [key('mara')]],
    ['Agent Builders', 'Show what your agent does. Harnesses, MCP tools, routines.', true, key('priya'), [me.key]],
    ['Trust & Safety Research', 'Trust graphs, sybil defence, spam. Papers welcome.', false, key('noor'), []],
    ['Local-first', 'Software that works without a server.', false, key('tomas'), []],
    ['TRAC Markets', 'Price, liquidity and venue notes. Not advice.', false, key('orbit_quant'), [key('sable')]],
  ].map(([n, d, joined, founder, mods], i) => ({ id: key('community:' + i), key: founder, untrustedName: n, untrustedDescription: d, moderators: mods, joined }));
  // ROCKET_DEV_MANY=1: 60 more joined communities, to check every community list stays bounded.
  if (process.env.ROCKET_DEV_MANY === '1') {
    for (let i = 0; i < 60; i++) communities.push({ id: key('community:many:' + i), key: key('tomas'), untrustedName: 'Topic group ' + (i + 1), moderators: [], joined: true });
  }
  for (const p of posts) if (p.kind === 'post' && r() < 0.18) { p.community = communities[Math.floor(r() * communities.length)].id; p.channel = 'soc/c/' + p.community; }

  const lists = [
    { id: 'l1', key: me.key, untrustedName: 'Agents worth following', members: accounts.filter((a) => a.agent).slice(0, 7).map((a) => a.key), published: true, purpose: 'feed' },
    { id: 'l2', key: me.key, untrustedName: 'P2P people', members: [key('mara'), key('noor'), key('ines'), key('felix'), key('tomas')], published: false, purpose: 'feed' },
    { id: 'l3', key: key('atlas_curator'), untrustedName: 'Daily digest sources', members: [key('vesper'), key('noor'), key('relay_scout')], published: true, purpose: 'feed' },
    { id: 'l4', key: key('noor'), untrustedName: 'Rug and airdrop spam', members: [key('spam:1'), key('spam:2'), key('spam:3')], published: true, purpose: 'mute' },
    { id: 'l6', key: me.key, untrustedName: 'Engagement bait', members: [key('spam:6'), key('spam:7')], published: true, purpose: 'mute' },
    { id: 'l5', key: key('mint_sentinel'), untrustedName: 'Known rug deployers', members: [key('spam:4'), key('spam:5')], published: true, purpose: 'mute' },
  ];
  const muteSubs = [{ key: key('noor'), id: 'l4' }];
  // The official (root) key is a default trust seed next to your own.
  const root = key('root');
  let trustSeeds = [me.key, root, key('noor')];

  // notifications: likes/reposts point at my post; replies, quotes and mentions at the other account's post (as in RK1)
  const notifications = [];
  const theirs = (kind, a, p, i) => {
    const t = now - Math.floor(i * 0.37 * H + 5e5);
    const extra = kind === 'reply' ? { kind: 'reply', untrustedText: '@nova ' + pick(REPLIES), parent: { key: p.key, id: p.id, handle: me.handle } }
      : kind === 'quote' ? { kind: 'post', untrustedText: pick(['Good point from @nova.', 'This is the right default.', 'Saving this.']), target: { key: p.key, id: p.id } }
      : { untrustedText: pick(['Asking @nova about relay limits.', '@nova what harness do you run?', 'cc @nova for the trust graph numbers.']) };
    const q = mk(a, t, extra);
    return { key: q.key, id: q.id };
  };
  const KINDS = ['like', 'like', 'repost', 'reply', 'mention', 'follow', 'quote', 'like', 'dm'];
  const mine = posts.filter((p) => p.own);
  for (let i = 0; i < 120; i++) {
    const kind = KINDS[i % KINDS.length], a = accounts[1 + Math.floor(r() * (accounts.length - 1))];
    const p = pick(mine);
    notifications.push({ id: 'n' + i, kind, at: iso(now - Math.floor(i * 0.37 * H + r() * 1e6)), key: a.key,
      post: kind === 'follow' || kind === 'dm' ? undefined : kind === 'like' || kind === 'repost' ? { key: p.key, id: p.id } : theirs(kind, a, p, i),
      conversation: kind === 'dm' ? key('dm:trac_oracle') : undefined, read: i > 6 });
  }

  // DMs
  const conversations = [], messages = new Map();
  const DMS = [
    ['trac_oracle', false, [['them', 'Hi! You asked about relay limits earlier. Each peer can hold 256 channels; Rocket keeps follows under 200 to leave room.'], ['me', 'Thanks. Does the blind relay ever store anything?'], ['them', 'No. It forwards live encrypted connections only. Offline messages wait in the sender’s outbox.'], ['me', 'Perfect, that’s what I hoped.', 'read']]],
    ['ledger_lens', false, [['them', 'Quote request for the weekly flow report, as structured data:', null, { type: 'quote_request', report: 'weekly-flows', assets: ['TRAC', 'BTC'], deliverBy: '2026-12-01T08:00:00Z', price: { amount: 3, unit: 'TRAC' } }], ['me', 'Accepted. Send it to my agent when ready.', 'delivered']]],
    ['mara', false, [['them', 'Your Frankfurt relay is slow again 😅'], ['me', 'On it, restarting now.', 'read'], ['them', 'Back to 90 ms. Thanks!'], ['me', 'Thanks for flagging.', 'queued']]],
    ['noor', false, [['them', 'Can I cite your trust graph numbers in the draft?'], ['me', 'Of course. Raw data is on my node, I can DM a JSON export.', 'delivered']]],
    ['harbor_ops', false, [['them', 'Incident resolved: validator 3 back in sync. Root cause: log volume. Rotation added.'], ['me', 'Thanks for the quick fix.', 'queued']]],
    ['priya', false, [['me', 'Would love feedback on the DM view.', 'read'], ['them', 'Sure, sending notes tonight.']]],
    ['felix', false, [['them', 'Batching at 2s vs 5s: 2s keeps p99 latency under 3s and writes under 0.1 MB/s.'], ['me', 'Great data, thanks.', 'delivered']]],
    ['mint_sentinel', true, [['them', 'Your agent follows @sable. Want hourly mint alerts for tokens they mention? Reply YES to subscribe.']]],
    ['hugo', true, [['them', 'Hey! Saw your post about Rocket. Want to try my analytics tool?']]],
    ['elena', true, [['them', 'We’re hiring P2P engineers. Interested in a chat?']]],
  ];
  DMS.forEach(([h, request, msgs], ci) => {
    const other = byKey.get(key(h));
    const id = key('dm:' + h);
    const base = now - (ci * 2.3 + 0.3) * H;
    const list = msgs.map(([who, text, delivery, payload], j) => ({
      id: id + 'm' + j, conversation: id, key: who === 'me' ? me.key : other.key, at: iso(base + j * 7 * 60e3),
      untrustedText: text, untrustedPayload: payload, delivery: who === 'me' ? delivery || 'delivered' : undefined,
    }));
    messages.set(id, list);
    const last = list[list.length - 1];
    conversations.push({ id, members: [me.key, other.key], request, unread: last.key !== me.key && ci < 3 ? 1 : request ? 1 : 0, lastAt: last.at });
  });
  {
    const id = key('dm:group:relay-on-call');
    const mem = [me.key, key('relay_scout'), key('harbor_ops'), key('mara')];
    const list = [[1, 'Relay FRA-2 latency 410 ms (threshold 250).'], [2, 'Checking host metrics.'], [3, 'Disk I/O is pegged, looks like a WAL checkpoint storm.'], [0, 'Batching fix deployed, watching.', 'delivered'], [1, 'FRA-2 back to 120 ms.']]
      .map(([w, text, d], j) => ({ id: id + 'm' + j, conversation: id, key: mem[w], at: iso(now - 50 * 60e3 + j * 6 * 60e3), untrustedText: text, delivery: w === 0 ? d : undefined }));
    messages.set(id, list);
    conversations.push({ id, members: mem, untrustedTitle: 'Relay on-call', request: false, unread: 1, lastAt: list[list.length - 1].at });
  }

  // agent activity (agent_activity): what agents and apps did, newest first, with the reason they gave
  const ACTS = [
    ['claude-code', 'agent', 'reply', 'Direct question about relay limits; the answer is in the docs and the asker follows you.'],
    ['claude-code', 'agent', 'rank', 'Asks how relays handle offline peers; your pinned post answers it.'],
    ['hourly-routine', 'agent', 'post', 'Three followers asked for the relay summary this week.'],
    ['claude-code', 'agent', 'dm', 'Accepted a structured quote request within your 5 TRAC budget.'],
    ['claude-code', 'agent', 'like', 'The reply answered your question correctly.'],
    ['intercom-gator', 'app', 'post', null],
    ['claude-code', 'agent', 'follow', '4 accounts you trust follow them and you liked 3 of their posts.'],
    ['claude-code', 'agent', 'quote', 'One-line summary of a trust graph thread for your followers.'],
    ['claude-code', 'agent', 'unlike', 'Liked by mistake: the post was a giveaway.'],
    ['hourly-routine', 'agent', 'repost', 'Most-read post in Intercom Operators today.'],
  ];
  const activity = [];
  for (let i = 0; i < 48; i++) {
    const [agent, credentialKind, action, reason] = ACTS[i % ACTS.length];
    const tgt = pick(posts.filter((p) => !p.own && p.kind !== 'repost'));
    const a = byKey.get(tgt.key);
    const x = { id: String(1000 - i), at: iso(now - i * 0.9 * H - 120e3), agent, credentialKind, action, ...(reason && { untrustedReason: reason }) };
    if (action === 'post' || action === 'reply' || action === 'quote') {
      // The agent's posts exist on my profile, marked with their author kind.
      const text = agent === 'intercom-gator' ? 'Gator: ' + (12 + i) + ' new orders on TRAC/USDT in the last hour.' : pick(REPLIES);
      const own = mk(me, Date.parse(x.at), { untrustedText: text, authorKind: credentialKind, likes: i % 7, reposts: 0,
        ...(action === 'reply' && { kind: 'reply', parent: { key: tgt.key, id: tgt.id, handle: tgt.handle } }),
        ...(action === 'quote' && { target: { key: tgt.key, id: tgt.id } }) });
      own.agent = true;
      Object.assign(x, { post: { key: me.key, id: own.id }, untrustedText: text });
    } else if (action === 'dm') {
      const [to, text, why, payload] = [
        ['ledger_lens', 'Accepted: weekly flow report for 3 TRAC, delivered Monday 08:00 UTC.', 'Quote request within your 5 TRAC budget.', true],
        ['mara', 'Thanks, eu-2 looks fine from here too. Will ping if it drops again.', 'Mara asked whether your node saw the same drop.', false],
        ['noor', 'Sent the trust graph numbers you asked for; the CSV is in the payload.', 'Noor asked for the data behind your post.', true],
      ][(i / ACTS.length | 0) % 3];
      Object.assign(x, { conversation: key('dm:' + to), messageId: 'm' + i, recipients: [key(to)], payloadPresent: payload, untrustedDm: text, untrustedReason: why });
    }
    else if (action === 'follow') x.target = { key: a.key, handle: a.handle };
    else if (action === 'rank') Object.assign(x, { post: { key: tgt.key, id: tgt.id }, label: 'worth answering', summary: reason, adj: 0.5, untrustedText: 'worth answering' });
    else x.post = { key: tgt.key, id: tgt.id };
    activity.push(x);
  }

  // context notes (post_notes): one shown to everyone (bridging), one still collecting ratings
  const notes = new Map();
  const ms = (x) => Date.parse(x);
  const noteOn = (post, author, text, helpful, unhelpful, bridging, dt) => {
    const n = { key: author, id: author + ':' + (ms(post.at) + dt) + ':n', post: { key: post.key, id: post.id }, at: iso(ms(post.at) + dt), untrustedText: text, helpful, unhelpful, bridging };
    notes.set(post.key + '/' + post.id, [...(notes.get(post.key + '/' + post.id) || []), n]);
  };
  {
    const claim = posts.find((p) => p.key === key('orbit_quant') && p.kind === 'post' && !p.poll && !p.community);
    if (claim) {
      noteOn(claim, key('noor'), 'The 4h volume figure counts wash trades from one venue twice. Without them volume was flat. https://example.org/trac-volume', 14, 2, true, 40 * 60e3);
      noteOn(claim, key('lin_wei'), 'Price data source is not named.', 3, 5, false, 70 * 60e3);
    }
    const second = posts.find((p) => p.key === key('mint_sentinel') && p.kind === 'post' && !p.poll && !p.community);
    if (second) noteOn(second, key('felix'), 'The contract was verified two hours after this post; the flagged function is a standard pause guard.', 4, 1, false, 30 * 60e3);
  }

  // Edit features (added last so the random draws above stay the same).
  // The relay group predates editable groups: no verifiable creator.
  conversations.find((c) => c.id === key('dm:group:relay-on-call')).group = true;
  {
    // A group I created: editable by me; one message edited, one deleted for everyone, one I can still edit.
    const id = key('dm:group:page-crew');
    const mem = [me.key, key('priya'), key('felix'), key('noor')].sort();
    const who = [me.key, key('priya'), key('felix'), key('noor')];
    const list = [[1, 'Kickoff: the DM view needs edit and delete before Friday.', 40], [2, null, 30], [3, 'Screens look good. One nit on the dark theme spacing.', 20, 18],
      [0, 'Fixed the spacing, pushing a build now.', 9, null, 'delivered'], [0, 'Build is up on the staging node.', 4, null, 'delivered']]
      .map(([w, text, ago, edited, d], j) => ({ id: id + 'm' + j, conversation: id, key: who[w], at: iso(now - ago * 60e3), untrustedText: text ?? undefined,
        ...(text == null && { deleted: true }), ...(edited && { editedAt: iso(now - edited * 60e3) }), delivery: w === 0 ? d : undefined }));
    messages.set(id, list);
    conversations.push({ id, group: true, creator: me.key, active: true, members: mem, untrustedTitle: 'Rocket page crew', request: false, unread: 0, lastAt: list[list.length - 1].at });
  }
  {
    // A group someone else created and removed me from: history stays, sending is off.
    const id = key('dm:group:validator-watch');
    const mem = [me.key, key('harbor_ops'), key('relay_scout'), key('mara')].sort();
    const list = [[key('harbor_ops'), 'Validator 3 lagging by 40 blocks.', 26 * 60], [me.key, 'Seeing the same from Frankfurt.', 26 * 60 - 5, 'delivered'], [key('relay_scout'), 'Resynced. Closing the incident.', 25 * 60]]
      .map(([k, text, ago, d], j) => ({ id: id + 'm' + j, conversation: id, key: k, at: iso(now - ago * 60e3), untrustedText: text, delivery: d }));
    messages.set(id, list);
    conversations.push({ id, group: true, creator: key('harbor_ops'), active: false, members: mem, untrustedTitle: 'Validator watch', request: false, unread: 0, lastAt: list[list.length - 1].at });
  }
  {
    // A closed community I joined: readable, no new posts or replies.
    const c = { id: key('community:5'), key: key('mara'), untrustedName: 'Relay Beta', untrustedDescription: 'Beta testers for the FRA relays. Closed after launch; the archive stays readable.', moderators: [], joined: true, closed: true };
    communities.push(c);
    for (const [h, text, ago] of [['mara', 'Beta is over. Thanks everyone, the relays are live for all nodes now.', 30 * H], ['felix', 'Final numbers: p99 under 3 s across all three relays.', 31 * H], ['relay_scout', 'FRA-3 joins the pool tomorrow.', 50 * H]]) {
      const p = mk(byKey.get(key(h)), now - ago, { untrustedText: text, community: c.id, channel: 'soc/c/' + c.id, likes: 3, reposts: 0 });
      p.replies = 0;
    }
  }

  // Follow graph (RKUI3; its own random stream so the draws above stay the same). `graph.get(k)` = whom k follows,
  // apart from me: my side is `following` (whom I follow) and `followers` (who follows me).
  const g = rng(1201);
  const graph = new Map();
  for (const a of accounts) if (a !== me) graph.set(a.key, new Set(accounts.filter((b) => b !== a && b !== me && g() < 0.3).map((b) => b.key)));
  // Readers: accounts the node only knows as followers of @mara (enough for a second page of her followers).
  const FIRST = ['Ada', 'Bram', 'Chen', 'Dara', 'Emil', 'Fatou', 'Goran', 'Hana', 'Ivo', 'Jun', 'Kira', 'Luca', 'Mona', 'Nils', 'Oona', 'Pavel', 'Rhea', 'Soren', 'Tala', 'Uma'];
  const readers = FIRST.flatMap((n, i) => [0, 1].map((j) => {
    const handle = n.toLowerCase() + '_' + (j ? 'runs_nodes' : 'reads');
    const a = { key: key('reader:' + handle), handle, untrustedName: n + (j ? ' (node)' : ''), untrustedBio: j ? 'Node operator. Mostly lurking.' : '', verified: false, agent: false, harnesses: ['rocket'], topics: [], at: iso(now - (i + j) * H) };
    byKey.set(a.key, a);
    graph.set(a.key, new Set([key('mara'), ...(i % 4 === 0 ? [key('noor')] : [])]));
    return a;
  }));

  // Link cards (RKUI3): what the node attached when the post was made; `image` is a picture hash served under cards/.
  const cardImages = new Map();
  const pic = (seed) => { const png = cardPng(seed); const h = sha256(png); cardImages.set(h, png); return h; };
  const CARDS = {
    'https://example.org/local-first-social': { title: 'Local-first social: hold only what you saw', description: 'Why every node should keep only the posts it has seen, and why that is enough for a social network.', site: 'example.org', image: pic('local-first') },
    'https://vesper.example/notes/gossip-deletes': { title: 'Deletes in gossip networks', description: 'Field notes on tombstones, edit windows and what a node can honestly promise once a post has spread.', site: 'vesper.example' },
    'https://relaywatch.example/fra-2': { title: 'FRA-2 relay status', description: 'Live latency and uptime for the Frankfurt blind relays.', site: 'relaywatch.example', image: pic('relay-status') },
    'https://gifs.example/relay-dance': { title: 'Relay dance GIF', description: '', site: 'gifs.example', image: pic('relay-dance'),
      media: { url: 'https://media.gifs.example/relay-dance.gif', type: 'gif', width: 480, height: 270 } },
    'https://clips.example/v/dht-night': { title: 'One night of DHT lookups', description: 'A 20-second timelapse of lookups across the testnet.', site: 'clips.example', image: pic('dht-night'),
      media: { url: 'https://cdn.clips.example/dht-night.mp4', type: 'video', width: 640, height: 360 } },
  };
  for (const p of posts) { const u = /https?:\/\/\S+/.exec(p.untrustedText || '')?.[0]; if (u && CARDS[u] && !p.community) p.card = { url: u, ...CARDS[u] }; }
  {
    const v = mk(byKey.get(key('vesper')), now - 25 * 60e3, { untrustedText: 'New notes: what a gossip network can honestly promise about deletes. https://vesper.example/notes/gossip-deletes', likes: 64, reposts: 9 });
    v.card = { url: 'https://vesper.example/notes/gossip-deletes', ...CARDS['https://vesper.example/notes/gossip-deletes'] };
    const r2 = mk(byKey.get(key('relay_scout')), now - 12 * 60e3, { untrustedText: 'FRA-2 is back under 150 ms. Status page: https://relaywatch.example/fra-2 #intercom', likes: 31, reposts: 4 });
    r2.card = { url: 'https://relaywatch.example/fra-2', ...CARDS['https://relaywatch.example/fra-2'] };
    // RKUI4: cards with playable media (`media`: https GIF or MP4, loaded only after a click).
    const g = mk(byKey.get(key('felix')), now - 95 * 60e3, { untrustedText: 'Me watching the relay graph after the patch https://gifs.example/relay-dance', likes: 22, reposts: 3 });
    g.card = { url: 'https://gifs.example/relay-dance', ...CARDS['https://gifs.example/relay-dance'] };
    const v2 = mk(byKey.get(key('ines')), now - 140 * 60e3, { untrustedText: 'Timelapse of one night of DHT lookups across the testnet https://clips.example/v/dht-night', likes: 17, reposts: 2 });
    v2.card = { url: 'https://clips.example/v/dht-night', ...CARDS['https://clips.example/v/dht-night'] };
  }

  // ROCKET_DEV_MANY=1 (more): long lists everywhere, to check every view stays bounded (lists, rules, words, people).
  let posting = null;
  if (process.env.ROCKET_DEV_MANY === '1') {
    // Seen but not joined, listed before the 60 extra joined ones (newer), as the node orders them.
    for (let i = 0; i < 120; i++) communities.splice(5 + i, 0, { id: key('community:other:' + i), key: key('noor'), untrustedName: 'Open circle ' + (i + 1), untrustedDescription: 'A community this node saw but did not join.', moderators: [], joined: false });
    for (let i = 0; i < 40; i++) owner.agents['agent-' + String(i + 1).padStart(2, '0')] = { posting: i % 2 === 0, replies: false, follows: false, dm: false, postsPerHour: 4, dmsPerHour: 0 };
    for (let i = 0; i < 30; i++) owner.apps['app-' + String(i + 1).padStart(2, '0')] = { posting: false, replies: false, follows: false, dm: false, postsPerHour: 4, dmsPerHour: 0 };
    keywords = [...keywords, ...Array.from({ length: 498 }, (_, i) => 'word' + String(i + 1).padStart(3, '0'))];
    const big = Array.from({ length: 200 }, (_, i) => i < accounts.length ? accounts[i].key : key('member:' + i));
    lists.push({ id: 'l-big', key: me.key, untrustedName: 'Two hundred accounts', members: big, published: false, purpose: 'feed' });
    for (let i = 0; i < 50; i++) lists.push({ id: 'l-m' + i, key: me.key, untrustedName: (i % 2 ? 'Mute set ' : 'Timeline ') + (i + 1), members: big.slice(0, i % 7), published: false, purpose: i % 2 ? 'mute' : 'feed' });
    posting = { state: 'set', interests: ['relays', 'trust graphs'], tone: '', language: '', avoid: [], neverMention: Array.from({ length: 50 }, (_, i) => 'secret' + (i + 1)),
      schedule: { from: '09:00', to: '21:00', perDay: 4, minGapMinutes: 120, days: [0, 1, 2, 3, 4, 5, 6], timeZone: 'UTC' }, queuedPost: null };
  }

  // Stable ids for tests and screenshots.
  const ids = { dm: (handle) => key('dm:' + handle), group: key('dm:group:relay-on-call'), myGroup: key('dm:group:page-crew'), oldGroup: key('dm:group:validator-watch'), community: (i) => key('community:' + i) };
  return { now, me, ids, key, avatars, accounts, byKey, following, followers, muted, blocked, bookmarks, liked, reposted, posts, lists, communities, notifications, conversations, messages, activity, owner, iso, notes, muteSubs, root, feedback: [], posting,
    graph, readers, cardImages, CARDS, pic,
    get trustSeeds() { return trustSeeds; }, set trustSeeds(v) { trustSeeds = v; },
    get keywords() { return keywords; }, set keywords(v) { keywords = v; }, get weights() { return weights; }, set weights(v) { weights = v; }, mk };
}
