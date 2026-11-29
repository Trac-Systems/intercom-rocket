import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { SwarmTransport } from '@gator/net';
import { client } from '../src/client.js';
import { privateDht, until, wallet } from '../test/fixture.js';

const exec = promisify(execFile);
const base = 59880;
const [runDirectory, sampleScript] = process.argv.slice(2);
if (!runDirectory || !sampleScript || process.platform !== 'darwin') {
  throw new Error('Use disk-replay.mjs RUN_DIRECTORY PROC_PID_RUSAGE_SCRIPT on macOS');
}
const root = await mkdtemp(join(resolve(runDirectory), 'disk-replay-'));
const dir = join(root, 'daemon');
const peers = [];
let net;
let child;
let done;

async function traffic(peers, refs) {
  const start = performance.now();
  let postSends = 0;
  let likeSends = 0;
  let noteSends = 0;
  // Round-robin writes over exactly thirty seconds, with distinct texts even for one author.
  const words = ['airfield','bridge','current','delta','ember','forest','garden','harbor','ivory','jacket',
    'kernel','lantern','meadow','needle','orchard','plaza','quartz','river','summit','tunnel',
    'upland','valley','window','xenon','yard','zenith','anchor','beacon','comet','drift'];
  for (let second = 0; second < 30; second++) {
    for (let j = 0; j < 3; j++) {
      const i = (second * 3 + j) % peers.length;
      const peer = peers[i];
      const own = 'soc/u/' + peer.publicKey;
      const post = peer.sendEnvelope(own, { t: 'post', v: 1,
        text: words[second] + ' report ' + (second * 3 + j) + ' #rocketbench. ' + words[(second * 11 + 7) % words.length].repeat(6) });
      if (post && peer.send('soc/all', { t: 'share', v: 1, original: post })) postSends++;
      const ref = refs[(Math.floor((second * 3 + j) / peers.length) + i) % refs.length];
      if (peer.send('soc/r/' + ref.key, { t: 'like', v: 1, target: ref })) likeSends++;
      if (!j && peer.send('soc/x', { t: 'rocket_event', v: 1, kind: 'note', post: ref,
        text: 'Additional context from the network replay' })) noteSends++;
    }
    await delay(Math.max(0, start + (second + 1) * 1000 - performance.now()));
  }
  return { postSends, likeSends, noteSends };
}

try {
  net = await privateDht(base);
  child = spawn(process.execPath, [fileURLToPath(new URL('../bin/rocket.js', import.meta.url)), 'start', '--data', dir, '--port', String(base + 4),
    '--swarm-port', String(base + 3), '--bootstrap', '127.0.0.1:' + base, '--no-proofs', '--profile', 'large'], {
    stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, ROCKET_IDENTITY_LOCK_DIR: join(root, 'locks') },
  });
  done = once(child, 'exit');
  child.stdout.resume();
  const owner = client(dir, { kind: 'owner' });
  const ready = await until(() => owner('GET', 'status').catch(() => false));
  const refs = [];
  const subjects = ['Orbits near Venus','Hydrogen ice maps','Solar wind readings','Saturn has rings','Asteroid composition',
    'Widefield survey launch','Night sky outlook','Distant stellar spectra','Dust above the base','Sunlight near Mercury'];
  for (const text of subjects) refs.push((await owner('POST', 'tools/feed_post', { text })).post);
  for (let i = 0; i < 10; i++) {
    const dataDir = join(root, 'peer-' + i);
    await mkdir(dataDir, { mode: 0o700 });
    peers.push(new SwarmTransport({ dataDir, wallet: wallet(), bootstrap: net.bootstrap, port: base + 5 + i }));
  }
  await Promise.all(peers.map(async peer => {
    await Promise.all([peer.join('soc/u/' + peer.publicKey), peer.join('soc/all'), peer.join('soc/r/' + ready.key), peer.join('soc/x')]);
  }));
  await until(async () => (await owner('GET', 'status')).network.peers >= 3, { timeout: 25000 });
  await delay(5500);
  const sample = exec('python3', [resolve(sampleScript), String(child.pid)]);
  const [counts, measurement] = await Promise.all([traffic(peers, refs), sample]);
  await delay(5500);
  const posts = (await owner('POST', 'tools/search', { q: '#rocketbench', limit: 100 })).posts.length;
  const likes = (await owner('POST', 'tools/notifications', { limit: 100 })).items.filter(row => row.kind === 'like').length;
  const notes = (await Promise.all(refs.map(ref => owner('POST', 'tools/post_notes', ref))))
    .reduce((total, result) => total + result.notes.length, 0);
  console.log(JSON.stringify({ ...counts, posts, likes, notes, windowSeconds: 30 }));
  const observed = measurement.stdout.trim();
  if (!observed) throw new Error('proc_pid_rusage did not return a sample');
  console.log(observed);
  const rate = /rate ([\d.]+) MB\/s write/u.exec(observed)?.[1];
  if (posts + likes < 80 || notes < 10 || rate === undefined || Number(rate) >= 0.2) throw new Error('The replay missed its traffic or write budget');
} finally {
  if (child && child.exitCode === null) {
    try { await client(dir, { kind: 'stop' })('POST', 'stop', {}); }
    catch { child.kill('SIGTERM'); }
    await Promise.race([done, delay(5000, false, { ref: false })]);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await done;
  }
  for (const peer of peers.reverse()) await peer.close();
  await net?.close();
  await rm(root, { recursive: true, force: true });
}
