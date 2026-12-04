import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { ml_kem768_x25519 as xwing } from '@noble/post-quantum/hybrid.js';

// Official X-Wing test vectors (draft-connolly-cfrg-xwing-kem-10, Appendix C): the library must produce exactly the
// standard keys, ciphertexts and shared secrets, so Rocket's hybrid encryption is the real X-Wing.
const vectors = JSON.parse(readFileSync(new URL('./vectors/xwing-draft-10.json', import.meta.url)));
const hex = value => Buffer.from(value, 'hex');
const same = (actual, expected) => assert.equal(Buffer.from(actual).toString('hex'), expected);

test('X-Wing matches the official test vectors', () => {
  assert.equal(vectors.length, 3);
  for (const v of vectors) {
    same(xwing.keygen(hex(v.seed)).publicKey, v.pk);
    same(xwing.getPublicKey(hex(v.sk)), v.pk);
    const { cipherText, sharedSecret } = xwing.encapsulate(hex(v.pk), hex(v.eseed));
    same(cipherText, v.ct);
    same(sharedSecret, v.ss);
    same(xwing.decapsulate(hex(v.ct), hex(v.sk)), v.ss);
  }
});
