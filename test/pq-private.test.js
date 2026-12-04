import assert from 'node:assert/strict';
import test from 'node:test';
import { DirectCrypto, HYBRID_PREFIX, LOCAL_PREFIX, MAX_PLAIN, readKeyAdvertisement } from '../src/direct-crypto.js';
import { fixture, tool, until, wallet } from './fixture.js';

const publicKeyOf = identity => identity.publicKey.toString('hex');
const advertised = (crypto, identity) => crypto.advertisement(identity.sign.bind(identity));
const pins = node => node.store.reader.prepare('SELECT generation,public_key FROM rocket_dm_keys WHERE author=?');
const outbound = (node, packets = []) => {
  node.transport.on('message', (channel, e) => {
    if (e.from === node.publicKey && e.message.t === 'rocket_dm') packets.push({ channel, box: e.message.box });
  });
  return packets;
};

function flip(encoded, offset) {
  const bytes = Buffer.from(encoded.slice(HYBRID_PREFIX.length), 'base64url');
  bytes[offset] ^= 1;
  return HYBRID_PREFIX + bytes.toString('base64url');
}

function signAdvertisement(identity, advertisement, generation, publicKey) {
  const body = Buffer.concat([Buffer.from('intercom-rocket/pq-dm/key/v1'),
    Buffer.from(JSON.stringify([publicKeyOf(identity), generation, publicKey]))]);
  return { ...advertisement, generation, publicKey, signature: identity.sign(body).toString('base64url') };
}

test('X-Wing packets enforce canonical encoding, length, recipient binding and authenticated contents', t => {
  const identity = wallet(), other = wallet();
  const recipient = publicKeyOf(identity);
  const crypto = new DirectCrypto(identity), wrong = new DirectCrypto(other);
  t.after(() => { crypto.close(); wrong.close(); });
  const { publicKey } = readKeyAdvertisement(advertised(crypto, identity), recipient);
  assert.equal(publicKey.length, 1216);
  const value = { text: 'a'.repeat(MAX_PLAIN - 11) };
  assert.equal(Buffer.byteLength(JSON.stringify(value)), MAX_PLAIN);
  const packet = crypto.sealWire(value, recipient, publicKey);
  assert.ok(packet.startsWith(HYBRID_PREFIX));
  assert.equal(Buffer.from(packet.slice(HYBRID_PREFIX.length), 'base64url').length, 1120 + 24 + 16 + MAX_PLAIN);
  assert.deepEqual(crypto.openWire(packet), value);
  assert.notEqual(crypto.sealWire(value, recipient, publicKey), packet);
  assert.equal(wrong.openWire(packet), null);
  assert.equal(crypto.openWire(crypto.sealWire(value, publicKeyOf(other), publicKey)), null);
  for (const offset of [0, 1088, 1120, 1144, 1159 + MAX_PLAIN]) {
    assert.equal(crypto.openWire(flip(packet, offset)), null, 'byte ' + offset);
  }
  for (const invalid of [packet + 'A', packet + '=', packet.slice(0, 100), 'pq2.' + packet.slice(4), 'pq1.' + 'A'.repeat(8192)]) {
    assert.equal(crypto.openWire(invalid), null);
  }
  assert.throws(() => crypto.sealWire({ text: value.text + 'a' }, recipient, publicKey), { code: 'too_large' });
  assert.deepEqual(crypto.openWire(crypto.sealWire(value, recipient)), value);
  const stored = crypto.sealLocal(value);
  assert.ok(stored.startsWith(LOCAL_PREFIX));
  assert.deepEqual(crypto.openLocal(stored), value);
  assert.equal(wrong.openLocal(stored), null);
  assert.equal(crypto.openWire(stored), null);
  assert.equal(crypto.openLocal(packet), null);
});

test('signed keys pin across restarts and a pin learned while joining replaces a queued classic delivery', { timeout: 25_000 }, async t => {
  const env = await fixture(t);
  const identity = wallet(), peer = wallet(), nextIdentity = wallet();
  const key = publicKeyOf(peer);
  let a = await env.node('sender', { wallet: identity });
  const queued = await tool(a, 'dm_send', { key, text: 'Queued before discovery' });
  assert.equal(queued.encryption, 'classic');
  assert.ok(a.store.reader.prepare('SELECT ciphertext FROM rocket_dm_outbox').get().ciphertext.startsWith(LOCAL_PREFIX));
  const packets = outbound(a);
  const joinChannel = a.transport.join.bind(a.transport);
  const gate = Promise.withResolvers();
  t.after(gate.resolve);
  a.transport.join = async (channel, policy) => {
    if (channel === 'soc/d/' + key) await gate.promise;
    return joinChannel(channel, policy);
  };
  const b = await env.node('peer', { wallet: peer });
  try {
    await until(() => pins(a).get(key));
    await until(() => pins(b).get(a.publicKey));
  } finally {
    gate.resolve();
  }
  await until(async () => (await tool(b, 'dm_conversations', { requests: true })).conversations.length);
  await until(async () => (await tool(a, 'dm_messages', { conversation: queued.conversation })).messages[0].delivery === 'delivered');
  assert.ok(packets.length && packets.every(p => p.box.startsWith(HYBRID_PREFIX)));
  assert.equal((await tool(a, 'dm_conversations')).conversations[0].encryption, 'post-quantum');

  const crypto = new DirectCrypto(peer), next = new DirectCrypto(nextIdentity);
  t.after(() => { crypto.close(); next.close(); });
  const first = advertised(crypto, peer);
  const nextKey = advertised(next, nextIdentity).publicKey;
  const valid = signAdvertisement(peer, first, 2, nextKey);
  const malformed = signAdvertisement(peer, first, 3, Buffer.alloc(1216).toString('base64url'));
  let received = 0;
  a.transport.on('message', (channel, e) => {
    if (channel === 'soc/x' && e.from === key && e.message.t === 'rocket_dm_key') received++;
  });
  const send = message => assert.ok(b.transport.send('soc/x', message));
  send({ ...valid, signature: first.signature });
  send({ ...valid, publicKey: valid.publicKey.slice(1) });
  send(malformed);
  await until(() => received >= 3);
  a.extension.network.flush('public');
  assert.equal(pins(a).get(key).generation, 1);
  send(valid);
  await until(() => pins(a).get(key)?.generation === 2);
  assert.equal(Buffer.from(pins(a).get(key).public_key).toString('base64url'), nextKey);
  send(first);
  send(signAdvertisement(peer, first, 2, first.publicKey));
  send(malformed);
  await until(() => received >= 7);
  a.extension.network.flush('public');
  assert.equal(pins(a).get(key).generation, 2);
  assert.equal(Buffer.from(pins(a).get(key).public_key).toString('base64url'), nextKey);
  send(signAdvertisement(peer, first, 4, nextKey));
  await until(() => pins(a).get(key).generation === 4);
  assert.equal(a.store.reader.prepare('SELECT count(*) AS n FROM rocket_dm_keys').get().n, 1);
  await a.close();
  await a.transport.close();
  a = await env.node('sender', { wallet: identity });
  assert.equal(pins(a).get(key).generation, 4);
  const after = outbound(a);
  const result = await tool(a, 'dm_send', { conversation: queued.conversation, text: 'Still pinned' });
  assert.equal(result.encryption, 'post-quantum');
  await until(() => after.length);
  assert.ok(after.every(p => p.box.startsWith(HYBRID_PREFIX)));
});

test('separate data directories with the same identity advertise the same X-Wing key', async t => {
  const env = await fixture(t);
  const identity = wallet();
  const a = await env.node('first', { wallet: identity });
  const b = await env.node('second', { wallet: identity });
  const c = await env.node('different');
  const sent = node => {
    let advertisement;
    node.transport.on('message', (channel, e) => {
      if (channel === 'soc/x' && e.from === node.publicKey && e.message.t === 'rocket_dm_key') advertisement = e.message;
    });
    node.extension.direct.announceKey();
    assert.ok(readKeyAdvertisement(advertisement, node.publicKey));
    return advertisement.publicKey;
  };
  assert.equal(sent(a), sent(b));
  assert.notEqual(sent(a), sent(c));
});

test('the inbox applies its per-author and overall limits before opening invalid packets', { timeout: 20_000 }, async t => {
  const env = await fixture(t);
  const node = await env.node('target');
  const network = node.extension.network;
  const spy = t.mock.method(DirectCrypto.prototype, 'openWire');
  const now = Math.floor(Date.now() / 60_000) * 60_000 + 5_000;
  network.now = () => now;
  function invalid(from, index, box) {
    network.onMessage(network.inbox, { ts: now, from, id: String(index), message: { t: 'rocket_dm', v: 1, box } });
  }
  for (let i = 0; i < 1000; i++) invalid('1'.repeat(64), i, 'pq1.' + 'x'.repeat(8192));
  network.flush('direct');
  assert.equal(spy.mock.callCount(), 0, 'oversize envelopes are dropped first');
  for (let i = 0; i < 1000; i++) invalid('2'.repeat(64), i, 'pq1.invalid');
  network.flush('direct');
  assert.equal(spy.mock.callCount(), 24, 'one author cannot monopolize decryption');
  const fake = Buffer.alloc(1120 + 24 + 16 + 1);
  fake[1088] = 9; // Valid X25519 public point with an invalid AEAD tag.
  const badTag = HYBRID_PREFIX + fake.toString('base64url');
  for (let i = 0; i < 1000; i++) invalid(i.toString(16).padStart(64, '0'), i, badTag);
  network.flush('direct');
  assert.equal(spy.mock.callCount(), 300, 'all admitted authors and packets are bounded per minute');
  for (const table of ['rocket_dm_conversations', 'rocket_dm_messages', 'rocket_dm_pending_changes', 'rocket_dm_keys']) {
    assert.equal(node.store.reader.prepare('SELECT count(*) AS n FROM ' + table).get().n, 0);
  }
});

test('a full key store evicts the oldest stranger key, never a contact, and new conversations keep working', { timeout: 25_000 }, async t => {
  const env = await fixture(t);
  const a = await env.node('owner');
  const db = a.store.writer;
  const fake = Buffer.alloc(1216);
  const contact = 'c'.repeat(64);
  db.exec('BEGIN');
  const insert = db.prepare('INSERT INTO rocket_dm_keys(author,generation,public_key,contact,learned) VALUES(?,?,?,?,?)');
  insert.run(contact, 1, fake, 1, 0);
  for (let i = 1; i < 20_000; i++) insert.run(i.toString(16).padStart(64, '0'), 1, fake, 0, i);
  db.exec('COMMIT');
  const count = () => a.store.reader.prepare('SELECT count(*) AS n FROM rocket_dm_keys').get().n;
  assert.equal(count(), 20_000);
  const fresh = wallet();
  const crypto = new DirectCrypto(fresh);
  t.after(() => crypto.close());
  a.extension.direct.receiveKey({ from: publicKeyOf(fresh), message: advertised(crypto, fresh) });
  assert.equal(count(), 20_000);
  assert.ok(pins(a).get(publicKeyOf(fresh)), 'new key stored');
  assert.ok(pins(a).get(contact), 'contact key kept');
  assert.equal(pins(a).get('1'.padStart(64, '0')), undefined, 'oldest stranger key evicted');
  // Sending to someone new still works while the store is full.
  const sent = await tool(a, 'dm_send', { key: publicKeyOf(wallet()), text: 'Hello' });
  assert.equal(sent.encryption, 'classic');
});
