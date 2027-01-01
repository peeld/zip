// TIFF and BigTIFF, read to RGBA pixels and written with LZW. No DOM (JPEG
// strips go through createImageBitmap + OffscreenCanvas, which a worker has).
// lib/image.js loads this only for a TIFF. See docs/ref/formats.md, "TIFF".
//
//   const info = await tiffInfo(blob);                    // { width, height, alpha, depth, pages, meta, … }
//   const { width, height, pixels, depth } = await readTiff(bytes, check);   // or (bytes, check, page)
//   const pages = await tiffPages(blob);                  // [{ width, height, compression, kind, name, unsupported }, …]
//   const blob = writeTiff(rows, width, height);          // rows(top, n): RGBA of n rows
//
// One image (IFD) is read: the first, unless a page is asked for. Strips or tiles, chunky or planar;
// 1-32 bits a sample (unsigned, signed, float); bilevel, grey, RGB, palette,
// CMYK, and YCbCr inside JPEG; alpha (associated or not); the Orientation tag.
// Compression: none, LZW, Deflate, PackBits, JPEG, CCITT (lib/ccitt.js), and
// LZMA / zstd through lib/xz.js and lib/zstd.js. Predictors 2 and 3. Old-style
// JPEG when it's one whole JPEG file, as the previews in a camera raw (.cr2) are.

const bad = (what) => new Error(`can't decode this TIFF: ${what}`);

const T = {
  NewSubfileType: 254, ImageWidth: 256, ImageLength: 257, BitsPerSample: 258, Compression: 259,
  Photometric: 262, FillOrder: 266, DocumentName: 269, ImageDescription: 270, StripOffsets: 273,
  Orientation: 274, SamplesPerPixel: 277, RowsPerStrip: 278, StripByteCounts: 279, PlanarConfig: 284,
  PageName: 285, T4Options: 292, T6Options: 293, Software: 305, Artist: 315, HostComputer: 316,
  XResolution: 282, YResolution: 283, ResolutionUnit: 296, Predictor: 317, ColorMap: 320, TileWidth: 322, TileLength: 323, TileOffsets: 324, TileByteCounts: 325,
  SubIFDs: 330, InkSet: 332, JPEGStart: 513, JPEGLength: 514, ExtraSamples: 338, SampleFormat: 339, JPEGTables: 347, YCbCrSubSampling: 530,
  XMP: 700, Copyright: 33432, IPTC: 33723, Photoshop: 34377, ExifIFD: 34665, ICC: 34675, GPSIFD: 34853,
  DNGVersion: 50706,
};

// Bytes a value of each field type takes (0: unknown type).
const TYPE_SIZE = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8, 4, 0, 0, 8, 8, 8];

export const COMPRESSIONS = {
  1: 'uncompressed', 2: 'CCITT RLE', 3: 'CCITT G3 fax', 4: 'CCITT G4 fax', 5: 'LZW', 6: 'old-style JPEG', 7: 'JPEG',
  8: 'Deflate', 32946: 'Deflate', 32773: 'PackBits', 34925: 'LZMA', 50000: 'zstd', 50001: 'WebP', 34712: 'JPEG 2000',
  34887: 'LERC', 34892: 'lossy JPEG (DNG)', 50002: 'JPEG XL', 65000: 'Kodak DCR',
};
const DECODED = new Set([1, 2, 3, 4, 5, 7, // and 6 when it's a whole JPEG (wholeJpeg)
  8, 32946, 32773, 34925, 50000]);

const PHOTOMETRICS = { 0: 'grey', 1: 'grey', 2: 'RGB', 3: 'palette', 4: 'mask', 5: 'CMYK', 6: 'YCbCr', 8: 'CIELab', 9: 'ICC Lab', 10: 'ITU Lab', 32844: 'LogL', 32845: 'LogLuv', 32803: 'CFA (camera raw)', 34892: 'linear raw' };

/** Whether bytes start a TIFF ('II*\0' / 'MM\0*') or a BigTIFF ('II+\0' / 'MM\0+'). */
export function isTiff(b) {
  if (b.length < 8) return false;
  if (b[0] === 0x49 && b[1] === 0x49) return (b[2] === 42 || b[2] === 43) && b[3] === 0;
  if (b[0] === 0x4d && b[1] === 0x4d) return b[2] === 0 && (b[3] === 42 || b[3] === 43);
  return false;
}

// ------------------------------------------------------------------ IFDs

/**
 * The file's structure, read through `read(at, n)` (a Promise of up to n
 * bytes at `at`): { le, big, ifd0 (Map tag -> field), ifds (every chained
 * IFD's fields, ifd0 first), pages, cr2 (a Canon raw), read, size, get(field) -> Promise<number[]>,
 * bytes(field) -> Promise<Uint8Array>, subIfd(offset) }.
 * `pages`: how many IFDs are chained (counted up to `maxPages`).
 */
async function parse(read, size, maxPages = 1) {
  const head = await read(0, 16);
  if (!isTiff(head)) throw bad('not a TIFF file');
  const le = head[0] === 0x49;
  const dv = (b) => new DataView(b.buffer, b.byteOffset, b.byteLength);
  const u16 = (b, i) => dv(b).getUint16(i, le);
  const u32 = (b, i) => dv(b).getUint32(i, le);
  const u64 = (b, i) => Number(dv(b).getBigUint64(i, le));
  const big = u16(head, 2) === 43;
  if (big && (u16(head, 4) !== 8 || u16(head, 6) !== 0)) throw bad('a BigTIFF with an odd offset size');
  const off = big ? u64 : u32;
  const entry = big ? 20 : 12, countSize = big ? 8 : 2, inline = big ? 8 : 4;

  /** The IFD at `at`: { fields: Map, next }, or null if it's out of the file. */
  async function ifd(at) {
    if (!at || at + countSize > size) return null;
    const c = await read(at, countSize);
    const n = big ? u64(c, 0) : u16(c, 0);
    if (!n || n > 4096) return null;
    const b = await read(at + countSize, n * entry + inline);
    const fields = new Map();
    for (let i = 0; i < n && (i + 1) * entry <= b.length; i++) {
      const e = i * entry;
      const tag = u16(b, e), type = u16(b, e + 2);
      const count = big ? u64(b, e + 4) : u32(b, e + 4);
      const bytes = (TYPE_SIZE[type] || 0) * count;
      if (!TYPE_SIZE[type] || fields.has(tag)) continue;
      const v = e + (big ? 12 : 8);
      // Small values sit in the entry itself: keep them; a pointer otherwise.
      fields.set(tag, { tag, type, count, data: bytes <= inline ? b.slice(v, v + bytes) : null, at: bytes <= inline ? 0 : off(b, v) });
    }
    const nx = n * entry;
    const next = nx + inline <= b.length ? off(b, nx) : 0;
    return { fields, next };
  }

  async function bytes(f) {
    if (!f) return new Uint8Array();
    if (f.data) return f.data;
    const n = TYPE_SIZE[f.type] * f.count;
    if (f.at >= size) return new Uint8Array();
    return read(f.at, Math.min(n, size - f.at));
  }

  /** A field's values as numbers (rationals as num / den). */
  async function get(f) {
    if (!f) return [];
    const b = await bytes(f);
    const d = dv(b), s = TYPE_SIZE[f.type], n = Math.min(f.count, Math.floor(b.length / s));
    const out = new Array(n);
    for (let i = 0; i < n; i++) {
      const o = i * s;
      switch (f.type) {
        case 1: case 2: case 7: out[i] = b[o]; break;
        case 6: out[i] = d.getInt8(o); break;
        case 3: out[i] = d.getUint16(o, le); break;
        case 8: out[i] = d.getInt16(o, le); break;
        case 4: case 13: out[i] = d.getUint32(o, le); break;
        case 9: out[i] = d.getInt32(o, le); break;
        case 5: out[i] = d.getUint32(o, le) / (d.getUint32(o + 4, le) || 1); break;
        case 10: out[i] = d.getInt32(o, le) / (d.getInt32(o + 4, le) || 1); break;
        case 11: out[i] = d.getFloat32(o, le); break;
        case 12: out[i] = d.getFloat64(o, le); break;
        default: out[i] = Number(f.type === 17 ? d.getBigInt64(o, le) : d.getBigUint64(o, le));
      }
    }
    return out;
  }

  const first = await ifd(big ? u64(head, 8) : u32(head, 4));
  if (!first) throw bad('its first IFD is missing or empty');
  const ifds = [first.fields];
  const seen = new Set();
  for (let at = first.next; at && ifds.length < maxPages && !seen.has(at);) {
    seen.add(at);
    const next = await ifd(at);
    if (!next) break;
    ifds.push(next.fields);
    at = next.next;
  }
  const cr2 = !big && head[8] === 0x43 && head[9] === 0x52; // 'CR' after the TIFF header
  return { le, big, cr2, read, size, ifd0: first.fields, ifds, pages: ifds.length, get, bytes, subIfd: async (at) => (await ifd(at))?.fields || null };
}

/** The same file, read at page `k` (from 0) in place of IFD0. */
const atPage = (t, k) => ({ ...t, ifd0: t.ifds[k] });

/** The first IFD of a TIFF on its own: { fields (Map tag -> { count, … }), get(tag) -> Promise<number[]> }. lib/cr3.js reads EXIF with it. */
export async function firstIfd(blob) {
  const t = await parse(async (at, n) => new Uint8Array(await blob.slice(at, at + n).arrayBuffer()), blob.size);
  return { fields: t.ifd0, get: (tag) => t.get(t.ifd0.get(tag)) };
}

/**
 * What the header of the JPEG file at `at` says: { at, size, width, height,
 * depth, channels, lossless, exif ([start, end] of each EXIF block in it) }, or
 * null if it isn't one with an image in it. `read(at, n)` gives n bytes of the file it's in.
 */
export async function jpegHeader(read, at, size) {
  const j = { at, size, exif: [] };
  const soi = await read(at, 2);
  if (soi[0] !== 0xff || soi[1] !== 0xd8) return null;
  // Marker by marker to the image data; a JPEG with none is only tables.
  for (let p = 2, n = 0; p + 4 < size && n < 500; n++) {
    const m = await read(at + p, 10);
    if (m[0] !== 0xff) break;
    if (m[1] === 0xff) { p++; continue; } // padding
    const len = (m[2] << 8) | m[3];
    if (m[1] === 0xda) return j.width && p + 2 + len < size ? j : null;
    if (m[1] >= 0xc0 && m[1] <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m[1])) {
      Object.assign(j, { depth: m[4], height: (m[5] << 8) | m[6], width: (m[7] << 8) | m[8], channels: m[9], lossless: (m[1] & 3) === 3 });
    }
    if (m[1] === 0xe1) j.exif.push([p, p + 2 + len]);
    p += 2 + len;
  }
  return null;
}

/**
 * The JPEG file that is the whole of an old-style JPEG image (jpegHeader's),
 * or null. TIFF 6's own way (tables and strips kept apart) isn't
 * this: it was dropped for compression 7, and isn't read.
 */
async function wholeJpeg(t) {
  const f = t.ifd0;
  const one = async (tag) => (f.has(tag) ? (await t.get(f.get(tag)))[0] : undefined);
  const strips = f.has(T.StripOffsets) && f.get(T.StripOffsets).count === 1;
  for (const [start, length] of [[T.JPEGStart, T.JPEGLength], ...(strips ? [[T.StripOffsets, T.StripByteCounts]] : [])]) {
    const at = await one(start);
    if (!at || at >= t.size) continue;
    const size = Math.min(await one(length) || Infinity, t.size - at);
    const j = await jpegHeader(t.read, at, size);
    if (j) return j;
  }
  return null;
}

/** The numbers IFD0 says about the image, checked enough to decode it. */
async function layout(t) {
  const f = t.ifd0;
  const one = async (tag, dflt) => (f.has(tag) ? (await t.get(f.get(tag)))[0] ?? dflt : dflt);
  const width = await one(T.ImageWidth, 0), height = await one(T.ImageLength, 0);
  const spp = await one(T.SamplesPerPixel, 1);
  const bpsAll = f.has(T.BitsPerSample) ? await t.get(f.get(T.BitsPerSample)) : [1];
  const formats = f.has(T.SampleFormat) ? await t.get(f.get(T.SampleFormat)) : [1];
  const L = {
    width, height, spp, bps: bpsAll[0] || 1, bpsAll, format: formats[0] || 1,
    compression: await one(T.Compression, 1),
    photometric: await one(T.Photometric, -1),
    planar: await one(T.PlanarConfig, 1),
    predictor: await one(T.Predictor, 1),
    fillOrder: await one(T.FillOrder, 1),
    orientation: await one(T.Orientation, 1),
    inkSet: await one(T.InkSet, 1),
    extra: f.has(T.ExtraSamples) ? await t.get(f.get(T.ExtraSamples)) : [],
    t4: await one(T.T4Options, 0),
    tiled: f.has(T.TileOffsets) || f.has(T.TileWidth),
  };
  if (L.photometric === -1) L.photometric = L.spp >= 3 ? 2 : 1; // missing: guess as libtiff does
  if (L.orientation < 1 || L.orientation > 8) L.orientation = 1;
  if (L.tiled) {
    L.tileW = await one(T.TileWidth, 0);
    L.tileH = await one(T.TileLength, 0);
  } else {
    L.tileW = width;
    L.tileH = Math.min(await one(T.RowsPerStrip, height) || height, height);
  }
  // Colour channels before any extra (alpha) samples.
  L.colours = { 0: 1, 1: 1, 3: 1, 2: 3, 6: 3, 5: Math.max(1, spp - L.extra.length) }[L.photometric] ?? spp;
  if (L.photometric === 5 && L.inkSet === 1) L.colours = 4;
  const alphaKind = L.extra[0] ?? (spp > L.colours && L.photometric !== 5 ? 2 : 0); // unspecified 4th / 2nd sample: alpha
  L.alpha = spp > L.colours && (alphaKind === 1 || alphaKind === 2) ? alphaKind : 0;
  // A thumbnail given by JPEGStart alone has no Compression.
  if (L.compression === 6 || (f.has(T.JPEGStart) && !f.has(T.StripOffsets) && !f.has(T.TileOffsets))) {
    L.compression = 6;
    const j = await wholeJpeg(t);
    if (j) {
      // Its own header is right about it: the tags may be missing. (Lossless: a raw's sensor data, whose JPEG has an odd shape.)
      L.jpeg = j;
      if (!j.lossless || !width) Object.assign(L, { width: j.width, height: j.height });
      Object.assign(L, { spp: j.channels, bps: j.depth, bpsAll: [j.depth], alpha: 0, tiled: false,
        photometric: j.lossless ? 32803 : { 1: 1, 3: 6 }[j.channels] ?? 5 });
    }
  }
  return L;
}

/** Why this TIFF can't be decoded here, or null. */
function unsupported(L) {
  const { compression: c, photometric: p, bps, format, spp } = L;
  if (L.jpeg) return L.jpeg.lossless ? "lossless JPEG (the camera's raw data) isn't read" : null;
  if (!DECODED.has(c)) return `${COMPRESSIONS[c] || `compression ${c}`} isn't read`;
  if (![0, 1, 2, 3, 5, 6].includes(p)) return `${PHOTOMETRICS[p] || `photometric ${p}`} images aren't read`;
  if (p === 6 && c !== 7) return 'YCbCr is only read inside JPEG';
  if (p === 5 && L.colours !== 4) return 'only CMYK separations are read';
  if (L.bpsAll.some((v) => v !== bps)) return `mixed sample sizes (${L.bpsAll.join(', ')} bits)`;
  if (!(bps >= 1 && bps <= 32) && !(format === 3 && bps === 64)) return `${bps}-bit samples`;
  if (format === 3 && bps !== 32 && bps !== 64) return `${bps}-bit floating point`;
  if (![1, 2, 3].includes(format)) return `sample format ${format}`;
  if (spp < L.colours) return `${spp} samples a pixel for ${PHOTOMETRICS[p]}`;
  if (p === 3 && bps > 16) return `a ${bps}-bit palette`;
  if (c >= 2 && c <= 4 && (bps !== 1 || spp !== 1)) return 'fax compression of more than 1 bit a pixel';
  if (c === 3 && L.t4 & 2) return 'G3 fax with uncompressed mode';
  if (L.predictor === 2 && ![8, 16, 32].includes(bps)) return `predictor 2 on ${bps}-bit samples`;
  if (c === 7 && L.planar === 2 && spp > 1) return 'JPEG in separate planes';
  if (L.predictor === 3 && format !== 3) return 'the floating-point predictor on integers';
  if (L.predictor > 3) return `predictor ${L.predictor}`;
  if (L.tiled && (!L.tileW || !L.tileH)) return 'tiles with no size';
  return null;
}

const compressionOf = (L) => (L.jpeg ? (L.jpeg.lossless ? 'lossless JPEG' : 'JPEG') : COMPRESSIONS[L.compression] || `compression ${L.compression}`);
const labelOf = (t) => (t.cr2 ? 'Canon raw (CR2)' : t.big ? 'BigTIFF' : 'TIFF');

/** What a header says, without decoding: for lib/image.js imageInfo. */
const TEXT_TAGS = [T.DocumentName, T.ImageDescription, T.PageName, T.Software, T.Artist, T.HostComputer, T.Copyright];

/**
 * What a TIFF's header says: { width, height (after its Orientation), alpha, depth,
 * orientation, pages, compression ('LZW', …), raw (a camera raw: IFD0 is
 * its preview), label ('TIFF', 'BigTIFF', 'Canon raw (CR2)'), meta: [...], unsupported (why it won't decode, or null) }.
 */
export async function tiffInfo(blob) {
  const read = async (at, n) => new Uint8Array(await blob.slice(at, at + n).arrayBuffer());
  const t = await parse(read, blob.size, 1000);
  const L = await layout(t);
  const f = t.ifd0;
  const meta = [];
  if (f.has(T.ExifIFD)) meta.push('EXIF');
  if (f.has(T.GPSIFD)) {
    const gps = await t.subIfd((await t.get(f.get(T.GPSIFD)))[0]);
    if (gps && [...gps.keys()].some((k) => k !== 0)) meta.push('GPS location');
  }
  if (f.has(T.XMP)) meta.push('XMP');
  if (f.has(T.IPTC)) meta.push('IPTC');
  if (f.has(T.Photoshop)) meta.push('Photoshop data');
  if (TEXT_TAGS.some((k) => f.has(k))) meta.push('text');
  if (f.has(T.ICC)) meta.push('ICC profile');
  const swap = L.orientation >= 5;
  return {
    width: swap ? L.height : L.width, height: swap ? L.width : L.height,
    alpha: !!L.alpha, depth: L.bps, orientation: L.orientation, pages: t.pages,
    compression: compressionOf(L), label: labelOf(t),
    raw: t.cr2 || f.has(T.DNGVersion) || f.has(T.SubIFDs), big: t.big,
    meta, unsupported: unsupported(L),
  };
}

/**
 * Every page of a TIFF (the IFD chain, up to `max`; one more than that means
 * there are too many), each { width, height (after its Orientation), depth,
 * alpha, colour ('RGB', 'grey', 'palette', …), compression ('LZW', …), kind
 * (NewSubfileType: 'thumbnail', 'mask' or ''), name (its PageName), dpi ([x, y]
 * after its Orientation, or null), unsupported
 * (why it won't decode, or null) }. Images in SubIFDs (a camera raw's full
 * image, say) aren't pages: they're not listed.
 */
export async function tiffPages(blob, max = 10000) {
  const read = async (at, n) => new Uint8Array(await blob.slice(at, at + n).arrayBuffer());
  const t = await parse(read, blob.size, max + 1);
  const pages = [];
  for (let k = 0; k < t.pages; k++) {
    const p = atPage(t, k);
    const L = await layout(p);
    const f = p.ifd0;
    const sub = f.has(T.NewSubfileType) ? (await t.get(f.get(T.NewSubfileType)))[0] : 0;
    const swap = L.orientation >= 5;
    const res = async (tag) => (f.has(tag) ? (await t.get(f.get(tag)))[0] || 0 : 0);
    const unit = { 2: 1, 3: 2.54 }[(await res(T.ResolutionUnit)) || 2]; // 1: no unit, only a shape
    const dpi = [(await res(T.XResolution)) * unit, (await res(T.YResolution)) * unit];
    pages.push({
      width: swap ? L.height : L.width, height: swap ? L.width : L.height, depth: L.bps, alpha: !!L.alpha,
      colour: L.photometric === 0 || L.photometric === 1 ? (L.bps === 1 ? 'bilevel' : 'grey') : PHOTOMETRICS[L.photometric] || `photometric ${L.photometric}`,
      compression: compressionOf(L),
      dpi: dpi[0] > 0 && dpi[1] > 0 ? (swap ? dpi.reverse() : dpi) : null,
      kind: sub & 4 ? 'mask' : sub & 1 ? 'thumbnail' : '',
      name: f.has(T.PageName) ? new TextDecoder().decode(await t.bytes(f.get(T.PageName))).replace(/\0[^]*$/, '').trim() : '',
      unsupported: unsupported(L) || (!L.width || !L.height ? `it says it's ${L.width} × ${L.height}` : null),
    });
  }
  return pages;
}

// ------------------------------------------------------------------ decompression

const REVERSE = new Uint8Array(256);
for (let i = 0; i < 256; i++) {
  let r = 0;
  for (let k = 0; k < 8; k++) r |= ((i >> k) & 1) << (7 - k);
  REVERSE[i] = r;
}

function packBits(src, expected) {
  const out = new Uint8Array(expected);
  let p = 0, o = 0;
  while (p < src.length && o < expected) {
    const n = (src[p++] << 24) >> 24;
    if (n >= 0) {
      const end = Math.min(p + n + 1, src.length);
      while (p < end && o < expected) out[o++] = src[p++];
      p = end;
    } else if (n !== -128) {
      const v = src[p++];
      for (let k = 1 - n; k > 0 && o < expected; k--) out[o++] = v;
    }
  }
  return out;
}

/** TIFF LZW: MSB-first codes of 9 to 12 bits, one code early ("early change"). */
function lzw(src, expected) {
  if (src[0] === 0 && src[1] & 1) throw bad('old-style (pre-TIFF 6) LZW');
  const out = new Uint8Array(expected);
  const prefix = new Uint16Array(4096), suffix = new Uint8Array(4096), first = new Uint8Array(4096), len = new Uint16Array(4096);
  for (let i = 0; i < 256; i++) { suffix[i] = first[i] = i; len[i] = 1; }
  let width = 9, next = 258, prev = -1, o = 0, acc = 0, bits = 0, p = 0;
  const emit = (code) => {
    const n = len[code];
    let at = o + n - 1;
    for (let c = code; at >= o; c = prefix[c], at--) if (at < expected) out[at] = suffix[c];
    o += n;
  };
  while (o < expected) {
    while (bits < width && p < src.length) { acc = ((acc << 8) | src[p++]) >>> 0; bits += 8; }
    if (bits < width) break;
    const code = (acc >>> (bits - width)) & ((1 << width) - 1);
    bits -= width;
    acc &= (1 << bits) - 1;
    if (code === 257) break;
    if (code === 256) { width = 9; next = 258; prev = -1; continue; }
    if (prev < 0) {
      if (code > 255) break;
      emit(code);
      prev = code;
      continue;
    }
    if (code > next) break; // corrupt: stop here
    if (next < 4096) {
      prefix[next] = prev;
      suffix[next] = code < next ? first[code] : first[prev];
      first[next] = first[prev];
      len[next] = len[prev] + 1;
    }
    emit(code === next && next >= 4096 ? prev : code);
    if (next < 4096) next++;
    if (next >= (1 << width) - 1 && width < 12) width++;
    prev = code;
  }
  return out;
}

/** All of a stream, up to `limit` bytes; a stream error after some output keeps what came (a cut-off strip). */
async function collect(stream, limit) {
  const out = new Uint8Array(limit);
  const reader = stream.getReader();
  let o = 0;
  try {
    while (o < limit) {
      const { value, done } = await reader.read();
      if (done) break;
      const n = Math.min(value.length, limit - o);
      out.set(value.subarray(0, n), o);
      o += n;
    }
  } catch (e) {
    if (!o) throw bad(e?.message || String(e));
  } finally {
    reader.cancel().catch(() => {});
  }
  return out;
}

async function decompress(c, src, expected, L, width, rows) {
  switch (c) {
    case 1: return src;
    case 5: return lzw(src, expected);
    case 32773: return packBits(src, expected);
    case 8: case 32946: return collect(new Blob([src]).stream().pipeThrough(new DecompressionStream('deflate')), expected);
    case 34925: return collect((await import('./xz.js')).unxz(new Blob([src])), expected);
    case 50000: return collect((await import('./zstd.js')).unzstd(new Blob([src])), expected);
    case 2: case 3: case 4: return (await import('./ccitt.js')).ccitt(src, { width, rows, mode: c, options: L.t4 });
    default: throw bad(`${COMPRESSIONS[c] || `compression ${c}`} isn't read`);
  }
}

/** A JPEG strip or tile (JPEGTables spliced in front), or a JPEG in parts, as RGBA, through the browser's decoder. */
async function jpegChunk(src, tables) {
  let data = src;
  if (Array.isArray(src)) data = new Uint8Array(await new Blob(src).arrayBuffer());
  else if (tables?.length > 4 && src[0] === 0xff && src[1] === 0xd8) {
    data = new Uint8Array(tables.length - 2 + src.length - 2);
    data.set(tables.subarray(0, tables.length - 2)); // tables without their EOI
    data.set(src.subarray(2), tables.length - 2);     // the chunk without its SOI
  }
  let bmp;
  try {
    bmp = await createImageBitmap(new Blob([data], { type: 'image/jpeg' }));
  } catch (e) {
    throw bad(`its JPEG won't decode (${e?.message || e})`);
  }
  const canvas = new OffscreenCanvas(bmp.width, bmp.height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bmp, 0, 0);
  bmp.close();
  return { width: canvas.width, height: canvas.height, data: ctx.getImageData(0, 0, canvas.width, canvas.height).data };
}

// ------------------------------------------------------------------ predictors

/** Undo horizontal differencing on one chunk: `n` samples a pixel, `bytes` a sample. */
function unpredict(d, rowBytes, rows, n, bytes, le) {
  if (bytes === 1) {
    for (let r = 0; r < rows; r++) {
      const s = r * rowBytes, e = Math.min(s + rowBytes, d.length);
      for (let i = s + n; i < e; i++) d[i] = (d[i] + d[i - n]) & 255;
    }
    return;
  }
  const dv = new DataView(d.buffer, d.byteOffset, d.byteLength);
  const step = n * bytes;
  for (let r = 0; r < rows; r++) {
    const s = r * rowBytes, e = Math.min(s + rowBytes, d.length) - bytes + 1;
    for (let i = s + step; i < e; i += bytes) {
      if (bytes === 2) dv.setUint16(i, dv.getUint16(i, le) + dv.getUint16(i - step, le), le);
      else dv.setUint32(i, dv.getUint32(i, le) + dv.getUint32(i - step, le), le);
    }
  }
}

/** Undo the floating-point predictor (3): byte differencing, then byte planes (most significant first) back into samples. */
function unpredictFloat(d, rowBytes, rows, n, bytes, le) {
  const tmp = new Uint8Array(rowBytes);
  const wc = rowBytes / bytes;
  for (let r = 0; r < rows; r++) {
    const s = r * rowBytes;
    if (s + rowBytes > d.length) break;
    for (let i = s + n; i < s + rowBytes; i++) d[i] = (d[i] + d[i - n]) & 255;
    tmp.set(d.subarray(s, s + rowBytes));
    for (let k = 0; k < wc; k++) {
      for (let byte = 0; byte < bytes; byte++) d[s + k * bytes + (le ? bytes - 1 - byte : byte)] = tmp[byte * wc + k];
    }
  }
}

// ------------------------------------------------------------------ samples to RGBA

/**
 * A function (buf, rowStart, index) -> the index'th sample in a row, scaled
 * to 0-255 (palette: the raw index), for this layout.
 */
function sampler(L, le, raw) {
  const { bps, format } = L;
  const max = bps >= 32 ? 0xffffffff : 2 ** bps - 1;
  const sign = format === 2 ? 2 ** (bps - 1) : 0; // signed: shift to unsigned
  const scale = (v) => (raw ? v : Math.round((((v + sign) % (max + 1)) * 255) / max));
  if (format === 3) {
    const bytes = bps >> 3;
    return (buf, row, i) => {
      const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
      const o = row + i * bytes;
      if (o + bytes > buf.length) return 0;
      const v = bytes === 4 ? dv.getFloat32(o, le) : dv.getFloat64(o, le);
      return v > 0 ? (v >= 1 ? 255 : Math.round(v * 255)) : 0;
    };
  }
  if (bps === 8) return format === 2 ? (buf, row, i) => (buf[row + i] ?? 0) ^ 0x80 : (buf, row, i) => buf[row + i] ?? 0;
  if (bps === 16) {
    return (buf, row, i) => {
      const o = row + i * 2;
      const v = le ? buf[o] | (buf[o + 1] << 8) : (buf[o] << 8) | buf[o + 1];
      return scale(v || 0);
    };
  }
  if (bps === 32) {
    return (buf, row, i) => {
      const o = row + i * 4;
      const v = le ? (buf[o] | (buf[o + 1] << 8) | (buf[o + 2] << 16) | (buf[o + 3] << 24)) >>> 0
        : ((buf[o] << 24) | (buf[o + 1] << 16) | (buf[o + 2] << 8) | buf[o + 3]) >>> 0;
      return raw ? v : scale(v || 0);
    };
  }
  // Any other size: packed MSB-first bits (16 and 32 are the only sizes with a byte order).
  return (buf, row, i) => {
    let bit = i * bps, v = 0;
    for (let left = bps; left > 0;) {
      const byte = buf[row + (bit >> 3)] ?? 0, have = 8 - (bit & 7), take = Math.min(have, left);
      v = v * (1 << take) + ((byte >> (have - take)) & ((1 << take) - 1));
      bit += take;
      left -= take;
    }
    return scale(v);
  };
}

/**
 * Pixels of one chunk into the image's RGBA: `planes` (one buffer for
 * chunky data, one a sample for planar), `rowBytes` a buffer row, the chunk
 * at (x0, y0), cw × ch, clipped to the image.
 */
function paint(px, L, planes, rowBytes, x0, y0, cw, ch, get, map) {
  const { width, height, spp, photometric: p, colours, alpha } = L;
  const planar = L.planar === 2 && spp > 1;
  const w = Math.min(cw, width - x0), h = Math.min(ch, height - y0);
  const s = new Array(spp).fill(0);
  for (let y = 0; y < h; y++) {
    const row = y * rowBytes;
    let o = ((y0 + y) * width + x0) * 4;
    for (let x = 0; x < w; x++, o += 4) {
      for (let k = 0; k < spp; k++) s[k] = planar ? get(planes[k], row, x) : get(planes[0], row, x * spp + k);
      if (p === 2) { px[o] = s[0]; px[o + 1] = s[1]; px[o + 2] = s[2]; }
      else if (p === 1) px[o] = px[o + 1] = px[o + 2] = s[0];
      else if (p === 0) px[o] = px[o + 1] = px[o + 2] = 255 - s[0];
      else if (p === 3) {
        const i = s[0];
        px[o] = map[0][i] ?? 0; px[o + 1] = map[1][i] ?? 0; px[o + 2] = map[2][i] ?? 0;
      } else if (p === 5) {
        const k = 255 - s[3];
        px[o] = Math.round((255 - s[0]) * k / 255);
        px[o + 1] = Math.round((255 - s[1]) * k / 255);
        px[o + 2] = Math.round((255 - s[2]) * k / 255);
      }
      if (alpha) {
        const a = s[colours];
        px[o + 3] = a;
        if (alpha === 1 && a && a < 255) { // associated (premultiplied): undo it
          for (let c = 0; c < 3; c++) px[o + c] = Math.min(255, Math.round(px[o + c] * 255 / a));
        }
      } else {
        px[o + 3] = 255;
      }
    }
  }
}

/** The pixels turned so the image is upright, from its Orientation (1-8, as in EXIF). */
export function orient(px, w, h, o) {
  if (o === 1) return { pixels: px, width: w, height: h };
  const swap = o >= 5;
  const W = swap ? h : w, H = swap ? w : h;
  const out = new Uint8ClampedArray(px.length);
  const src32 = new Uint32Array(px.buffer, px.byteOffset, w * h), out32 = new Uint32Array(out.buffer);
  for (let Y = 0; Y < H; Y++) {
    for (let X = 0; X < W; X++) {
      let x, y;
      switch (o) {
        case 2: x = w - 1 - X; y = Y; break;
        case 3: x = w - 1 - X; y = h - 1 - Y; break;
        case 4: x = X; y = h - 1 - Y; break;
        case 5: x = Y; y = X; break;
        case 6: x = Y; y = h - 1 - X; break;
        case 7: x = w - 1 - Y; y = h - 1 - X; break;
        default: x = w - 1 - Y; y = X; break; // 8
      }
      out32[Y * W + X] = src32[y * w + x];
    }
  }
  return { pixels: out, width: W, height: H };
}

/**
 * Decode the first image of a TIFF (the whole file, `b`), or page `page` (from
 * 0), to RGBA. `check(width, height)` throws if it's too big. A cut-off file
 * decodes as far as it goes.
 */
export async function readTiff(b, check, page = 0) {
  let t = await parse(async (at, n) => b.subarray(at, at + n), b.length, page + 1);
  if (page >= t.pages) throw bad(`it has ${t.pages === 1 ? 'one page' : `${t.pages} pages`}, not ${page + 1}`);
  t = atPage(t, page);
  const L = await layout(t);
  const why = unsupported(L);
  if (why) throw bad(why);
  const { width, height, spp, bps, tileW, tileH, compression: c } = L;
  if (!width || !height) throw bad(`it says it's ${width} × ${height}`);
  check(width, height);
  if (L.jpeg) {
    // Without its EXIF: the browser would turn it, and then the Orientation tag would again.
    const { at, size, exif } = L.jpeg;
    const parts = [];
    let from = 0;
    for (const [s, e] of [...exif, [size, size]]) { parts.push(b.subarray(at + from, at + s)); from = e; }
    const j = await jpegChunk(parts, null);
    return { ...orient(j.data, j.width, j.height, L.orientation), depth: bps };
  }
  const f = t.ifd0;
  const offsets = await t.get(f.get(L.tiled ? T.TileOffsets : T.StripOffsets));
  const counts = await t.get(f.get(L.tiled ? T.TileByteCounts : T.StripByteCounts));
  if (!offsets.length) throw bad('no strips or tiles');
  const planar = L.planar === 2 && spp > 1;
  const n = planar ? 1 : spp; // samples a pixel in one chunk
  const rowBytes = Math.ceil(tileW * n * bps / 8);
  const across = Math.ceil(width / tileW), down = Math.ceil(height / tileH);
  const perPlane = across * down;
  const get = sampler(L, t.le, L.photometric === 3);
  let map = null;
  if (L.photometric === 3) {
    const cm = await t.get(f.get(T.ColorMap));
    const size = 2 ** bps;
    if (cm.length < 3 * size) throw bad('its palette is missing');
    map = [0, 1, 2].map((k) => Uint8Array.from(cm.slice(k * size, (k + 1) * size), (v) => v >> 8)); // v * 257 or v << 8: both
  }
  const tables = f.has(T.JPEGTables) ? await t.bytes(f.get(T.JPEGTables)) : null;
  const px = new Uint8ClampedArray(width * height * 4);
  for (let o = 3; o < px.length; o += 4) px[o] = 255; // what a missing chunk leaves: opaque black
  const bytes = bps >> 3;
  for (let i = 0; i < perPlane; i++) {
    const x0 = (i % across) * tileW, y0 = Math.floor(i / across) * tileH;
    // A strip's last rows may be cut to the image; a tile is always whole.
    const rows = L.tiled ? tileH : Math.min(tileH, height - y0);
    const chunk = async (k) => {
      const at = offsets[k], len = Math.min(counts[k] ?? 0, Math.max(0, b.length - at));
      if (at == null || !len) return null;
      let src = b.subarray(at, at + len);
      if (L.fillOrder === 2) src = src.map((v) => REVERSE[v]);
      return src;
    };
    if (c === 7) {
      const src = await chunk(i);
      if (!src) continue;
      const j = await jpegChunk(src, tables);
      const w = Math.min(j.width, tileW, width - x0), h = Math.min(j.height, rows, height - y0);
      for (let y = 0; y < h; y++) {
        px.set(j.data.subarray(y * j.width * 4, (y * j.width + w) * 4), ((y0 + y) * width + x0) * 4);
      }
      continue;
    }
    const planes = [];
    for (let k = 0; k < (planar ? spp : 1); k++) {
      const src = await chunk(k * perPlane + i);
      let d = src ? await decompress(c, src, rowBytes * rows, L, tileW, rows) : new Uint8Array(rowBytes * rows);
      if (L.predictor > 1) {
        if (d === src) d = d.slice(); // don't change the file's own bytes
        (L.predictor === 2 ? unpredict : unpredictFloat)(d, rowBytes, rows, n, bytes, t.le);
      }
      planes.push(d);
    }
    paint(px, L, planes, rowBytes, x0, y0, tileW, rows, get, map);
  }
  const up = orient(px, width, height, L.orientation);
  return { ...up, depth: bps };
}

// ------------------------------------------------------------------ writing

/**
 * TIFF LZW (as read above) of `data`, in rows of `rowBytes`: a clear code
 * first and whenever the table fills, then the end code.
 */
function lzwEncode(data) {
  const out = [];
  let buf = new Uint8Array(Math.max(1024, data.length >> 1)), o = 0, acc = 0, bits = 0, width = 9;
  const put = (code) => {
    acc = (acc << width) | code;
    bits += width;
    while (bits >= 8) {
      if (o === buf.length) { out.push(buf); buf = new Uint8Array(buf.length); o = 0; }
      buf[o++] = (acc >>> (bits - 8)) & 255;
      bits -= 8;
    }
    acc &= (1 << bits) - 1;
  };
  // Open-addressed hash of (prefix << 8 | byte) -> code.
  const SIZE = 1 << 14;
  const keys = new Int32Array(SIZE), vals = new Uint16Array(SIZE);
  let next = 258;
  const reset = () => { keys.fill(-1); next = 258; width = 9; };
  reset();
  put(256);
  if (!data.length) { put(257); }
  else {
    let prefix = data[0];
    for (let i = 1; i < data.length; i++) {
      const c = data[i];
      const key = (prefix << 8) | c;
      let h = ((key * 2654435761) >>> 18) & (SIZE - 1);
      while (keys[h] !== -1 && keys[h] !== key) h = (h + 1) & (SIZE - 1);
      if (keys[h] === key) { prefix = vals[h]; continue; }
      put(prefix);
      keys[h] = key;
      vals[h] = next++;
      // As libtiff: clear when the next code would be 4094; widen past 2^width - 1
      // (the decoder, an entry behind, widens at 2^width - 1: "early change").
      if (next === 4094) { put(256); reset(); }
      else if (next > (1 << width) - 1) width++;
      prefix = c;
    }
    put(prefix);
    // The decoder adds an entry for the last code too before it reads the end code.
    if (++next === 4094) { put(256); width = 9; }
    else if (next > (1 << width) - 1) width++;
    put(257);
  }
  if (bits) { // the last bits, padded with zeros
    if (o === buf.length) { out.push(buf); buf = new Uint8Array(1); o = 0; }
    buf[o++] = (acc << (8 - bits)) & 255;
  }
  out.push(buf.subarray(0, o));
  return out;
}

/**
 * An 8-bit RGB TIFF (RGBA, unassociated alpha, if any pixel isn't opaque):
 * little-endian, LZW with the horizontal predictor, strips of STRIP rows, the
 * IFD at the end as libtiff writes it. `rows` is read twice when looking for alpha.
 */
export function writeTiff(rows, width, height, strip = 256) {
  let alpha = false;
  for (let top = 0; top < height && !alpha; top += strip) {
    const px = rows(top, Math.min(strip, height - top));
    for (let i = 3; i < px.length; i += 4) if (px[i] !== 255) { alpha = true; break; }
  }
  const spp = alpha ? 4 : 3;
  const parts = [], offsets = [], counts = [];
  let at = 8;
  for (let top = 0; top < height; top += strip) {
    const n = Math.min(strip, height - top);
    const px = rows(top, n);
    const d = new Uint8Array(width * n * spp);
    for (let i = 0, o = 0; i < px.length; i += 4, o += spp) {
      d[o] = px[i]; d[o + 1] = px[i + 1]; d[o + 2] = px[i + 2];
      if (alpha) d[o + 3] = px[i + 3];
    }
    // Horizontal differencing, last pixel first.
    const rb = width * spp;
    for (let r = 0; r < n; r++) for (let i = r * rb + rb - 1; i >= r * rb + spp; i--) d[i] = (d[i] - d[i - spp]) & 255;
    const coded = lzwEncode(d);
    const len = coded.reduce((s, p) => s + p.length, 0);
    offsets.push(at);
    counts.push(len);
    parts.push(...coded);
    at += len;
    if (len & 1) { parts.push(new Uint8Array(1)); at++; } // word-align what follows
  }
  if (at + 4096 + 8 * offsets.length > 0xffffffff) throw new Error('too big for a TIFF (over 4 GB)');
  // The IFD: [tag, type, count, value or [values]] sorted by tag.
  const S = 3, L = 4, R = 5;
  const fields = [
    [T.ImageWidth, L, 1, width], [T.ImageLength, L, 1, height],
    [T.BitsPerSample, S, spp, Array(spp).fill(8)], [T.Compression, S, 1, 5], [T.Photometric, S, 1, 2],
    [T.StripOffsets, L, offsets.length, offsets], [T.SamplesPerPixel, S, 1, spp], [T.RowsPerStrip, L, 1, strip],
    [T.StripByteCounts, L, counts.length, counts], [282, R, 1, [72, 1]], [283, R, 1, [72, 1]],
    [T.PlanarConfig, S, 1, 1], [296, S, 1, 2], [T.Predictor, S, 1, 2],
    ...(alpha ? [[T.ExtraSamples, S, 1, 2]] : []),
  ];
  const ifdSize = 2 + fields.length * 12 + 4;
  let extra = at + ifdSize;
  const head = new DataView(new ArrayBuffer(8));
  head.setUint16(0, 0x4949, true);
  head.setUint16(2, 42, true);
  head.setUint32(4, at, true);
  const ifd = new DataView(new ArrayBuffer(ifdSize));
  const blobs = [];
  ifd.setUint16(0, fields.length, true);
  fields.forEach(([tag, type, count, value], k) => {
    const e = 2 + k * 12;
    ifd.setUint16(e, tag, true);
    ifd.setUint16(e + 2, type, true);
    ifd.setUint32(e + 4, count, true);
    const vals = Array.isArray(value) ? value : [value];
    const size = type === S ? 2 : 4;
    const bytes = vals.length * size;
    const target = bytes <= 4 ? ifd : new DataView(new ArrayBuffer(bytes));
    const base = bytes <= 4 ? e + 8 : 0;
    vals.forEach((v, i) => (size === 2 ? target.setUint16(base + i * 2, v, true) : target.setUint32(base + i * 4, v, true)));
    if (bytes > 4) {
      ifd.setUint32(e + 8, extra, true);
      blobs.push(target);
      extra += bytes;
    }
  });
  return new Blob([head, ...parts, ifd, ...blobs], { type: 'image/tiff' });
}
