import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { startAddon } from '../packages/social-addon/src/addon.js';
import { fixture, tool, until } from './fixture.js';

test('Rocket and Gator share posts on a private DHT and two Rocket nodes deliver encrypted DMs', { timeout: 100000 }, async t => {
  const port = Number(process.env.ROCKET_DHT_TEST_PORT ?? 59860);
  const env = await fixture(t, { dhtPort: port });
  const a = await env.node('rocket-a');
  const gator = env.track(await startAddon({ dataDir: join(env.dir, 'gator'), bootstrap: env.bootstrap, swarmPort: port + 7,
    rootKey: env.rootKey, proofs: false, control: false, agentPosting: true, identityLock: { dir: join(env.dir, 'locks') } }));
  await until(() => a.transport.peerCount() > 0 && gator.transport.peerCount() > 0, { timeout: 20000 });
  await tool(a, 'follow', { key: gator.publicKey });
  await gator.social.follow(a.publicKey);
  const ref = (await tool(a, 'feed_post', { text: 'Rocket launch update for the Gator feed' })).post;
  await until(() => gator.social.timeline({ scope: 'following' }).some(post => post.id === ref.id), { timeout: 25000 });
  assert.equal(await gator.social.post('Gator delivering a reciprocal wire message'), true);
  await until(async () => (await tool(a, 'feed_read', { scope: 'following' })).posts.some(row =>
    row.key === gator.publicKey && row.untrustedText.includes('reciprocal')), { timeout: 25000 });

  const b = await env.node('rocket-b');
  const message = await tool(a, 'dm_send', { key: b.publicKey, text: 'Private DHT delivery', payload: { type: 'test' } });
  await until(async () => (await tool(b, 'dm_conversations', { requests: true })).conversations.some(item => item.id === message.conversation),
    { timeout: 25000 });
  assert.equal((await tool(b, 'dm_messages', { conversation: message.conversation })).messages[0].untrustedText, 'Private DHT delivery');
  await until(async () => (await tool(a, 'dm_messages', { conversation: message.conversation })).messages[0].delivery === 'delivered',
    { timeout: 25000 });
  assert.equal(gator.store.reader.prepare("SELECT 1 FROM sqlite_schema WHERE name='rocket_dm_messages'").get(), undefined);
});
