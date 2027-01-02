// Windows cabinet (.cab) reader, decode only. No DOM. After Microsoft's
// "Cabinet File Format" (MS-CAB), checked against libmspack and 7-Zip.
//
//   readCab(blob)             -> { entries, folders, methods, problem, prev, next, part, count, missing }
//   cabSet(files, all)        -> the cabs of one set, in order, for the shell to join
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
// A set of cabs can share a folder: its data, and even one file or one block, carries on in
// the next cab. readCab takes several cabs end to end, with their sizes as `blob.partSizes`.
// A file that's partly in a cab that isn't there is listed with `special`.
import { dosDate } from './dostime.js';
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
const decodeName = (b, utf) => new TextDecoder(utf ? 'utf-8' : 'windows-1252').decode(b);

/** A cab's header, and the bytes after it (`rest`: the folders are at `at` in it). */
async function readHeader(blob) {
  const bytes = async (pos, n) => new Uint8Array(await blob.slice(pos, pos + n).arrayBuffer());
  const h = await bytes(0, 36);
  if (!isCab(h)) throw new Error('not a cab file');
  if (h.length < 36) throw cutOff();
  const v = view(h);
  const u16 = (i) => v.getUint16(i, true);
  if (h[25] !== 1) throw new Error(`cab version ${h[25]}.${h[24]} isn't supported (only version 1 is)`);
  const folderCount = u16(26), flags = u16(30);

  // The optional fields: reserved space (a signature's place), and the names of the cabs around this one.
  const rest = await bytes(36, 4 + 0xffff + 4 * 256 + folderCount * (8 + 255));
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
    const s = decodeName(rest.subarray(p, end));
    p = end + 1;
    return s;
  };
  let prev = null, next = null;
  if (flags & PREV) { prev = string(); string(); } // and the disk's label
  if (flags & NEXT) { next = string(); string(); }
  return {
    size: v.getUint32(8, true), filesAt: v.getUint32(16, true), folderCount, fileCount: u16(28),
    setId: u16(32), part: u16(34) + 1, prev, next, folderReserve, blockReserve, rest, at: p,
  };
}

/** One cab, `from` bytes into the whole: its header, `folders`, and `files` with fromPrev and toNext, if they're cut. */
async function readOne(blob, from) {
  const h = await readHeader(blob);
  const { rest, folderCount, fileCount, folderReserve, blockReserve } = h;
  let p = h.at;
  const folders = [];
  if (p + folderCount * (8 + folderReserve) > rest.length) throw cutOff();
  for (const r = view(rest); folders.length < folderCount; p += 8 + folderReserve) {
    const type = r.getUint16(p + 6, true), blocks = r.getUint16(p + 4, true);
    folders.push({ method: METHODS[type & 15] || `method ${type & 15}`, window: (type >> 8) & 31, blocks,
      pieces: [{ start: from + r.getUint32(p, true), end: from + blob.size, blocks, reserve: blockReserve }] });
  }

  const list = new Uint8Array(await blob.slice(h.filesAt, h.filesAt + fileCount * (16 + 257)).arrayBuffer());
  const l = view(list);
  const files = [];
  p = 0;
  while (files.length < fileCount) {
    const end = p + 16 <= list.length ? list.indexOf(0, p + 16) : -1;
    if (end < 0) throw cutOff();
    let folder = l.getUint16(p + 8, true);
    const fromPrev = folder === FROM_PREV || folder === FROM_PREV_TO_NEXT;
    const toNext = folder === TO_NEXT || folder === FROM_PREV_TO_NEXT;
    if (fromPrev) folder = 0;
    else if (toNext) folder = folderCount - 1;
    if (folder < 0 || folder >= folderCount) throw corrupt("a file in a folder that isn't there");
    files.push({
      name: decodeName(list.subarray(p + 16, end), l.getUint16(p + 14, true) & 0x80).replace(/\\/g, '/').replace(/^\/+/, ''),
      size: l.getUint32(p, true), folder, offset: l.getUint32(p + 4, true), fromPrev, toNext,
      mtime: dosDate(l.getUint16(p + 10, true), l.getUint16(p + 12, true)),
    });
    p = end + 1;
  }
  return { ...h, folders, files, missing: Math.max(0, h.size - blob.size) };
}

/**
 * List a .cab Blob, or several of a set end to end (their sizes in `blob.partSizes`):
 *   entries  [{ name, size, dir, mtime, folder, offset (in the folder's output), special }]
 *   folders  [{ method, window (LZX's, in bits), blocks, pieces (one for each cab it's in) }], for cabFolder
 *   methods  the names of the methods used
 *   problem  why some files can't be extracted (a method that isn't read), or null
 *   prev, next  the names of the cabs before and after these in the set, or null
 *   part, count  the number of the first in the set, from 1, and how many are here
 *   missing  bytes the headers say there are, past the end
 */
export async function readCab(blob) {
  const sizes = blob.partSizes || [blob.size];
  const folders = [], files = [];
  const key = (f) => `${f.size} ${f.offset} ${f.name}`;
  let first = null, last = null, from = 0, missing = 0;
  for (const size of sizes) {
    const c = await readOne(blob.slice(from, from + size), from);
    if (last && (c.setId !== last.setId || c.part !== last.part + 1)) {
      throw new Error(`these cabs aren't one set: part ${last.part} is followed by part ${c.part}${c.setId === last.setId ? '' : ' of another'}`);
    }
    // A file that's cut is listed in each cab it's in. Its folder goes on in this cab's first one.
    const cut = new Map(last ? last.files.filter((f) => f.toNext).map((f) => [key(f), f]) : []);
    const tail = folders[folders.length - 1], [head] = c.folders;
    const goesOn = c.files.some((f) => f.fromPrev);
    const joined = goesOn && tail && tail.method === head.method && tail.window === head.window
      && c.files.some((f) => f.fromPrev && cut.has(key(f)));
    if (joined) {
      tail.pieces.push(...head.pieces);
      tail.blocks += head.blocks;
    } else if (goesOn) head.headless = true;
    const base = folders.length - (joined ? 1 : 0);
    folders.push(...c.folders.slice(joined ? 1 : 0));
    c.files = c.files.map((f) => {
      const known = joined && f.fromPrev && cut.get(key(f));
      if (known) {
        known.toNext = f.toNext;
        return known;
      }
      f.folder += base;
      files.push(f);
      return f;
    });
    first ??= c;
    last = c;
    from += size;
    missing += c.missing;
  }

  const bad = folders.find((f) => !['stored', 'MSZIP', 'LZX'].includes(f.method));
  return {
    entries: files.map(({ name, size, folder, offset, fromPrev, toNext, mtime }) => {
      const { headless } = folders[folder]; // it began in a cab that isn't here, so none of it can be decoded
      return { name, size, dir: false, mtime, folder, offset,
        special: headless && fromPrev ? 'starts in another cab' : toNext ? 'continues in another cab' : headless ? 'needs the cab before' : null };
    }),
    folders, prev: first.prev, next: last.next,
    methods: [...new Set(folders.map((f) => f.method))],
    problem: bad ? `${bad.method} compression isn't supported` : null,
    part: first.part, count: sizes.length, missing,
  };
}

/** Which cabs of a set these are, in words: '' (not a set), 'in 3 parts' (all of it), 'part 2 of a set', 'parts 2 to 3 of a set'. */
export function cabParts({ part, count, prev, next }) {
  if (!prev && !next) return count > 1 ? `in ${count} parts` : '';
  return count > 1 ? `parts ${part} to ${part + count - 1} of a set` : `part ${part} of a set`;
}

// ---------------------------------------------------------------- sets

const baseName = (path) => path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1);
const folderOf = (path) => path.slice(0, path.lastIndexOf('/') + 1);
const sameName = (a, b) => !!a && baseName(a).toLowerCase() === baseName(b).toLowerCase();

const headers = new WeakMap(); // File -> its header, or null: the shell asks again each time files come
async function headerOf(file) {
  if (!headers.has(file)) {
    const h = await readHeader(file).catch(() => null);
    headers.set(file, h && { setId: h.setId, part: h.part, prev: h.prev, next: h.next });
  }
  return headers.get(file);
}

/**
 * If `files` ({ path, file }) are all cabs of one set: { parts (those that follow on from each other, in order, the others taken
 * from `all`) }, or { missing } with the name of a cab that's needed between them. Else null. The names of cabs say nothing, but
 * each has the name of the next one in it, a number, and an id that its set shares. Ids are often 0, so a name must match too:
 * the next one's, or the one before's (which may be further back, if a file is in three cabs or more).
 */
export async function cabSet(files, all = files) {
  const cabs = [];
  for (const f of files) {
    const h = await headerOf(f.file);
    if (!h || !(h.prev || h.next) || (cabs[0] && h.setId !== cabs[0].setId)) return null;
    cabs.push({ f, ...h });
  }
  if (!cabs.length || new Set(cabs.map((c) => c.part)).size < cabs.length) return null;
  const lowest = cabs.reduce((a, b) => (b.part < a.part ? b : a));
  for (const f of all) {
    if (files.includes(f) || !/\.cab$/i.test(f.path)) continue;
    const h = await headerOf(f.file);
    if (h?.setId === lowest.setId) cabs.push({ f, ...h });
  }
  const follows = (a, b) => b.part === a.part + 1 && (sameName(a.next, b.f.path) || sameName(b.prev, a.f.path));
  // Two copies of a set can be on the list, in two folders.
  const nearest = (to, found) => found.find((c) => folderOf(c.f.path) === folderOf(to.f.path)) || found[0];
  const run = [lowest];
  for (let c; (c = nearest(run[0], cabs.filter((x) => follows(x, run[0]))));) run.unshift(c);
  for (let c, end = lowest; (c = nearest(end, cabs.filter((x) => follows(end, x)))); end = c) run.push(c);
  const parts = run.map((c) => c.f);
  if (files.every((f) => parts.includes(f))) return { parts };
  const { next } = run[run.length - 1];
  return next ? { missing: baseName(next) } : null;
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
    let n = 0;
    let held = null; // the start of a block that goes on in the next cab
    for (const { start, end, blocks, reserve } of folder.pieces) {
      if (start > end) throw cutOff();
      const src = blobReader(blob.slice(start, end), cutOff);
      for (let i = 1; i <= blocks; i++) {
        n++;
        const h = await src.read(8 + reserve);
        if (h.length < 8 + reserve) throw cutOff();
        const v = view(h);
        const want = v.getUint32(0, true), packed = v.getUint16(4, true), size = v.getUint16(6, true);
        const head = h.slice(4); // the next read may move the window h points into
        let b = await src.read(packed);
        if (b.length < packed) throw cutOff();
        // 0: none was stored. Writers disagree on whether the reserved bytes count.
        if (want) {
          const sum = checksum(b);
          if (checksum(head, sum) !== want && checksum(head.subarray(0, 4), sum) !== want) {
            throw new Error(`cab checksum failed in block ${n} of ${folder.blocks}: the data is corrupt`);
          }
        }
        if (held) {
          const both = new Uint8Array(held.length + b.length);
          both.set(held);
          both.set(b, held.length);
          if (both.length > 0xffff) throw corrupt('a block over 64 KB, packed');
          b = both;
          held = null;
        }
        if (!size) { // the last in this cab, and only its start: the next cab's first block has the rest, and the size
          if (i < blocks) throw corrupt('a block that stops before the end of its cab');
          held = b.slice();
          continue;
        }
        if (size > MAX_BLOCK) throw corrupt('a block over 32 KB');
        yield await decode(b, size);
      }
    }
    if (held) throw new Error('the rest of this data is in the next cab');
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
