// .lz (lzip), decode only, on lib/lzma.js. No DOM.
//
// An lzip file is one or more members end to end. A member is a 6-byte
// header ("LZIP", version 1, a coded dictionary size), LZMA1 data with fixed
// properties (lc 3, lp 0, pb 2) that always ends with an end marker, then a
// 20-byte trailer: the CRC-32 of the data, its size and the member's size
// (all little-endian). Every one is checked. Version 0 (lzip before 1.4,
// with a shorter trailer) is refused by name. Bytes after the last member
// that don't start another one are ignored, as lzip does.

import { blobReader, toStream } from './source.js';
import { CRC_INIT, crc32Update, crc32Final } from './crc32.js';
import { lzmaRaw } from './lzma.js';

const MAGIC = [0x4c, 0x5a, 0x49, 0x50]; // "LZIP"
const HEADER = 6;
const TRAILER = 20;
const PROPS = { lc: 3, lp: 0, pb: 2 };
const MIN_DICT = 1 << 12, MAX_DICT = 1 << 29;

const cutOff = () => new Error('lzip file is cut off');
const corrupt = (what) => new Error(`corrupt lzip file: ${what}`);
const le32 = (b, p) => (b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24)) >>> 0;
const le64 = (b, p) => le32(b, p + 4) * 2 ** 32 + le32(b, p);
const isMagic = (b, p = 0) => b.length >= p + 4 && MAGIC.every((x, i) => b[p + i] === x);

/** The dictionary size a header's coded byte stands for: 2^n, less 0-7 sixteenths of it. Null if out of range. */
export function lzipDictSize(byte) {
  const base = 2 ** (byte & 0x1f);
  const size = base - (base / 16) * (byte >> 5);
  return size >= MIN_DICT && size <= MAX_DICT ? size : null;
}

/** Do these bytes start an lzip file (the magic, version 1, a valid dictionary size)? */
export const isLzip = (b) => isMagic(b) && b.length >= HEADER && b[4] === 1 && lzipDictSize(b[5]) !== null;

/** A member header: its dictionary size, or an error saying why it can't be read. */
function header(b, at) {
  if (b.length < HEADER) throw cutOff();
  if (!isMagic(b)) throw corrupt(`no member header at byte ${at}`);
  if (b[4] === 0) throw new Error('lzip version 0 file (made by lzip before 1.4, 2013): not supported');
  if (b[4] !== 1) throw new Error(`lzip version ${b[4]} file: not supported`);
  const dict = lzipDictSize(b[5]);
  if (dict === null) throw corrupt('bad dictionary size');
  return dict;
}

/**
 * Decompress an .lz Blob to a stream. CRCs and sizes are checked; corrupt or
 * cut-off data errors the stream. onBytes(n) reports progress through the input.
 */
export function unlzip(blob, { onBytes = () => {} } = {}) {
  let reported = 0;
  const progress = (pos) => { if (pos > reported) { onBytes(pos - reported); reported = pos; } };
  async function* all() {
    let pos = 0;
    do {
      const dictSize = header(new Uint8Array(await blob.slice(pos, pos + HEADER).arrayBuffer()), pos);
      const start = pos + HEADER;
      const src = blobReader(blob.slice(start), cutOff);
      let used = 0, crc = CRC_INIT, size = 0;
      try {
        for await (const c of lzmaRaw(src, { props: PROPS, dictSize, size: null, cutOff, onEnd: (n) => { used = n; } })) {
          crc = crc32Update(crc, c);
          size += c.length;
          progress(start + Math.min(src.pos, used || src.pos));
          yield c;
        }
      } catch (e) {
        // The decoder reads zeros past the end of the data, so a cut-off file fails as corrupt LZMA.
        if (src.pos >= blob.size - start && /^corrupt LZMA/.test(e.message)) throw cutOff();
        throw e;
      }
      const t = new Uint8Array(await blob.slice(start + used, start + used + TRAILER).arrayBuffer());
      if (t.length < TRAILER) throw cutOff();
      if (le32(t, 0) !== crc32Final(crc)) throw corrupt('the CRC-32 does not match');
      if (le64(t, 4) !== size) throw corrupt('the data size does not match');
      if (le64(t, 12) !== HEADER + used + TRAILER) throw corrupt('the member size does not match');
      pos = start + used + TRAILER;
      progress(pos);
      // Another member, or the end (anything else after the last member is ignored).
    } while (isMagic(new Uint8Array(await blob.slice(pos, pos + 4).arrayBuffer())));
    progress(blob.size);
  }
  return toStream(all());
}

/**
 * What an .lz Blob holds, from its trailers (read back from the end, as
 * `lzip -l` does): { members, size, dictSize (the largest) }. size and
 * members are null when the trailers can't be followed (trailing data
 * after the last member, or a damaged file).
 */
export async function lzipInfo(blob) {
  const first = header(new Uint8Array(await blob.slice(0, HEADER).arrayBuffer()), 0);
  let pos = blob.size, members = 0, size = 0, dictSize = first;
  while (pos > 0) {
    if (pos < HEADER + TRAILER) return { members: null, size: null, dictSize: first };
    const t = new Uint8Array(await blob.slice(pos - TRAILER, pos).arrayBuffer());
    const msize = le64(t, 12);
    const start = pos - msize;
    if (msize < HEADER + TRAILER || start < 0) return { members: null, size: null, dictSize: first };
    const h = new Uint8Array(await blob.slice(start, start + HEADER).arrayBuffer());
    if (!isLzip(h)) return { members: null, size: null, dictSize: first };
    dictSize = Math.max(dictSize, lzipDictSize(h[5]));
    size += le64(t, 4);
    members++;
    pos = start;
  }
  return { members, size, dictSize };
}

/** Output name for a decompressed .lz: strips the extension; .tlz -> .tar. */
export function unlzipName(name, type) {
  const m = /^(.+?)\.tlz$/i.exec(name);
  if (m) return `${m[1]}.tar`;
  const n = /^(.+?)\.lz$/i.exec(name);
  if (n) return /\.[^./]+$/.test(n[1]) ? n[1] : n[1] + (type?.ext ? `.${type.ext}` : '');
  return `${name}.out`;
}
