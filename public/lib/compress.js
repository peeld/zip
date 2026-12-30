// .Z (Unix compress), decode only. No DOM. Written from the format, with
// gzip's unlzw.c as the reference for its odd corners (there is no spec).
//
// 3 bytes: 1f 9d, then the most bits a code can have (9 to 16) and the "block
// mode" flag. Then LZW codes, LSB-first, 9 bits wide to begin with. 0-255 are
// bytes; in block mode 256 clears the table. Each code after the first adds
// a string (the one before it and one more byte), and a full table stays as it is.
//
// Codes are written in groups of 8 (as many bytes as a code has bits). When the
// width changes or the table is cleared, the rest of the group is padding.
//
// Nothing marks the end, and there's no size or checksum: a file cut off
// between two codes can't be told from a whole one.

import { blobReader, toStream } from './source.js';

const CHUNK = 1 << 20; // read size
const OUT = 1 << 18;   // output chunk size
const LONGEST = 1 << 16; // no string is longer than the table
const CLEAR = 256;
const BLOCK_MODE = 0x80;

const cutOff = () => new Error('.Z file is cut off');
const corrupt = (what) => new Error(`corrupt .Z file: ${what}`);

/** The most bits a code has in a .Z file that starts with these bytes, or null if it isn't one we can read. */
export function compressBits(b) {
  const bits = b[2] & 0x1f;
  return b.length >= 3 && b[0] === 0x1f && b[1] === 0x9d && bits >= 9 && bits <= 16 ? bits : null;
}

/** Decompress a .Z Blob to a stream. onBytes(n) reports progress through the input. */
export function uncompress(blob, { onBytes = () => {} } = {}) {
  async function* all() {
    const src = blobReader(blob, cutOff);
    const head = await src.read(3);
    if (head[0] !== 0x1f || head[1] !== 0x9d) throw new Error('not a .Z (Unix compress) file');
    if (head.length < 3) throw cutOff();
    const most = compressBits(head);
    if (!most) throw corrupt(`${head[2] & 0x1f}-bit codes (they go from 9 to 16)`);
    onBytes(3);

    const top = 1 << most;
    const first = head[2] & BLOCK_MODE ? CLEAR + 1 : CLEAR;
    const clears = first > CLEAR;
    // A string is the one `prefix` stands for and the byte `last`.
    const prefix = new Uint16Array(top), last = new Uint8Array(top), length = new Uint32Array(top);
    for (let i = 0; i < 256; i++) { last[i] = i; length[i] = 1; }
    let free = first, width = 9, old = -1, firstByte = 0;

    let buf = new Uint8Array(0), at = 0; // at: bits of buf used
    let group = 0; // where the codes of this width started, in bits of buf
    let out = new Uint8Array(OUT), n = 0;
    for (;;) {
      const more = await src.read(CHUNK);
      // Keep whole bytes from the current group on: its start is on a byte.
      const from = group + Math.floor((at - group) / (width * 8)) * width * 8;
      const kept = buf.subarray(from / 8);
      const joined = new Uint8Array(kept.length + more.length);
      joined.set(kept);
      joined.set(more, kept.length);
      buf = joined;
      at -= from;
      group = 0;
      const eof = more.length < CHUNK;
      const end = buf.length * 8;
      // Not at the end of the data: stop while there's room for a code after a whole group of padding.
      const stop = eof ? end : end - 512;
      while (at + width <= stop) {
        // Wider from here? One code late, and -b 9 files go to 10 bits: both as compress does.
        if (free >= 1 << width && (width < most || width === 9 && most === 9)) {
          at = nextGroup(at, group, width);
          group = at;
          width++;
          continue;
        }
        const p = at >> 3;
        const code = ((buf[p] | (buf[p + 1] << 8) | (buf[p + 2] << 16)) >> (at & 7)) & ((1 << width) - 1);
        at += width;
        if (code === CLEAR && clears && old >= 0) {
          at = nextGroup(at, group, width);
          group = at;
          width = 9;
          free = CLEAR; // the next code adds a string nothing can use, in the clear code's place
          continue;
        }
        if (code > free || (old < 0 && code > 255) || (code === free && free === top)) throw corrupt(`bad code near byte ${src.pos - buf.length + p}`);
        // A code that's only being added now: the string before it, and its own first byte again.
        const known = code < free || code < 256;
        const size = known ? length[code] : length[old] + 1;
        let c = known ? code : old;
        let to = n + size - 1;
        if (!known) out[to--] = firstByte;
        for (; c > 255; c = prefix[c]) out[to--] = last[c];
        out[to] = c;
        firstByte = c;
        n += size;
        if (old >= 0 && free < top) {
          prefix[free] = old;
          last[free] = firstByte;
          length[free++] = length[old] + 1;
        }
        old = code;
        if (n > OUT - LONGEST) {
          yield out.subarray(0, n);
          out = new Uint8Array(OUT);
          n = 0;
        }
      }
      onBytes(more.length);
      if (!eof) continue;
      // What's left is the padding of the last byte, or of the last group.
      if (n) yield out.subarray(0, n);
      if (end - at >= 8) throw cutOff();
      return;
    }
  }
  return toStream(all());
}

/** The bit after the group of 8 codes that `at` is in (or `at`, between two). */
const nextGroup = (at, start, width) => start + Math.ceil((at - start) / (width * 8)) * width * 8;

/** Output name for a decompressed .Z: strips the extension; .taz -> .tar. */
export function uncompressName(name, type) {
  const m = /^(.+?)\.taz$/i.exec(name);
  if (m) return `${m[1]}.tar`;
  const n = /^(.+?)\.z$/i.exec(name);
  if (n) return /\.[^./]+$/.test(n[1]) ? n[1] : n[1] + (type?.ext ? `.${type.ext}` : '');
  return `${name}.out`;
}
