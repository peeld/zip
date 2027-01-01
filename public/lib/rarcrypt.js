// rarcrypt.js: what an encrypted RAR archive needs (lib/rar.js loads this for
// one): keys from a password, and AES in CBC mode, decryption only. No DOM.
//
//   const k = await rar5Keys(password, salt, log2);   // { key, macKey, check }: check against the 8 stored bytes
//   const k = rar4Keys(password, salt);               // { key, iv }: nothing to check them against
//   const open = aesCbc(key, iv); plain = open(data); // whole blocks of 16 bytes, one piece after another
//
// How it all fits together: docs/ref/formats.md, "RAR".
import { SBOX, expandKey } from './zipcrypt.js';
import { hasher } from './hash.js';
import { streamReader, toStream } from './source.js';

/** RAR itself cuts a password off here. */
const MAX_PASSWORD = 127;

// ---------------------------------------------------------------- AES (FIPS-197), decryption only

const INV = new Uint8Array(256);
const D0 = new Int32Array(256), D1 = new Int32Array(256), D2 = new Int32Array(256), D3 = new Int32Array(256);
{
  const twice = (x) => (x << 1) ^ (x & 0x80 ? 0x11b : 0);
  for (let x = 0; x < 256; x++) {
    const s = SBOX[x];
    INV[s] = x;
    // One column of InvMixColumns, for the byte that `s` stands for.
    const x2 = twice(x), x4 = twice(x2), x8 = twice(x4);
    const w = ((x8 ^ x4 ^ x2) << 24) | ((x8 ^ x) << 16) | ((x8 ^ x4 ^ x) << 8) | (x8 ^ x2 ^ x);
    D0[s] = w;
    D1[s] = (w >>> 8) | (w << 24);
    D2[s] = (w >>> 16) | (w << 16);
    D3[s] = (w >>> 24) | (w << 8);
  }
}

/** Decrypts pieces of a stream, each a multiple of 16 bytes: returns a function from one to the next. */
export function aesCbc(key, iv) {
  const w = expandKey(key), end = w.length - 4;
  for (let i = 4; i < end; i++) { // the round keys, as decryption wants them
    const x = w[i];
    w[i] = D0[SBOX[x >>> 24]] ^ D1[SBOX[(x >>> 16) & 255]] ^ D2[SBOX[(x >>> 8) & 255]] ^ D3[SBOX[x & 255]];
  }
  const ivs = new DataView(iv.buffer, iv.byteOffset, 16);
  let p0 = ivs.getInt32(0), p1 = ivs.getInt32(4), p2 = ivs.getInt32(8), p3 = ivs.getInt32(12); // the last encrypted block
  return (data) => {
    if (data.length & 15) throw new Error('AES-CBC data comes in blocks of 16 bytes');
    const out = new Uint8Array(data.length);
    const from = new DataView(data.buffer, data.byteOffset, data.length), to = new DataView(out.buffer);
    for (let i = 0; i < data.length; i += 16) {
      const c0 = from.getInt32(i), c1 = from.getInt32(i + 4), c2 = from.getInt32(i + 8), c3 = from.getInt32(i + 12);
      let s0 = c0 ^ w[end], s1 = c1 ^ w[end + 1], s2 = c2 ^ w[end + 2], s3 = c3 ^ w[end + 3];
      let k = end - 4;
      for (; k > 0; k -= 4) {
        const t0 = D0[s0 >>> 24] ^ D1[(s3 >>> 16) & 255] ^ D2[(s2 >>> 8) & 255] ^ D3[s1 & 255] ^ w[k];
        const t1 = D0[s1 >>> 24] ^ D1[(s0 >>> 16) & 255] ^ D2[(s3 >>> 8) & 255] ^ D3[s2 & 255] ^ w[k + 1];
        const t2 = D0[s2 >>> 24] ^ D1[(s1 >>> 16) & 255] ^ D2[(s0 >>> 8) & 255] ^ D3[s3 & 255] ^ w[k + 2];
        s3 = D0[s3 >>> 24] ^ D1[(s2 >>> 16) & 255] ^ D2[(s1 >>> 8) & 255] ^ D3[s0 & 255] ^ w[k + 3];
        s0 = t0; s1 = t1; s2 = t2;
      }
      to.setInt32(i, ((INV[s0 >>> 24] << 24) | (INV[(s3 >>> 16) & 255] << 16) | (INV[(s2 >>> 8) & 255] << 8) | INV[s1 & 255]) ^ w[0] ^ p0);
      to.setInt32(i + 4, ((INV[s1 >>> 24] << 24) | (INV[(s0 >>> 16) & 255] << 16) | (INV[(s3 >>> 8) & 255] << 8) | INV[s2 & 255]) ^ w[1] ^ p1);
      to.setInt32(i + 8, ((INV[s2 >>> 24] << 24) | (INV[(s1 >>> 16) & 255] << 16) | (INV[(s0 >>> 8) & 255] << 8) | INV[s3 & 255]) ^ w[2] ^ p2);
      to.setInt32(i + 12, ((INV[s3 >>> 24] << 24) | (INV[(s2 >>> 16) & 255] << 16) | (INV[(s1 >>> 8) & 255] << 8) | INV[s0 & 255]) ^ w[3] ^ p3);
      p0 = c0; p1 = c1; p2 = c2; p3 = c3;
    }
    return out;
  };
}

/** A source (lib/source.js) of `size` encrypted bytes of `src`, decrypted. */
export function decrypted(src, size, { key, iv }, cutOff) {
  const open = aesCbc(key, iv);
  async function* blocks() {
    let rest = new Uint8Array(0); // under 16 bytes, left from the last piece
    for await (const c of src.chunks(size)) {
      let b = c;
      if (rest.length) {
        b = new Uint8Array(rest.length + c.length);
        b.set(rest);
        b.set(c, rest.length);
      }
      const whole = b.length & ~15;
      rest = b.slice(whole);
      if (whole) yield open(b.subarray(0, whole));
    }
    if (rest.length) throw cutOff();
  }
  return streamReader(toStream(blocks()), cutOff);
}

/** A source for one encrypted header at src's place: only read(n). It takes whole blocks from `src`. */
export function sealedHeader(src, { key, iv }, cutOff) {
  const open = aesCbc(key, iv);
  let held = new Uint8Array(0);
  return {
    async read(n) {
      if (n > held.length) {
        const want = Math.ceil((n - held.length) / 16) * 16;
        const more = await src.read(want);
        if (more.length < want) throw cutOff();
        const all = new Uint8Array(held.length + want);
        all.set(held);
        all.set(open(more), held.length);
        held = all;
      }
      const b = held.subarray(0, n);
      held = held.subarray(n);
      return b;
    },
  };
}

// ---------------------------------------------------------------- version 5: PBKDF2 with HMAC-SHA-256

function hmacSha256(key) {
  if (key.length > 64) { const h = hasher('sha256'); h.update(key); key = h.digest(); }
  const pad = (x) => { const b = new Uint8Array(64).fill(x); key.forEach((v, i) => { b[i] ^= v; }); return b; };
  const ipad = pad(0x36), opad = pad(0x5c);
  const hash = (a, b) => { const h = hasher('sha256'); h.update(a); h.update(b); return h.digest(); };
  return (data) => hash(opad, hash(ipad, data));
}

/** PBKDF2's first 32 bytes after each of `counts` rounds (rising), in JS: for when there is no crypto.subtle. */
export function pbkdf2Sha256(password, salt, counts) {
  const hmac = hmacSha256(password), out = [];
  const first = new Uint8Array(salt.length + 4);
  first.set(salt);
  first[salt.length + 3] = 1;
  let u = hmac(first);
  const t = u.slice();
  for (let n = 1; ; n++) {
    if (n === counts[out.length]) out.push(t.slice());
    if (out.length === counts.length) return out;
    u = hmac(u);
    for (let k = 0; k < 32; k++) t[k] ^= u[k];
  }
}

/** The keys for 2^log2 rounds: { key, macKey (for the checksums), check (8 bytes) }. */
export async function rar5Keys(password, salt, log2) {
  const pw = new TextEncoder().encode(password.slice(0, MAX_PASSWORD));
  // The second and third are the same sum, 16 and 32 rounds on.
  const counts = [0, 16, 32].map((n) => 2 ** log2 + n);
  const subtle = globalThis.crypto?.subtle;
  let sums;
  if (subtle) {
    const k = await subtle.importKey('raw', pw, 'PBKDF2', false, ['deriveBits']);
    sums = await Promise.all(counts.map(async (iterations) => new Uint8Array(await subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, k, 256))));
  } else sums = pbkdf2Sha256(pw, salt, counts);
  const check = new Uint8Array(8);
  sums[2].forEach((x, i) => { check[i & 7] ^= x; });
  return { key: sums[0], macKey: sums[1], check };
}

/** With a password, the checksums are kept as an HMAC of themselves, so they don't give the contents away. */
export function macCrc(crc, macKey) {
  const d = hmacSha256(macKey)(Uint8Array.of(crc, crc >>> 8, crc >>> 16, crc >>> 24));
  let out = 0;
  d.forEach((x, i) => { out ^= x << ((i & 3) * 8); });
  return out >>> 0;
}
export const macBlake = (digest, macKey) => hmacSha256(macKey)(digest);

// ---------------------------------------------------------------- version 4: 262,144 rounds of SHA-1

const W = new Int32Array(80);
function sha1Block(h, b, o) {
  for (let i = 0; i < 16; i++, o += 4) W[i] = (b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3];
  for (let i = 16; i < 80; i++) { const x = W[i - 3] ^ W[i - 8] ^ W[i - 14] ^ W[i - 16]; W[i] = (x << 1) | (x >>> 31); }
  let [a, c, d, e, f] = h;
  for (let i = 0; i < 80; i++) {
    const mix = i < 20 ? ((c & d) | (~c & e)) + 0x5a827999 : i < 40 ? (c ^ d ^ e) + 0x6ed9eba1
      : i < 60 ? ((c & d) | (c & e) | (d & e)) + 0x8f1bbcdc : (c ^ d ^ e) + 0xca62c1d6;
    const t = (((a << 5) | (a >>> 27)) + mix + f + W[i]) | 0;
    f = e; e = d; d = (c << 30) | (c >>> 2); c = a; a = t;
  }
  h[0] += a; h[1] += c; h[2] += d; h[3] += e; h[4] += f;
}

/**
 * The key and the IV, from one long hash of the password, the salt and a counter, over and over.
 * RAR's SHA-1 had a bug that became the format: a whole block hashed straight from the password's own bytes
 * is overwritten with the hash's working numbers. That needs a password of 29 letters or more.
 */
export function rar4Keys(password, salt) {
  password = password.slice(0, MAX_PASSWORD);
  const seed = new Uint8Array(password.length * 2 + salt.length);
  for (let i = 0; i < password.length; i++) { const c = password.charCodeAt(i); seed[2 * i] = c; seed[2 * i + 1] = c >> 8; }
  seed.set(salt, password.length * 2);
  const h = Int32Array.of(0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0);
  const buf = new Uint8Array(64);
  const words = new DataView(seed.buffer);
  let fill = 0, total = 0;
  const finish = () => {
    const end = h.slice(), b = new Uint8Array(fill < 56 ? 64 : 128);
    b.set(buf.subarray(0, fill));
    b[fill] = 0x80;
    new DataView(b.buffer).setUint32(b.length - 4, total * 8);
    for (let o = 0; o < b.length; o += 64) sha1Block(end, b, o);
    return end;
  };
  const iv = new Uint8Array(16);
  for (let n = 0; n < 0x40000; n++) {
    let i = 0;
    if (fill + seed.length >= 64) {
      i = 64 - fill;
      buf.set(seed.subarray(0, i), fill);
      sha1Block(h, buf, 0);
      for (; i + 64 <= seed.length; i += 64) {
        sha1Block(h, seed, i);
        for (let k = 0; k < 16; k++) words.setInt32(i + 4 * k, W[64 + k], true);
      }
      fill = 0;
    }
    while (i < seed.length) buf[fill++] = seed[i++];
    for (let k = 0; k < 3; k++) {
      buf[fill++] = n >> (8 * k);
      if (fill === 64) { sha1Block(h, buf, 0); fill = 0; }
    }
    total += seed.length + 3;
    if (!(n & 0x3fff)) iv[n >> 14] = finish()[4];
  }
  const key = new Uint8Array(16), end = finish();
  for (let i = 0; i < 16; i++) key[i] = end[i >> 2] >> (8 * (i & 3));
  return { key, iv };
}
