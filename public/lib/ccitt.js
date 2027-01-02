// CCITT fax decoding for TIFF (lib/tiff.js): compression 2 (modified Huffman
// "RLE", rows byte-aligned), 3 (T.4 / Group 3: 1D, or 2D with T4Options bit
// 0; EOLs optional) and 4 (T.6 / Group 4). Output: rows of packed bits, MSB
// first, 1 for a "black" run, so the TIFF's Photometric then says which is
// white, as libtiff does. Uncompressed mode isn't read. A bad code ends the
// strip: what's left stays 0.

// The run-length codes (T.4 tables 2 and 3), as bit strings. TERM[run] for
// runs 0-63; MAKEUP[k] for (k + 1) * 64 up to 1728; EXTENDED (both colours)
// for 1792-2560.
const WHITE_TERM = ('00110101 000111 0111 1000 1011 1100 1110 1111 10011 10100 00111 01000 001000 000011 110100 110101 '
  + '101010 101011 0100111 0001100 0001000 0010111 0000011 0000100 0101000 0101011 0010011 0100100 0011000 00000010 '
  + '00000011 00011010 00011011 00010010 00010011 00010100 00010101 00010110 00010111 00101000 00101001 00101010 '
  + '00101011 00101100 00101101 00000100 00000101 00001010 00001011 01010010 01010011 01010100 01010101 00100100 '
  + '00100101 01011000 01011001 01011010 01011011 01001010 01001011 00110010 00110011 00110100').split(' ');
const WHITE_MAKEUP = ('11011 10010 010111 0110111 00110110 00110111 01100100 01100101 01101000 01100111 011001100 '
  + '011001101 011010010 011010011 011010100 011010101 011010110 011010111 011011000 011011001 011011010 011011011 '
  + '010011000 010011001 010011010 011000 010011011').split(' ');
const BLACK_TERM = ('0000110111 010 11 10 011 0011 0010 00011 000101 000100 0000100 0000101 0000111 00000100 '
  + '00000111 000011000 0000010111 0000011000 0000001000 00001100111 00001101000 00001101100 00000110111 00000101000 '
  + '00000010111 00000011000 000011001010 000011001011 000011001100 000011001101 000001101000 000001101001 '
  + '000001101010 000001101011 000011010010 000011010011 000011010100 000011010101 000011010110 000011010111 '
  + '000001101100 000001101101 000011011010 000011011011 000001010100 000001010101 000001010110 000001010111 '
  + '000001100100 000001100101 000001010010 000001010011 000000100100 000000110111 000000111000 000000100111 '
  + '000000101000 000001011000 000001011001 000000101011 000000101100 000001011010 000001100110 000001100111').split(' ');
const BLACK_MAKEUP = ('0000001111 000011001000 000011001001 000001011011 000000110011 000000110100 000000110101 '
  + '0000001101100 0000001101101 0000001001010 0000001001011 0000001001100 0000001001101 0000001110010 '
  + '0000001110011 0000001110100 0000001110101 0000001110110 0000001110111 0000001010010 0000001010011 '
  + '0000001010100 0000001010101 0000001011010 0000001011011 0000001100100 0000001100101').split(' ');
const EXTENDED = ('00000001000 00000001100 00000001101 000000010010 000000010011 000000010100 000000010101 '
  + '000000010110 000000010111 000000011100 000000011101 000000011110 000000011111').split(' ');

const key = (bits) => (bits.length << 16) | parseInt(bits, 2);

function runTable(term, makeup) {
  const t = new Map();
  term.forEach((c, run) => t.set(key(c), run));
  makeup.forEach((c, k) => t.set(key(c), (k + 1) * 64));
  EXTENDED.forEach((c, k) => t.set(key(c), 1792 + k * 64));
  return t;
}

const RUNS = [runTable(WHITE_TERM, WHITE_MAKEUP), runTable(BLACK_TERM, BLACK_MAKEUP)];

// 2D mode codes (T.4 table 4): V0, VR1-3, VL1-3 as the offset a1 - b1; P, H.
const P = 'P', H = 'H', EOL = 'EOL', EXT = 'EXT';
const MODES = new Map([
  ['1', 0], ['011', 1], ['000011', 2], ['0000011', 3], ['010', -1], ['000010', -2], ['0000010', -3],
  ['0001', P], ['001', H], ['0000001', EXT], ['000000000001', EOL],
].map(([c, v]) => [key(c), v]));

class Bits {
  constructor(src) { this.src = src; this.pos = 0; this.end = src.length * 8; }
  bit() {
    const p = this.pos++;
    return p < this.end ? (this.src[p >> 3] >> (7 - (p & 7))) & 1 : 0;
  }
  get done() { return this.pos >= this.end; }
  align() { this.pos = (this.pos + 7) & ~7; }
  /** A code from `table` (key -> value), at most `max` bits; undefined if none matches. */
  code(table, max) {
    let c = 0;
    for (let n = 1; n <= max; n++) {
      c = (c << 1) | this.bit();
      const v = table.get((n << 16) | c);
      if (v !== undefined) return v;
    }
    return undefined;
  }
  /** A whole run of `colour` (0 white, 1 black): makeup codes, then a terminating one; -1 if bad. */
  run(colour) {
    let total = 0;
    for (;;) {
      if (this.done) return -1;
      const v = this.code(RUNS[colour], 13);
      if (v === undefined) return -1;
      total += v;
      if (v < 64) return total;
    }
  }
  /** Skip an EOL (11 or more zeros, then a 1: fill bits allowed) if one is next. */
  skipEol() {
    const at = this.pos;
    let zeros = 0;
    while (!this.done && this.bit() === 0) zeros++;
    if (zeros >= 11 && this.pos <= this.end) return true;
    this.pos = at;
    return false;
  }
}

/** One row of 1D codes: the changing positions (where each run ends). Null if a code is bad. */
function row1d(bits, width) {
  const changes = [];
  for (let a0 = 0, colour = 0; a0 < width; colour ^= 1) {
    const r = bits.run(colour);
    if (r < 0) return null;
    a0 += r;
    changes.push(Math.min(a0, width));
  }
  return changes;
}

/** One row of 2D codes against `ref` (the row above's changes, ending width, width). */
function row2d(bits, width, ref) {
  const changes = [];
  let a0 = -1, colour = 0, i = 0;
  while (a0 < width) {
    // b1: the first change on the row above past a0 into the other colour (even
    // index: into black); b2 the one after it.
    while (i > 0 && ref[i - 1] > a0) i--;
    while (i < ref.length - 2 && (ref[i] <= a0 || (i & 1) !== colour)) i++;
    const b1 = ref[i], b2 = ref[i + 1];
    const mode = bits.code(MODES, 12);
    if (mode === undefined || mode === EXT || mode === EOL || bits.pos > bits.end) return null;
    if (mode === P) {
      a0 = b2;
    } else if (mode === H) {
      const start = Math.max(a0, 0);
      const r1 = bits.run(colour), r2 = r1 < 0 ? -1 : bits.run(colour ^ 1);
      if (r2 < 0) return null;
      const a1 = Math.min(start + r1, width), a2 = Math.min(a1 + r2, width);
      changes.push(a1, a2);
      a0 = a2;
    } else {
      const a1 = b1 + mode;
      if (a1 < Math.max(a0, 0) || a1 > width) return null;
      changes.push(a1);
      a0 = a1;
      colour ^= 1;
    }
  }
  return changes;
}

/** Fax-coded `src` as `rows` rows of `width` packed bits. `align`: each row starts on a whole byte, in any mode (PDF has that). */
export function ccitt(src, { width, rows, mode, options = 0, align = false }) {
  const rowBytes = (width + 7) >> 3;
  const out = new Uint8Array(rowBytes * rows);
  const bits = new Bits(src);
  let ref = [width, width];
  for (let y = 0; y < rows && !bits.done; y++) {
    let changes;
    if (align) bits.align();
    if (mode === 2) {
      bits.align();
      changes = row1d(bits, width);
    } else if (mode === 3) {
      bits.skipEol();
      const twoD = options & 1 ? bits.bit() === 0 : false; // after the EOL: 1 = a 1D row
      changes = twoD ? row2d(bits, width, ref) : row1d(bits, width);
    } else {
      changes = row2d(bits, width, ref);
    }
    if (!changes) break;
    const at = y * rowBytes;
    for (let k = 0; k < changes.length; k += 2) {
      const end = changes[k + 1] ?? width;
      for (let x = changes[k]; x < end; x++) out[at + (x >> 3)] |= 0x80 >> (x & 7);
    }
    ref = [...changes.filter((c) => c < width), width, width];
  }
  return out;
}
