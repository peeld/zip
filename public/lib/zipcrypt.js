// zipcrypt.js — decrypting zip entries: traditional PKWARE encryption
// ("ZipCrypto": `zip -e`, Windows, 7-Zip's default for .zip) and WinZip AES
// (AE-1 / AE-2 with AES-128 / 192 / 256: WinZip, 7-Zip -mem=AES256). No DOM.
//
//   const z = zipCryptoInit(passwordBytes, header12);   // { keys, check }: check against the CRC / time byte
//   plain = data.stream().pipeThrough(zipCryptoStream(z.keys));
//   const k = await aesKeys(passwordBytes, salt, strength);   // { key, macKey, verifier }: verifier against 2 stored bytes
//   plain = data.stream().pipeThrough(aesStream(k.key, k.macKey, mac, name));   // errors at the end if the MAC is wrong
//
// AES-CTR is ours, not crypto.subtle's: WinZip's counter is a little-endian
// number in the first 8 bytes of the block (Gladman's fileenc.c), WebCrypto's
// a big-endian one at the end, so the two part after the first block.
// PBKDF2 uses crypto.subtle when there is one (not over plain http to a LAN
// address), else HMAC-SHA1 from lib/hash.js.
import { CRC_TABLE } from './crc32.js';
import { hasher } from './hash.js';

// ---------------------------------------------------------------- ZipCrypto (APPNOTE.TXT 6.1)

const ZC_INIT = [0x12345678, 0x23456789, 0x34567890];

/**
 * Keys after the password and the 12-byte encryption header. `check` is the
 * header's last byte, decrypted: the high byte of the CRC (or, with a data
 * descriptor, of the DOS time) when the password is right; 1 in 256 wrong
 * passwords pass this too.
 */
export function zipCryptoInit(password, header) {
  let [k0, k1, k2] = ZC_INIT;
  const update = (c) => {
    k0 = CRC_TABLE[(k0 ^ c) & 0xff] ^ (k0 >>> 8);
    k1 = (Math.imul((k1 + (k0 & 0xff)) | 0, 134775813) + 1) | 0;
    k2 = CRC_TABLE[(k2 ^ (k1 >>> 24)) & 0xff] ^ (k2 >>> 8);
  };
  for (const c of password) update(c);
  let c = 0;
  for (const b of header) {
    const t = (k2 | 2) & 0xffff;
    c = b ^ ((Math.imul(t, t ^ 1) >>> 8) & 0xff);
    update(c);
  }
  return { keys: [k0, k1, k2], check: c };
}

/** Decrypts the rest of the entry (after the header), from the keys zipCryptoInit returned. */
export function zipCryptoStream(keys) {
  let [k0, k1, k2] = keys;
  return new TransformStream({
    transform(chunk, ctl) {
      const out = new Uint8Array(chunk.length);
      for (let i = 0; i < chunk.length; i++) {
        const t = (k2 | 2) & 0xffff;
        const c = chunk[i] ^ ((Math.imul(t, t ^ 1) >>> 8) & 0xff);
        out[i] = c;
        k0 = CRC_TABLE[(k0 ^ c) & 0xff] ^ (k0 >>> 8);
        k1 = (Math.imul((k1 + (k0 & 0xff)) | 0, 134775813) + 1) | 0;
        k2 = CRC_TABLE[(k2 ^ (k1 >>> 24)) & 0xff] ^ (k2 >>> 8);
      }
      ctl.enqueue(out);
    },
  });
}

// ---------------------------------------------------------------- AES (FIPS-197), encryption only (lib/rarcrypt.js decrypts)

export const SBOX = new Uint8Array(256);
const T0 = new Int32Array(256), T1 = new Int32Array(256), T2 = new Int32Array(256), T3 = new Int32Array(256);
{
  // p steps through GF(2^8) multiplying by 3, q dividing by 3, so q = 1/p.
  const rot = (x, n) => ((x << n) | (x >> (8 - n))) & 0xff;
  let p = 1, q = 1;
  do {
    p = (p ^ (p << 1) ^ (p & 0x80 ? 0x1b : 0)) & 0xff;
    q ^= q << 1; q ^= q << 2; q ^= q << 4; q &= 0xff;
    if (q & 0x80) q ^= 0x09;
    SBOX[p] = q ^ rot(q, 1) ^ rot(q, 2) ^ rot(q, 3) ^ rot(q, 4) ^ 0x63;
  } while (p !== 1);
  SBOX[0] = 0x63;
  for (let x = 0; x < 256; x++) {
    const s = SBOX[x], s2 = (s << 1) ^ (s & 0x80 ? 0x11b : 0), s3 = s2 ^ s;
    const w = (s2 << 24) | (s << 16) | (s << 8) | s3; // one column of MixColumns(SubBytes)
    T0[x] = w;
    T1[x] = (w >>> 8) | (w << 24);
    T2[x] = (w >>> 16) | (w << 16);
    T3[x] = (w >>> 24) | (w << 8);
  }
}

/** Round keys for a 16, 24 or 32-byte key, as big-endian words. */
export function expandKey(key) {
  const nk = key.length >> 2;
  if (![4, 6, 8].includes(nk) || key.length & 3) throw new Error('AES keys are 16, 24 or 32 bytes');
  const w = new Int32Array(4 * (nk + 7));
  for (let i = 0; i < nk; i++) w[i] = (key[4 * i] << 24) | (key[4 * i + 1] << 16) | (key[4 * i + 2] << 8) | key[4 * i + 3];
  let rcon = 1;
  for (let i = nk; i < w.length; i++) {
    let t = w[i - 1];
    if (i % nk === 0) { // RotWord, SubWord, Rcon
      t = ((SBOX[(t >>> 16) & 255] << 24) | (SBOX[(t >>> 8) & 255] << 16) | (SBOX[t & 255] << 8) | SBOX[t >>> 24]) ^ (rcon << 24);
      rcon = (rcon << 1) ^ (rcon & 0x80 ? 0x11b : 0);
    } else if (nk > 6 && i % nk === 4) {
      t = (SBOX[t >>> 24] << 24) | (SBOX[(t >>> 16) & 255] << 16) | (SBOX[(t >>> 8) & 255] << 8) | SBOX[t & 255];
    }
    w[i] = w[i - nk] ^ t;
  }
  return w;
}

/** Encrypt one block (four big-endian words) with round keys `w` into `out`. */
function encryptBlock(w, s0, s1, s2, s3, out) {
  const rounds = (w.length >> 2) - 1;
  s0 ^= w[0]; s1 ^= w[1]; s2 ^= w[2]; s3 ^= w[3];
  let k = 4;
  for (let r = 1; r < rounds; r++, k += 4) {
    const t0 = T0[s0 >>> 24] ^ T1[(s1 >>> 16) & 255] ^ T2[(s2 >>> 8) & 255] ^ T3[s3 & 255] ^ w[k];
    const t1 = T0[s1 >>> 24] ^ T1[(s2 >>> 16) & 255] ^ T2[(s3 >>> 8) & 255] ^ T3[s0 & 255] ^ w[k + 1];
    const t2 = T0[s2 >>> 24] ^ T1[(s3 >>> 16) & 255] ^ T2[(s0 >>> 8) & 255] ^ T3[s1 & 255] ^ w[k + 2];
    s3 = T0[s3 >>> 24] ^ T1[(s0 >>> 16) & 255] ^ T2[(s1 >>> 8) & 255] ^ T3[s2 & 255] ^ w[k + 3];
    s0 = t0; s1 = t1; s2 = t2;
  }
  const S = SBOX;
  out[0] = ((S[s0 >>> 24] << 24) | (S[(s1 >>> 16) & 255] << 16) | (S[(s2 >>> 8) & 255] << 8) | S[s3 & 255]) ^ w[k];
  out[1] = ((S[s1 >>> 24] << 24) | (S[(s2 >>> 16) & 255] << 16) | (S[(s3 >>> 8) & 255] << 8) | S[s0 & 255]) ^ w[k + 1];
  out[2] = ((S[s2 >>> 24] << 24) | (S[(s3 >>> 16) & 255] << 16) | (S[(s0 >>> 8) & 255] << 8) | S[s1 & 255]) ^ w[k + 2];
  out[3] = ((S[s3 >>> 24] << 24) | (S[(s0 >>> 16) & 255] << 16) | (S[(s1 >>> 8) & 255] << 8) | S[s2 & 255]) ^ w[k + 3];
}

const be = (b, i) => (b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3];
const bswap = (x) => ((x & 0xff) << 24) | ((x & 0xff00) << 8) | ((x >>> 8) & 0xff00) | (x >>> 24);

/** One block, for the tests (FIPS-197 appendix C). */
export function aesEncryptBlock(key, block) {
  const out = new Int32Array(4);
  encryptBlock(expandKey(key), be(block, 0), be(block, 4), be(block, 8), be(block, 12), out);
  const b = new Uint8Array(16);
  out.forEach((x, j) => { b[4 * j] = x >>> 24; b[4 * j + 1] = x >>> 16; b[4 * j + 2] = x >>> 8; b[4 * j + 3] = x; });
  return b;
}

/**
 * WinZip's AES-CTR: XORs data with the key stream, block 1 first, the counter
 * a little-endian 64-bit number at the start of the block. The same both ways.
 * Returns a function from one chunk to the next.
 */
export function aesCtr(key) {
  const w = expandKey(key);
  const ks = new Uint8Array(16), out = new Int32Array(4);
  let lo = 0, hi = 0, pos = 16;
  const next = () => {
    lo = (lo + 1) | 0;
    if (lo === 0) hi = (hi + 1) | 0;
    encryptBlock(w, bswap(lo), bswap(hi), 0, 0, out);
  };
  return (data) => {
    const n = data.length, res = new Uint8Array(n);
    let i = 0;
    while (pos < 16 && i < n) res[i] = data[i++] ^ ks[pos++]; // the rest of the last chunk's block
    for (; i + 16 <= n; i += 16) { // whole blocks
      next();
      for (let j = 0, o = i; j < 4; j++, o += 4) {
        const x = out[j];
        res[o] = data[o] ^ (x >>> 24); res[o + 1] = data[o + 1] ^ (x >>> 16);
        res[o + 2] = data[o + 2] ^ (x >>> 8); res[o + 3] = data[o + 3] ^ x;
      }
    }
    if (i < n) { // start a block for the next chunk
      next();
      for (let j = 0; j < 4; j++) {
        const x = out[j];
        ks[4 * j] = x >>> 24; ks[4 * j + 1] = x >>> 16; ks[4 * j + 2] = x >>> 8; ks[4 * j + 3] = x;
      }
      for (pos = 0; i < n;) res[i] = data[i++] ^ ks[pos++];
    }
    return res;
  };
}

// ---------------------------------------------------------------- HMAC-SHA1, PBKDF2

/** Streaming HMAC-SHA1: { update(bytes), digest() }. */
export function hmacSha1(key) {
  if (key.length > 64) { const h = hasher('sha1'); h.update(key); key = h.digest(); }
  const pad = (x) => { const b = new Uint8Array(64); b.set(key); for (let i = 0; i < 64; i++) b[i] ^= x; return b; };
  const inner = hasher('sha1');
  inner.update(pad(0x36));
  return {
    update: (d) => inner.update(d),
    digest() {
      const outer = hasher('sha1');
      outer.update(pad(0x5c));
      outer.update(inner.digest());
      return outer.digest();
    },
  };
}

/** PBKDF2-HMAC-SHA1 in JS (RFC 8018), for when there is no crypto.subtle. */
export function pbkdf2Sha1(password, salt, iterations, len) {
  const out = new Uint8Array(len);
  const hmac = (d) => { const h = hmacSha1(password); h.update(d); return h.digest(); };
  for (let i = 1, o = 0; o < len; i++, o += 20) {
    const s = new Uint8Array(salt.length + 4);
    s.set(salt);
    new DataView(s.buffer).setUint32(salt.length, i);
    let u = hmac(s);
    const t = u.slice();
    for (let j = 1; j < iterations; j++) {
      u = hmac(u);
      for (let k = 0; k < 20; k++) t[k] ^= u[k];
    }
    out.set(t.subarray(0, len - o), o);
  }
  return out;
}

async function pbkdf2(password, salt, iterations, len) {
  const subtle = globalThis.crypto?.subtle;
  if (subtle && password.length) {
    try {
      const k = await subtle.importKey('raw', password, 'PBKDF2', false, ['deriveBits']);
      return new Uint8Array(await subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-1', salt, iterations }, k, len * 8));
    } catch { /* fall back to ours */ }
  }
  return pbkdf2Sha1(password, salt, iterations, len);
}

// ---------------------------------------------------------------- WinZip AES (AE-1 / AE-2)

/** Bytes of salt for AES strength 1, 2, 3 (128, 192, 256-bit keys). */
export const aesSaltSize = (strength) => 4 * (strength + 1);
export const AES_MAC_SIZE = 10;

/** The keys from the password and the entry's salt: { key, macKey, verifier (2 bytes) }. */
export async function aesKeys(password, salt, strength) {
  const n = 8 * (strength + 1);
  const d = await pbkdf2(password, salt, 1000, 2 * n + 2);
  return { key: d.slice(0, n), macKey: d.slice(n, 2 * n), verifier: d.slice(2 * n) };
}

/** The longest password, in bytes: 7-Zip and WinZip take no more. */
export const AES_PASSWORD_MAX = 99;

/** For a new AES-256 entry: { head (salt and password verifier, goes before the data), key, macKey }. */
export async function newAesKeys(password) {
  const salt = crypto.getRandomValues(new Uint8Array(aesSaltSize(3)));
  const { key, macKey, verifier } = await aesKeys(password, salt, 3);
  const head = new Uint8Array(salt.length + 2);
  head.set(salt);
  head.set(verifier, salt.length);
  return { head, key, macKey };
}

/** Encrypts an entry's data, with the MAC after it: what aesStream undoes. Never use a key twice: CTR gives the data away. */
export function aesSealStream(key, macKey) {
  const xor = aesCtr(key);
  const h = hmacSha1(macKey);
  return new TransformStream({
    transform(chunk, ctl) {
      const out = xor(chunk);
      h.update(out);
      ctl.enqueue(out);
    },
    flush(ctl) { ctl.enqueue(h.digest().slice(0, AES_MAC_SIZE)); },
  });
}

/**
 * Decrypts an entry's data (between the password verifier and the MAC). The
 * MAC (HMAC-SHA1 of the encrypted data, first 10 bytes) is checked at the end:
 * the stream errors if it's wrong.
 */
export function aesStream(key, macKey, mac, name) {
  const xor = aesCtr(key);
  const h = hmacSha1(macKey);
  return new TransformStream({
    transform(chunk, ctl) {
      h.update(chunk);
      ctl.enqueue(xor(chunk));
    },
    flush() {
      const d = h.digest();
      if (!mac.every((b, i) => b === d[i])) throw new Error(`${name}: the AES authentication code doesn't match: the archive is corrupt`);
    },
  });
}
