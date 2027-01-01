// RAR's compression, decode only: version 5 (RAR 5 and later) and version 2.9
// (RAR 2.9 to 4). No DOM. Our own, from the descriptions of the format and the
// behaviour of libarchive's readers (BSD), checked against unrar. There's no compressor
// here, nor will there be: the format is RARLAB's own.
//
//   const u = new Unrar(version, windowSize, totalSize);
//   for await (const chunk of u.file(blobReader, size)) …   // one file; a solid archive's in order
//
// Both are LZ77 with Huffman codes: a match takes its length, then its
// distance, of which the low 4 bits have a code of their own. Filters undo
// what the packer did to a stretch of the data to make it pack better (E8: addresses in
// x86 calls made absolute). They change what comes out, not the window.
//   5    blocks that say their size, each with its codes or the last ones
//   2.9  one run of bits with new codes here and there, or PPMd (lib/ppmd.js) in place of LZ.
//        Filters are programs for a small virtual machine, but RAR only ever
//        wrote six, so those are known by their CRC, as in unrar since version 5.
import { Ppmd } from './ppmd.js';
import { CRC_INIT, crc32Update, crc32Final } from './crc32.js';

const READ = 1 << 20;    // input read at once
const AHEAD = 1 << 18;   // input to have at hand before a step of 2.9: a filter's program is 64 KB at most
const FLUSH = 1 << 18;   // output collected before it's passed on
const MAX_WINDOW = 2 ** 30;
const MIN_WINDOW = 1 << 23; // room for the largest filter block, 4 MB, before it's passed on

export const corrupt = (what) => new Error(`corrupt RAR archive: ${what}`);
const endsEarly = () => corrupt("a file's data ends early");

// ---------------------------------------------------------------- bits and codes

/** Bits from the top of each byte. Past the end they're zeros: `over` says whether any of those were used. */
class Bits {
  constructor(src) {
    this.src = src; // a blobReader
    this.b = new Uint8Array(0);
    this.p = 0;     // in bits
    this.end = false;
  }

  /** Have `n` bytes ready, if there are that many. */
  async fill(n) {
    while (!this.end && this.b.length - (this.p >> 3) < n) {
      const want = Math.max(n, READ);
      const more = await this.src.read(want);
      if (more.length < want) this.end = true;
      const rest = this.b.subarray(Math.min(this.p >> 3, this.b.length));
      const all = new Uint8Array(rest.length + more.length);
      all.set(rest);
      all.set(more, rest.length);
      this.b = all;
      this.p &= 7;
    }
  }

  get over() { return this.p > this.b.length * 8; }

  align() { this.p = (this.p + 7) & ~7; }

  /** The next 16 bits, without moving on. */
  peek() {
    const i = this.p >> 3, { b } = this;
    return (((b[i] << 16) | (b[i + 1] << 8) | b[i + 2]) >> (8 - (this.p & 7))) & 0xffff;
  }

  bits(n) { // 16 at most
    const v = this.peek() >> (16 - n);
    this.p += n;
    return v;
  }

  long(n) { return n > 16 ? this.bits(n - 16) * 65536 + this.bits(16) : this.bits(n); }
}

const FAST = 10; // bits looked up at once: longer codes are rare

/** A Huffman code from its lengths (15 bits at most). Some codes may stand for nothing. */
function code(lens, what) {
  const count = new Uint16Array(17), first = new Uint32Array(17), index = new Uint16Array(17);
  for (const l of lens) if (l) count[l]++;
  let at = 0, n = 0;
  for (let l = 1; l < 16; l++) {
    first[l] = at; // where codes of this length start, as 16-bit numbers
    index[l] = n;
    at += count[l] << (16 - l);
    n += count[l];
  }
  if (at > 1 << 16) throw corrupt(`over-subscribed ${what} code`);
  const symbols = new Uint16Array(n), next = index.slice(), lut = new Uint16Array(1 << FAST);
  for (let s = 0; s < lens.length; s++) {
    const l = lens[s];
    if (!l) continue;
    const i = next[l]++;
    symbols[i] = s;
    if (l <= FAST) {
      const from = (first[l] + ((i - index[l]) << (16 - l))) >> (16 - FAST);
      lut.fill((s << 4) | l, from, from + (1 << (FAST - l)));
    }
  }
  return { lut, symbols, first, index, end: at };
}

function symbol(r, c) {
  const v = r.peek();
  const x = c.lut[v >> (16 - FAST)];
  if (x) { r.p += x & 15; return x >> 4; }
  if (v >= c.end) throw r.over ? endsEarly() : corrupt('a code that stands for nothing');
  let l = 15;
  while (v < c.first[l]) l--; // the lengths that aren't used start where the next one does
  r.p += l;
  return c.symbols[c.index[l] + ((v - c.first[l]) >> (16 - l))];
}

/** The code for code lengths: 20 lengths of 4 bits, where 15 and a number is that many zeros and two (or 15 itself, if it's 0). */
function lengthCode(r) {
  const lens = new Uint8Array(20);
  for (let i = 0; i < 20;) {
    const l = r.bits(4);
    const zeros = l === 15 ? r.bits(4) : 0;
    if (zeros) i += zeros + 2;
    else lens[i++] = l;
  }
  return code(lens, 'code length');
}

/** Code lengths, each as it is, or added to the one `old` had in its place. */
function readLengths(r, n, old) {
  const pre = lengthCode(r);
  const lens = new Uint8Array(n);
  for (let i = 0; i < n;) {
    const s = symbol(r, pre);
    if (s < 16) { lens[i] = old ? (s + old[i]) & 15 : s; i++; continue; }
    const times = s & 1 ? 11 + r.bits(7) : 3 + r.bits(3);
    const end = Math.min(n, i + times);
    if (s < 18) {
      if (!i) throw corrupt('a code length repeated before the first');
      lens.fill(lens[i - 1], i, end);
    }
    i = end;
  }
  if (r.over) throw endsEarly();
  return lens;
}

// ---------------------------------------------------------------- filters

const le32 = (b, i) => (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0;
const setLe32 = (b, i, v) => { b[i] = v; b[i + 1] = v >>> 8; b[i + 2] = v >>> 16; b[i + 3] = v >>> 24; };

/** x86 calls (and jumps, when `jumps`): absolute addresses made relative again. `at`: where the block is in its file (version 5: modulo 16 MB). */
function x86(b, at, jumps, wrap = false) {
  const SIZE = 0x1000000;
  for (let i = 0; i + 4 < b.length;) {
    const op = b[i++];
    if (op !== 0xe8 && !(jumps && op === 0xe9)) continue;
    const here = wrap ? (at + i) % SIZE : at + i;
    const to = le32(b, i);
    if (to >= 0x80000000) { if (to + here >= 2 ** 32) setLe32(b, i, to + SIZE); }
    else if (to < SIZE) setLe32(b, i, to - here);
    i += 4;
  }
  return b;
}

function arm(b, at) {
  for (let i = 0; i + 3 < b.length; i += 4) {
    if (b[i + 3] !== 0xeb) continue;
    const to = (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16)) - Math.floor((at + i) / 4);
    b[i] = to;
    b[i + 1] = to >> 8;
    b[i + 2] = to >> 16;
  }
  return b;
}

function delta(b, channels) {
  const out = new Uint8Array(b.length);
  let from = 0;
  for (let c = 0; c < channels; c++) {
    for (let i = c, last = 0; i < b.length; i += channels) out[i] = last = (last - b[from++]) & 255;
  }
  return out;
}

/** Itanium: addresses in the 41-bit slots of each 16-byte bundle. */
function itanium(b, at) {
  const MASKS = [4, 4, 6, 6, 0, 0, 7, 7, 4, 4, 0, 0, 4, 4, 0, 0];
  let bundle = Math.floor(at / 16);
  for (let i = 0; i + 21 < b.length; i += 16, bundle++) {
    const kind = (b[i] & 31) - 16;
    if (kind < 0) continue;
    for (let slot = 0; slot < 3; slot++) {
      if (!(MASKS[kind] & (1 << slot))) continue;
      const bit = slot * 41 + 5;
      const op = bit + 37;
      if ((((b[i + (op >> 3)] | (b[i + (op >> 3) + 1] << 8)) >> (op & 7)) & 15) !== 5) continue;
      const p = i + ((bit + 13) >> 3), shift = (bit + 13) & 7;
      const word = le32(b, p);
      const to = (((word >>> shift) & 0xfffff) - bundle) & 0xfffff;
      setLe32(b, p, (word & ~(0xfffff << shift)) | (to << shift));
    }
  }
  return b;
}

/** 24-bit pictures: each byte from its left, upper and upper left neighbours (Paeth, as in PNG), then red and blue from green. */
function rgb(b, stride, red) {
  if (stride < 3 || red > 2) throw corrupt('a filter');
  const out = new Uint8Array(b.length);
  let from = 0;
  for (let c = 0; c < 3; c++) {
    for (let i = c, last = 0; i < b.length; i += 3) {
      let guess = last;
      if (i >= stride) {
        const left = out[i - stride], up = out[i - stride + 3]; // the stride is 3 less than a row
        const pa = Math.abs(up - left), pb = Math.abs(last - left), pc = Math.abs(last + up - 2 * left);
        if (pa > pb || pa > pc) guess = pb <= pc ? up : left;
      }
      out[i] = last = (guess - b[from++]) & 255;
    }
  }
  for (let i = red; i < b.length - 2; i += 3) {
    out[i] += out[i + 1];
    out[i + 2] += out[i + 1];
  }
  return out;
}

/** Sound: each byte from the ones before it, with weights that follow the errors made. */
function audio(b, channels) {
  const out = new Uint8Array(b.length);
  let from = 0;
  for (let c = 0; c < channels; c++) {
    let last = 0, change = 0, d1 = 0, d2 = 0, d3 = 0, k1 = 0, k2 = 0, k3 = 0;
    const errors = new Uint32Array(7);
    for (let i = c, n = 0; i < b.length; i += channels, n++) {
      d3 = d2;
      d2 = change - d1;
      d1 = change;
      const coded = b[from++];
      const x = (((8 * last + k1 * d1 + k2 * d2 + k3 * d3) >> 3) - coded) & 255;
      change = ((x - last) << 24) >> 24;
      out[i] = last = x;
      const d = (coded << 24) >> 21;
      errors[0] += Math.abs(d);
      errors[1] += Math.abs(d - d1);
      errors[2] += Math.abs(d + d1);
      errors[3] += Math.abs(d - d2);
      errors[4] += Math.abs(d + d2);
      errors[5] += Math.abs(d - d3);
      errors[6] += Math.abs(d + d3);
      if (n & 31) continue;
      const best = errors.indexOf(Math.min(...errors));
      errors.fill(0);
      if (best === 1 && k1 >= -16) k1--;
      if (best === 2 && k1 < 16) k1++;
      if (best === 3 && k2 >= -16) k2--;
      if (best === 4 && k2 < 16) k2++;
      if (best === 5 && k3 >= -16) k3--;
      if (best === 6 && k3 < 16) k3++;
    }
  }
  return out;
}

const channels = (n) => { if (n < 1 || n > 128) throw corrupt('a filter'); return n; };

// Version 5's filters, by number, then 2.9's programs, by length and CRC-32. Each is (block, offset in the file, registers).
const FILTERS5 = [
  (b, at, [n]) => delta(b, channels(n)),
  (b, at) => x86(b, at, false, true),
  (b, at) => x86(b, at, true, true),
  arm,
];
const PROGRAMS = {
  '53:ad576887': (b, at) => x86(b, at, false),
  '57:3cd7e57e': (b, at) => x86(b, at, true),
  '120:3769893f': itanium,
  '29:0e06077d': (b, at, [n]) => delta(b, channels(n)),
  '149:1c2c5dc8': (b, at, [stride, red]) => rgb(b, stride, red),
  '216:bc85e701': (b, at, [n]) => audio(b, channels(n)),
};

// ---------------------------------------------------------------- output

/** The window, as a ring. Output stays in it until it's passed on, which a filter holds up until its whole block is there. */
class Output {
  constructor(window, total) {
    // All of it in the window, or one that's no smaller than the archive asks for.
    const need = Math.min(total + 1, Math.max(window, MIN_WINDOW));
    if (need > MAX_WINDOW) throw new Error(`this needs a ${(window / 2 ** 30).toFixed(0)} GB window: not supported (1 GB at most)`);
    this.size = 2 ** Math.ceil(Math.log2(need));
    this.b = new Uint8Array(this.size);
    this.at = 0;      // where the next byte goes
    this.n = 0;       // bytes not passed on yet
    this.seen = 0;    // bytes passed on, all files together
  }

  start(size) {
    this.left = size; // of this file
    this.done = 0;    // passed on, of this file
    this.filters = []; // { start, length, run }, start as an offset in this file
  }

  byte(x) {
    if (!this.left) throw corrupt('more data than the file holds');
    this.left--;
    this.n++;
    this.b[this.at] = x;
    this.at = (this.at + 1) & (this.size - 1);
  }

  copy(distance, length) {
    if (length > this.left) throw corrupt('more data than the file holds');
    if (distance > this.seen + this.n || distance > this.size) throw corrupt('a match from before the start');
    this.left -= length;
    this.n += length;
    const { b, size } = this;
    let to = this.at, from = to - distance;
    if (from < 0) from += size;
    if (to + length < size && from + length < size) {
      for (const end = to + length; to < end;) b[to++] = b[from++];
      this.at = to;
      return;
    }
    const mask = size - 1;
    while (length--) {
      b[to] = b[from];
      to = (to + 1) & mask;
      from = (from + 1) & mask;
    }
    this.at = to;
  }

  addFilter(ahead, length, run) {
    if (length) this.filters.push({ start: this.done + this.n + ahead, length, run });
  }

  /** The next n bytes that wait, as an array of their own. */
  take(n) {
    const from = (this.at - this.n + this.size) & (this.size - 1);
    const out = new Uint8Array(n);
    const first = Math.min(n, this.size - from);
    out.set(this.b.subarray(from, from + first));
    out.set(this.b.subarray(0, n - first), first);
    this.n -= n;
    this.done += n;
    this.seen += n;
    return out;
  }

  /** What can be passed on. */
  * flush() {
    const { filters } = this;
    while (this.n) {
      const f = filters[0];
      if (!f) { yield this.take(this.n); break; }
      if (f.start < this.done) throw corrupt('filters that overlap');
      if (f.start > this.done) { yield this.take(Math.min(this.n, f.start - this.done)); continue; }
      if (f.length > this.n) break;
      let block = this.take(f.length);
      // More than one filter on the same block: each works on what the last one made.
      while (filters[0]?.start === f.start && filters[0].length === f.length) block = filters.shift().run(block, f.start);
      yield block;
    }
    if (this.n && this.n > this.size - 2 * FLUSH && this.left + this.n > this.size) throw corrupt('a filter larger than the window');
  }

  end() {
    if (this.left) throw endsEarly();
    if (this.n || this.filters.length) throw corrupt('a filter past the end of its file');
  }
}

// ---------------------------------------------------------------- both versions

/** The last four distances used: [0] is the latest. */
function useDistance(old, i) {
  const d = old[i];
  for (; i; i--) old[i] = old[i - 1];
  old[0] = d;
  return d;
}

export class Unrar {
  constructor(version, window, total) {
    this.out = new Output(window, total);
    this.v5 = version === 5;
    this.codes = null;
    this.old = [0, 0, 0, 0];
    this.lastLength = 0;
    // 2.9 only:
    this.lengths = new Uint8Array(404);
    this.ppm = null;
    this.usePpm = false;
    this.escape = 2;
    this.programs = [];  // { run, length }: a filter can be used again by its number
    this.lastProgram = 0;
  }

  /** One file's data, in chunks. In a solid archive, the files before it must have been through here. */
  async *file(src, size) {
    const r = new Bits(src);
    this.out.start(size);
    yield* this.v5 ? this.file5(r) : this.file3(r);
    yield* this.out.flush();
    this.out.end();
  }

  repeat(length) {
    if (!length) return;
    if (!this.old[0]) throw corrupt('a match with no distance');
    this.out.copy(this.old[0], length);
  }

  // -------------------------------------------------------------- version 5

  async *file5(r) {
    const { out } = this;
    for (let last = false; !last;) {
      r.align();
      await r.fill(8);
      const flags = r.bits(8);
      let sum = 0x5a ^ flags ^ r.bits(8), size = 0;
      const bytes = ((flags >> 3) & 3) + 1;
      if (bytes > 3) throw corrupt("a block's size");
      for (let i = 0; i < bytes; i++) {
        const b = r.bits(8);
        sum ^= b;
        size += b << (8 * i);
      }
      if (r.over) throw endsEarly();
      if (sum) throw corrupt('a block header fails its checksum');
      last = !!(flags & 0x40);
      await r.fill(size + 8);
      if (r.b.length - (r.p >> 3) < size) throw endsEarly();
      const next = r.p + size * 8;
      const end = next - 8 + (flags & 7) + 1;
      if (flags & 0x80) this.codes5(r);
      if (!this.codes && size) throw corrupt('a block with no codes');
      while (r.p < end) {
        this.run5(r, end, out.n + FLUSH);
        yield* out.flush();
      }
      if (r.p > end && size) throw corrupt('a block longer than its size');
      r.p = next;
    }
  }

  codes5(r) {
    const lens = readLengths(r, 430, null);
    this.codes = {
      main: code(lens.subarray(0, 306), 'main'),
      dist: code(lens.subarray(306, 370), 'distance'),
      low: code(lens.subarray(370, 386), 'low distance'),
      rep: code(lens.subarray(386), 'length'),
    };
  }

  length5(r, slot) {
    if (slot < 8) return slot + 2;
    const n = (slot >> 2) - 1;
    return 2 + ((4 | (slot & 3)) << n) + r.bits(n);
  }

  run5(r, end, until) {
    const { out, old, codes: { main, dist, low, rep } } = this;
    while (r.p < end && out.n < until) {
      const s = symbol(r, main);
      if (s < 256) { out.byte(s); continue; }
      if (s >= 262) {
        let length = this.length5(r, s - 262);
        const slot = symbol(r, dist);
        let d = slot + 1;
        if (slot >= 4) {
          const n = (slot >> 1) - 1;
          d = (2 | (slot & 1)) * 2 ** n + 1;
          if (n < 4) d += r.bits(n);
          else {
            if (n > 4) d += r.long(n - 4) * 16;
            d += symbol(r, low);
          }
        }
        if (d > 0x100) length++;
        if (d > 0x2000) length++;
        if (d > 0x40000) length++;
        old[3] = old[2];
        old[2] = old[1];
        old[1] = old[0];
        old[0] = d;
        this.lastLength = length;
        out.copy(d, length);
      } else if (s === 256) this.filter5(r);
      else if (s === 257) this.repeat(this.lastLength);
      else {
        useDistance(old, s - 258);
        this.lastLength = this.length5(r, symbol(r, rep));
        this.repeat(this.lastLength);
      }
    }
  }

  filter5(r) {
    const number = () => {
      let v = 0;
      for (let i = 0, n = r.bits(2); i <= n; i++) v += r.bits(8) * 2 ** (8 * i);
      return v;
    };
    const ahead = number(), length = number(), type = r.bits(3);
    const regs = type ? [] : [r.bits(5) + 1];
    const run = FILTERS5[type];
    if (!run) throw corrupt(`filter ${type}`);
    if (length > 1 << 22) throw corrupt('a filter over 4 MB');
    this.out.addFilter(ahead, length, (b, at) => run(b, at, regs));
  }

  // -------------------------------------------------------------- version 2.9

  async *file3(r) {
    const { out } = this;
    this.next = () => { const b = r.b[r.p >> 3] | 0; r.p += 8; return b; };
    await r.fill(AHEAD);
    if (!this.codes) this.codes3(r);
    for (let more = true; more;) {
      await r.fill(AHEAD);
      const stop = r.end ? Infinity : (r.b.length - AHEAD / 2) * 8;
      more = this.usePpm ? this.runPpm(r, stop, out.n + FLUSH) : this.run3(r, stop, out.n + FLUSH);
      if (r.over) {
        // Some archives leave out the mark at a file's end.
        if (out.left) throw endsEarly();
        more = false;
      }
      yield* out.flush();
    }
    if (this.usePpm) this.codes = null; // the next file starts PPMd's range coder again, and says so
  }

  codes3(r) {
    r.align();
    this.codes = {};
    this.usePpm = !!r.bits(1);
    if (this.usePpm) return this.startPpm(r);
    const keep = r.bits(1);
    const lens = this.lengths = readLengths(r, 404, keep ? this.lengths : new Uint8Array(404));
    this.codes = {
      main: code(lens.subarray(0, 299), 'main'),
      dist: code(lens.subarray(299, 359), 'distance'),
      low: code(lens.subarray(359, 376), 'low distance'),
      rep: code(lens.subarray(376), 'length'),
    };
    this.lastLow = 0;
    this.lowRepeats = 0;
  }

  startPpm(r) {
    r.p--; // the flag just read is the top bit of this byte
    const { next } = this;
    const flags = next() & 0x7f;
    const reset = flags & 0x20;
    const mb = reset ? next() + 1 : 0;
    if (flags & 0x40) this.escape = next();
    if (reset) {
      let order = (flags & 0x1f) + 1;
      if (order > 16) order = 16 + (order - 16) * 3;
      if (order === 1) throw corrupt('PPMd of order 1');
      if (this.ppm?.size !== mb << 20) { this.ppm = null; this.ppm = new Ppmd(mb << 20); }
      this.ppm.start(next);
      this.ppm.init(order);
    } else {
      if (!this.ppm) throw corrupt('PPMd data that carries on from nothing');
      this.ppm.start(next);
    }
  }

  /** PPMd: bytes, and after an escape byte, something else. False at the file's end. */
  runPpm(r, stop, until) {
    const { ppm, out, next } = this;
    const get = () => {
      const c = ppm.symbol(next);
      if (c < 0) throw r.over ? endsEarly() : corrupt('PPMd data');
      return c;
    };
    while (r.p < stop && out.n < until) {
      if (r.over) return false;
      const c = ppm.symbol(next);
      if (c !== this.escape) {
        if (c < 0) { if (!out.left) return false; throw r.over ? endsEarly() : corrupt('PPMd data'); }
        // Without a mark at the end, what comes next is made of the zeros past it.
        if (!out.left && r.p + 64 > r.b.length * 8) return false;
        out.byte(c);
        continue;
      }
      switch (get()) {
        case 0: this.codes3(r); return true;
        case 2: return false;
        case 3: this.program(get); break;
        case 4: {
          const d = get() * 65536 + get() * 256 + get();
          out.copy(d + 2, get() + 32);
          break;
        }
        case 5: out.copy(1, get() + 4); break;
        default: out.byte(c);
      }
    }
    return true;
  }

  run3(r, stop, until) {
    const { out, old, codes: { main, dist, low, rep } } = this;
    while (r.p < stop && out.n < until) {
      if (r.over) return false;
      if (!out.left && r.p >= r.b.length * 8 - 7) return false;
      const s = symbol(r, main);
      if (s < 256) { out.byte(s); continue; }
      if (s >= 271) {
        let length = LENGTH[s - 271] + 3 + r.bits(LENGTH_BITS[s - 271]);
        const slot = symbol(r, dist);
        let d = DISTANCE[slot] + 1;
        const n = DISTANCE_BITS[slot];
        if (slot > 9) {
          if (n > 4) d += r.long(n - 4) * 16;
          if (this.lowRepeats) this.lowRepeats--;
          else {
            const l = symbol(r, low);
            if (l < 16) this.lastLow = l;
            else this.lowRepeats = 15;
          }
          d += this.lastLow;
        } else if (n) d += r.bits(n);
        if (d >= 0x2000) length++;
        if (d >= 0x40000) length++;
        this.match3(d, length);
      } else if (s >= 263) {
        this.match3(SHORT[s - 263] + 1 + r.bits(SHORT_BITS[s - 263]), 2);
      } else if (s >= 259) {
        useDistance(old, s - 259);
        const l = symbol(r, rep);
        this.lastLength = LENGTH[l] + 2 + r.bits(LENGTH_BITS[l]);
        this.repeat(this.lastLength);
      } else if (s === 258) this.repeat(this.lastLength);
      else if (s === 257) this.program(() => r.bits(8));
      else {
        // 1: new codes. 00: the file's end. 01: that, and the next file starts with new codes.
        if (r.bits(1)) { this.codes3(r); return true; }
        if (r.bits(1)) this.codes = null;
        return false;
      }
    }
    return true;
  }

  match3(d, length) {
    const { old } = this;
    old[3] = old[2];
    old[2] = old[1];
    old[1] = old[0];
    old[0] = d;
    this.lastLength = length;
    this.out.copy(d, length);
  }

  /** A filter: a program, or the number of an earlier one, and what to run it on. */
  program(get) {
    const flags = get();
    let size = (flags & 7) + 1;
    if (size === 7) size = get() + 7;
    else if (size === 8) size = get() * 256 + get();
    const bytes = new Uint8Array(size + 3); // and zeros to look ahead into
    for (let i = 0; i < size; i++) bytes[i] = get();
    const r = new Bits(null);
    r.b = bytes;
    const number = () => {
      switch (r.bits(2)) {
        case 0: return r.bits(4);
        case 1: {
          const v = r.bits(8);
          return v >= 16 ? v : (0xffffff00 | (v << 4) | r.bits(4)) >>> 0;
        }
        case 2: return r.bits(16);
        default: return r.long(32);
      }
    };
    const { programs } = this;
    let i = this.lastProgram;
    if (flags & 0x80) {
      i = number();
      if (!i) programs.length = 0; // start the list again
      else i--;
    }
    if (i > programs.length) throw corrupt('a filter that was never sent');
    this.lastProgram = i;
    let ahead = number();
    if (flags & 0x40) ahead += 258;
    const known = programs[i];
    const length = flags & 0x20 ? number() : known?.length ?? 0;
    const regs = [0, 0, 0];
    if (flags & 0x10) {
      const which = r.bits(7);
      for (let k = 0; k < 7; k++) if (which & (1 << k)) regs[k] = number();
    }
    if (!known) {
      const n = number();
      if (!n || n > 0xffff || r.p + n * 8 > size * 8) throw corrupt("a filter's program");
      const b = new Uint8Array(n);
      for (let k = 0; k < n; k++) b[k] = r.bits(8);
      const crc = crc32Final(crc32Update(CRC_INIT, b)).toString(16).padStart(8, '0');
      const run = PROGRAMS[`${n}:${crc}`];
      if (!run) throw new Error("a filter RAR itself never wrote: not supported");
      programs[i] = { run, length };
    } else known.length = length;
    if (length > 1 << 22) throw corrupt('a filter over 4 MB');
    const { run } = programs[i];
    this.out.addFilter(ahead, length, (b, at) => run(b, at, regs));
  }
}

// What each symbol of 2.9 stands for, before its extra bits.
const LENGTH_BITS = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5];
const SHORT_BITS = [2, 2, 3, 4, 5, 6, 6, 6];
const DISTANCE_BITS = [4, ...Array(15).fill(2), 14, 0, 12].flatMap((n, bits) => Array(n).fill(bits));
const starts = (bits) => { let at = 0; return bits.map((n) => { const v = at; at += 2 ** n; return v; }); };
const LENGTH = starts(LENGTH_BITS), SHORT = starts(SHORT_BITS), DISTANCE = starts(DISTANCE_BITS);
