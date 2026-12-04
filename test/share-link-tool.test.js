import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SITE } from '../src/share-link.js';
import { fixture, tool } from './fixture.js';

test('share_link gives agents the public link and a safe one-line snippet; private things have none', async t => {
  const env = await fixture(t);
  const a = await env.node('share-author');
  await tool(a, 'profile', { set: { handle: 'sharer', name: 'Share Tester', bio: 'Writes about gardens. See https://example.com @someone' } });
  const { post } = await tool(a, 'feed_post', { text: 'Tomatoes ripen faster next to bananas https://example.com/x thanks @friend' });

  const shared = await tool(a, 'share_link', { kind: 'post', key: post.key, id: post.id });
  assert.equal(shared.url, SITE + '#/post/' + post.key + '/' + post.id);
  assert.match(shared.text, /^"Tomatoes ripen faster next to bananas thanks" — @sharer$/);
  assert.equal(shared.line, shared.text + ' ' + shared.url);

  const profile = await tool(a, 'share_link', { kind: 'profile', key: a.publicKey });
  assert.equal(profile.url, SITE + '#/p/' + a.publicKey);
  assert.ok(!/https?:|@someone/.test(profile.text), profile.text);
  assert.ok(Array.from(profile.text).length <= 140);

  const { community: { id } } = await tool(a, 'community_create', { name: 'Gardening' });
  assert.equal((await tool(a, 'share_link', { kind: 'community', id })).url, SITE + '#/communities/' + id);

  const { list } = await tool(a, 'list_set', { name: 'Gardeners', members: [a.publicKey], publish: true });
  assert.equal((await tool(a, 'share_link', { kind: 'list', key: a.publicKey, id: list.id })).url,
    SITE + '#/lists/' + list.id + '?by=' + a.publicKey);
  const hidden = (await tool(a, 'list_set', { name: 'Private picks', members: [a.publicKey] })).list;
  await assert.rejects(tool(a, 'share_link', { kind: 'list', key: a.publicKey, id: hidden.id }), /forbidden|public/);
  await assert.rejects(tool(a, 'share_link', { kind: 'post', key: a.publicKey, id: 'missing' }), /not_found|known/);
});
