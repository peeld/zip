// The archive inside a program: a self-extracting .exe (or Linux one), or an installer
// with a cab in it. No DOM. Nothing in the program is run: it's only searched.
//
//   archiveInside(file)  -> { type ('7z', 'rar', 'zip', 'cab', 'lzh'), offset, file (the archive alone) }, or null
//
// Most are a small program with the archive after its end, so that's looked at first.
// Microsoft's (IExpress) keep a cab inside the program, in its resources. An unpacker
// also has the signatures it looks for in its own code, so each one found has to
// be followed by a header that makes sense.
import { crc32Update, crc32Final, CRC_INIT } from './crc32.js';
import { isProgram } from './magic.js';

const START = 8 << 20; // how much of the program is searched
const AFTER = 1 << 20; // and of what follows it: 7-Zip's installers have some settings before the archive
const TRIES = 500;     // signatures looked at: a file made of nothing else shouldn't take for ever

const le16 = (b, p) => b[p] | (b[p + 1] << 8);
const le32 = (b, p) => (le16(b, p) | (le16(b, p + 2) << 16)) >>> 0;
const le64 = (b, p) => le32(b, p) + le32(b, p + 4) * 2 ** 32;
const crcOf = (b) => crc32Final(crc32Update(CRC_INIT, b));
const at = (b, p, sig) => sig.every((x, i) => b[p + i] === x);
const ascii = (s) => Array.from(s, (c) => c.charCodeAt(0));
const read = async (file, from, n) => new Uint8Array(await file.slice(from, from + n).arrayBuffer());

const ELF = [0x7f, ...ascii('ELF')];

/** Where the program itself ends, by its headers: 0 if they don't say. */
async function programEnd(file) {
  const b = await read(file, 0, 64);
  if (b.length < 64) return 0;
  if (at(b, 0, ELF)) {
    const wide = b[4] === 2;
    if (b[5] !== 1) return 0; // big-endian: left to the search from the start
    // The section headers come last.
    return wide ? le64(b, 40) + le16(b, 58) * le16(b, 60) : le32(b, 32) + le16(b, 46) * le16(b, 48);
  }
  const pe = le32(b, 0x3c);
  const h = await read(file, pe, 24);
  if (h.length === 24 && at(h, 0, ascii('PE\0\0'))) {
    const count = le16(h, 6), table = await read(file, pe + 24 + le16(h, 20), count * 40);
    let end = 0;
    for (let p = 0; p + 40 <= table.length; p += 40) end = Math.max(end, le32(table, p + 20) + le32(table, p + 16));
    return end;
  }
  // DOS: a count of 512-byte pages, and how much of the last is used.
  const pages = le16(b, 4), last = le16(b, 2);
  return pages * 512 - (last ? 512 - last : 0);
}

// For each kind: what it starts with, how far into it that is, and whether the archive at `p` is a real one.
const KINDS = [
  ['7z', [...ascii('7z'), 0xbc, 0xaf, 0x27, 0x1c], 0, async (file, p) => {
    const h = await read(file, p, 32);
    return h.length === 32 && h[6] === 0 && le32(h, 8) === crcOf(h.subarray(12)) && p + 32 + le64(h, 12) + le64(h, 20) <= file.size;
  }],
  ['rar', ascii('Rar!\x1a\x07'), 0, async (file, p) => {
    const h = await read(file, p, 512);
    if (h[6] === 0) { // version 4: the archive's own header, of type 0x73
      const size = le16(h, 12);
      return h[9] === 0x73 && size >= 13 && size < 500 && le16(h, 7) === (crcOf(h.subarray(9, 7 + size)) & 0xffff);
    }
    const size = h[12]; // version 5: a small header, so its size is one byte
    return h[6] === 1 && h[7] === 0 && size > 1 && size < 128 && le32(h, 8) === crcOf(h.subarray(12, 13 + size));
  }],
  ['zip', ascii('PK\x03\x04'), 0, async (file) => (await import('./zip.js')).isZipEnd(file)],
  ['cab', ascii('MSCF\0\0\0\0'), 0, async (file, p) => {
    const h = await read(file, p, 36);
    const size = le32(h, 8);
    return h.length === 36 && h[24] === 3 && h[25] === 1 && !le32(h, 12) && !le32(h, 20) && size <= file.size - p
      && le32(h, 16) < size && le16(h, 26) > 0 && le16(h, 28) > 0;
  }],
  ['lzh', ascii('-lh'), 2, async (file, p) => {
    const { isLha, readLha } = await import('./lha.js');
    if (!isLha(await read(file, p, 21))) return false;
    try {
      const a = await readLha(file.slice(p));
      return a.entries.length > 1 || (a.entries.length === 1 && !a.problem && !a.missing);
    } catch { return false; }
  }],
];

/** The first archive that starts in the `n` bytes at `from`: { type, offset }, or null. */
async function search(file, from, n) {
  const b = await read(file, from, n);
  const found = []; // the next place each kind's signature is at
  const next = (kind, i) => {
    const sig = KINDS[kind][1];
    for (i = b.indexOf(sig[0], i); i >= 0; i = b.indexOf(sig[0], i + 1)) if (at(b, i, sig)) break;
    found[kind] = i < 0 ? Infinity : i;
  };
  KINDS.forEach((_, kind) => next(kind, 0));
  for (let tries = 0; tries < TRIES; tries++) {
    const first = Math.min(...found);
    if (first === Infinity) return null;
    const kind = found.indexOf(first), [type, , into, isReal] = KINDS[kind];
    const offset = from + first - into;
    if (offset > 0 && await isReal(file, offset)) return { type, offset };
    next(kind, first + 1);
  }
  return null;
}

export async function archiveInside(file) {
  if (!isProgram(await read(file, 0, 4))) return null;
  const end = await programEnd(file);
  const hit = (end > 0 && end < file.size ? await search(file, end, AFTER) : null) ?? await search(file, 0, START);
  // A zip is found from its end, and its places may be counted from the start of the program: lib/zip.js wants all of it.
  if (!hit || hit.type === 'zip') return hit && { ...hit, file };
  return { ...hit, file: new File([file.slice(hit.offset)], file.name || '', { lastModified: file.lastModified }) };
}
