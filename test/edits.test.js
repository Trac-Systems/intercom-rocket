import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture, tool, until, wallet } from './fixture.js';
import { OWNER } from '../src/rocket.js';
import { callTool } from '../src/tools.js';

async function error(node, name, args, code) {
  const result = await callTool(node.extension, OWNER, name, args);
  assert.equal(result.error?.code, code, name);
}

test('one-hour post edits replicate with the existing signed shape', async t => {
  const start = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const env = await fixture(t);
  const a = await env.node('post-author');
  const b = await env.node('post-reader');
  const { post } = await tool(a, 'feed_post', { text: 'Original bulletin about tonight’s weather' });
  const latest = async () => (await tool(b, 'feed_read', { scope: 'latest' })).posts.find(row => row.id === post.id);
  await until(latest);
  await error(b, 'post_edit', { ...post, text: 'Other author' }, 'forbidden');
  await error(a, 'post_edit', { ...post, text: 'a'.repeat(501) }, 'invalid_argument');
  t.mock.timers.setTime(start + 60 * 60_000);
  await tool(a, 'post_edit', { ...post, text: 'Forecast updated for tonight' });
  await until(async () => (await latest())?.untrustedText === 'Forecast updated for tonight');
  const { envelope } = a.store.reader.prepare(`SELECT envelope FROM rocket_extensions
    WHERE json_extract(envelope,'$.message.kind')='edit' LIMIT 1`).get();
  assert.deepEqual(Object.keys(JSON.parse(envelope).message).sort(), ['id', 'kind', 'originalAt', 't', 'text', 'v']);
  t.mock.timers.setTime(start + 60 * 60_000 + 1);
  await error(a, 'post_edit', { ...post, text: 'Too late' }, 'conflict');
});

test('authors can edit and delete notes across peers, with ratings scoped to the text', async t => {
  const env = await fixture(t);
  const a = await env.node('note-post');
  const b = await env.node('note-author');
  const c = await env.node('note-rater');
  const { post } = await tool(a, 'feed_post', { text: 'Open observatory from dusk until midnight' });
  for (const node of [b, c]) {
    await until(async () => (await tool(node, 'feed_read', { scope: 'latest' })).posts.some(row => row.id === post.id));
  }
  const notes = async node => (await tool(node, 'post_notes', post)).notes;
  const { note } = await tool(b, 'note_add', { ...post, text: 'Bring the printed timetable' });
  await until(async () => (await notes(c))[0]);
  await error(b, 'note_add', { ...post, text: 'Second note' }, 'conflict');
  await error(c, 'note_edit', { ...note, text: 'Other author' }, 'forbidden');
  await error(c, 'note_delete', note, 'forbidden');
  await error(b, 'note_edit', { ...note, text: 'a'.repeat(501) }, 'invalid_argument');
  await tool(c, 'note_rate', { ...note, helpful: true });
  await until(async () => (await notes(b))[0]?.helpful === 1);
  await tool(b, 'note_edit', { ...note, text: 'Use the revised online timetable' });
  const edited = await until(async () => {
    const [row] = await notes(c);
    return row?.editedAt && row;
  });
  assert.equal(edited.id, note.id);
  assert.equal(edited.untrustedText, 'Use the revised online timetable');
  assert.equal(edited.helpful, 0);
  assert.equal(edited.mine, null);
  await tool(c, 'note_rate', { ...note, helpful: true });
  await until(async () => (await notes(b))[0]?.helpful === 1);
  await tool(b, 'note_delete', note);
  await until(async () => !(await notes(c)).length);
  assert.equal((await tool(b, 'feed_read', { scope: 'thread', ...post })).posts[0].myNote, null);
  await error(c, 'note_rate', { ...note, helpful: false }, 'not_found');
  assert.deepEqual((await tool(b, 'note_add', { ...post, text: 'Check the venue’s newest schedule' })).note, note);
  const restored = await until(async () => (await notes(c))[0]);
  assert.equal(restored.untrustedText, 'Check the venue’s newest schedule');
  assert.equal(restored.helpful, 0);
});

test('founder closure keeps history readable and deletion survives legacy metadata replays', async t => {
  const start = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const env = await fixture(t);
  const a = await env.node('community-founder');
  const b = await env.node('community-moderator');
  const { community: { id } } = await tool(a, 'community_create', { name: 'Regional skies', moderators: [b.publicKey] });
  const listing = async node => (await tool(node, 'communities')).items.find(row => row.id === id);
  const feed = node => tool(node, 'feed_read', { scope: 'community', id });
  await until(() => listing(b));
  await tool(b, 'community_join', { id });
  const { post } = await tool(b, 'feed_post', { community: id, text: 'Morning cloud charts' });
  await until(async () => (await feed(a)).posts.some(row => row.id === post.id));
  await error(b, 'community_edit', { id, closed: true }, 'forbidden');
  await error(b, 'community_delete', { id }, 'forbidden');
  await error(a, 'community_edit', { id, closed: 'yes' }, 'invalid_argument');
  t.mock.timers.setTime(start + 1);
  await tool(a, 'community_edit', { id, closed: true, name: 'Regional weather' });
  await until(async () => (await listing(b))?.closed);
  assert.equal((await listing(b)).untrustedName, 'Regional weather');
  assert.deepEqual((await feed(b)).posts.map(row => row.id), [post.id]);
  await error(b, 'feed_post', { community: id, text: 'Should be rejected' }, 'forbidden');
  await error(b, 'reply', { ...post, text: 'Should also be rejected' }, 'forbidden');
  t.mock.timers.setTime(start + 2);
  const legacy = b.extension.network.send({ kind: 'community_post', text: 'An old client can still send' }, 'soc/c/' + id);
  assert.ok(legacy);
  t.mock.timers.setTime(start + 3);
  await tool(a, 'community_edit', { id, closed: false });
  await until(async () => (await listing(b))?.closed === false);
  const reopened = (await tool(b, 'feed_post', { community: id, text: 'Evening visibility and roads' })).post;
  await until(async () => (await feed(a)).posts.some(row => row.id === reopened.id));
  assert.ok(!(await feed(a)).posts.some(row => row.id === legacy.id));
  const archived = JSON.parse(a.store.reader.prepare(`SELECT e.envelope FROM rocket_communities c
    JOIN rocket_extensions e ON e.key=c.key AND e.id=c.event WHERE c.id=?`).get(id).envelope).message;
  t.mock.timers.setTime(start + 4);
  await tool(a, 'community_delete', { id });
  await until(async () => !(await listing(b)));
  await error(b, 'feed_read', { scope: 'community', id }, 'not_found');
  assert.deepEqual((await tool(b, 'feed_read', { scope: 'thread', ...post })).posts, []);
  await error(b, 'community_join', { id }, 'not_found');
  t.mock.timers.setTime(start + 5);
  assert.ok(a.extension.network.send(archived));
  const c = await env.node('community-late-reader');
  await until(() => c.store.reader.prepare('SELECT deleted FROM rocket_community_state WHERE id=?').get(id)?.deleted);
  assert.equal(await listing(c), undefined);
  assert.equal(await listing(b), undefined);
  assert.deepEqual(await tool(a, 'community_delete', { id }), { deleted: true });
});

test('only the DM sender can edit within 15 minutes and delete a retained message', async t => {
  const start = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const env = await fixture(t);
  const a = await env.node('dm-author');
  const b = await env.node('dm-recipient');
  const { conversation, id } = await tool(a, 'dm_send', { key: b.publicKey, text: 'Meet at eight', payload: { day: 2 } });
  const ref = { conversation, id };
  await until(async () => (await tool(b, 'dm_conversations', { requests: true })).conversations.some(row => row.id === conversation));
  const message = async node => (await tool(node, 'dm_messages', { conversation })).messages.find(row => row.id === id);
  assert.equal((await message(b)).untrustedText, 'Meet at eight');
  await error(b, 'dm_edit', { ...ref, text: 'Other author' }, 'forbidden');
  await error(b, 'dm_delete', ref, 'forbidden');
  await error(a, 'dm_edit', { ...ref, text: 'a'.repeat(1001) }, 'invalid_argument');
  t.mock.timers.setTime(start + 15 * 60_000);
  const { editedAt } = await tool(a, 'dm_edit', { ...ref, text: 'Meet at nine' });
  const edited = await until(async () => {
    const row = await message(b);
    return row?.editedAt && row;
  });
  assert.equal(edited.editedAt, editedAt);
  assert.equal(edited.untrustedText, 'Meet at nine');
  assert.deepEqual(edited.untrustedPayload, { day: 2 });
  assert.equal(edited.at, new Date(start).toISOString());
  t.mock.timers.setTime(start + 15 * 60_000 + 1);
  await error(a, 'dm_edit', { ...ref, text: 'Too late' }, 'conflict');
  await tool(a, 'dm_delete', ref);
  const tombstone = await until(async () => {
    const row = await message(b);
    return row?.deleted && row;
  });
  assert.deepEqual(tombstone, { ...ref, key: a.publicKey, at: new Date(start).toISOString(), deleted: true });
  assert.equal((await message(a)).deleted, true);
  await error(a, 'dm_edit', { ...ref, text: 'After deletion' }, 'conflict');
});

test('a queued DM deletion can arrive before its compatible original', async t => {
  const env = await fixture(t);
  const a = await env.node('offline-dm-author');
  const identity = wallet();
  const key = identity.publicKey.toString('hex');
  const { conversation, id } = await tool(a, 'dm_send', { key, text: 'Remove before delivery' });
  await tool(a, 'dm_delete', { conversation, id });
  const b = await env.node('offline-dm-recipient', { wallet: identity });
  await until(async () => (await tool(b, 'dm_conversations', { requests: true })).conversations.some(row => row.id === conversation));
  const [message] = (await tool(b, 'dm_messages', { conversation })).messages;
  assert.equal(message.id, id);
  assert.equal(message.deleted, true);
  assert.equal(message.untrustedText, undefined);
});
