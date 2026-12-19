import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serialize } from 'node:v8';
import test from 'node:test';
import { homeRouterSwarmOptions } from '../src/home-router.js';

const profile = { maxPeers: 32, maxParallel: 3, randomPunchInterval: Infinity, deferRandomPunch: true };

test('home router options leave off arguments untouched and preserve lower limits when on', () => {
  const options = { bootstrap: [], port: undefined, maxPeers: 12, maxParallel: 1 };
  assert.equal(homeRouterSwarmOptions(options), options);
  assert.deepEqual(serialize(homeRouterSwarmOptions(options, false)), serialize(options));
  assert.deepEqual(homeRouterSwarmOptions({}, true), profile);
  assert.deepEqual(homeRouterSwarmOptions(options, true), { ...options, ...profile, maxPeers: 12, maxParallel: 1 });
  assert.deepEqual(homeRouterSwarmOptions({ maxPeers: 90, maxParallel: 10 }, true), profile);
});

test('Rocket and relay-only send the old constructor bytes when off and the profile when on', async t => {
  const { default: DHT } = await import('hyperdht');
  const { keyFromSeed, loadOrCreateSwarmKeyPair } = await import('../src/keys.js');
  const { startRelayOnly } = await import('../src/relay-only.js');
  const { SwarmTransport } = await import('../src/swarm.js');
  const dir = mkdtempSync(join(process.env.ROCKET_TEST_DIR ?? tmpdir(), 'rocket-router-options-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const wallet = keyFromSeed(Buffer.alloc(32, 1).toString('hex'));

  for (const homeRouter of [false, true]) {
    await t.test(homeRouter ? 'on' : 'off', async t => {
      const observed = [];
      const createSwarm = options => {
        observed.push(options);
        return Object.assign(new EventEmitter(), { destroy() {} });
      };
      const dataDir = join(dir, String(homeRouter));
      const keyPair = loadOrCreateSwarmKeyPair(dataDir);
      const transport = new SwarmTransport({ dataDir, wallet, bootstrap: [], homeRouter, createSwarm });
      t.after(() => transport.close());
      const mainBefore = { keyPair: { publicKey: keyPair.publicKey, secretKey: keyPair.secretKey }, bootstrap: [], port: undefined };
      assert.deepEqual(serialize(observed.shift()), serialize(homeRouter ? { ...mainBefore, ...profile } : mainBefore));

      const replacementKey = DHT.keyPair();
      const replacement = transport.withSwarmKeyPair(replacementKey);
      t.after(() => replacement.close());
      const replacementBefore = { ...mainBefore, keyPair: { publicKey: replacementKey.publicKey, secretKey: replacementKey.secretKey } };
      assert.deepEqual(serialize(observed.shift()), serialize(homeRouter ? { ...replacementBefore, ...profile } : replacementBefore));

      const relayDataDir = join(dataDir, 'relay');
      const captured = new Error('Captured relay constructor options');
      await assert.rejects(startRelayOnly({ dataDir: relayDataDir, homeRouter, createSwarm(options) {
        observed.push(options);
        throw captured;
      } }), error => error === captured);
      const relayBefore = { keyPair: loadOrCreateSwarmKeyPair(relayDataDir) };
      assert.deepEqual(serialize(observed.shift()), serialize(homeRouter ? { ...relayBefore, ...profile } : relayBefore));
    });
  }
});

test('real Hyperswarm accepts the home router profile with an empty bootstrap list', async t => {
  const { default: Hyperswarm } = await import('hyperswarm');
  const swarm = new Hyperswarm(homeRouterSwarmOptions({ bootstrap: [] }, true));
  t.after(() => swarm.destroy());
  assert.equal(swarm.maxPeers, 32);
  assert.equal(swarm.maxParallel, 3);
  assert.equal(swarm.dht._randomPunchInterval, Infinity);
  assert.equal(swarm.dht._deferRandomPunch, true);
});
