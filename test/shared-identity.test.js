import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdir, readdir, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { loadOrCreateKey, SwarmTransport } from '@gator/net';
import { readKeyInfo } from '@gator/net/src/keys.js';
import { startRocket } from '../src/rocket.js';
import { fixture } from './fixture.js';

async function copyKey(from, to, filename) {
  const file = join(to, 'keys', filename);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await copyFile(join(from, 'keys', filename), file);
}

test('standalone Rockets share the signing key, profile and rate budget and rotate a copied network key', { timeout: 60_000 }, async t => {
  const env = await fixture(t), warnings = [];
  const options = { bootstrap: [], rootKey: env.rootKey, proofs: false, limits: { rates: { posts: 1 } },
    identityLock: { dir: join(env.dir, 'locks') }, log: error => warnings.push(error.message) };
  const path = name => join(env.dir, name);
  const start = async (name, transport, wallet) => env.track(await startRocket({ ...options, dataDir: path(name), transport, wallet }));
  const first = await start('first');
  assert.equal(await first.social.setCard({ handle: 'station', name: 'Existing profile', harnesses: ['gator', 'rocket'] },
    { topics: ['signals'] }), true);
  await copyKey(path('first'), path('second'), 'peer.json');
  const second = await start('second');
  assert.equal(second.publicKey, first.publicKey);
  assert.notEqual(second.transport.swarmPublicKey, first.transport.swarmPublicKey);
  assert.deepEqual(second.social.card(second.publicKey), first.social.card(first.publicKey));
  assert.deepEqual(second.social.topics(second.publicKey), ['signals']);

  const results = await Promise.all([first.social.post('delta'), second.social.post('cedar')]);
  assert.deepEqual(results.sort(), [false, true]);
  assert.equal(await second.social.post('harbor'), false);
  assert.equal(await first.social.post('lantern'), false);

  assert.deepEqual(warnings, []);
  for (const name of ['copied', 'embedded']) {
    const dataDir = path(name);
    for (const file of ['peer.json', 'swarm.json']) await copyKey(path('first'), dataDir, file);
    const wallet = name === 'embedded' ? await loadOrCreateKey(dataDir) : undefined;
    const transport = wallet ? new SwarmTransport({ dataDir, wallet,
      bootstrap: [], rootKey: env.rootKey }) : undefined;
    const copied = await start(name, transport, wallet);
    assert.equal(copied.publicKey, first.publicKey);
    assert.notEqual(copied.transport.swarmPublicKey, first.transport.swarmPublicKey);
    assert.deepEqual(warnings.splice(0), ["This app's network key was in use by Rocket; it now uses its own."]);
    const keys = join(dataDir, 'keys');
    const backups = (await readdir(keys)).filter(file => /^swarm\.json\.shared-\d+$/.test(file));
    assert.equal(backups.length, 1);
    const backup = join(keys, backups[0]);
    assert.equal(readKeyInfo({ key: 'swarm', file: backup }).publicKey, first.transport.swarmPublicKey);
    assert.equal(readKeyInfo({ key: 'swarm', dataDir }).publicKey, copied.transport.swarmPublicKey);
    if (process.platform !== 'win32') assert.equal((await stat(backup)).mode & 0o777, 0o600);
  }
  await assert.rejects(start('first'), /Rocket is already running/);
});
