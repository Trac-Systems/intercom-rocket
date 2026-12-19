import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { get } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { fixture, until } from './fixture.js';
import { client } from '../src/client.js';
import { serve } from '../src/server.js';
import { metadata, toolsFor } from '../src/tools.js';

const exec = promisify(execFile);
const bin = canonical => [process.execPath, [join(import.meta.dirname, '..', 'bin', 'rocket.js'), ...canonical]];
const HOST_PORT = 59850;
const HUB_PORT = 59851;

async function cli(...args) {
  const [command, argv] = bin(args);
  return JSON.parse((await exec(command, argv)).stdout);
}

async function mcp(args, calls) {
  const [command, argv] = bin(['mcp', ...args]);
  const child = spawn(command, argv, { stdio: ['pipe', 'pipe', 'pipe'] });
  const chunks = [];
  child.stdout.on('data', chunk => chunks.push(chunk));
  child.stdin.end(calls.map((content, i) => JSON.stringify({ jsonrpc: '2.0', id: i + 1, ...content })).join('\n') + '\n');
  const [code] = await once(child, 'close');
  assert.equal(code, 0);
  return Buffer.concat(chunks).toString().trim().split('\n').map(line => JSON.parse(line)).sort((a, b) => a.id - b.id);
}

test('HTTP bearer, AgentHub tickets, SSE and MCP all reach the same handlers', { timeout: 25000 }, async t => {
  const env = await fixture(t);
  const node = await env.node('web');
  const dataDir = node.extension.dataDir;
  let stopped = false;
  const http = await serve(node.extension, { port: HOST_PORT, dataDir, stop: () => { stopped = true; },
    hubOrigin: 'http://127.0.0.1:' + HUB_PORT });
  t.after(() => http.close());
  const base = 'http://127.0.0.1:' + http.port;
  const root = await fetch(base + '/');
  assert.equal(root.status, 200);
  assert.match(root.headers.get('content-security-policy'), /frame-ancestors 'self' http:\/\/127\.0\.0\.1:59851/);
  assert.equal((await fetch(base + '/api/v1/status')).status, 401);
  assert.equal((await fetch(base + '/api/v1/status', { headers: { origin: 'https://unknown.example' } })).status, 403);
  const wrongHost = await new Promise((resolve, reject) => {
    get(base + '/api/v1/status', { headers: { host: 'another.example' } }, response => {
      response.resume();
      resolve(response.statusCode);
    }).once('error', reject);
  });
  assert.equal(wrongHost, 421);

  const issued = await cli('open', '--data', dataDir, '--json', '--for', 'agent-hub');
  assert.equal(issued.expiresIn, 60);
  const ticket = new URLSearchParams(new URL(issued.url).hash.slice(1)).get('ticket');
  assert.ok(Boolean(ticket));
  const post = (path, content, headers = {}) => fetch(base + '/api/v1/' + path, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(content),
  });
  const signedIn = await post('session', { ticket });
  assert.equal(signedIn.status, 200);
  assert.match(signedIn.headers.get('set-cookie'), /HttpOnly; SameSite=Strict/u);
  assert.equal((await post('session', { ticket })).status, 401);
  const cookie = signedIn.headers.get('set-cookie').split(';')[0];
  const requests = { cookie };
  const tools = await (await fetch(base + '/api/v1/tools', { headers: requests })).json();
  assert.equal(tools.data.tools.length, metadata.length);
  assert.equal((await post('tools/feed_post', { text: 4 }, requests)).status, 400);
  assert.equal((await post('tools/no_tool', {}, requests)).status, 404);
  assert.equal((await post('tools/feed_post', { text: 'a'.repeat(40000) }, requests)).status, 413);
  assert.equal((await post('tools/feed_post', { text: 'plain' }, { ...requests, 'content-type': 'text/plain' })).status, 415);
  const abort = new AbortController();
  t.after(() => abort.abort());
  const stream = await fetch(base + '/api/v1/events', { headers: requests, signal: abort.signal });
  const reader = stream.body.getReader();
  const raw = async () => Buffer.from((await reader.read()).value).toString();
  assert.match(await raw(), /event: reset/);
  const published = await post('tools/feed_post', { text: 'A browser dispatch #rocket' }, requests);
  assert.equal(published.status, 200);
  assert.match(await raw(), /event: change\ndata: .*"feed"/);
  abort.abort();
  const duplicate = await post('tools/feed_post', { text: 'A browser dispatch #rocket' }, requests);
  assert.equal(duplicate.status, 409);
  assert.equal((await duplicate.json()).error.code, 'duplicate');
  await post('tools/owner_settings', { set: { agents: { default: { dm: true, dmsPerHour: 0 } } } }, requests);
  const defaultAgent = client(dataDir);
  await assert.rejects(defaultAgent('POST', 'tools/dm_send', { key: node.publicKey, text: 'Over quota' }), { code: 'rate_limited' });
  assert.equal((await post('tools/agent_activity', {}, requests)).status, 200);

  const handshake = { method: 'initialize', params: { protocolVersion: '2025-11-25' } };
  const invoke = (name, args = {}) => ({ method: 'tools/call', params: { name, arguments: args } });
  const listed = { method: 'tools/list' };
  const [hello, list, read, refused, filtering] = await mcp(['--data', dataDir], [
    handshake, listed, invoke('rocket_feed_read', { scope: 'latest' }), invoke('rocket_feed_post', { text: 'An agent dispatch' }),
    invoke('rocket_filter_queue'),
  ]);
  assert.equal(hello.result.serverInfo.name, 'intercom-rocket');
  assert.equal(list.result.tools.length, toolsFor({ kind: 'agent', id: 'default' }).length);
  assert.ok(!list.result.tools.some(tool => tool.name === 'rocket_agent_activity'));
  assert.ok(!list.result.tools.some(tool => tool.name === 'rocket_filter_list_publish'));
  assert.deepEqual(JSON.parse(filtering.result.content[0].text).data.items, []);
  assert.equal((await defaultAgent('GET', 'status')).filtering.lastRunAt, null);
  assert.equal(JSON.parse(read.result.content[0].text).data.posts[0].untrustedText, 'A browser dispatch #rocket');
  assert.equal(refused.result.isError, true);
  const [agentHub] = await mcp(['--data', dataDir, '--for', 'agent-hub'], [listed]);
  assert.ok(agentHub.result.tools.some(tool => tool.name === 'feed_read'));
  const [owner] = await mcp(['--data', dataDir, '--owner'], [
    invoke('rocket_owner_settings', { set: { agents: { default: { posting: true } } } }),
  ]);
  assert.equal(JSON.parse(owner.result.content[0].text).data.agents.default.posting, true);
  await defaultAgent('POST', 'tools/feed_post', { text: 'Weather conditions from the instrument', reason: 'Report current conditions' });
  const [history] = await mcp(['--data', dataDir, '--owner'], [invoke('rocket_agent_activity')]);
  assert.equal(JSON.parse(history.result.content[0].text).data.items[0].untrustedReason, 'Report current conditions');

  await cli('access', 'grant', 'app', 'reader', '--data', dataDir);
  const app = client(dataDir, { kind: 'app', id: 'reader' });
  assert.equal((await app('GET', 'status')).key, node.publicKey);
  await assert.rejects(app('POST', 'tools/owner_settings', {}), { code: 'forbidden' });
  await assert.rejects(app('POST', 'tools/agent_activity', { includeDmText: true }), { code: 'forbidden' });
  await cli('access', 'revoke', 'app', 'reader', '--data', dataDir);
  await assert.rejects(app('GET', 'status'), { code: 'unavailable' });
  assert.equal((await cli('status', '--data', dataDir)).running, true);
  assert.equal((await cli('stop', '--data', dataDir)).stopped, true);
  await until(() => stopped);
  // A data folder with no running node reads as not running after one retry; the reason goes to stderr.
  const empty = mkdtempSync(join(tmpdir(), 'rocket-status-'));
  t.after(() => rmSync(empty, { recursive: true, force: true }));
  const [command, argv] = bin(['status', '--data', empty]);
  const down = await exec(command, argv);
  assert.equal(JSON.parse(down.stdout).running, false);
  assert.match(down.stderr, /^rocket status: unavailable: .+/m);
  assert.equal((await post('session/end', {}, requests)).status, 200);
  assert.equal((await fetch(base + '/api/v1/status', { headers: requests })).status, 401);
});

const routerMode = homeRouter => ({ homeRouter, appliesAfterRestart: true });

test('home-router CLI reads and saves the stopped node’s local config', async t => {
  const dataDir = mkdtempSync(join(process.env.ROCKET_TEST_DIR ?? tmpdir(), 'rocket-router-cli-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const file = join(dataDir, 'config.json');
  const mode = (...args) => cli('home-router', ...args, '--data', dataDir);
  assert.deepEqual(await mode(), routerMode(false));
  assert.equal(existsSync(file), false);

  const legacy = { follow: ['test-profile'], topics: [] };
  const config = () => JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify(legacy), { mode: 0o600 });
  assert.deepEqual(await mode(), routerMode(false));
  assert.deepEqual(config(), legacy);
  assert.deepEqual(await mode('off'), routerMode(false));
  assert.deepEqual(config(), { ...legacy, homeRouter: false });
  assert.deepEqual(await mode('on'), routerMode(true));
  assert.deepEqual(await mode(), routerMode(true));
  assert.deepEqual(config(), { ...legacy, homeRouter: true });
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  const [command, argv] = bin(['home-router', 'maybe', '--data', dataDir]);
  await assert.rejects(exec(command, argv), /Use rocket home-router/);
  assert.deepEqual(await cli('status', '--data', dataDir), { running: false, homeRouter: true, homeRouterConfigured: true });
});

test('AgentHub can save a home router choice and the Rocket swarm applies it after restart', { timeout: 45000 }, async t => {
  const env = await fixture(t, { dhtPort: 59895, name: 'rocket-router' });
  const node = await env.node('router');
  const dataDir = node.extension.dataDir;
  const http = await serve(node.extension, { port: 0, dataDir });
  t.after(() => http.close());

  const invoke = async (args, hub = true) => {
    const [reply] = await mcp(['--data', dataDir, ...(hub ? ['--for', 'agent-hub'] : [])], [
      { method: 'tools/call', params: { name: hub ? 'home_router' : 'rocket_home_router', arguments: args } },
    ]);
    return JSON.parse(reply.result.content[0].text);
  };
  const status = () => client(dataDir)('GET', 'status');
  assert.equal((await status()).homeRouterConfigured, false);
  assert.equal((await status()).homeRouter, false);
  assert.equal(node.transport.swarm.maxPeers, 64);
  assert.deepEqual(await invoke({}, false), { ok: true, data: routerMode(false) });
  assert.equal((await invoke({ enable: 'on' })).error.code, 'invalid_argument');
  assert.equal((await status()).homeRouterConfigured, false);
  assert.deepEqual(await invoke({ enable: false }), { ok: true, data: routerMode(false) });
  assert.equal((await status()).homeRouterConfigured, true);
  assert.deepEqual(await invoke({ enable: true }), { ok: true, data: routerMode(true) });
  assert.deepEqual(await cli('home-router', '--data', dataDir), routerMode(true));
  assert.equal((await status()).homeRouter, false);
  assert.equal(node.transport.swarm.maxPeers, 64);

  await http.close();
  await node.close();
  const restarted = await env.node('router');
  assert.equal(restarted.publicKey, node.publicKey);
  assert.equal(restarted.extension.status().homeRouterConfigured, true);
  assert.equal(restarted.extension.status().homeRouter, true);
  assert.equal(restarted.transport.swarm.maxPeers, 32);
  assert.equal(restarted.transport.swarm.maxParallel, 3);

  const secondHttp = await serve(restarted.extension, { port: 0, dataDir });
  t.after(() => secondHttp.close());
  assert.deepEqual(await cli('home-router', 'off', '--data', dataDir), routerMode(false));
  assert.deepEqual(await invoke({}), { ok: true, data: routerMode(false) });
  assert.equal(restarted.transport.swarm.maxPeers, 32);
});
