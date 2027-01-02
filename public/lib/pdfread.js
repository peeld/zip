// Reading a PDF's structure: its objects, streams and pages. No DOM. Only
// what's stored is read, nothing is drawn or run: lib/pdfimages.js, for one, lists the images with it.
//
//   const doc = await openPdf(blob, { password });
//   for await (const page of doc.pages()) { await doc.get(page.dict.get('Contents')) … }
//
// A PDF is a pile of numbered objects with a table of where each one is at the
// end (`startxref`). An update adds objects and another table, which points back at the
// one before. Since 1.5 the table can be a stream, and objects can be packed
// into streams. When the table is wrong, as in many real files, the file is searched for "12 0 obj" instead.
//
// Values: numbers, booleans, null, arrays, Uint8Array (a string), Name, Map (a
// dictionary, by plain key), Ref, Stream; and Op, a bare word, in page contents.
import { salvage } from './inflate.js';
import { adler32 } from './zlib.js';
import { hasher } from './hash.js';
import { aesCbc } from './rarcrypt.js';

export class Name { constructor(name) { this.name = name; } }
export class Ref { constructor(num, gen) { this.num = num; this.gen = gen; } }
export class Op { constructor(op) { this.op = op; } }
/** `pos`, `len`: where its bytes are in the file, as stored. `lock`: how they're encrypted ({ aes, key }), or null. */
export class Stream { constructor(dict, pos, len, lock) { Object.assign(this, { dict, pos, len, lock }); } }

const MAX_OBJECTS = 8_400_000; // the most the PDF specification expects
const MAX_DEPTH = 200;
const latin1 = (b) => { let s = ''; for (const c of b) s += String.fromCharCode(c); return s; };
const ascii = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0));
const damaged = (what) => new Error(`the PDF is damaged: ${what}`);

/** A name's text, or null for anything else. */
export const nameOf = (v) => (v instanceof Name ? v.name : null);

export function joinBytes(parts) {
  if (parts.length === 1) return parts[0];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

// ------------------------------------------------------------------ syntax

// 1: white space; 2: a delimiter. Anything else is part of a word.
const KIND = new Uint8Array(256);
for (const c of [0, 9, 10, 12, 13, 32]) KIND[c] = 1;
for (const c of '()<>[]{}/%') KIND[c.charCodeAt(0)] = 2;
const hexDigit = (c) => (c >= 48 && c <= 57 ? c - 48 : c >= 65 && c <= 70 ? c - 55 : c >= 97 && c <= 102 ? c - 87 : -1);
const WORDS = { true: true, false: false, null: null };
const END = new Op('');          // no more input
const CLOSE = { 93: new Op(']'), 62: new Op('>>') };

export class Lexer {
  /** `refs`: whether "12 0 R" is a reference (not in page contents). */
  constructor(b, pos = 0, refs = true) { this.b = b; this.pos = pos; this.refs = refs; this.depth = 0; }

  skip() {
    const { b } = this;
    for (;;) {
      const c = b[this.pos];
      if (KIND[c] === 1 && this.pos < b.length) this.pos++;
      else if (c === 37) while (this.pos < b.length && b[this.pos] !== 10 && b[this.pos] !== 13) this.pos++;
      else return;
    }
  }

  /** The next value; END after the last one. */
  value() {
    this.skip();
    const { b } = this;
    if (this.pos >= b.length) return END;
    const c = b[this.pos];
    if (c === 47) return this.name();
    if (c === 40) return this.string();
    if (c === 91) { this.pos++; return this.list(CLOSE[93]); }
    if (c === 60) {
      if (b[this.pos + 1] !== 60) return this.hex();
      this.pos += 2;
      const all = this.list(CLOSE[62]), dict = new Map();
      for (let i = 0; i + 1 < all.length; i += 2) if (all[i] instanceof Name) dict.set(all[i].name, all[i + 1]);
      return dict;
    }
    if (c === 93) { this.pos++; return CLOSE[93]; }
    if (c === 62) { this.pos += b[this.pos + 1] === 62 ? 2 : 1; return CLOSE[62]; }
    if (KIND[c] === 2) { this.pos++; return new Op(String.fromCharCode(c)); }
    const from = this.pos;
    while (this.pos < b.length && !KIND[b[this.pos]]) this.pos++;
    if ((c >= 48 && c <= 57) || c === 45 || c === 43 || c === 46) {
      const n = this.number(from, this.pos);
      if (this.refs && c >= 48 && c <= 57 && Number.isInteger(n)) return this.ref(n);
      return n;
    }
    const word = latin1(b.subarray(from, Math.min(this.pos, from + 128)));
    return Object.hasOwn(WORDS, word) ? WORDS[word] : new Op(word);
  }

  number(from, to) {
    const { b } = this;
    let n = 0, scale = 0, minus = false;
    for (let i = from; i < to; i++) {
      const c = b[i];
      if (c >= 48 && c <= 57) { n = n * 10 + c - 48; if (scale) scale *= 10; }
      else if (c === 46 && !scale) scale = 1;
      else if (c === 45 && i === from) minus = true;
      else if (c === 45 && n) break; // "12-3", from broken writers: 12
    }
    if (scale) n /= scale;
    return minus ? -n : n;
  }

  ref(num) {
    const { b } = this;
    let p = this.pos;
    while (KIND[b[p]] === 1 && p < b.length) p++;
    const from = p;
    while (b[p] >= 48 && b[p] <= 57) p++;
    if (p === from || p - from > 5) return num;
    const to = p;
    while (KIND[b[p]] === 1 && p < b.length) p++;
    if (p === to || b[p] !== 82 || (p + 1 < b.length && !KIND[b[p + 1]])) return num;
    this.pos = p + 1;
    return new Ref(num, this.number(from, to));
  }

  list(close) {
    if (++this.depth > MAX_DEPTH) throw damaged('values nested too deep');
    const out = [];
    for (;;) {
      const v = this.value();
      if (v === END || v === close) break;
      if (v instanceof Op) {
        if (v.op === 'endobj' || v.op === 'stream') { this.pos -= v.op.length; break; } // the closing bracket is missing
        continue;
      }
      out.push(v);
    }
    this.depth--;
    return out;
  }

  name() {
    const { b } = this;
    let s = '';
    for (this.pos++; this.pos < b.length && !KIND[b[this.pos]]; this.pos++) {
      let c = b[this.pos];
      if (c === 35) {
        const h = hexDigit(b[this.pos + 1]), l = hexDigit(b[this.pos + 2]);
        if (h >= 0 && l >= 0) { c = h * 16 + l; this.pos += 2; }
      }
      s += String.fromCharCode(c);
    }
    return new Name(s);
  }

  hex() {
    const out = [];
    let high = -1;
    for (this.pos++; this.pos < this.b.length; this.pos++) {
      const c = this.b[this.pos];
      if (c === 62) { this.pos++; break; }
      const d = hexDigit(c);
      if (d < 0) continue;
      if (high < 0) high = d;
      else { out.push(high * 16 + d); high = -1; }
    }
    if (high >= 0) out.push(high * 16);
    return Uint8Array.from(out);
  }

  string() {
    const { b } = this;
    const out = [];
    let deep = 1;
    for (this.pos++; this.pos < b.length; this.pos++) {
      let c = b[this.pos];
      if (c === 40) deep++;
      else if (c === 41 && --deep === 0) { this.pos++; break; }
      else if (c === 13) { // any line end is one \n
        if (b[this.pos + 1] === 10) this.pos++;
        c = 10;
      } else if (c === 92) {
        c = b[++this.pos];
        if (c === 13 || c === 10) { // a line carried on
          if (c === 13 && b[this.pos + 1] === 10) this.pos++;
          continue;
        }
        if (c >= 48 && c <= 55) {
          let v = c - 48;
          for (let k = 0; k < 2 && b[this.pos + 1] >= 48 && b[this.pos + 1] <= 55; k++) v = v * 8 + b[++this.pos] - 48;
          c = v & 255;
        } else c = { 110: 10, 114: 13, 116: 9, 98: 8, 102: 12 }[c] ?? c;
      }
      out.push(c);
    }
    return Uint8Array.from(out);
  }
}

// ------------------------------------------------------------------ filters

/** Inflated zlib data: { bytes, clean }. Damaged or cut off, what came out before the damage counts, as in every PDF reader.
 * `clean`: nothing is missing. Junk after the data, or a writer that flushed and never ended it (signing software does), is no harm. */
async function unflate(b) {
  const parts = [];
  try {
    const reader = new Blob([b]).stream().pipeThrough(new DecompressionStream('deflate')).getReader();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return { bytes: parts.length ? joinBytes(parts) : new Uint8Array(0), clean: true };
      parts.push(value);
    }
  } catch { /* junk after the data, no proper end, a wrong checksum or real damage: our own decoder tells */ }
  const head = (b[0] & 15) === 8 && ((b[0] << 8) | b[1]) % 31 === 0 ? 2 : 0;
  const { bytes, end } = await salvage(b.subarray(head));
  if (end < 0) return { bytes, clean: false };
  const sum = b.subarray(head + end, head + end + 4);
  const adler = adler32();
  adler.update(bytes);
  return { bytes, clean: sum.length < 4 || new DataView(sum.buffer, sum.byteOffset).getUint32(0) === adler.value() };
}

/** Bytes written to an array that grows. */
class Out {
  constructor(size = 4096) { this.b = new Uint8Array(Math.max(size, 256)); this.n = 0; }
  room(k) {
    if (this.n + k <= this.b.length) return;
    const b = new Uint8Array(Math.max(this.b.length * 2, this.n + k));
    b.set(this.b.subarray(0, this.n));
    this.b = b;
  }
  get bytes() { return this.b.subarray(0, this.n); }
}

/** LZW as PDF has it: codes of 9 to 12 bits, high bits first, widened one code early (`early` 1) or not. */
export function unlzw(src, early = 1) {
  const out = new Out(src.length * 4);
  const start = new Uint32Array(4097), size = new Uint16Array(4097); // where in the output each code's bytes are
  let next = 258, bits = 9, acc = 0, have = 0, prev = -1;
  for (const c of src) {
    acc = ((acc << 8) | c) & 0xffffff;
    have += 8;
    if (have < bits) continue;
    have -= bits;
    const code = (acc >> have) & ((1 << bits) - 1);
    if (code === 257) break;
    if (code === 256) { next = 258; bits = 9; prev = -1; continue; }
    if (code > next || (code === next && prev < 0)) break; // damaged: keep what there is
    const at = out.n;
    if (code < 256) { out.room(1); out.b[out.n++] = code; }
    else {
      // A code not in the table yet is the last one's bytes and its first again, which are just ahead of it here.
      const from = code === next ? start[4096] : start[code], n = code === next ? size[4096] + 1 : size[code];
      out.room(n);
      for (let k = 0; k < n; k++) out.b[out.n++] = out.b[from + k];
    }
    if (prev >= 0 && next < 4096) { start[next] = start[4096]; size[next] = size[4096] + 1; next++; }
    start[4096] = at; // the last code's bytes
    size[4096] = out.n - at;
    prev = code;
    if (next + early >= 1 << bits && bits < 12) bits++;
  }
  return out.bytes;
}

function unascii85(src) {
  const out = new Out(src.length);
  let v = 0, n = 0;
  for (const c of src) {
    if (KIND[c] === 1) continue;
    if (c === 122 && !n) { out.room(4); out.n += 4; continue; }
    if (c < 33 || c > 117) break; // "~>"
    v = v * 85 + c - 33;
    if (++n < 5) continue;
    out.room(4);
    for (let s = 24; s >= 0; s -= 8) out.b[out.n++] = Math.floor(v / 2 ** s) & 255;
    v = n = 0;
  }
  if (n > 1) {
    for (let k = n; k < 5; k++) v = v * 85 + 84;
    out.room(4);
    for (let k = 0; k < n - 1; k++) out.b[out.n++] = Math.floor(v / 2 ** (24 - 8 * k)) & 255;
  }
  return out.bytes;
}

function unrunLength(src) {
  const out = new Out(src.length * 2);
  for (let i = 0; i < src.length;) {
    const n = src[i++];
    if (n === 128) break;
    if (n < 128) { const part = src.subarray(i, i + n + 1); out.room(part.length); out.b.set(part, out.n); out.n += part.length; i += n + 1; }
    else if (i < src.length) { out.room(257 - n); out.b.fill(src[i++], out.n, out.n + 257 - n); out.n += 257 - n; }
  }
  return out.bytes;
}

/** Undo a predictor (`parms`: { Predictor, Colors, BitsPerComponent, Columns } as numbers): PNG's filters, or TIFF's differences. */
function unpredict(b, parms) {
  const { Predictor: kind = 1, Colors: colors = 1, BitsPerComponent: bits = 8, Columns: columns = 1 } = parms;
  if (kind < 2) return b;
  const row = Math.ceil((colors * bits * columns) / 8), bpp = Math.max(1, (colors * bits) >> 3);
  if (!(row > 0 && row < 1 << 28)) throw damaged('a predictor with an odd row size');
  if (kind === 2) {
    const out = b.slice();
    for (let y = 0; y < out.length; y += row) {
      const end = Math.min(y + row, out.length);
      if (bits === 8) for (let i = y + colors; i < end; i++) out[i] += out[i - colors];
      else if (bits === 16) {
        for (let i = y + 2 * colors; i + 1 < end; i += 2) {
          const v = ((out[i] << 8) | out[i + 1]) + ((out[i - 2 * colors] << 8) | out[i - 2 * colors + 1]);
          out[i] = v >> 8;
          out[i + 1] = v;
        }
      } else {
        const last = new Uint8Array(colors), mask = (1 << bits) - 1;
        for (let x = 0; x < columns * colors; x++) {
          const i = y + ((x * bits) >> 3), s = 8 - bits - ((x * bits) & 7);
          if (i >= end) break;
          const v = last[x % colors] = (last[x % colors] + (out[i] >> s)) & mask;
          out[i] = (out[i] & ~(mask << s)) | (v << s);
        }
      }
    }
    return out;
  }
  const rows = Math.ceil(b.length / (row + 1));
  const out = new Uint8Array(rows * row);
  let n = 0;
  for (let y = 0; y < rows; y++) {
    const from = y * (row + 1) + 1, type = b[from - 1], at = y * row, up = at - row;
    const len = Math.min(row, b.length - from);
    for (let i = 0; i < len; i++) {
      const A = i < bpp ? 0 : out[at + i - bpp], B = y ? out[up + i] : 0;
      let add = 0;
      if (type === 1) add = A;
      else if (type === 2) add = B;
      else if (type === 3) add = (A + B) >> 1;
      else if (type === 4) {
        const C = y && i >= bpp ? out[up + i - bpp] : 0;
        const pa = Math.abs(B - C), pb = Math.abs(A - C), pc = Math.abs(A + B - 2 * C);
        add = pa <= pb && pa <= pc ? A : pb <= pc ? B : C;
      }
      out[at + i] = b[from + i] + add;
    }
    n = at + len;
  }
  return out.subarray(0, n);
}

const SHORT = { Fl: 'FlateDecode', LZW: 'LZWDecode', A85: 'ASCII85Decode', AHx: 'ASCIIHexDecode', RL: 'RunLengthDecode', CCF: 'CCITTFaxDecode', DCT: 'DCTDecode' };

/**
 * Undo filters ([{ name, parms }]) up to the first that isn't a plain byte
 * codec: { bytes, rest: the filters left (DCTDecode, JPXDecode, …), clean: whether every deflated part was whole }.
 */
export async function unfilter(bytes, filters) {
  let b = bytes, clean = true;
  for (const [i, { name, parms }] of filters.entries()) {
    if (name === 'FlateDecode') {
      const out = await unflate(b);
      clean &&= out.clean;
      b = unpredict(out.bytes, parms);
    }
    else if (name === 'LZWDecode') b = unpredict(unlzw(b, parms.EarlyChange ?? 1), parms);
    else if (name === 'ASCII85Decode') b = unascii85(b);
    else if (name === 'ASCIIHexDecode') b = new Lexer(joinBytes([ascii('<'), b])).hex();
    else if (name === 'RunLengthDecode') b = unrunLength(b);
    else if (name !== 'Crypt') return { bytes: b, rest: filters.slice(i), clean };
  }
  return { bytes: b, rest: [], clean };
}

// ------------------------------------------------------------------ encryption

const PAD = Uint8Array.from('28BF4E5E4E758A4164004E56FFFA01082E2E00B6D0683E802F0CA9FE6453697A'.match(/../g), (h) => parseInt(h, 16));
const md5 = (...parts) => { const h = hasher('md5'); for (const p of parts) h.update(p); return h.digest(); };
const same = (a, b, n) => { for (let i = 0; i < n; i++) if (a[i] !== b[i]) return false; return true; };

function rc4(key, data) {
  const s = Uint8Array.from({ length: 256 }, (_, i) => i);
  for (let i = 0, j = 0; i < 256; i++) { j = (j + s[i] + key[i % key.length]) & 255; [s[i], s[j]] = [s[j], s[i]]; }
  const out = new Uint8Array(data.length);
  for (let k = 0, i = 0, j = 0; k < data.length; k++) {
    i = (i + 1) & 255;
    const a = s[i];
    j = (j + a) & 255;
    const c = s[j];
    s[i] = c;
    s[j] = a;
    out[k] = data[k] ^ s[(a + c) & 255];
  }
  return out;
}

/** Decrypt a string or a stream's bytes. AES data starts with its IV and ends with padding. */
export function unlock(b, lock) {
  if (!lock) return b;
  if (!lock.aes) return rc4(lock.key, b);
  const n = (b.length - 16) & ~15;
  if (n <= 0) return new Uint8Array(0);
  const out = aesCbc(lock.key, b.slice(0, 16))(b.subarray(16, 16 + n));
  const pad = out[out.length - 1];
  return pad >= 1 && pad <= 16 ? out.subarray(0, out.length - pad) : out;
}

/** The hash of a password in PDF 2.0 (revision 6), and in Adobe's first try at AES-256 (5: just SHA-256). */
async function hash6(password, salt, user, revision) {
  const digest = async (algo, b) => new Uint8Array(await crypto.subtle.digest(algo, b));
  let k = await digest('SHA-256', joinBytes([password, salt, user]));
  if (revision < 6) return k;
  for (let i = 0, last = 0; i < 64 || last > i - 32; i++) {
    const one = joinBytes([password, k, user]);
    const all = new Uint8Array(one.length * 64);
    for (let j = 0; j < 64; j++) all.set(one, j * one.length);
    const key = await crypto.subtle.importKey('raw', k.subarray(0, 16), 'AES-CBC', false, ['encrypt']);
    const e = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-CBC', iv: k.subarray(16, 32) }, key, all)).subarray(0, all.length); // without its padding
    k = await digest(['SHA-256', 'SHA-384', 'SHA-512'][e.subarray(0, 16).reduce((a, b) => a + b, 0) % 3], e);
    last = e[e.length - 1];
  }
  return k.subarray(0, 32);
}

/** The file's key from the password, as the reader's or the owner's; null if it's neither. `d`: numbers and strings of the Encrypt dictionary. */
async function fileKey(d, id, password) {
  const { R, O, U, P, bytes: n } = d;
  if (R >= 5) {
    const pw = new TextEncoder().encode(password.normalize('NFKC')).subarray(0, 127);
    for (const [from, sealed, user] of [[U, d.UE, new Uint8Array(0)], [O, d.OE, U.subarray(0, 48)]]) {
      if (!same(await hash6(pw, from.subarray(32, 40), user, R), from, 32)) continue;
      return aesCbc(await hash6(pw, from.subarray(40, 48), user, R), new Uint8Array(16))(sealed.slice(0, 32));
    }
    return null;
  }
  const padded = (b) => joinBytes([b, PAD]).subarray(0, 32);
  const stretch = (b) => { let k = b; if (R >= 3) for (let i = 0; i < 50; i++) k = md5(k.subarray(0, n)); return k.subarray(0, n); };
  const turned = (key, i) => key.map((x) => x ^ i);
  const asUser = (pw) => {
    const key = stretch(md5(padded(pw), O.subarray(0, 32), Uint8Array.of(P, P >> 8, P >> 16, P >> 24), id,
      R >= 4 && !d.metadata ? new Uint8Array(4).fill(255) : new Uint8Array(0)));
    let u = R >= 3 ? md5(PAD, id) : PAD;
    for (let i = 0; i < (R >= 3 ? 20 : 1); i++) u = rc4(turned(key, i), u);
    return same(u, U, R >= 3 ? 16 : 32) ? key : null;
  };
  const pw = Uint8Array.from(password, (c) => c.charCodeAt(0) & 255);
  const user = asUser(pw);
  if (user) return user;
  const owner = stretch(md5(padded(pw)));
  let inner = O.subarray(0, 32);
  for (let i = R >= 3 ? 19 : 0; i >= 0; i--) inner = rc4(turned(owner, i), inner);
  return asUser(inner);
}

const passwordError = (message, kind) => Object.assign(new Error(message), { password: kind });

// ------------------------------------------------------------------ the document

/**
 * Open a PDF: { version, encrypted, get(value), data(stream), raw(stream), filters(dict), top(key), count(), pages() }.
 * Encrypted ones open without a password when only the owner has one (no printing, say); others
 * throw an error with `password` set ('needed' or 'wrong').
 */
export async function openPdf(blob, { password = '' } = {}) {
  if (!blob.size) throw new Error('empty file');
  let b = new Uint8Array(await blob.arrayBuffer());
  const head = latin1(b.subarray(0, 1024)).indexOf('%PDF-');
  if (head < 0) throw new Error('not a PDF');
  b = b.subarray(head); // positions count from here, in files with something in front

  let table = new Map();    // number -> [position] or [in this object stream, at this place in it]
  let trailer = new Map();
  let crypt = null;         // { V, stream, string } once the key is known
  let searched = false;
  const cache = new Map();
  const packed = new Map(); // object streams: number -> { bytes, at: Map(number -> position) }

  const lockFor = (kind, num, gen) => {
    if (!crypt || !kind) return null;
    if (crypt.V >= 5) return { aes: true, key: crypt.key };
    const salt = kind === 'aes' ? ascii('sAlT') : new Uint8Array(0);
    return { aes: kind === 'aes', key: md5(crypt.key, Uint8Array.of(num, num >> 8, num >> 16, gen, gen >> 8), salt).subarray(0, Math.min(16, crypt.key.length + 5)) };
  };
  const openStrings = (v, lock) => {
    if (v instanceof Uint8Array) return unlock(v, lock);
    if (Array.isArray(v)) return v.map((x) => openStrings(x, lock));
    if (v instanceof Map) for (const [k, x] of v) v.set(k, openStrings(x, lock));
    return v;
  };

  /** The object at a position: { num, gen, value }, or null if there isn't one. */
  async function objectAt(pos) {
    const lex = new Lexer(b, pos);
    lex.refs = false;
    const num = lex.value(), gen = lex.value(), obj = lex.value();
    if (!Number.isInteger(num) || !Number.isInteger(gen) || obj?.op !== 'obj') return null;
    lex.refs = true;
    let value = lex.value();
    if (value instanceof Op) return { num, gen, value: null }; // "endobj": an empty object
    if (crypt) value = openStrings(value, lockFor(crypt.string, num, gen));
    if (!(value instanceof Map)) return { num, gen, value };
    lex.skip();
    if (latin1(b.subarray(lex.pos, lex.pos + 6)) !== 'stream') return { num, gen, value };
    let from = lex.pos + 6;
    if (b[from] === 13) from++;
    if (b[from] === 10) from++;
    const said = await get(value.get('Length'));
    let len = said;
    const ends = (at) => { const l = new Lexer(b, at); l.skip(); return latin1(b.subarray(l.pos, l.pos + 9)) === 'endstream'; };
    if (!(Number.isInteger(said) && said >= 0 && from + said <= b.length && ends(from + said))) {
      const end = find(b, ascii('endstream'), from);
      len = end < 0 ? b.length - from : end - from;
      if (end >= 0) for (const c of [10, 13]) if (len && b[from + len - 1] === c) len--; // the line end before it isn't data
    }
    const plain = nameOf(value.get('Type')) === 'XRef' || (await filters(value)).some((f) => f.name === 'Crypt' && (f.parms.Name ?? 'Identity') === 'Identity');
    return { num, gen, value: new Stream(value, head + from, len, plain ? null : lockFor(crypt?.stream, num, gen)) };
  }

  /** What a value refers to: itself, unless it's a Ref. Missing objects are null, as the specification says. */
  async function get(v) {
    for (let hops = 0; v instanceof Ref && hops < 32; hops++) v = await load(v.num);
    return v instanceof Ref || v === undefined ? null : v;
  }

  async function load(num) {
    if (cache.has(num)) return cache.get(num);
    const place = table.get(num);
    if (!place) return null;
    cache.set(num, null); // a stream whose length is itself
    let value = null;
    if (place.length === 2) value = await fromPack(num, place[0]);
    else {
      const o = await objectAt(place[0]);
      if (o?.num === num) value = o.value;
      else if (!searched) { await search(); return load(num); }
    }
    cache.set(num, value);
    return value;
  }

  async function fromPack(num, pack) {
    let p = packed.get(pack);
    if (!p) {
      if (table.get(pack)?.length !== 1) return null; // one inside another isn't allowed
      const s = await load(pack);
      if (!(s instanceof Stream)) return null;
      p = { bytes: (await data(s)).bytes, at: new Map() };
      const lex = new Lexer(p.bytes, 0, false);
      const first = await get(s.dict.get('First')), n = await get(s.dict.get('N'));
      for (let i = 0; i < n && i < MAX_OBJECTS; i++) {
        const id = lex.value(), at = lex.value();
        if (typeof id !== 'number' || typeof at !== 'number') break;
        p.at.set(id, first + at);
      }
      packed.set(pack, p);
    }
    if (!p.at.has(num)) return null;
    const v = new Lexer(p.bytes, p.at.get(num)).value();
    return v instanceof Op ? null : v;
  }

  /** A stream's filters: [{ name, parms }], with the parameters' numbers, booleans, names (as text) and streams. */
  async function filters(dict) {
    const list = async (v) => { const x = await get(v); return Array.isArray(x) ? x : x == null ? [] : [x]; };
    const names = await list(dict.get('Filter') ?? dict.get('F')), parms = await list(dict.get('DecodeParms') ?? dict.get('DP'));
    const out = [];
    for (const [i, n] of names.entries()) {
      const name = nameOf(await get(n));
      const p = await get(parms[i]), plain = {};
      if (p instanceof Map) for (const [k, v] of p) { const x = await get(v); plain[k] = x instanceof Name ? x.name : x; }
      if (name) out.push({ name: SHORT[name] || name, parms: plain });
    }
    return out;
  }

  const stored = (s) => b.subarray(s.pos - head, s.pos - head + s.len);
  /** A stream's bytes: { bytes, rest }, as unfilter gives them. */
  async function data(s) { return unfilter(unlock(stored(s), s.lock), await filters(s.dict)); }

  // ---------------- the table

  async function readTables() {
    const tail = latin1(b.subarray(Math.max(0, b.length - 2048)));
    const at = tail.lastIndexOf('startxref');
    if (at < 0) throw damaged('no startxref');
    let next = [new Lexer(ascii(tail.slice(at + 9)), 0, false).value()];
    const seen = new Set();
    while (next.length) {
      const pos = next.shift();
      if (!Number.isInteger(pos) || pos < 0 || pos >= b.length) throw damaged('a table of objects is missing');
      if (seen.has(pos)) continue;
      seen.add(pos);
      const lex = new Lexer(b, pos, false);
      const first = lex.value();
      const t = first?.op === 'xref' ? oldTable(lex) : await streamTable(pos);
      for (const [k, v] of t) if (!trailer.has(k)) trailer.set(k, v); // the newest comes first
      next = [t.get('XRefStm'), t.get('Prev'), ...next].filter((x) => typeof x === 'number');
    }
  }

  const add = (num, place) => {
    if (table.has(num)) return;
    if (table.size >= MAX_OBJECTS) throw damaged('too many objects');
    table.set(num, place);
  };

  function oldTable(lex) {
    for (;;) {
      const first = lex.value();
      if (first?.op === 'trailer') break;
      const n = lex.value();
      if (!Number.isInteger(first) || !Number.isInteger(n)) throw damaged('its table of objects can\'t be read');
      for (let i = 0; i < n; i++) {
        const pos = lex.value(), gen = lex.value(), kind = lex.value();
        if (typeof pos !== 'number' || typeof gen !== 'number' || (kind?.op !== 'n' && kind?.op !== 'f')) throw damaged('its table of objects can\'t be read');
        if (kind.op === 'n') { if (pos) add(first + i, [pos]); } else add(first + i, null);
      }
    }
    lex.refs = true;
    const t = lex.value();
    if (!(t instanceof Map)) throw damaged('no trailer');
    return t;
  }

  async function streamTable(pos) {
    const s = (await objectAt(pos))?.value;
    if (!(s instanceof Stream) || nameOf(s.dict.get('Type')) !== 'XRef') throw damaged('its table of objects isn\'t where it says');
    const { bytes, clean } = await data(s);
    if (!clean) throw damaged('its table of objects'); // what came out could be wrong already
    const W = s.dict.get('W'), index = s.dict.get('Index') || [0, s.dict.get('Size')];
    if (!Array.isArray(W) || W.length < 3 || !W.every((w) => w >= 0 && w <= 8)) throw damaged('its table of objects can\'t be read');
    let o = 0;
    const field = (w, other) => { let v = w ? 0 : other; for (let i = 0; i < w; i++) v = v * 256 + bytes[o++]; return v; };
    for (let i = 0; i + 1 < index.length; i += 2) {
      for (let k = 0; k < index[i + 1]; k++) {
        if (o + W[0] + W[1] + W[2] > bytes.length) throw damaged('its table of objects is cut short');
        const type = field(W[0], 1), x = field(W[1], 0), y = field(W[2], 0);
        add(index[i] + k, type === 1 ? [x] : type === 2 ? [x, y] : null);
      }
    }
    return s.dict;
  }

  /** The table made anew, by looking for every "12 0 obj" in the file. The last of each number counts. */
  async function search() {
    searched = true;
    cache.clear();
    packed.clear();
    const found = new Map(), old = trailer;
    trailer = new Map();
    const word = ascii('obj');
    for (let at = find(b, word, 0); at >= 0; at = find(b, word, at + 3)) {
      let p = at - 1;
      const back = (ok) => { const from = p; while (p >= 0 && ok(b[p])) p--; return from - p; };
      const digit = (c) => c >= 48 && c <= 57, white = (c) => KIND[c] === 1;
      back(white);
      if (!back(digit) || !back(white)) continue; // "endobj" stops here
      const end = p + 1;
      if (!back(digit) || end - p > 11) continue;
      found.set(new Lexer(b).number(p + 1, end), [p + 1]);
    }
    table = found;
    for (let at = find(b, ascii('trailer'), 0); at >= 0; at = find(b, ascii('trailer'), at + 7)) {
      const t = new Lexer(b, at + 7).value();
      if (t instanceof Map) for (const [k, v] of t) trailer.set(k, v);
    }
    // What's packed in object streams, and the trailers and catalogs that aren't in the old form.
    const packs = [];
    for (const [num, [pos]] of [...found]) {
      const lex = new Lexer(b, pos);
      lex.refs = false; lex.value(); lex.value(); lex.value();
      lex.refs = true;
      lex.skip();
      if (b[lex.pos] !== 60) continue;
      const d = lex.value();
      const type = d instanceof Map && nameOf(d.get('Type'));
      if (type === 'XRef') { for (const k of ['Root', 'Encrypt', 'ID', 'Info']) if (d.has(k)) trailer.set(k, d.get(k)); }
      else if (type === 'ObjStm') packs.push(num);
      else if (type === 'Catalog' && !trailer.has('Root')) trailer.set('Root', new Ref(num, 0));
    }
    for (const [k, v] of old) if (!trailer.has(k)) trailer.set(k, v);
    if (!crypt) await unseal();
    for (const num of packs) {
      await fromPack(-1, num);
      for (const id of packed.get(num)?.at.keys() || []) if (!found.has(id)) table.set(id, [num, 0]);
    }
    if (!trailer.has('Root')) {
      for (const num of table.keys()) {
        const v = await load(num);
        if (v instanceof Map && nameOf(v.get('Type')) === 'Catalog') trailer.set('Root', new Ref(num, 0));
      }
    }
  }

  // ---------------- encryption

  async function unseal() {
    const e = await get(trailer.get('Encrypt'));
    if (!(e instanceof Map)) return;
    const raw = async (k) => { const v = await get(e.get(k)); return v instanceof Name ? v.name : v; };
    const V = await raw('V') ?? 0, R = await raw('R');
    const filter = await raw('Filter');
    if (filter !== 'Standard') throw new Error(`encrypted with something other than a password (${filter})`);
    if (![1, 2, 4, 5].includes(V) || ![2, 3, 4, 5, 6].includes(R)) throw new Error(`encrypted in a way that isn't read (version ${V}.${R})`);
    let kinds = { stream: 'rc4', string: 'rc4' };
    let bytes = V === 1 ? 5 : Math.min(16, Math.max(5, (await raw('Length') ?? 40) >> 3));
    if (V >= 4) {
      const all = await get(e.get('CF'));
      const kind = async (name) => {
        if ((name ?? 'Identity') === 'Identity') return null;
        const method = nameOf(await get((await get(all?.get?.(name)))?.get?.('CFM')));
        if (method === 'None') return null;
        if (!['V2', 'AESV2', 'AESV3'].includes(method)) throw new Error(`encrypted in a way that isn't read (${method})`);
        return method === 'V2' ? 'rc4' : 'aes';
      };
      kinds = { stream: await kind(await raw('StmF')), string: await kind(await raw('StrF')) };
      bytes = V === 4 ? 16 : 32;
    }
    const d = { R, P: await raw('P') | 0, O: await raw('O'), U: await raw('U'), OE: await raw('OE'), UE: await raw('UE'), metadata: await raw('EncryptMetadata') !== false, bytes };
    const need = R >= 5 ? [[d.O, 48], [d.U, 48], [d.OE, 32], [d.UE, 32]] : [[d.O, 32], [d.U, 32]];
    if (!need.every(([x, n]) => x instanceof Uint8Array && x.length >= n)) throw damaged('its encryption settings');
    const ids = await get(trailer.get('ID'));
    const id = Array.isArray(ids) ? await get(ids[0]) : null;
    const withId = id instanceof Uint8Array ? id : new Uint8Array(0);
    const key = await fileKey(d, withId, '') || (password && await fileKey(d, withId, password));
    if (!key) throw password ? passwordError('wrong password', 'wrong') : passwordError('the PDF is encrypted: type the password', 'needed');
    crypt = { V, key, ...kinds };
    cache.clear();
    packed.clear();
  }

  // ---------------- pages

  async function tree() {
    const root = await get(trailer.get('Root'));
    const top = root instanceof Map ? await get(root.get('Pages')) : null;
    return top instanceof Map ? { root, top } : null;
  }

  async function* pages() {
    const t = await tree();
    const seen = new Set();
    async function* walk(ref, above, depth) { // above: what the page takes from the tree when it doesn't say itself
      if (ref instanceof Ref) {
        if (seen.has(ref.num)) return;
        seen.add(ref.num);
      }
      const node = await get(ref);
      if (!(node instanceof Map) || depth > MAX_DEPTH) return;
      const own = new Map(above);
      for (const k of ['Resources', 'MediaBox', 'CropBox', 'Rotate']) if (node.has(k)) own.set(k, node.get(k));
      const kids = await get(node.get('Kids'));
      if (Array.isArray(kids) && nameOf(node.get('Type')) !== 'Page') {
        for (const k of kids) yield* walk(k, own, depth + 1);
      } else yield { dict: node, resources: own.get('Resources') ?? null, num: ref instanceof Ref ? ref.num : null, inherited: own };
    }
    if (t) yield* walk(t.root.get('Pages'), new Map(), 0);
  }

  try {
    await readTables();
    await unseal();
    if (!(await tree())) throw damaged('no pages');
  } catch (e) {
    if (e.password || searched) throw e;
    if (/^encrypted/.test(e.message)) throw e;
    if (!searched) await search();
  }
  if (!(await tree())) throw damaged('no pages were found in it');
  const { root, top } = await tree();
  const newer = nameOf(await get(root.get('Version')));
  const version = newer && /^\d\.\d$/.test(newer) ? newer : /^%PDF-(\d\.\d)/.exec(latin1(b.subarray(0, 8)))?.[1] || '?';
  return {
    version,
    encrypted: !!crypt,
    get,
    data,
    filters,
    pages,
    /** A dictionary the trailer points at ('Root', 'Info'), or an empty one. */
    async top(key) { const v = await get(trailer.get(key)); return v instanceof Map ? v : new Map(); },
    /** A stream's bytes with only the encryption undone, its filters still on: a slice of the file if it has none. */
    raw: (s) => (s.lock ? unlock(stored(s), s.lock) : blob.slice(s.pos, s.pos + s.len)),
    /** How many pages it says it has. */
    count: async () => { const n = await get(top.get('Count')); return Number.isInteger(n) && n >= 0 ? n : null; },
  };
}

/** Where `word` is in b, from `at` on, or -1. */
function find(b, word, at) {
  for (let i = b.indexOf(word[0], at); i >= 0; i = b.indexOf(word[0], i + 1)) {
    let k = 1;
    while (k < word.length && b[i + k] === word[k]) k++;
    if (k === word.length) return i;
  }
  return -1;
}
