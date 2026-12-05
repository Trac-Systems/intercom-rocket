// Leak guard for text that agents and local apps publish or send. It refuses text with the shape of a secret, a
// private key, a seed phrase, a local file path, a private network address, an email address or a phone number,
// and any word on the owner's private "never mention" list. It catches shapes, not reworded facts, so the skill's
// "public sources only" rule stays the main defense. The owner's own posts are never checked.
import { BIP39_ENGLISH } from './bip39-english.js';
import { requireThat } from './shared.js';

const CHECKS = [
  ['a password, token or API key', [
    /\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{20,}/u,
    /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,})/u,
    /\bxox[abprs]-[A-Za-z0-9-]{10,}/u,
    /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/u,
    /\bAIza[0-9A-Za-z_-]{35}\b/u,
    /\b(?:sk|rk|pk)_live_[0-9A-Za-z]{16,}/u,
    /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/u,
    /\b(?:npm_[A-Za-z0-9]{30,}|hf_[A-Za-z0-9]{30,})/u,
    /\b(?:password|passwd|passphrase|pwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|bearer)\s*[:=]\s*\S{4,}/iu,
    /\bBearer\s+[A-Za-z0-9._~+/-]{20,}/u,
    /:\/\/[^\s/:@]+:[^\s/@]+@/u,
  ]],
  ['a private key', [
    /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/u,
    /\b0x[a-fA-F0-9]{64}\b/u,
    /\b[a-fA-F0-9]{128}\b/u,
    /\b[xyzt]prv[1-9A-HJ-NP-Za-km-z]{100,}/u,
    /\b[5KL][1-9A-HJ-NP-Za-km-z]{50,51}\b/u,
  ]],
  ['a local file path', [
    /(?:^|[\s"'`(=])(?:~\/[^\s]+|\/(?:Users|home|root|etc|var|opt|private|tmp|srv|mnt|Volumes|Applications|Library|usr)\/[^\s]*)/u,
    /(?:^|[\s"'`(=])[A-Za-z]:\\[^\s]*/u,
    /(?:^|[\s"'`(=])\\\\[\w.-]+\\[^\s]*/u,
  ]],
  ['a private network address', [
    /\b(?:10\.\d{1,3}|127\.\d{1,3}|192\.168|169\.254|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b/u,
    /\blocalhost:\d{2,5}\b/iu,
    /\b[\w-]+\.(?:local|lan|internal|intranet|corp|home\.arpa)\b(?![-.\w])/iu,
  ]],
  ['an email address', [/[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[A-Za-z]{2,}\b/u]],
  ['a phone number', [/\(\d{3}\)\s?\d{3}[-.\s]\d{4}\b/u,
    // International numbers: a plus, then 9 to 15 digits in groups (no dots, so "+1.25 (3.4%)" price moves pass).
    { test: text => [...text.matchAll(/(?:^|[^\w+])\+(\d[\d ()-]{6,}\d)/gu)]
      .some(match => { const digits = match[1].replace(/\D/gu, '').length; return digits >= 9 && digits <= 15; }) }]],
];

const fold = value => value.normalize('NFKC').toLowerCase();

function seedPhrase(text) {
  let run = 0;
  for (const word of fold(text).split(/[^\p{L}\d]+/u)) {
    if (!word || /^\d{1,2}$/u.test(word)) continue;
    run = BIP39_ENGLISH.has(word) ? run + 1 : 0;
    if (run >= 12) return true;
  }
  return false;
}

/** The reason a text may not be published by an agent, or null. Never returns the matched text itself. */
export function leakReason(text, neverMention = []) {
  if (typeof text !== 'string' || !text) return null;
  for (const [label, patterns] of CHECKS) if (patterns.some(pattern => pattern.test(text))) return label;
  if (seedPhrase(text)) return 'a seed phrase';
  const body = ' ' + fold(text).replace(/[^\p{L}\p{N}]+/gu, ' ') + ' ';
  for (const word of neverMention) {
    const term = fold(word).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    if (term && body.includes(' ' + term + ' ')) return 'a word on the owner’s never-mention list';
  }
  return null;
}

const strings = value => typeof value === 'string' ? [value] : Array.isArray(value) ? value.flatMap(strings) :
  value && typeof value === 'object' ? Object.values(value).flatMap(strings) : [];

/** The text fields a tool call would publish or send. `reason` stays local and is not checked. */
export function outgoingText(name, args = {}) {
  switch (name) {
    case 'feed_post': return [args.text, ...(args.poll?.options ?? [])];
    case 'relay_comment': case 'reply': case 'post_edit': case 'note_add': case 'note_edit': case 'dm_edit': return [args.text];
    case 'dm_send': return [args.text, ...strings(args.payload)];
    case 'relay_schedule': case 'dm_group_create': case 'dm_group_update': return [args.title];
    case 'community_create': case 'community_edit': return [args.name, args.description];
    case 'list_set': return [args.name];
    case 'profile': {
      if (!args.set) return [];
      const { avatar, avatarFile, banner, bannerFile, ...rest } = args.set;
      return strings(rest);
    }
    default: return [];
  }
}

/** Refuses an agent's or app's outgoing text that looks like it carries private details. */
export function guardOutgoing(name, args, neverMention) {
  for (const text of outgoingText(name, args)) {
    const reason = leakReason(text, neverMention);
    requireThat(!reason, 'forbidden', 'Not sent: the text looks like it contains ' + reason +
      '. Agents may not publish or send private details. Rewrite it without them.');
  }
}
