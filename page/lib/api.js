// Rocket API client (docs/API.md). Same origin; the session cookie comes from exchanging the
// single-use dashboard ticket that `rocket open` / AgentHub put in the URL fragment.
// Works in Node for tests (inject fetch / EventSource / location / history).

export class ApiError extends Error {
  /** @param {number} status @param {string} code @param {string} message */
  constructor(status, code, message) { super(message || code); this.name = 'ApiError'; this.status = status; this.code = code; }
}

/** Read `ticket` from a fragment like `#ticket=abc` or `#/route&ticket=abc`. */
export function ticketFrom(hash) {
  const m = /(?:^#|[&?#])ticket=([^&]+)/.exec(hash || '');
  if (!m) return null;
  try { return decodeURIComponent(m[1]); } catch { return null; }
}

/** The fragment without the ticket part (keeps a route if one was given). */
export function stripTicket(hash) {
  const out = (hash || '').replace(/[&?]?ticket=[^&]*/, '').replace(/^#&/, '#');
  return out === '#' ? '' : out;
}

/**
 * @param {{ fetch?: typeof fetch, base?: string, EventSource?: any, timeoutMs?: number }} [opts]
 */
export function createApi(opts = {}) {
  const base = opts.base ?? 'api/v1';
  const doFetch = opts.fetch ?? globalThis.fetch?.bind(globalThis);
  const timeoutMs = opts.timeoutMs ?? 15000;

  async function http(method, path, body) {
    const ctl = typeof AbortController === 'function' ? new AbortController() : null;
    const t = setTimeout(() => ctl?.abort(), timeoutMs);
    let r;
    try {
      r = await doFetch(base + path, {
        method,
        credentials: 'same-origin',
        signal: ctl?.signal,
        headers: body === undefined ? { accept: 'application/json' } : { accept: 'application/json', 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (e) {
      throw new ApiError(0, 'unreachable', e?.name === 'AbortError' ? 'Timed out' : 'Node not reachable');
    } finally { clearTimeout(t); }
    let json = null;
    try { json = await r.json(); } catch { /* not json */ }
    if (!r.ok || !json || json.ok === false) {
      const err = json?.error || {};
      throw new ApiError(r.status, err.code || (r.status === 401 ? 'unauthorized' : 'internal'), err.message || r.statusText || 'Request failed');
    }
    return json.data;
  }

  /** Exchange a dashboard ticket for a session cookie. */
  const session = (ticket) => http('POST', '/session', { ticket });
  const endSession = () => http('POST', '/session/end', {});
  const status = () => http('GET', '/status');
  /** Call a tool: POST /tools/<op> with one JSON argument object. */
  const tool = (op, args = {}) => http('POST', '/tools/' + encodeURIComponent(op), args);

  /**
   * Live invalidation stream. `on(areas)` gets the changed areas, or ['*'] on reset/reconnect.
   * @param {(areas: string[]) => void} on @param {(up: boolean) => void} [onState]
   */
  function events(on, onState) {
    const ES = opts.EventSource ?? globalThis.EventSource;
    if (!ES) return () => {};
    const es = new ES(base + '/events', { withCredentials: true });
    // The server sends `reset` on every (re)connect. The first one is the baseline for views that just loaded;
    // later ones (reconnect, server restart) mean changes may have been missed, so everything refetches.
    let seen = false;
    es.addEventListener('change', (ev) => {
      seen = true;
      try { const d = JSON.parse(ev.data); on(Array.isArray(d.areas) ? d.areas : ['*']); } catch { /* malformed */ }
    });
    es.addEventListener('reset', () => { if (seen) on(['*']); seen = true; });
    es.onopen = () => onState?.(true);
    es.onerror = () => onState?.(false);
    return () => es.close();
  }

  const avatarUrl = (hash) => (hash && /^[0-9a-f]{64}$/.test(hash) ? base + '/avatars/' + hash : null);
  /** Profile banner by hash (served once the node has banner support, see lib/banner.js). */
  const bannerUrl = (hash) => (hash && /^[0-9a-f]{64}$/.test(hash) ? base + '/banners/' + hash : null);
  /** Link-card picture by hash (`Post.card.image`). */
  const cardUrl = (hash) => (hash && /^[0-9a-f]{64}$/.test(hash) ? base + '/cards/' + hash : null);
  /** Tool names and argument schemas (GET /tools). */
  const tools = () => http('GET', '/tools');

  return { session, endSession, status, tool, tools, events, avatarUrl, bannerUrl, cardUrl };
}
