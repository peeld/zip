// RAR (.rar, .cbr) reader, versions 4 (RAR 1.5 to 4) and 5, decode only. No DOM.
// Written from RARLAB's technote for version 5, and the usual descriptions of 4.
//
//   readRar(blob, { password })            -> { version, entries, methods, solid, volume, encrypted, missing, problem }
//   await openRarEntry(blob, a, entry, { password })
//   rarWalk(blob, a, { password })         -> every entry, in order: for a solid archive
//   rarData(blob, job)          -> ReadableStream of some files (lib/tasks.js runs it)
//
// Both are a run of blocks, each a header and maybe data: the archive's own, one
// for each file, "service" ones (comments, recovery records) and an end. Numbers
// are little-endian: of a fixed size in 4, mostly vint (7 bits a byte) in 5.
// In a solid archive a file's matches reach back into the files before it, so
// each is part of a chain that has to be decoded from its start.
// The parts of a set (`set.part1.rar`, …) are archives of their own. Here they come joined into
// one Blob, one after another; a file cut by the end of a part goes on in the next.
// Unpacking is in lib/unrar.js, and what a password needs in lib/rarcrypt.js.
import { dosDate, fileTime, unixDate } from './dostime.js';
import { blobReader, streamReader, toStream } from './source.js';
import { offload } from './offload.js';
import { CRC_INIT, crc32Update, crc32Final } from './crc32.js';
import { corrupt } from './unrar.js';
import { hasher } from './hash.js';

const MARK = [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07]; // "Rar!", then 0 for version 4, or 1 0
const cutOff = () => new Error('RAR archive is cut off');
const startsWith = (b, sig) => b.length >= sig.length && sig.every((x, i) => b[i] === x);

/** 4, 5, or 0 if this isn't the start of a RAR archive. 8 bytes are enough. */
export const rarVersion = (b) => (startsWith(b, [...MARK, 0]) ? 4 : startsWith(b, [...MARK, 1, 0]) ? 5 : 0);

const METHODS = ['stored', 'fastest', 'fast', 'normal', 'good', 'best'];
const crcOf = (b) => crc32Final(crc32Update(CRC_INIT, b));
const utf8 = (b) => new TextDecoder().decode(b);

/** An error that a password would fix: `password` is 'needed' or 'wrong'. */
const passwordError = (message, password) => Object.assign(new Error(message), { password });
const LOCKED_LIST = 'the list of files is encrypted: it needs the password';
const WRONG_LIST = 'the list of files is encrypted: wrong password';

/**
 * The keys for `crypt` (a salt, and in version 5 how many rounds), worked out once for each password and salt:
 * it takes a tenth of a second, and an archive's files mostly share a salt. Throws if it's surely the wrong password.
 */
async function keysFor(a, { salt, log2, check }, password, wrong) {
  const id = `${log2 ?? ''} ${salt.join()} ${password}`;
  if (!a.keys.has(id)) {
    const { rar5Keys, rar4Keys } = await import('./rarcrypt.js');
    a.keys.set(id, a.version === 5 ? await rar5Keys(password, salt, log2) : rar4Keys(password, salt));
  }
  const keys = a.keys.get(id);
  if (check?.some((x, i) => x !== keys.check[i])) throw passwordError(wrong, 'wrong');
  return keys;
}

/** The salt and the password check in version 5's fields, from the count of rounds on. An IV too, for a file. */
function crypt5(f, flags, withIv) {
  const log2 = f.u8(), salt = f.take(16).slice(), iv = withIv ? f.take(16).slice() : null;
  let check = null;
  if (flags & 1) {
    const b = f.take(12).slice(), h = hasher('sha256');
    h.update(b.subarray(0, 8));
    // The check has a check of its own: damaged, it says nothing about the password.
    if (h.digest().subarray(0, 4).every((x, i) => x === b[8 + i])) check = b.subarray(0, 8);
  }
  return { log2, salt, iv, check, mac: !!(flags & 2) };
}
const MAX_LOG2 = 24; // RAR's own limit
const UNKNOWN_CRYPT = "encrypted in a way this doesn't know";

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

/** Attributes, which can take 64 bits: the lowest 14 of them, enough for a Unix mode's permissions. */
function lowBits(f) {
  let v = 0;
  for (let i = 0; ; i += 7) {
    const b = f.u8();
    if (i < 14) v |= (b & 127) << i;
    if (b < 128) return v;
  }
}

/** The time a file was changed, from a version 5 header's extra field, or null. */
function time5(f) {
  const flags = f.vint();
  if (!(flags & 2) || f.b.length - f.p < (flags & 1 ? 4 : 8)) return null;
  return flags & 1 ? unixDate(f.u32()) : fileTime(f.u32(), f.u32());
}

/** The next block: { type, flags, f (its fields), extra, offset, packed, next }, or null where the data ends. */
async function block5(from, a) {
  const start = from.pos;
  let src = from;
  if (a.lock) { // each header has an IV before it, and fills whole blocks
    const iv = (await from.read(16)).slice();
    if (!iv.length) return null;
    if (iv.length < 16) throw cutOff();
    src = a.sealedHeader(from, { key: a.lock.key, iv }, cutOff);
  }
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
  const offset = a.lock ? from.pos : start + 4 + all.length;
  return { type, flags, f, extra: f.b.subarray(n - extraSize), offset, packed, next: offset + packed };
}

function file5({ flags, f, extra, offset, packed }) {
  const kind = f.vint(), size = f.vint();
  const attributes = lowBits(f);
  let mtime = kind & 2 ? unixDate(f.u32()) : null;
  const crc = kind & 4 ? f.u32() : null;
  const how = f.vint();
  const unix = f.vint() === 1;
  let name = utf8(f.take(f.vint()));
  let link = null, copyOf = null, crypt = null, locked = null, blake = null;
  for (const e = new Fields(extra); e.p < extra.length;) {
    const field = new Fields(e.take(e.vint()));
    switch (field.vint()) {
      case 1: {
        const unknown = field.vint(), how = field.vint();
        if (!unknown) crypt = crypt5(field, how, true);
        if (!crypt || crypt.log2 > MAX_LOG2) locked = UNKNOWN_CRYPT;
        break;
      }
      case 2: if (field.vint() === 0) blake = field.take(32).slice(); break;
      case 3: mtime = time5(field) ?? mtime; break;
      case 4: field.vint(); name += `;${field.vint()}`; break; // one of several versions of a file
      case 5: {
        const what = field.vint();
        field.vint();
        const to = utf8(field.take(field.vint()));
        if (what === 5) copyOf = to; else link = to.replace(/^\\\?\?\\/, '').replace(/\\/g, '/');
        break;
      }
      default: // owners
    }
  }
  const version = how & 63;
  return {
    name, size, dir: !!(kind & 1), mtime, mode: unix ? attributes & 0o7777 : null, link, copyOf, crypt, offset, packed,
    before: !!(flags & 8), after: !!(flags & 16),
    solid: !!(how & 64),
    method: (how >> 7) & 7,
    window: 0x20000 * 2 ** ((how >> 10) & 15),
    // Version 1 came with RAR 7, for windows over 4 GB.
    special: locked ?? (version ? 'RAR 7 compression: not supported' : kind & 8 ? "its size isn't recorded: not supported" : null),
    sum: { crc, blake },
  };
}

/** The archive's own header: is it one part of a set, and which (0: not known)? */
function partHeader(a, isPart, part) {
  const set = a.volume;
  if (!set) { if (isPart) a.volume = { part, more: true, count: 1 }; return; }
  if (!isPart || (part && set.part && part !== set.part + set.count)) throw new Error(`not the next part of this set${part ? `, but part ${part} of one` : ''}`);
  set.count++;
  set.more = true;
}

// Both lists give back where the archive ends, and with it maybe the next part starts, or null if there was no end block.

async function list5(src, add, a) {
  for (;;) {
    let b;
    try { b = await block5(src, a); } catch (e) { throw a.unproved ? passwordError(WRONG_LIST, 'wrong') : e; }
    a.unproved = false;
    if (!b) return null;
    if (b.type === 1) {
      const flags = b.f.vint();
      a.solid ||= !!(flags & 4);
      partHeader(a, flags & 1, flags & 2 ? b.f.vint() + 1 : 1);
    } else if (b.type === 2) add(file5(b), b.next);
    else if (b.type === 4) {
      const unknown = b.f.vint(), flags = b.f.vint();
      const crypt = unknown ? null : crypt5(b.f, flags, false);
      if (!crypt || crypt.log2 > MAX_LOG2) throw new Error(`the list of files is ${UNKNOWN_CRYPT}`);
      if (!a.password) throw passwordError(LOCKED_LIST, 'needed');
      ({ sealedHeader: a.sealedHeader } = await import('./rarcrypt.js'));
      a.lock = await keysFor(a, crypt, a.password, WRONG_LIST);
      a.unproved = !crypt.check; // then only the next header's checksum says if the password is right
    }
    else if (b.type === 5) {
      if (a.volume) a.volume.more = !!(b.f.vint() & 1);
      return b.next;
    }
    if (b.next > a.size) return null;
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

async function list4(from, add, a) {
  let locked = false;
  for (;;) {
    const start = from.pos;
    let src = from;
    if (locked) { // each header has a salt before it, and fills whole blocks
      const salt = (await from.read(8)).slice();
      if (!salt.length) return null;
      if (salt.length < 8) throw cutOff();
      src = a.sealedHeader(from, await keysFor(a, { salt }, a.password), cutOff);
    }
    const head = (await src.read(7)).slice();
    if (!head.length) return null;
    if (head.length < 7) throw cutOff();
    if (!locked && rarVersion([...head, 0]) === 4) return start; // the next part, after one with no end block
    const h = new Fields(head);
    const want = h.u16(), type = h.u8(), flags = h.u16(), n = h.u16();
    if (type < 0x72 || type > 0x7b || n < 7) throw a.unproved ? passwordError(WRONG_LIST, 'wrong') : corrupt('no header where one should be');
    const all = new Uint8Array(n);
    all.set(head);
    const rest = await src.read(n - 7);
    if (rest.length < n - 7) throw cutOff();
    all.set(rest, 7);
    // Old comments and signatures have sums of other kinds.
    const known = type === 0x73 || type === 0x74 || type === 0x7a || type === 0x7b;
    // An old comment inside the archive's or a file's header isn't counted.
    const nested = flags & 2 && type === 0x73 || flags & 8 && type === 0x74;
    if (known && !nested && (crcOf(all.subarray(2)) & 0xffff) !== want) throw a.unproved ? passwordError(WRONG_LIST, 'wrong') : corrupt('a header fails its checksum');
    a.unproved = false;
    const data = locked ? from.pos : start + n; // where this block's data starts
    const f = new Fields(all);
    f.p = 7;
    let packed = flags & 0x8000 || type === 0x74 || type === 0x7a ? f.u32() : 0;
    if (type === 0x73) {
      a.solid ||= !!(flags & 8);
      partHeader(a, flags & 1, flags & 0x100 ? 1 : 0);
      if (flags & 0x80) {
        if (!a.password) throw passwordError(LOCKED_LIST, 'needed');
        ({ sealedHeader: a.sealedHeader } = await import('./rarcrypt.js'));
        locked = a.unproved = true; // nothing but the next header's checksum says if the password is right
      }
    } else if (type === 0x74) {
      let size = f.u32();
      const system = f.u8(), crc = f.u32();
      const time = f.u16(), date = f.u16();
      const version = f.u8(), method = f.u8() - 0x30, nameSize = f.u16(), mode = f.u32();
      if (flags & 0x100) { packed += f.u32() * 2 ** 32; size += f.u32() * 2 ** 32; }
      const raw = f.take(nameSize);
      const dir = (flags & 0xe0) === 0xe0;
      const salt = flags & 0x400 ? f.take(8).slice() : new Uint8Array(0);
      const offset = data;
      const entry = {
        name: (flags & 0x200 ? wideName(raw) : plainName(raw)).replace(/\\/g, '/'),
        size, dir, mtime: dosDate(date, time), mode: system === 3 ? mode & 0o7777 : null, link: null, copyOf: null, crypt: flags & 4 ? { salt } : null, offset, packed,
        before: !!(flags & 1), after: !!(flags & 2),
        solid: !!(flags & 16),
        method,
        window: 1 << 22, // the header's is what the packer used for this file: a solid archive's chain can need more
        special: flags & 4 && version < 29 ? "RAR 2's encryption: not supported" : method && !(version === 29 || version === 36) ? `RAR ${version < 20 ? '1.5' : version < 29 ? '2' : `version ${version}`} compression: not supported` : null,
        sum: { crc, blake: null },
      };
      // Unix keeps a symbolic link's target as its data.
      if (system === 3 && (mode & 0xf000) === 0xa000) {
        if (!method && !entry.crypt && !entry.before && !entry.after && packed < 65536 && offset + packed <= a.size) {
          await from.skip(offset - from.pos);
          entry.link = plainName(await from.read(packed)) || '?';
        } else entry.link = '?';
      }
      add(entry, offset + packed);
    } else if (type === 0x7b) {
      if (a.volume) a.volume.more = !!(flags & 1);
      return data + packed;
    }
    const next = data + packed;
    if (next > a.size) return null;
    await from.skip(next - from.pos);
  }
}

// ---------------------------------------------------------------- the archive

/**
 * List a RAR Blob, or the parts of a set joined in one:
 *   version  4 or 5
 *   entries  [{ name, size, dir, mtime, mode (Unix's, or null), link, encrypted, special (why it can't be extracted), data }]
 *   methods  the names of the methods used ('stored', 'normal', …)
 *   solid    files lean on the ones before them
 *   volume   for a set: { part (the first one here; 0: not known), count (how many are here), more (the next is missing) }, or null
 *   encrypted    how many of the files need a password
 *   lockedList   the list of files was encrypted too
 *   missing  bytes of the last file past the end of the blob
 *   problem  why the list stops early (a damaged header), or null
 * Throws if nothing can be listed. When the list is encrypted and `password` is missing or wrong,
 * the error has `password`: 'needed' or 'wrong'.
 */
export async function readRar(blob, { password = '' } = {}) {
  const start = new Uint8Array(await blob.slice(0, 8).arrayBuffer());
  const version = rarVersion(start);
  if (!version) {
    if (startsWith(start, [0x52, 0x45, 0x7e, 0x5e])) throw new Error("made by RAR 1.4 or older: not supported");
    throw new Error(blob.size ? 'not a RAR archive' : 'empty file');
  }
  const a = { version, entries: [], methods: [], solid: false, volume: null, missing: 0, problem: null, size: blob.size, chains: [],
    encrypted: 0, lockedList: false, password, keys: new Map(), lock: null, unproved: false };
  const methods = new Set(), byName = new Map();
  let chain = null;  // the one a solid file would join: { files, window, total }
  let broken = '';   // why it can't
  let cut = null;    // the file the last part ended in

  /** A file's header, or for one cut up, one of its headers: they're put together here. */
  function piece(x, end) {
    const here = { offset: x.offset, packed: x.packed };
    const rest = x.before && cut?.name === x.name;
    if (!rest) flush();
    // Each part's checksum is of the packed data in it, but the last one's: that's of the file.
    const f = rest ? { ...cut, packed: cut.packed + x.packed, sum: x.sum, pieces: [...cut.pieces, here] } : { ...x, pieces: [here], split: x.before || x.after };
    cut = null;
    if (x.after) cut = { ...f, end };
    else add(rest ? { ...f, split: f.before } : f, end);
  }
  function flush() {
    const x = cut;
    cut = null;
    if (x) add({ ...x, split: true }, x.end);
  }

  function add(x, end) {
    const e = { name: x.name.replace(/^\/+/, '') || 'unnamed', size: x.dir || x.link != null ? 0 : x.size, dir: x.dir, mtime: x.mtime, mode: x.mode, link: x.link, encrypted: false, special: null, data: null };
    a.entries.push(e);
    if (end > blob.size) a.missing = end - blob.size;
    if (e.dir || e.link != null) return;
    if (x.copyOf != null) {
      // The same file again (`rar -oi`): its data is the earlier one's.
      const to = byName.get(x.copyOf);
      if (!to) { e.special = `a copy of ${x.copyOf}, which isn't here`; return; }
      e.size = to.size;
      e.encrypted = to.encrypted;
      e.special = to.special;
      e.data = to.data;
      return;
    }
    byName.set(x.name, e);
    if (x.method > 5) x.special ??= `method ${x.method}: not supported`;
    else if (!x.special) methods.add(METHODS[x.method]);
    e.encrypted = !!x.crypt;
    e.special = x.split ? 'partly in another part of the set'
      : x.special ?? (end > blob.size ? 'cut off' : null);
    const file = { pieces: x.pieces, packed: x.packed, size: x.size, method: x.method, sum: x.sum, crypt: x.crypt };
    if (!x.method) {
      if (!e.special && x.packed !== (x.crypt ? Math.ceil(x.size / 16) * 16 : x.size)) e.special = 'damaged: a stored file with two sizes';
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

  let parts = 0;
  try {
    for (let at = 0; ;) {
      const src = blobReader(blob, cutOff);
      await src.skip(at + (version === 5 ? 8 : 7));
      a.lock = null; // each part of a set has a key of its own
      a.unproved = false;
      parts++;
      const end = await (version === 5 ? list5 : list4)(src, piece, a);
      // A version 4 archive may have no end block, and nothing says if a file was cut off between two blocks,
      // or if there's another part, unless a file goes on in it.
      if (end == null) {
        if (version === 5 && !a.missing) throw cutOff();
        if (version === 4 && a.volume && !a.missing) a.volume.more = !!cut;
        break;
      }
      const start = await nextStart(blob, end);
      const next = rarVersion(new Uint8Array(await blob.slice(start, start + 8).arrayBuffer()));
      if (!next) break;
      if (next !== version) throw new Error(`the next part is of another set, version ${next}`);
      if (!a.volume?.more) throw new Error('this was the end of it, but another archive follows');
      at = start;
    }
    flush();
  } catch (e) {
    flush();
    if (!a.entries.length) throw e;
    a.problem = parts > 1 ? `part ${(a.volume?.part || 1) + parts - 1}: ${e.message}` : e.message;
  }
  a.methods = METHODS.filter((m) => methods.has(m));
  a.encrypted = a.entries.filter((e) => e.encrypted && !e.special).length;
  a.lockedList = !!a.sealedHeader;
  return a;
}

/** Where the next part of a set may start: version 5 fills each part up to its full size with zeros. */
async function nextStart(blob, from) {
  const MOST = 1 << 20; // far more than is ever there
  for (let at = from; at < Math.min(blob.size, from + MOST); at += 1 << 16) {
    const i = new Uint8Array(await blob.slice(at, at + (1 << 16)).arrayBuffer()).findIndex((x) => x);
    if (i >= 0) return at + i;
  }
  return blob.size;
}

/** Which parts of a set `a` has: 'in 4 parts', 'part 2 of a set', …; '' if it isn't one. */
export function rarParts({ volume }) {
  if (!volume) return '';
  const { part, count, more } = volume;
  if (count === 1) return part ? `part ${part} of a set` : 'one part of a set';
  if (part > 1) return `parts ${part} to ${part + count - 1} of a set`;
  return more ? `the first ${count} parts of a set` : `in ${count} parts`;
}

// ---------------------------------------------------------------- data

/**
 * Some files' data, one after another: `files` of a chain (or one stored file),
 * decoded in order, of which those from number `from` on come out. Each one's CRC-32 or
 * BLAKE2sp is checked before its last piece is passed on. An encrypted one comes with its `keys`: { key, iv, macKey (if its checksums are MACs) }.
 */
export function rarData(blob, { version, files, from, window }) {
  async function* unpack() {
    let unrar = null;
    for (let i = 0; i < files.length; i++) {
      const { pieces, packed, size, method, sum, keys } = files[i];
      const crypt = keys && await import('./rarcrypt.js');
      let src = blobReader(new Blob(pieces.map((p) => blob.slice(p.offset, p.offset + p.packed))), cutOff);
      if (keys) src = crypt.decrypted(src, packed, keys, cutOff);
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
      const got = crc32Final(crc), digest = blake?.digest();
      if (sum.crc != null && (keys?.macKey ? crypt.macCrc(got, keys.macKey) : got) !== sum.crc) throw new Error('CRC check failed: the data is corrupt');
      if (digest && (keys?.macKey ? crypt.macBlake(digest, keys.macKey) : digest).some((x, k) => x !== sum.blake[k])) throw new Error('BLAKE2 check failed: the data is corrupt');
      if (last) yield last;
    }
  }
  return toStream(unpack());
}

/** rarData in a Web Worker when it's big, with the keys each file needs. Throws if the password is missing or wrong. */
async function run(blob, a, entry, files, from, window, password) {
  const jobs = [];
  let sure = true; // that a password is right: version 4 has nothing to tell by, until a checksum fails
  for (const { crypt, ...file } of files) {
    if (crypt) {
      if (!password) throw passwordError(`${entry.name} is encrypted: it needs the password`, 'needed');
      const k = await keysFor(a, crypt, password, `${entry.name}: wrong password`);
      file.keys = { key: k.key, iv: crypt.iv ?? k.iv, macKey: crypt.mac ? k.macKey : null };
      sure &&= !!crypt.check;
    }
    jobs.push(file);
  }
  const stream = offload('rar', blob, { version: a.version, files: jobs, from, window }, { size: files.reduce((n, f) => n + f.packed, 0) });
  return sure ? stream : toStream(doubted(stream, entry));
}

/** The same stream: if it fails, the password may be why. */
async function* doubted(stream, entry) {
  const reader = stream.getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      yield value;
    }
  } catch {
    throw passwordError(`${entry.name}: wrong password, or the archive is corrupt`, 'wrong');
  } finally {
    reader.cancel().catch(() => {});
  }
}

/** One file (from readRar) as a stream. In a solid archive, what's before it is decoded too. */
export async function openRarEntry(blob, a, entry, { password = a.password } = {}) {
  const { chain, index, file } = entry.data;
  if (chain < 0) return run(blob, a, entry, [file], 0, 0, password);
  const c = a.chains[chain];
  return run(blob, a, entry, c.files.slice(0, index + 1), index, c.window, password);
}

/**
 * Every entry in order, decoding each chain once: yields { entry, stream }. A
 * file's stream must be read (or cancelled) before the next entry. Folders and
 * what can't be extracted get stream null.
 */
export async function* rarWalk(blob, a, { password = a.password } = {}) {
  let cur = -1, index = 0, src = null;
  const alone = (entry) => openRarEntry(blob, a, entry, { password });
  try {
    for (const entry of a.entries) {
      const { data } = entry;
      if (!data) { yield { entry, stream: null }; continue; }
      if (data.chain < 0) { yield { entry, stream: await alone(entry) }; continue; }
      const { files, window } = a.chains[data.chain];
      if (data.chain === cur && data.index < index) { yield { entry, stream: await alone(entry) }; continue; } // a copy of an earlier file
      if (data.chain !== cur) {
        src?.close();
        cur = data.chain;
        index = 0;
        src = streamReader(await run(blob, a, entry, files, 0, window, password), cutOff);
      }
      await src.skip(data.at - src.pos); // what a cancelled stream left unread
      index = data.index + 1;
      yield { entry, stream: toStream(src.chunks(data.file.size)) };
    }
  } finally {
    src?.close();
  }
}
