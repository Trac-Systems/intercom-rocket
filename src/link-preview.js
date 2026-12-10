import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { SAXParser } from 'parse5-sax-parser';
import { isLinkCard, isLinkCardMediaSize, LINK_CARD_LIMITS, linkCardUrl } from '../packages/social/src/validate.js';
import { CARD_IMAGE_SOURCE_BYTES } from './card-jpeg.js';
import { CARD_IMAGE_TYPES, cardThumbnail } from './card-thumbnail.js';
import { ApiError } from './shared.js';

export const HTML_LIMIT = 2 * 1024 * 1024; // YouTube watch pages put og:* tags ~860 KB in (1.5 MB pages).
export const IMAGE_LIMIT = CARD_IMAGE_SOURCE_BYTES;
const TIMEOUT = 5000;
const REDIRECTS = 3;
const WINDOW = 60_000;
const CALLER_RATE = 6;
const TOTAL_RATE = 60;
const IN_FLIGHT = 4;
const AGENT = 'LinkPreview/1.0';

const special = new BlockList();
for (const [prefix, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.31.196.0', 24], ['192.52.193.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['192.175.48.0', 24], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 3],
]) special.addSubnet(prefix, bits);
for (const [prefix, bits] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['2620:4f:8000::', 48], ['3fff::', 20],
]) special.addSubnet(prefix, bits, 'ipv6');

// Require global unicast for IPv6. This also excludes IPv4-mapped and translation prefixes.
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
export function publicAddress(address) {
  const family = isIP(address);
  if (family === 4) return !special.check(address);
  return family === 6 && !address.includes('%') && globalV6.check(address, 'ipv6') && !special.check(address, 'ipv6');
}

function abortable(promise, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    Promise.resolve(promise).then(
      result => { signal.removeEventListener('abort', abort); resolve(result); },
      error => { signal.removeEventListener('abort', abort); reject(error); });
  });
}

function requestResource(protocol, options, onResponse) {
  return (protocol === 'https:' ? httpsRequest : httpRequest)(options, onResponse);
}

const htmlTypes = new Set(['text/html', 'application/xhtml+xml']);
const redirectStatus = new Set([301, 302, 303, 307, 308]);
const contentType = (header = '') => header.split(';', 1)[0].trim().toLowerCase();
const videoPath = /\.(?:mp4|m4v|webm|ogv)$/iu;

function readResponse(res, resolve, reject, { types, cap, onType }) {
  res.on('error', reject);
  if (redirectStatus.has(res.statusCode) && res.headers.location) {
    resolve({ redirect: res.headers.location });
    res.destroy();
    return;
  }
  const header = res.headers['content-type'] ?? '';
  const type = contentType(header);
  const encoding = res.headers['content-encoding'];
  const success = res.statusCode >= 200 && res.statusCode < 300;
  if (success) onType?.(type);
  if (!success || !types.has(type) || encoding && encoding.toLowerCase() !== 'identity' || Number(res.headers['content-length']) > cap) {
    reject(new Error('Preview resource refused'));
    res.destroy();
    return;
  }
  const parts = [];
  let length = 0;
  res.on('data', chunk => {
    length += chunk.length;
    if (length > cap) {
      reject(new Error('Preview resource too large'));
      res.destroy();
    } else parts.push(chunk);
  });
  res.on('end', () => resolve({ bytes: Buffer.concat(parts, length), type, header }));
}

async function resource(initial, { signal, checkDeadline, hops, lookup, request, skip, ...responseOptions }) {
  let url = initial;
  for (;;) {
    checkDeadline();
    if (skip?.(url)) throw new Error('Preview resource refused');
    const host = url.hostname.replace(/^\[|\]$/gu, '').replace(/\.$/u, '');
    const addresses = isIP(host) ? [{ address: host }] : await abortable(lookup(host, { all: true }), signal);
    if (!addresses.length || addresses.some(({ address }) => !publicAddress(address))) throw new Error('Preview address refused');
    checkDeadline();

    // Dial the checked literal IP. Preserve the URL host for HTTP routing, SNI and TLS verification.
    const options = {
      // Every address passed the public check; dial IPv4 first because many hosts have no IPv6 route.
      hostname: (addresses.find(({ address }) => isIP(address) === 4) ?? addresses[0]).address, port: url.port || undefined, path: url.pathname + url.search,
      agent: false, signal, maxHeaderSize: 64 * 1024, // YouTube answers with ~20 KB of headers.
      // Offer ALPN like browsers do: some CDNs (Giphy's Fastly) answer 403 to TLS clients that offer none.
      ...(url.protocol === 'https:' && { servername: isIP(host) ? '' : host, rejectUnauthorized: true, ALPNProtocols: ['http/1.1'] }),
      headers: { Host: url.host, 'User-Agent': AGENT, Accept: [...responseOptions.types].join(', '), 'Accept-Encoding': 'identity' },
    };
    const response = await new Promise((resolve, reject) => {
      const req = request(url.protocol, options, res => readResponse(res, resolve, reject, responseOptions));
      req.on('error', reject);
      req.end();
    });
    if (!response.redirect) return { ...response, url };
    if (!hops.left) throw new Error('Too many preview redirects');
    hops.left--;
    url = linkCardUrl(new URL(response.redirect, url).href);
    if (!url) throw new Error('Preview redirect refused');
  }
}

const selectedMeta = new Set([
  'og:title', 'og:description', 'og:site_name', 'og:image', 'og:image:url', 'og:image:secure_url',
  'twitter:title', 'twitter:description', 'twitter:site', 'twitter:image', 'twitter:image:src', 'description',
  'twitter:player:stream', 'twitter:player:stream:content_type', 'twitter:player:stream:content-type',
  'twitter:player:width', 'twitter:player:height',
]);

function metaUrl(value, page) {
  if (!value || value.length > LINK_CARD_LIMITS.url || /[\s\\]/u.test(value)) return null;
  try { return linkCardUrl(new URL(value, page).href); } catch { return null; }
}

const RENDITION_LIMITS = { image: 32, video: 16 };

function collectRendition(renditions, current, name, value) {
  const match = /^og:(image|video)(?::(url|secure_url|type|width|height))?$/u.exec(name ?? '');
  if (!match) return;
  const [, kind, field = 'url'] = match;
  const list = renditions[kind];
  const last = current[kind];
  if (field === 'url' && last?.url !== value ||
      field === 'secure_url' && (!last || last.secure_url && last.secure_url !== value)) {
    current[kind] = list.length < RENDITION_LIMITS[kind] ? { [field]: value } : null;
    if (current[kind]) list.push(current[kind]);
  } else if (last) last[field] ??= value;
}

function mediaFields(url, type, rendition) {
  const media = { url: url.href, type };
  for (const field of ['width', 'height']) {
    const raw = rendition[field];
    if (raw && /^\d+$/u.test(raw) && isLinkCardMediaSize(Number(raw))) media[field] = Number(raw);
  }
  return media;
}

const OG_GIF_PRIORITY = 3;
function bestMedia(renditions, meta, page) {
  const twitter = { url: meta.get('twitter:player:stream'),
    type: meta.get('twitter:player:stream:content_type') ?? meta.get('twitter:player:stream:content-type'),
    width: meta.get('twitter:player:width'), height: meta.get('twitter:player:height') };
  let best;
  for (const [kind, list] of Object.entries({ ...renditions, twitter: [twitter] })) {
    for (const rendition of list) {
      const declared = contentType(rendition.type);
      const generic = !declared || declared === 'application/octet-stream';
      for (const value of [rendition.secure_url, rendition.url]) {
        const url = metaUrl(value, page);
        if (url?.protocol !== 'https:') continue;
        const gif = declared === 'image/gif' || generic && kind !== 'image' && /\.gif$/iu.test(url.pathname);
        const mp4 = ['video/mp4', 'application/mp4'].includes(declared) || generic && /\.(?:mp4|m4v)$/iu.test(url.pathname);
        const video = mp4 || /^video\/[a-z0-9][a-z0-9.+-]*$/u.test(declared) || generic &&
          (videoPath.test(url.pathname) || kind === 'twitter' && !/\.[^/.]+$/u.test(url.pathname));
        if (!gif && (kind === 'image' || !video)) continue;
        // Prefer OG MP4, OG GIF, then Twitter MP4/GIF over other direct video formats.
        const priority = kind === 'twitter' ? (mp4 || gif ? 2 : 1) : mp4 ? 4 : gif ? OG_GIF_PRIORITY : 1;
        if (!best || priority > best.priority) best = { priority, media: mediaFields(url, gif ? 'gif' : 'video', rendition) };
      }
    }
  }
  return best;
}

function cleanText(text, max) {
  const clean = text.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069\s]+/gu, ' ').trim().toWellFormed();
  return [...clean].slice(0, max).join('').trimEnd();
}

function thumbnailCandidates(meta, renditions, page) {
  const candidates = new Map();
  const add = (value, rendition) => {
    const url = metaUrl(value, page);
    if (url && !candidates.has(url.href)) candidates.set(url.href, { url, rendition });
  };
  for (const key of ['og:image', 'og:image:url', 'og:image:secure_url']) {
    const value = meta.get(key);
    const field = key === 'og:image:secure_url' ? 'secure_url' : 'url';
    if (value) add(value, renditions.find(rendition => rendition[field] === value));
  }
  for (const rendition of renditions) {
    add(rendition.url, rendition);
    add(rendition.secure_url, rendition);
  }
  for (const key of ['twitter:image', 'twitter:image:src']) add(meta.get(key));
  return [...candidates.values()];
}

export function parsePreview(html, page, original = page) {
  const parser = new SAXParser();
  const meta = new Map();
  const renditions = { video: [], image: [] };
  const current = { video: null, image: null };
  let title = '', inTitle = false, inTemplate = 0;
  parser.on('startTag', ({ tagName, attrs }) => {
    if (tagName === 'template') inTemplate++;
    if (inTemplate) return;
    if (tagName === 'title' && !title) inTitle = true;
    if (tagName !== 'meta') return;
    const attr = Object.fromEntries(attrs.map(({ name, value }) => [name, value]));
    const name = (attr.property ?? attr.name)?.trim().toLowerCase();
    const value = attr.content?.trim();
    if (!value) return;
    if (selectedMeta.has(name) && !meta.has(name)) meta.set(name, value);
    collectRendition(renditions, current, name, value);
  });
  parser.on('endTag', ({ tagName }) => {
    if (tagName === 'title') inTitle = false;
    if (tagName === 'template' && inTemplate) inTemplate--;
  });
  parser.on('text', ({ text }) => { if (inTitle && !inTemplate) title += text; });
  parser.end(html);

  const firstText = (limit, keys, fallback = '') => [...keys.map(key => meta.get(key) ?? ''), fallback]
    .map(text => cleanText(text, limit)).find(Boolean);
  const fields = LINK_CARD_LIMITS;
  const heading = firstText(fields.title, ['og:title', 'twitter:title'], title);
  const description = firstText(fields.description, ['og:description', 'twitter:description', 'description']);
  const site = firstText(fields.site, ['og:site_name', 'twitter:site']);
  const images = thumbnailCandidates(meta, renditions.image, page);
  const image = images[0]?.url;
  const media = bestMedia(renditions, meta, page);
  if (!heading && !description && !site && !image && !media) return null;
  const card = { url: original.href, title: heading ?? cleanText(page.hostname, fields.title),
    description: description ?? '', site: site ?? cleanText(page.hostname, fields.site), ...(media && { media: media.media }) };
  return isLinkCard(card) ? { card, image, images, mediaPriority: media?.priority ?? 0 } : null;
}

function decode(bytes, header) {
  const charset = /(?:^|;)\s*charset\s*=\s*["']?([^\s;"']+)/iu.exec(header)?.[1];
  try { return new TextDecoder(charset).decode(bytes); } catch { return new TextDecoder().decode(bytes); }
}

export class LinkPreviews {
  #callers = new Map();
  #window;
  #total;
  #active = new Set();
  #closed = false;

  constructor({ lookup = dnsLookup, request = requestResource, timeoutMs = TIMEOUT } = {}) {
    Object.assign(this, { lookup, request, timeoutMs });
  }

  close() {
    this.#closed = true;
    for (const controller of this.#active) controller.abort();
  }

  async fetch(value, caller) {
    const url = linkCardUrl(value);
    if (!url) throw new ApiError('invalid_argument', 'Link previews need an HTTP or HTTPS URL without credentials');
    if (this.#closed) return null;
    const window = Math.floor(performance.now() / WINDOW);
    if (this.#window !== window) {
      this.#window = window;
      this.#callers.clear();
      this.#total = 0;
    }
    const used = this.#callers.get(caller) ?? 0;
    if (used >= CALLER_RATE || this.#total >= TOTAL_RATE || this.#active.size >= IN_FLIGHT) {
      throw new ApiError('rate_limited', 'Link preview limit reached');
    }
    this.#callers.set(caller, used + 1);
    this.#total++;
    const controller = new AbortController();
    const signal = controller.signal;
    this.#active.add(controller);
    const deadline = performance.now() + this.timeoutMs;
    const checkDeadline = () => {
      if (performance.now() >= deadline) controller.abort();
      signal.throwIfAborted();
    };
    const timer = setTimeout(() => controller.abort(), this.timeoutMs).unref();
    const options = { signal, checkDeadline, hops: { left: REDIRECTS }, lookup: this.lookup, request: this.request };
    try {
      const page = await resource(url, { ...options, types: htmlTypes, cap: HTML_LIMIT });
      checkDeadline();
      const parsed = parsePreview(decode(page.bytes, page.header), page.url, url);
      checkDeadline();
      if (!parsed) return null;
      let image;
      let media = parsed.card.media;
      let attempts = 0;
      for (const { url: source, rendition } of parsed.images) {
        if (signal.aborted || attempts >= 3) break;
        if (/\.webp$/iu.test(source.pathname) || contentType(rendition?.type) === 'image/webp') continue;
        // A fallback never downloads the playback animation itself just for a still.
        if (attempts && media && source.href.split('#', 1)[0] === media.url.split('#', 1)[0]) continue;
        attempts++;
        let webp = false;
        try {
          const video = media?.type === 'video' && media.url.split('#', 1)[0];
          const canUseGif = rendition && source.protocol === 'https:' && parsed.mediaPriority < OG_GIF_PRIORITY;
          const imageData = await resource(source, { ...options, types: CARD_IMAGE_TYPES, cap: IMAGE_LIMIT,
            skip: candidate => {
              webp = /\.webp$/iu.test(candidate.pathname);
              return webp || videoPath.test(candidate.pathname) || candidate.href.split('#', 1)[0] === video;
            },
            onType: type => {
              webp = type === 'image/webp';
              if (canUseGif && type === 'image/gif') media = mediaFields(source, 'gif', rendition);
            },
          });
          checkDeadline();
          image = await abortable(cardThumbnail(imageData.bytes, imageData.type, signal), signal);
        } catch { /* The HTML card remains usable when its thumbnail fails. */ }
        // Try the next rendition (e.g. Giphy's static giphy_s.gif) when this one was WebP or did not decode.
        if (image) break;
      }
      return this.#closed ? null : { card: { ...parsed.card, ...(media && { media }), ...(image && { image: image.hash }) }, image };
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      this.#active.delete(controller);
    }
  }
}
