#!/usr/bin/env node
// Private 3-node HyperDHT on 127.0.0.1 for running real Rocket daemons against the page (dev only).
// Usage: node dev/dht.mjs [basePort=59970] [--data DIR]  → bootstrap 127.0.0.1:<basePort>
import DHT from 'hyperdht';
import { parseArgs } from 'node:util';
import { homeRouterDhtOptions } from '../../packages/net/src/home-router.js';
import { homeRouterSetting, rocketDataDir } from '../../src/home-router.js';

const { positionals, values } = parseArgs({ allowPositionals: true, options: { data: { type: 'string' } } });
const base = Number(positionals[0] || 59970);
const { homeRouter } = homeRouterSetting(rocketDataDir(values.data));
const host = '127.0.0.1';
const nodes = [];
let bootstrap = [];
for (let i = 0; i < 3; i++) {
  const node = new DHT({ ephemeral: false, firewalled: false, bootstrap, host, port: base + i,
    ...(homeRouter && homeRouterDhtOptions) });
  nodes.push(node);
  await node.fullyBootstrapped();
  if (!bootstrap.length) bootstrap = [{ host, port: base }];
}
console.log(JSON.stringify({ bootstrap: `${host}:${base}` }));
const stop = async () => { for (const n of nodes.reverse()) await n.destroy(); process.exit(0); };
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
