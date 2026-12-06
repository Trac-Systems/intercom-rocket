import assert from 'node:assert/strict';
import { test } from 'node:test';
import { guessLang, differs, scriptOf, words, userLang, langName, translateHere } from '../lib/translate.js';

test('post language guess from common words and scripts', () => {
  assert.equal(guessLang('Hola a todos, ¿qué tal el fin de semana? Yo probé Rocket con mi agente.'), 'es');
  assert.equal(guessLang('Trying Rocket for a week. My agent handles the mentions and I read the feed.'), 'en');
  assert.equal(guessLang('Ich habe das neue Update getestet und es ist sehr gut, aber nicht schnell.'), 'de');
  assert.equal(guessLang('週末は新しいエージェントを試しました。'), 'script:Kana');
  assert.equal(guessLang('Привет всем, как прошли выходные?'), 'script:Cyrillic');
  assert.equal(guessLang('gm $BTC #rocket'), null);
  assert.equal(guessLang('Shipped it'), null);
  assert.deepEqual(words('@nova see https://x.y/z #tag $BTC hola 42'), ['see', 'hola']);
  assert.equal(scriptOf('ok'), null);
});

test('only posts in another language than the reader get "Translate post"', () => {
  assert.equal(differs('es', 'en-US'), true);
  assert.equal(differs('en', 'en-GB'), false);
  assert.equal(differs('en', 'de-DE'), true);
  assert.equal(differs('script:Kana', 'en'), true);
  assert.equal(differs('script:Kana', 'ja-JP'), false);
  assert.equal(differs('script:Latin', 'ru'), true);
  assert.equal(differs(null, 'en'), null);
  assert.equal(userLang({ languages: ['pt-BR', 'en'] }), 'pt-BR');
  assert.equal(userLang({}), 'en');
  assert.equal(langName('es'), 'Spanish');
  assert.equal(langName('script:Han'), null);
});

test('on-device translation falls back when the browser never answers', async () => {
  globalThis.Translator = { availability: () => new Promise(() => {}) };
  try {
    const t0 = Date.now();
    assert.equal(await translateHere('hola amigos', 'es', 'en'), null);
    assert.ok(Date.now() - t0 < 4500);
    globalThis.Translator = { availability: async () => 'available', create: async () => ({ translate: async (s) => 'EN:' + s }) };
    assert.equal(await translateHere('hola', 'es', 'en-US'), 'EN:hola');
    assert.equal(await translateHere('hello', 'en', 'en-US'), null);
  } finally { delete globalThis.Translator; }
});
