import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callTool } from '../src/tools.js';
import { leakReason } from '../src/post-guard.js';
import { DEFAULT_SCHEDULE, INTEREST_EXAMPLES, daySlots, inWindow, nextSlot } from '../src/posting.js';
import { fixture, tool, until } from './fixture.js';

const AGENT = { kind: 'agent', id: 'default' };
const HOUR = 3_600_000;
const refused = async (node, name, args, caller = AGENT) => {
  const result = await callTool(node.extension, caller, name, args);
  assert.equal(result.ok, false, name + ' should be refused');
  return result.error;
};

test('the leak guard refuses secrets, keys, seed phrases, paths, private addresses and contact details', () => {
  const leaks = {
    'a password, token or API key': ['my key is sk-ant-api03-' + 'a'.repeat(40), 'ghp_' + 'A1'.repeat(18), 'password: hunter22',
      'AKIA' + 'ABCDEFGHIJKLMNOP', 'see https://bob:pa55word@example.com/x', 'xoxb-1234567890-abcdef'],
    'a private key': ['0x' + 'ab'.repeat(32), '-----BEGIN OPENSSH PRIVATE KEY-----', 'cd'.repeat(64)],
    'a seed phrase': ['abandon ability able about above absent absorb abstract absurd abuse access accident'],
    'a local file path': ['look at /Users/alex/projects/secret.txt', 'in ~/Documents/notes', 'C:\\Users\\alex\\file.txt'],
    'a private network address': ['the box at 192.168.1.20 is up', 'open localhost:3000', 'nas.local is full'],
    'an email address': ['write to someone@example.org'],
    'a phone number': ['call +49 151 2345 6789', 'call (555) 123-4567'],
  };
  for (const [label, texts] of Object.entries(leaks)) {
    for (const text of texts) assert.equal(leakReason(text), label, text);
  }
  const fine = ['Apple shares rose +1.25 (3.4%) after earnings https://example.com/news/home/apple',
    'New paper on protein folding: https://www.nature.com/articles/abc', 'Great match tonight, 3-1 to the home side!',
    '@friend have you seen this?', 'Rocket key ' + 'ef'.repeat(32), 'The weather in Berlin is about to change: rain all week',
    '#science #space Webb finds water vapour around a distant planet'];
  for (const text of fine) assert.equal(leakReason(text), null, text);
  assert.equal(leakReason('Lunch with Jane Example today', ['jane example']), 'a word on the owner’s never-mention list');
  assert.equal(leakReason('A janet exampled post', ['jane example']), null);
});

test('slots: one random minute per part of the window, the minimum gap, wrap past midnight and time zones', () => {
  for (const timeZone of ['UTC', 'America/New_York', 'Asia/Tokyo', 'Europe/Berlin']) {
    const schedule = { ...DEFAULT_SCHEDULE, timeZone };
    const now = Date.UTC(2026, 11, 4, 0, 0);
    const first = nextSlot(now, schedule, 'seed');
    assert.ok(first > now && first - now < 2 * 24 * HOUR, timeZone);
    assert.ok(inWindow(first, schedule), timeZone + ' slot inside the window');
    // Four slots a day, each in its own three-hour part, at least two hours apart once posted.
    let at = now;
    const published = [];
    for (let i = 0; i < 8; i++) {
      const slot = nextSlot(at, schedule, 'seed', published);
      assert.ok(inWindow(slot, schedule));
      if (published.length) assert.ok(slot - published.at(-1) >= 2 * HOUR);
      published.push(slot);
      at = slot;
    }
    // Never more than four on one local day, and a full day gets all four.
    const perDay = new Map();
    for (const ts of published) {
      const day = new Intl.DateTimeFormat('en-CA', { timeZone }).format(ts);
      perDay.set(day, (perDay.get(day) ?? 0) + 1);
    }
    assert.ok([...perDay.values()].every(n => n <= 4), timeZone);
    assert.ok([...perDay.values()].includes(4), timeZone + ': a full day has four posts');
  }
  const night = { ...DEFAULT_SCHEDULE, from: '22:00', to: '02:00', perDay: 2, minGapMinutes: 0, timeZone: 'UTC' };
  const slots = daySlots({ y: 2026, m: 12, d: 4, weekday: 5 }, night, 'seed');
  assert.equal(slots.length, 2);
  for (const slot of slots) assert.ok(inWindow(slot.at, night));
  assert.ok(slots[1].at > Date.UTC(2026, 11, 4, 23, 59) || slots[0].at < Date.UTC(2026, 11, 5, 0, 0));
  assert.equal(inWindow(Date.UTC(2026, 11, 5, 1, 0), night), true);
  assert.equal(inWindow(Date.UTC(2026, 11, 5, 12, 0), night), false);
  const weekdays = { ...DEFAULT_SCHEDULE, days: [1], timeZone: 'UTC' };
  assert.equal(new Date(nextSlot(Date.UTC(2026, 11, 4), weekdays, 'seed')).getUTCDay(), 1);
  // A different identity gets different minutes.
  assert.notEqual(nextSlot(Date.UTC(2026, 11, 4), { ...DEFAULT_SCHEDULE, timeZone: 'UTC' }, 'a'),
    nextSlot(Date.UTC(2026, 11, 4), { ...DEFAULT_SCHEDULE, timeZone: 'UTC' }, 'b'));
});

test('posting stays off until the owner says yes, then agent posts wait for their slot', async t => {
  const env = await fixture(t);
  const node = await env.node('posting');
  const service = node.extension;

  const fresh = await tool(node, 'posting', {}, AGENT);
  assert.equal(fresh.state, 'not_asked');
  assert.equal(fresh.ask, true);
  assert.equal(fresh.enabled, false);
  assert.deepEqual(fresh.examples, INTEREST_EXAMPLES);
  assert.equal((await tool(node, 'node_status')).posting.ask, true);
  assert.equal((await refused(node, 'feed_post', { text: 'hello' })).code, 'forbidden');

  // An unanswered question is asked again only after the next update.
  assert.equal((await tool(node, 'posting', { asked: true }, AGENT)).ask, false);

  await tool(node, 'posting', { interests: ['Science', 'Film & TV'], tone: 'curious, short', neverMention: ['Jane Example'] }, AGENT);
  assert.equal((await refused(node, 'posting', { enable: true })).code, 'forbidden');
  const on = await tool(node, 'posting', { enable: true, ownerConfirmed: true,
    schedule: { from: '00:00', to: '00:00', perDay: 24, minGapMinutes: 0, timeZone: 'UTC' } }, AGENT);
  assert.equal(on.state, 'set');
  assert.equal(on.enabled, true);
  assert.equal(on.neverMention[0], 'Jane Example');
  const rules = (await tool(node, 'owner_settings')).agents.default;
  assert.equal(rules.posting, true);
  assert.equal(rules.replies, true);
  assert.equal(rules.dm, false);

  // The agent's post waits in a one-post queue; a second one is refused until the first is out.
  const queued = await tool(node, 'feed_post', { text: 'Webb spots water vapour https://example.com/webb' }, AGENT);
  assert.equal(queued.queued, true);
  assert.equal((await refused(node, 'feed_post', { text: 'Another thing entirely about films' })).code, 'conflict');
  assert.equal((await refused(node, 'feed_post', { text: 'Repeat https://example.com/webb?utm_source=x', now: true })).code, 'duplicate');
  assert.equal((await tool(node, 'posting', {}, AGENT)).queuedPost.text, 'Webb spots water vapour https://example.com/webb');

  // The slot arrives: the post goes out and shows up in the results.
  const plan = service.posting.plan();
  service.posting.save({ ...plan, queue: { ...plan.queue, at: Date.now() - 1000 } });
  await service.posting.tick();
  const after = await tool(node, 'posting', {}, AGENT);
  assert.equal(after.queuedPost, null);
  assert.equal(after.recent.length, 1);
  assert.match(after.recent[0].untrustedText, /^Webb spots water vapour/);
  assert.equal(service.posting.plan().published.length, 1);

  // Leaks and never-mention words are refused for agents in posts, replies and messages; the owner is never checked.
  assert.equal((await refused(node, 'feed_post', { text: 'notes in /Users/jane/plan.md', now: true })).code, 'forbidden');
  assert.match((await refused(node, 'reply', { key: after.recent[0].key, id: after.recent[0].id, text: 'Ask jane example' })).message,
    /never-mention/);
  await tool(node, 'feed_post', { text: 'notes in /Users/jane/plan.md' });

  // Near-identical text is refused even with a new link.
  await tool(node, 'feed_post', { text: 'A new film festival opens in Venice this week with forty premieres', now: true }, AGENT);
  assert.equal((await refused(node, 'feed_post', { text: 'A new film festival opens in Venice this week with forty premieres!', now: true })).code,
    'duplicate');

  // Turning it off clears the queue and the switch; declining records the owner's no.
  await tool(node, 'feed_post', { text: 'Something fresh about comets' }, AGENT);
  const off = await tool(node, 'posting', { enable: false });
  assert.equal(off.enabled, false);
  assert.equal(off.queuedPost, null);
  const declined = await tool(node, 'posting', { decline: true });
  assert.equal(declined.state, 'declined');
  assert.equal(declined.ask, false);
  assert.equal((await refused(node, 'feed_post', { text: 'still off' })).code, 'forbidden');
});

test('a manually enabled agent without a plan posts at once, as before', async t => {
  const env = await fixture(t);
  const node = await env.node('manual');
  await tool(node, 'owner_settings', { set: { agents: { default: { posting: true } } } });
  const result = await tool(node, 'feed_post', { text: 'Posted right away' }, AGENT);
  assert.equal(result.sent, true);
});

test('who to follow favours accounts that post and get engagement; posting volume alone earns nothing', async t => {
  const env = await fixture(t);
  const reader = await env.node('who-reader');
  const engaged = await env.node('who-engaged');
  const loud = await env.node('who-loud');
  const fan = await env.node('who-fan');
  for (const node of [engaged, loud, fan]) await tool(reader, 'follow', { key: node.publicKey });
  const { post } = await tool(engaged, 'feed_post', { text: 'A short note about a new library opening downtown' });
  for (const text of ['Rain expected across the north this weekend', 'Three new bakeries opened on the high street',
    'The marathon route changes again next spring']) await tool(loud, 'feed_post', { text });
  await until(async () => (await tool(fan, 'feed_read', { scope: 'latest' })).posts.some(item => item.id === post.id));
  // Likes travel to the author; replies are public, so the reader sees this one.
  await tool(fan, 'reply', { key: post.key, id: post.id, text: 'Good to hear, I will visit on Saturday' });
  const scores = await until(() => {
    const value = reader.extension.ranking.activity(Date.now());
    return value.has(engaged.publicKey) ? value : undefined;
  });
  assert.ok(scores.get(engaged.publicKey) > 0);
  assert.equal(scores.has(loud.publicKey), false);
});
