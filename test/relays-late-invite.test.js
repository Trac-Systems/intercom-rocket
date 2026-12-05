import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fixture, tool, until } from './fixture.js';

const temp = join(import.meta.dirname, '..', '.tmp');
const memory = { tick: 75, presence: 250, missed: 2000, reconnect: 1600, publicHeartbeat: 600, publicExpiry: 1600,
  recordChunk: 150, recordHead: 450 };

test('an invitee who has not joined still sees a live private Relay as live long after the invite', { timeout: 65000 }, async t => {
  await mkdir(temp, { recursive: true });
  process.env.ROCKET_TEST_DIR = temp;
  const env = await fixture(t, { dhtPort: 7690, name: 'relay-late' });
  const options = { relayTiming: memory, batchMs: 25 };
  const a = await env.node('a', options);
  const b = await env.node('b', options);
  await until(() => a.transport.peerCount() >= 1 && b.transport.peerCount() >= 1, { timeout: 20000 });
  const { relay } = await tool(a, 'relay_start', { title: 'Late invite', kind: 'voice', audience: 'private', invite: [b.publicKey] });
  await until(() => b.extension.relays.row(relay.id), { timeout: 20000 });
  await delay(4 * (memory.publicExpiry + memory.reconnect));
  assert.equal((await tool(b, 'relay_show', { id: relay.id })).relay.state, 'live');
  const joined = await tool(b, 'relay_join', { id: relay.id });
  assert.equal(joined.relay.state, 'live');
});
