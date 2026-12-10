import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture, tool, until } from './fixture.js';
import { callTool } from '../src/tools.js';

const AGENT = { kind: 'agent', id: 'default' };

test('an agent limited to communities can post, reply and like only there', async t => {
  const env = await fixture(t);
  const node = await env.node('owner');
  const as = (name, args) => callTool(node.extension, AGENT, name, args);
  const allowed = (await tool(node, 'community_create', { name: 'Kempt', description: 'finds' })).community;
  const other = (await tool(node, 'community_create', { name: 'Elsewhere' })).community;
  await tool(node, 'owner_settings', { set: { agents: { default: { posting: true, replies: true, postsPerHour: 50, communities: [allowed.id] } } } });

  assert.equal((await as('feed_post', { text: 'main feed spam' })).error.code, 'forbidden');
  assert.match((await tool(node, 'feed_post', { text: 'npm:evil@1.0.0', community: allowed.id }).catch(e => e)).message, /Only http\(s\) links/);
  assert.equal((await as('feed_post', { text: 'wrong community', community: other.id })).error.code, 'forbidden');
  const posted = await as('feed_post', { text: '#kempt npm/evil@1.0.0 malicious', community: allowed.id });
  assert.equal(posted.ok, true, JSON.stringify(posted.error));
  const ref = posted.data.post;
  await until(() => tool(node, 'feed_read', { scope: 'community', id: allowed.id }).then(r => r.posts.some(p => p.id === ref.id)));
  assert.equal((await as('reply', { ...ref, text: 'confirmed, see advisory' })).ok, true);
  assert.equal((await as('like', ref)).ok, true);

  // A post outside the allowed communities (the owner's main feed) cannot be replied to or liked.
  const outside = (await tool(node, 'feed_post', { text: 'owner post' })).post;
  assert.equal((await as('reply', { ...outside, text: 'nope' })).error.code, 'forbidden');
  assert.equal((await as('like', outside)).error.code, 'forbidden');

  // Without the list the old behaviour stays.
  await tool(node, 'owner_settings', { set: { agents: { default: { communities: [] } } } });
  assert.equal((await as('feed_post', { text: 'main feed allowed again' })).ok, true);
});
