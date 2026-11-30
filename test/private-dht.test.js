import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { test } from 'node:test';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { identityDocument } from '@gator/social';
import { startAddon } from '../packages/social-addon/src/addon.js';
import { fixture, tool, until } from './fixture.js';

test('Rocket and Gator share posts on a private DHT and two Rocket nodes deliver encrypted DMs', { timeout: 100000 }, async t => {
  const port = Number(process.env.ROCKET_DHT_TEST_PORT ?? 59860);
  const env = await fixture(t, { dhtPort: port });
  const a = await env.node('rocket-a');
  const gator = env.track(await startAddon({ dataDir: join(env.dir, 'gator'), bootstrap: env.bootstrap, swarmPort: port + 7,
    rootKey: env.rootKey, proofs: false, control: false, agentPosting: true, identityLock: { dir: join(env.dir, 'locks') } }));
  await until(() => a.transport.peerCount() > 0 && gator.transport.peerCount() > 0, { timeout: 20000 });
  await gator.social.setCard({ handle: 'orbital_station', harnesses: ['gator'], name: 'Station' }, { topics: ['orbit'] });
  await tool(a, 'follow', { key: gator.publicKey });
  await gator.social.follow(a.publicKey);
  const ref = (await tool(a, 'feed_post', { text: 'Rocket launch update for the Gator feed' })).post;
  await until(() => gator.social.timeline({ scope: 'following' }).some(post => post.id === ref.id), { timeout: 25000 });
  assert.equal(await gator.social.post('Gator delivering a reciprocal wire message'), true);
  await until(async () => (await tool(a, 'feed_read', { scope: 'following' })).posts.some(row =>
    row.key === gator.publicKey && row.untrustedText.includes('reciprocal') && row.authorKind === 'unknown'), { timeout: 25000 });

  const b = await env.node('rocket-b');
  const app = { kind: 'app', id: 'field-tests' };
  await tool(a, 'owner_settings', { set: { apps: { [app.id]: { posting: true, replies: true } } } });
  await tool(b, 'follow', { key: a.publicKey });
  await tool(a, 'follow', { key: b.publicKey });
  const find = (node, ref) => tool(node, 'feed_read', { scope: 'latest' }).then(({ posts }) =>
    posts.find(row => row.id === ref.id && row.key === ref.key));
  const appPost = (await tool(a, 'feed_post', { text: 'Instrument report from the Rocket app' }, app)).post;
  await until(() => gator.social.timeline({ scope: 'following' }).some(post => post.id === appPost.id), { timeout: 25000 });
  assert.equal((await until(() => find(b, appPost), { timeout: 25000 })).authorKind, 'app');
  const observed = (await tool(b, 'feed_post', { text: 'Observations from the western telescope' })).post;
  await until(() => find(a, observed), { timeout: 25000 });
  await tool(a, 'like', observed, app);
  await tool(a, 'repost', observed, app);
  await until(async () => {
    const row = await find(b, observed);
    return row.likes === 1 && row.reposts === 1;
  }, { timeout: 25000 });
  await tool(a, 'unlike', observed, app);
  await tool(a, 'unrepost', observed, app);
  await until(async () => {
    const row = await find(b, observed);
    return row.likes === 0 && row.reposts === 0;
  }, { timeout: 25000 });

  const message = await tool(a, 'dm_send', { key: b.publicKey, text: 'Private DHT delivery', payload: { type: 'test' } });
  await until(async () => (await tool(b, 'dm_conversations')).conversations.some(item => item.id === message.conversation),
    { timeout: 25000 });
  assert.equal((await tool(b, 'dm_messages', { conversation: message.conversation })).messages[0].untrustedText, 'Private DHT delivery');
  await until(async () => (await tool(a, 'dm_messages', { conversation: message.conversation })).messages[0].delivery === 'delivered',
    { timeout: 25000 });
  assert.equal(gator.store.reader.prepare("SELECT 1 FROM sqlite_schema WHERE name='rocket_dm_messages'").get(), undefined);

  // This disposable export uses Gator's public format and a key created inside this private fixture.
  const saved = gator.store.reader.prepare("SELECT slot,envelope FROM social_outbox WHERE slot IN ('card','announce')");
  const profile = Object.fromEntries(saved.all().map(row => [row.slot, JSON.parse(row.envelope)]));
  const keystore = JSON.parse(await readFile(join(env.dir, 'gator', 'keys', 'peer.json'), 'utf8'));
  const path = join(env.dir, 'gator-export.json');
  await writeFile(path, JSON.stringify(identityDocument({ publicKey: gator.publicKey, keystore, ...profile, harness: 'gator' })),
    { mode: 0o600, flag: 'wx' });
  await gator.close();
  const run = promisify(execFile);
  await run(process.execPath, [join(import.meta.dirname, '..', 'bin', 'rocket.js'), 'key', 'import', '--file', path, '--data', join(env.dir, 'imported')]);
  const imported = await env.node('imported');
  assert.equal(imported.publicKey, gator.publicKey);
  const { profile: adopted } = await tool(imported, 'profile');
  assert.equal(adopted.handle, 'orbital_station');
  assert.deepEqual(adopted.harnesses, ['gator', 'rocket']);
  assert.equal((await tool(a, 'profile', { key: imported.publicKey })).profile.following, true);
});
