import assert from 'node:assert/strict';
import { test } from 'node:test';
import sodium from 'sodium-native';
import { fixture, tool, until, wallet } from './fixture.js';
import { groupId, signGroup } from '../src/direct-group.js';
import { OWNER } from '../src/rocket.js';
import { digest } from '../src/shared.js';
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
  assert.ok(c.extension.network.send({ kind: 'note_change', id: note.id, text: null, revision: Date.now() }));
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
  const archived = JSON.parse(a.store.reader.prepare(`SELECT e.envelope FROM rocket_communities c
    JOIN rocket_extensions e ON e.key=c.key AND e.id=c.event WHERE c.id=?`).get(id).envelope).message;
  assert.ok(b.extension.network.send({ kind: 'community_state', id, nonce: archived.nonce,
    closed: true, deleted: true, revision: start }));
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
  const sameTick = b.extension.network.send({ kind: 'community_post', text: 'Signed in the closing millisecond' }, 'soc/c/' + id);
  assert.ok(sameTick);
  t.mock.timers.setTime(start + 2);
  const legacy = b.extension.network.send({ kind: 'community_post', text: 'An old client can still send' }, 'soc/c/' + id);
  assert.ok(legacy);
  t.mock.timers.setTime(start + 3);
  await tool(a, 'community_edit', { id, closed: false });
  await until(async () => (await listing(b))?.closed === false);
  const reopened = (await tool(b, 'feed_post', { community: id, text: 'Evening visibility and roads' })).post;
  await until(async () => (await feed(a)).posts.some(row => row.id === reopened.id));
  assert.ok(!(await feed(a)).posts.some(row => row.id === legacy.id));
  assert.ok(!(await feed(a)).posts.some(row => row.id === sameTick.id));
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
  // The added sent_at column is null for both local and received messages from existing databases.
  for (const node of [a, b]) node.store.writer.prepare('UPDATE rocket_dm_messages SET sent_at=NULL WHERE conversation=? AND id=?')
    .run(conversation, id);
  await tool(b, 'dm_request', { conversation, accept: true });
  const forged = { kind: 'dm_delete', sender: b.publicKey, recipient: a.publicKey, conversation, id: 'foreign-delete',
    target: id, at: start, originalAt: start, revision: start };
  assert.ok(await b.extension.network.sendDirect(a.publicKey, sealDM(forged, a.publicKey)));
  const fence = await tool(b, 'dm_send', { conversation, text: 'A genuine reply' });
  await until(async () => (await tool(a, 'dm_messages', { conversation })).messages.some(row => row.id === fence.id));
  assert.equal((await message(a)).deleted, undefined);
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

test('a creator can rename and change a group without forwarding history or new traffic to removed members', async t => {
  const env = await fixture(t);
  const identity = wallet();
  const a = await env.node('group-creator', { wallet: identity });
  const b = await env.node('group-first-member');
  const c = await env.node('group-later-member');
  const offline = wallet().publicKey.toString('hex');
  const { conversation } = await tool(a, 'dm_group_create', { members: [b.publicKey, offline], title: 'The original group' });
  const { id } = conversation;
  const room = async (node, requests = false) => (await tool(node, 'dm_conversations', { requests })).conversations.find(row => row.id === id);
  const messages = async node => (await tool(node, 'dm_messages', { conversation: id })).messages;
  const first = await tool(a, 'dm_send', { conversation: id, text: 'Before the new member' });
  await until(() => room(b, true));
  await tool(b, 'dm_request', { conversation: id, accept: true });
  await until(async () => (await messages(b)).some(row => row.id === first.id));
  await error(b, 'dm_group_update', { id, title: 'Hijacked' }, 'forbidden');
  await error(a, 'dm_group_update', { id, title: 'x'.repeat(81) }, 'invalid_argument');
  await error(a, 'dm_group_update', { id, remove: [a.publicKey] }, 'invalid_argument');
  await error(a, 'dm_group_update', { id, add: [c.publicKey, ...Array.from({ length: 3 }, () => wallet().publicKey.toString('hex'))] }, 'invalid_argument');

  const sendFromMember = b.extension.network.sendDirect.bind(b.extension.network);
  let holdSubmission = true;
  b.extension.network.sendDirect = (recipient, ...args) => holdSubmission && recipient === a.publicKey ?
    Promise.resolve(false) : sendFromMember(recipient, ...args);
  const delayed = await tool(b, 'dm_send', { conversation: id, text: 'Submitted with the original roster' });
  const { conversation: renamed } = await tool(a, 'dm_group_update', { id, title: 'A new title', add: [c.publicKey] });
  assert.equal(renamed.id, id);
  assert.equal(renamed.creator, a.publicKey);
  assert.equal(renamed.active, true);
  await until(() => room(c, true));
  assert.deepEqual(await messages(c), []);
  await until(async () => (await room(b))?.members.includes(c.publicKey));
  await tool(c, 'dm_request', { conversation: id, accept: true });
  holdSubmission = false;
  const find = async (node, message) => (await messages(node)).find(row => row.id === message.id);
  await until(() => find(a, delayed));
  assert.equal(await find(c, delayed), undefined);
  const shared = await tool(b, 'dm_send', { conversation: id, text: 'Welcome from the first member', payload: { count: 4 } });
  const delivered = await until(() => find(c, shared));
  assert.equal(delivered.key, b.publicKey);
  assert.deepEqual(delivered.untrustedPayload, { count: 4 });
  await error(c, 'dm_edit', { conversation: id, id: shared.id, text: 'Spoofed author' }, 'forbidden');
  const forged = { kind: 'group_message', action: 'dm_delete', sender: a.publicKey, recipient: c.publicKey,
    conversation: id, id: 'foreign-group-delete', target: shared.id, originalAt: Date.parse(delivered.at), at: Date.now(),
    author: b.publicKey, epoch: 1, roster: 2, joined: 2, revision: Date.now() };
  forged.signature = signGroup(forged, identity.sign.bind(identity));
  assert.ok(await a.extension.network.sendDirect(c.publicKey, sealDM(forged, c.publicKey)));
  await tool(b, 'dm_edit', { conversation: id, id: shared.id, text: 'Welcome with amended details' });
  await until(async () => (await find(c, shared))?.untrustedText === 'Welcome with amended details');

  const send = a.extension.network.sendDirect.bind(a.extension.network);
  let hold = true;
  a.extension.network.sendDirect = (recipient, ...args) => hold && recipient === b.publicKey ?
    Promise.resolve(false) : send(recipient, ...args);
  const beforeRemoval = await tool(a, 'dm_send', { conversation: id, text: 'Queued before the creator removed a member' });
  await tool(a, 'dm_group_update', { id, remove: [b.publicKey] });
  const unsent = a.store.reader.prepare(`SELECT 1 FROM rocket_dm_dispatch WHERE conversation=? AND id=? AND recipient=?`);
  assert.equal(unsent.get(id, beforeRemoval.id, b.publicKey), undefined);
  await until(async () => !(await room(c))?.members.includes(b.publicKey));
  assert.equal((await room(b)).active, true);
  const stale = await tool(b, 'dm_send', { conversation: id, text: 'Stale sender has yet to hear of removal' });
  const after = await tool(c, 'dm_send', { conversation: id, text: 'Visible only to current members' });
  await until(() => find(a, after));
  assert.equal(await find(a, stale), undefined);
  assert.equal(await find(b, after), undefined);
  assert.equal(await find(b, beforeRemoval), undefined);
  hold = false;
  await until(async () => (await room(b))?.active === false);
  await error(b, 'dm_send', { conversation: id, text: 'Former member' }, 'forbidden');
  await tool(b, 'dm_delete', { conversation: id, id: shared.id });
  await until(async () => (await find(c, shared))?.deleted);
  assert.equal((await find(a, shared)).deleted, true);

  await tool(a, 'dm_group_update', { id, add: [b.publicKey] });
  await until(async () => (await room(b))?.active);
  assert.equal(await find(b, after), undefined);
  const rejoined = await tool(a, 'dm_send', { conversation: id, text: 'New message after rejoining' });
  assert.equal((await until(() => find(b, rejoined))).untrustedText, 'New message after rejoining');
  assert.equal(await find(c, first), undefined);
});

function sealDM(value, recipient) {
  const body = Buffer.from(JSON.stringify(value));
  const curve = Buffer.alloc(sodium.crypto_box_PUBLICKEYBYTES);
  sodium.crypto_sign_ed25519_pk_to_curve25519(curve, Buffer.from(recipient, 'hex'));
  const packet = Buffer.alloc(body.length + sodium.crypto_box_SEALBYTES);
  sodium.crypto_box_seal(packet, body, curve);
  return packet.toString('base64url');
}

test('legacy group packets still work and another member cannot forge a stable group roster', async t => {
  const env = await fixture(t);
  const a = await env.node('legacy-author');
  const b = await env.node('legacy-reader');
  const c = await env.node('other-member');
  const members = [a.publicKey, b.publicKey, c.publicKey].sort();
  const group = 'legacy-group';
  const room = { members, group, title: 'Legacy title' };
  const conversation = digest(JSON.stringify(['rocket-dm-v1', members, group]));
  const packet = { kind: 'dm', sender: a.publicKey, recipient: b.publicKey, conversation, id: 'legacy-message',
    at: Date.now(), text: 'Original group protocol', room };
  assert.ok(await a.extension.network.sendDirect(b.publicKey, sealDM(packet, b.publicKey)));
  await until(async () => (await tool(b, 'dm_conversations', { requests: true })).conversations.find(row => row.id === conversation));
  await tool(b, 'dm_request', { conversation, accept: true });
  assert.equal((await tool(b, 'dm_messages', { conversation })).messages[0].untrustedText, packet.text);
  await error(b, 'dm_group_update', { id: conversation, title: 'Unproven creator' }, 'conflict');
  await tool(b, 'dm_send', { conversation, text: 'Legacy reply' });
  await until(async () => (await tool(a, 'dm_conversations', { requests: true })).conversations.some(row => row.id === conversation));
  assert.equal((await tool(a, 'dm_messages', { conversation })).messages[0].untrustedText, 'Legacy reply');

  const fakeRoom = { creator: a.publicKey, group: 'forged-group', revision: 1, members, joined: [1, 1, 1] };
  const spoofed = { kind: 'group_state', sender: c.publicKey, recipient: b.publicKey,
    conversation: groupId(fakeRoom), id: 'forged-invite', room: fakeRoom };
  assert.ok(await c.extension.network.sendDirect(b.publicKey, sealDM(spoofed, b.publicKey)));
  const fence = await tool(c, 'dm_send', { key: b.publicKey, text: 'A genuine message' });
  const requests = async () => (await tool(b, 'dm_conversations', { requests: true })).conversations;
  await until(async () => (await requests()).some(row => row.id === fence.conversation));
  assert.ok(!(await requests()).some(row => row.id === spoofed.conversation));
});
