// LHA (.lzh, .lha) reader, decode only. No DOM. There's no one spec: written
// from the format's usual descriptions, checked against lhasa and 7-Zip.
//
//   readLha(blob)          -> { entries, methods, missing, problem }
//   openLhaEntry(blob, entry)
//   lhaData(packed, data)  -> ReadableStream of one file (lib/tasks.js runs it)
//
// Each file is a header, then its data packed on its own, with a CRC-16 of what
// comes out. Numbers are little-endian. Headers come in four levels:
//   0  a name and little else, with an 8-bit sum (1988)
//   1  the same, then extended headers, which the packed size counts
//   2  extended headers only, and a 16-bit size for the whole header
//   3  as 2, with 32-bit sizes
// A byte of zero where a header would start ends the archive.
//
// Methods: lh0 and lz4 (stored), lh1 (adaptive Huffman codes, 4 KB window), lh4 to
// lh7 (Huffman codes sent with each block, 4 to 64 KB window), lhd (a folder).
import { dosDate, fileTime, unixDate } from './dostime.js';
import { blobReader, toStream } from './source.js';
import { offload } from './offload.js';

const OUT = 1 << 18;     // output chunk size
const AHEAD = 1 << 20;   // input to have at hand before a block: one is 64K codes of 46 bits at most, and its tables
const READ = 1 << 21;
const MIN_MATCH = 3;

const cutOff = () => new Error('LHA archive is cut off');
const corrupt = (what) => new Error(`corrupt LHA archive: ${what}`);
const ascii = (b) => String.fromCharCode.apply(null, b);

const METHOD = /^-(lh[\da-z]|lz[\da-z]|pm[\da-z])-$/;
/** Does this start like an LHA archive? There's no magic number, only the first file's method ("-lh5-"). 21 bytes are enough. */
export const isLha = (b) => b.length >= 21 && b[0] > 0 && METHOD.test(ascii(b.subarray(2, 7))) && b[20] <= 3;

// The methods that are read: the window's size in bits, and for lh4 to lh7 how many offset codes there are, and the bits of their count.
const STORED = ['lh0', 'lz4'];
const STATIC = { lh4: [12, 14, 4], lh5: [13, 14, 4], lh6: [15, 16, 5], lh7: [16, 17, 5] };
const canRead = (m) => STORED.includes(m) || m === 'lh1' || Object.hasOwn(STATIC, m);

const CRC = new Uint16Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) c = c & 1 ? (c >> 1) ^ 0xa001 : c >> 1;
  CRC[i] = c;
}
function crc16(b, c = 0) {
  for (let i = 0; i < b.length; i++) c = (c >> 8) ^ CRC[(c ^ b[i]) & 255];
  return c;
}

// ---------------------------------------------------------------- names

const decodeAs = (b, charset) => {
  try { return new TextDecoder(charset, { fatal: true }).decode(b); } catch { return null; }
};

/**
 * A name's bytes as text. Nothing says what they are: UTF-8 if they're valid
 * as that, then Shift-JIS (most LHA archives are Japanese), then Latin. An
 * Amiga's are Latin, and would often pass as Shift-JIS.
 */
const decodeName = (b, system) => decodeAs(b, 'utf-8') ?? (system === 'A' ? null : decodeAs(b, 'shift_jis')) ?? new TextDecoder('windows-1252').decode(b);

/** A path's bytes as text with `/` between its parts: 0xff separates them in an extended header, `\` in a DOS name. */
function decodePath(b, system) {
  const parts = [];
  for (let at = 0; at <= b.length;) {
    const end = b.indexOf(0xff, at);
    parts.push(decodeName(b.subarray(at, end < 0 ? b.length : end), system));
    if (end < 0) break;
    at = end + 1;
  }
  // After decoding: the second byte of a Shift-JIS character can be a `\`.
  return parts.join('/').replace(/\\/g, '/');
}

// ---------------------------------------------------------------- headers

/**
 * The header at the reader's position: { entry, packed, next } or null at the
 * end of the archive. `next` is where the header after it starts.
 */
async function readHeader(src) {
  const start = src.pos;
  let h = (await src.read(21)).slice();
  if (!h.length || h[0] === 0 && (h.length < 21 || !METHOD.test(ascii(h.subarray(2, 7))))) return null;
  if (h.length < 21) throw cutOff();
  const method = METHOD.exec(ascii(h.subarray(2, 7)))?.[1];
  if (!method) throw corrupt('no file header where one should be');
  const level = h[20];
  if (level > 3) throw new Error(`LHA header level ${level} isn't supported (only 0 to 3 are)`);

  /** Have `n` bytes of the header in `h`. */
  const upTo = async (n) => {
    if (n <= h.length) return;
    const more = await src.read(n - h.length);
    if (more.length < n - h.length) throw cutOff();
    const all = new Uint8Array(n);
    all.set(h);
    all.set(more, h.length);
    h = all;
  };
  const u16 = (i) => h[i] | (h[i + 1] << 8);
  const u32 = (i) => (u16(i) | (u16(i + 2) << 16)) >>> 0;
  const u64 = (i) => u32(i) + u32(i + 4) * 2 ** 32;

  let packed = u32(7), size = u32(11);
  let name = new Uint8Array(0), folder = null, mode = 0, system = '', crc;
  let mtime = null;
  let ext; // where the extended headers start, if there are any
  const wide = level === 3 ? 4 : 2; // the bytes in an extended header's size
  if (level < 2) {
    const end = h[0] + 2;
    await upTo(Math.max(end, 24));
    const named = 22 + h[21];
    if (named + 2 > end) throw corrupt('a header too short for its name');
    let sum = 0;
    for (let i = 2; i < end; i++) sum += h[i];
    if ((sum & 255) !== h[1]) throw corrupt('a header fails its checksum');
    name = h.subarray(22, named);
    crc = u16(named);
    if (named + 2 < end) system = String.fromCharCode(h[named + 2]);
    mtime = dosDate(u16(17), u16(15));
    // Unix LHA's extra fields at level 0: a minor version, the time, then the mode.
    if (level === 0 && system === 'U' && end - named >= 14) {
      mtime = unixDate(u32(named + 4)) ?? mtime;
      mode = u16(named + 8);
    }
    if (level === 1) ext = end - 2;
  } else {
    await upTo(level === 2 ? 26 : 32);
    crc = u16(21);
    system = String.fromCharCode(h[23]);
    mtime = unixDate(u32(15));
    ext = level === 2 ? 24 : 28;
    if (level === 3 && u16(0) !== 4) throw corrupt(`${u16(0)}-byte sizes in a header`);
    // LHA for OS-9/68K leaves the size's own two bytes out of it.
    const total = level === 2 ? u16(0) + (system === 'K' ? 2 : 0) : u32(24);
    if (total < ext + wide || total > 1 << 20) throw corrupt('header size');
    await upTo(total);
  }

  let sumAt = -1;
  if (ext !== undefined) {
    const first = ext + wide;
    let at = first;
    for (let n = wide === 4 ? u32(ext) : u16(ext); n;) {
      if (n < 1 + wide || at + n > 1 << 20) throw corrupt('an extended header\'s size');
      if (level === 1) await upTo(at + n);
      else if (at + n > h.length) throw corrupt('an extended header past the end of its header');
      const data = h.subarray(at + 1, at + n - wide);
      switch (h[at]) {
        case 0x00: if (data.length >= 2) sumAt = at + 1; break;
        case 0x01: name = data; break;
        case 0x02: folder = data; break;
        case 0x42: if (data.length >= 16) { packed = u64(at + 1); size = u64(at + 9); } break; // files over 4 GB
        case 0x50: if (data.length >= 2) mode = u16(at + 1); break;
        // Windows' times: made, changed, read. Then Unix's.
        case 0x41: if (data.length >= 16) mtime = fileTime(u32(at + 9), u32(at + 13)) ?? mtime; break;
        case 0x54: if (data.length >= 4) mtime = unixDate(u32(at + 1)) ?? mtime; break;
        default: // owners, comments
      }
      at += n;
      n = wide === 4 ? u32(at - wide) : u16(at - wide);
    }
    if (level === 1) {
      packed -= at - first;
      if (packed < 0) throw corrupt('an extended header\'s size');
    }
  }
  if (sumAt >= 0) {
    const want = u16(sumAt);
    const b = h.slice();
    b[sumAt] = b[sumAt + 1] = 0;
    if (crc16(b) !== want) throw corrupt('a header fails its checksum');
  }

  let path = decodePath(name, system);
  if (folder?.length) path = `${decodePath(folder, system).replace(/\/$/, '')}/${path}`;
  // Unix LHA keeps a symbolic link as a folder named "link|target".
  let link = null;
  if ((mode & 0xf000) === 0xa000 && path.includes('|')) [path, link] = [path.slice(0, path.indexOf('|')), path.slice(path.indexOf('|') + 1)];
  // An old Amiga LHA stores an empty folder as an empty file named "folder/".
  const dir = !link && (method === 'lhd' || (!size && path.endsWith('/')));
  // LHARK, a DOS program, has a method of its own that it also calls lh7.
  const lhark = method === 'lh7' && level === 1 && system === ' ';
  const offset = start + h.length;
  return {
    entry: { name: path.replace(/^\/+/, '') || (dir ? '' : 'unnamed'), size: dir || link ? 0 : size, dir, link, mtime, mode, special: lhark ? "LHARK's lh7: not supported" : null, offset, packed, data: { method, size, crc } },
    next: offset + packed,
  };
}

/**
 * List an LHA Blob:
 *   entries  [{ name, size, dir, link, mtime, mode (Unix's, or 0), special (why it can't be extracted), offset, packed, data (for lhaData) }]
 *   methods  the names of the methods used
 *   missing  bytes of the last file past the end of the blob
 *   problem  why the list stops early (a damaged header), or null
 * Throws if the first header can't be read.
 */
export async function readLha(blob) {
  if (!isLha(new Uint8Array(await blob.slice(0, 21).arrayBuffer()))) throw new Error(blob.size ? 'not an LHA archive' : 'empty file');
  const entries = [];
  let missing = 0, problem = null;
  const src = blobReader(blob, cutOff);
  for (;;) {
    let r;
    try {
      r = await readHeader(src);
    } catch (e) {
      if (!entries.length) throw e;
      problem = e.message;
      break;
    }
    if (!r) break;
    const { entry, next } = r;
    const { method } = entry.data;
    entries.push(entry);
    if (next > blob.size) {
      missing = next - blob.size;
      if (!entry.dir && !entry.link) entry.special = 'cut off';
      break;
    }
    if (!entry.dir && !entry.link && !canRead(method)) entry.special = `${method}: not supported`;
    await src.skip(next - src.pos);
  }
  return { entries, methods: [...new Set(entries.filter((e) => !e.dir && !e.link).map((e) => e.data.method))], missing, problem };
}

// ---------------------------------------------------------------- bits and codes

/** Bits from the top of each byte. Past the end they're zeros: `over` says whether any of those were used. */
class Bits {
  constructor(src) {
    this.src = src; // a blobReader
    this.b = new Uint8Array(0);
    this.p = 0;     // in bits
    this.end = false;
  }

  /** Have AHEAD bytes ready, if there are that many. */
  async fill() {
    const at = this.p >> 3;
    if (this.end || this.b.length - at >= AHEAD) return;
    const more = await this.src.read(READ);
    if (more.length < READ) this.end = true;
    const rest = this.b.subarray(Math.min(at, this.b.length));
    const all = new Uint8Array(rest.length + more.length);
    all.set(rest);
    all.set(more, rest.length);
    this.b = all;
    this.p &= 7;
  }

  get over() { return this.p > this.b.length * 8; }

  /** The next 16 bits, without moving on. */
  peek() {
    const i = this.p >> 3, { b } = this;
    return (((b[i] << 16) | (b[i + 1] << 8) | b[i + 2]) >> (8 - (this.p & 7))) & 0xffff;
  }

  bits(n) { // 16 at most
    const v = this.peek() >> (16 - n);
    this.p += n;
    return v;
  }
}

const FAST = 11; // bits looked up at once: longer codes are rare

/** A Huffman code from its lengths (16 bits at most). */
function code(lens, what) {
  const count = new Uint16Array(18), first = new Uint32Array(18), index = new Uint16Array(18);
  for (const l of lens) if (l) count[l]++;
  let at = 0, n = 0;
  for (let l = 1; l <= 16; l++) {
    first[l] = at; // where codes of this length start, as 16-bit numbers
    index[l] = n;
    at += count[l] << (16 - l);
    n += count[l];
  }
  if (at !== 1 << 16) throw corrupt(`${at > 1 << 16 ? 'over-subscribed' : 'incomplete'} ${what} code`);
  const symbols = new Uint16Array(n), next = index.slice();
  const lut = new Uint16Array(1 << FAST);
  for (let s = 0; s < lens.length; s++) {
    const l = lens[s];
    if (!l) continue;
    const i = next[l]++;
    symbols[i] = s;
    if (l <= FAST) {
      const from = (first[l] + ((i - index[l]) << (16 - l))) >> (16 - FAST);
      lut.fill((s << 4) | l, from, from + (1 << (FAST - l)));
    }
  }
  return { lut, symbols, first, index, only: -1 };
}

/** A code of one symbol, which takes no bits. */
const only = (s) => ({ only: s });

function symbol(r, c) {
  if (c.only >= 0) return c.only;
  const v = r.peek();
  const x = c.lut[v >> (16 - FAST)];
  if (x) { r.p += x & 15; return x >> 4; }
  let l = 16;
  while (v < c.first[l]) l--; // the lengths that aren't used start where the next one does
  r.p += l;
  return c.symbols[c.index[l] + ((v - c.first[l]) >> (16 - l))];
}

// ---------------------------------------------------------------- lh4 to lh7

/** Lengths in 3 bits each, 7 and up followed by a 1 for each more. After the first `gap`, 2 bits say how many zeros follow. */
function shortLengths(r, most, countBits, gap, what) {
  const n = r.bits(countBits);
  if (!n) {
    const s = r.bits(countBits);
    if (s >= most) throw corrupt(`${what} code`);
    return only(s);
  }
  if (n > most) throw corrupt(`${what} code`);
  const lens = new Uint8Array(most);
  for (let i = 0; i < n;) {
    let l = r.bits(3);
    if (l === 7) while (r.bits(1)) if (++l > 16) throw corrupt(`${what} code`);
    lens[i++] = l;
    if (i === gap) i += r.bits(2);
  }
  return code(lens, what);
}

const SYMBOLS = 510; // 256 bytes, then match lengths 3 to 256

function mainCode(r, pre) {
  const n = r.bits(9);
  if (!n) {
    const s = r.bits(9);
    if (s >= SYMBOLS) throw corrupt('main code');
    return only(s);
  }
  if (n > SYMBOLS) throw corrupt('main code');
  const lens = new Uint8Array(SYMBOLS);
  for (let i = 0; i < n;) {
    const s = symbol(r, pre);
    if (s > 2) lens[i++] = s - 2;
    else i += s === 0 ? 1 : s === 1 ? 3 + r.bits(4) : 20 + r.bits(9);
    if (i > n) throw corrupt('main code');
  }
  return code(lens, 'main');
}

/** Blocks of up to 64K codes, each with its own Huffman codes. Returns step(out), which decodes one block. */
function staticHuffman(r, [, offsets, countBits]) {
  return (out) => {
    const count = r.bits(16);
    if (!count) throw corrupt('an empty block');
    const main = mainCode(r, shortLengths(r, 19, 5, 3, 'code length'));
    const dist = shortLengths(r, offsets, countBits, -1, 'offset');
    for (let i = 0; i < count && out.left; i++) {
      const s = symbol(r, main);
      if (s < 256) { out.byte(s); continue; }
      const n = symbol(r, dist);
      out.copy(n < 2 ? n + 1 : (1 << (n - 1)) + r.bits(n - 1) + 1, s - 256 + MIN_MATCH);
    }
  };
}

// ---------------------------------------------------------------- lh1

const LEAVES = 314;              // 256 bytes, then match lengths 3 to 60
const NODES = LEAVES * 2 - 1;
const ROOT = NODES - 1;
const MAX_FREQ = 1 << 15;        // the root's count at which all are halved
const LH1_STEP = 1 << 15;        // codes decoded before looking for more input

// The top 6 bits of an offset have a fixed code: how many of them have 3 bits, 4, 5, 6, 7 and 8.
const LH1_OFFSETS = [1, 3, 8, 12, 24, 16].flatMap((n, i) => Array(n).fill(i + 3));

/**
 * LZHUF: one Huffman tree that both sides update after each code. Nodes are
 * kept in order of their counts, so a node whose count goes up swaps places
 * with the last one that had the same. Returns step(out), which decodes some of it.
 */
function adaptiveHuffman(r) {
  const freq = new Uint16Array(NODES + 1);
  const son = new Uint16Array(NODES);             // the first of a node's two children, or NODES + its symbol
  const parent = new Uint16Array(NODES + LEAVES); // of each node, then of each symbol
  for (let i = 0; i < LEAVES; i++) { freq[i] = 1; son[i] = i + NODES; parent[i + NODES] = i; }
  for (let i = 0, j = LEAVES; j <= ROOT; i += 2, j++) {
    freq[j] = freq[i] + freq[i + 1];
    son[j] = i;
    parent[i] = parent[i + 1] = j;
  }
  freq[NODES] = 0xffff; // past the end: stops the search for the last equal count
  const dist = code(LH1_OFFSETS, 'offset');

  function halve() {
    let j = 0;
    for (let i = 0; i < NODES; i++) {
      if (son[i] >= NODES) { freq[j] = (freq[i] + 1) >> 1; son[j++] = son[i]; }
    }
    for (let i = 0; j < NODES; i += 2, j++) {
      const f = freq[i] + freq[i + 1];
      let k = j;
      while (f < freq[k - 1]) k--;
      freq.copyWithin(k + 1, k, j);
      son.copyWithin(k + 1, k, j);
      freq[k] = f;
      son[k] = i;
    }
    for (let i = 0; i < NODES; i++) {
      parent[son[i]] = i;
      if (son[i] < NODES) parent[son[i] + 1] = i;
    }
  }

  function count(s) {
    if (freq[ROOT] === MAX_FREQ) halve();
    for (let n = parent[s + NODES]; ; n = parent[n]) {
      const f = ++freq[n];
      if (f > freq[n + 1]) {
        let to = n + 1;
        while (f > freq[to + 1]) to++;
        freq[n] = freq[to];
        freq[to] = f;
        const a = son[n], b = son[to];
        parent[a] = to;
        if (a < NODES) parent[a + 1] = to;
        son[to] = a;
        parent[b] = n;
        if (b < NODES) parent[b + 1] = n;
        son[n] = b;
        n = to;
      }
      if (n === ROOT) return;
    }
  }

  return (out) => {
    for (let i = 0; i < LH1_STEP && out.left; i++) {
      let n = son[ROOT];
      while (n < NODES) n = son[n + r.bits(1)];
      const s = n - NODES;
      count(s);
      if (s < 256) out.byte(s);
      else {
        const top = symbol(r, dist);
        out.copy(((top << 6) | r.bits(6)) + 1, s - 256 + MIN_MATCH);
      }
    }
  };
}

// ---------------------------------------------------------------- one file

/** Collects the output, behind the window a match can copy from. Full chunks go in `chunks`. */
class Output {
  constructor(window, size) {
    this.window = window;
    this.left = size;
    // Before the start it's all spaces, and a match may refer to them.
    this.b = new Uint8Array(window + OUT).fill(0x20, 0, window);
    this.at = window;
    this.chunks = [];
  }

  byte(x) {
    this.b[this.at++] = x;
    this.left--;
    if (this.at === this.b.length) this.flush();
  }

  copy(distance, length) {
    if (distance > this.window) throw corrupt('a match from before the window');
    let n = Math.min(length, this.left);
    this.left -= n;
    while (n) {
      const { b } = this;
      const stop = Math.min(this.at + n, b.length);
      n -= stop - this.at;
      let { at } = this;
      for (let p = at - distance; at < stop;) b[at++] = b[p++];
      this.at = at;
      if (at === b.length) this.flush();
    }
  }

  flush() {
    if (this.at > this.window) this.chunks.push(this.b.slice(this.window, this.at));
    this.b.copyWithin(0, this.at - this.window, this.at);
    this.at = this.window;
  }
}

/** One file unpacked, as a stream, from its packed bytes (a Blob) and its entry's `data`. Its size and CRC are checked. */
export function lhaData(packed, { method, size, crc }) {
  async function* unpack() {
    const src = blobReader(packed, cutOff);
    if (STORED.includes(method)) {
      if (packed.size !== size) throw corrupt('a stored file has two sizes');
      yield* src.chunks(size);
      return;
    }
    if (!canRead(method)) throw new Error(`${method} compression isn't supported`);
    const r = new Bits(src);
    const out = new Output(1 << (STATIC[method]?.[0] ?? 12), size);
    const step = method === 'lh1' ? adaptiveHuffman(r) : staticHuffman(r, STATIC[method]);
    while (out.left) {
      await r.fill();
      step(out);
      if (r.over) throw corrupt("a file's data ends early");
      if (!out.left) out.flush();
      yield* out.chunks.splice(0);
    }
  }
  async function* checked() {
    let sum = 0;
    for await (const c of unpack()) {
      sum = crc16(c, sum);
      yield c;
    }
    if (sum !== crc) throw new Error('CRC check failed: the data is corrupt');
  }
  return toStream(checked());
}

/** One file (from readLha) as a stream, decoded in a Web Worker when it's big. */
export function openLhaEntry(blob, entry) {
  return offload('lha', blob.slice(entry.offset, entry.offset + entry.packed), entry.data);
}
