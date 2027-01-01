// RAR (.rar, .cbr) reader, versions 4 (RAR 1.5 to 4) and 5, decode only. No DOM.
// Written from RARLAB's technote for version 5, and the usual descriptions of 4.
//
//   readRar(blob)               -> { version, entries, methods, solid, volume, missing, problem }
//   openRarEntry(blob, a, entry)
//   rarWalk(blob, a)            -> every entry, in order: for a solid archive
//   rarData(blob, job)          -> ReadableStream of some files (lib/tasks.js runs it)
//
// Both are a run of blocks, each a header and maybe data: the archive's own, one
// for each file, "service" ones (comments, recovery records) and an end. Numbers
// are little-endian: of a fixed size in 4, mostly vint (7 bits a byte) in 5.
// In a solid archive a file's matches reach back into the files before it, so
// each is part of a chain that has to be decoded from its start.
// Unpacking is in lib/unrar.js.
import { blobReader, streamReader, toStream } from './source.js';
import { offload } from './offload.js';
import { CRC_INIT, crc32Update, crc32Final } from './crc32.js';
import { corrupt } from './unrar.js';

const MARK = [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07]; // "Rar!", then 0 for version 4, or 1 0
const cutOff = () => new Error('RAR archive is cut off');
const startsWith = (b, sig) => b.length >= sig.length && sig.every((x, i) => b[i] === x);

/** 4, 5, or 0 if this isn't the start of a RAR archive. 8 bytes are enough. */
export const rarVersion = (b) => (startsWith(b, [...MARK, 0]) ? 4 : startsWith(b, [...MARK, 1, 0]) ? 5 : 0);

const METHODS = ['stored', 'fastest', 'fast', 'normal', 'good', 'best'];
const crcOf = (b) => crc32Final(crc32Update(CRC_INIT, b));
const utf8 = (b) => new TextDecoder().decode(b);
const LOCKED_LIST = 'the list of files is encrypted: not supported';

// ---------------------------------------------------------------- headers, version 5

/** Reads numbers from a header's bytes. */
class Fields {
  constructor(b) { this.b = b; this.p = 0; }

  take(n) {
    if (n > this.b.length - this.p) throw corrupt('a header too short for what it holds');
    this.p += n;
    return this.b.subarray(this.p - n, this.p);
  }

  u8() { return this.take(1)[0]; }
  u16() { const b = this.take(2); return b[0] | (b[1] << 8); }
  u32() { const lo = this.u16(); return lo + this.u16() * 65536; }

  vint() {
    let v = 0;
    for (let scale = 1, i = 0; i < 10; i++, scale *= 128) {
      const b = this.u8();
      v += (b & 127) * scale;
      if (b < 128) {
        if (v > Number.MAX_SAFE_INTEGER) break;
        return v;
      }
    }
    throw corrupt('a number that\'s too big');
  }
}

/** Some fields hold 64 bits that don't matter here, such as attributes. */
function skipVint(f) { while (f.u8() & 128); }

/** The next block: { type, flags, f (its fields), extra, offset, packed, next }, or null where the data ends. */
async function block5(src) {
  const start = src.pos;
  const head = (await src.read(7)).slice();
  if (!head.length) return null;
  if (head.length < 7) throw cutOff();
  const size = new Fields(head.subarray(4));
  const n = size.vint();
  if (n + size.p < 3 || n > 1 << 21) throw corrupt("a header's size");
  const rest = (await src.read(n + size.p - 3)).slice();
  if (rest.length < n + size.p - 3) throw cutOff();
  const all = new Uint8Array(size.p + n);
  all.set(head.subarray(4));
  all.set(rest, 3);
  if (crcOf(all) !== new Fields(head).u32()) throw corrupt('a header fails its checksum');
  const f = new Fields(all.subarray(size.p));
  const type = f.vint(), flags = f.vint();
  const extraSize = flags & 1 ? f.vint() : 0;
  const packed = flags & 2 ? f.vint() : 0;
  if (extraSize > n - f.p) throw corrupt("a header's extra fields");
  const offset = start + 4 + all.length;
  return { type, flags, f, extra: f.b.subarray(n - extraSize), offset, packed, next: offset + packed };
}

function file5({ flags, f, extra, offset, packed }) {
  const kind = f.vint(), size = f.vint();
  skipVint(f); // attributes
  if (kind & 2) f.u32(); // time
  const crc = kind & 4 ? f.u32() : null;
  const how = f.vint();
  f.vint(); // the system
  let name = utf8(f.take(f.vint()));
  let link = null, copyOf = null, encrypted = false, blake = null;
  for (const e = new Fields(extra); e.p < extra.length;) {
    const field = new Fields(e.take(e.vint()));
    switch (field.vint()) {
      case 1: encrypted = true; break;
      case 2: if (field.vint() === 0) blake = field.take(32).slice(); break;
      case 4: field.vint(); name += `;${field.vint()}`; break; // one of several versions of a file
      case 5: {
        const what = field.vint();
        field.vint();
        const to = utf8(field.take(field.vint()));
        if (what === 5) copyOf = to; else link = to.replace(/^\\\?\?\\/, '').replace(/\\/g, '/');
        break;
      }
      default: // times, owners
    }
  }
  const version = how & 63;
  return {
    name, size, dir: !!(kind & 1), link, copyOf, encrypted, offset, packed,
    split: !!(flags & 0x18),
    solid: !!(how & 64),
    method: (how >> 7) & 7,
    window: 0x20000 * 2 ** ((how >> 10) & 15),
    // Version 1 came with RAR 7, for windows over 4 GB.
    special: version ? 'RAR 7 compression: not supported' : kind & 8 ? "its size isn't recorded: not supported" : null,
    sum: { crc, blake },
  };
}

async function list5(src, add, a) {
  for (;;) {
    const b = await block5(src);
    if (!b) return false;
    if (b.type === 1) {
      const flags = b.f.vint();
      a.solid = !!(flags & 4);
      if (flags & 1) a.volume = { part: flags & 2 ? b.f.vint() + 1 : 1, more: true };
    } else if (b.type === 2) add(file5(b), b.next);
    else if (b.type === 4) throw new Error(LOCKED_LIST);
    else if (b.type === 5) {
      if (a.volume) a.volume.more = !!(b.f.vint() & 1);
      return true;
    }
    if (b.next > a.size) return false;
    await src.skip(b.next - src.pos);
  }
}

// ---------------------------------------------------------------- headers, version 4

/**
 * A name with letters past ASCII: the name in the packer's own charset, a zero,
 * then how to make UTF-16 of it. Two bits for each step: a byte, a byte with the usual
 * high byte, both bytes, or a run taken from the first name.
 */
function wideName(b) {
  const zero = b.indexOf(0);
  if (zero < 0) return utf8(b);
  const plain = b.subarray(0, zero), coded = b.subarray(zero + 1);
  let out = '', i = 1, flags = 0, left = 0;
  const high = (coded[0] ?? 0) << 8;
  const put = (c) => { out += String.fromCharCode(c & 0xffff); };
  while (i < coded.length && out.length < 65536) {
    if (!left) { flags = coded[i++]; left = 8; if (i >= coded.length) break; }
    left -= 2;
    const c = coded[i++];
    switch ((flags >> left) & 3) {
      case 0: put(c); break;
      case 1: put(c | high); break;
      case 2: put(c | ((coded[i++] ?? 0) << 8)); break;
      default: {
        const add = c & 128 ? coded[i++] ?? 0 : 0, top = c & 128 ? high : 0;
        for (let n = (c & 127) + 2; n && out.length < plain.length; n--) put(((plain[out.length] + add) & 255) | top);
      }
    }
  }
  return out;
}

/** A name with nothing to say what it's written in: UTF-8 if it's valid as that, or else Latin, as a guess. */
function plainName(b) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(b); } catch { return new TextDecoder('windows-1252').decode(b); }
}

async function list4(src, add, a) {
  for (;;) {
    const start = src.pos;
    const head = (await src.read(7)).slice();
    if (!head.length) return false;
    if (head.length < 7) throw cutOff();
    const h = new Fields(head);
    const want = h.u16(), type = h.u8(), flags = h.u16(), n = h.u16();
    if (type < 0x72 || type > 0x7b || n < 7) throw corrupt('no header where one should be');
    const all = new Uint8Array(n);
    all.set(head);
    const rest = await src.read(n - 7);
    if (rest.length < n - 7) throw cutOff();
    all.set(rest, 7);
    // Old comments and signatures have sums of other kinds.
    const known = type === 0x73 || type === 0x74 || type === 0x7a || type === 0x7b;
    // An old comment inside the archive's or a file's header isn't counted.
    const nested = flags & 2 && type === 0x73 || flags & 8 && type === 0x74;
    if (known && !nested && (crcOf(all.subarray(2)) & 0xffff) !== want) throw corrupt('a header fails its checksum');
    const f = new Fields(all);
    f.p = 7;
    let packed = flags & 0x8000 || type === 0x74 || type === 0x7a ? f.u32() : 0;
    if (type === 0x73) {
      a.solid = !!(flags & 8);
      if (flags & 1) a.volume = { part: flags & 0x100 ? 1 : 0, more: true };
      if (flags & 0x80) throw new Error(LOCKED_LIST);
    } else if (type === 0x74) {
      let size = f.u32();
      const system = f.u8(), crc = f.u32();
      f.u32(); // time
      const version = f.u8(), method = f.u8() - 0x30, nameSize = f.u16(), mode = f.u32();
      if (flags & 0x100) { packed += f.u32() * 2 ** 32; size += f.u32() * 2 ** 32; }
      const raw = f.take(nameSize);
      const dir = (flags & 0xe0) === 0xe0;
      const offset = start + n;
      const entry = {
        name: (flags & 0x200 ? wideName(raw) : plainName(raw)).replace(/\\/g, '/'),
        size, dir, link: null, copyOf: null, encrypted: !!(flags & 4), offset, packed,
        split: !!(flags & 3),
        solid: !!(flags & 16),
        method,
        window: 1 << 22, // the header's is what the packer used for this file: a solid archive's chain can need more
        special: method && !(version === 29 || version === 36) ? `RAR ${version < 20 ? '1.5' : version < 29 ? '2' : `version ${version}`} compression: not supported` : null,
        sum: { crc, blake: null },
      };
      // Unix keeps a symbolic link's target as its data.
      if (system === 3 && (mode & 0xf000) === 0xa000) {
        if (!method && !entry.encrypted && !entry.split && packed < 65536 && offset + packed <= a.size) {
          await src.skip(offset - src.pos);
          entry.link = plainName(await src.read(packed)) || '?';
        } else entry.link = '?';
      }
      add(entry, offset + packed);
    } else if (type === 0x7b) {
      if (a.volume) a.volume.more = !!(flags & 1);
      return true;
    }
    const next = start + n + packed;
    if (next > a.size) return false;
    await src.skip(next - src.pos);
  }
}

// ---------------------------------------------------------------- the archive

/**
 * List a RAR Blob:
 *   version  4 or 5
 *   entries  [{ name, size, dir, link, special (why it can't be extracted), data }]
 *   methods  the names of the methods used ('stored', 'normal', …)
 *   solid    files lean on the ones before them
 *   volume   { part (0: not known), more } for one part of a set, or null
 *   missing  bytes of the last file past the end of the blob
 *   problem  why the list stops early (a damaged header), or null
 * Throws if nothing can be listed.
 */
export async function readRar(blob) {
  const start = new Uint8Array(await blob.slice(0, 8).arrayBuffer());
  const version = rarVersion(start);
  if (!version) {
    if (startsWith(start, [0x52, 0x45, 0x7e, 0x5e])) throw new Error("made by RAR 1.4 or older: not supported");
    throw new Error(blob.size ? 'not a RAR archive' : 'empty file');
  }
  const a = { version, entries: [], methods: [], solid: false, volume: null, missing: 0, problem: null, size: blob.size, chains: [] };
  const methods = new Set(), byName = new Map();
  let chain = null;  // the one a solid file would join: { files, window, total }
  let broken = '';   // why it can't

  function add(x, end) {
    const e = { name: x.name.replace(/^\/+/, '') || 'unnamed', size: x.dir || x.link != null ? 0 : x.size, dir: x.dir, link: x.link, special: null, data: null };
    a.entries.push(e);
    if (end > blob.size) a.missing = end - blob.size;
    if (e.dir || e.link != null) return;
    if (x.copyOf != null) {
      // The same file again (`rar -oi`): its data is the earlier one's.
      const to = byName.get(x.copyOf);
      if (!to) { e.special = `a copy of ${x.copyOf}, which isn't here`; return; }
      e.size = to.size;
      e.special = to.special;
      e.data = to.data;
      return;
    }
    byName.set(x.name, e);
    if (x.method > 5) x.special ??= `method ${x.method}: not supported`;
    else if (!x.special) methods.add(METHODS[x.method]);
    e.special = x.encrypted ? 'encrypted: not supported' : x.split ? 'partly in another part of the set'
      : x.special ?? (end > blob.size ? 'cut off' : null);
    const file = { offset: x.offset, packed: x.packed, size: x.size, method: x.method, sum: x.sum };
    if (!x.method) {
      if (!e.special && x.packed !== x.size) e.special = 'damaged: a stored file with two sizes';
      if (!e.special) e.data = { chain: -1, file };
      return;
    }
    if (!x.solid || (!chain && !broken && !(a.volume && a.volume.part !== 1))) {
      chain = { files: [], window: 0, total: 0 };
      a.chains.push(chain);
      broken = '';
    } else if (!chain) {
      e.special ??= broken || 'packed with files in an earlier part of the set';
      return;
    }
    if (e.special) {
      chain = null;
      broken = `packed with ${e.name}, which can't be read`;
      return;
    }
    e.data = { chain: a.chains.length - 1, index: chain.files.length, at: chain.total, file }; // `at`: in the chain's output
    chain.files.push(file);
    chain.window = Math.max(chain.window, x.window);
    chain.total += x.size;
  }

  const src = blobReader(blob, cutOff);
  await src.skip(version === 5 ? 8 : 7);
  try {
    // A version 4 archive may have no end block, and nothing says if a file was cut off between two blocks.
    if (!(await (version === 5 ? list5 : list4)(src, add, a)) && version === 5 && !a.missing) a.problem = 'RAR archive is cut off';
  } catch (e) {
    if (!a.entries.length) throw e;
    a.problem = e.message;
  }
  a.methods = METHODS.filter((m) => methods.has(m));
  return a;
}

// ---------------------------------------------------------------- data

/**
 * Some files' data, one after another: `files` of a chain (or one stored file),
 * decoded in order, of which those from number `from` on come out. Each one's CRC-32 or
 * BLAKE2sp is checked before its last piece is passed on.
 */
export function rarData(blob, { version, files, from, window }) {
  async function* unpack() {
    let unrar = null;
    for (let i = 0; i < files.length; i++) {
      const { offset, packed, size, method, sum } = files[i];
      const src = blobReader(blob.slice(offset, offset + packed), cutOff);
      if (method) unrar ??= new (await import('./unrar.js')).Unrar(version, window, files.reduce((n, f) => n + f.size, 0));
      const data = method ? unrar.file(src, size) : src.chunks(size);
      if (i < from) { for await (const _ of data); continue; }
      const blake = sum.blake && (await import('./blake2sp.js')).blake2sp();
      let crc = CRC_INIT, last = null;
      for await (const c of data) {
        if (sum.crc != null) crc = crc32Update(crc, c);
        blake?.update(c);
        if (last) yield last;
        last = c;
      }
      if (sum.crc != null && crc32Final(crc) !== sum.crc) throw new Error('CRC check failed: the data is corrupt');
      if (blake?.digest().some((x, k) => x !== sum.blake[k])) throw new Error('BLAKE2 check failed: the data is corrupt');
      if (last) yield last;
    }
  }
  return toStream(unpack());
}

const run = (blob, a, files, from, window = 0) =>
  offload('rar', blob, { version: a.version, files, from, window }, { size: files.reduce((n, f) => n + f.packed, 0) });

/** One file (from readRar) as a stream, decoded in a Web Worker when it's big. In a solid archive, what's before it is decoded too. */
export function openRarEntry(blob, a, { data: { chain, index, file } }) {
  if (chain < 0) return run(blob, a, [file], 0);
  const c = a.chains[chain];
  return run(blob, a, c.files.slice(0, index + 1), index, c.window);
}

/**
 * Every entry in order, decoding each chain once: yields { entry, stream }. A
 * file's stream must be read (or cancelled) before the next entry. Folders and
 * what can't be extracted get stream null.
 */
export async function* rarWalk(blob, a) {
  let cur = -1, index = 0, src = null;
  try {
    for (const entry of a.entries) {
      const { data } = entry;
      if (!data) { yield { entry, stream: null }; continue; }
      if (data.chain < 0) { yield { entry, stream: openRarEntry(blob, a, entry) }; continue; }
      const { files, window } = a.chains[data.chain];
      if (data.chain === cur && data.index < index) { yield { entry, stream: openRarEntry(blob, a, entry) }; continue; } // a copy of an earlier file
      if (data.chain !== cur) {
        src?.close();
        cur = data.chain;
        index = 0;
        src = streamReader(run(blob, a, files, 0, window), cutOff);
      }
      await src.skip(data.at - src.pos); // what a cancelled stream left unread
      index = data.index + 1;
      yield { entry, stream: toStream(src.chunks(data.file.size)) };
    }
  } finally {
    src?.close();
  }
}
