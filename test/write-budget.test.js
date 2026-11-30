import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fixture, tool, until, wallet } from './fixture.js';

function canonical(input) {
  if (input === null || typeof input !== 'object') return JSON.stringify(input);
  if (Array.isArray(input)) return '[' + input.map(canonical).join(',') + ']';
  return '{' + Object.keys(input).sort().map(key => JSON.stringify(key) + ':' + canonical(input[key])).join(',') + '}';
}

function author() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return { key: Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('hex'),
    sign: bytes => sign(null, bytes, privateKey) };
}

function envelope(signer, channel, id, ts, message) {
  const authenticated = { id, from: signer.key, channel, ts, message };
  const payload = Buffer.from(canonical({ kind: 'sidechannel_message_v1', origin: null, ...authenticated }));
  return { ...authenticated, type: 'sidechannel', ttl: 3, sig: signer.sign(payload).toString('hex') };
}

// Injects already-admitted traffic at the normal Social transport boundary. The receive path still
// checks each signature, lane, admission ceiling, per-author rate, text and canonical reference.
class Replay extends EventEmitter {
  #active = new Set();
  #next = 0;

  constructor(identity, now) {
    super();
    this.publicKey = identity.publicKey.toString('hex');
    this.identity = { key: this.publicKey, sign: bytes => identity.sign(bytes) };
    this.now = now;
  }

  channels() { return [...this.#active]; }
  peerCount() { return 0; }
  async join(channel) { this.#active.add(channel); return true; }
  async leave(channel) { return this.#active.delete(channel); }
  async close() { this.#active.clear(); }
  rebroadcast() { return false; }
  send(channel, message) { return !!this.sendEnvelope(channel, message); }
  sendEnvelope(channel, message) {
    const signed = envelope(this.identity, channel, 'local-' + this.#next++, this.now(), message);
    this.emit('message', channel, signed);
    return signed;
  }
}

function sqliteWrites(wal) {
  const pageSize = wal.readUInt32BE(8);
  const pages = new Set();
  for (let offset = 32; offset < wal.length; offset += pageSize + 24) pages.add(wal.readUInt32BE(offset));
  // WAL frames include duplicate writes. A full checkpoint writes each distinct page once to the main file.
  return wal.length + pages.size * pageSize;
}

test('busy one-minute replay including lane eviction stays below 12 MB of SQLite writes', { timeout: 12000 }, async t => {
  const env = await fixture(t, { name: 'io' });
  const identity = wallet();
  let now = 1_800_000_000_000;
  const clock = () => now;
  const replay = new Replay(identity, clock);
  const node = await env.node('fixed', { transport: replay, wallet: identity, clock, batchMs: 3, profile: 'large',
    limits: { laneRows: 1200, laneBytes: 900_000, nearDuplicateMs: 0 } });
  await node.extension.maintaining;
  const authors = Array.from({ length: 96 }, author);
  const share = (sender, n) => {
    const id = 'post-' + n;
    const post = envelope(sender, 'soc/u/' + sender.key, id, now,
      { t: 'post', v: 1, text: 'Sample ' + n + ' describes a tracked network event #replay $TAP' });
    const wrap = envelope(sender, 'soc/all', 'share-' + n, now, { t: 'share', v: 1, original: post });
    replay.emit('message', 'soc/all', wrap);
  };
  for (let n = 0; n < 320; n++) share(authors[n % authors.length], n);
  const writer = node.store.writer;
  const read = node.store.reader;
  const count = read.prepare("SELECT count(*) AS n FROM posts WHERE inbound_lane='public'");
  await until(() => count.get().n === 320);
  writer.exec('PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)');
  for (let second = 0; second < 60; second += 5) {
    now += 5000;
    for (let j = 0; j < 40; j++) {
      const n = 320 + second * 8 + j;
      share(authors[n % authors.length], n);
    }
    // Let the normal batching timer coalesce one five-second window of traffic.
    await delay(5);
  }
  await until(() => read.prepare("SELECT 1 FROM posts WHERE id='post-799'").get());
  const wal = await readFile(join(env.dir, 'fixed', 'social.db-wal'));
  const writes = sqliteWrites(wal);
  t.diagnostic(writes.toLocaleString('en-US') + ' bytes of WAL and estimated checkpoint writes for 480 admitted posts');
  assert.ok(writes < 12_000_000, 'one-minute replay wrote ' + writes + ' bytes');
  assert.ok(count.get().n >= 500 && count.get().n < 800, 'the replay crossed and exercised the lane watermark');
});

test('hot reads and retention scans use ordered indexes', async t => {
  const env = await fixture(t);
  const { store } = await env.node('plan');
  const plans = [
    ["SELECT * FROM social_visible_posts WHERE ts>=? ORDER BY ts DESC,id DESC,key DESC LIMIT 50", [0]],
    ["SELECT * FROM social_visible_posts WHERE key=? AND ts<? ORDER BY ts DESC,id DESC,key DESC LIMIT 50", ['sample', 1]],
    ["SELECT * FROM social_visible_posts WHERE channel=? AND ts<? ORDER BY ts DESC,id DESC,key DESC LIMIT 50", ['soc/official', 1]],
    ['SELECT key FROM directory WHERE (ts,id,key)<(?,?,?) ORDER BY ts DESC,id DESC,key DESC LIMIT 50', [1, 'id', 'key']],
    ['SELECT rowid FROM posts WHERE inbound_lane=? ORDER BY received_at,rowid LIMIT 64', ['public']],
    ['SELECT rowid FROM directory ORDER BY last_seen,rowid LIMIT 64', []],
    ['SELECT * FROM rocket_notifications WHERE ts<? AND read=0 ORDER BY ts DESC,id DESC LIMIT 20', [1]],
    ['SELECT * FROM rocket_dm_messages WHERE conversation=? AND ts<? ORDER BY ts DESC,id DESC LIMIT 20', ['room', 1]],
    ['SELECT * FROM rocket_extra_posts WHERE channel=? AND ts<? ORDER BY ts DESC,id DESC,key DESC LIMIT 20', ['channel', 1]],
    ['SELECT key,id FROM rocket_extensions WHERE receipt_window=?', [1]],
    ['SELECT * FROM rocket_agent_activity WHERE ts>=? AND (ts,sequence)<(?,?) ORDER BY ts DESC,sequence DESC LIMIT ?', [0, 1, 1, 20]],
    [`SELECT r.key,r.id,r.helpful FROM rocket_post_notes n JOIN rocket_note_ratings r USING(key,id)
      WHERE n.target_key=? AND n.target_id=? AND r.author=? AND r.active=1
      AND NOT EXISTS(SELECT 1 FROM social_hidden h WHERE h.key=r.key)
      ORDER BY n.ts DESC,n.id DESC,n.key DESC LIMIT 100`, ['key', 'id', 'viewer']],
  ];
  for (const [sql, args] of plans) {
    const explain = store.writer.prepare('EXPLAIN QUERY PLAN ' + sql);
    const plan = explain.all(...args).map(row => row.detail).join('\n');
    assert.doesNotMatch(plan, /TEMP B-TREE/u, sql);
    assert.match(plan, /INDEX|PRIMARY KEY/u, sql);
  }
});

test('extension quotas make room by retiring an entire old receipt window', async t => {
  const env = await fixture(t);
  let now = Date.now();
  const reader = await env.node('reader', { clock: () => now, limits: { laneRows: 5 } });
  const sender = await env.node('sender');
  const usage = reader.store.reader.prepare('SELECT n,bytes FROM rocket_extension_usage');
  const windows = reader.store.reader.prepare('SELECT window,n FROM rocket_extension_windows ORDER BY window');
  for (let i = 0; i < 6; i++) await tool(sender, 'list_set', { name: 'Course ' + i, publish: true });
  await until(() => usage.get().n === 5);
  const first = windows.all();
  assert.equal(first.length, 1);
  assert.ok(usage.get().bytes > 0);

  now += 6 * 60_000;
  await tool(sender, 'list_set', { name: 'Fresh course', publish: true });
  await until(() => usage.get().n === 1);
  const recent = windows.all();
  assert.equal(recent.length, 1);
  assert.ok(recent[0].window > first[0].window);
  assert.equal(recent[0].n, 1);
});
