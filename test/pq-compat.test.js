import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { MemoryTransport } from '@gator/net';
import { DirectCrypto, HYBRID_PREFIX, LOCAL_PREFIX, readKeyAdvertisement } from '../src/direct-crypto.js';
import { fixture, tool, until, wallet } from './fixture.js';

const releaseWorktree = process.env.ROCKET_012_WORKTREE;
const compatibility = { skip: releaseWorktree ? false : 'Set ROCKET_012_WORKTREE to an installed checkout of Rocket 0.1.12',
  timeout: 45_000 };

async function release() {
  const dir = resolve(releaseWorktree);
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
  assert.ok(git('rev-parse', 'HEAD').startsWith('3ea5985'));
  assert.equal(git('status', '--porcelain', '--untracked-files=no'), '');
  const from = path => import(pathToFileURL(join(dir, path)));
  const { startRocket } = await from('src/rocket.js');
  const { MemoryTransport } = await from('packages/net/src/memory.js');
  return { startRocket, MemoryTransport };
}

async function oldNode(t, env, name, identity) {
  const { startRocket, MemoryTransport } = await release();
  const transport = new MemoryTransport({ hub: env.hub, wallet: identity, rootKey: env.rootKey, skipPow: false });
  t.after(() => transport.close());
  return env.track(await startRocket({ dataDir: join(env.dir, name), bootstrap: ['127.0.0.1:9'],
    wallet: identity, transport, rootKey: env.rootKey, proofs: false, batchMs: 25, log: error => t.diagnostic(error.message) }));
}

async function newNode(t, env, name, identity, configure) {
  const transport = new MemoryTransport({ hub: env.hub, wallet: identity, rootKey: env.rootKey, skipPow: false });
  t.after(() => transport.close());
  configure?.(transport);
  return env.node(name, { wallet: identity, transport, bootstrap: ['127.0.0.1:9'] });
}

function capture(node) {
  const packets = [];
  node.transport.on('message', (channel, envelope) => {
    if (envelope.from === node.publicKey && envelope.message.t === 'rocket_dm') packets.push({ channel, box: envelope.message.box });
  });
  return packets;
}

const inbox = key => 'soc/d/' + key;
const pin = (node, author) => node.store.reader.prepare('SELECT generation FROM rocket_dm_keys WHERE author=?').get(author);
const read = (node, conversation, id) => tool(node, 'dm_messages', { conversation })
  .then(({ messages }) => messages.find(row => row.id === id));
const delivered = (node, { conversation, id }) => until(async () => (await read(node, conversation, id))?.delivery === 'delivered');

async function accept(node, conversation) {
  await until(async () => (await tool(node, 'dm_conversations', { requests: true })).conversations.some(row => row.id === conversation));
  await tool(node, 'dm_request', { conversation, accept: true });
}

test('unmodified 0.1.12 ignores key advertisements and exchanges classic DMs while newer peers use X-Wing', compatibility, async t => {
  const env = await fixture(t);
  const oldIdentity = wallet(), alice = wallet(), bob = wallet();
  const old = await oldNode(t, env, 'legacy', oldIdentity);
  const ads = [];
  old.transport.on('message', (channel, e) => {
    if (channel === 'soc/x' && e.message.t === 'rocket_dm_key') ads.push(e);
  });
  const a = await newNode(t, env, 'alice', alice);
  const b = await newNode(t, env, 'bob', bob);
  const aWire = capture(a), bWire = capture(b), oldWire = capture(old);
  await until(() => ads.some(e => e.from === a.publicKey));
  const verified = ads.find(e => e.from === a.publicKey);
  assert.ok(readKeyAdvertisement(verified.message, a.publicKey));
  assert.equal(old.transport.peerCount(), 2);
  assert.equal(old.store.reader.prepare('SELECT count(*) AS n FROM rocket_blocks').get().n, 0);
  assert.equal(old.store.reader.prepare('SELECT count(*) AS n FROM rocket_peer_feedback').get().n, 0);
  assert.ok(await a.social.setCard({ handle: 'pq_alice', harnesses: ['rocket'] }, { topics: [] }));
  await until(() => old.social.card(a.publicKey)?.handle === 'pq_alice');
  const post = (await tool(a, 'feed_post', { text: 'Still visible after announcing a private-message key' })).post;
  await until(async () => (await tool(old, 'feed_read', { scope: 'latest' })).posts.some(p => p.id === post.id));
  assert.equal(old.transport.peerCount(), 2);
  await until(() => pin(a, b.publicKey) && pin(b, a.publicKey));
  assert.equal(pin(a, old.publicKey), undefined);

  const toOld = await tool(a, 'dm_send', { key: old.publicKey, text: 'For the older Rocket' });
  assert.equal(toOld.encryption, 'classic');
  await accept(old, toOld.conversation);
  assert.equal((await read(old, toOld.conversation, toOld.id)).untrustedText, 'For the older Rocket');
  await delivered(a, toOld);
  const reply = await tool(old, 'dm_send', { conversation: toOld.conversation, text: 'Reply from the older Rocket' });
  await until(() => read(a, reply.conversation, reply.id));
  await delivered(old, reply);
  assert.ok(aWire.some(p => p.channel === inbox(old.publicKey) && !p.box.startsWith(HYBRID_PREFIX)));
  assert.ok(oldWire.some(p => p.channel === inbox(a.publicKey) && !p.box.startsWith(HYBRID_PREFIX)));

  const toNew = await tool(a, 'dm_send', { key: b.publicKey, text: 'a'.repeat(1000), payload: 'b'.repeat(780) });
  assert.equal(toNew.encryption, 'post-quantum');
  await accept(b, toNew.conversation);
  assert.equal((await read(b, toNew.conversation, toNew.id)).untrustedPayload.length, 780);
  await delivered(a, toNew);
  const large = aWire.find(p => p.channel === inbox(b.publicKey) && p.box.length > 4096);
  assert.ok(large?.box.startsWith(HYBRID_PREFIX));
  assert.ok(bWire.some(p => p.channel === inbox(a.publicKey) && p.box.startsWith(HYBRID_PREFIX)), 'the acknowledgement is hybrid');

  const { conversation } = await tool(a, 'dm_group_create', { members: [b.publicKey, old.publicKey], title: 'Mixed Rocket group' });
  assert.equal(conversation.encryption, 'classic');
  await Promise.all([accept(b, conversation.id), accept(old, conversation.id)]);
  const oldCrypto = new DirectCrypto(oldIdentity), bobCrypto = new DirectCrypto(bob);
  t.after(() => { oldCrypto.close(); bobCrypto.close(); });
  const group = await tool(a, 'dm_send', { conversation: conversation.id, text: 'First group message', payload: { count: 2 } });
  await until(async () => (await read(old, group.conversation, group.id)) && (await read(b, group.conversation, group.id)));
  await delivered(a, group);
  const change = { conversation: group.conversation, id: group.id };
  await tool(a, 'dm_edit', { ...change, text: 'Edited group message' });
  await until(async () => (await read(old, group.conversation, group.id))?.untrustedText === 'Edited group message' &&
    (await read(b, group.conversation, group.id))?.untrustedText === 'Edited group message');
  await tool(a, 'dm_delete', change);
  await until(async () => (await read(old, group.conversation, group.id))?.deleted && (await read(b, group.conversation, group.id))?.deleted);
  for (const [recipient, crypto, hybrid] of [[old.publicKey, oldCrypto, false], [b.publicKey, bobCrypto, true]]) {
    const sent = aWire.filter(p => p.channel === inbox(recipient));
    for (const action of ['dm', 'dm_edit', 'dm_delete']) {
      const event = sent.find(({ box }) => {
        const value = crypto.openWire(box);
        return value?.conversation === conversation.id && value.action === action;
      });
      assert.ok(event, action);
      assert.equal(event.box.startsWith(HYBRID_PREFIX), hybrid, action);
    }
  }
  assert.equal(old.transport.peerCount(), 2);
});

test('0.1.12 local rows stay readable and an unchanged legacy outbox item upgrades before retry', compatibility, async t => {
  const env = await fixture(t);
  const alice = wallet(), bob = wallet();
  const old = await oldNode(t, env, 'upgrade', alice);
  const b = await newNode(t, env, 'bob', bob);
  const sent = await tool(old, 'dm_send', { key: b.publicKey, text: 'Written before the upgrade', payload: { age: 'old' } });
  await accept(b, sent.conversation);
  await delivered(old, sent);
  const reply = await tool(b, 'dm_send', { conversation: sent.conversation, text: 'Stored as an incoming classic box' });
  await until(() => read(old, sent.conversation, reply.id));
  await delivered(b, reply);
  await b.close();
  await b.transport.close();
  await until(() => old.transport.peerCount() === 0);
  const waiting = await tool(old, 'dm_send', { conversation: sent.conversation, text: 'Old outbox, new packet' });
  const legacyBox = old.store.reader.prepare('SELECT ciphertext FROM rocket_dm_outbox WHERE id=?').get(waiting.id).ciphertext;
  assert.ok(!legacyBox.startsWith(LOCAL_PREFIX));
  const legacyRows = old.store.reader.prepare('SELECT ciphertext FROM rocket_dm_messages ORDER BY id').all();
  assert.ok(legacyRows.length === 3 && legacyRows.every(({ ciphertext }) => !ciphertext.startsWith(LOCAL_PREFIX)));
  await old.close();
  await old.transport.close();

  const gate = Promise.withResolvers();
  const a = await newNode(t, env, 'upgrade', alice, transport => {
    const join = transport.join.bind(transport);
    transport.join = async (channel, options) => {
      if (channel === inbox(b.publicKey)) await gate.promise;
      return join(channel, options);
    };
  });
  const packets = capture(a);
  try {
    assert.deepEqual(a.store.reader.prepare('SELECT ciphertext FROM rocket_dm_messages ORDER BY id').all(), legacyRows);
    assert.deepEqual((await read(a, sent.conversation, sent.id)).untrustedPayload, { age: 'old' });
    assert.equal((await read(a, sent.conversation, reply.id)).untrustedText, 'Stored as an incoming classic box');
    const peer = await newNode(t, env, 'bob', bob);
    peer.extension.direct.announceKey();
    await until(() => pin(a, peer.publicKey));
    gate.resolve();
    assert.equal((await until(() => read(peer, sent.conversation, waiting.id))).untrustedText, 'Old outbox, new packet');
    await delivered(a, waiting);
    assert.ok(packets.length && packets.every(p => p.box.startsWith(HYBRID_PREFIX)));
    const fresh = await tool(a, 'dm_send', { conversation: sent.conversation, text: 'Written after the upgrade' });
    await until(() => read(peer, sent.conversation, fresh.id));
    for (const node of [a, peer]) {
      assert.ok(node.store.reader.prepare('SELECT ciphertext FROM rocket_dm_messages WHERE id=?').get(fresh.id)
        .ciphertext.startsWith(LOCAL_PREFIX));
    }
  } finally {
    gate.resolve();
  }
});
