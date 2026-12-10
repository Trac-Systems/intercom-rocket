import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { position, readPage } from './pagination.js';
import { RecordingNetwork, PIECE_BYTES } from './relay-record-network.js';
import { active, readJson, serial, signValue, uint, validHostTip, verifyValue } from './relay-wire.js';
import { FRAME_HEADER, MAX_CHUNK, MAX_CHUNK_ITEMS, MAX_FRAME, chunkEpoch, packChunk, packRecipe, restoreRecipe, unpackChunk } from './relay-record-format.js';
import { digest, fields, key, requireThat } from './shared.js';

export const DEFAULT_RECORD_CAP = 2 * 1024 ** 3;
export const MAX_RECORD_CAP = 64 * 1024 ** 3;
const HOST_CAP = 2 * 1024 ** 3;
const MAX_KEPT = 64;
const MAX_HEAD = 16;
const MAX_CHUNKS = 100000;
const GENESIS = '0'.repeat(64);
const CAPTURE_MS = 4000;
const HEAD_MS = 30000;
const MAX_RECIPES = 24;
const MAX_RECENT_MEDIA = 32 * 1024 ** 2;
const MAX_RECENT_FRAMES = 24000;
const MEDIA_AGE = 48_000;
const SETTINGS = { capBytes: DEFAULT_RECORD_CAP, echoCancellation: true, noiseSuppression: true, mic: '', camera: '', tip: null };

const appendHash = (chain, entry) => digest(serial(['rocket-relay-record-chunk/1', chain, ...entry]));
const signable = head => ['rocket-relay-record-head/1', head.relayId, head.seq, head.count, head.chainHash, head.final];
const localFile = /^\d{1,6}-[a-f0-9]{64}\.bin$/u;
const recordingsPath = /^r_[A-Za-z0-9_-]{32}$/u;

function prior(head) {
  return head ?? { seq: 0, count: 0, chainHash: GENESIS, entries: [] };
}

function checkHead(value, relay, previous) {
  const parent = prior(previous);
  if (!fields(value, ['relayId', 'seq', 'count', 'chainHash', 'entries', 'final', 'signature']) ||
      value.relayId !== relay.id || value.seq !== parent.seq + 1 || !uint(value.count, MAX_CHUNKS) ||
      !Array.isArray(value.entries) || value.entries.length > MAX_HEAD || typeof value.final !== 'boolean' ||
      !value.entries.length && !value.final || parent.final || value.count !== parent.count + value.entries.length ||
      !key(value.chainHash) || !verifyValue(relay.origin, value.signature, signable(value))) return false;
  let chain = parent.chainHash;
  let end = parent.entries.at(-1)?.[2] ?? 0;
  for (const entry of value.entries) {
    if (!Array.isArray(entry) || entry.length !== 3 || !key(entry[0]) || !uint(entry[1], MAX_CHUNK + 64) ||
        entry[1] < 4 || !uint(entry[2]) || entry[2] < end) return false;
    end = entry[2];
    chain = appendHash(chain, entry);
  }
  return value.chainHash === chain;
}

export class RelayRecordings {
  #writers = new Map();
  #replications = new Map();
  #recipes = new Map();
  #recentFrames = new Map();
  #recentBytes = 0;
  #retry = new Map();
  #closed = false;
  #lastPoll = -Infinity;

  constructor(relays) {
    this.relays = relays;
    this.sql = relays.sql;
    this.now = relays.now;
    this.log = relays.log;
    this.dir = join(relays.service.dataDir, 'relay-recordings');
    this.chunkMs = relays.timing.recordChunk ?? CAPTURE_MS;
    this.headMs = relays.timing.recordHead ?? HEAD_MS;
    this.net = new RecordingNetwork({
      swarm: relays.transport.swarm, privacy: relays.privacy, log: this.log, inventory: id => this.#record(id)?.count ?? 0,
      answer: (id, value) => this.#answer(id, value), changed: id => this.relays.recordingChanged(this.relays.row(id)),
    });
  }

  #record(id) { return this.sql('SELECT * FROM rocket_relay_recordings WHERE relay=?').get(id); }
  retained(id) { return !!this.#record(id)?.kept; }
  releaseReservation(id) { this.sql('UPDATE rocket_relay_recordings SET reserved=0 WHERE relay=?').run(id); }

  #head(id, seq) {
    const row = seq === undefined ? this.sql('SELECT body FROM rocket_relay_heads WHERE relay=? ORDER BY seq DESC LIMIT 1').get(id) :
      this.sql('SELECT body FROM rocket_relay_heads WHERE relay=? AND seq=?').get(id, seq);
    return row && readJson(row.body);
  }

  #path(id, idx, hash) { return join(this.dir, id, idx + '-' + hash + '.bin'); }

  start() {
    this.net.start();
    if (existsSync(this.dir)) {
      for (const entry of readdirSync(this.dir, { withFileTypes: true })) {
        if (!entry.isDirectory() || !recordingsPath.test(entry.name)) continue;
        const id = entry.name;
        const row = this.#record(id);
        if (!row) {
          this.prune(id);
          continue;
        }
        // Uncommitted host chunks are not part of the signed log after an abrupt shutdown.
        if (row.owned) this.relays.service.store.transaction(() => {
          this.sql('DELETE FROM rocket_relay_chunks WHERE relay=? AND idx>=?').run(id, row.count);
          this.sql('UPDATE rocket_relay_recordings SET stored=bytes WHERE relay=?').run(id);
        });
        for (const file of readdirSync(join(this.dir, id))) {
          if (!localFile.test(file)) continue;
          const [idx, hash] = file.slice(0, -4).split('-');
          if (!this.sql('SELECT 1 FROM rocket_relay_chunks WHERE relay=? AND idx=? AND hash=?').get(id, Number(idx), hash))
            rmSync(join(this.dir, id, file), { force: true });
        }
        const data = this.relays.row(id);
        if (data && (row.kept || row.owned && !data.removed)) this.net.update(data, { serve: row.count > 0 });
      }
    }
  }

  async close() {
    this.#closed = true;
    for (const [id] of this.#writers) {
      const data = this.relays.row(id);
      if (data) this.finish(data);
    }
    await this.net.close();
    await Promise.allSettled(this.#replications.values());
  }

  begin(data) {
    const { meta } = data;
    if (meta.origin !== this.relays.me || this.#writers.has(meta.id)) return;
    this.sql('INSERT OR IGNORE INTO rocket_relay_recordings(relay,owned) VALUES(?,1)').run(meta.id);
    const head = this.#head(meta.id);
    if (head?.final) return;
    const now = this.now();
    const writer = {
      id: meta.id, parts: [], size: 0, epoch: meta.epoch, chunkAt: now, headAt: now, end: this.#record(meta.id).duration, pending: [],
      sink: { write: frame => this.#write(meta.id, frame) },
    };
    this.#writers.set(meta.id, writer);
    this.event(data, { type: 'roles', host: meta.root, cohosts: data.cohosts, speakers: data.speakers });
  }

  sink(id) { return this.#writers.get(id)?.sink; }

  #write(id, frame) {
    if (!Buffer.isBuffer(frame) || frame.length < FRAME_HEADER || frame.length > MAX_FRAME) return false;
    const data = this.relays.row(id);
    return !!data && data.meta.root === this.relays.me && this.#append(data, 0, frame);
  }

  #frameKey(id, epoch, header) { return id + '/' + epoch + '/' + header.toString('hex'); }

  #dropOldestFrame() {
    const first = this.#recentFrames.entries().next().value;
    if (!first) return;
    this.#recentBytes -= first[1].frame.length;
    this.#recentFrames.delete(first[0]);
  }

  copyFrame(room, frame) {
    if (!room.joined || !room.keeping || room.isHost || room.awaitingEpoch ||
        !Buffer.isBuffer(frame) || frame.length < FRAME_HEADER || frame.length > MAX_FRAME) return false;
    const id = this.#frameKey(room.id, room.epoch, frame.subarray(0, FRAME_HEADER));
    if (this.#recentFrames.has(id)) return true;
    while (this.#recentBytes + frame.length > MAX_RECENT_MEDIA || this.#recentFrames.size >= MAX_RECENT_FRAMES) {
      this.#dropOldestFrame();
    }
    this.#recentFrames.set(id, { frame: Buffer.from(frame), at: this.now() });
    this.#recentBytes += frame.length;
    return true;
  }

  event(data, event) {
    const writer = this.#writers.get(data.meta.id);
    if (!writer) return;
    const atMs = Math.max(writer.end, this.now() - Date.parse(data.meta.startedAt));
    this.#append(data, 1, Buffer.from(serial({ ...event, atMs })));
  }

  #append(data, type, value) {
    const writer = this.#writers.get(data.meta.id);
    if (!writer) return false;
    const now = this.now();
    if (writer.epoch !== data.meta.epoch || now - writer.chunkAt >= this.chunkMs || writer.parts.length / 2 >= MAX_CHUNK_ITEMS ||
        writer.size + value.length + 5 > MAX_CHUNK) {
      if (!this.#chunk(data, writer)) {
        this.finish(data);
        return false;
      }
    }
    if (writer.pending.length >= MAX_HEAD || now - writer.headAt >= this.headMs) this.#commit(data, writer, false);
    const header = Buffer.alloc(5);
    header[0] = type;
    header.writeUInt32BE(value.length, 1);
    writer.parts.push(header, Buffer.from(value));
    writer.size += header.length + value.length;
    return true;
  }

  #chunk(data, writer) {
    const now = this.now();
    const end = writer.end = Math.max(writer.end, now - Date.parse(data.meta.startedAt));
    const { id } = data.meta;
    let stored = true;
    if (writer.size) {
      const index = (this.#record(id)?.count ?? 0) + writer.pending.length;
      const chunk = packChunk(writer.parts, writer.size, data, writer.epoch, index);
      const hash = chunk && digest(chunk);
      stored = !!hash && index < MAX_CHUNKS && this.#saveChunk(id, index, hash, chunk, true);
      if (stored) {
        writer.pending.push([hash, chunk.length, end]);
        const recipe = packRecipe(writer.parts, chunk, data, writer.epoch, index, PIECE_BYTES);
        if (recipe) {
          this.#recipes.set(id + '/' + index, { hash, recipe });
          if (this.#recipes.size > MAX_RECIPES) this.#recipes.delete(this.#recipes.keys().next().value);
        }
      }
    }
    writer.epoch = data.meta.epoch;
    writer.parts.length = 0;
    writer.size = 0;
    writer.chunkAt = now;
    return stored;
  }

  #used(which) {
    const statement = which === 'kept' ? 'SELECT coalesce(sum(stored),0) AS bytes FROM rocket_relay_recordings WHERE kept=1' :
      'SELECT coalesce(sum(stored),0) AS bytes FROM rocket_relay_recordings WHERE owned=1';
    return this.sql(statement).get().bytes;
  }

  #reserved() {
    return this.sql('SELECT coalesce(sum(max(stored,reserved)),0) AS bytes FROM rocket_relay_recordings WHERE kept=1').get().bytes;
  }

  #fits(row, added) {
    if (!row.kept) return true;
    const committed = Math.max(row.stored, row.reserved);
    const extra = Math.max(0, row.stored + added - committed);
    return this.#reserved() + extra <= this.settings({}).capBytes;
  }

  #saveChunk(id, index, hash, chunk, owned) {
    const row = this.#record(id);
    if (!row || (owned ? !row.owned : !row.kept)) return false;
    const old = this.sql('SELECT hash,size FROM rocket_relay_chunks WHERE relay=? AND idx=?').get(id, index);
    if (old && old.hash !== hash) return false;
    const delta = chunk.length - (old?.size ?? 0);
    if (owned && this.#used('owned') + delta > HOST_CAP || !this.#fits(row, delta)) return false;
    const path = this.#path(id, index, hash);
    if (old && this.#readChunk(id, index, hash, chunk.length)) return true;
    mkdirSync(join(this.dir, id), { recursive: true, mode: 0o700 });
    try {
      if (existsSync(path)) rmSync(path);
      writeFileSync(path, chunk, { mode: 0o600, flag: 'wx', flush: true });
      this.relays.service.store.transaction(() => {
        if (this.sql('INSERT OR IGNORE INTO rocket_relay_chunks VALUES(?,?,?,?)').run(id, index, hash, chunk.length).changes)
          this.sql('UPDATE rocket_relay_recordings SET stored=stored+? WHERE relay=?').run(chunk.length, id);
      });
      return true;
    } catch (error) {
      rmSync(path, { force: true });
      this.log(error);
      return false;
    }
  }

  #readChunk(id, index, hash, size) {
    let fd;
    try {
      const entry = this.sql('SELECT hash,size FROM rocket_relay_chunks WHERE relay=? AND idx=?').get(id, index);
      if (entry?.hash !== hash || entry.size !== size) return null;
      fd = openSync(this.#path(id, index, hash), 'r');
      if (fstatSync(fd).size !== size) return null;
      const content = Buffer.alloc(size);
      return readSync(fd, content, 0, size, 0) === size && digest(content) === hash ? content : null;
    } catch (error) {
      if (error.code !== 'ENOENT') this.log(error);
      return null;
    } finally { if (fd !== undefined) closeSync(fd); }
  }

  #commit(data, writer, final) {
    const id = data.meta.id;
    const previous = prior(this.#head(id));
    if (previous.final || !writer.pending.length && !final) return;
    const head = {
      relayId: id, seq: previous.seq + 1, count: previous.count + writer.pending.length,
      chainHash: writer.pending.reduce(appendHash, previous.chainHash), entries: writer.pending, final,
    };
    head.signature = signValue(this.relays.wallet, signable(head));
    this.#storeHead(data, head);
    const { bytes, duration, count } = this.#record(id);
    writer.pending = [];
    writer.headAt = this.now();
    this.relays.recordingHead(data, { bytes, durationMs: duration, count });
  }

  #storeHead(data, head) {
    const { id } = data.meta;
    const row = this.#record(id);
    const bytes = head.entries.reduce((bytes, entry) => bytes + entry[1], row.bytes);
    const duration = head.entries.at(-1)?.[2] ?? row.duration;
    this.relays.service.store.transaction(() => {
      this.sql('INSERT INTO rocket_relay_heads VALUES(?,?,?)').run(id, head.seq, serial(head));
      this.sql(`UPDATE rocket_relay_recordings SET bytes=?,duration=?,count=?,final=?,
        reserved=CASE WHEN ? THEN 0 ELSE reserved END WHERE relay=?`)
        .run(bytes, duration, head.count, +head.final, +head.final, id);
    });
    this.net.update(data, { serve: head.count > 0 });
    this.net.announce(data);
  }

  finish(data) {
    const writer = this.#writers.get(data.meta.id);
    if (!writer) return;
    this.#chunk(data, writer);
    this.#commit(data, writer, true);
    this.#writers.delete(data.meta.id);
  }

  view(data) {
    const row = this.#record(data.meta.id);
    const current = data.removed ? undefined : data.meta.recording;
    const count = Math.max(row?.count ?? 0, current?.count ?? 0);
    return {
      available: count > 0, durationMs: Math.max(row?.duration ?? 0, current?.durationMs ?? 0),
      bytes: Math.max(row?.bytes ?? 0, current?.bytes ?? 0),
      seeders: (data.removed ? 0 : this.net.peers(data)) + (row?.count && (row.owned || row.kept) ? 1 : 0),
      kept: !!row?.kept, ...(row?.kept && { progress: count ? Math.min(1, row.count / count) : 0 }),
    };
  }

  observe(data) {
    if (data.meta.record && data.meta.startedAt) this.net.update(data, { seek: true });
  }

  keep(data, on) {
    const { id } = data.meta;
    const row = this.#record(id);
    if (on) {
      if (row?.kept) return;
      const desired = Math.max(data.meta.recording?.bytes ?? 0, row?.stored ?? 0);
      requireThat(this.#reserved() + Math.max(1, desired) <= this.settings({}).capBytes, 'conflict', 'Relay recording storage cap reached');
      requireThat(!this.sql('SELECT 1 FROM rocket_relay_recordings WHERE kept=1 LIMIT 1 OFFSET ?').get(MAX_KEPT - 1),
        'conflict', 'Kept Relay recording limit reached');
      this.sql(`INSERT INTO rocket_relay_recordings(relay,kept,reserved) VALUES(?,1,?) ON CONFLICT(relay)
        DO UPDATE SET kept=1,reserved=excluded.reserved`).run(id, desired);
      this.observe(data);
    } else if (row?.owned) {
      this.sql('UPDATE rocket_relay_recordings SET kept=0,reserved=0 WHERE relay=?').run(id);
    } else if (row) this.prune(id);
  }

  prune(id) {
    const data = this.relays.row(id);
    if (data) this.net.update(data, { serve: false });
    this.sql('DELETE FROM rocket_relay_recordings WHERE relay=?').run(id);
    rmSync(join(this.dir, id), { recursive: true, force: true });
    this.#retry.delete(id);
  }

  settings({ set } = {}) {
    const row = this.sql('SELECT body FROM rocket_relay_settings WHERE id=1').get();
    const result = { ...SETTINGS, ...(row && readJson(row.body)) };
    if (set) {
      requireThat(set.capBytes === undefined || uint(set.capBytes, MAX_RECORD_CAP), 'invalid_argument', 'Invalid Relay storage cap');
      requireThat(set.capBytes === undefined || set.capBytes >= this.#reserved(), 'conflict',
        'Delete kept recordings before setting this storage cap');
      requireThat(set.tip === undefined || set.tip === null || validHostTip(set.tip), 'invalid_argument',
        'Enter a valid Trac mainnet address and choose a tip label');
      Object.assign(result, set);
      this.sql('INSERT INTO rocket_relay_settings VALUES(1,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body').run(serial(result));
      this.relays.service.store.onCommit(() => this.relays.service.changed('relays', 'settings'));
    }
    return result;
  }

  list({ before, cursor, limit = 20, kept: keptOnly = false } = {}) {
    const rows = this.sql(`SELECT x.relay AS id,r.touched FROM rocket_relay_recordings x JOIN rocket_relays r ON r.id=x.relay
      WHERE (r.touched,r.id)<(?,?) AND (?=0 OR x.kept=1) ORDER BY r.touched DESC,r.id DESC`)
      .iterate(...position(before, cursor), +keptOnly);
    const { items: recordings, ...page } = readPage(rows, limit, ({ id }) => {
      const data = this.relays.row(id);
      if (!data || data.removed && !this.retained(id)) return null;
      const relay = this.relays.view(data);
      if (!relay.recording) return null;
      const { bytes, kept, seeders } = relay.recording;
      return { relay, bytes, kept, seeders };
    }, ({ touched, id }) => ({ ts: touched, id }));
    return { recordings, usedBytes: this.#used('kept'), capBytes: this.settings({}).capBytes, ...page };
  }

  #answer(id, request) {
    const record = this.#record(id);
    if (!record || !record.owned && !record.kept) return null;
    if (request.op === 'head' && uint(request.seq, MAX_CHUNKS + 1)) {
      const head = this.#head(id, request.seq);
      return head && Buffer.from(serial(head));
    }
    const { index, hash, offset } = request;
    if (request.op === 'recipe' && uint(index, record.count - 1) && key(hash)) {
      const cached = this.#recipes.get(id + '/' + index);
      return cached?.hash === hash ? cached.recipe : null;
    }
    if (request.op !== 'piece' || !uint(index, record.count - 1) || !key(hash) || !uint(offset, MAX_CHUNK + 63)) return null;
    const entry = this.sql('SELECT hash,size FROM rocket_relay_chunks WHERE relay=? AND idx=?').get(id, index);
    if (!entry || entry.hash !== hash || offset >= entry.size || offset % PIECE_BYTES !== 0) return null;
    let fd;
    try {
      fd = openSync(this.#path(id, index, hash), 'r');
      const piece = Buffer.alloc(Math.min(entry.size - offset, PIECE_BYTES));
      return readSync(fd, piece, 0, piece.length, offset) === piece.length ? piece : null;
    } catch (error) {
      if (error.code !== 'ENOENT') this.log(error);
      return null;
    } finally { if (fd !== undefined) closeSync(fd); }
  }

  async #nextHead(data, previous, wait) {
    const seq = prior(previous).seq + 1;
    const home = this.#head(data.meta.id, seq);
    if (home && checkHead(home, data.meta, previous)) return home;
    return this.net.request(data, { op: 'head', seq }, raw => {
      const candidate = readJson(raw);
      return checkHead(candidate, data.meta, previous) && candidate;
    }, { wait });
  }

  async #takeChunk(data, index, entry, copy = false) {
    const id = data.meta.id;
    const [hash, size] = entry;
    const stored = this.#readChunk(id, index, hash, size);
    if (stored) return stored;
    if (copy && this.relays.roomFor(id)?.keeping && this.#recentFrames.size) {
      const rebuilt = await this.net.request(data, { op: 'recipe', index, hash }, raw =>
        restoreRecipe(raw, data, index, hash, size, (epoch, header) => this.#recentFrames.get(this.#frameKey(id, epoch, header))?.frame));
      if (rebuilt) return rebuilt;
    }
    return this.net.chunk(data, index, hash, size);
  }

  async #replicate(data) {
    const id = data.meta.id;
    if (data.removed || !this.#record(id)?.kept) return;
    const previous = this.#head(id);
    const head = await this.#nextHead(data, previous, false);
    if (!head || this.#closed || !this.#record(id)?.kept) return;
    for (const [offset, entry] of head.entries.entries()) {
      const row = this.#record(id);
      if (this.#closed || !row?.kept || this.relays.row(id)?.removed) return;
      const index = prior(previous).count + offset;
      const [hash, size] = entry;
      if (!this.#fits(row, size) && !this.#readChunk(id, index, hash, size)) return;
      const chunk = await this.#takeChunk(data, index, entry, true);
      if (!chunk || !this.#saveChunk(id, index, hash, chunk, false)) return;
      const current = this.relays.row(id);
      if (current && !current.removed) {
        for (const { event, epoch } of unpackChunk(chunk, current, index) ?? []) {
          if (event) this.relays.indexRecordedComment(current, event, epoch);
        }
      }
    }
    if (!this.#closed && this.#record(id)?.kept && !this.relays.row(id)?.removed && this.#head(id)?.seq === previous?.seq) {
      this.#storeHead(data, head);
      this.relays.recordingChanged(this.relays.row(id));
    }
  }

  tick() {
    const now = this.now();
    for (const [id, writer] of this.#writers) {
      const data = this.relays.row(id);
      if (!data) continue;
      if (now - writer.chunkAt >= this.chunkMs && !this.#chunk(data, writer)) this.finish(data);
      else if (now - writer.headAt >= this.headMs) this.#commit(data, writer, false);
    }
    while (this.#recentFrames.size && this.#recentFrames.values().next().value.at < now - MEDIA_AGE) this.#dropOldestFrame();
    this.net.tick();
    if (now - this.#lastPoll < 1000) return;
    this.#lastPoll = now;
    for (const { relay: id } of this.sql(`SELECT relay FROM rocket_relay_recordings
      WHERE kept=1 AND owned=0 AND final=0 ORDER BY relay`).iterate()) {
      if (this.#replications.size >= 3) break;
      if (this.#replications.has(id) || (this.#retry.get(id) ?? 0) > now) continue;
      const data = this.relays.row(id);
      if (!data || data.removed) continue;
      this.#retry.set(id, now + 2500);
      const work = this.#replicate(data).catch(this.log).finally(() => this.#replications.delete(id));
      this.#replications.set(id, work);
    }
  }

  async *#items(initial) {
    requireThat(initial.meta.record && initial.meta.startedAt, 'conflict', 'This Relay has no recording');
    let previous;
    let missing = 0;
    for (;;) {
      if (this.#closed) return;
      const data = this.relays.row(initial.meta.id);
      requireThat(data && (!data.removed || this.retained(data.meta.id)), 'not_found', 'Unknown Relay');
      const home = data.removed && this.#head(data.meta.id, prior(previous).seq + 1);
      const head = data.removed ? home && checkHead(home, data.meta, previous) && home : await this.#nextHead(data, previous, !previous);
      if (!head) {
        if (previous && data.removed) return;
        if (previous && previous.count >= (data.meta.recording?.count ?? 0)) return;
        requireThat(previous || active(data.meta.state) && this.#writers.has(data.meta.id),
          'not_found', 'No Relay recording seeder is available');
        requireThat(++missing < 4, 'conflict', 'The rest of the Relay recording is unavailable');
        await delay(1000);
        continue;
      }
      missing = 0;
      for (const [offset, entry] of head.entries.entries()) {
        const index = prior(previous).count + offset;
        const chunk = data.removed ? this.#readChunk(data.meta.id, index, entry[0], entry[1]) : await this.#takeChunk(data, index, entry);
        requireThat(chunk, 'conflict', 'Relay recording chunk is missing or damaged');
        const current = this.relays.row(data.meta.id) ?? data;
        const epoch = chunkEpoch(chunk, current);
        if (epoch && !current.recordKeys?.[epoch]) {
          const atMs = offset ? head.entries[offset - 1][2] : prior(previous).entries.at(-1)?.[2] ?? 0;
          yield { event: { type: 'gap', atMs, untilMs: entry[2] }, epoch };
          continue;
        }
        const items = unpackChunk(chunk, current, index);
        requireThat(items, 'conflict', 'Relay recording chunk could not be opened');
        yield* items;
      }
      if (head.final) return;
      previous = head;
    }
  }

  items(data) { return this.#items(data); }

  async *source(data) {
    for await (const item of this.#items(data)) if (item.frame) yield item.frame;
  }

  async *events(data) {
    for await (const item of this.#items(data)) if (item.event) yield item.event;
  }
}
