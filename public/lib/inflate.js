// Inflate: raw Deflate (RFC 1951) and Deflate64, decode only. No DOM.
//
// The browser's DecompressionStream('deflate-raw') does plain Deflate, so this
// is for Deflate64 ("enhanced deflate", PKWARE's zip method 9, 7-Zip's
// 040109), which Windows Explorer writes for big zips. Deflate64 is Deflate
// with three changes: a 64 KB window, distance codes 30 and 31 (base 32769
// and 49153, 14 extra bits), and length code 285 meaning 3 + 16 extra bits
// instead of 258. Plain Deflate is kept so the same code is tested against
// zlib.
//
// Blocks: stored (LEN / NLEN, then bytes), fixed Huffman or dynamic Huffman
// (code-length code, then the literal/length and distance code lengths). Bits
// are LSB-first; Huffman codes are packed from their most significant bit, so
// a lookup table is indexed by the code's bits reversed. Codes up to LUT_BITS
// long take one lookup; longer ones are decoded bit by bit (puff's way).
// Code sets are checked as zlib checks them (over-subscribed or incomplete
// sets are refused, except a single code of length 1).

import { blobReader, toStream } from './source.js';

const CHUNK = 1 << 20;  // read size
const LOW = 1 << 12;    // read more when fewer bytes than this are left (a block header needs < 400)
const WIN = 1 << 16;    // history kept (32 KB is enough for Deflate; Deflate64 needs 64 KB)
const OUT = 1 << 18;    // output chunk size
const MAXLEN = 65538;   // longest Deflate64 match
const LUT_BITS = 10;

const defaultCutOff = () => new Error('deflate data is cut off');
const corrupt = (what) => new Error(`corrupt deflate data: ${what}`);

// Length codes 257-285: base and extra bits. Code 285 is 258 in Deflate, 3 + 16 bits in Deflate64.
const LBASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEXT = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
// Distance codes 0-31 (30 and 31 are Deflate64 only).
const DBASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537,
  2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577, 32769, 49153];
const DEXT = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13, 14, 14];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// ---------------------------------------------------------------- Huffman tables

/**
 * A decoding table from code lengths: `lut[reversed low bits]` is
 * (symbol << 4) | length for codes up to LUT_BITS long, 0 otherwise; `count`
 * and `sym` (symbols in canonical order) decode the longer ones. `what`
 * names the table in errors; `codes` is true for the code-length code, which
 * must be complete.
 */
function buildTable(lens, n, what, codes = false) {
  const count = new Uint16Array(16);
  for (let i = 0; i < n; i++) count[lens[i]]++;
  count[0] = 0;
  let max = 0;
  for (let l = 1; l < 16; l++) if (count[l]) max = l;
  let left = 1;
  for (let l = 1; l < 16; l++) {
    left = (left << 1) - count[l];
    if (left < 0) throw corrupt(`over-subscribed ${what} code`);
  }
  if (left > 0 && max && (codes || max !== 1)) throw corrupt(`incomplete ${what} code`);
  const offs = new Uint16Array(16);
  for (let l = 1; l < 15; l++) offs[l + 1] = offs[l] + count[l];
  const sym = new Uint16Array(n);
  for (let i = 0; i < n; i++) if (lens[i]) sym[offs[lens[i]]++] = i;
  const lut = new Int32Array(1 << LUT_BITS);
  const next = new Uint16Array(16);
  let code = 0;
  for (let l = 1; l < 16; l++) { next[l] = code; code = (code + count[l]) << 1; }
  for (let i = 0; i < n; i++) {
    const l = lens[i];
    if (!l || l > LUT_BITS) continue;
    let c = next[l]++, r = 0;
    for (let k = 0; k < l; k++) { r = (r << 1) | (c & 1); c >>= 1; }
    for (let j = r; j < 1 << LUT_BITS; j += 1 << l) lut[j] = (i << 4) | l;
  }
  return { lut, count, sym };
}

/** A code longer than LUT_BITS (or a bad one: -1), from the low bits of `bb`, as (symbol << 4) | length. */
function slowDecode(t, bb) {
  let code = 0, first = 0, index = 0;
  for (let l = 1; l < 16; l++) {
    code |= (bb >>> (l - 1)) & 1;
    const c = t.count[l];
    if (code - c < first) return (t.sym[index + code - first] << 4) | l;
    index += c;
    first = (first + c) << 1;
    code <<= 1;
  }
  return -1;
}

let fixed = null;
function fixedTables() {
  if (!fixed) {
    const l = new Uint8Array(288);
    l.fill(8, 0, 144); l.fill(9, 144, 256); l.fill(7, 256, 280); l.fill(8, 280, 288);
    fixed = { lit: buildTable(l, 288, 'literal/length'), dist: buildTable(new Uint8Array(32).fill(5), 32, 'distance') };
  }
  return fixed;
}

// ---------------------------------------------------------------- bit reader

/**
 * LSB-first bits over a byte source ({ read(n) }, lib/source.js). `bb` holds
 * `bc` unread bits in its low end; reading past the data reads zeros, and
 * over() says whether that happened.
 */
function bitReader(src) {
  return {
    buf: new Uint8Array(0), p: 0, len: 0, bb: 0, bc: 0, eof: false, base: 0,
    async fill() {
      if (this.eof || this.len - this.p >= LOW) return;
      const more = await src.read(CHUNK);
      if (more.length < CHUNK) this.eof = true;
      // Keep a few bytes before p, so bytes already in bb can be given back (unread()).
      const keep = Math.min(this.p, 8);
      const rest = this.buf.subarray(this.p - keep, this.len);
      const b = new Uint8Array(rest.length + more.length);
      b.set(rest); b.set(more, rest.length);
      this.base += this.p - keep;
      this.buf = b; this.p = keep; this.len = b.length;
    },
    need(n) {
      while (this.bc < n) { this.bb |= (this.p < this.len ? this.buf[this.p] : 0) << this.bc; this.p++; this.bc += 8; }
    },
    get(n) {
      this.need(n);
      const v = this.bb & ((1 << n) - 1);
      this.bb >>>= n; this.bc -= n;
      return v;
    },
    /** Drop the bits up to a byte boundary, and give back the whole bytes still in bb. */
    unread() {
      this.p -= this.bc >> 3;
      this.bb = 0; this.bc = 0;
    },
    /** Bits used went past the data. */
    over() { return this.eof && this.p - (this.bc >> 3) > this.len; },
    /** Input bytes used so far (whole bytes). */
    get pos() { return this.base + this.p - (this.bc >> 3); },
  };
}

function decodeSym(r, t) {
  r.need(15);
  let e = t.lut[r.bb & ((1 << LUT_BITS) - 1)];
  if (!e) e = slowDecode(t, r.bb);
  if (e < 0) { r.bc -= 15; throw corrupt('bad code'); } // (bits marked used, so over() can tell a cut-off)
  r.bb >>>= e & 15; r.bc -= e & 15;
  return e >> 4;
}

/** The literal/length and distance tables of a dynamic block. */
function dynamicTables(r, d64) {
  const nlen = r.get(5) + 257, ndist = r.get(5) + 1, ncode = r.get(4) + 4;
  if (nlen > 286 || ndist > (d64 ? 32 : 30)) throw corrupt('too many length or distance codes');
  const cl = new Uint8Array(19);
  for (let i = 0; i < ncode; i++) cl[CL_ORDER[i]] = r.get(3);
  const ct = buildTable(cl, 19, 'code length', true);
  const lens = new Uint8Array(nlen + ndist);
  for (let i = 0; i < nlen + ndist;) {
    const s = decodeSym(r, ct);
    if (s < 16) { lens[i++] = s; continue; }
    let rep, v = 0;
    if (s === 16) {
      if (!i) throw corrupt('repeat with no previous length');
      v = lens[i - 1]; rep = 3 + r.get(2);
    } else rep = s === 17 ? 3 + r.get(3) : 11 + r.get(7);
    if (i + rep > nlen + ndist) throw corrupt('too many code lengths');
    lens.fill(v, i, i + rep); i += rep;
  }
  if (!lens[256]) throw corrupt('no end-of-block code');
  return { lit: buildTable(lens.subarray(0, nlen), nlen, 'literal/length'),
    dist: buildTable(lens.subarray(nlen), ndist, 'distance') };
}

// ---------------------------------------------------------------- inflate

/** Put the hot loop's bit state back (before an error, so over() can tell a cut-off from corrupt data). */
function save(r, bb, bc, p) { r.bb = bb; r.bc = bc; r.p = p; }

/**
 * Decode Huffman-coded symbols into `w.out` until the end of the block
 * (returns true), the output chunk is full or the input needs refilling
 * (false). The hot loop: state in locals.
 */
function codes(r, w, lit, dist, d64) {
  const buf = r.buf, len = r.len, out = w.out, stop = WIN + OUT;
  const llut = lit.lut, dlut = dist.lut, mask = (1 << LUT_BITS) - 1;
  const lastLen = d64 ? 3 : 258, lastExt = d64 ? 16 : 0;
  const ndist = d64 ? 32 : 30;
  let bb = r.bb, bc = r.bc, p = r.p, op = w.op, done = false;
  const limit = r.eof ? Infinity : len - 16;
  while (op < stop && p < limit) {
    while (bc <= 24) { bb |= (p < len ? buf[p] : 0) << bc; p++; bc += 8; }
    let e = llut[bb & mask];
    if (!e) { e = slowDecode(lit, bb); if (e < 0) { save(r, bb, bc - 15, p); throw corrupt('bad literal/length code'); } }
    bb >>>= e & 15; bc -= e & 15;
    let s = e >> 4;
    if (s < 256) { out[op++] = s; continue; }
    if (s === 256) { done = true; break; }
    s -= 257;
    if (s > 28) { save(r, bb, bc, p); throw corrupt('bad length code'); }
    let n, x;
    if (s === 28) { n = lastLen; x = lastExt; } else { n = LBASE[s]; x = LEXT[s]; }
    if (x) {
      while (bc <= 24) { bb |= (p < len ? buf[p] : 0) << bc; p++; bc += 8; }
      n += bb & ((1 << x) - 1); bb >>>= x; bc -= x;
    }
    while (bc <= 24) { bb |= (p < len ? buf[p] : 0) << bc; p++; bc += 8; }
    e = dlut[bb & mask];
    if (!e) { e = slowDecode(dist, bb); if (e < 0) { save(r, bb, bc - 15, p); throw corrupt('bad distance code'); } }
    bb >>>= e & 15; bc -= e & 15;
    s = e >> 4;
    if (s >= ndist) { save(r, bb, bc, p); throw corrupt('bad distance code'); }
    let d = DBASE[s];
    x = DEXT[s];
    if (x) {
      while (bc <= 24) { bb |= (p < len ? buf[p] : 0) << bc; p++; bc += 8; }
      d += bb & ((1 << x) - 1); bb >>>= x; bc -= x;
    }
    if (d > op || d > w.total + op - w.from) { save(r, bb, bc, p); throw corrupt('distance too far back'); }
    if (d >= n && n > 32) { out.copyWithin(op, op - d, op - d + n); op += n; }
    else { for (let i = op - d, end = op + n; op < end;) out[op++] = out[i++]; }
  }
  save(r, bb, bc, p); w.op = op;
  if (r.over()) throw new Error('cut off'); // made into cutOff() by the caller
  return done;
}

/**
 * Inflate raw Deflate (or Deflate64 with `deflate64`) from a byte source
 * ({ read(n) }, lib/source.js) as an async iterator of chunks. Stops after
 * the final block; anything after it isn't read. `cutOff` makes the error for
 * data that ends early; onPos(n) gets the input bytes used so far.
 */
export async function* inflateChunks(src, { deflate64 = false, cutOff = defaultCutOff, onPos = () => {} } = {}) {
  const r = bitReader(src);
  // total: bytes already yielded before `from` (history the window may reach back into)
  const w = { out: new Uint8Array(WIN + OUT + MAXLEN), op: 0, from: 0, total: 0 };
  const flush = () => {
    const c = w.out.slice(w.from, w.op);
    w.total += w.op - w.from;
    if (w.op > WIN) { w.out.copyWithin(0, w.op - WIN, w.op); w.op = WIN; }
    w.from = w.op;
    return c;
  };
  const check = () => { if (r.over()) throw cutOff(); };
  try {
    for (let last = 0; !last;) {
      await r.fill();
      last = r.get(1);
      const type = r.get(2);
      if (type === 0) {
        r.unread(); // the bits to the byte boundary are padding
        r.need(32);
        const n = r.get(16), nn = r.get(16);
        r.unread();
        check();
        if (n !== (~nn & 0xffff)) throw corrupt('stored block length');
        let left = n;
        while (left) {
          await r.fill();
          const k = Math.min(left, r.len - r.p, WIN + OUT - w.op);
          if (k <= 0 && r.eof) throw cutOff();
          w.out.set(r.buf.subarray(r.p, r.p + k), w.op);
          w.op += k; r.p += k; left -= k;
          if (w.op >= WIN + OUT) { onPos(r.pos); yield flush(); }
        }
      } else if (type === 3) {
        check();
        throw corrupt('bad block type');
      } else {
        const t = type === 1 ? fixedTables() : dynamicTables(r, deflate64);
        check();
        for (;;) {
          let done;
          try { done = codes(r, w, t.lit, t.dist, deflate64); }
          catch (e) { if (r.over()) throw cutOff(); throw e; }
          if (w.op >= WIN + OUT) { onPos(r.pos); yield flush(); }
          if (done) break;
          await r.fill();
        }
      }
    }
    onPos(r.pos);
    if (w.op > w.from) yield flush();
  } catch (e) {
    // Past the end of the data the reader gives zeros, which can look corrupt in other ways first.
    if (r.over()) throw cutOff();
    throw e;
  }
}

/**
 * What can be had from damaged or unfinished raw Deflate, all in memory: { bytes, end }. Every byte comes from data
 * that's there, one symbol at a time, where inflateChunks gives nothing of the piece an error is in. `end` is where the
 * data properly ends: after the last block, or the input's own end if that's between two blocks (a writer that flushed
 * and never finished); -1 if it's cut off or damaged before that.
 */
export async function salvage(data) {
  let sent = false;
  const r = bitReader({ async read() { if (sent) return new Uint8Array(0); sent = true; return data; } });
  await r.fill();
  r.eof = true;
  let out = new Uint8Array(Math.max(4096, data.length * 4)), op = 0;
  const room = (n) => {
    if (op + n <= out.length) return;
    const b = new Uint8Array(Math.max(out.length * 2, op + n));
    b.set(out.subarray(0, op));
    out = b;
  };
  const done = (end) => ({ bytes: out.subarray(0, op), end });
  try {
    for (let last = 0; !last;) {
      if (op && r.pos >= data.length) return done(data.length);
      last = r.get(1);
      const type = r.get(2);
      if (type === 3) return done(-1);
      if (type === 0) {
        r.unread();
        const n = r.get(16), nn = r.get(16);
        r.unread();
        if (r.over() || n !== (~nn & 0xffff)) return done(-1);
        const part = data.subarray(r.p, r.p + n);
        room(part.length);
        out.set(part, op);
        op += part.length; r.p += part.length;
        if (part.length < n) return done(-1);
        continue;
      }
      const t = type === 1 ? fixedTables() : dynamicTables(r, false);
      for (;;) {
        const s = decodeSym(r, t.lit);
        if (r.over()) return done(-1);
        if (s === 256) break;
        room(258);
        if (s < 256) { out[op++] = s; continue; }
        if (s > 285) return done(-1);
        const n = LBASE[s - 257] + r.get(LEXT[s - 257]);
        const c = decodeSym(r, t.dist);
        if (c > 29) return done(-1);
        const d = DBASE[c] + r.get(DEXT[c]);
        if (r.over() || d > op) return done(-1);
        for (const to = op + n; op < to; op++) out[op] = out[op - d];
      }
    }
    return done(r.pos);
  } catch { return done(-1); } // a bad code or table
}

/** Inflate a Blob of raw Deflate64 (or Deflate, `deflate64: false`) data as a ReadableStream. */
export function inflate(blob, { deflate64 = true, onBytes = () => {} } = {}) {
  let reported = 0;
  const onPos = (pos) => { if (pos > reported) { onBytes(pos - reported); reported = pos; } };
  return toStream(inflateChunks(blobReader(blob, defaultCutOff), { deflate64, onPos }));
}
