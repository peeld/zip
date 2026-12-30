// Windows cabinet (.cab) reader, decode only. No DOM. After Microsoft's
// "Cabinet File Format" (MS-CAB), checked against libmspack and 7-Zip.
//
//   readCab(blob)             -> { entries, folders, methods, problem, prev, next, part, missing }
//   openCabEntry(blob, cab, entry), cabWalk(blob, cab)
//   cabFolder(blob, folder)   -> ReadableStream of one folder's whole output (lib/tasks.js runs it)
//
// Numbers are little-endian. A header, a list of folders, a list of files, then
// the folders' data. A "folder" isn't a directory: it's one compressed stream
// holding many files end to end, so reading one file decodes what's before it.
// Its data is in blocks of up to 32 KB unpacked, each with a checksum.
//
// Methods: stored; MSZIP (each block "CK" and Deflate data, which can
// refer back into the block before); LZX (lib/lzx.js). Quantum isn't read.
//
// A set of cabs can share a folder: its data, and even one file, carries on in the
// next cab. Such files are listed with `special`, as one cab doesn't have all of them.
import { blobReader, streamReader, toStream } from './source.js';
import { offload } from './offload.js';

const MAX_BLOCK = 1 << 15;
const PREV = 1, NEXT = 2, RESERVE = 4;                                   // header flags
const FROM_PREV = 0xfffd, TO_NEXT = 0xfffe, FROM_PREV_TO_NEXT = 0xffff;  // a file's folder number
const METHODS = ['stored', 'MSZIP', 'Quantum', 'LZX'];

const cutOff = () => new Error('cab file is cut off');
const corrupt = (what) => new Error(`corrupt cab file: ${what}`);

export const isCab = (b) => b.length >= 4 && b[0] === 0x4d && b[1] === 0x53 && b[2] === 0x43 && b[3] === 0x46;

const view = (b) => new DataView(b.buffer, b.byteOffset, b.length);

/**
 * List a .cab Blob:
 *   entries  [{ name, size, dir, folder, offset (in the folder's output), special }]
 *   folders  [{ method, window (LZX's, in bits), start, blocks, reserve }], for cabFolder
 *   methods  the names of the methods used
 *   problem  why some files can't be extracted (a method that isn't read), or null
 *   prev, next  the names of the cabs before and after this one in its set, or null
 *   part     its number in the set, from 1
 *   missing  bytes the header says there are, past the end of the blob
 */
export async function readCab(blob) {
  const at = async (pos, n) => new Uint8Array(await blob.slice(pos, pos + n).arrayBuffer());
  const h = await at(0, 36);
  if (!isCab(h)) throw new Error('not a cab file');
  if (h.length < 36) throw cutOff();
  const v = view(h);
  const u16 = (i) => v.getUint16(i, true);
  if (h[25] !== 1) throw new Error(`cab version ${h[25]}.${h[24]} isn't supported (only version 1 is)`);
  const filesAt = v.getUint32(16, true);
  const folderCount = u16(26), fileCount = u16(28), flags = u16(30);
  const decode = (b, utf) => new TextDecoder(utf ? 'utf-8' : 'windows-1252').decode(b);

  // The optional fields: reserved space (a signature's place), and the names of the cabs around this one.
  const rest = await at(36, 4 + 0xffff + 4 * 256 + folderCount * (8 + 255));
  let p = 0, folderReserve = 0, blockReserve = 0;
  if (flags & RESERVE) {
    if (rest.length < 4) throw cutOff();
    folderReserve = rest[2];
    blockReserve = rest[3];
    p = 4 + (rest[0] | (rest[1] << 8));
  }
  const string = () => {
    const end = rest.indexOf(0, p);
    if (end < 0) throw cutOff();
    const s = decode(rest.subarray(p, end));
    p = end + 1;
    return s;
  };
  let prev = null, next = null;
  if (flags & PREV) { prev = string(); string(); } // and the disk's label
  if (flags & NEXT) { next = string(); string(); }

  const folders = [];
  if (p + folderCount * (8 + folderReserve) > rest.length) throw cutOff();
  for (const r = view(rest); folders.length < folderCount; p += 8 + folderReserve) {
    const type = r.getUint16(p + 6, true);
    folders.push({ method: METHODS[type & 15] || `method ${type & 15}`, window: (type >> 8) & 31,
      start: r.getUint32(p, true), blocks: r.getUint16(p + 4, true), reserve: blockReserve });
  }

  const list = await at(filesAt, fileCount * (16 + 257));
  const l = view(list);
  const entries = [];
  p = 0;
  let sharedFirst = false;
  while (entries.length < fileCount) {
    const end = p + 16 <= list.length ? list.indexOf(0, p + 16) : -1;
    if (end < 0) throw cutOff();
    let folder = l.getUint16(p + 8, true);
    const inPrev = folder === FROM_PREV || folder === FROM_PREV_TO_NEXT;
    const inNext = folder === TO_NEXT || folder === FROM_PREV_TO_NEXT;
    if (inPrev) { folder = 0; sharedFirst = true; }
    else if (inNext) folder = folderCount - 1;
    if (folder < 0 || folder >= folderCount) throw corrupt("a file in a folder that isn't there");
    entries.push({
      name: decode(list.subarray(p + 16, end), l.getUint16(p + 14, true) & 0x80).replace(/\\/g, '/').replace(/^\/+/, ''),
      size: l.getUint32(p, true), dir: false, folder, offset: l.getUint32(p + 4, true),
      special: inPrev ? 'starts in another cab' : inNext ? 'continues in another cab' : null,
    });
    p = end + 1;
  }
  // The rest of a folder that began in another cab can't be decoded without its start.
  if (sharedFirst) for (const e of entries) if (e.folder === 0) e.special ??= 'needs the cab before';

  const bad = folders.find((f) => !['stored', 'MSZIP', 'LZX'].includes(f.method));
  return {
    entries, folders, prev, next,
    methods: [...new Set(folders.map((f) => f.method))],
    problem: bad ? `${bad.method} compression isn't supported` : null,
    part: u16(34) + 1,
    missing: Math.max(0, v.getUint32(8, true) - blob.size),
  };
}

// ---------------------------------------------------------------- one folder

/** The format's checksum: 32-bit words XORed together, with the last 1 to 3 bytes the other way round. */
function checksum(b, sum = 0) {
  const words = b.length >> 2, v = view(b);
  for (let i = 0; i < words; i++) sum ^= v.getUint32(i * 4, true);
  let tail = 0;
  for (let i = words * 4; i < b.length; i++) tail = (tail << 8) | b[i];
  return (sum ^ tail) >>> 0;
}

/** MSZIP blocks. Each is Deflate data of its own, but can refer to the 32 KB before it: they go in first, as a stored Deflate block. */
async function mszip() {
  const { inflateChunks } = await import('./inflate.js');
  let last = new Uint8Array(0);
  return async (b, size) => {
    if (b[0] !== 0x43 || b[1] !== 0x4b) throw corrupt('an MSZIP block without its "CK"');
    const n = last.length;
    const src = new Uint8Array(5 + n + b.length - 2);
    src.set([0, n & 255, n >> 8, ~n & 255, (~n >> 8) & 255]);
    src.set(last, 5);
    src.set(b.subarray(2), 5 + n);
    const out = new Uint8Array(size);
    let at = -n;
    for await (const c of inflateChunks(blobReader(new Blob([src]), cutOff), { cutOff: () => corrupt('an MSZIP block ends early') })) {
      if (at + c.length > size) throw corrupt('an MSZIP block is bigger than it says');
      if (at + c.length > 0) out.set(at < 0 ? c.subarray(-at) : c, Math.max(0, at));
      at += c.length;
    }
    if (at !== size) throw corrupt('an MSZIP block is smaller than it says');
    // A short block (only a folder's last should be) still leaves older data to refer to.
    // A copy: `out` is given away (a worker transfers it to the page).
    if (size === MAX_BLOCK) last = out.slice();
    else {
      const both = new Uint8Array(n + size);
      both.set(last);
      both.set(out, n);
      last = both.slice(-MAX_BLOCK);
    }
    return out;
  };
}

async function decoder({ method, window }) {
  if (method === 'stored') return (b, size) => { if (b.length !== size) throw corrupt('a stored block has two sizes'); return b.slice(); };
  if (method === 'MSZIP') return mszip();
  if (method === 'LZX') {
    const { LzxDecoder } = await import('./lzx.js');
    const d = new LzxDecoder(window);
    return (b, size) => d.frame(b, size);
  }
  throw new Error(`${method} compression isn't supported`);
}

/** Everything in one folder (from readCab), as a stream. Each block's checksum is checked. */
export function cabFolder(blob, folder) {
  async function* all() {
    const decode = await decoder(folder);
    if (folder.start > blob.size) throw cutOff();
    const src = blobReader(blob.slice(folder.start), cutOff);
    for (let i = 0; i < folder.blocks; i++) {
      const h = await src.read(8 + folder.reserve);
      if (h.length < 8 + folder.reserve) throw cutOff();
      const v = view(h);
      const want = v.getUint32(0, true), packed = v.getUint16(4, true), size = v.getUint16(6, true);
      const head = h.slice(4); // the next read may move the window h points into
      const b = await src.read(packed);
      if (b.length < packed) throw cutOff();
      // 0: none was stored. Writers disagree on whether the reserved bytes count.
      if (want) {
        const sum = checksum(b);
        if (checksum(head, sum) !== want && checksum(head.subarray(0, 4), sum) !== want) {
          throw new Error(`cab checksum failed in block ${i + 1} of ${folder.blocks}: the data is corrupt`);
        }
      }
      if (!size) throw new Error('the rest of this data is in the next cab');
      if (size > MAX_BLOCK) throw corrupt('a block over 32 KB');
      yield await decode(b, size);
    }
  }
  return toStream(all());
}

// ---------------------------------------------------------------- files

/** A folder's output as a source, decoded in a Web Worker when it's big. */
const folderSource = (blob, folder) => streamReader(offload('cab', blob, folder, { size: folder.blocks * MAX_BLOCK }), cutOff);

/** One file (from readCab) as a stream: decodes its folder up to it. */
export function openCabEntry(blob, cab, entry) {
  const src = folderSource(blob, cab.folders[entry.folder]);
  async function* one() {
    await src.skip(entry.offset);
    yield* src.chunks(entry.size);
  }
  return toStream(one(), () => src.close());
}

/**
 * Every entry in order, decoding each folder once: yields { entry, stream }
 * (null for one that isn't all here). A stream must be read (or cancelled) before the next entry.
 */
export async function* cabWalk(blob, cab) {
  let cur = -1, src = null;
  try {
    for (const entry of cab.entries) {
      if (entry.special) { yield { entry, stream: null }; continue; }
      // Files are in order in a folder, unless the cab is an odd one: then start the folder again.
      if (entry.folder !== cur || src.pos > entry.offset) {
        src?.close();
        cur = entry.folder;
        src = folderSource(blob, cab.folders[cur]);
      }
      await src.skip(entry.offset - src.pos);
      yield { entry, stream: toStream(src.chunks(entry.size)) };
    }
  } finally {
    src?.close();
  }
}
