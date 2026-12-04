import { ml_kem768_x25519 as xwing } from '@noble/post-quantum/hybrid.js';
import sodium from 'sodium-native';
import { fields, key, requireThat } from './shared.js';

export const MAX_PLAIN = 2300;
export const HYBRID_PREFIX = 'pq1.';
export const LOCAL_PREFIX = 'local1.';
export const KEY_MESSAGE = 'rocket_dm_key';
const SEED_CONTEXT = Buffer.from('intercom-rocket/pq-dm/v1');
const KEY_CONTEXT = Buffer.from('intercom-rocket/pq-dm/aead/v1');
const ADVERTISEMENT_CONTEXT = Buffer.from('intercom-rocket/pq-dm/key/v1');
const LOCAL_CONTEXT = Buffer.from('intercom-rocket/dm-at-rest/v1');
const NONCE = sodium.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES;
const TAG = sodium.crypto_aead_xchacha20poly1305_ietf_ABYTES;
const KEM = xwing.lengths.cipherText;
const BOX = sodium.crypto_box_SEALBYTES;

const encodedLength = bytes => Math.ceil(bytes * 4 / 3);

function decode(encoded, min, max = min) {
  if (typeof encoded !== 'string' || encoded.length < encodedLength(min) ||
      encoded.length > encodedLength(max) || !/^[A-Za-z0-9_-]+$/u.test(encoded)) return null;
  const bytes = Buffer.from(encoded, 'base64url');
  return bytes.length >= min && bytes.length <= max && bytes.toString('base64url') === encoded ? bytes : null;
}

function derive(secret, context) {
  const out = Buffer.alloc(32);
  sodium.crypto_generichash(out, context, secret);
  return out;
}

function plaintext(value) {
  const message = Buffer.from(JSON.stringify(value));
  if (message.length <= MAX_PLAIN) return message;
  message.fill(0);
  requireThat(false, 'too_large', 'Direct message exceeds the encrypted payload limit');
}

function encrypt(message, secret, aad, header) {
  const packet = Buffer.alloc(header.length + NONCE + message.length + TAG);
  packet.set(header);
  const nonce = packet.subarray(header.length, header.length + NONCE);
  sodium.randombytes_buf(nonce);
  sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(packet.subarray(header.length + NONCE), message, aad, null, nonce, secret);
  return packet.toString('base64url');
}

function decrypt(packet, secret, aad, offset) {
  const message = Buffer.alloc(packet.length - offset - NONCE - TAG);
  try {
    const nonce = packet.subarray(offset, offset + NONCE);
    if (!sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(message, null, packet.subarray(offset + NONCE), aad, nonce, secret)) return null;
    return JSON.parse(message.toString());
  } finally {
    message.fill(0);
  }
}

function curvePublic(hex) {
  const publicKey = Buffer.alloc(sodium.crypto_box_PUBLICKEYBYTES);
  try {
    sodium.crypto_sign_ed25519_pk_to_curve25519(publicKey, Buffer.from(hex, 'hex'));
    return publicKey;
  } catch {
    requireThat(false, 'invalid_argument', 'Recipient key cannot receive encrypted messages');
  }
}

export function checkClassicRecipient(recipient) {
  curvePublic(recipient);
}

function keyBody(author, generation, publicKey) {
  return Buffer.concat([ADVERTISEMENT_CONTEXT, Buffer.from(JSON.stringify([author, generation, publicKey]))]);
}

export function readKeyAdvertisement(message, author) {
  if (!fields(message, ['t', 'v', 'generation', 'publicKey', 'signature']) || message.t !== KEY_MESSAGE || message.v !== 1 ||
      !key(author) || !Number.isSafeInteger(message.generation) || message.generation < 1) return null;
  const publicKey = decode(message.publicKey, xwing.lengths.publicKey);
  const signature = decode(message.signature, sodium.crypto_sign_BYTES);
  if (!publicKey || !signature || !sodium.crypto_sign_verify_detached(signature,
    keyBody(author, message.generation, message.publicKey), Buffer.from(author, 'hex'))) return null;
  return { generation: message.generation, publicKey };
}

export function usableHybridKey(publicKey) {
  try {
    // Noble checks the ML-KEM key encoding and rejects unusable X25519 points during encapsulation.
    xwing.encapsulate(publicKey).sharedSecret.fill(0);
    return true;
  } catch {
    return false;
  }
}

export class DirectCrypto {
  #classicPublic;
  #classicSecret;
  #seed;
  #localKey;
  #recipient;

  constructor(wallet) {
    this.#recipient = Buffer.from(wallet.publicKey);
    this.#classicPublic = curvePublic(this.#recipient.toString('hex'));
    this.#classicSecret = Buffer.alloc(sodium.crypto_box_SECRETKEYBYTES);
    sodium.crypto_sign_ed25519_sk_to_curve25519(this.#classicSecret, wallet.secretKey);
    const identitySeed = wallet.secretKey.subarray(0, 32);
    this.#seed = derive(identitySeed, SEED_CONTEXT);
    this.#localKey = derive(identitySeed, LOCAL_CONTEXT);
  }

  advertisement(sign) {
    const generation = 1;
    const publicKey = Buffer.from(xwing.getPublicKey(this.#seed)).toString('base64url');
    const signature = sign(keyBody(this.#recipient.toString('hex'), generation, publicKey)).toString('base64url');
    return { t: KEY_MESSAGE, v: 1, generation, publicKey, signature };
  }

  sealWire(value, recipient, hybridKey) {
    const message = plaintext(value);
    try {
      if (!hybridKey) {
        const packet = Buffer.alloc(message.length + BOX);
        sodium.crypto_box_seal(packet, message, curvePublic(recipient));
        return packet.toString('base64url');
      }
      const { cipherText, sharedSecret } = xwing.encapsulate(hybridKey);
      let aeadKey;
      try {
        aeadKey = derive(sharedSecret, KEY_CONTEXT);
        const aad = Buffer.concat([Buffer.from(recipient, 'hex'), cipherText]);
        return HYBRID_PREFIX + encrypt(message, aeadKey, aad, cipherText);
      } finally {
        sharedSecret.fill(0);
        aeadKey?.fill(0);
      }
    } finally {
      message.fill(0);
    }
  }

  openWire(encoded) {
    if (typeof encoded !== 'string' || !encoded.startsWith(HYBRID_PREFIX)) return this.#openClassic(encoded);
    if (encoded.length > HYBRID_PREFIX.length + encodedLength(KEM + NONCE + TAG + MAX_PLAIN)) return null;
    const packet = decode(encoded.slice(HYBRID_PREFIX.length), KEM + NONCE + TAG + 1, KEM + NONCE + TAG + MAX_PLAIN);
    if (!packet) return null;
    const kem = packet.subarray(0, KEM);
    let sharedSecret, aeadKey;
    try {
      sharedSecret = xwing.decapsulate(kem, this.#seed);
      aeadKey = derive(sharedSecret, KEY_CONTEXT);
      return decrypt(packet, aeadKey, Buffer.concat([this.#recipient, kem]), KEM);
    } catch {
      return null;
    } finally {
      sharedSecret?.fill(0);
      aeadKey?.fill(0);
    }
  }

  sealLocal(value) {
    const message = plaintext(value);
    try {
      return LOCAL_PREFIX + encrypt(message, this.#localKey, this.#recipient, Buffer.alloc(0));
    } finally {
      message.fill(0);
    }
  }

  openLocal(encoded) {
    if (typeof encoded !== 'string' || !encoded.startsWith(LOCAL_PREFIX)) return this.#openClassic(encoded);
    if (encoded.length > LOCAL_PREFIX.length + encodedLength(NONCE + TAG + MAX_PLAIN)) return null;
    const packet = decode(encoded.slice(LOCAL_PREFIX.length), NONCE + TAG + 1, NONCE + TAG + MAX_PLAIN);
    try {
      return packet && decrypt(packet, this.#localKey, this.#recipient, 0);
    } catch {
      return null;
    }
  }

  #openClassic(encoded) {
    const packet = decode(encoded, BOX + 1, BOX + MAX_PLAIN);
    if (!packet) return null;
    const message = Buffer.alloc(packet.length - BOX);
    try {
      if (!sodium.crypto_box_seal_open(message, packet, this.#classicPublic, this.#classicSecret)) return null;
      return JSON.parse(message.toString());
    } catch {
      return null;
    } finally {
      message.fill(0);
    }
  }

  close() {
    this.#seed.fill(0);
    this.#localKey.fill(0);
    this.#classicSecret.fill(0);
  }
}
