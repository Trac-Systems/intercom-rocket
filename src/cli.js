import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve, win32 } from 'node:path';
import { parseArgs } from 'node:util';
import { ROOT_KEY } from '@gator/bundle/src/root-key.js';
import { MAX_BOOTSTRAP, splitOptions } from '../packages/net/src/bootstrap.js';
import { MAX_RELAY_KEYS } from '../packages/net/vendor/intercom-blind-relay/config.js';
import { readKeyInfo } from '../packages/net/src/keys.js';
import { acquireLock, createDataDir, readConfig } from '../packages/social-addon/src/files.js';
import { importIdentity } from '../packages/social-addon/src/identity.js';
import { serveMcp } from '../packages/social-addon/src/mcp.js';
import { openFts5Database } from '../packages/store/src/fts5.js';
import { startRocket } from './rocket.js';
import { client } from './client.js';
import { homeRouterSetting, rocketDataDir } from './home-router.js';
import { serve } from './server.js';
import { toolsFor } from './tools.js';
import { UNTRUSTED, key } from './shared.js';

const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const help = `rocket start [--data DIR] [--port PORT]
rocket stop | status | open | mcp | verify | version
rocket home-router [on|off] [--data DIR]   changes apply after restart
rocket relay [--data DIR] [--swarm-port PORT]   run only a blind relay (no node) sized for Relay audio and video
rocket key info --data DIR --key signing|swarm [--file FILE] --json
rocket key import --file GATOR_EXPORT [--replace]
rocket access grant|revoke agent|app NAME
rocket mcp --agent NAME | --app NAME | --owner
rocket open --json --for agent-hub`;

function port(value) {
  if (value === undefined) return;
  const parsed = Number(value);
  if (!/^\d{1,5}$/u.test(value) || parsed < 0 || parsed > 65535) throw new Error('Invalid port');
  return parsed;
}

export async function openBrowser(url) {
  if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/#ticket=[a-zA-Z0-9_-]{43}$/u.test(url)) {
    throw new Error('Invalid dashboard URL');
  }
  const windows = process.platform === 'win32';
  const [file, ...args] = windows
    ? [win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe'), '/d', '/v:off', '/c', 'start', '""', '"' + url + '"']
    : process.platform === 'darwin' ? ['/usr/bin/open', url] : ['xdg-open', url];
  await new Promise((done, fail) => {
    const child = spawn(file, args, windows ? { stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true } :
      { stdio: 'ignore', detached: true });
    child.once('error', fail);
    if (windows) child.once('exit', code => code === 0 ? done() : fail(new Error('Could not open the browser')));
    else child.once('spawn', () => { child.unref(); done(); });
  });
}

function commonOptions() {
  return Object.fromEntries([
    ...['data','port','swarm-port','agent','app','for','file','key','profile'].map(name => [name, { type: 'string' }]),
    ...['bootstrap','blind-relay'].map(name => [name, { type: 'string', multiple: true }]),
    ...['help','json','owner','replace','blind-relay-serve','no-proofs'].map(name => [name, { type: 'boolean' }]),
  ]);
}

export async function main(argv) {
  const { positionals: [command, ...rest], values } = parseArgs({ args: argv, allowPositionals: true, options: commonOptions() });
  if (!command || values.help) {
    console.log(help);
    return;
  }
  const dataDir = rocketDataDir(values.data);
  const output = value => console.log(JSON.stringify(value));
  if (command === 'key' && rest.length === 1 && rest[0] === 'info') {
    if (values.for !== undefined) throw new Error('Use --data, --key, --file or --json with rocket key info');
    return output(readKeyInfo({ dataDir, key: values.key, file: values.file }));
  }
  if (values.key !== undefined) throw new Error('Use --key with rocket key info');
  switch (command) {
    case 'home-router': {
      if (rest.length > 1 || (rest.length && !['on', 'off'].includes(rest[0]))) {
        throw new Error('Use rocket home-router [on|off] [--data DIR]');
      }
      if (!rest.length) return output(homeRouterSetting(dataDir));
      const enable = rest[0] === 'on';
      // The running node can save the choice alongside its other config writes.
      try { return output(await client(dataDir, { kind: 'owner' })('POST', 'tools/home_router', { enable })); }
      catch (error) { if (error.code !== 'unavailable') throw error; }
      createDataDir(dataDir);
      const release = acquireLock(dataDir, { app: 'Rocket' });
      try { return output(homeRouterSetting(dataDir, enable)); }
      finally { release(); }
    }
    case 'relay': {
      // Relay-only: forwards end-to-end encrypted links for peers that cannot connect directly; runs until stopped.
      const { startRelayOnly } = await import('../packages/net/src/relay-only.js');
      const swarmPort = port(values['swarm-port']);
      const bootstrap = splitOptions(values.bootstrap, MAX_BOOTSTRAP, 'swarm bootstrap addresses');
      const { homeRouter } = homeRouterSetting(dataDir);
      const relay = await startRelayOnly({ dataDir, port: swarmPort, bootstrap, homeRouter });
      const bound = relay.port();
      console.log('Blind relay ' + relay.key + ' is serving on UDP port ' + bound +
        (swarmPort !== undefined && bound !== swarmPort ? ' (asked for ' + swarmPort + ', which was taken)' : '') +
        '. Home router mode is ' + (homeRouter ? 'on.' : 'off.'));
      const timer = setInterval(() => {
        const s = relay.stats();
        console.log(`relay connections=${s.connections} sessions=${s.sessions} pairs=${s.active_pairs} relayed=${s.pairs_relayed} ` +
          `rejected=${s.sessions_rejected ?? 0} rate_limited=${s.rate_limited ?? 0}`);
      }, 10 * 60_000);
      timer.unref();
      await new Promise(resolve => { process.once('SIGINT', resolve); process.once('SIGTERM', resolve); });
      clearInterval(timer);
      await relay.close();
      console.log('Blind relay stopped.');
      return;
    }
    case 'start': {
      const bootstrap = splitOptions(values.bootstrap, MAX_BOOTSTRAP, 'swarm bootstrap addresses');
      const blindRelays = splitOptions(values['blind-relay'], MAX_RELAY_KEYS, 'blind relay keys');
      if (blindRelays?.some(item => !key(item))) throw new Error('Invalid blind relay public key');
      const httpPort = port(values.port);
      const swarmPort = port(values['swarm-port']);
      const addon = await startRocket({ dataDir, bootstrap, profile: values.profile, swarmPort,
        ...(values['no-proofs'] || bootstrap !== undefined ? { proofs: false } : {}),
        blindRelayServe: values['blind-relay-serve'], blindRelays,
        ...(process.env.ROCKET_IDENTITY_LOCK_DIR && { identityLock: { dir: resolve(process.env.ROCKET_IDENTITY_LOCK_DIR) } }),
      });
      let listener;
      let closePromise;
      const close = () => closePromise ??= (async () => {
        try {
          const http = await listener?.catch(() => undefined);
          await http?.close();
        } finally {
          await addon.close();
          process.off('SIGINT', close);
          process.off('SIGTERM', close);
        }
      })();
      process.once('SIGINT', close);
      process.once('SIGTERM', close);
      try {
        listener = serve(addon.extension, { port: httpPort, dataDir, stop: close });
        const http = await listener;
        if (closePromise) return closePromise;
        output({ ...addon.extension.status(), port: http.port });
      } catch (error) {
        await close();
        throw error;
      }
      return;
    }
    case 'status':
    case 'health': {
      // One failed check (a busy moment, a proof that missed its deadline) is not a stopped node: AgentHub shows
      // "dashboard is not answering" for running:false. Retry once, and say why on stderr so the app log shows it.
      for (let attempt = 1; ; attempt++) {
        try { output(await client(dataDir)('GET', 'status')); return; }
        catch (error) {
          if (attempt < 2) { await new Promise(resolve => setTimeout(resolve, 1000)); continue; }
          const cause = error?.cause?.message ?? error?.cause;
          console.error('rocket status: ' + (error?.code ? error.code + ': ' : '') + (error?.message ?? error) + (cause ? ' (' + cause + ')' : ''));
          const { homeRouter } = readConfig(dataDir);
          output({ running: false, homeRouter: homeRouter === true, homeRouterConfigured: typeof homeRouter === 'boolean' });
          if (command === 'health') process.exitCode = 1;
          return;
        }
      }
    }
    case 'stop': {
      output(await client(dataDir, { kind: 'stop' })('POST', 'stop', {}));
      return;
    }
    case 'open': {
      if (values.json ? values.for !== 'agent-hub' : values.for !== undefined) {
        throw new Error('Use open --json --for agent-hub for the AgentHub dashboard');
      }
      const ticket = await client(dataDir, { kind: 'owner' })('POST', 'ticket', {});
      if (values.json) output(ticket);
      else {
        await openBrowser(ticket.url);
        console.log('Opened Rocket in your browser.');
      }
      return;
    }
    case 'mcp': {
      if (values.for !== undefined && (values.for !== 'agent-hub' || values.owner || values.agent || values.app)) {
        throw new Error('AgentHub MCP uses the default agent credential');
      }
      if ([values.owner, values.agent, values.app].filter(Boolean).length > 1) throw new Error('Choose one MCP credential');
      const caller = values.owner ? { kind: 'owner' } : values.app ? { kind: 'app', id: values.app } :
        { kind: 'agent', id: values.agent ?? 'default' };
      const request = client(dataDir, caller);
      const tools = toolsFor(caller).map(tool => ({
        ...tool,
        name: values.for === 'agent-hub' ? tool.name : 'rocket_' + tool.name,
        async call(args) {
          try { return { value: { ok: true, data: await request('POST', 'tools/' + tool.name, args) } }; }
          catch (error) { return { value: { ok: false, error: { code: error.code ?? 'unavailable', message: error.message } }, isError: true }; }
        },
      }));
      await serveMcp({ tools, info: { name: 'intercom-rocket', version }, instructions: UNTRUSTED });
      return;
    }
    case 'access': {
      if (rest.length !== 3 || !['grant','revoke'].includes(rest[0])) throw new Error('Use rocket access grant|revoke agent|app NAME');
      const [action, kind, id] = rest;
      output(await client(dataDir, { kind: 'owner' })('POST', 'access', { kind, id, revoke: action === 'revoke' }));
      return;
    }
    case 'key': {
      if (rest.join(' ') !== 'import' || !values.file) throw new Error('Use rocket key info or rocket key import --file GATOR_EXPORT');
      const { imported, publicKey, card, replaced } = await importIdentity({
        dataDir, file: resolve(values.file), rootKey: ROOT_KEY, replace: values.replace,
      });
      output({ imported, publicKey, card, ...(replaced && { replaced }) });
      return;
    }
    case 'verify': {
      const db = openFts5Database(':memory:');
      try { db.exec('CREATE VIRTUAL TABLE supported USING fts5(text)'); } finally { db.close(); }
      const manifest = JSON.parse(readFileSync(new URL('../agenthub.json', import.meta.url), 'utf8'));
      if (manifest.spec !== 1 || manifest.id !== 'intercom-rocket' || manifest.version !== version || manifest.toolPrefix !== 'rocket') {
        throw new Error('Inconsistent runtime manifest');
      }
      output({ verified: true, version });
      return;
    }
    case 'version': output({ version }); return;
    default: throw new Error(help);
  }
}
