import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bech32, bech32m } from 'bech32';
import { MAX_COMMENT_REACTORS } from '../src/relay-comments.js';
import { OWNER } from '../src/rocket.js';
import { MAX_CONTROL, PUBLIC_TYPE, ROOM_TYPE, commentReactionValue, emojis, relaySubkey, seal, signValue,
  uint, validMeta, validSnapshot }
  from '../src/relay-wire.js';
import { fields, key } from '../src/shared.js';
import { callTool, toolsFor } from '../src/tools.js';
import { fixture, tool, until, wallet } from './fixture.js';

const timing = { tick: 75, presence: 250, missed: 6000, publicHeartbeat: 600, publicExpiry: 1800, recordChunk: 150, recordHead: 450 };
const start = (node, args) => tool(node, 'relay_start', { title: 'Reactions roundtable', kind: 'voice', ...args });
const node = (env, name) => env.node(name, { relayTiming: timing });
const show = (node, id) => tool(node, 'relay_show', { id }).then(result => result.relay);
const comments = (node, id) => tool(node, 'relay_comments', { id }).then(result => result.comments);
const rollup = ({ reactions, mine }) => ({ reactions, mine });
const react = (node, id, comment, emoji, on = true) =>
  tool(node, 'relay_comment_react', { id, key: comment.key, comment: comment.id, emoji, on });
const count = (emoji, count = 1) => ({ emoji, count });
const absent = { reactions: [], mine: [] };
const agent = { kind: 'agent', id: 'relay-reactions-test' };
// v0.1.37 src/relay-wire.js:118 and :141 accepted only these fields.
const legacyMeta = ['id', 'nonce', 'origin', 'root', 'terms', 'title', 'kind', 'audience', 'state', 'startsAt',
  'startedAt', 'endedAt', 'record', 'allowAgentComments', 'speakRequests', 'post', 'rev', 'epoch', 'recording'];
const legacySnapshot = ['meta', 'cohosts', 'speakers', 'muted', 'members', 'memberEpochs', 'invited', 'blocked',
  'requests', 'pinned', 'next'];

async function error(node, name, args, code, caller = OWNER) {
  const result = await callTool(node.extension, caller, name, args);
  assert.equal(result.ok, false, name);
  assert.equal(result.error.code, code, result.error.message);
}

test('new burst emojis reach a second Rocket peer in the pinned order', async t => {
  const env = await fixture(t);
  const host = await node(env, 'host');
  const guest = await node(env, 'guest');
  const { relay: { id } } = await start(host);
  await until(() => guest.extension.relays.row(id));
  await tool(guest, 'relay_join', { id });
  const room = host.extension.relays.roomFor(id);
  await until(() => room.presence.has(guest.publicKey));
  const received = [];
  room.on('event', event => { if (event.type === 'reaction' && received.length < 2) received.push(event.emoji); });
  const schema = toolsFor(OWNER).find(tool => tool.name === 'relay_react').inputSchema;
  assert.deepEqual(schema.properties.emoji.enum, emojis);
  await tool(guest, 'relay_react', { id, emoji: '👍' });
  await tool(guest, 'relay_react', { id, emoji: '👀' });
  await until(() => received.length === 2);
  assert.deepEqual(received, ['👍', '👀']);
});

test('Relay comment reactions toggle live, apply viewer blocking, rate-limit and reach a late joiner', { timeout: 15000 }, async t => {
  const env = await fixture(t);
  const host = await node(env, 'host');
  const guest = await node(env, 'guest');
  const late = await node(env, 'late');
  const { relay: { id } } = await start(host, { allowAgentComments: false });
  await until(() => guest.extension.relays.row(id) && late.extension.relays.row(id));
  await tool(guest, 'relay_join', { id });
  const room = host.extension.relays.roomFor(id);
  const guestRoom = guest.extension.relays.roomFor(id);
  await until(() => room.presence.has(guest.publicKey) && guestRoom.appliedRev);
  const { comment } = await tool(host, 'relay_comment', { id, text: 'React to this' });
  const { comment: reply } = await tool(late, 'relay_comment', { id, text: 'A reply from outside the room' });
  await until(async () => (await comments(guest, id)).some(row => row.id === comment.id) &&
    (await comments(host, id)).some(row => row.id === reply.id));
  assert.deepEqual(rollup(comment), absent);
  assert.equal(toolsFor(agent).some(tool => tool.name === 'relay_comment_react'), false);
  const args = { id, key: host.publicKey, comment: comment.id, emoji: '👀', on: true };
  await error(guest, 'relay_comment_react', args, 'forbidden', agent);
  await error(guest, 'relay_comment_react', { ...args, on: 'true' }, 'invalid_argument');
  await error(guest, 'relay_comment_react', { ...args, comment: 'unknown' }, 'not_found');
  let event;
  room.on('event', value => { if (value.type === 'comment_reaction') event = value; });
  assert.deepEqual(await react(guest, id, comment, '👀'), { reactions: [count('👀')], mine: ['👀'] });
  assert.deepEqual(event, { relay: id, type: 'comment_reaction', key: host.publicKey, comment: comment.id,
    reactions: [count('👀')], mine: [] });
  assert.deepEqual(await react(guest, id, comment, '👀', false), absent);
  assert.deepEqual(await react(guest, id, comment, '👀'), { reactions: [count('👀')], mine: ['👀'] });
  assert.deepEqual(await react(guest, id, comment, '💜'), { reactions: [count('💜'), count('👀')], mine: ['💜', '👀'] });
  await error(guest, 'relay_comment_react', { ...args, emoji: '🔥' }, 'rate_limited');
  assert.deepEqual(await react(host, id, comment, '👍'), { reactions: [count('💜'), count('👍'), count('👀')], mine: ['👍'] });
  assert.deepEqual(await react(late, id, reply, '🔥'), { reactions: [count('🔥')], mine: ['🔥'] });
  const readChat = async who => (await comments(who, id)).find(row => row.id === comment.id);
  await until(async () => (await readChat(guest))?.reactions.length === 3);
  assert.deepEqual((await readChat(guest)).mine, ['💜', '👀']);

  await tool(late, 'block', { key: guest.publicKey });
  await tool(late, 'relay_join', { id });
  await until(async () => (await readChat(late))?.reactions.length === 1);
  assert.deepEqual(rollup(await readChat(late)), { reactions: [count('👍')], mine: [] });
  await tool(late, 'block', { key: guest.publicKey, unblock: true });
  assert.deepEqual(rollup(await readChat(late)), { reactions: [count('💜'), count('👍'), count('👀')], mine: [] });
});

test('reaction signatures bind all fields, current policy and private comment access', async t => {
  const env = await fixture(t);
  const host = await node(env, 'host');
  const { relay: { id } } = await start(host, { audience: 'private', allowAgentComments: false });
  const { thread } = host.extension.relays;
  const data = host.extension.relays.row(id);
  const { comment } = await tool(host, 'relay_comment', { id, text: 'Private line' });
  const args = { key: comment.key, comment: comment.id, emoji: '👍', on: true };
  const now = Date.now();
  const wire = thread.authorReaction(data, args, now);
  assert.equal(thread.validReaction(data, host.publicKey, wire, false), true);
  for (const change of [{ on: false }, { comment: 'other' }, { key: 'a'.repeat(64) }, { emoji: '👀' },
    { epoch: 0 }, { at: new Date(now - 1).toISOString() }, { authorKind: 'agent' }]) {
    assert.equal(thread.validReaction(data, host.publicKey, { ...wire, ...change }, false), false);
  }
  assert.equal(thread.validReaction(data, 'a'.repeat(64), wire, true), false);
  assert.equal(thread.validReaction({ ...data, meta: { ...data.meta, id: 'r_' + 'a'.repeat(32) } }, host.publicKey, wire, true), false);
  const expired = thread.authorReaction(data, args, now - 61_000);
  assert.equal(thread.validReaction(data, host.publicKey, expired, false), false);
  assert.equal(thread.validReaction(data, host.publicKey, expired, true), true);
  const identity = wallet();
  const reactor = identity.publicKey.toString('hex');
  const foreign = { ...wire, authorKind: 'agent' };
  foreign.signature = signValue(identity, commentReactionValue(id, reactor, foreign));
  assert.equal(thread.validReaction(data, reactor, foreign, false), false);
  assert.equal(thread.validReaction({ ...data, meta: { ...data.meta, allowAgentComments: true } }, reactor, foreign, false), true);
  assert.equal(thread.putReaction(data, reactor, foreign), 'forbidden');
  const later = { ...data, meta: { ...data.meta, epoch: 2 }, members: [...data.members, reactor],
    memberEpochs: [...data.memberEpochs, 2], memberSince: 2 };
  assert.equal(thread.validReaction(later, host.publicKey, wire, true), false);
  assert.equal(thread.readable(later, thread.target(later, args.key, args.comment), reactor), false);
  assert.equal(thread.putReaction(data, host.publicKey, { ...wire, comment: 'unknown' }), 'not_found');
  assert.equal(thread.putReaction(data, host.publicKey, wire), 'updated');
  const off = thread.authorReaction(data, { ...args, on: false }, now + 1);
  assert.equal(thread.putReaction(data, host.publicKey, off), 'updated');
  assert.equal(thread.putReaction(data, host.publicKey, wire), 'unchanged');
  assert.deepEqual(thread.reactionSummary(id, args.key, args.comment), absent);
});

test('invited private peers receive encrypted reaction history and host tip updates', { timeout: 12000 }, async t => {
  const env = await fixture(t);
  const host = await node(env, 'host');
  const guest = await node(env, 'guest');
  const outsider = await node(env, 'outsider');
  const address = bech32m.encode('trac', bech32m.toWords(Buffer.alloc(32, 3)));
  const tip = { address, label: 'tnk' };
  await tool(host, 'relay_settings', { set: { tip } });
  const { relay: { id } } = await start(host, { audience: 'private', invite: [guest.publicKey] });
  await until(() => guest.extension.relays.row(id));
  assert.ok(fields(guest.extension.relays.row(id).meta, legacyMeta));
  assert.equal((await show(guest, id)).hostTip, undefined);
  const { comment } = await tool(host, 'relay_comment', { id, text: 'Inside the private Relay' });
  await react(host, id, comment, '👍');
  await error(outsider, 'relay_comment_react', { id, key: comment.key, comment: comment.id, emoji: '👍', on: true }, 'not_found');
  await tool(guest, 'relay_join', { id });
  await until(async () => (await show(guest, id)).hostTip?.label === tip.label);
  await until(async () => (await comments(guest, id))[0]?.reactions.length);
  assert.deepEqual(await react(guest, id, comment, '👍'), { reactions: [count('👍', 2)], mine: ['👍'] });
  await tool(host, 'relay_settings', { set: { tip: null } });
  await until(async () => (await show(guest, id)).hostTip === undefined);
  assert.equal(outsider.extension.relays.row(id), null);
});

test('a full eight-comment page keeps all signed states within public and encrypted transport limits', { timeout: 35000 }, async t => {
  const env = await fixture(t);
  const host = await node(env, 'host');
  const { relay: { id } } = await start(host, { audience: 'private' });
  const room = host.extension.relays.roomFor(id);
  const { thread } = host.extension.relays;
  const data = room.data;
  const now = Date.now();
  const reactors = Array.from({ length: MAX_COMMENT_REACTORS }, wallet);
  let firstComment;
  for (let index = 0; index < 8; index++) {
    const wire = thread.author(data, '𐀀'.repeat(500), 'owner');
    wire.id = String(index).repeat(192);
    // Older than the 256 later chats below, however long signing takes on a slow machine.
    wire.at = new Date(now - 10_000 + index).toISOString();
    wire.signature = signValue(host.extension.relays.wallet,
      ['rocket-relay-comment/1', id, host.publicKey, wire.epoch, wire.id, wire.at, wire.authorKind, wire.text]);
    thread.put(data, host.publicKey, wire);
    firstComment ??= wire.id;
    for (const identity of reactors) {
      const reactor = identity.publicKey.toString('hex');
      for (const emoji of emojis) {
        const reaction = { key: host.publicKey, comment: wire.id, emoji, on: true, at: new Date(now + index).toISOString(),
          epoch: data.meta.epoch, authorKind: 'owner' };
        reaction.signature = signValue(identity, commentReactionValue(id, reactor, reaction));
        assert.equal(thread.putReaction(data, reactor, reaction, true), 'updated');
      }
    }
  }
  const other = wallet();
  const extra = thread.authorReaction(data, { key: host.publicKey, comment: firstComment, emoji: '👍', on: true }, now);
  const otherKey = other.publicKey.toString('hex');
  extra.signature = signValue(other, commentReactionValue(id, otherKey, extra));
  assert.equal(thread.validReaction(data, otherKey, extra, true), true);
  assert.equal(thread.putReaction(data, otherKey, extra, true), 'conflict');
  const existing = reactors[0];
  const off = { ...extra, on: false, at: new Date(now + 20).toISOString() };
  const existingKey = existing.publicKey.toString('hex');
  off.signature = signValue(existing, commentReactionValue(id, existingKey, off));
  assert.equal(thread.putReaction(data, existingKey, off, true), 'updated');
  assert.equal(thread.putReaction(data, otherKey, extra, true), 'conflict');

  const key = relaySubkey(Buffer.from(data.secret, 'base64url'), 'comments');
  const checkFrame = body => {
    assert.equal(thread.validPage(body), true);
    const packet = { type: 'comment_page', to: host.publicKey, body };
    const messages = [
      { t: ROOM_TYPE, v: 1, packet },
      { t: ROOM_TYPE, v: 1, epoch: data.meta.epoch, comment: true,
        box: seal(Buffer.from(JSON.stringify(packet)), key, room.channel).toString('base64url') },
    ];
    for (const message of messages) {
      const frame = JSON.stringify({ channel: room.channel, from: host.publicKey, id: 'x'.repeat(128), ts: now,
        sig: 'a'.repeat(128), pow: 'f'.repeat(64), message });
      assert.ok(Buffer.byteLength(frame) + 5 <= MAX_CONTROL);
      assert.ok(host.transport.sendEnvelope(room.channel, message), 'real transport accepted page envelope');
    }
  };
  const page = thread.page(data, host.publicKey, [Number.MAX_SAFE_INTEGER, '']);
  assert.equal(page.comments.length, 8);
  checkFrame(page);
  let cursor = null, total = 0, pages = 0;
  do {
    const batch = thread.page(data, host.publicKey, undefined, { reactionCursor: cursor });
    checkFrame(batch);
    assert.ok(++pages <= 512, 'reaction cursor must advance');
    assert.ok(batch.reactions.every(([reactor, wire]) => thread.validReaction(data, reactor, wire, true)));
    total += batch.reactions.length;
    cursor = batch.nextReaction;
  } while (cursor !== undefined);
  assert.equal(total, 8 * MAX_COMMENT_REACTORS * emojis.length);
  assert.ok(pages > 1);
  assert.deepEqual(thread.reactionSummary(id, host.publicKey, firstComment).reactions,
    emojis.map(emoji => count(emoji, MAX_COMMENT_REACTORS - Number(emoji === '👍'))));

  for (let index = 0; index < 256; index++) {
    const wire = thread.author(data, 'Recent chat', 'owner');
    wire.at = new Date(now + 1000 + index).toISOString();
    thread.put(data, host.publicKey, wire);
  }
  const sql = host.extension.sql;
  assert.equal(sql('SELECT count(*) AS n FROM rocket_relay_comments WHERE relay=?').get(id).n, 256);
  assert.equal(sql('SELECT count(*) AS n FROM rocket_relay_comment_reactions WHERE relay=?').get(id).n, 0);
});

test('a second peer that only keeps the recording can read signed comments and their reaction counts', { timeout: 18000 }, async t => {
  const env = await fixture(t);
  const host = await node(env, 'host');
  const viewer = await node(env, 'viewer');
  const { relay: { id } } = await start(host, { record: true });
  const { comment } = await tool(host, 'relay_comment', { id, text: '𐀀'.repeat(500) });
  await react(host, id, comment, '👀');
  await react(host, id, comment, '👀', false);
  await react(host, id, comment, '👍');
  await tool(host, 'relay_end', { id });
  await until(() => viewer.extension.relays.row(id)?.meta.state === 'ended');
  await tool(viewer, 'relay_keep', { id, on: true });
  const rows = await until(async () => {
    const rows = await comments(viewer, id);
    return rows.some(row => row.reactions.length) && rows;
  });
  assert.equal(rows[0].id, comment.id);
  assert.deepEqual(rollup(rows[0]), { reactions: [count('👍')], mine: [] });
  const recorded = [];
  let legacyComment, signed;
  for await (const event of viewer.extension.relays.recordEvents(id)) {
    if (event.type === 'comment_reaction' && recorded.length < 3) recorded.push(event.wire.on);
    if (event.type === 'comment') legacyComment = event;
    if (event.type === 'comment_signed') signed = event;
  }
  assert.deepEqual(recorded, [true, false, true]);
  // The strict v0.1.37 comment event field lists still accept the original event.
  assert.ok(fields(legacyComment, ['type', 'atMs', 'comment']));
  assert.ok(fields(legacyComment.comment, ['id', 'relay', 'key', 'handle', 'author', 'at', 'text', 'authorKind', 'atMs', 'post']));
  assert.equal(legacyComment.comment.text, comment.text);
  assert.equal(signed.wire.text, comment.text);
});

test('TNK tips reach a second peer over room messages while catalog and state keep the v0.1.37 shape', { timeout: 15000 }, async t => {
  const env = await fixture(t);
  const host = await node(env, 'host');
  const viewer = await node(env, 'viewer');
  const listener = await node(env, 'listener');
  const address = bech32m.encode('trac', bech32m.toWords(Buffer.alloc(32, 7)));
  const tip = { address, label: 'coffee' };
  const changedTip = { address, label: 'support' };
  const waitFor = (read, message, interval = 100) => until(read, { timeout: 3500, interval }).catch(() => assert.fail(message));
  let catalog, snapshot, legacyPage;
  viewer.transport.on('message', (_, { from, message }) => {
    if (from !== host.publicKey) return;
    if (message.t === PUBLIC_TYPE) catalog = message;
    if (message.packet?.type === 'state') snapshot = message.packet.body;
    if (message.packet?.type === 'comment_page' && !message.packet.body.reactionHistory) legacyPage = message.packet.body;
  });
  assert.equal((await tool(host, 'relay_settings')).tip, null);
  const invalid = [
    bech32m.encode('ttrac', bech32m.toWords(Buffer.alloc(32, 7))),
    address.slice(0, -1) + (address.endsWith('q') ? 'p' : 'q'),
    bech32m.encode('trac', bech32m.toWords(Buffer.alloc(33, 7))),
    bech32m.encode('trac', bech32m.toWords(Buffer.alloc(31, 7))),
    bech32.encode('trac', bech32.toWords(Buffer.alloc(32, 7))),
  ];
  for (const address of invalid) await error(host, 'relay_settings', { set: { tip: { address, label: 'tip' } } }, 'invalid_argument');
  await error(host, 'relay_settings', { set: { tip: { address, label: 'custom' } } }, 'invalid_argument');
  await error(host, 'relay_settings', { set: { tip: { address } } }, 'invalid_argument');
  assert.deepEqual((await tool(host, 'relay_settings', { set: { tip } })).tip, tip);
  const { relay: { id } } = await tool(host, 'relay_schedule', { title: 'Tip roundtable', kind: 'voice',
    startsAt: new Date(Date.now() + 60_000).toISOString() });
  await waitFor(() => viewer.extension.relays.row(id), 'initial catalog did not arrive');
  assert.equal((await show(viewer, id)).hostTip, undefined);
  await tool(host, 'relay_settings', { set: { tip: changedTip } });
  assert.deepEqual((await tool(host, 'relay_start', { id })).relay.hostTip, changedTip);
  await waitFor(() => catalog?.meta.state === 'live' && viewer.extension.relays.row(id)?.meta.state === 'live', 'live catalog did not arrive');
  assert.ok(fields(catalog, ['t', 'v', 'meta']));
  assert.ok(fields(catalog.meta, legacyMeta) && validMeta(catalog.meta, Date.now()));
  assert.equal(validMeta({ ...catalog.meta, hostTip: tip }, Date.now()), false);
  assert.equal((await tool(viewer, 'relay_list', { scope: 'live' })).relays[0].hostTip, undefined);

  await tool(viewer, 'relay_join', { id });
  const room = viewer.extension.relays.roomFor(id);
  await waitFor(() => snapshot && room.appliedRev, 'initial snapshot did not arrive');
  assert.ok(fields(snapshot, legacySnapshot) && fields(snapshot.meta, legacyMeta) && validSnapshot(snapshot, Date.now()));
  await waitFor(async () => (await show(viewer, id)).hostTip?.label === changedTip.label, 'tip did not reach the late joiner');
  assert.equal((await tool(viewer, 'relay_list', { scope: 'live' })).relays[0].hostTip, undefined);

  const { comment } = await tool(host, 'relay_comment', { id, text: 'Readable on v0.1.37' });
  const send = (peer, type, body) => peer.transport.send(room.channel, { t: ROOM_TYPE, v: 1, packet: { type, body } });
  await waitFor(() => {
    if (legacyPage?.comments.some(([, wire]) => wire.id === comment.id)) return true;
    assert.ok(send(viewer, 'comment_want', { cursor: [Number.MAX_SAFE_INTEGER, ''] }));
    return false;
  }, 'host did not answer the v0.1.37 chat request', 350);
  assert.ok(fields(legacyPage, ['comments', 'next']) && legacyPage.comments.length <= 8);
  assert.ok(legacyPage.comments.every(row => Array.isArray(row) && row.length === 2 && key(row[0])));
  assert.ok(legacyPage.next === undefined || Array.isArray(legacyPage.next) && legacyPage.next.length === 2 &&
    uint(legacyPage.next[0]) && typeof legacyPage.next[1] === 'string' && legacyPage.next[1].length <= 257);

  let stateEvent;
  room.on('event', event => { if (event.type === 'state') stateEvent = event; });
  const rev = host.extension.relays.row(id).meta.rev;
  await tool(host, 'relay_settings', { set: { tip } });
  await waitFor(() => stateEvent?.relayState.hostTip?.label === tip.label, 'tip update did not emit a state event');
  assert.deepEqual((await show(viewer, id)).hostTip, tip);
  const seen = new Set();
  room.on('presence', (from, media) => {
    if (media?.compatibility && (from === host.publicKey || from === listener.publicKey)) seen.add(from);
  });
  const sendAndConfirm = (peer, body) => waitFor(() => {
    if (seen.has(peer.publicKey)) return true;
    assert.ok(send(peer, 'host_tip', body));
    assert.ok(send(peer, 'presence', { action: 'heartbeat', media: { compatibility: true } }));
    return false;
  }, 'test packet stream did not reach the viewer', 350);
  await sendAndConfirm(host, { address: invalid[0], label: 'tip' });
  assert.deepEqual((await show(viewer, id)).hostTip, tip);
  await waitFor(() => listener.extension.relays.row(id)?.meta.state === 'live', 'third listener did not discover the room');
  await tool(listener, 'relay_join', { id });
  await sendAndConfirm(listener, { clear: true });
  assert.deepEqual((await show(viewer, id)).hostTip, tip);
  assert.equal((await tool(host, 'relay_settings', { set: { tip: null } })).tip, null);
  await waitFor(async () => (await show(viewer, id)).hostTip === undefined, 'clear did not reach the viewer');
  assert.equal(host.extension.relays.row(id).meta.rev, rev);
  await tool(host, 'relay_settings', { set: { tip } });
  await waitFor(async () => (await show(viewer, id)).hostTip?.label === tip.label, 'tip did not reach the viewer after resetting');
  await tool(viewer, 'relay_leave', { id });
  assert.equal((await show(viewer, id)).hostTip, undefined);
});
