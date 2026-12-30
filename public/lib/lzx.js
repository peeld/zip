// LZX, as Windows cabinets use it, decode only. No DOM. Checked against
// libmspack's lzxd.c. (WIM and CHM files use variants of it, which aren't read.)
//
//   const d = new LzxDecoder(windowBits);   // 15 to 21
//   out = d.frame(packed, size);            // in order; up to 32 KB each
//
// LZ77 with Huffman codes. Output comes in frames of 32 KB, which a match
// can't cross, each packed on its own whole number of 16-bit words. Blocks (of
// any size, so they can cross frames) are verbatim, aligned (the low 3 bits of
// long offsets get a code of their own) or uncompressed. Code lengths are sent as
// differences from the last block's. The last three offsets have short codes.
//
// Bits are read from the top of little-endian 16-bit words.
//
// x86 code: the compressor may have made the targets of CALL (E8) absolute, so
// they repeat. That's undone on each frame's way out, not in the window.

const FRAME = 1 << 15;
const VERBATIM = 1, ALIGNED = 2, STORED = 3;
const SLOTS = { 15: 30, 16: 32, 17: 34, 18: 36, 19: 38, 20: 42, 21: 50 }; // offset slots for each window
const LENGTHS = 249;

// Each slot's extra bits and first offset.
const EXTRA = [], BASE = [];
for (let i = 0, at = 0; i < 50; i++) {
  EXTRA.push(i < 4 ? 0 : Math.min(17, (i >> 1) - 1));
  BASE.push(at);
  at += 2 ** EXTRA[i];
}

const corrupt = (what) => new Error(`corrupt LZX data: ${what}`);

/** A lookup table for a Huffman code: { bits, lut } with (symbol << 5 | length) for the next `bits` bits; null when no symbol has a code. */
function table(lens, what) {
  let bits = 0;
  for (const l of lens) if (l > bits) bits = l;
  if (!bits) return null;
  const lut = new Uint16Array(1 << bits);
  let at = 0;
  for (let l = 1; l <= bits; l++) {
    const span = 1 << (bits - l);
    for (let s = 0; s < lens.length; s++) {
      if (lens[s] !== l) continue;
      if (at + span > lut.length) throw corrupt(`over-subscribed ${what} code`);
      lut.fill((s << 5) | l, at, at + span);
      at += span;
    }
  }
  if (at !== lut.length) throw corrupt(`incomplete ${what} code`);
  return { bits, lut };
}

export class LzxDecoder {
  constructor(windowBits) {
    if (!SLOTS[windowBits]) throw new Error(`LZX with a window of 2^${windowBits} bytes isn't supported`);
    this.window = new Uint8Array(1 << windowBits);
    this.mainLens = new Uint8Array(256 + 8 * SLOTS[windowBits]);
    this.lengthLens = new Uint8Array(LENGTHS);
    this.main = this.length = this.aligned = null;
    this.r0 = this.r1 = this.r2 = 1;
    this.type = 0;
    this.left = 0;         // bytes left in the block
    this.oddPad = false;   // an uncompressed block of odd size is followed by a byte of padding
    this.total = 0;        // bytes of output so far
    this.x86Size = null;   // the size CALL targets were made absolute with; null until the first frame, 0: they weren't
  }

  // -------------------------------------------------------------- bits

  /** Have at least n (17 at most) bits in `buf`. Past the end they're zeros: frame() checks that none were used. */
  need(n) {
    while (this.cnt < n) {
      const w = this.pos + 1 < this.src.length ? this.src[this.pos] | (this.src[this.pos + 1] << 8) : 0;
      this.buf = (this.buf << 16) | w;
      this.pos += 2;
      this.cnt += 16;
    }
  }

  bits(n) {
    if (!n) return 0;
    this.need(n);
    this.cnt -= n;
    return (this.buf >>> this.cnt) & ((1 << n) - 1);
  }

  symbol({ bits, lut }) {
    this.need(bits);
    const x = lut[(this.buf >>> (this.cnt - bits)) & ((1 << bits) - 1)];
    this.cnt -= x & 31;
    return x >> 5;
  }

  // -------------------------------------------------------------- blocks

  /** Code lengths from..to, sent as differences from the ones in `lens`, in a small Huffman code of their own. */
  readLengths(lens, from, to) {
    const pre = table(Array.from({ length: 20 }, () => this.bits(4)), 'pre-tree');
    if (!pre) throw corrupt('empty pre-tree code');
    for (let i = from; i < to;) {
      let s = this.symbol(pre), run = 1, len = 0;
      if (s === 17) run = 4 + this.bits(4);
      else if (s === 18) run = 20 + this.bits(5);
      else {
        if (s === 19) {
          run = 4 + this.bits(1);
          s = this.symbol(pre);
          if (s > 16) throw corrupt('code lengths');
        }
        len = (lens[i] - s + 17) % 17;
      }
      if (i + run > to) throw corrupt('code lengths');
      lens.fill(len, i, i + run);
      i += run;
    }
  }

  startBlock() {
    if (this.oddPad) { this.pos++; this.oddPad = false; }
    this.type = this.bits(3);
    this.left = (this.bits(16) << 8) | this.bits(8);
    if (!this.left) throw corrupt('an empty block');
    if (this.type === VERBATIM || this.type === ALIGNED) {
      if (this.type === ALIGNED) {
        this.aligned = table(Array.from({ length: 8 }, () => this.bits(3)), 'aligned offset');
        if (!this.aligned) throw corrupt('empty aligned offset code');
      }
      this.readLengths(this.mainLens, 0, 256);
      this.readLengths(this.mainLens, 256, this.mainLens.length);
      this.main = table(this.mainLens, 'main');
      if (!this.main) throw corrupt('empty main code');
      this.readLengths(this.lengthLens, 0, LENGTHS);
      this.length = table(this.lengthLens, 'length'); // may be empty: no long matches
    } else if (this.type === STORED) {
      // On to the next word: a whole word of padding when already at the start of one.
      this.pos -= (this.cnt >> 4) * 2;
      if (this.cnt % 16 === 0) this.pos += 2;
      this.cnt = 0;
      if (this.pos + 12 > this.src.length) throw corrupt('cut off');
      const v = new DataView(this.src.buffer, this.src.byteOffset + this.pos);
      [this.r0, this.r1, this.r2] = [0, 4, 8].map((i) => v.getUint32(i, true));
      this.pos += 12;
      this.oddPad = this.left % 2 === 1;
    } else throw corrupt(`block type ${this.type}`);
  }

  /** Decode the next frame: `size` bytes (32 KB, or fewer for the last one) from the bytes it was packed to. */
  frame(src, size) {
    if (size > FRAME || this.total % FRAME) throw corrupt('frame size');
    this.src = src;
    this.pos = this.cnt = this.buf = 0;
    if (this.x86Size === null) this.x86Size = this.bits(1) ? ((this.bits(16) << 16) | this.bits(16)) : 0;
    const win = this.window;
    const start = this.total % win.length;
    const end = start + size;
    for (let at = start; at < end;) {
      if (!this.left) this.startBlock();
      const stop = Math.min(end, at + this.left);
      const from = at;
      if (this.type === STORED) {
        if (this.pos + stop - at > src.length) throw corrupt('cut off');
        win.set(src.subarray(this.pos, this.pos + stop - at), at);
        this.pos += stop - at;
        at = stop;
      } else at = this.codes(at, stop, this.total - start);
      this.left -= at - from;
    }
    // What was used, in whole words: bits still in the buffer weren't.
    if (this.pos - (this.cnt >> 4) * 2 > src.length + (src.length % 2)) throw corrupt('cut off');
    if (this.oddPad && !this.left && this.pos < src.length) this.oddPad = false; // the padding is at the end of this frame
    const out = win.slice(start, end);
    if (this.x86Size && this.total < FRAME * FRAME) this.undoX86(out);
    this.total += size;
    return out;
  }

  /** Literals and matches from window position `at` to `stop`, where one must end. `before`: output older than the window's start. */
  codes(at, stop, before) {
    const win = this.window, mask = win.length - 1;
    const aligned = this.type === ALIGNED;
    while (at < stop) {
      const s = this.symbol(this.main);
      if (s < 256) { win[at++] = s; continue; }
      let len = (s & 7) + 2;
      if (len === 9) {
        if (!this.length) throw corrupt('a match length without a code');
        len += this.symbol(this.length);
      }
      const slot = (s - 256) >> 3;
      let off;
      if (slot === 0) off = this.r0;
      else if (slot === 1) { off = this.r1; this.r1 = this.r0; this.r0 = off; }
      else if (slot === 2) { off = this.r2; this.r2 = this.r0; this.r0 = off; }
      else {
        const extra = EXTRA[slot];
        off = BASE[slot] - 2;
        if (aligned && extra >= 3) off += this.bits(extra - 3) * 8 + this.symbol(this.aligned);
        else off += this.bits(extra);
        this.r2 = this.r1; this.r1 = this.r0; this.r0 = off;
      }
      if (at + len > stop) throw corrupt('a match past the end of a block');
      if (off > before + at || off > win.length || !off) throw corrupt('a match before the start');
      let p = (at - off) & mask;
      if (p + len <= win.length) for (const e = at + len; at < e;) win[at++] = win[p++];
      else for (const e = at + len; at < e; p++) win[at++] = win[p & mask];
    }
    return at;
  }

  /** CALL targets back from absolute to relative. The last 10 bytes of a frame are never changed. */
  undoX86(b) {
    const v = new DataView(b.buffer, b.byteOffset, b.length);
    for (let i = 0; i < b.length - 10; i++) {
      if (b[i] !== 0xe8) continue;
      const here = this.total + i;
      const target = v.getInt32(i + 1, true);
      if (target >= -here && target < this.x86Size) v.setInt32(i + 1, target >= 0 ? target - here : target + this.x86Size, true);
      i += 4;
    }
  }
}
