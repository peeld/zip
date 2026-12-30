// lzop (.lzo), decode only. No DOM. Written from the format, with lzop 1.04's
// lzop.c and p_lzo.c as the reference (there is no spec). lib/lzo.js decodes the blocks.
//
// All numbers are big-endian. A file is one or more parts, each with a magic
// number, a header (versions, method, flags, mode, time, the file's name, a
// checksum of all that) and blocks of up to 64 MB (lzop writes 256 KB). A block
// is its size, its packed size, the checksums the flags ask for, and the data;
// a size of 0 ends the part. A block that didn't shrink is stored: its two
// sizes are equal and it has no checksum of the packed data.
//
// `lzop a b -o x.lzo` packs several files as several parts. They're joined, as
// `lzop -dc` does. What follows the last part is ignored, as lzop does.

import { blobReader, toStream } from './source.js';
import { lzo1xDecode } from './lzo.js';
import { adler32 } from './zlib.js';
import { CRC_INIT, crc32Update, crc32Final } from './crc32.js';

const MAGIC = [0x89, 0x4c, 0x5a, 0x4f, 0x00, 0x0d, 0x0a, 0x1a, 0x0a];
const NEWEST = 0x1040; // lzop 1.04, the last one: a file that needs a later version isn't one we know
const MAX_BLOCK = 64 << 20;
const METHODS = { 1: 'LZO1X-1', 2: 'LZO1X-1(15)', 3: 'LZO1X-999' };

// Header flags.
const ADLER_D = 0x1, ADLER_C = 0x2; // Adler-32 of each block's data, and of its packed data
const CRC_D = 0x100, CRC_C = 0x200; // the same with CRC-32
const FROM_STDIN = 0x4;
const EXTRA = 0x40, FILTER = 0x800, HEADER_CRC = 0x1000;
const RESERVED = 0x000fc000;

const cutOff = () => new Error('lzop file is cut off');
const corrupt = (what) => new Error(`corrupt lzop file: ${what}`);

const be32 = (b, p) => ((b[p] << 24) | (b[p + 1] << 16) | (b[p + 2] << 8) | b[p + 3]) >>> 0;
const isMagic = (b) => b.length >= MAGIC.length && MAGIC.every((x, i) => b[i] === x);

const adlerOf = (b) => { const a = adler32(); a.update(b); return a.value(); };
const crcOf = (b) => crc32Final(crc32Update(CRC_INIT, b));

async function exact(src, n) {
  const b = await src.read(n);
  if (b.length < n) throw cutOff();
  return b;
}

/** A part's header, after its magic number: { method, level, flags, filter, mtime, name }. */
async function readHeader(src) {
  const bytes = []; // what the checksum covers
  const take = async (n) => {
    const b = await exact(src, n);
    for (const x of b) bytes.push(x);
    return n === 1 ? b[0] : n === 2 ? (b[0] << 8) | b[1] : be32(b, 0);
  };
  const version = await take(2);
  if (version < 0x900) throw corrupt('header version');
  await take(2); // the LZO library's version
  const later = version >= 0x940; // these headers have three fields more
  const needs = later ? await take(2) : 0x900;
  if (needs > NEWEST) throw new Error(`this file needs lzop ${needs >> 12}.${(needs >> 4 & 0xff).toString(16).padStart(2, '0')} or later, which isn't supported`);
  const method = await take(1);
  const level = later ? await take(1) : 0;
  const flags = await take(4);
  const filter = flags & FILTER ? await take(4) : 0;
  await take(4); // the file's mode
  const low = await take(4);
  const mtime = low + (later ? await take(4) : 0) * 2 ** 32;
  const nameLength = await take(1);
  const name = nameLength ? await exact(src, nameLength) : new Uint8Array(0);
  for (const x of name) bytes.push(x);
  const sum = flags & HEADER_CRC ? crcOf : adlerOf;
  if (be32(await exact(src, 4), 0) !== sum(Uint8Array.from(bytes))) throw corrupt('the header checksum does not match');
  // Only now: a damaged header says so, rather than naming a method nobody has.
  if (!METHODS[method]) throw new Error(`lzop compression method ${method} isn't supported (only LZO1X is)`);
  if (flags & RESERVED) throw new Error("this lzop file uses header flags that aren't known");
  if (filter > 16) throw new Error(`lzop filter ${filter} isn't supported (they go from 1 to 16)`);
  if ((flags & ADLER_C && !(flags & ADLER_D)) || (flags & CRC_C && !(flags & CRC_D))) throw corrupt('checksum flags');
  if (flags & EXTRA) await src.skip(be32(await exact(src, 4), 0) + 4); // no lzop has written one; lzop skips it too
  return {
    method: METHODS[method], level, flags, filter,
    mtime: mtime && !(flags & FROM_STDIN) ? new Date(mtime * 1000) : null,
    name: new TextDecoder().decode(name),
  };
}

/** A block's header: { size, packed, sums: [[what, check, value, ofPacked]] }, or null at the end of the part. */
async function readBlockHeader(src, flags) {
  const size = be32(await exact(src, 4), 0);
  if (!size) return null;
  const packed = be32(await exact(src, 4), 0);
  if (size > MAX_BLOCK || !packed || packed > size) throw corrupt(`block size, near byte ${src.pos - 8}`);
  const kinds = [[ADLER_D, 'Adler-32', adlerOf, false], [CRC_D, 'CRC-32', crcOf, false]];
  if (packed < size) kinds.push([ADLER_C, 'Adler-32', adlerOf, true], [CRC_C, 'CRC-32', crcOf, true]);
  const sums = [];
  for (const [flag, what, check, ofPacked] of kinds) {
    if (flags & flag) sums.push([what, check, be32(await exact(src, 4), 0), ofPacked]);
  }
  return { size, packed, sums };
}

function verify(sums, data, ofPacked) {
  for (const [what, check, value, packed] of sums) {
    if (packed === ofPacked && check(data) !== value) throw new Error(`lzop ${what} check failed: the data is corrupt`);
  }
}

/** Decompress a .lzo Blob to a stream. Every checksum it has is verified. onBytes(n) reports progress through the input. */
export function unlzop(blob, { onBytes = () => {} } = {}) {
  const src = blobReader(blob, cutOff);
  let reported = 0;
  const progress = (pos) => { onBytes(pos - reported); reported = pos; };
  async function* all() {
    if (!isMagic(await src.read(MAGIC.length))) throw new Error('not an lzop file');
    do {
      const { flags, filter } = await readHeader(src);
      for (let b; (b = await readBlockHeader(src, flags));) {
        const data = await exact(src, b.packed);
        verify(b.sums, data, true);
        // A stored block is copied: `data` is a view of the reader's window.
        const out = b.packed < b.size ? lzo1xDecode(data, b.size) : data.slice();
        if (out.length !== b.size) throw corrupt(`a block is ${out.length} bytes, not ${b.size}`);
        // The filter (`lzop --filter=N`): each byte was stored less the one N before it.
        if (filter) for (let i = filter; i < out.length; i++) out[i] += out[i - filter];
        verify(b.sums, out, false);
        progress(src.pos);
        yield out;
      }
    } while (isMagic(await src.read(MAGIC.length)));
    progress(blob.size);
  }
  return toStream(all());
}

/**
 * Read the structure of a .lzo Blob from its headers, without decompressing:
 * { parts: [{ name, mtime (a Date or null), method, level, filter, size, checksum }],
 *   size (of all of them), checksum (whether every part has them), trailing (bytes after the last part) }.
 * Throws if it isn't lzop, is cut off, or uses something unlzop can't read.
 */
export async function lzopInfo(blob) {
  // Block headers are 256 KB apart or less: small reads, not blobReader's 64 KB ones.
  const src = {
    pos: 0,
    async read(n) {
      const b = new Uint8Array(await blob.slice(this.pos, this.pos + n).arrayBuffer());
      this.pos += b.length;
      return b;
    },
    async skip(n) {
      if (this.pos + n > blob.size) throw cutOff();
      this.pos += n;
    },
  };
  if (!isMagic(await src.read(MAGIC.length))) throw new Error('not an lzop file');
  const parts = [];
  let end;
  do {
    const { flags, ...part } = await readHeader(src);
    part.size = 0;
    part.checksum = !!(flags & (ADLER_D | CRC_D));
    for (let b; (b = await readBlockHeader(src, flags));) {
      await src.skip(b.packed);
      part.size += b.size;
    }
    parts.push(part);
    end = src.pos;
  } while (isMagic(await src.read(MAGIC.length)));
  return {
    parts, size: parts.reduce((n, p) => n + p.size, 0), checksum: parts.every((p) => p.checksum), trailing: blob.size - end,
  };
}

/** Output name for a decompressed .lzo: strips the extension; .tzo -> .tar. */
export function unlzopName(name, type) {
  const m = /^(.+?)\.tzo$/i.exec(name);
  if (m) return `${m[1]}.tar`;
  const n = /^(.+?)\.(lzo|lzop)$/i.exec(name);
  if (n) return /\.[^./]+$/.test(n[1]) ? n[1] : n[1] + (type?.ext ? `.${type.ext}` : '');
  return `${name}.out`;
}
