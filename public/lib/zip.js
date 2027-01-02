// zip.js — dependency-free ZIP reader/writer for the browser.
//
// Uses the browser's native CompressionStream / DecompressionStream ('deflate-raw'),
// so no compression library is needed to write or to read the usual zips.
//
// Supported: stored + deflate entries, UTF-8 names (older ones
// are read too: lib/codepage.js), ZIP64 (read and write, >4 GB
// files / >65535 entries), CRC-32 verification on extract. Reading also takes
// Deflate64 (9: Windows Explorer, 7-Zip), bzip2 (12), LZMA (14), zstd (93) and
// xz (95) entries (7-Zip, WinZip, Python's zipfile write them): their decoders
// (lib/inflate.js, bzip2.js, lzma.js, zstd.js, xz.js) are only downloaded when
// such an entry is opened. Encrypted entries (ZipCrypto and WinZip AES:
// lib/zipcrypt.js) take a password; writing makes AES-256 ones. Split archives
// (a.z01, a.z02, …, a.zip) are read from their parts put end to end.
// Not supported: PKWARE strong encryption, other compression methods (PPMd,
// implode, …), writing split archives.

import { crc32Update } from './crc32.js';
import { fromDos } from './dostime.js';
import { offload } from './offload.js';

const enc = new TextEncoder();
const dec = new TextDecoder();
const strictUtf8 = new TextDecoder('utf-8', { fatal: true });
const MAX16 = 0xffff;
const MAX32 = 0xffffffff;

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const SIG_EOCD64 = 0x06064b50;
const SIG_EOCD64_LOC = 0x07064b50;
const SIG_SPLIT = 0x08074b50; // what the first part of a split zip starts with

const FLAG_UTF8 = 0x0800;
const FLAG_ENCRYPTED = 0x0001;
const FLAG_DESCRIPTOR = 0x0008; // sizes and CRC after the data
const FLAG_STRONG = 0x0040;     // PKWARE strong encryption
const FLAG_HIDDEN_CD = 0x2000;  // the central directory is encrypted too
const METHOD_AES = 99;

// Compression methods openEntry() reads, and names for some it doesn't (for the error).
const METHODS = { 0: 'store', 8: 'deflate', 9: 'Deflate64', 12: 'bzip2', 14: 'LZMA', 93: 'zstd', 95: 'xz' };
const OTHER_METHODS = { 6: 'implode', 97: 'WavPack', 98: 'PPMd', 99: 'AES' };

/** An error that a password would fix: `password` is 'needed' or 'wrong'. */
function passwordError(message, password) {
  return Object.assign(new Error(message), { password });
}

const NOT_ASCII = /[^\x00-\x7f]/;

/** What to add to a "wrong password" error: an old code page may be why, but only for a password that isn't ASCII. */
function pageHint(password, page) {
  if (!NOT_ASCII.test(password)) return '';
  return page ? `. If it was set on Windows in a code page other than ${page}, pick that one with -O`
    : '. If it was set on Windows in another language, pick its code page with -O (-O cp866 for Russian, say)';
}

// ---------------------------------------------------------------- CRC-32

// Pass-through stream that computes CRC-32 + byte count of everything flowing
// through it. If `expected` is given, the stream errors on mismatch.
function crcTap(state, onBytes, expected, mismatch = () => new Error('CRC mismatch — the archive is corrupt')) {
  return new TransformStream({
    transform(chunk, ctl) {
      state.crc = crc32Update(state.crc, chunk);
      state.size += chunk.length;
      if (onBytes) onBytes(chunk.length);
      ctl.enqueue(chunk);
    },
    flush() {
      if (expected !== undefined && ((state.crc ^ MAX32) >>> 0) !== expected) {
        throw mismatch();
      }
    },
  });
}

// ---------------------------------------------------------------- helpers

// Formats that are already compressed: deflating them costs CPU for ~0% gain.
const STORED_EXT = new Set(
  ('jpg jpeg png gif webp avif heic heif jxl mp4 m4v mov mkv webm avi wmv mp3 m4a aac ogg oga opus flac ' +
    'zip gz tgz bz2 xz 7z rar zst lz4 pdf docx xlsx pptx odt ods odp epub apk jar woff woff2').split(' ')
);

export function isCompressedType(name) {
  const i = name.lastIndexOf('.');
  return i >= 0 && STORED_EXT.has(name.slice(i + 1).toLowerCase());
}

function dosDateTime(ms) {
  const d = new Date(ms || Date.now());
  let y = d.getFullYear();
  if (y < 1980) return { time: 0, date: (1 << 5) | 1 }; // 1980-01-01
  if (y > 2107) y = 2107;
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((y - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

async function readBytes(blob, start, end) {
  return new Uint8Array(await blob.slice(start, end).arrayBuffer());
}

const view = (u8) => new DataView(u8.buffer, u8.byteOffset, u8.byteLength);

function zip64Extra(values) {
  if (!values.length) return new Uint8Array(0);
  const v = new DataView(new ArrayBuffer(4 + 8 * values.length));
  v.setUint16(0, 0x0001, true);
  v.setUint16(2, 8 * values.length, true);
  values.forEach((n, i) => v.setBigUint64(4 + 8 * i, BigInt(n), true));
  return new Uint8Array(v.buffer);
}

const join = (a, b) => { const out = new Uint8Array(a.length + b.length); out.set(a); out.set(b, a.length); return out; };

// ---------------------------------------------------------------- writer

/** The 0x9901 extra field: AE-2, AES-256, and the compression method (the header's own says 99). */
function aesExtra(method) {
  const v = new DataView(new ArrayBuffer(11));
  v.setUint16(0, 0x9901, true);
  v.setUint16(2, 7, true);
  v.setUint16(4, 2, true);
  v.setUint16(6, 0x4541, true); // 'AE'
  v.setUint8(8, 3);
  v.setUint16(9, method, true);
  return new Uint8Array(v.buffer);
}

/** An entry's data encrypted, with its own salt: salt, verifier, data, MAC. tick() adds up to `size`. */
async function seal(crypt, secret, data, size, tick) {
  const { head, key, macKey } = await crypt.newAesKeys(secret);
  let done = 0, told = 0;
  const count = new TransformStream({
    transform(chunk, ctl) {
      done += chunk.length;
      const now = data.size ? Math.min(size, Math.floor(size * done / data.size)) : size;
      tick(now - told);
      told = now;
      ctl.enqueue(chunk);
    },
  });
  return new Blob([head, await collect(offload('zipseal', data, { key, macKey }).pipeThrough(count))]);
}

/** An entry's Unix mode: its own permissions, but always readable and writable by its owner, or the usual ones. */
function unixMode(mode, dir) {
  const own = typeof mode === 'number' ? mode & 0o777 : 0;
  if (dir) return 0o040000 | (own ? own | 0o700 : 0o755);
  return 0o100000 | (own ? own | 0o600 : 0o644);
}

/**
 * Build a zip archive.
 * @param {{name: string, file: Blob, lastModified?: number, mode?: number}[]} items  an array, or an async iterable that makes
 *   them one at a time (each is let go once it's compressed). name = path inside the zip ("dir/a.txt"); one that ends in "/" is
 *   a folder, with an empty file. lastModified (default: the file's) and mode (Unix permissions) are optional.
 * @param {{compress?: boolean, password?: string, onProgress?: (done: number, total: number) => void}} opts
 *   onProgress: `total` is 0 for an async iterable, as it isn't known.
 *   password: encrypt the files with AES-256 (WinZip's AE-2). Names, sizes and dates stay readable.
 * @returns {Promise<Blob>}
 */
export async function createZip(items, { compress = true, password, onProgress } = {}) {
  const crypt = password === undefined ? null : await import('./zipcrypt.js');
  const secret = crypt && enc.encode(password);
  if (secret && !secret.length) throw new Error('the password is empty');
  if (secret && secret.length > crypt.AES_PASSWORD_MAX) {
    throw new Error(`the password is too long: ${secret.length} bytes, and zip programs take up to ${crypt.AES_PASSWORD_MAX}`);
  }
  // Each file is read once, and encrypted in a second pass.
  const total = (Array.isArray(items) ? items.reduce((n, it) => n + it.file.size, 0) : 0) * (crypt ? 2 : 1);
  let done = 0;
  const tick = (n) => { done += n; if (onProgress) onProgress(done, total); };

  const parts = [];
  const central = [];
  let offset = 0;

  for await (const { name, file, lastModified = file.lastModified, mode } of items) {
    const nameBytes = enc.encode(name);
    const { time, date } = dosDateTime(lastModified);
    const st = { crc: MAX32, size: 0 };
    const dir = name.endsWith('/');
    let method = compress && file.size > 0 && !isCompressedType(name) ? 8 : 0;
    let data = file;

    if (method === 8) {
      const deflated = file.stream()
        .pipeThrough(crcTap(st, tick))
        .pipeThrough(new CompressionStream('deflate-raw'));
      data = await new Response(deflated).blob();
      if (data.size >= file.size) { method = 0; data = file; } // didn't help: store instead
    } else {
      await file.stream().pipeThrough(crcTap(st, tick)).pipeTo(new WritableStream());
    }

    if (crypt) data = await seal(crypt, secret, data, file.size, tick);

    // AE-2 leaves the CRC out: it would say something about what's in a small file. The MAC checks the data.
    const crc = crypt ? 0 : (st.crc ^ MAX32) >>> 0;
    const aes = crypt ? aesExtra(method) : new Uint8Array(0);
    const flags = FLAG_UTF8 | (crypt ? FLAG_ENCRYPTED : 0);
    if (crypt) method = METHOD_AES;
    const size = file.size;
    const csize = data.size;
    const big = size >= MAX32 || csize >= MAX32;

    const localExtra = join(big ? zip64Extra([size, csize]) : new Uint8Array(0), aes);
    const lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, SIG_LOCAL, true);
    lh.setUint16(4, crypt ? 51 : big ? 45 : 20, true);
    lh.setUint16(6, flags, true);
    lh.setUint16(8, method, true);
    lh.setUint16(10, time, true);
    lh.setUint16(12, date, true);
    lh.setUint32(14, crc, true);
    lh.setUint32(18, big ? MAX32 : csize, true);
    lh.setUint32(22, big ? MAX32 : size, true);
    lh.setUint16(26, nameBytes.length, true);
    lh.setUint16(28, localExtra.length, true);
    parts.push(lh, nameBytes, localExtra, data);

    central.push({ nameBytes, method, time, date, crc, size, csize, offset, big, aes, flags, dir, mode: unixMode(mode, dir) });
    offset += 30 + nameBytes.length + localExtra.length + csize;
  }

  const cdStart = offset;
  let cdSize = 0;
  for (const e of central) {
    const bigOffset = e.offset >= MAX32;
    const extra = join(zip64Extra([
      ...(e.big ? [e.size, e.csize] : []),
      ...(bigOffset ? [e.offset] : []),
    ]), e.aes);
    const ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, SIG_CENTRAL, true);
    ch.setUint16(4, (3 << 8) | (crypt ? 51 : 45), true); // made by: UNIX, spec 4.5 (5.1 has AES)
    ch.setUint16(6, crypt ? 51 : e.big || bigOffset ? 45 : 20, true);
    ch.setUint16(8, e.flags, true);
    ch.setUint16(10, e.method, true);
    ch.setUint16(12, e.time, true);
    ch.setUint16(14, e.date, true);
    ch.setUint32(16, e.crc, true);
    ch.setUint32(20, e.big ? MAX32 : e.csize, true);
    ch.setUint32(24, e.big ? MAX32 : e.size, true);
    ch.setUint16(28, e.nameBytes.length, true);
    ch.setUint16(30, extra.length, true);
    ch.setUint32(38, ((e.mode << 16) | (e.dir ? 0x10 : 0)) >>> 0, true); // the Unix mode, and DOS's folder bit
    ch.setUint32(42, bigOffset ? MAX32 : e.offset, true);
    parts.push(ch, e.nameBytes, extra);
    cdSize += 46 + e.nameBytes.length + extra.length;
  }

  const count = central.length;
  if (count >= MAX16 || cdSize >= MAX32 || cdStart >= MAX32) {
    const z = new DataView(new ArrayBuffer(56 + 20));
    z.setUint32(0, SIG_EOCD64, true);
    z.setBigUint64(4, 44n, true);
    z.setUint16(12, 45, true);
    z.setUint16(14, 45, true);
    z.setBigUint64(24, BigInt(count), true);
    z.setBigUint64(32, BigInt(count), true);
    z.setBigUint64(40, BigInt(cdSize), true);
    z.setBigUint64(48, BigInt(cdStart), true);
    z.setUint32(56, SIG_EOCD64_LOC, true);
    z.setBigUint64(64, BigInt(cdStart + cdSize), true);
    z.setUint32(72, 1, true);
    parts.push(z);
  }
  const eocd = new DataView(new ArrayBuffer(22));
  eocd.setUint32(0, SIG_EOCD, true);
  eocd.setUint16(8, Math.min(count, MAX16), true);
  eocd.setUint16(10, Math.min(count, MAX16), true);
  eocd.setUint32(12, Math.min(cdSize, MAX32), true);
  eocd.setUint32(16, Math.min(cdStart, MAX32), true);
  parts.push(eocd);

  return new Blob(parts, { type: 'application/zip' });
}

// ---------------------------------------------------------------- reader

// An encrypted entry -> every encrypted entry of its archive (see bestFit).
const encryptedPeers = new WeakMap();

/** A file's Unix permissions, or null: programs on Unix (3) and macOS (19) keep its mode in the top half of the attributes. */
function modeOf(madeBy, attributes) {
  return madeBy === 3 || madeBy === 19 ? (attributes >>> 16) & 0o7777 || null : null;
}

/** A name's text, or null when it isn't UTF-8. Many tools write UTF-8 without setting the flag. */
function utf8Name(bytes, flagged) {
  if (flagged) return dec.decode(bytes);
  try { return strictUtf8.decode(bytes); } catch { return null; }
}

/**
 * The end record, with what the ZIP64 one adds: { count, cdSize, cdOffset, cdDisk, disk }.
 * Parts ("disks") count from 0, and `disk` is the last one: this record's own. `at(disk, offset)`
 * turns a place in a part into one in `blob`. Null if there's no end record.
 */
async function readEnd(blob) {
  const tailLen = Math.min(blob.size, 22 + MAX16 + 20);
  const tail = await readBytes(blob, blob.size - tailLen, blob.size);
  const tv = view(tail);
  let p = tail.length - 22;
  while (p >= 0 && tv.getUint32(p, true) !== SIG_EOCD) p--;
  if (p < 0) return null;
  const end = {
    disk: tv.getUint16(p + 4, true),
    cdDisk: tv.getUint16(p + 6, true),
    at: blob.size - tailLen + p, // where the record itself is
    count: tv.getUint16(p + 10, true),
    cdSize: tv.getUint32(p + 12, true),
    cdOffset: tv.getUint32(p + 16, true),
  };
  const lp = p - 20;
  if (lp >= 0 && tv.getUint32(lp, true) === SIG_EOCD64_LOC) {
    end.loc = { disk: tv.getUint32(lp + 4, true), offset: Number(tv.getBigUint64(lp + 8, true)) };
    if (end.disk === MAX16) end.disk = Math.max(0, tv.getUint32(lp + 16, true) - 1);
  }
  return end;
}

/** Does this file end with a zip that has something in it? For one that starts with a program (lib/sfx.js). */
export async function isZipEnd(blob) {
  const end = await readEnd(blob);
  if (!end || end.disk || !end.count) return false;
  if (end.loc) return true;
  const b = await readBytes(blob, end.at - end.cdSize, end.at - end.cdSize + 4);
  return b.length === 4 && view(b).getUint32(0, true) === SIG_CENTRAL;
}

/** How many parts the zip that ends with `blob` is split into: 1 if it isn't split, 0 if `blob` isn't the end of a zip. */
export async function zipParts(blob) {
  const end = await readEnd(blob);
  return end ? end.disk + 1 : 0;
}

/**
 * (part, offset in it) -> offset in `blob`. A split zip comes as one Blob, its parts end to end, with
 * their sizes as `blob.partSizes` (joinSplit in app.js). Nothing in the zip itself says where each part starts.
 */
async function partOffsets(blob, last) {
  const sizes = blob.partSizes;
  if (!last) return (disk, offset) => offset; // not split: whatever the entries say about parts
  if (!sizes) {
    const first = await readBytes(blob, 0, 4);
    const joined = first.length === 4 && view(first).getUint32(0, true) === SIG_SPLIT;
    return (disk, offset) => {
      if (disk === last && !joined) return offset;
      throw new Error(joined ? `this is a split zip with its ${last + 1} parts joined into one file, so where each part started is lost: add the parts themselves`
        : `this is the last of the ${last + 1} parts of a split zip: add the others too (.z01${last > 1 ? `${last > 2 ? ' to' : ','} .z${String(last).padStart(2, '0')}` : ''})`);
    };
  }
  if (sizes.length !== last + 1) throw new Error(`this zip is in ${last + 1} parts, and ${sizes.length} are here`);
  const starts = [0];
  for (const n of sizes) starts.push(starts[starts.length - 1] + n);
  return (disk, offset) => {
    if (disk > last) throw new Error('Corrupt central directory');
    return starts[disk] + offset;
  };
}

/**
 * How much there is in front of the zip that its offsets don't count: the program, in a self-extracting
 * .exe that was made with plain `cat`. The directory ends where the end record starts, which says where it really is.
 */
async function bytesBefore(blob, end) {
  const real = end.loc ? end.at - 20 - 56 : end.at - end.cdSize; // the ZIP64 record, or the directory
  const before = real - (end.loc ? end.loc.offset : end.cdOffset);
  if (before <= 0) return 0;
  const b = await readBytes(blob, real, real + 4);
  return b.length === 4 && view(b).getUint32(0, true) === (end.loc ? SIG_EOCD64 : SIG_CENTRAL) ? before : 0;
}

/**
 * List the entries of a zip archive. Only the central directory is read,
 * so this is fast even for very large archives.
 * The parts of a split zip come as one Blob (see partOffsets).
 * An entry has `codePage` ('CP437') when its name was read in an old code page.
 * @param {Blob} blob
 * @param {{ names?: string }} [options]  names: the code page (a key of lib/codepage.js
 *   NAME_PAGES) of the names that don't say they're UTF-8. Guessed if not given.
 */
export async function readZip(blob, { names: namePage } = {}) {
  const end = await readEnd(blob);
  if (!end) throw new Error('Not a zip file');
  let { count, cdSize, cdOffset, cdDisk } = end;
  const before = end.disk ? 0 : await bytesBefore(blob, end);
  const inPart = await partOffsets(blob, end.disk);
  const at = (disk, offset) => inPart(disk, offset) + before;

  if (end.loc && (count === MAX16 || cdSize === MAX32 || cdOffset === MAX32 || cdDisk === MAX16)) {
    const from = at(end.loc.disk, end.loc.offset);
    const z = view(await readBytes(blob, from, from + 56));
    if (z.byteLength < 56 || z.getUint32(0, true) !== SIG_EOCD64) throw new Error('Corrupt ZIP64 record');
    cdDisk = z.getUint32(20, true);
    count = Number(z.getBigUint64(32, true));
    cdSize = Number(z.getBigUint64(40, true));
    cdOffset = Number(z.getBigUint64(48, true));
  }

  const cdStart = at(cdDisk, cdOffset);
  const cd = await readBytes(blob, cdStart, cdStart + cdSize);
  const v = view(cd);
  const entries = [];
  const oldNames = []; // { entry, bytes }: to read in a code page
  const encryptedEntries = [];
  let q = 0;
  for (let i = 0; i < count; i++) {
    if (q + 46 > cd.length || v.getUint32(q, true) !== SIG_CENTRAL) {
      throw new Error('Corrupt central directory');
    }
    const flags = v.getUint16(q + 8, true);
    const method = v.getUint16(q + 10, true);
    const time = v.getUint16(q + 12, true);
    const date = v.getUint16(q + 14, true);
    const crc = v.getUint32(q + 16, true);
    let compressedSize = v.getUint32(q + 20, true);
    let size = v.getUint32(q + 24, true);
    const nl = v.getUint16(q + 28, true);
    const xl = v.getUint16(q + 30, true);
    const cl = v.getUint16(q + 32, true);
    let disk = v.getUint16(q + 34, true);
    let offset = v.getUint32(q + 42, true);
    const nameBytes = cd.subarray(q + 46, q + 46 + nl);
    // A chosen page also goes for names that happen to be valid UTF-8, as a few short Shift-JIS or Cyrillic ones are.
    let name = namePage && !(flags & FLAG_UTF8) && nameBytes.some((c) => c > 127) ? null : utf8Name(nameBytes, flags & FLAG_UTF8);

    let x = q + 46 + nl;
    const xEnd = x + xl;
    let aes = null;
    while (x + 4 <= xEnd) {
      const id = v.getUint16(x, true);
      const len = v.getUint16(x + 2, true);
      if (id === 0x0001) {
        let f = x + 4;
        if (size === MAX32) { size = Number(v.getBigUint64(f, true)); f += 8; }
        if (compressedSize === MAX32) { compressedSize = Number(v.getBigUint64(f, true)); f += 8; }
        if (offset === MAX32) { offset = Number(v.getBigUint64(f, true)); f += 8; }
        if (disk === MAX16 && f + 4 <= x + 4 + len) disk = v.getUint32(f, true);
      } else if (id === 0x9901 && len >= 7 && x + 11 <= xEnd) {
        // WinZip AES: version (1 = AE-1, 2 = AE-2: no CRC), 'AE', strength (1-3), the real method.
        aes = { version: v.getUint16(x + 4, true), strength: v.getUint8(x + 8), method: v.getUint16(x + 9, true) };
      } else if (id === 0x7075 && len > 5 && x + 4 + len <= xEnd && v.getUint8(x + 4) === 1
        && v.getUint32(x + 5, true) === (crc32Update(MAX32, nameBytes) ^ MAX32) >>> 0) {
        // Info-ZIP's Unicode path: the name in UTF-8. Its CRC is the plain name's: if it's wrong, the entry was renamed since.
        name = dec.decode(cd.subarray(x + 9, x + 4 + len));
      }
      x += 4 + len;
    }

    const encrypted = !!(flags & FLAG_ENCRYPTED);
    const isAes = encrypted && method === METHOD_AES && aes && aes.strength >= 1 && aes.strength <= 3;
    const entry = {
      name,
      dir: nameBytes[nl - 1] === 0x2f,
      size,
      compressedSize,
      method: isAes ? aes.method : method,
      crc,
      offset: at(disk, offset),
      encrypted,
      lastModified: fromDos(date, time),
      mode: modeOf(v.getUint8(q + 5), v.getUint32(q + 38, true)),
    };
    if (encrypted) {
      // 'ZipCrypto', 'AES-256', … or 'strong' (PKWARE's, not read). Plus what the password is checked against.
      entry.encryption = flags & (FLAG_STRONG | FLAG_HIDDEN_CD) ? 'strong'
        : isAes ? `AES-${64 * (aes.strength + 1)}` : method === METHOD_AES ? 'AES' : 'ZipCrypto';
      if (isAes) entry.aes = { version: aes.version, strength: aes.strength };
      else entry.check = flags & FLAG_DESCRIPTOR ? [time >> 8, crc >>> 24] : [crc >>> 24];
      encryptedEntries.push(entry);
      encryptedPeers.set(entry, encryptedEntries);
    }
    if (name === null) oldNames.push({ entry, bytes: nameBytes });
    entries.push(entry);
    q = xEnd + cl;
  }
  if (oldNames.length) {
    const { decodeNames } = await import('./codepage.js');
    const { names, label } = decodeNames(oldNames.map((x) => x.bytes), namePage);
    oldNames.forEach(({ entry }, i) => { entry.name = names[i]; entry.codePage = label; });
  }
  return entries;
}

/**
 * Stream the uncompressed contents of one entry. The stream errors if the
 * CRC doesn't match. An encrypted entry needs `password`: without it, or with
 * a wrong one, this throws an error whose `password` is 'needed' or 'wrong'.
 * @param {Blob} blob  the zip file
 * @param {object} entry  from readZip()
 * @param {(n: number) => void} [onBytes]  called with each chunk's byte count
 * @param {{password?: string, page?: string}} [opts]  page: the code page the user chose (a key of
 *   lib/codepage.js NAME_PAGES), tried for a password that isn't ASCII
 * @returns {Promise<ReadableStream<Uint8Array>>}
 */
export async function openEntry(blob, entry, onBytes, { password, page } = {}) {
  if (entry.encryption === 'strong') throw new Error(`${entry.name}: PKWARE strong encryption isn't supported`);
  if (!(entry.method in METHODS)) {
    const name = OTHER_METHODS[entry.method];
    throw new Error(`${entry.name}: unsupported compression method ${entry.method}${name ? ` (${name})` : ''}`);
  }
  const lh = view(await readBytes(blob, entry.offset, entry.offset + 30));
  if (lh.getUint32(0, true) !== SIG_LOCAL) throw new Error(`${entry.name}: corrupt local header`);
  const start = entry.offset + 30 + lh.getUint16(26, true) + lh.getUint16(28, true);
  const tap = (stream, expected, mismatch) => stream.pipeThrough(crcTap({ crc: MAX32, size: 0 }, onBytes, expected, mismatch));
  if (entry.encrypted) {
    const { data, crypt } = await decryption(blob, entry, start, password, page);
    const decoded = offload('zip', data, { method: entry.method, size: entry.size, name: entry.name, crypt });
    // AE-2 leaves the CRC out (0): the MAC checks the data instead.
    return tap(decoded, entry.aes?.version === 2 ? undefined : entry.crc,
      () => passwordError(`${entry.name}: CRC mismatch: a wrong password, or the archive is corrupt${pageHint(password, page)}`, 'wrong'));
  }
  const data = blob.slice(start, start + entry.compressedSize);
  // Stored and Deflate are native; the others are our JS decoders, run in a worker.
  const decoded = entry.method === 0 ? data.stream()
    : entry.method === 8 ? data.stream().pipeThrough(new DecompressionStream('deflate-raw'))
      : offload('zip', data, { method: entry.method, size: entry.size, name: entry.name });
  return tap(decoded, entry.crc);
}

/**
 * Check the password against an encrypted entry's header, and work out its
 * keys: { data (the encrypted bytes, Blob), crypt (for decodeEntryData) }.
 */
async function decryption(blob, entry, start, password, page) {
  if (!password) throw passwordError(`${entry.name} is encrypted (${entry.encryption}): it needs the password`, 'needed');
  const { zipCryptoInit, aesKeys, aesSaltSize, AES_MAC_SIZE } = await import('./zipcrypt.js');
  // UTF-8 first (Info-ZIP, 7-Zip on Linux), then what Windows programs may have used for é.
  const ways = [enc.encode(password)];
  if (NOT_ASCII.test(password)) ways.push(...(await import('./codepage.js')).passwordBytes(password, page));
  const end = start + entry.compressedSize;
  const wrong = () => passwordError(`${entry.name}: wrong password${pageHint(password, page)}`, 'wrong');
  const cut = () => new Error(`${entry.name}: the encrypted data is cut off`);
  if (entry.aes) {
    const at = start + aesSaltSize(entry.aes.strength) + 2;
    if (at + AES_MAC_SIZE > end) throw cut();
    const head = await readBytes(blob, start, at);
    const mac = await readBytes(blob, end - AES_MAC_SIZE, end);
    if (head.length < at - start || mac.length < AES_MAC_SIZE) throw cut();
    for (const pw of ways) {
      const k = await aesKeys(pw, head.subarray(0, -2), entry.aes.strength);
      if (k.verifier[0] !== head[head.length - 2] || k.verifier[1] !== head[head.length - 1]) continue;
      return { data: blob.slice(at, end - AES_MAC_SIZE), crypt: { aes: true, key: k.key, macKey: k.macKey, mac } };
    }
    throw wrong();
  }
  if (entry.encryption !== 'ZipCrypto') throw new Error(`${entry.name}: unsupported encryption (${entry.encryption})`);
  const head = await readBytes(blob, start, start + 12);
  if (head.length < 12 || entry.compressedSize < 12) throw cut();
  let fits = ways.map((pw) => ({ pw, z: zipCryptoInit(pw, head) })).filter(({ z }) => entry.check.includes(z.check));
  if (!fits.length) throw wrong();
  if (fits.length > 1) fits = await bestFit(blob, entry, fits, zipCryptoInit);
  return { data: blob.slice(start + 12, end), crypt: { keys: fits[0].z.keys } };
}

/**
 * ZipCrypto's check is one byte, so the wrong way to write a password passes for 1 file
 * in 256. Then the archive's other files settle it: the way that fits most of them goes first.
 */
async function bestFit(blob, entry, fits, zipCryptoInit) {
  const others = (encryptedPeers.get(entry) ?? []).filter((e) => e !== entry && e.encryption === 'ZipCrypto').slice(0, 8);
  const scores = fits.map(() => 0);
  for (const e of others) {
    const lh = await readBytes(blob, e.offset, e.offset + 30);
    if (lh.length < 30) continue;
    const at = e.offset + 30 + view(lh).getUint16(26, true) + view(lh).getUint16(28, true);
    const head = await readBytes(blob, at, at + 12);
    if (head.length === 12) fits.forEach(({ pw }, i) => { if (e.check.includes(zipCryptoInit(pw, head).check)) scores[i]++; });
  }
  return fits.map((f, i) => [f, scores[i]]).sort((a, b) => b[1] - a[1]).map(([f]) => f);
}

/**
 * An entry's compressed bytes (`data`) as a stream of its uncompressed bytes,
 * for the methods with JS decoders, and for every method when the entry is
 * encrypted (`entry.crypt` from decryption()). `entry` needs { method, size, name }.
 * Through lib/offload.js (the `zip` task), not called directly.
 */
export async function decodeEntryData(data, entry) {
  if (entry.crypt) return decodePlain(await decrypt(data, entry), entry);
  switch (entry.method) {
    case 9: return (await import('./inflate.js')).inflate(data, { deflate64: true });
    case 12: return (await import('./bzip2.js')).bunzip2(data);
    case 93: return (await import('./zstd.js')).unzstd(data);
    case 95: return (await import('./xz.js')).unxz(data);
    case 14: {
      const { blobReader } = await import('./source.js');
      return lzmaEntry(blobReader(data, lzmaCutOff(entry)), entry);
    }
  }
  throw new Error(`${entry.name}: unsupported compression method ${entry.method}`);
}

async function decrypt(data, { crypt, name }) {
  const z = await import('./zipcrypt.js');
  return data.stream().pipeThrough(crypt.aes ? z.aesStream(crypt.key, crypt.macKey, crypt.mac, name) : z.zipCryptoStream(crypt.keys));
}

/** Decompress a decrypted entry, a stream: read front to back once. */
async function decodePlain(plain, entry) {
  const cutOff = () => new Error(`${entry.name}: the compressed data is cut off`);
  const { streamReader, toStream } = await import('./source.js');
  switch (entry.method) {
    case 0: return plain;
    case 8: return plain.pipeThrough(new DecompressionStream('deflate-raw'));
    case 9: return toStream((await import('./inflate.js')).inflateChunks(streamReader(plain, cutOff), { deflate64: true, cutOff }));
    case 12: return toStream((await import('./bzip2.js')).bunzip2Chunks(streamReader(plain, cutOff), { cutOff }));
    case 14: return lzmaEntry(streamReader(plain, lzmaCutOff(entry)), entry);
    case 93: return toStream((await import('./zstd.js')).zstdChunks(streamReader(plain, cutOff)));
    case 95: return toStream((await import('./xz.js')).xzChunks(streamReader(plain, cutOff)));
  }
  throw new Error(`${entry.name}: unsupported compression method ${entry.method}`);
}

async function collect(stream) {
  const parts = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return new Blob(parts);
    parts.push(value);
  }
}

const lzmaCutOff = (entry) => () => new Error(`${entry.name}: LZMA data is cut off`);

/**
 * Method 14: a 4-byte header (LZMA SDK version, properties size), the 5 LZMA
 * properties (lc/lp/pb byte, dictionary size), then raw LZMA1 data. Flag bit 1
 * says it ends with an end marker; the size from the central directory ends it either way.
 * `src` is a lib/source.js reader over the entry's data.
 */
async function lzmaEntry(src, entry) {
  const { toStream } = await import('./source.js');
  if (entry.size === 0) { src.close(); return new Blob([]).stream(); }
  const cutOff = lzmaCutOff(entry);
  const { lzmaRaw, parseProps } = await import('./lzma.js');
  const h = await src.read(4);
  const propsSize = h.length === 4 ? h[2] | h[3] << 8 : 0;
  if (propsSize < 5) throw new Error(`${entry.name}: corrupt LZMA header`);
  const p = await src.read(propsSize);
  if (p.length < propsSize) throw cutOff();
  return toStream(lzmaRaw(src, { props: parseProps(p[0]), dictSize: view(p).getUint32(1, true), size: entry.size, cutOff }));
}

/**
 * Read only the first `limit` bytes of an entry, then stop. Only the start of
 * the entry is decompressed, so this is fast even for huge entries. The CRC is
 * not checked, because the entry isn't read to the end.
 * @returns {Promise<Uint8Array>}
 */
export async function peekEntry(blob, entry, limit, opts) {
  const reader = (await openEntry(blob, entry, undefined, opts)).getReader();
  const out = new Uint8Array(Math.min(limit, entry.size));
  let n = 0;
  try {
    while (n < out.length) {
      const { done, value } = await reader.read();
      if (done) break;
      const take = Math.min(value.length, out.length - n);
      out.set(value.subarray(0, take), n);
      n += take;
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  return out.subarray(0, n);
}

/** Extract one entry to a Blob. (Not through Response: Firefox would replace the stream's error with an AbortError.) */
export async function entryBlob(blob, entry, onBytes, opts) {
  return collect(await openEntry(blob, entry, onBytes, opts));
}
