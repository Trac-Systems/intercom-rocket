import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile, realpath } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rmSync } from 'node:fs';
import { writePrivate } from '../packages/social-addon/src/files.js';
import { BANNER_MAX_BASE64 } from '../packages/social/src/banner.js';
import { installRelaySocket, MAX_RELAY_SOCKETS } from './relay-media-socket.js';
import { OWNER } from './rocket.js';
import { ApiError, digest, fields, object, requireThat } from './shared.js';
import { callTool, errorResult, toolsFor } from './tools.js';

const ticketsFor = 60_000;
const sessionsFor = 12 * 60 * 60_000;
const limit = 32 * 1024;
const allowed = /^[a-z0-9_.-]{1,64}$/u;
const nonce = /^[A-Za-z0-9_-]{22,128}$/u;
const bytes = () => randomBytes(32).toString('base64url');
const equal = (a, b) => typeof a === 'string' && typeof b === 'string' &&
  Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const errors = { unauthorized: 401, forbidden: 403, not_found: 404, invalid_argument: 400, conflict: 409, duplicate: 409,
  too_large: 413, unsupported_media_type: 415, bad_host: 421, rate_limited: 429, internal: 500 };
const pageDir = fileURLToPath(new URL('../page/', import.meta.url));
const types = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.jpeg': 'image/jpeg', '.jpg': 'image/jpeg',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json',
};

export const TOKEN_FILES = { owner: 'owner-token', agent: 'control-token', stop: 'stop-token' };
export const authFile = (dataDir, kind, id) => {
  requireThat(['agent', 'app'].includes(kind) && allowed.test(id), 'invalid_argument', 'Invalid local caller');
  return join(dataDir, 'auth', kind + '-' + id);
};

export function proof(hash, port, kind, id, challenge) {
  return createHmac('sha256', hash).update(['rocket/http/v1', String(port), kind, id, challenge].join('\n')).digest('hex');
}

function setBounded(map, key, value, max, onEvict) {
  const remove = key => { map.delete(key); onEvict?.(key); };
  const now = Date.now();
  for (const [k, item] of map) if (item.expires <= now) remove(k);
  while (map.size >= max) remove(map.keys().next().value);
  map.set(key, value);
}

async function body(req, max = limit) {
  requireThat(/^application\/json(?:[;\s]|$)/iu.test(req.headers['content-type'] ?? ''),
    'unsupported_media_type', 'Send application/json');
  requireThat(Number(req.headers['content-length'] ?? 0) <= max, 'too_large', 'Request body is too large');
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > max) {
      req.resume();
      throw new ApiError('too_large', 'Request body is too large');
    }
    chunks.push(chunk);
  }
  let value;
  try { value = JSON.parse(Buffer.concat(chunks).toString()); }
  catch { throw new ApiError('invalid_argument', 'Invalid JSON body'); }
  requireThat(object(value), 'invalid_argument', 'Send a JSON object');
  return value;
}

async function page(res, pathname, head) {
  const name = pathname === '/' ? '/index.html' : pathname;
  const pieces = name.split('/').slice(1);
  const type = types[extname(name)];
  requireThat(type && pieces.every(piece => /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u.test(piece)) &&
    !pieces.includes('node_modules') && !pieces.includes('test'), 'not_found', 'Not found');
  const target = await realpath(resolve(pageDir, ...pieces)).catch(() => null);
  const root = await realpath(pageDir);
  requireThat(target && target.startsWith(root + sep), 'not_found', 'Not found');
  const data = await readFile(target).catch(() => null);
  requireThat(data, 'not_found', 'Not found');
  res.writeHead(200, { 'content-type': type, 'content-length': data.length });
  res.end(head ? undefined : data);
}

export async function serve(service, { port = 7421, dataDir, stop, hubOrigin = process.env.AGENT_HUB_ORIGIN } = {}) {
  const safeOrigin = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/u.exec(hubOrigin);
  const embedder = safeOrigin && Number(safeOrigin[1]) <= 65535 ? safeOrigin[0] : '';
  // External https images/video load only when a reader clicks Play on a GIF/video card (the page never embeds them otherwise).
  const csp = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; media-src https: blob:; " +
    "font-src 'self'; connect-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors " + (embedder ? "'self' " + embedder : "'none'");
  const tokens = { owner: bytes(), agent: bytes(), stop: bytes() };
  const hashes = new Map(Object.entries(tokens).map(([kind, token]) => [kind, digest(token)]));
  const tickets = new Map();
  const sessions = new Map();
  const streams = new Map();
  const pending = new Set();
  let revision = 0;
  let timer;
  let bound;
  let cookieName;

  const setCookie = (value, maxAge) => cookieName + '=' + value + '; Path=/api/v1; HttpOnly; SameSite=Strict; Max-Age=' + maxAge;
  const agent = { kind: 'agent', id: 'default' };
  const daemon = { kind: 'stop', id: 'stop' };

  function findBearer(token) {
    if (!nonce.test(token)) return null;
    const hash = digest(token);
    if (equal(hash, hashes.get('owner'))) return OWNER;
    if (equal(hash, hashes.get('agent'))) return agent;
    if (equal(hash, hashes.get('stop'))) return daemon;
    const row = service.sql('SELECT kind,id FROM rocket_credentials WHERE hash=?').get(hash);
    return row && { ...row, hash };
  }

  function credentials(req) {
    const authorization = req.headers.authorization;
    if (authorization !== undefined) return { caller: findBearer(authorization.startsWith('Bearer ') ? authorization.slice(7) : '') };
    const raw = req.headers.cookie?.split(/;\s*/u).find(cookie => cookie.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
    const session = nonce.test(raw ?? '') && sessions.get(raw);
    return session && session.expires > Date.now() ? { caller: OWNER, session: raw, expires: session.expires } : {};
  }

  function json(res, code, result) {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(result));
  }
  const ok = (res, data) => json(res, 200, { ok: true, data });

  function event(res, name, data) {
    if (res.writableLength > 32768) return res.destroy();
    res.write('id: ' + revision + '\nevent: ' + name + '\ndata: ' + JSON.stringify(data) + '\n\n');
  }
  function live(res, auth) {
    requireThat(streams.size < 64, 'rate_limited', 'Too many live views');
    res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    streams.set(res, auth);
    event(res, 'reset', { revision });
    res.once('close', () => streams.delete(res));
  }
  function active(auth) {
    if (auth.session) return sessions.get(auth.session)?.expires > Date.now();
    if (auth.caller.hash) return !!service.sql('SELECT 1 FROM rocket_credentials WHERE hash=?').get(auth.caller.hash);
    return true;
  }
  function eachStream(fn) {
    for (const [res, auth] of streams) {
      if (active(auth)) fn(res);
      else res.end();
    }
  }
  const heartbeat = setInterval(() => eachStream(res => {
    if (res.writableLength > 32768) res.destroy();
    else res.write(': heartbeat\n\n');
  }), 15_000).unref();
  const changed = areas => {
    for (const area of areas) pending.add(area);
    timer ??= setTimeout(() => {
      timer = undefined;
      revision++;
      const data = { areas: [...pending], revision };
      pending.clear();
      eachStream(res => event(res, 'change', data));
    }, 75).unref();
  };

  const server = createServer(async (req, res) => {
    res.setHeader('cache-control', 'no-store');
    res.setHeader('content-security-policy', csp);
    res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('cross-origin-resource-policy', embedder ? 'same-site' : 'same-origin');
    try {
      const host = req.headers.host;
      requireThat(host === '127.0.0.1:' + bound || host === 'localhost:' + bound, 'bad_host', 'Use the Rocket loopback origin');
      const origin = new URL('http://' + host).origin;
      requireThat(!req.headers.origin || req.headers.origin === origin, 'forbidden', 'Cross-origin request refused');
      requireThat(typeof req.url === 'string' && req.url.startsWith('/') && !req.url.startsWith('//'), 'invalid_argument', 'Invalid request target');
      const url = new URL(req.url, origin);
      requireThat(url.origin === origin, 'invalid_argument', 'Invalid request target');
      const path = url.pathname;
      const method = req.method;
      const api = '/api/v1/';
      if (!path.startsWith(api) && (method === 'GET' || method === 'HEAD')) return await page(res, path, method === 'HEAD');
      if (path === api + 'proof' && method === 'GET') {
        const kind = url.searchParams.get('kind');
        const id = url.searchParams.get('id');
        const challenge = url.searchParams.get('nonce') ?? '';
        requireThat(nonce.test(challenge) && typeof kind === 'string' && typeof id === 'string' && allowed.test(id),
          'invalid_argument', 'Invalid local proof challenge');
        const hash = kind === 'owner' && id === 'owner' || kind === 'stop' && id === 'stop' || kind === 'agent' && id === 'default'
          ? hashes.get(kind) : service.sql('SELECT hash FROM rocket_credentials WHERE kind=? AND id=?').get(kind, id)?.hash;
        requireThat(hash, 'unauthorized', 'Unknown local credential');
        return ok(res, { proof: proof(hash, bound, kind, id, challenge) });
      }
      if (path === api + 'session' && method === 'POST') {
        const { ticket } = await body(req);
        const item = typeof ticket === 'string' && nonce.test(ticket) && tickets.get(ticket);
        requireThat(item && item.expires > Date.now(), 'unauthorized', 'The dashboard ticket expired or was already used');
        tickets.delete(ticket);
        const session = bytes();
        const expires = Date.now() + sessionsFor;
        setBounded(sessions, session, { expires }, MAX_RELAY_SOCKETS, relaySockets.closeSession);
        res.setHeader('set-cookie', setCookie(session, sessionsFor / 1000));
        return ok(res, { expiresAt: expires });
      }
      const auth = credentials(req);
      const { caller } = auth;
      requireThat(caller, 'unauthorized', 'Local authorization required');
      if (caller.kind === 'stop') {
        requireThat(path === api + 'stop' && method === 'POST', 'forbidden', 'Stop credential has one operation');
        await body(req);
        res.on('finish', stop);
        ok(res, { stopped: true });
        return;
      }
      if (path === api + 'session/end' && method === 'POST') {
        await body(req);
        sessions.delete(auth.session);
        relaySockets.closeSession(auth.session);
        res.setHeader('set-cookie', setCookie('', 0));
        return ok(res, {});
      }
      if (path === api + 'ticket' && method === 'POST') {
        requireThat(caller.kind === 'owner' && !auth.session, 'forbidden', 'Owner command authorization required');
        await body(req);
        const ticket = bytes();
        setBounded(tickets, ticket, { expires: Date.now() + ticketsFor }, 32);
        return ok(res, { url: 'http://' + host + '/#ticket=' + ticket, expiresIn: ticketsFor / 1000 });
      }
      if (path === api + 'access' && method === 'POST') {
        requireThat(caller.kind === 'owner' && !auth.session, 'forbidden', 'Owner command authorization required');
        const value = await body(req);
        const { kind, id, revoke = false } = value;
        requireThat(fields(value, ['kind', 'id', 'revoke']) && ['agent','app'].includes(kind) && typeof id === 'string' &&
          allowed.test(id) && !['__proto__', 'prototype', 'constructor'].includes(id) &&
          !(kind === 'agent' && id === 'default') && typeof revoke === 'boolean', 'invalid_argument', 'Invalid local caller');
        const file = authFile(dataDir, kind, id);
        if (revoke) {
          service.sql('DELETE FROM rocket_credentials WHERE kind=? AND id=?').run(kind, id);
          rmSync(file, { force: true });
          service.changed('settings');
          return ok(res, { revoked: true, kind, id });
        }
        const token = bytes();
        const known = service.sql('SELECT 1 FROM rocket_credentials WHERE kind=? AND id=?').get(kind, id);
        requireThat(known || !service.sql('SELECT 1 FROM rocket_credentials LIMIT 1 OFFSET 199').get(),
          'rate_limited', 'Local credentials limit reached');
        service.store.transaction(() => {
          service.sql(`INSERT INTO rocket_credentials VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET hash=excluded.hash`)
            .run(kind, id, digest(token));
          writePrivate(file, token + '\n');
        });
        service.changed('settings');
        return ok(res, { granted: true, kind, id, file });
      }
      if (path === api + 'status' && method === 'GET') return ok(res, { ...service.status(), port: bound });
      if (path === api + 'tools' && method === 'GET') {
        return ok(res, { tools: toolsFor(caller) });
      }
      if (path === api + 'events' && method === 'GET') return live(res, auth);
      const media = /^\/api\/v1\/(avatars|banners|cards)\/([a-f0-9]{64})$/u.exec(path);
      if (media && (method === 'GET' || method === 'HEAD')) {
        const [, kind, hash] = media;
        const image = kind === 'cards' ? await service.cardImage(hash, caller) :
          kind === 'avatars' ? service.avatar(hash) : await service.banner(hash);
        const label = { avatars: 'avatar', banners: 'banner', cards: 'card image' }[kind];
        requireThat(image, 'not_found', 'Unknown ' + label);
        res.writeHead(200, { 'content-type': image.type, 'content-length': image.bytes.length });
        return res.end(method === 'HEAD' ? undefined : image.bytes);
      }
      const match = /^\/api\/v1\/tools\/([a-z_]{1,64})$/u.exec(path);
      if (match && method === 'POST') {
        const name = match[1];
        const result = await callTool(service, caller, name, await body(req, name === 'profile' ? limit + BANNER_MAX_BASE64 : limit));
        return json(res, result.ok ? 200 : errors[result.error.code], result);
      }
      throw new ApiError('not_found', 'Not found');
    } catch (error) {
      if (res.headersSent) return res.destroy();
      const result = errorResult(error);
      if (result.error.code === 'internal') service.log(error);
      json(res, errors[result.error.code], result);
    }
  });
  const relaySockets = installRelaySocket({
    server, service, active,
    authorize(req) {
      const host = req.headers.host;
      requireThat(host === '127.0.0.1:' + bound || host === 'localhost:' + bound, 'bad_host', 'Use the Rocket loopback origin');
      const origin = 'http://' + host;
      requireThat(req.headers.origin === origin, 'forbidden', 'Cross-origin request refused');
      requireThat(typeof req.url === 'string' && req.url.startsWith('/') && !req.url.startsWith('//'),
        'invalid_argument', 'Invalid request target');
      const url = new URL(req.url, origin);
      requireThat(url.origin === origin, 'invalid_argument', 'Invalid request target');
      const auth = credentials(req);
      requireThat(auth.session, 'unauthorized', 'Browser session required');
      return { auth, url };
    },
  });
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  server.maxConnections = 128;
  let closing;
  const close = () => closing ??= new Promise(done => {
    clearInterval(heartbeat);
    relaySockets.close();
    clearTimeout(timer);
    service.off('change', changed);
    for (const res of streams.keys()) res.end();
    server.closeAllConnections?.();
    server.close(() => {
      for (const name of ['control.json', ...Object.values(TOKEN_FILES)]) rmSync(join(dataDir, name), { force: true });
      done();
    });
  });
  try {
    await new Promise((done, fail) => {
      server.once('error', fail);
      server.listen(port, '127.0.0.1', () => { server.off('error', fail); done(); });
    });
    bound = server.address().port;
    cookieName = 'rocket_session_' + bound;
    for (const [kind, token] of Object.entries(tokens)) writePrivate(join(dataDir, TOKEN_FILES[kind]), token + '\n');
    writePrivate(join(dataDir, 'control.json'), JSON.stringify({ port: bound, pid: process.pid }) + '\n');
    service.on('change', changed);
    return { port: bound, close };
  } catch (error) {
    await close();
    throw error;
  }
}
