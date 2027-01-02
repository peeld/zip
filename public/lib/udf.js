// UDF reader (ECMA-167 and OSTA UDF 1.02 to 2.60): DVD and Blu-ray images,
// Windows install ISOs, and discs and drives formatted for it. No DOM.
//
// Layout: a recognition sequence at byte 32768 ("BEA01", "NSR02" / "NSR03", after
// any ISO 9660 descriptors), and an anchor at sector 256, or at the end. It says
// where the volume descriptors are: the partitions, and the logical volume with
// its partition maps. That leads to a file set, its root folder, and from there
// every folder is a list of names, each pointing at a file entry (an inode) with the
// size, the times and the extents of the data.
//
// Addresses in a partition go through its map:
//   plain      the partition's start and the block number
//   virtual    a table at the disc's end, written anew each session (CD-R, DVD-R)
//   sparable   a few packets moved away from worn spots (CD-RW, DVD-RW)
//   metadata   2.50 and up (Blu-ray): folders and file entries are in a file of their own
//
// Random access through Blob.slice, so listing reads only the folders and entries.
// Not read: named streams and extended attributes, and strategy 4096 (chained
// entries, for write-once optical discs).

const MAX_DIR = 64 << 20; // a folder bigger than this is corrupt
const MAX_ENTRIES = 2_000_000;
const MAX_DEPTH = 256;
const MAX_EXTENTS = 1_000_000;
const MAX_TABLE = 64 << 20; // the virtual partition's table
const WINDOW = 64 << 10;

const u16 = (b, o) => b[o] | (b[o + 1] << 8);
const u32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
const u64 = (b, o) => u32(b, o) + u32(b, o + 4) * 2 ** 32;
const latin1 = (b) => { let s = ''; for (const c of b) s += String.fromCharCode(c); return s; };
const utf16be = new TextDecoder('utf-16be');
const corrupt = (what) => new Error(`the UDF part is damaged: ${what}`);
const cutOff = () => new Error('the image is cut off');

// Descriptor tags.
const ANCHOR = 2, POINTER = 3, PARTITION = 5, LOGICAL = 6, END = 8;
const FILE_SET = 256, NAME = 257, MORE_EXTENTS = 258, FILE = 261, FILE_EXT = 266;

const CRC = new Uint16Array(256).map((_, i) => {
  let c = i << 8;
  for (let k = 0; k < 8; k++) c = c & 0x8000 ? (c << 1) ^ 0x1021 : c << 1;
  return c;
});

/** The tag id of the descriptor at b[o], or 0 when its checksum or CRC is wrong. */
function tagAt(b, o = 0) {
  if (o + 16 > b.length) return 0;
  let sum = 0;
  for (let i = 0; i < 16; i++) if (i !== 4) sum += b[o + i];
  const len = u16(b, o + 10);
  if ((sum & 255) !== b[o + 4] || o + 16 + len > b.length) return 0;
  let c = 0;
  for (let i = o + 16; i < o + 16 + len; i++) c = ((c << 8) ^ CRC[(c >> 8) ^ b[i]]) & 0xffff;
  return c === u16(b, o + 8) ? u16(b, o) : 0;
}

/** A name in OSTA's compressed Unicode: a byte that says 8 or 16 bits, then the characters. */
function cs0(b) {
  if (b.length < 2) return '';
  return b[0] === 16 || b[0] === 255 ? utf16be.decode(b.subarray(1, b.length - (b.length % 2 ? 0 : 1))) : latin1(b.subarray(1));
}

/** A fixed-size string field: its last byte says how much of it is used. */
const dstring = (b, o, n) => cs0(b.subarray(o, o + Math.min(b[o + n - 1], n - 1))).replace(/\0+$/, '').trim();

/** A 12-byte timestamp. Its zone is in minutes, or -2047 when not known (read as UTC). */
function timestamp(b, o) {
  const year = u16(b, o + 2) << 16 >> 16;
  if (!b[o + 4] || !b[o + 5]) return null;
  const zone = u16(b, o) << 20 >> 20; // 12 bits, signed
  const t = Date.UTC(year, b[o + 4] - 1, b[o + 5], b[o + 6], b[o + 7], b[o + 8], b[o + 9] * 10) - (Math.abs(zone) <= 1440 ? zone : 0) * 60000;
  return Number.isFinite(t) ? new Date(t) : null;
}

/** UDF's permissions (5 bits each for others, group and owner) and flags, as a Unix mode. */
function modeOf(perms, flags) {
  const three = (p) => (p & 1) | (p & 2) | (p & 4); // execute, write, read: the same bits as Unix
  return three(perms) | (three(perms >> 5) << 3) | (three(perms >> 10) << 6)
    | (flags & 0x40 ? 0o4000 : 0) | (flags & 0x80 ? 0o2000 : 0) | (flags & 0x100 ? 0o1000 : 0);
}

const SPECIAL = { 6: 'block device', 7: 'char device', 9: 'fifo', 10: 'socket' };

/** Add a run of bytes to a list of them, joined to the last one when it follows on. `pos` null: a hole. */
function addRun(runs, pos, len) {
  const last = runs[runs.length - 1];
  if (last && (pos === null ? last[0] === null : last[0] !== null && last[0] + last[1] === pos)) last[1] += len;
  else runs.push([pos, len]);
}

/** The part of a list of runs from `from`, `len` bytes long; null if they end sooner. */
function cutRuns(runs, from, len) {
  const out = [];
  for (const [pos, n] of runs) {
    if (!len) break;
    if (from >= n) { from -= n; continue; }
    const take = Math.min(n - from, len);
    addRun(out, pos === null ? null : pos + from, take);
    len -= take;
    from = 0;
  }
  return len ? null : out;
}

/** Does the recognition sequence at byte 32768 name UDF? (ISO 9660's descriptors can come first.) */
export async function hasUdf(blob) {
  const b = new Uint8Array(await blob.slice(32768, 32768 + 64 * 2048).arrayBuffer());
  for (const step of [2048, 4096]) { // 4096 on drives with sectors that size
    for (let o = 0; o + 6 <= b.length; o += step) {
      const id = latin1(b.subarray(o + 1, o + 6));
      if (id === 'NSR02' || id === 'NSR03') return true;
      if (!['CD001', 'BEA01', 'BOOT2', 'TEA01', 'CDW02'].includes(id)) break;
    }
  }
  return false;
}

/** The volume's descriptors: { sector, lvd, partitions: Map(number -> start in bytes) }. */
async function findVolume(blob, at) {
  let anchored = false;
  for (const sector of [2048, 512, 4096, 1024]) {
    const end = Math.floor(blob.size / sector);
    for (const s of [256, end - 1, end - 257, 512]) {
      if (s < 1 || s >= end) continue;
      const a = await at(s * sector, 512);
      if (tagAt(a) !== ANCHOR || u32(a, 12) !== s) continue;
      anchored = true;
      for (const o of [16, 24]) { // the main descriptors, or the copy kept in case they're damaged
        const v = await readSequence(u32(a, o + 4), u32(a, o), sector);
        if (v) return v;
      }
    }
  }
  throw anchored ? corrupt('its volume descriptors can\'t be read') : blob.size < 257 * 2048 ? cutOff() : corrupt('no anchor');

  async function readSequence(start, len, sector) {
    let lvd = null;
    const partitions = new Map();
    const newer = (b, old) => !old || u32(b, 16) >= u32(old, 16); // a descriptor written again has a higher number
    for (let i = 0, n = Math.floor(len / sector), hops = 0; i < Math.min(n, 1024); i++) {
      const pos = (start + i) * sector;
      if (pos + sector > blob.size) break;
      // A logical volume descriptor is longer than 512 bytes only with many maps; the tag's CRC needs all of it.
      const b = (await at(pos, sector)).slice();
      const id = tagAt(b);
      if (id === END) break;
      if (id === POINTER && hops++ < 16) { [start, n, i] = [u32(b, 24), Math.floor(u32(b, 20) / sector), -1]; continue; }
      if (id === LOGICAL && newer(b, lvd)) lvd = b;
      if (id === PARTITION && newer(b, partitions.get(u16(b, 22)))) partitions.set(u16(b, 22), b);
    }
    if (!lvd || !partitions.size) return null;
    for (const [n, b] of partitions) partitions.set(n, u32(b, 188) * sector);
    return { sector, lvd, partitions };
  }
}

/**
 * Read an image's list of files: { entries, volume, revision ('1.02'), names: 'udf' }.
 * An entry is as readIso's, but for `runs` ([[position, bytes]]; position null is a
 * hole, read as zeros) or `data` (a small file kept inside its entry).
 * With `list: false`, only the volume's name and revision.
 */
export async function readUdf(blob, { list = true } = {}) {
  if (!(await hasUdf(blob))) throw new Error(blob.size === 0 ? 'empty file' : 'not a UDF image');

  // File entries are small and close together, so they're read through a few windows of 64 KB.
  const windows = new Map();
  async function at(pos, n) {
    if (pos + n > blob.size) throw cutOff();
    const w = Math.floor(pos / WINDOW);
    if (pos + n > (w + 1) * WINDOW) return new Uint8Array(await blob.slice(pos, pos + n).arrayBuffer());
    let b = windows.get(w);
    if (!b) {
      b = new Uint8Array(await blob.slice(w * WINDOW, (w + 1) * WINDOW).arrayBuffer());
      if (windows.size >= 32) windows.delete(windows.keys().next().value);
      windows.set(w, b);
    }
    return b.subarray(pos - w * WINDOW, pos - w * WINDOW + n);
  }

  const { sector, lvd, partitions } = await findVolume(blob, at);
  const block = u32(lvd, 212);
  if (block !== sector) throw new Error(`odd UDF block size ${block}`);
  const about = {
    volume: dstring(lvd, 84, 128),
    revision: `${lvd[241]}.${lvd[240].toString(16).padStart(2, '0')}`,
    names: 'udf',
  };
  if (!list) return { ...about, entries: [] };
  const maps = await partitionMaps();

  /** Where `len` bytes at block `lbn` of a partition are in the image. */
  function locate(part, lbn, len) {
    const map = maps[part];
    if (!map) throw corrupt(`no partition ${part}`);
    return map(lbn, len);
  }
  async function readRuns(runs, limit) {
    const size = runs.reduce((n, r) => n + r[1], 0);
    if (size > limit) throw corrupt('a folder or a table is too big');
    const out = new Uint8Array(size);
    let o = 0;
    for (const [pos, n] of runs) {
      if (pos !== null) out.set(await at(pos, n), o);
      o += n;
    }
    return out;
  }
  const readBlock = async (part, lbn) => readRuns(locate(part, lbn, block), block);

  async function partitionMaps() {
    const list = [];
    const end = Math.min(440 + u32(lvd, 264), lvd.length);
    for (let o = 440, i = 0, n = u32(lvd, 268); i < n && o + 6 <= end; i++) {
      const m = lvd.subarray(o, o + Math.max(lvd[o + 1], 2));
      if (m[0] === 1) list.push({ number: u16(m, 4) });
      else if (m[0] === 2 && m.length >= 64) list.push({ m, kind: latin1(m.subarray(5, 28)).replace(/\0+$/, ''), number: u16(m, 38) });
      else throw corrupt('an unknown kind of partition');
      o += m.length;
    }
    const plain = (number) => {
      const start = partitions.get(number);
      if (start == null) throw corrupt(`no partition ${number}`);
      return (lbn, len) => [[start + lbn * block, len]];
    };
    const out = list.map((p) => (p.kind ? null : plain(p.number)));
    for (const [i, { m, kind, number }] of list.entries()) {
      if (!kind) continue;
      if (kind === '*UDF Sparable Partition') out[i] = await sparable(m, plain(number));
      else if (kind !== '*UDF Virtual Partition' && kind !== '*UDF Metadata Partition') throw new Error(`a kind of UDF partition that isn't read (${kind})`);
    }
    // These two are kept in files of the partition with the same number, which a map above reads.
    for (const [i, { m, kind, number }] of list.entries()) {
      if (out[i]) continue;
      const k = list.findIndex((p, j) => out[j] && p.number === number);
      if (k < 0) throw corrupt(`no partition ${number}`);
      out[i] = kind === '*UDF Virtual Partition' ? await virtual(out, k) : await metadata(m, out, k);
    }
    return out;
  }

  /** Packets that were moved: a table of [packet's first block, where it is now (a sector of the image)]. */
  async function sparable(m, base) {
    const packet = u16(m, 40);
    for (let i = 0; i < Math.min(m[42], 4); i++) {
      const pos = u32(m, 48 + i * 4) * sector;
      const size = Math.min(u32(m, 44), 1 << 20, blob.size - pos);
      if (size < 56) continue;
      const t = await at(pos, size);
      if (!latin1(t.subarray(17, 40)).startsWith('*UDF Sparing Table')) continue;
      const moved = [];
      for (let k = 0, n = u16(t, 48); k < n && 64 + k * 8 <= t.length; k++) {
        const from = u32(t, 56 + k * 8);
        if (from < 0xfffffff0) moved.push([from * block, u32(t, 60 + k * 8) * sector]); // the rest are spares not used yet
      }
      moved.sort((a, b) => a[0] - b[0]);
      return (lbn, len) => {
        const [[start]] = base(0, 0);
        const out = [];
        let p = lbn * block;
        const end = p + len;
        for (const [from, to] of moved) {
          const until = from + packet * block;
          if (until <= p) continue;
          if (from >= end) break;
          if (from > p) { addRun(out, start + p, from - p); p = from; }
          const n = Math.min(until, end) - p;
          addRun(out, to + p - from, n);
          p += n;
        }
        if (p < end || !len) addRun(out, start + p, end - p);
        return out;
      };
    }
    throw corrupt('no sparing table');
  }

  /** The virtual partition's table is the last thing on the disc: block n is at table[n] of the partition under it. */
  async function virtual(out, k) {
    const last = Math.floor(blob.size / block) - 1;
    for (let s = last; s > Math.max(256, last - 512); s--) { // an image can have some padding after it
      const b = await at(s * block, block);
      const id = u16(b, 0);
      if ((id !== FILE && id !== FILE_EXT) || (b[27] !== 248 && b[27] !== 0) || !tagAt(b)) continue;
      const f = await parseEntry(b, (part, lbn, len) => out[k](lbn, len));
      const t = f.data || await readRuns(f.runs, MAX_TABLE);
      const old = b[27] === 0; // 1.50 has a signature after the table; 2.00 and up a header before it
      if (old && !latin1(t.subarray(-35, -12)).startsWith('*UDF Virtual Alloc Tbl')) continue;
      const from = old ? 0 : u16(t, 0);
      const to = old ? t.length - 36 : t.length;
      return (lbn, len) => {
        const runs = [];
        for (let n = lbn; len > 0; n++) {
          const o = from + n * 4;
          const real = o + 4 <= to ? u32(t, o) : 0xffffffff;
          if (real === 0xffffffff) throw corrupt(`block ${n} isn't in the virtual partition's table`);
          const take = Math.min(len, block);
          for (const r of out[k](real, take)) addRun(runs, ...r);
          len -= take;
        }
        return runs;
      };
    }
    throw new Error('no allocation table at the end of the image: the disc wasn\'t finished, or the image is cut off');
  }

  /** The metadata file, or its copy. */
  async function metadata(m, out, k) {
    let error = null;
    for (const lbn of new Set([u32(m, 40), u32(m, 44)])) {
      if (lbn === 0xffffffff) continue;
      try {
        const b = await readRuns(out[k](lbn, block), block);
        const f = await parseEntry(b, (part, n, len) => out[k](n, len));
        return (n, len) => {
          const runs = cutRuns(f.runs, n * block, len);
          if (!runs || runs.some((r) => r[0] === null)) throw corrupt('an address past the end of its metadata');
          return runs;
        };
      } catch (e) { error ||= e; }
    }
    throw error || corrupt('no metadata file');
  }

  /** A file entry: { type, size, mtime, mode, runs, data }. `where(part, lbn, len)` finds its data; part null is the entry's own. */
  async function parseEntry(b, where, own = 0) {
    const id = tagAt(b);
    if (id !== FILE && id !== FILE_EXT) throw corrupt('a file entry fails its checksum');
    if (u16(b, 20) !== 4) throw new Error(`UDF file entries of a kind that isn't read (strategy ${u16(b, 20)})`);
    const flags = u16(b, 34);
    const [mtime, lengths, head] = id === FILE ? [84, 168, 176] : [92, 208, 216];
    const from = head + u32(b, lengths), to = from + u32(b, lengths + 4);
    if (to > b.length) throw corrupt('a file entry runs past its block');
    const f = { type: b[27], size: u64(b, 56), mtime: timestamp(b, mtime), mode: modeOf(u32(b, 44), flags), runs: [], data: null };
    const kind = flags & 7;
    if (kind === 3) { // the data itself, in place of its extents
      if (f.size > to - from) throw corrupt('a file entry is shorter than its data');
      f.data = b.slice(from, from + f.size);
      return f;
    }
    if (kind > 2) throw corrupt('a file entry with an unknown kind of extents');
    const width = [8, 16, 20][kind];
    let ads = b.subarray(from, to), got = 0, count = 0;
    const seen = new Set();
    for (let o = 0; o + width <= ads.length && got < f.size;) {
      const raw = u32(ads, o);
      const len = raw & 0x3fffffff, state = raw >>> 30;
      const at2 = o + (kind === 2 ? 12 : 4);
      const lbn = u32(ads, at2), part = kind === 0 ? own : u16(ads, at2 + 4);
      o += width;
      if (!len) break;
      if (++count > MAX_EXTENTS) throw corrupt('a file with too many extents');
      if (state === 3) { // the rest of the extents are in another block
        const key = `${part}:${lbn}`;
        const more = await readRuns(where(part, lbn, block), block);
        if (seen.has(key) || tagAt(more) !== MORE_EXTENTS) throw corrupt('a list of extents can\'t be followed');
        seen.add(key);
        ads = more.slice(24, 24 + u32(more, 20));
        o = 0;
        continue;
      }
      const take = Math.min(len, f.size - got);
      if (state === 0) for (const r of where(part, lbn, take)) addRun(f.runs, ...r);
      else addRun(f.runs, null, take);
      got += take;
    }
    f.short = got < f.size;
    return f;
  }
  const entryAt = async (part, lbn) => parseEntry(await readBlock(part, lbn), locate, part);

  // The file set, at the address in the logical volume descriptor. A later one replaces it (a write-once disc).
  let set = null;
  for (let next = [u32(lvd, 248), u32(lvd, 252), u16(lvd, 256)], hops = 0; next[0] & 0x3fffffff && hops < 64; hops++) {
    const b = await readBlock(next[2], next[1]);
    if (tagAt(b) !== FILE_SET) break;
    set = b;
    next = [u32(b, 448), u32(b, 452), u16(b, 456)];
  }
  if (!set) throw corrupt('no file set');

  const entries = [];
  const seen = new Set(); // folders already walked (a loop is corrupt)

  /** List a folder's entries, each folder's contents right after it. */
  async function walk(f, prefix, depth) {
    if (depth > MAX_DEPTH) throw new Error('folders nested too deep');
    if (f.short) throw corrupt(`the folder ${prefix || '/'} is cut short`);
    const b = f.data || await readRuns(f.runs, MAX_DIR);
    for (let o = 0; o + 38 <= b.length;) {
      if (tagAt(b, o) !== NAME) {
        if (b.subarray(o).every((x) => x === 0)) break;
        throw corrupt(`a name in the folder ${prefix || '/'} fails its checksum`);
      }
      const what = b[o + 18], nameLen = b[o + 19];
      const lbn = u32(b, o + 24), part = u16(b, o + 28);
      const from = o + 38 + u16(b, o + 36);
      const name = cs0(b.subarray(from, from + nameLen)).replace(/[/\0]/g, '_');
      o = from + nameLen;
      o += -o & 3;
      if (what & 0x0c) continue; // deleted, or the parent folder
      if (!prefix && /^Non-Allocatable (Space|List)$/.test(name)) continue; // a CD-RW's bad spots, kept as a file
      if (entries.length >= MAX_ENTRIES) throw new Error(`more than ${MAX_ENTRIES} entries`);
      const e = await entryAt(part, lbn);
      const dir = e.type === 4 || !!(what & 2);
      const special = SPECIAL[e.type] || null;
      const entry = {
        index: entries.length,
        name: prefix + (name || '_'),
        dir,
        size: dir || special || e.type === 12 ? 0 : e.size,
        mtime: e.mtime,
        mode: e.mode,
        link: e.type === 12 ? linkTarget(e.data || await readRuns(e.runs, 1 << 20)) : null,
        special,
        runs: dir ? [] : e.runs,
        data: dir ? null : e.data,
        short: !!e.short,
      };
      entries.push(entry);
      const key = `${part}:${lbn}`;
      if (!dir || seen.has(key)) continue;
      seen.add(key);
      await walk(e, `${entry.name}/`, depth + 1);
    }
  }
  seen.add(`${u16(set, 408)}:${u32(set, 404)}`);
  const root = await entryAt(u16(set, 408), u32(set, 404));
  if (root.type !== 4) throw corrupt('the root isn\'t a folder');
  await walk(root, '', 0);
  return { ...about, entries };
}

/** A symbolic link's path, stored as a list of components. */
function linkTarget(b) {
  const parts = [];
  for (let o = 0; o + 4 <= b.length; o += 4 + b[o + 1]) {
    const type = b[o];
    if (type === 1 || type === 2) parts.splice(0, parts.length, '');
    else if (type === 3) parts.push('..');
    else if (type === 4) parts.push('.');
    else if (type === 5) parts.push(cs0(b.subarray(o + 4, o + 4 + b[o + 1])));
  }
  return parts.length === 1 && !parts[0] ? '/' : parts.join('/') || '.';
}

/** The data of one entry. */
export function openUdfEntry(blob, entry) {
  if (entry.dir || entry.link != null || entry.special) throw new Error(`${entry.name} has no data to read`);
  if (entry.data) return new Blob([entry.data]).stream();
  if (entry.short) throw corrupt(`${entry.name} has less data than its size says`);
  if (entry.runs.some(([pos, len]) => pos !== null && pos + len > blob.size)) throw new Error(`the image is cut off: ${entry.name} runs past its end`);
  if (!entry.runs.some(([pos]) => pos === null)) return new Blob(entry.runs.map(([pos, len]) => blob.slice(pos, pos + len))).stream();
  let i = 0, done = 0, reader = null;
  return new ReadableStream({
    async pull(c) {
      for (;;) {
        if (i >= entry.runs.length) { c.close(); return; }
        const [pos, len] = entry.runs[i];
        if (pos === null) {
          const n = Math.min(len - done, 65536);
          if (n) { done += n; c.enqueue(new Uint8Array(n)); return; }
        } else {
          reader ||= blob.slice(pos, pos + len).stream().getReader();
          const { value, done: end } = await reader.read();
          if (!end) { c.enqueue(value); return; }
        }
        [i, done, reader] = [i + 1, 0, null];
      }
    },
    cancel: (why) => reader?.cancel(why),
  });
}
