// Post translation for people: which posts get "Translate post", and who translates them.
// The browser's on-device translator when it has one (nothing leaves the computer), otherwise the owner's agent
// through the `translate` tool (src/translations.js). Pure helpers work in Node for tests.

import { LRU } from './bounded.js';

export const userLang = (nav = globalThis.navigator) => String(nav?.languages?.[0] || nav?.language || 'en');
export const baseLang = (lang) => String(lang || '').toLowerCase().split('-')[0];

const SCRIPTS = [
  ['Kana', /[\p{Script=Hiragana}\p{Script=Katakana}]/u], ['Han', /\p{Script=Han}/u], ['Hangul', /\p{Script=Hangul}/u],
  ['Cyrillic', /\p{Script=Cyrillic}/u], ['Greek', /\p{Script=Greek}/u], ['Arabic', /\p{Script=Arabic}/u],
  ['Hebrew', /\p{Script=Hebrew}/u], ['Devanagari', /\p{Script=Devanagari}/u], ['Thai', /\p{Script=Thai}/u],
  ['Latin', /\p{Script=Latin}/u],
];
const LANG_SCRIPTS = {
  ru: ['Cyrillic'], uk: ['Cyrillic'], bg: ['Cyrillic'], sr: ['Cyrillic', 'Latin'], be: ['Cyrillic'], kk: ['Cyrillic'],
  el: ['Greek'], ar: ['Arabic'], fa: ['Arabic'], ur: ['Arabic'], he: ['Hebrew'], zh: ['Han'], ja: ['Kana', 'Han'],
  ko: ['Hangul', 'Han'], hi: ['Devanagari'], mr: ['Devanagari'], ne: ['Devanagari'], th: ['Thai'],
};
// Common words of languages written in Latin script; enough to tell a post's language from a sentence.
const WORDS = {
  en: 'the and is are you to of in for that this with it was have not but what on be my just',
  es: 'el la los las que y es en de por para con una un no lo pero muy qué cómo está son del',
  pt: 'o os as que e é em de para com uma um não mas muito você está são do da no na',
  fr: 'le la les et est des une un que pour pas dans avec ce qui sur je vous mais très',
  de: 'der die das und ist nicht ich du wir ein eine mit für auf auch aber sehr zu den dem',
  it: 'il lo la gli le che e è di per con una un non ma molto sono del della questo',
  nl: 'de het een en is van niet ik je wij met voor op ook maar zeer dat zijn',
  tr: 've bir bu da de için ne çok ile mi değil ama gibi daha var ben sen',
  id: 'dan yang di ini itu tidak dengan untuk ada saya kamu aku juga dari akan',
  pl: 'i w nie na że to jest się z do jak ale co tak już jestem',
};
const LISTS = Object.fromEntries(Object.entries(WORDS).map(([l, w]) => [l, new Set(w.split(' '))]));

/** The text without links, @handles, #tags, $tickers and numbers: what is left is the language. */
export const words = (text) => String(text || '').replace(/https?:\/\/\S+/gu, ' ').replace(/[@#$][\p{L}\p{N}_]+/gu, ' ')
  .toLowerCase().match(/\p{L}+/gu) || [];

/** The script most letters are written in, or null for too little text. */
export function scriptOf(text) {
  const counts = new Map();
  for (const w of words(text)) for (const ch of w) {
    const s = SCRIPTS.find(([, re]) => re.test(ch))?.[0];
    if (s) counts.set(s, (counts.get(s) || 0) + 1);
  }
  if ((counts.get('Kana') || 0) > 0 && counts.has('Han')) counts.set('Kana', counts.get('Kana') + counts.get('Han'));
  const top = [...counts].sort((a, b) => b[1] - a[1])[0];
  return top && top[1] >= 4 ? top[0] : null;
}

/** A guess without a browser detector: a language code, 'other' (some unlisted language), or null (too short to tell). */
export function guessLang(text) {
  const script = scriptOf(text);
  if (!script) return null;
  if (script !== 'Latin') return 'script:' + script;
  const ws = words(text);
  if (ws.length < 4) return null;
  const hits = Object.entries(LISTS).map(([l, set]) => [l, ws.filter((w) => set.has(w)).length]).sort((a, b) => b[1] - a[1]);
  const [[lang, n], [, second]] = hits;
  return n >= 2 && n > second ? lang : null;
}

/** True when a guess differs from the reader's language, false when it matches, null when unsure. */
export function differs(guess, lang) {
  if (!guess) return null;
  const base = baseLang(lang);
  if (guess.startsWith('script:')) return !(LANG_SCRIPTS[base] || ['Latin']).includes(guess.slice(7)) ? true
    : (LANG_SCRIPTS[base] ? false : null);
  return guess !== base;
}

// Browser AI APIs can stay silent (a model that never finishes downloading, a blocked frame): never wait forever.
const within = (p, ms) => Promise.race([p, new Promise((res) => setTimeout(() => res(null), ms))]);

let detector;
// Only a detector that is already on this computer; the word and script guess covers the rest.
const detectorFor = () => (detector ??= (async () => {
  const D = globalThis.LanguageDetector;
  if (!D) return null;
  try { return (await within(D.availability(), 2000)) === 'available' ? await within(D.create(), 3000) : null; } catch { return null; }
})());
const seen = new Map();

/** The post's language: the browser detector when it has one and is sure, otherwise the word and script guess. */
export async function detectLang(text) {
  if (seen.has(text)) return seen.get(text);
  let lang = guessLang(text);
  const d = words(text).length >= 3 ? await detectorFor() : null;
  if (d) {
    try {
      const [top] = (await within(d.detect(text), 2000)) || [];
      if (top && top.confidence >= 0.7 && top.detectedLanguage !== 'und') lang = baseLang(top.detectedLanguage);
    } catch { /* keep the guess */ }
  }
  if (seen.size > 500) seen.delete(seen.keys().next().value);
  seen.set(text, lang);
  return lang;
}

// Bounded: translators for the last TRANSLATORS_MAX language pairs; an evicted one is released.
const TRANSLATORS_MAX = 16;
const translators = new LRU(TRANSLATORS_MAX, { onEvict: (made) => { Promise.resolve(made).then((t) => t?.destroy?.(), () => {}); } });
/**
 * Translate on this computer, or null when the browser cannot (no translator, unknown source, pair unavailable, or no
 * answer in time). A first use may download the language pair; that keeps going for the next post if it takes longer.
 */
export async function translateHere(text, from, to) {
  const T = globalThis.Translator;
  if (!T || !from || from.startsWith('script:')) return null;
  const sourceLanguage = from, targetLanguage = baseLang(to);
  if (sourceLanguage === targetLanguage) return null;
  const pair = sourceLanguage + '>' + targetLanguage;
  try {
    if (!translators.has(pair)) {
      const state = await within(T.availability({ sourceLanguage, targetLanguage }), 3000);
      if (!state || state === 'unavailable') return null;
      const made = T.create({ sourceLanguage, targetLanguage });
      made.catch(() => translators.delete(pair));
      translators.set(pair, made);
    }
    const t = await within(translators.get(pair), 20000);
    return t ? await within(t.translate(text), 10000) : null;
  } catch { translators.delete(pair); return null; }
}

const NAMES = typeof Intl?.DisplayNames === 'function' ? new Intl.DisplayNames(['en'], { type: 'language' }) : null;
/** "Spanish" for es; null for unknown codes. */
export const langName = (code) => { try { return code && !code.startsWith('script:') ? NAMES?.of(code) ?? null : null; } catch { return null; } };
