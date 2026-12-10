import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture, tool } from './fixture.js';

// Owner 12-10: no unbounded lists. The communities answer is capped by limit and says when more exist; the Where
// picker searches joined communities by name and loads its chips by id.
test('communities: capped with more, joined filter, name search (wildcards literal), ids', async t => {
  const env = await fixture(t);
  const a = await env.node('founder');
  const ids = [];
  for (const name of ['Alpha club', 'Beta club', 'Gamma 100%', 'Delta_x']) ids.push((await tool(a, 'community_create', { name })).community.id);
  const capped = await tool(a, 'communities', { limit: 2 });
  assert.equal(capped.items.length, 2);
  assert.equal(capped.more, true);
  assert.equal((await tool(a, 'communities', { limit: 10 })).more, false);
  assert.deepEqual((await tool(a, 'communities', { joined: true, query: 'club' })).items.map(c => c.untrustedName).sort(), ['Alpha club', 'Beta club']);
  assert.deepEqual((await tool(a, 'communities', { query: '%' })).items.map(c => c.untrustedName), ['Gamma 100%']);
  assert.deepEqual((await tool(a, 'communities', { query: '_' })).items.map(c => c.untrustedName), ['Delta_x']);
  assert.deepEqual((await tool(a, 'communities', { ids: [ids[1]] })).items.map(c => c.id), [ids[1]]);
  assert.equal((await tool(a, 'communities', { ids: [] })).items.length, 0);
  await assert.rejects(tool(a, 'communities', { ids: Array(21).fill(ids[0]) }));
  await assert.rejects(tool(a, 'communities', { limit: 101 }));
});
