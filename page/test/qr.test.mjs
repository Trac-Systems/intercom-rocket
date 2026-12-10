// QR codes for the tip popover (vendor/qr.js, a port of Nayuki's generator). The fixed hashes below were checked
// module for module against an independent encoder (npm `qrcode`, same version, level and mask).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { qrEncode, qrPath } from '../vendor/qr.js';

const sha = (s) => createHash('sha256').update(s).digest('hex');
const ADDR = 'trac1vcund30tfu24d9l9gwf5phwrfs6gneyepczqp70z8eq4d0nz8hf2v9xkkj';

test('a Trac address: version 5 (37 modules), stable output', () => {
  const q = qrEncode(ADDR, 'M');
  assert.deepEqual([q.size, q.version, q.mask], [37, 5, 2]);
  assert.equal(sha(qrPath(q, 2)), 'c304895988989ffeb10252b304c086db1eed6514e5223506265008c510a36cf6');
});

test('finder patterns in three corners, quiet outside', () => {
  const q = qrEncode('hello', 'M', { boost: false });
  assert.deepEqual([q.size, q.version, q.mask], [21, 1, 0]);
  assert.equal(sha(qrPath(q, 0)), 'ad2481b097697a990e1e42f402bc94ddf7ad8cc1f95667e3b5ba2aae85083ed3');
  for (const [x, y] of [[0, 0], [20, 0], [0, 20], [6, 6], [14, 6], [6, 14]]) assert.ok(q.get(x, y), `dark at ${x},${y}`);
  for (const [x, y] of [[7, 7], [13, 7], [7, 13], [-1, 0], [21, 3]]) assert.equal(q.get(x, y), false, `light at ${x},${y}`);
});

test('longer text grows the version; too long throws', () => {
  assert.ok(qrEncode('x'.repeat(300)).version > 5);
  assert.throws(() => qrEncode('x'.repeat(4000)), /too long/);
});
