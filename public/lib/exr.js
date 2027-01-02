// OpenEXR images (.exr), read only: the pictures renderers and film tools
// write, as floats in linear light. A file holds any number of named channels
// (R, G, B, A, Z, diffuse.R, …) in rows or tiles, and may be several files in
// one ("parts"). No DOM: pixels in, RGBA out. See docs/ref/formats.md, "OpenEXR".
//
//   const t = await exrInfo(blob);               // { images: [{ name, width, height, stored, error, … }], meta, … }
//   const img = await readExr(blob, check, k);   // image k: { width, height, pixels (RGBA) }
//
// An image here is a group of channels that make a picture: a layer's R, G, B
// and A, its X, Y and Z, or one channel alone, as grey. The likeliest to be *the* picture is first.
//
// Read: no compression, RLE, ZIP (1 or 16 rows at a time), PXR24, PIZ (lib/piz.js),
// B44 and B44A (lib/b44.js), and DWAA and DWAB (lib/dwa.js). HTJ2K is refused by name.

import { halfTable } from './half.js';

const le32 = (b, i) => (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0;

/** The most images listed, and the most header read: a damaged file can claim anything. */
const MAX_IMAGES = 10000;
const MAX_HEADER = 64 << 20;

const COMPRESSIONS = ['uncompressed', 'RLE', 'ZIP (single rows)', 'ZIP', 'PIZ', 'PXR24', 'B44', 'B44A', 'DWAA', 'DWAB', 'HTJ2K', 'HTJ2K'];
const ROWS = [1, 1, 1, 16, 32, 16, 32, 32, 32, 256]; // rows in a block, for the ones read
const RLE = 1, PIZ = 4, PXR24 = 5, B44 = 6, B44A = 7, DWAA = 8; // and DWAB, 9
const UINT = 0, HALF = 1, FLOAT = 2; // pixel types

const damaged = (what) => new Error(`can't decode this image: damaged OpenEXR file (${what})`);

// ------------------------------------------------------------------ header

/** Thrown when the header goes past the bytes read so far. */
const SHORT = Symbol('short');

/** The headers in `b`: { parts: [{ attribute: { type, at, size } }], multi, end }. Throws SHORT if they aren't all there. */
function parseHeaders(b) {
  const flags = le32(b, 4);
  const multi = !!(flags & 0x1000);
  let i = 8;
  const text = () => {
    const end = b.indexOf(0, i);
    if (end < 0) throw SHORT;
    if (end - i > 255) throw damaged('a name in its header is too long');
    const s = new TextDecoder().decode(b.subarray(i, end));
    i = end + 1;
    return s;
  };
  const parts = [];
  for (;;) {
    const attrs = new Map();
    for (let name = text(); name; name = text()) {
      const type = text();
      if (i + 4 > b.length) throw SHORT;
      const size = le32(b, i);
      if (size > MAX_HEADER) throw damaged(`its header says "${name}" is ${size} bytes`);
      i += 4;
      if (i + size > b.length) throw SHORT;
      attrs.set(name, { type, at: i, size });
      i += size;
    }
    if (multi && !attrs.size) break; // an empty header ends the list
    parts.push(attrs);
    if (!multi) break;
  }
  return { parts, multi, tiled: !!(flags & 0x200), end: i };
}

async function readHeaders(blob) {
  for (let n = 1 << 18; ; n *= 4) {
    const b = new Uint8Array(await blob.slice(0, n).arrayBuffer());
    if (b.length < 8 || le32(b, 0) !== 0x01312f76) throw new Error("can't decode this image: not an OpenEXR file");
    if (b[4] > 2) throw new Error(`can't decode this image: OpenEXR version ${b[4]} isn't read`);
    try {
      return { b, ...parseHeaders(b) };
    } catch (e) {
      if (e !== SHORT) throw e;
      if (b.length >= blob.size) throw new Error("can't decode this image: the file is cut off in its header");
      if (n >= MAX_HEADER) throw damaged('its header is too long');
    }
  }
}

/** A chlist: [{ name, type, bytes, xs, ys, linear }], in the order they're stored. `linear` only matters to B44 and DWA: see lib/b44.js. */
function channelList(b, { at, size }) {
  const out = [], end = at + size;
  for (let i = at; i < end && b[i];) {
    const stop = b.indexOf(0, i);
    if (stop < 0 || stop + 17 > end) throw damaged('its channel list');
    const type = le32(b, stop + 1), xs = le32(b, stop + 9), ys = le32(b, stop + 13);
    if (type > 2 || !xs || !ys || xs > 16 || ys > 16) throw damaged('its channel list');
    out.push({ name: new TextDecoder().decode(b.subarray(i, stop)), type, bytes: type === HALF ? 2 : 4, xs, ys, linear: b[stop + 5] !== 0 });
    i = stop + 17;
  }
  return out;
}

/** A box2i as { x, y, w, h }. */
function box(b, a) {
  const [x0, y0, x1, y1] = [0, 4, 8, 12].map((k) => le32(b, a.at + k) | 0);
  return { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

const BT709 = [0.64, 0.33, 0.3, 0.6, 0.15, 0.06, 0.3127, 0.329];

/** What one part's header says, and why it can't be read (`error`), if it can't. */
function readPart(b, attrs, { multi, tiled }) {
  const need = (name, size) => {
    const a = attrs.get(name);
    if (!a || a.size < size) throw damaged(`its header has no ${name}`);
    return a;
  };
  const text = (name) => (attrs.has(name) ? new TextDecoder().decode(b.subarray(attrs.get(name).at, attrs.get(name).at + attrs.get(name).size)) : '');
  const data = box(b, need('dataWindow', 16)), view = box(b, need('displayWindow', 16));
  const type = text('type');
  const compression = b[need('compression', 1).at];
  const p = {
    name: text('name'), channels: channelList(b, need('channels', 1)), compression, data,
    view: view.w > 0 && view.h > 0 ? view : data, tile: null, levels: false, error: null, blocks: 0, chunks: 0,
  };
  const count = attrs.get('chunkCount');
  if (count) p.chunks = le32(b, count.at);
  else if (multi) throw damaged('its header has no chunkCount');
  const primaries = attrs.get('chromaticities');
  if (primaries?.size >= 32) {
    const v = new DataView(b.buffer, b.byteOffset + primaries.at, 32);
    p.primaries = BT709.some((want, k) => Math.abs(v.getFloat32(4 * k, true) - want) > 0.002);
  }
  if (data.w <= 0 || data.h <= 0) p.error = `it says it's ${data.w} × ${data.h}`;
  else if (/^deep/.test(type)) p.error = "deep data (many samples a pixel) isn't read";
  else if (compression >= ROWS.length) p.error = `${COMPRESSIONS[compression] || `its (number ${compression})`} compression isn't read`;
  else if (type ? type === 'tiledimage' : tiled) {
    const a = need('tiles', 9);
    p.tile = { w: le32(b, a.at), h: le32(b, a.at + 4) };
    p.levels = !!(b[a.at + 8] & 15);
    if (!p.tile.w || !p.tile.h) p.error = 'its tiles have no size';
    else if (p.channels.some((c) => c.xs > 1 || c.ys > 1)) p.error = 'channels of fewer pixels in tiles';
    else p.blocks = Math.ceil(data.w / p.tile.w) * Math.ceil(data.h / p.tile.h);
  } else p.blocks = Math.ceil(data.h / ROWS[compression]);
  return p;
}

// ------------------------------------------------------------------ channels to pictures

/** A name that says it's the whole picture: what Blender and other renderers call it. */
const WHOLE = /(^|\.)(combined|beauty|rgba?)$/i;

/**
 * The pictures a part's channels make. A channel's layer is its name up to the
 * last dot. In a layer: R, G, B; or X, Y, Z (a normal, a position); or U, V;
 * or Y alone or with RY and BY (brightness and colour); with A if it's there.
 * Any other channel is a picture of its own, in grey.
 */
function pictures(part) {
  const layers = new Map();
  for (const c of part.channels) {
    const dot = c.name.lastIndexOf('.');
    const layer = c.name.slice(0, Math.max(0, dot));
    if (!layers.has(layer)) layers.set(layer, new Map());
    const short = c.name.slice(dot + 1), set = layers.get(layer);
    set.set(set.has(short.toUpperCase()) ? c.name : short.toUpperCase(), c);
  }
  const out = [];
  for (const [layer, set] of layers) {
    const take = (names) => names.map((n) => { const c = set.get(n); set.delete(n); return c; });
    const has = (...names) => names.filter((n) => set.has(n)).length;
    let kind = '', colour = null, label = '';
    if (has('R', 'G', 'B') > 1) { kind = 'rgb'; label = 'RGB'; colour = take(['R', 'G', 'B']); }
    else if (has('X', 'Y') === 2) { kind = 'rgb'; label = has('Z') ? 'XYZ' : 'XY'; colour = take(['X', 'Y', 'Z']); }
    else if (has('U', 'V') === 2) { kind = 'rgb'; label = 'UV'; colour = take(['U', 'V']); }
    else if (has('Y', 'RY', 'BY') === 3) { kind = 'luma'; label = 'luma and chroma'; colour = take(['Y', 'RY', 'BY']); }
    else if (has('Y')) { kind = 'grey'; label = 'grey'; colour = take(['Y']); }
    if (colour) {
      const [alpha] = take(['A']);
      const whole = /^(RGB|luma|grey)/.test(label);
      out.push({ layer, kind, colour, alpha, label: alpha ? (label === 'RGB' ? 'RGBA' : `${label} and alpha`) : label, rank: whole ? (!layer ? 0 : WHOLE.test(layer) ? 1 : 2) : 3 });
    }
    for (const c of set.values()) out.push({ layer: c.name, kind: 'grey', colour: [c], label: 'one channel', rank: 4 });
  }
  return out;
}

/**
 * What the file holds, without decoding it:
 *   { images: [{ name, width, height, alpha, depth, compression, stored ('RGBA float, 16-bit, ZIP'), note,
 *       error (why it can't be read, or null), missing (the share of its blocks that aren't in the file) }],
 *     levels (it has smaller copies too), meta }
 * in order of how likely each is to be *the* picture. Throws if it isn't an EXR.
 */
export async function exrInfo(blob) {
  const { b, parts: headers, multi, tiled, end } = await readHeaders(blob);
  const parts = headers.map((h) => readPart(b, h, { multi, tiled }));
  let at = end;
  for (const p of parts) {
    p.table = at;
    at += 8 * (p.chunks || p.blocks);
    p.missing = p.error ? 0 : await missing(blob, p, multi);
  }
  const images = [], seen = new Map();
  parts.forEach((part, index) => {
    for (const c of pictures(part)) {
      if (images.length >= MAX_IMAGES) return;
      const { view, data } = part;
      const used = [...c.colour, c.alpha].filter(Boolean);
      const depth = Math.max(...used.map((u) => u.bytes * 8));
      const whole = part.name && c.layer.startsWith(part.name);
      let name = [!whole && part.name, c.layer].filter(Boolean).join('.').replace(/[\\/:*?"<>|\0-\x1f]/g, '_') || 'image';
      const again = (seen.get(name) || 0) + 1;
      seen.set(name, again);
      if (again > 1) name += ` (${again})`;
      const same = ['x', 'y', 'w', 'h'].every((k) => view[k] === data[k]);
      images.push({
        ...c, part, index, name, width: view.w, height: view.h, alpha: !!c.alpha, a: c.alpha, depth, primaries: part.primaries,
        compression: COMPRESSIONS[part.compression] || '',
        stored: `${c.label} ${used.every((u) => u.type === UINT) ? 'whole numbers' : 'float'}, ${depth}-bit, ${COMPRESSIONS[part.compression] || 'unknown compression'}`,
        overscan: data.x < view.x || data.y < view.y || data.x + data.w > view.x + view.w || data.y + data.h > view.y + view.h,
        note: [!same && `stored area ${data.w} × ${data.h} at ${data.x - view.x},${data.y - view.y}`, part.missing && 'cut off'].filter(Boolean).join(', '),
        error: part.error, missing: part.missing,
        rank: c.rank === 2 && WHOLE.test(part.name) ? 1 : c.rank,
      });
    }
  });
  images.sort((p, q) => !!p.error - !!q.error || p.rank - q.rank); // stable: otherwise as stored
  return { images, multi, levels: parts.some((p) => p.levels), meta: metadata(b, headers) };
}

/** The offsets of a part's blocks (at full size), as many as the file has. */
async function offsets(blob, part) {
  const t = new DataView(await blob.slice(part.table, part.table + 8 * part.blocks).arrayBuffer());
  return Float64Array.from({ length: t.byteLength >> 3 }, (_, k) => t.getUint32(8 * k, true) + t.getUint32(8 * k + 4, true) * 2 ** 32);
}

/** The share (0-1) of a part's blocks that aren't there: a cut-off file, or a render that was stopped (their offset is 0). */
async function missing(blob, part, multi) {
  const at = await offsets(blob, part);
  let there = 0, last = 0;
  for (const o of at) if (o && o < blob.size) { there++; last = Math.max(last, o); }
  if (last) {
    const head = (multi ? 4 : 0) + (part.tile ? 20 : 8);
    const h = new Uint8Array(await blob.slice(last, last + head).arrayBuffer());
    if (h.length < head || last + head + le32(h, head - 4) > blob.size) there--;
  }
  return 1 - there / part.blocks;
}

function metadata(b, headers) {
  const meta = new Set();
  for (const h of headers) {
    if (h.has('latitude') && h.has('longitude')) meta.add('GPS location');
    for (const [name, { type, size }] of h) {
      if (type !== 'string' || !size || name === 'name' || name === 'type' || name === 'view') continue;
      meta.add(name === 'xmp' ? 'XMP' : 'text');
    }
  }
  return [...meta];
}

// ------------------------------------------------------------------ blocks

/** read(at, n): bytes of the blob, fetched 4 MB at a time, since blocks are small and mostly follow each other. */
function reader(blob) {
  const STEP = 4 << 20;
  let from = 0, buf = new Uint8Array();
  return async (at, n) => {
    if (at < from || at + n > from + buf.length) {
      from = Math.floor(at / STEP) * STEP;
      buf = new Uint8Array(await blob.slice(from, Math.ceil((at + n) / STEP) * STEP).arrayBuffer());
    }
    return buf.subarray(at - from, at - from + n);
  };
}

/** Runs of bytes: a count under 128 repeats the next byte that many + 1 times; any other is 256 - it bytes as they are. */
export function unrle(b, size) {
  const out = new Uint8Array(size);
  let o = 0;
  for (let i = 0; i < b.length;) {
    const n = b[i++];
    if (n < 128) {
      if (i >= b.length || o + n + 1 > size) throw damaged('a run is too long');
      out.fill(b[i++], o, o += n + 1);
    } else {
      const k = 256 - n;
      if (i + k > b.length || o + k > size) throw damaged('a run is too long');
      out.set(b.subarray(i, i + k), o);
      i += k;
      o += k;
    }
  }
  if (o !== size) throw damaged('a block is too short');
  return out;
}

export async function inflate(b, size, kind = 'ZIP') {
  const out = new Uint8Array(size);
  const r = new Blob([b]).stream().pipeThrough(new DecompressionStream('deflate')).getReader();
  let o = 0;
  try {
    for (;;) {
      const { value, done } = await r.read();
      if (done) break;
      if (o + value.length > size) throw new Error('too long');
      out.set(value, o);
      o += value.length;
    }
  } catch {
    r.cancel().catch(() => {});
    throw damaged(`a block of its ${kind} data`);
  }
  if (o !== size) throw damaged('a block is too short');
  return out;
}

/** RLE and ZIP data is the differences between bytes, with the even bytes first and then the odd ones: put back. */
export function unmix(b) {
  for (let i = 1; i < b.length; i++) b[i] = b[i - 1] + b[i] - 128;
  const out = new Uint8Array(b.length), half = (b.length + 1) >> 1;
  for (let i = 0, e = 0; e < half; e++, i += 2) out[i] = b[e];
  for (let i = 1, e = half; e < b.length; e++, i += 2) out[i] = b[e];
  return out;
}

/**
 * PXR24 data as an uncompressed block has it, `size` bytes. Each channel's row is
 * the differences between its numbers, all their top bytes first, then the next
 * ones down. A 32-bit float's lowest byte isn't kept.
 */
function unpxr24(b, size, planes, y0, h) {
  const out = new Uint8Array(size);
  let i = 0, o = 0;
  for (let y = y0; y < y0 + h; y++) {
    for (const { nx, ys, bytes, kept } of planes) {
      if (y % ys) continue;
      for (let x = 0, v = 0; x < nx; x++, i++) {
        let d = 0;
        for (let k = 0; k < kept; k++) d = (d << 8) | b[i + k * nx];
        v = (v + (d << (8 * (bytes - kept)))) | 0;
        for (let k = 0; k < bytes; k++) out[o++] = v >> (8 * k);
      }
      i += nx * (kept - 1);
    }
  }
  return out;
}

/** How many multiples of `step` are in the `n` numbers from `from`: a channel may keep only every second pixel. */
const samples = (from, n, step) => Math.floor((from + n - 1) / step) - Math.ceil(from / step) + 1;

// ------------------------------------------------------------------ numbers to pixels

// Linear light to an sRGB byte, without a power for each pixel: EDGE[k] is
// where byte k starts, GUESS a byte at or just under the right one.
const linear = (s) => (s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4);
const EDGE = Float64Array.from({ length: 257 }, (_, k) => (k === 256 ? Infinity : linear((k - 0.5) / 255)));
const GUESS = new Uint8Array(4097);
for (let i = 0, k = 0; i <= 4096; i++) {
  while (i / 4096 >= EDGE[k + 1]) k++;
  GUESS[i] = k;
}
function toSrgb(v) {
  if (!(v > 0)) return 0; // and NaN
  if (v >= 1) return 255;
  let k = GUESS[(v * 4096) | 0];
  while (v >= EDGE[k + 1]) k++;
  return k;
}

/** One channel's samples of one row, as floats, one for each pixel. */
function readRow(c, raw, view, at, x0, row) {
  const table = halfTable(), { type, bytes, xs } = c;
  const value = type === HALF ? (p) => table[raw[p] | (raw[p + 1] << 8)]
    : type === UINT ? (p) => view.getUint32(p, true) : (p) => view.getFloat32(p, true);
  if (xs === 1) {
    for (let i = 0, p = at; i < row.length; i++, p += bytes) row[i] = value(p);
    return;
  }
  const first = Math.ceil(x0 / xs), n = samples(x0, row.length, xs);
  for (let i = 0; i < row.length; i++) {
    const k = Math.min(n - 1, Math.max(0, Math.floor((x0 + i) / xs) - first));
    row[i] = n > 0 ? value(at + k * bytes) : 0;
  }
}

/** Image k (as exrInfo lists them), framed by the display window. `check(width, height)` throws if it's too big. */
export async function readExr(blob, check, k = 0) {
  const { images, multi } = await exrInfo(blob);
  const im = images[k];
  if (!im) throw new Error("can't decode this image: this OpenEXR file has no channels");
  if (im.error) throw new Error(`can't decode this image: ${im.error}`);
  const { part, width, height, kind } = im;
  check(width, height);
  const { data, view, tile, channels, compression } = part;
  const pixels = new Uint8ClampedArray(width * height * 4);
  // Where nothing is stored: clear, or black if there's no alpha.
  if (!im.a) for (let i = 3; i < pixels.length; i += 4) pixels[i] = 255;
  const read = reader(blob), at = await offsets(blob, part);
  const across = tile ? Math.ceil(data.w / tile.w) : 1, rows = ROWS[compression];
  const used = [...im.colour, im.a];
  const lines = used.map(() => null);
  const unpiz = compression === PIZ && (await import('./piz.js')).unpiz;
  const unb44 = (compression === B44 || compression === B44A) && (await import('./b44.js')).unb44;
  const undwa = compression >= DWAA && (await import('./dwa.js')).undwa;

  for (let n = 0; n < at.length; n++) {
    const tx = n % across, ty = Math.floor(n / across);
    const x0 = data.x + (tile ? tx * tile.w : 0), y0 = data.y + ty * (tile ? tile.h : rows);
    const w = tile ? Math.min(tile.w, data.x + data.w - x0) : data.w, h = Math.min(tile ? tile.h : rows, data.y + data.h - y0);
    if (x0 >= view.x + width || x0 + w <= view.x || y0 >= view.y + height || y0 + h <= view.y) continue;
    if (!at[n] || at[n] >= blob.size) continue; // never written, or cut off

    const head = (multi ? 4 : 0) + (tile ? 20 : 8);
    const b = await read(at[n], head);
    if (b.length < head) continue;
    const q = multi ? 4 : 0, size = le32(b, head - 4);
    if ((multi && le32(b, 0) !== im.index) || (tile ? le32(b, q) !== tx || le32(b, q + 4) !== ty : (le32(b, q) | 0) !== y0)) {
      throw damaged("a block isn't where it says");
    }
    const planes = channels.map((c) => ({ name: c.name, type: c.type, xs: c.xs, nx: samples(x0, w, c.xs), ny: samples(y0, h, c.ys), words: c.bytes / 2, ys: c.ys, bytes: c.bytes, half: c.type === HALF, linear: c.linear, kept: compression === PXR24 && c.type === FLOAT ? 3 : c.bytes }));
    const want = planes.reduce((n, c) => n + c.nx * c.ny * c.bytes, 0);
    const packed = planes.reduce((n, c) => n + c.nx * c.ny * c.kept, 0); // what Deflate gives: less than `want` for PXR24's floats
    // Deflate can't shrink more than 1032 times, and PIZ about 450: don't make room for what can't be there.
    // DWA can also keep 8 × 8 pixels as one number.
    if (size > want || packed > size * 1100 * (undwa ? 128 : 1) || (!compression && size !== want)) throw damaged('a block of the wrong size');
    let raw = await read(at[n] + head, size);
    if (raw.length < size) continue;
    if (size < want) {
      if (unpiz) raw = unpiz(raw, want, planes, y0, h);
      else if (unb44) raw = unb44(raw, want, planes, y0, h);
      else if (undwa) raw = await undwa(raw, want, planes, y0, h);
      else if (compression === PXR24) raw = unpxr24(await inflate(raw, packed, 'PXR24'), want, planes, y0, h);
      else raw = unmix(compression === RLE ? unrle(raw, want) : await inflate(raw, want));
    }

    const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    let p = 0;
    for (let y = y0; y < y0 + h; y++) {
      for (const c of channels) {
        if (c.ys > 1 && y % c.ys) continue; // this row has none: the last one's are used
        const i = used.indexOf(c);
        if (i >= 0) {
          if (lines[i]?.length !== w) lines[i] = new Float32Array(w);
          readRow(c, raw, dv, p, x0, lines[i]);
        }
        p += samples(x0, w, c.xs) * c.bytes;
      }
      if (y < view.y || y >= view.y + height) continue;
      const from = Math.max(x0, view.x), to = Math.min(x0 + w, view.x + width);
      drawRow(kind, lines, from - x0, to - from, pixels, ((y - view.y) * width + from - view.x) * 4);
    }
  }
  return { width, height, pixels, depth: 8 };
}

const BLANK = new Float32Array();

/** `n` pixels of a row, from `i`, into `px` at `o`. Colours are stored multiplied by the alpha: undone, while still linear. */
function drawRow(kind, lines, i, n, px, o) {
  const alpha = lines[kind === 'grey' ? 1 : lines.length - 1];
  const c0 = lines[0] || BLANK, c1 = lines[1] || BLANK, c2 = (lines.length > 3 && lines[2]) || BLANK;
  for (const end = i + n; i < end; i++, o += 4) {
    let k = 1;
    if (alpha) {
      const a = alpha[i];
      px[o + 3] = a > 0 ? 255 * Math.min(1, a) : 0;
      if (a > 0 && a < 1) k = 1 / a;
    }
    if (kind === 'grey') px[o] = px[o + 1] = px[o + 2] = toSrgb(c0[i] * k);
    else if (kind === 'rgb') {
      px[o] = toSrgb(c0[i] * k);
      px[o + 1] = toSrgb(c1[i] * k);
      px[o + 2] = toSrgb(c2[i] * k);
    } else {
      // RY and BY are (R - Y) / Y and (B - Y) / Y.
      const y = c0[i] * k, r = (c1[i] + 1) * y, b = (c2[i] + 1) * y;
      px[o] = toSrgb(r);
      px[o + 1] = toSrgb((y - 0.2126 * r - 0.0722 * b) / 0.7152);
      px[o + 2] = toSrgb(b);
    }
  }
}
