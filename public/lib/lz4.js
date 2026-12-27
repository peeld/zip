// LZ4 (.lz4), both directions, written from lz4's lz4_Frame_format.md and
// lz4_Block_format.md. No DOM. Works on a Blob: lz4Info walks the frame and
// block headers without decompressing; unlz4 decompresses front to back as a
// stream; lz4 compresses one.
//
// Read: several frames end to end, skippable frames, linked or independent
// blocks, stored blocks, the XXH32 header, block and content checksums (all
// verified), the content size (checked), and the legacy format (`lz4 -l`,
// which the Linux kernel reads: 8 MB blocks with no checksums and no end mark).
// Zero padding after the last frame is ignored (a kernel's initramfs has some).
// Not read: frames that need a dictionary (`--dict-id`).
//
// Written: one frame of independent 4 MB blocks with the content size and
// checksum, as `lz4 --content-size` writes, or the legacy format (`legacy`).
// Level 1 is LZ4's fast greedy parse (one hash probe a position); levels 2-12
// search a hash chain (2^(level-1) candidates, as lz4hc's levels 2-9 do) for
// the longest match. lz4's own levels 10-12 use an optimal parser, which is
// not done here: they only search further.

import { blobReader, toStream } from './source.js';

const MAGIC = 0x184d2204;
const LEGACY = 0x184c2102;
const LEGACY_BLOCK = 8 << 20;
const BLOCK_SIZES = [0, 0, 0, 0, 64 << 10, 256 << 10, 1 << 20, 4 << 20]; // by BD's block-max code (4-7)
const WINDOW = 1 << 16;  // offsets are 16 bits
const MIN_MATCH = 4;
const LAST_LITERALS = 5; // the last 5 bytes of a block are always literals
const MF_LIMIT = 12;     // and no match starts in the last 12

const le32 = (b, p) => (b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24)) >>> 0;
const isSkippable = (magic) => (magic & 0xfffffff0) >>> 0 === 0x184d2a50;
/** The most a block of n bytes can compress to (LZ4_COMPRESSBOUND). */
const bound = (n) => n + Math.floor(n / 255) + 16;

/** True for the first bytes of an LZ4 frame or a legacy one (a skippable frame first isn't recognised: zstd shares that magic). */
export const isLz4 = (b) => b.length >= 4 && [MAGIC, LEGACY].includes(le32(b, 0));

const cutOff = () => new Error('lz4 file is cut off');
const corrupt = (what) => new Error(`corrupt lz4 file: ${what}`);

// ---------------------------------------------------------------- XXH32

const P1 = 0x9e3779b1, P2 = 0x85ebca77, P3 = 0xc2b2ae3d, P4 = 0x27d4eb2f, P5 = 0x165667b1;
const rotl = (x, r) => (x << r) | (x >>> (32 - r));
const round = (acc, lane) => Math.imul(rotl((acc + Math.imul(lane, P2)) | 0, 13), P1);

/** Streaming XXH32 (seed 0): update(bytes) as often as needed, then digest() (a uint32). */
export function xxh32() {
  let v1 = (P1 + P2) | 0, v2 = P2 | 0, v3 = 0, v4 = -P1 | 0;
  const mem = new Uint8Array(16);
  let memLen = 0, total = 0;
  function lanes(b, p, end) { // whole 16-byte stripes of b[p, end)
    for (; p + 16 <= end; p += 16) {
      v1 = round(v1, le32(b, p));
      v2 = round(v2, le32(b, p + 4));
      v3 = round(v3, le32(b, p + 8));
      v4 = round(v4, le32(b, p + 12));
    }
    return p;
  }
  return {
    update(b) {
      total += b.length;
      let p = 0;
      if (memLen) {
        const take = Math.min(16 - memLen, b.length);
        mem.set(b.subarray(0, take), memLen);
        memLen += take;
        p = take;
        if (memLen < 16) return;
        lanes(mem, 0, 16);
        memLen = 0;
      }
      p = lanes(b, p, b.length);
      mem.set(b.subarray(p), 0);
      memLen = b.length - p;
    },
    digest() {
      let h = total >= 16 ? (rotl(v1, 1) + rotl(v2, 7) + rotl(v3, 12) + rotl(v4, 18)) | 0 : P5 | 0;
      h = (h + total) | 0; // the length mod 2^32
      let p = 0;
      for (; p + 4 <= memLen; p += 4) h = Math.imul(rotl((h + Math.imul(le32(mem, p), P3)) | 0, 17), P4);
      for (; p < memLen; p++) h = Math.imul(rotl((h + Math.imul(mem[p], P5)) | 0, 11), P1);
      h = Math.imul(h ^ (h >>> 15), P2);
      h = Math.imul(h ^ (h >>> 13), P3);
      return (h ^ (h >>> 16)) >>> 0;
    },
  };
}

const xxh32Of = (b) => { const h = xxh32(); h.update(b); return h.digest(); };

// ---------------------------------------------------------------- block decoding

/**
 * Decode one block, src[s, end), into out from `op`. Matches may reach back
 * to `floor` (the start of the history kept from earlier blocks) and the
 * output may not pass `limit`. Returns the new end of the output.
 */
function decodeBlock(src, s, end, out, op, floor, limit) {
  for (;;) {
    if (s >= end) throw corrupt('block ends in the middle of a sequence');
    const token = src[s++];
    let lit = token >>> 4;
    if (lit === 15) {
      let b;
      do { if (s >= end) throw corrupt('literal length'); b = src[s++]; lit += b; } while (b === 255);
    }
    if (s + lit > end || op + lit > limit) throw corrupt('literals run past the block');
    if (lit < 32) for (let i = 0; i < lit; i++) out[op + i] = src[s + i];
    else out.set(src.subarray(s, s + lit), op);
    op += lit;
    s += lit;
    if (s === end) return op; // the last sequence is literals only
    if (s + 2 > end) throw corrupt('match offset');
    const off = src[s] | (src[s + 1] << 8);
    s += 2;
    if (off === 0 || op - off < floor) throw corrupt('match offset points before the data');
    let len = token & 15;
    if (len === 15) {
      let b;
      do { if (s >= end) throw corrupt('match length'); b = src[s++]; len += b; } while (b === 255);
    }
    len += MIN_MATCH;
    if (op + len > limit) throw corrupt('match runs past the block');
    let m = op - off;
    if (off >= len && len > 32) { out.copyWithin(op, m, m + len); op += len; }
    else for (const e = op + len; op < e;) out[op++] = out[m++];
  }
}

/** Decode one raw LZ4 block (no frame: squashfs stores its blocks this way) of at most `max` bytes. */
export function unlz4Block(src, max) {
  const out = new Uint8Array(max);
  if (!src.length) throw corrupt('empty block');
  return out.subarray(0, decodeBlock(src, 0, src.length, out, 0, 0, max));
}

// ---------------------------------------------------------------- frames

async function exact(src, n) {
  const b = await src.read(n);
  if (b.length < n) throw cutOff();
  return b;
}

/** The frame descriptor after the magic number: { linked, blockChecksum, checksum, size, blockMax, dict, headerSize }. */
function parseDescriptor(d) {
  const flg = d[0], bd = d[1];
  if (flg >> 6 !== 1) throw new Error(`lz4 frame version ${flg >> 6} isn't supported`);
  if (flg & 2 || bd & 0x8f) throw corrupt('reserved bits set in the frame header');
  const code = (bd >> 4) & 7;
  if (code < 4) throw corrupt('block size code');
  const size = flg & 8 ? le32(d, 2) + le32(d, 6) * 2 ** 32 : null;
  const headerSize = 3 + (flg & 8 ? 8 : 0) + (flg & 1 ? 4 : 0);
  return { linked: !(flg & 0x20), blockChecksum: !!(flg & 0x10), checksum: !!(flg & 4), size, blockMax: BLOCK_SIZES[code], dict: !!(flg & 1), headerSize };
}

async function readDescriptor(src) {
  const d0 = await exact(src, 2);
  const n = 3 + (d0[0] & 8 ? 8 : 0) + (d0[0] & 1 ? 4 : 0);
  const d = new Uint8Array(n);
  d.set(d0);
  d.set(await exact(src, n - 2), 2);
  const head = parseDescriptor(d);
  if (((xxh32Of(d.subarray(0, n - 1)) >>> 8) & 0xff) !== d[n - 1]) throw corrupt('frame header checksum');
  if (head.dict) throw new Error('this lz4 file needs a dictionary (lz4 -D), which isn\'t supported');
  return head;
}

/** One frame, after its magic number. Yields the output block by block. */
async function* frame(src) {
  const head = await readDescriptor(src);
  // Linked blocks may copy from the 64 KB before them: keep it in front.
  const keep = head.linked ? WINDOW : 0;
  const buf = new Uint8Array(keep + head.blockMax);
  let have = 0; // history bytes at the start of buf
  const hash = head.checksum ? xxh32() : null;
  let total = 0;
  for (;;) {
    const word = le32(await exact(src, 4), 0);
    if (word === 0) break; // the end mark
    const stored = word >>> 31, size = word & 0x7fffffff;
    if (size > head.blockMax) throw corrupt('block size');
    const data = await exact(src, size);
    if (head.blockChecksum && le32(await exact(src, 4), 0) !== xxh32Of(data)) throw new Error('lz4 block checksum failed: the data is corrupt');
    const start = keep ? have : 0;
    let end;
    if (stored) { buf.set(data, start); end = start + size; }
    else end = decodeBlock(data, 0, size, buf, start, 0, start + head.blockMax);
    const out = buf.slice(start, end);
    total += out.length;
    if (keep) { // slide: the last 64 KB become the next block's history
      const from = Math.max(0, end - WINDOW);
      buf.copyWithin(0, from, end);
      have = end - from;
    }
    if (out.length) {
      hash?.update(out);
      yield out;
    }
  }
  if (head.size !== null && total !== head.size) throw corrupt("the content size doesn't match");
  if (hash && le32(await exact(src, 4), 0) !== hash.digest()) throw new Error('lz4 checksum failed: the data is corrupt');
}

/**
 * A legacy frame, after its magic. Blocks run until the end of the data or
 * a word too big to be a block size, which is the next frame's magic number:
 * returned so the caller can go on with it.
 */
async function* legacy(src, next) {
  const buf = new Uint8Array(LEGACY_BLOCK);
  for (;;) {
    const w = await src.read(4);
    if (!w.length) return;
    if (w.length < 4) throw cutOff();
    const size = le32(w, 0);
    if (size > bound(LEGACY_BLOCK) || size === 0) { next.magic = size; return; }
    const end = decodeBlock(await exact(src, size), 0, size, buf, 0, 0, LEGACY_BLOCK);
    if (end) yield buf.slice(0, end);
  }
}

/** Whether the rest of the source is zero bytes (padding after the last frame). */
async function zerosToEnd(src) {
  for (;;) {
    const b = await src.read(1 << 16);
    if (!b.length) return true;
    if (b.some((x) => x !== 0)) return false;
  }
}

/**
 * Decompress a .lz4 Blob to a stream. Checksums and content sizes are
 * verified; corrupt or cut-off data errors the stream. onBytes(n) reports
 * progress through the input.
 */
export function unlz4(blob, { onBytes = () => {} } = {}) {
  const src = blobReader(blob, cutOff);
  let reported = 0;
  const progress = () => { onBytes(src.pos - reported); reported = src.pos; };
  async function* all() {
    let pending = null; // a magic number a legacy frame ended on
    for (let frames = 0; ; frames++) {
      let magic = pending;
      const at = src.pos - (pending === null ? 0 : 4);
      pending = null;
      if (magic === null) {
        const m = await src.read(4);
        if (!m.length && frames) return;
        magic = m.length === 4 ? le32(m, 0) : -1;
      }
      if (magic === MAGIC) {
        for await (const c of frame(src)) { progress(); yield c; }
      } else if (magic === LEGACY) {
        const next = {};
        for await (const c of legacy(src, next)) { progress(); yield c; }
        if ('magic' in next) pending = next.magic;
        else return progress();
      } else if (isSkippable(magic)) {
        await src.skip(le32(await exact(src, 4), 0));
      } else if (frames && magic === 0 && await zerosToEnd(src)) {
        return progress();
      } else if (frames) {
        throw new Error(`not lz4 data after the end of the lz4 frame (at byte ${at})`);
      } else {
        throw new Error('not an lz4 file');
      }
      progress();
    }
  }
  return toStream(all());
}

/**
 * Read the structure of a .lz4 Blob from its frame and block headers, without
 * decompressing: { frames, legacy (any frame is), size (null unless every
 * frame stores it), checksum (every frame has one), linked (any frame's blocks
 * are), blockMax (the largest) }. Throws if it isn't lz4, is cut off, or needs
 * a dictionary.
 */
export async function lz4Info(blob) {
  const at = async (pos, n) => new Uint8Array(await blob.slice(pos, pos + n).arrayBuffer());
  const info = { frames: 0, legacy: false, size: 0, checksum: true, linked: false, blockMax: 0 };
  let pos = 0, pending = null;
  while (pos < blob.size || !info.frames) {
    let magic = pending;
    if (magic === null) {
      const m = await at(pos, 4);
      magic = m.length === 4 ? le32(m, 0) : -1;
      pos += 4;
    }
    pending = null;
    if (isSkippable(magic)) {
      const s = await at(pos, 4);
      if (s.length < 4) throw cutOff();
      pos += 4 + le32(s, 0);
      if (pos > blob.size) throw cutOff();
      if (pos === blob.size && !info.frames) return { ...info, checksum: false };
      continue;
    }
    if (magic === LEGACY) {
      Object.assign(info, { legacy: true, size: null, checksum: false, blockMax: Math.max(info.blockMax, LEGACY_BLOCK) });
      info.frames++;
      for (;;) {
        const w = await at(pos, 4);
        if (!w.length) break;
        if (w.length < 4) throw cutOff();
        pos += 4;
        const size = le32(w, 0);
        if (size > bound(LEGACY_BLOCK) || size === 0) { pending = size; break; }
        pos += size;
        if (pos > blob.size) throw cutOff();
      }
      continue;
    }
    if (magic === 0 && info.frames) {
      const rest = await at(pos, blob.size - pos); // padding is small; a big non-zero tail fails anyway
      if (rest.every((x) => x === 0)) break;
    }
    if (magic !== MAGIC) {
      throw new Error(info.frames ? `not lz4 data after the end of the lz4 frame (at byte ${pos - 4})` : 'not an lz4 file');
    }
    const d = await at(pos, 15);
    if (d.length < 3) throw cutOff();
    const head = parseDescriptor(d);
    if (d.length < head.headerSize) throw cutOff();
    if (((xxh32Of(d.subarray(0, head.headerSize - 1)) >>> 8) & 0xff) !== d[head.headerSize - 1]) throw corrupt('frame header checksum');
    if (head.dict) throw new Error('this lz4 file needs a dictionary (lz4 -D), which isn\'t supported');
    pos += head.headerSize;
    for (;;) {
      const w = await at(pos, 4);
      if (w.length < 4) throw cutOff();
      pos += 4;
      const word = le32(w, 0);
      if (!word) break;
      if ((word & 0x7fffffff) > head.blockMax) throw corrupt('block size');
      pos += (word & 0x7fffffff) + (head.blockChecksum ? 4 : 0);
    }
    if (head.checksum) pos += 4;
    if (pos > blob.size) throw cutOff();
    info.frames++;
    info.size = info.size === null || head.size === null ? null : info.size + head.size;
    info.checksum &&= head.checksum;
    info.linked ||= head.linked;
    info.blockMax = Math.max(info.blockMax, head.blockMax);
  }
  return info;
}

// ---------------------------------------------------------------- block encoding

const HASH_LOG = 16;
const read32 = (b, p) => b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24);
const hash4 = (v) => Math.imul(v, 0x9e3779b1) >>> (32 - HASH_LOG);

/** Writes sequences to `out`; `o` is the write position. */
class Sink {
  constructor(out) { this.out = out; this.o = 0; }
  len(n) { // the bytes after a 15 in a token
    const out = this.out;
    for (; n >= 255; n -= 255) out[this.o++] = 255;
    out[this.o++] = n;
  }
  /** Literals src[a, b), then a match of `len` bytes `off` back (len 0: the last literals, no match). */
  seq(src, a, b, off, len) {
    const out = this.out, lit = b - a, ml = len - MIN_MATCH;
    out[this.o++] = (Math.min(lit, 15) << 4) | (len ? Math.min(ml, 15) : 0);
    if (lit >= 15) this.len(lit - 15);
    if (lit < 32) for (let i = a; i < b; i++) out[this.o++] = src[i];
    else { out.set(src.subarray(a, b), this.o); this.o += lit; }
    if (!len) return;
    out[this.o++] = off & 255;
    out[this.o++] = off >> 8;
    if (ml >= 15) this.len(ml - 15);
  }
}

/** Length of the match at p against q (q < p), up to `limit` for p. */
function extend(src, p, q, limit) {
  let n = 0;
  while (p + n + 4 <= limit && read32(src, p + n) === read32(src, q + n)) n += 4;
  while (p + n < limit && src[p + n] === src[q + n]) n++;
  return n;
}

/** Level 1: one hash probe a position, skipping faster through data that doesn't match (LZ4_compress_fast). */
function compressFast(src, end, sink, table) {
  table.fill(-1);
  const mfLimit = end - MF_LIMIT, matchLimit = end - LAST_LITERALS;
  let anchor = 0, p = 0, misses = 1 << 6;
  while (p < mfLimit) {
    const v = read32(src, p), h = hash4(v);
    let q = table[h];
    table[h] = p;
    if (q < 0 || p - q >= WINDOW || read32(src, q) !== v) {
      p += misses++ >> 6;
      continue;
    }
    while (p > anchor && q > 0 && src[p - 1] === src[q - 1]) { p--; q--; }
    const len = MIN_MATCH + extend(src, p + MIN_MATCH, q + MIN_MATCH, matchLimit);
    sink.seq(src, anchor, p, p - q, len);
    p += len;
    anchor = p;
    misses = 1 << 6;
    if (p - 2 < mfLimit) table[hash4(read32(src, p - 2))] = p - 2;
  }
  sink.seq(src, anchor, end, 0, 0);
}

/** Levels 2-12: the longest of up to `tries` matches along a hash chain. */
function compressChain(src, end, sink, head, chain, tries) {
  head.fill(-1);
  const mfLimit = end - MF_LIMIT, matchLimit = end - LAST_LITERALS;
  let anchor = 0, p = 0, next = 0; // next: the first position not yet in the chain
  const insert = (to) => {
    for (; next < to; next++) {
      const h = hash4(read32(src, next));
      const prev = head[h];
      chain[next & (WINDOW - 1)] = prev < 0 || next - prev >= WINDOW ? 0 : next - prev;
      head[h] = next;
    }
  };
  while (p < mfLimit) {
    insert(p);
    let best = 0, bestQ = 0;
    const h = hash4(read32(src, p));
    let q = head[h], n = tries;
    if (q >= 0 && p - q < WINDOW) {
      while (n-- > 0) {
        if (src[q + best] === src[p + best] && read32(src, q) === read32(src, p)) {
          const len = MIN_MATCH + extend(src, p + MIN_MATCH, q + MIN_MATCH, matchLimit);
          if (len > best) { best = len; bestQ = q; if (p + len >= matchLimit) break; }
        }
        const d = chain[q & (WINDOW - 1)];
        if (!d) break;
        q -= d;
        if (p - q >= WINDOW) break;
      }
    }
    if (best < MIN_MATCH) { p++; continue; }
    let s = p, t = bestQ;
    while (s > anchor && t > 0 && src[s - 1] === src[t - 1]) { s--; t--; best++; }
    sink.seq(src, anchor, s, s - t, best);
    p = s + best;
    anchor = p;
  }
  sink.seq(src, anchor, end, 0, 0);
}

/** A compressor for blocks up to `max` bytes: block(src) returns its compressed bytes (a view, valid until the next call). */
function blockCompressor(max, level) {
  const sink = new Sink(new Uint8Array(bound(max)));
  const head = new Int32Array(1 << HASH_LOG);
  const chain = level > 1 ? new Uint16Array(WINDOW) : null;
  const tries = 1 << (Math.min(level, 12) - 1);
  return (src) => {
    sink.o = 0;
    if (src.length < MF_LIMIT + 1) sink.seq(src, 0, src.length, 0, 0);
    else if (level > 1) compressChain(src, src.length, sink, head, chain, tries);
    else compressFast(src, src.length, sink, head);
    return sink.out.subarray(0, sink.o);
  };
}

/** One block compressed on its own, for the tests: decodes with any LZ4 block decoder. */
export function lz4Block(src, level = 1) {
  return blockCompressor(src.length, level)(src).slice();
}

const u32 = (n) => new Uint8Array([n, n >>> 8, n >>> 16, n >>> 24]);

/** The frame header: magic, FLG (version 1, independent blocks, content size and checksum), BD (4 MB), size, HC. */
function frameHeader(size) {
  const d = new Uint8Array(11);
  d[0] = 0x40 | 0x20 | 0x08 | 0x04;
  d[1] = 7 << 4;
  for (let i = 0; i < 8; i++) d[2 + i] = Math.floor(size / 2 ** (8 * i)) & 255;
  d[10] = (xxh32Of(d.subarray(0, 10)) >>> 8) & 0xff;
  const out = new Uint8Array(15);
  out.set(u32(MAGIC));
  out.set(d, 4);
  return out;
}

/**
 * Compress a Blob to .lz4: a stream. `level` 1-12 (1: fast, the default;
 * 9: lz4 -9's search depth), `legacy`: the old format the Linux kernel reads
 * (lz4 -l). onBytes(n) reports progress through the input.
 */
export function lz4(blob, { level = 1, legacy: old = false, onBytes = () => {} } = {}) {
  const max = old ? LEGACY_BLOCK : BLOCK_SIZES[7];
  async function* all() {
    const block = blockCompressor(max, level);
    const hash = old ? null : xxh32();
    yield old ? u32(LEGACY) : frameHeader(blob.size);
    for (let pos = 0; pos < blob.size; pos += max) {
      const src = new Uint8Array(await blob.slice(pos, pos + max).arrayBuffer());
      const packed = block(src);
      hash?.update(src);
      // A frame stores a block that doesn't shrink as it is; a legacy file can't.
      const store = !old && packed.length >= src.length;
      const data = store ? src : packed;
      const out = new Uint8Array(4 + data.length);
      out.set(u32((data.length | (store ? 0x80000000 : 0)) >>> 0));
      out.set(data, 4);
      onBytes(src.length);
      yield out;
    }
    if (!old) {
      const end = new Uint8Array(8);
      end.set(u32(hash.digest()), 4); // the end mark (0), then the content checksum
      yield end;
    }
  }
  return toStream(all());
}

/** Output name for a decompressed .lz4: strips the extension; .tlz4 -> .tar. */
export function unlz4Name(name, type) {
  const m = /^(.+?)\.tlz4$/i.exec(name);
  if (m) return `${m[1]}.tar`;
  const n = /^(.+?)\.lz4$/i.exec(name);
  if (n) return /\.[^./]+$/.test(n[1]) ? n[1] : n[1] + (type?.ext ? `.${type.ext}` : '');
  return `${name}.out`;
}
