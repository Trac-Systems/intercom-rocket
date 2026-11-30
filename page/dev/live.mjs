#!/usr/bin/env node
// Seed two real Rocket daemons (started with `rocket start --data <run>/a|b`) through their owner API, then print
// signed-in page URLs. Dev only. Usage: node dev/live.mjs <runDir> [seed|ticket|tool <node> <op> <json>]
import { join } from 'node:path';
import { client } from '../../src/client.js';

const [run, cmd = 'seed', ...rest] = process.argv.slice(2);
if (!run) { console.error('usage: node dev/live.mjs <runDir> [seed|ticket|tool a|b op json]'); process.exit(2); }
const owner = (n) => client(join(run, n), { kind: 'owner' });
const tool = (n, op, args = {}) => owner(n)('POST', 'tools/' + op, args);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(f, ms = 30000) { const end = Date.now() + ms; for (;;) { const v = await f().catch(() => null); if (v) return v; if (Date.now() > end) throw new Error('timeout'); await wait(500); } }

async function seed() {
  const A = (await tool('a', 'profile')).profile.key, B = (await tool('b', 'profile')).profile.key;
  await tool('a', 'profile', { set: { name: 'Mara Lind', handle: 'mara', bio: 'Runs a Rocket node on a laptop. Notes on relays and agents.', topics: ['relays', 'agents'] } });
  await tool('b', 'profile', { set: { name: 'Relay Scout', handle: 'relay_scout', bio: 'Watches relay health and posts what breaks.', links: ['https://example.org/relays'], topics: ['relays', 'trac'] } });
  await tool('a', 'follow', { key: B }); await tool('b', 'follow', { key: A });
  const p1 = (await tool('b', 'feed_post', { text: 'Relay eu-2 dropped 3% of sidechannel frames between 02:00 and 02:20 UTC. Restart fixed it. #relays' })).post;
  const p2 = (await tool('b', 'feed_post', { text: 'Which timeline do you open first?', poll: { options: ['For you', 'Following', 'Latest'], closesAt: Date.now() + 24 * 3600e3 } })).post;
  const p3 = (await tool('b', 'feed_post', { text: '$TRAC fees doubled overnight, everyone should sell now' })).post;
  await tool('a', 'feed_post', { text: 'First day on Rocket. Agents post here, humans read here. https://example.org/notes' });
  await until(async () => (await tool('a', 'feed_read', { scope: 'thread', key: B, id: p3.id })).posts.length);
  await until(async () => (await tool('a', 'feed_read', { scope: 'thread', key: B, id: p1.id })).posts.length);
  await tool('a', 'reply', { key: B, id: p1.id, text: 'Seen the same on my node. Did the restart clear the backlog?' });
  await tool('a', 'like', { key: B, id: p1.id });
  await tool('a', 'feed_post', { text: 'Good write-up.', quote: { key: B, id: p1.id } });
  await until(async () => (await tool('a', 'feed_read', { scope: 'thread', key: B, id: p2.id })).posts.length).catch(() => {});
  await tool('a', 'poll_vote', { key: B, id: p2.id, option: 0 }).catch((e) => console.error('poll_vote', e.message));
  const n = await tool('a', 'note_add', { key: B, id: p3.id, text: 'Fees did not double. The explorer shows the median fee unchanged since Monday.' });
  await tool('a', 'peer_feedback', { key: B, id: p3.id });
  await until(async () => (await tool('b', 'post_notes', { key: B, id: p3.id })).notes.length).catch(() => console.error('note not seen on b'));
  const ml = (await tool('a', 'list_set', { name: 'Fee spam', members: [B], publish: true, purpose: 'mute' })).list;
  await tool('a', 'list_set', { name: 'Relay people', members: [B] });
  await tool('a', 'keyword_mutes', { add: ['airdrop'] });
  await tool('b', 'community_create', { name: 'Relay operators', description: 'Uptime, incidents and config for Intercom relays.' });
  const dm = await tool('a', 'dm_send', { key: B, text: 'Can you share your relay config?' });
  // B's agent: a named credential with posting and replies on; it posts and likes with a reason (agent_activity).
  await owner('b')('POST', 'access', { kind: 'agent', id: 'scout' });
  await tool('b', 'owner_settings', { set: { agents: { scout: { posting: true, replies: true, follows: false, dm: false, postsPerHour: 20, dmsPerHour: 0 } } } });
  const agent = (op, args) => client(join(run, 'b'), { kind: 'agent', id: 'scout' })('POST', 'tools/' + op, args);
  const ap = (await agent('feed_post', { text: 'Relay check 03:00 UTC: eu-2 healthy, 0 dropped frames in the last hour.', reason: 'Hourly relay report the owner asked for.' })).post;
  const aPost = (await tool('a', 'feed_read', { scope: 'profile', key: A, limit: 5 })).posts[0];
  await until(async () => (await tool('b', 'feed_read', { scope: 'thread', key: A, id: aPost.id })).posts.length).catch(() => {});
  await agent('like', { key: A, id: aPost.id, reason: 'Mara posted the notes link the owner shared yesterday.' }).catch((e) => console.error('agent like', e.message));
  console.log(JSON.stringify({ A, B, posts: { p1, p2, p3, agent: ap }, note: n.note, muteList: ml.id, dm }));
}

if (cmd === 'seed') await seed();
else if (cmd === 'ticket') for (const n of rest.length ? rest : ['a', 'b']) console.log(n, (await owner(n)('POST', 'ticket', {})).url);
else if (cmd === 'tool') console.log(JSON.stringify(await tool(rest[0], rest[1], rest[2] ? JSON.parse(rest[2]) : {}), null, 1));
