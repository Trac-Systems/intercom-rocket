import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket, WebSocketServer } from 'ws';
import { RelayMedia, VIEW_TIERS, readStreamMap, relayPattern } from './relay-media.js';
import { KEY, MAX_FRAME_BYTES, STREAM_MAP, decodeFrame, isAudio, isLegacy, openFrame, tierOf, trackOf } from './relay-media-wire.js';

const PATH = '/api/v1/relay/ws';
// The page is on this machine. Room for a 1080p key frame of the shared screen next to the cameras.
const PAGE_BUFFER = 2 * 1024 * 1024;
export const MAX_RELAY_SOCKETS = 64;
const CODECS = new Set(['opus', 'vp8', 'h264']);
export function validMediaCaps(caps) {
  return typeof caps?.audio === 'boolean' && typeof caps?.video === 'boolean' && Array.isArray(caps.codecs) &&
    caps.codecs.length <= 8 && caps.codecs.every(codec => CODECS.has(codec));
}
const TOKEN = /^[a-zA-Z0-9_-]{22,128}$/u;
const reject = (socket, code, message) => socket.end('HTTP/1.1 ' + code + ' ' + message +
  '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');

function sendEvent(ws, event) {
  if (ws.readyState !== WebSocket.OPEN) return;
  const text = JSON.stringify(event);
  if (ws.bufferedAmount + Buffer.byteLength(text) <= PAGE_BUFFER) ws.send(text);
  else ws.close(1013, 'Page is too slow');
}

function liveSocket(ws, plane) {
  const waiting = new Set();
  // Shared screens, shared sound and 1080p only for a page that said it plays them.
  let newer = false;
  // The largest picture size this page's computer keeps up with (3 = 1080p); the page lowers it when it falls behind.
  let tier = 3;
  let sized = 0;
  const frame = wire => {
    if (ws.readyState !== WebSocket.OPEN) return;
    const frame = decodeFrame(wire);
    if (!newer && !isLegacy(frame.layer)) return;
    // Another page or a downstream node may still want the larger sizes: this page gets only what it asked for.
    if (tierOf(frame.layer) > tier) return;
    const track = trackOf(frame);
    if (ws.bufferedAmount + wire.length > PAGE_BUFFER) {
      if (!isAudio(frame.layer)) {
        waiting.add(track);
        plane.requestKey();
      }
      return;
    }
    if (waiting.has(track) && !(frame.flags & KEY)) return;
    waiting.delete(track);
    ws.send(wire);
  };
  const event = data => sendEvent(ws, data);
  const status = data => sendEvent(ws, { type: 'level', status: data });
  const keyreq = () => sendEvent(ws, { type: 'level', keyreq: true });
  const ended = () => ws.close(1000, 'Relay ended');
  plane.on('frame', frame);
  plane.on('event', event);
  plane.on('status', status);
  plane.on('keyreq', keyreq);
  plane.on('close', ended);
  ws.once('close', () => {
    plane.off('frame', frame);
    plane.off('event', event);
    plane.off('status', status);
    plane.off('keyreq', keyreq);
    plane.off('close', ended);
    plane.detachViewer(ws);
  });
  let greeted = false;
  ws.on('message', (wire, binary) => {
    if (binary) {
      if (!greeted || !plane.publish(wire)) {
        if (!['host', 'cohost', 'speaker'].includes(plane.room.role(plane.room.me))) ws.close(1008, 'Speaker role required');
      }
      return;
    }
    if (greeted) {
      // Since 0.1.32: { type: 'size', max: 'full' | 'high' | 'low' } when the page's decoder falls behind or recovers.
      let size;
      try { size = wire.length <= 128 ? JSON.parse(wire.toString()) : null; } catch { /* invalid */ }
      if (size?.type !== 'size' || !Object.hasOwn(VIEW_TIERS, size.max)) return ws.close(1008, 'Invalid media message');
      const now = Date.now();
      if (now - sized < 500) return;
      sized = now;
      tier = VIEW_TIERS[size.max];
      plane.viewerSize(ws, tier);
      plane.requestKey();
      return;
    }
    if (wire.length > 1024) return ws.close(1008, 'Invalid media hello');
    let body;
    try { body = JSON.parse(wire.toString()); } catch { /* invalid hello */ }
    if (body?.type !== 'hello' || body.relay !== plane.room.id || !validMediaCaps(body.caps)) return ws.close(1008, 'Invalid media hello');
    greeted = true;
    newer = body.caps.share === true;
    const max = body.caps.max;
    tier = typeof max === 'string' && Object.hasOwn(VIEW_TIERS, max) ? VIEW_TIERS[max] : 3;
    plane.hello(body.caps, ws);
  });
  event(plane.streamEvent());
  status(plane.status());
}

function nextFrame(iterator, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => resolve({ done: true });
    if (signal.aborted) return abort();
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve().then(() => iterator.next()).then(resolve, reject).finally(() => {
      signal.removeEventListener('abort', abort);
    });
  });
}

async function replaySocket(ws, room, relay, fromMs, log) {
  const stop = new AbortController();
  ws.once('close', () => stop.abort());
  ws.on('message', () => ws.close(1008, 'Recording is read-only'));
  const signal = stop.signal;
  const waiting = new Set();
  let first;
  let playAt;
  let slots;
  let sentSlots;
  let lastElapsed = -250;
  let iterator;
  try {
    const recording = await room.recordSource(relay, { signal });
    iterator = (recording[Symbol.asyncIterator] ?? recording[Symbol.iterator]).call(recording);
    for (;;) {
      const { value: encrypted, done } = await nextFrame(iterator, signal);
      if (done || signal.aborted) break;
      const frame = decodeFrame(encrypted);
      if (!frame) throw new Error('Invalid recording frame');
      const wire = room.audience === 'private' ? openFrame(encrypted, frame, epoch => room.mediaKey(epoch)) : encrypted;
      if (!wire) throw new Error('Recording key unavailable');
      first ??= frame.tsMs;
      if (frame.stream === STREAM_MAP) {
        slots = readStreamMap(decodeFrame(wire).payload);
        if (!slots) throw new Error('Invalid recording stream map');
        continue;
      }
      const elapsed = Math.max(0, (frame.tsMs - first) | 0);
      if (elapsed < fromMs) {
        if (!isAudio(frame.layer)) waiting.add(trackOf(frame));
        continue;
      }
      playAt ??= Date.now() - elapsed;
      const wait = elapsed - (Date.now() - playAt);
      if (wait > 0) await delay(wait, undefined, { signal });
      if (ws.readyState !== WebSocket.OPEN) break;
      const track = trackOf(frame);
      if (ws.bufferedAmount + wire.length > PAGE_BUFFER) {
        if (!isAudio(frame.layer)) waiting.add(track);
        continue;
      }
      if (waiting.has(track) && !(frame.flags & KEY)) continue;
      waiting.delete(track);
      if (slots !== sentSlots) {
        sendEvent(ws, { relay, type: 'state', media: { streams: slots } });
        sentSlots = slots;
      }
      ws.send(wire);
      if (elapsed - lastElapsed >= 250) {
        lastElapsed = elapsed;
        sendEvent(ws, { type: 'level', timeMs: elapsed });
      }
    }
    if (!signal.aborted && ws.readyState === WebSocket.OPEN) {
      sendEvent(ws, { relay, type: 'ended' });
      ws.close(1000);
    }
  } catch (error) {
    if (!signal.aborted) {
      log(error);
      sendEvent(ws, { type: 'level', error: { code: 'recording', message: 'Recording unavailable' } });
      ws.close(1011);
    }
  } finally {
    if (iterator?.return) Promise.resolve().then(() => iterator.return()).catch(log);
  }
}

export function installRelaySocket({ server, service, authorize, active }) {
  const upgrade = new WebSocketServer({ noServer: true, clientTracking: false, perMessageDeflate: false, maxPayload: MAX_FRAME_BYTES });
  const sockets = new Map();
  let pending = 0;
  let ownMedia;
  let closing = false;
  const log = service.log ?? (() => {});
  const mediaFor = () => service.relayMedia ?? (ownMedia ??= new RelayMedia({
    relays: service.relays, transport: service.network?.transport, log,
  }));
  const timer = setInterval(() => {
    for (const { ws, auth } of sockets.values()) if (!active(auth)) ws.terminate();
  }, 5000).unref();
  server.on('upgrade', async (req, socket, head) => {
    socket.on('error', () => {});
    if (pending >= MAX_RELAY_SOCKETS) return reject(socket, 503, 'Relay socket capacity reached');
    pending++;
    try {
      const { auth, url } = authorize(req);
      if (req.method !== 'GET' || url.pathname !== PATH) return reject(socket, 404, 'Not Found');
      if (!sockets.has(auth.session) && sockets.size >= MAX_RELAY_SOCKETS) return reject(socket, 503, 'Relay socket capacity reached');
      const relay = url.searchParams.get('replay');
      let accept;
      if (relay !== null) {
        const from = url.searchParams.get('from') ?? '0';
        if (!relayPattern.test(relay) || !/^\d{1,10}$/u.test(from)) return reject(socket, 400, 'Bad Request');
        // G1 owns recording access and old epoch keys, including after leaving a live room.
        const room = await service.relays?.recordRoom?.(relay);
        if (!room?.recordSource) return reject(socket, 404, 'Not Found');
        accept = ws => replaySocket(ws, room, relay, Number(from), log);
      } else {
        const token = url.searchParams.get('token');
        if (!TOKEN.test(token ?? '')) return reject(socket, 401, 'Unauthorized');
        const result = await service.relays?.takeJoinToken?.(token);
        const room = result?.room ?? result;
        if (!room?.on) return reject(socket, 401, 'Unauthorized');
        accept = ws => {
          const plane = mediaFor().enter(room);
          if (!plane) return ws.close(1011, 'Media transport unavailable');
          liveSocket(ws, plane);
        };
      }
      if (closing || socket.destroyed || !active(auth)) return socket.destroy();
      if (!sockets.has(auth.session) && sockets.size >= MAX_RELAY_SOCKETS) return reject(socket, 503, 'Relay socket capacity reached');
      upgrade.handleUpgrade(req, socket, head, ws => {
        ws.on('error', () => {});
        const previous = sockets.get(auth.session);
        previous?.ws.terminate();
        sockets.set(auth.session, { ws, auth });
        ws.once('close', () => {
          if (sockets.get(auth.session)?.ws === ws) sockets.delete(auth.session);
        });
        accept(ws);
      });
    } catch (error) {
      const status = { unauthorized: [401, 'Unauthorized'], forbidden: [403, 'Forbidden'],
        bad_host: [421, 'Misdirected Request'], invalid_argument: [400, 'Bad Request'] }[error.code];
      if (!status) log(new Error('Relay socket upgrade failed'));
      if (!socket.destroyed) reject(socket, ...(status ?? [500, 'Internal Server Error']));
    } finally { pending--; }
  });
  return {
    closeSession(session) {
      const current = sockets.get(session);
      sockets.delete(session);
      current?.ws.terminate();
    },
    close() {
      closing = true;
      clearInterval(timer);
      for (const { ws } of sockets.values()) ws.terminate();
      sockets.clear();
      upgrade.close();
      ownMedia?.close();
    },
  };
}
