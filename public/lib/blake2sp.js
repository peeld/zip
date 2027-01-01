// BLAKE2sp (RFC 7693's BLAKE2s, eight at once), which RAR 5 can use in place of
// a CRC (`rar -htb`). No DOM.
//
//   const h = blake2sp(); h.update(bytes); …; h.digest()   // 32 bytes
//
// The data is dealt out in 64-byte blocks to eight BLAKE2s "leaves", and a
// ninth hashes their results.

const IV = Uint32Array.of(0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19);
const SIGMA = [
  '0123456789abcdef', 'ea489fd61c02b753', 'b8c052fdae367194', '7931dcbe265a40f8', '905724afe1bc683d',
  '2c6a0b834d75fe19', 'c51fed4a0763928b', 'db7ec13950f4862a', '6fe9b308c2d714a5', 'a2847615fb9e3cd0',
].map((s) => Array.from(s, (c) => parseInt(c, 16)));

class Blake2s {
  constructor(offset, depth) {
    this.h = IV.slice();
    this.h[0] ^= 0x02080020; // 32 bytes out, eight leaves, two levels
    this.h[2] ^= offset;
    this.h[3] ^= 0x20000000 | (depth << 16);
    this.last = depth === 1 || offset === 7; // the last of its level
    this.block = new Uint8Array(64);
    this.n = 0;
    this.total = 0;
  }

  compress(final) {
    const { h, block } = this;
    const m = new Uint32Array(16), v = new Uint32Array(16);
    for (let i = 0; i < 16; i++) m[i] = block[i * 4] | (block[i * 4 + 1] << 8) | (block[i * 4 + 2] << 16) | (block[i * 4 + 3] << 24);
    v.set(h);
    v.set(IV, 8);
    v[12] ^= this.total;
    v[13] ^= Math.floor(this.total / 2 ** 32);
    if (final) v[14] = ~v[14];
    if (final && this.last) v[15] = ~v[15];
    const mix = (a, b, c, d, x, y) => {
      v[a] += v[b] + x;
      let t = v[d] ^ v[a];
      v[d] = (t >>> 16) | (t << 16);
      v[c] += v[d];
      t = v[b] ^ v[c];
      v[b] = (t >>> 12) | (t << 20);
      v[a] += v[b] + y;
      t = v[d] ^ v[a];
      v[d] = (t >>> 8) | (t << 24);
      v[c] += v[d];
      t = v[b] ^ v[c];
      v[b] = (t >>> 7) | (t << 25);
    };
    for (const s of SIGMA) {
      mix(0, 4, 8, 12, m[s[0]], m[s[1]]);
      mix(1, 5, 9, 13, m[s[2]], m[s[3]]);
      mix(2, 6, 10, 14, m[s[4]], m[s[5]]);
      mix(3, 7, 11, 15, m[s[6]], m[s[7]]);
      mix(0, 5, 10, 15, m[s[8]], m[s[9]]);
      mix(1, 6, 11, 12, m[s[10]], m[s[11]]);
      mix(2, 7, 8, 13, m[s[12]], m[s[13]]);
      mix(3, 4, 9, 14, m[s[14]], m[s[15]]);
    }
    for (let i = 0; i < 8; i++) h[i] ^= v[i] ^ v[i + 8];
  }

  /** At most what's left of a block. A full block waits until there's more: the last one is hashed differently. */
  add(b) {
    if (this.n === 64) { this.compress(false); this.n = 0; }
    this.block.set(b, this.n);
    this.n += b.length;
    this.total += b.length;
  }

  digest() {
    this.block.fill(0, this.n);
    this.compress(true);
    const out = new Uint8Array(32);
    for (let i = 0; i < 32; i++) out[i] = this.h[i >> 2] >>> (8 * (i & 3));
    return out;
  }
}

export function blake2sp() {
  const leaves = Array.from({ length: 8 }, (_, i) => new Blake2s(i, 0));
  let pos = 0; // in the 512 bytes that go round the leaves once
  return {
    update(b) {
      for (let i = 0; i < b.length;) {
        const n = Math.min(64 - (pos & 63), b.length - i);
        leaves[pos >> 6].add(b.subarray(i, i + n));
        i += n;
        pos = (pos + n) & 511;
      }
    },
    digest() {
      const root = new Blake2s(0, 1);
      for (const l of leaves) root.add(l.digest());
      return root.digest();
    },
  };
}
