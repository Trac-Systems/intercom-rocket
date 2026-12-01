import { randomBytes, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import { readPrivate } from '../packages/social-addon/src/files.js';
import { authFile, proof, TOKEN_FILES } from './server.js';
import { ApiError, digest } from './shared.js';

const credential = (dataDir, kind, id) => kind !== 'agent' || id === 'default'
  ? kind === 'app' ? authFile(dataDir, kind, id) : join(dataDir, TOKEN_FILES[kind])
  : authFile(dataDir, kind, id);

export function client(dataDir, { kind = 'agent', id = kind === 'agent' ? 'default' : kind } = {}) {
  async function send(method, route, body) {
    let base, token;
    try {
      const { port } = JSON.parse(readPrivate(join(dataDir, 'control.json')));
      if (!Number.isInteger(port) || !(port >= 1 && port <= 65535)) throw Error('Invalid Rocket port');
      base = 'http://127.0.0.1:' + port + '/api/v1/';
      token = readPrivate(credential(dataDir, kind, id));
      const nonce = randomBytes(24).toString('base64url');
      const query = new URLSearchParams({ kind, id, nonce });
      const challenge = await fetch(base + 'proof?' + query, { redirect: 'error', signal: AbortSignal.timeout(5000) });
      const reply = (await challenge.json()).data?.proof;
      const expected = proof(digest(token), port, kind, id, nonce);
      if (typeof reply !== 'string' || !/^[a-f0-9]{64}$/u.test(reply) ||
        !timingSafeEqual(Buffer.from(reply, 'hex'), Buffer.from(expected, 'hex'))) throw Error('Local node proof mismatch');
    } catch (cause) {
      const error = new ApiError('unavailable', 'Rocket is offline or this local credential is unavailable');
      error.cause = cause;
      throw error;
    }
    const res = await fetch(base + route, { method, redirect: 'error', signal: AbortSignal.timeout(15000),
      headers: { authorization: 'Bearer ' + token, ...(body !== undefined && { 'content-type': 'application/json' }) },
      ...(body !== undefined && { body: JSON.stringify(body) }) });
    return res.json();
  }
  return async (method, route, body) => {
    const result = await send(method, route, body);
    if (!result.ok) throw new ApiError(result.error?.code, result.error?.message ?? 'Rocket request failed');
    return result.data;
  };
}
