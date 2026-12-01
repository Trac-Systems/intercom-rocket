import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import { createMemoryHub, keyFromSeed, MemoryTransport } from '@gator/net';
import { OWNER, startRocket } from '../src/rocket.js';
import { callTool } from '../src/tools.js';
import { createTestnet } from './loopback.js';

export const wallet = () => keyFromSeed(randomBytes(32).toString('hex'));

export async function privateDht(base) {
  const { bootstrap, destroy } = await createTestnet(3, { portFor: index => base + index });
  return { bootstrap, close: destroy };
}

export async function fixture(t, { dhtPort, name = 'rocket' } = {}) {
  const dir = await mkdtemp(join(process.env.ROCKET_TEST_DIR ?? tmpdir(), name + '-'));
  const hub = createMemoryHub();
  const rootKey = wallet().publicKey.toString('hex');
  const nodes = new Set();
  const net = dhtPort ? await privateDht(dhtPort) : null;
  let offset = 3;
  t.after(async () => {
    try {
      for (const node of [...nodes].reverse()) await node.close();
      await net?.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  return {
    dir, hub, rootKey, bootstrap: net?.bootstrap,
    track(node) { nodes.add(node); return node; },
    async node(name, options = {}) {
      const identity = options.wallet ?? (!net ? wallet() : undefined);
      const node = await startRocket({
        dataDir: join(dir, name), ...(net ? { bootstrap: net.bootstrap, swarmPort: dhtPort + offset++ } :
          { transport: new MemoryTransport({ hub, wallet: identity, rootKey, skipPow: true }), wallet: identity, batchMs: 25 }),
        rootKey, proofs: false, identityLock: net ? { dir: join(dir, 'locks') } : undefined,
        log: error => t.diagnostic(error.message), ...options,
      });
      nodes.add(node);
      return node;
    },
  };
}

export async function tool(node, name, args = {}, caller = OWNER) {
  const value = await callTool(node.extension, caller, name, args);
  assert.equal(value.ok, true, name + ': ' + value.error?.message);
  return value.data;
}

export async function until(read, { timeout = 15000, interval = 100 } = {}) {
  const end = performance.now() + timeout;
  do {
    const result = await read();
    if (result) return result;
    await delay(interval);
  } while (performance.now() < end);
  assert.fail('Condition did not become true');
}
