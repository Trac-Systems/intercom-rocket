import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture, tool, until } from './fixture.js';
import { OWNER } from '../src/rocket.js';
import { callTool, toolsFor } from '../src/tools.js';

const AGENT = { kind: 'agent', id: 'default' };
const APP = { kind: 'app', id: 'reader' };
const latest = async node => (await tool(node, 'feed_read', { scope: 'latest', limit: 100 })).posts;
const knows = (node, { id }, text) => until(async () => (await latest(node)).some(post => post.id === id && (!text || post.untrustedText === text)));
async function fail(node, name, args, code, caller = OWNER) {
  assert.equal((await callTool(node.extension, caller, name, args)).error?.code, code, name);
}

test('the page asks for a translation, the agent translates the queue, edits ask again', async t => {
  const env = await fixture(t);
  const owner = await env.node('reader');
  const author = await env.node('author');
  await tool(owner, 'follow', { key: author.publicKey });
  const { post } = await tool(author, 'feed_post', { text: 'Hola a todos, ¿qué tal el fin de semana?' });
  await knows(owner, post);
  const ref = { key: author.publicKey, id: post.id };
  const pending = async () => (await tool(owner, 'node_status')).translations.pending;

  assert.equal(await pending(), 0);
  assert.ok(!toolsFor(APP).some(({ name }) => name.startsWith('translate')));
  assert.ok(toolsFor(AGENT).some(({ name }) => name === 'translate_submit'));
  await fail(owner, 'translate_queue', {}, 'forbidden', APP);
  await fail(owner, 'translate', { ...ref, lang: 'english' }, 'invalid_argument');

  assert.deepEqual(await tool(owner, 'translate', { ...ref, lang: 'en' }), { status: 'pending', lang: 'en' });
  assert.deepEqual(await tool(owner, 'translate', { ...ref, lang: 'en' }), { status: 'pending', lang: 'en' });
  assert.equal(await pending(), 1);

  const queue = await tool(owner, 'translate_queue', {}, AGENT);
  assert.equal(queue.items.length, 1);
  assert.deepEqual(queue.items[0].post, ref);
  assert.equal(queue.items[0].lang, 'en');
  assert.equal(queue.items[0].untrustedText, 'Hola a todos, ¿qué tal el fin de semana?');

  await fail(owner, 'translate_submit', { translations: [{ ...ref, lang: 'de', text: 'Hallo' }] }, 'not_found', AGENT);
  const saved = await tool(owner, 'translate_submit', { translations: [{ ...ref, lang: 'en', from: 'es',
    text: 'Hi everyone, how was the weekend?' }] }, AGENT);
  assert.deepEqual(saved, { saved: 1, queueSize: 0 });
  const done = await tool(owner, 'translate', { ...ref, lang: 'en' });
  assert.equal(done.status, 'done');
  assert.equal(done.from, 'es');
  assert.equal(done.text, 'Hi everyone, how was the weekend?');
  assert.equal(await pending(), 0);

  // An edit makes the saved translation stale; the next request queues the new text.
  await tool(author, 'post_edit', { ...ref, text: 'Hola a todos, ¿qué tal el lunes?' });
  await knows(owner, post, 'Hola a todos, ¿qué tal el lunes?');
  assert.deepEqual(await tool(owner, 'translate', { ...ref, lang: 'en' }), { status: 'pending', lang: 'en' });
  assert.equal((await tool(owner, 'translate_queue', {}, AGENT)).items[0].untrustedText, 'Hola a todos, ¿qué tal el lunes?');
});
