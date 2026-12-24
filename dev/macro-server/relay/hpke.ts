// HPKE (RFC 9180) for the tests only: Auth mode, X25519, HKDF-SHA256 and
// ChaCha20-Poly1305, like `src-tauri/src/connect/sealed.rs`. Bun has no
// ChaCha20-Poly1305 in `node:crypto`. Not constant time: never use it with a real key.
import { createHmac, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, timingSafeEqual } from 'node:crypto';

const INFO = Buffer.from('macro-server-1/sealed');
const KEM = Buffer.concat([Buffer.from('KEM'), Buffer.from([0, 0x20])]);
const SUITE = Buffer.concat([Buffer.from('HPKE'), Buffer.from([0, 0x20, 0, 1, 0, 3])]);
const none = Buffer.alloc(0);

const hmac = (key: Uint8Array, ...data: Uint8Array[]) => {
  const hash = createHmac('sha256', key);
  for (const part of data) hash.update(part);
  return hash.digest();
};
const extract = (suite: Buffer, salt: Uint8Array, label: string, input: Uint8Array) =>
  hmac(salt.length ? salt : Buffer.alloc(32), Buffer.from('HPKE-v1'), suite, Buffer.from(label), input);
// Every output fits in one block of SHA-256.
const expand = (suite: Buffer, key: Uint8Array, label: string, info: Uint8Array, length: number) =>
  hmac(key, Buffer.from([0, length]), Buffer.from('HPKE-v1'), suite, Buffer.from(label), info, Buffer.from([1])).subarray(0, length);

const rotate = (value: number, bits: number) => (value << bits) | (value >>> (32 - bits));

function block(key: Buffer, counter: number, nonce: Buffer) {
  const start = new Int32Array(16);
  start.set([0x61707865, 0x3320646e, 0x79622d32, 0x6b206574]);
  for (let i = 0; i < 8; i++) start[4 + i] = key.readInt32LE(4 * i);
  start[12] = counter;
  for (let i = 0; i < 3; i++) start[13 + i] = nonce.readInt32LE(4 * i);
  const s = start.slice();
  const quarter = (a: number, b: number, c: number, d: number) => {
    s[a] += s[b]; s[d] = rotate(s[d] ^ s[a], 16);
    s[c] += s[d]; s[b] = rotate(s[b] ^ s[c], 12);
    s[a] += s[b]; s[d] = rotate(s[d] ^ s[a], 8);
    s[c] += s[d]; s[b] = rotate(s[b] ^ s[c], 7);
  };
  for (let round = 0; round < 10; round++) {
    for (let i = 0; i < 4; i++) quarter(i, 4 + i, 8 + i, 12 + i);
    for (let i = 0; i < 4; i++) quarter(i, 4 + (i + 1) % 4, 8 + (i + 2) % 4, 12 + (i + 3) % 4);
  }
  const out = Buffer.alloc(64);
  for (let i = 0; i < 16; i++) out.writeInt32LE((s[i] + start[i]) | 0, 4 * i);
  return out;
}

function stream(key: Buffer, nonce: Buffer, data: Uint8Array) {
  const out = Buffer.from(data);
  for (let offset = 0; offset < out.length; offset += 64) {
    const pad = block(key, 1 + offset / 64, nonce);
    for (let i = 0; i < 64 && offset + i < out.length; i++) out[offset + i] ^= pad[i];
  }
  return out;
}

const little = (bytes: Uint8Array) => BigInt('0x' + (Buffer.from(bytes).reverse().toString('hex') || '0'));

function tag(key: Buffer, nonce: Buffer, aad: Uint8Array, ciphertext: Uint8Array) {
  const once = block(key, 0, nonce);
  const r = little(once.subarray(0, 16)) & 0x0ffffffc0ffffffc0ffffffc0fffffffn;
  const padded = (data: Uint8Array) => [data, Buffer.alloc((16 - data.length % 16) % 16)];
  const lengths = Buffer.alloc(16);
  lengths.writeUInt32LE(aad.length, 0);
  lengths.writeUInt32LE(ciphertext.length, 8);
  const message = Buffer.concat([...padded(aad), ...padded(ciphertext), lengths]);
  let sum = 0n;
  for (let i = 0; i < message.length; i += 16) {
    sum = (sum + little(message.subarray(i, i + 16)) + (1n << 128n)) * r % ((1n << 130n) - 5n);
  }
  const value = (sum + little(once.subarray(16, 32))) & ((1n << 128n) - 1n);
  return Buffer.from(value.toString(16).padStart(32, '0'), 'hex').reverse();
}

const publicKey = (x: string) => createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x }, format: 'jwk' });
const raw = (text: string) => Buffer.from(text, 'base64url');

export interface KeyPair { public: string; private: string }
export function keyPair(): KeyPair {
  const { x, d } = generateKeyPairSync('x25519').privateKey.export({ format: 'jwk' });
  return { public: x!, private: d! };
}
function agree(own: KeyPair, peer: string) {
  const privateKey = createPrivateKey({ key: { kty: 'OKP', crv: 'X25519', x: own.public, d: own.private }, format: 'jwk' });
  return diffieHellman({ privateKey, publicKey: publicKey(peer) });
}

function schedule(shared: Buffer[], encapsulated: string, recipient: string, sender: string) {
  const context = Buffer.concat([raw(encapsulated), raw(recipient), raw(sender)]);
  const secret = expand(KEM, extract(KEM, none, 'eae_prk', Buffer.concat(shared)), 'shared_secret', context, 32);
  const info = Buffer.concat([Buffer.from([2]), extract(SUITE, none, 'psk_id_hash', none), extract(SUITE, none, 'info_hash', INFO)]);
  const key = extract(SUITE, secret, 'secret', none);
  return { key: expand(SUITE, key, 'key', info, 32), nonce: expand(SUITE, key, 'base_nonce', info, 12) };
}

export function seal(own: KeyPair, recipient: string, aad: string, message: string) {
  const ephemeral = keyPair();
  const { key, nonce } = schedule([agree(ephemeral, recipient), agree(own, recipient)], ephemeral.public, recipient, own.public);
  const ciphertext = stream(key, nonce, Buffer.from(message));
  return { encapsulatedKey: ephemeral.public,
    ciphertext: Buffer.concat([ciphertext, tag(key, nonce, Buffer.from(aad), ciphertext)]).toString('base64') };
}

/** Throws the code of the native command when anything was changed. */
export function open(own: KeyPair, sender: string, encapsulated: string, aad: string, sealed: string) {
  const { key, nonce } = schedule([agree(own, encapsulated), agree(own, sender)], encapsulated, own.public, sender);
  const bytes = Buffer.from(sealed, 'base64');
  const ciphertext = bytes.subarray(0, -16);
  if (bytes.length < 16 || !timingSafeEqual(bytes.subarray(-16), tag(key, nonce, Buffer.from(aad), ciphertext))) throw 'integrity_failed';
  return stream(key, nonce, ciphertext).toString();
}
