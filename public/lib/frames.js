// The frames of an animated GIF, APNG or animated WebP, for the `frames` op;
// also the pages of a TIFF and the images of an ICO / CUR / ICNS, which are items of
// their own size, never combined (`kind`: 'pages' or 'icons'); and the layers
// of an OpenRaster or Photoshop file (`kind`: 'layers'), each placed on the image's canvas
// but not combined: the merged image the file stores is the combined one.
// No DOM: the frames are drawn on an OffscreenCanvas, which a worker has too.
// See docs/todo/images.md, "Phase 7".
//
//   const anim = await readFrames(file);   // { format, label, kind, width, height, loop, frames, notes }
//   const maker = framePngs(anim);         // maker.png(i): Promise<Blob>, frame i as a PNG
//   for await (const { index, blob } of maker.all()) …
//   await framePng(file, 3)                // frame 3 (or 'last') as a PNG, for convert -f
//
// Each file is split into one-frame files that the browser decodes itself, so
// no LZW / deflate / VP8 decoder is needed here:
// - GIF: the header and global palette, the frame's graphic control extension
//   and image descriptor (moved to 0,0, the screen made the frame's size),
//   then its local palette and LZW data as they are.
// - APNG: a PNG per fcTL. IHDR gets the frame's size, the chunks before the
//   first IDAT (PLTE, tRNS, gAMA, …) are copied, and the frame's fdAT chunks
//   become IDAT with their sequence number taken off and the CRC recomputed
//   (libpng refuses a critical chunk with a bad CRC).
// - WebP: a RIFF WEBP per ANMF, holding its VP8L, or VP8 behind a VP8X with
//   the alpha flag when an ALPH chunk comes first.
// - ICO / CUR: a PNG entry is a PNG file as it is; a BMP one (a DIB with an
//   AND mask) becomes an ICO of that one image, its palette padded to full size.
// - ICNS: lib/icns.js; its PNGs as they are, the older kinds decoded there.
// - CR3: lib/cr3.js; its JPEGs as they are, but for the EXIF that turns them (`kind`: 'pages').
// - DDS: lib/dds.js; a cube map's faces, an array's layers, a volume's slices (`kind`: 'images').
// - OpenEXR: lib/exr.js; its layers, parts and lone channels, as `images` too.
// - TIFF: lib/tiff.js decodes the page itself (the browser can't).
// - OpenRaster: a zip; stack.xml lists the layer PNGs, top first, with their
//   offsets, opacity, mode and visibility; nested <stack>s are groups.
// - Photoshop: lib/psd.js reads the layer records and decodes each layer's
//   channels itself.
// The one-frame files are Blobs made of slices of the original, so nothing is copied.
//
// Combining them is the formats' own rule: draw each frame at its offset
// (laid over what's there, or replacing it: blend), show the canvas, then
// dispose: leave it, clear the frame's rectangle to transparent, or put back
// what was there before. Browsers clear to transparent rather than to a GIF's
// background colour or WebP's ANIM colour, and so does this.
//
// Only one canvas is held, plus the saved rectangle for "previous": frames are
// made one at a time, in order, and handed on.

import { CRC_INIT, crc32Update, crc32Final } from './crc32.js';
import { tooBig, isIco } from './image.js';
import { zipImageType } from './magic.js';

/** The most frames a file may have (each needs a decode and a canvas pass). */
export const MAX_FRAMES = 10000;

const str = (b, at, n) => String.fromCharCode(...b.subarray(at, at + n));
const be32 = (b, i) => ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
const be16 = (b, i) => (b[i] << 8) | b[i + 1];
const le16 = (b, i) => b[i] | (b[i + 1] << 8);
const le24 = (b, i) => b[i] | (b[i + 1] << 8) | (b[i + 2] << 16);
const le32 = (b, i) => (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0;
const u32be = (v) => new Uint8Array([v >>> 24, (v >>> 16) & 255, (v >>> 8) & 255, v & 255]);
const u32le = (v) => new Uint8Array([v & 255, (v >>> 8) & 255, (v >>> 16) & 255, v >>> 24]);
const u24le = (v) => new Uint8Array([v & 255, (v >>> 8) & 255, (v >>> 16) & 255]);
const ascii = (s) => new TextEncoder().encode(s);

/**
 * A Blob of `parts` (byte arrays and slices of the file) with the byte arrays
 * next to each other joined. Firefox's createImageBitmap refuses a WebP whose
 * first part is 'RIFF' alone (it seems to sniff the format from that part).
 */
function joined(parts, type) {
  const out = [];
  let run = [];
  const flush = () => {
    if (!run.length) return;
    const n = run.reduce((k, p) => k + p.length, 0);
    const bytes = new Uint8Array(n);
    let at = 0;
    for (const p of run) { bytes.set(p, at); at += p.length; }
    out.push(bytes);
    run = [];
  };
  for (const p of parts) {
    if (p instanceof Uint8Array) run.push(p);
    else { flush(); out.push(p); }
  }
  flush();
  return new Blob(out, { type });
}

function tooMany(n) {
  if (n > MAX_FRAMES) throw new Error(`more than ${MAX_FRAMES} frames: too many to list`);
}

/**
 * A frame: { x, y, w, h (its rectangle on the canvas), delay (ms, as stored),
 * dispose ('none' | 'background' | 'previous'), blend ('over' | 'source'),
 * data (a Blob of a one-frame image the browser decodes, or null for an empty frame) }.
 * A page or icon also has: stored (how the file keeps it: 'LZW, RGB, 8-bit',
 * 'PNG, 32-bit'; an icon's bits a pixel in `bits`), note ('thumbnail', a
 * page name, a cursor's hotspot), and
 * error (why it can't be decoded, or null); a TIFF page has decode() in place
 * of data: { width, height, pixels (RGBA) }.
 * A layer also has: name (its path, groups as folders, without '.png'),
 * opacity (0-1), mode ('normal', 'multiply', …), hidden, and merged (true for
 * the file's own combined image, listed first), and load() in place of data:
 * a Promise of the layer's PNG, read from the zip.
 */
const frame = (f) => ({ x: 0, y: 0, delay: 0, dispose: 'none', blend: 'over', data: null, ...f });

/**
 * Read the frame list of a GIF, PNG (APNG) or WebP. A still image is one frame.
 *   { format: 'gif' | 'png' | 'webp', label ('GIF', 'APNG', 'PNG', 'WebP'),
 *     kind: 'animation', width, height (the canvas), loop (0: forever; GIF:
 *     repeats after the first play; APNG / WebP: plays in all; null: no loop
 *     count, plays once), frames, notes: [short phrases: a cut-off file, odd delays] }
 * A TIFF ('tif', kind 'pages'; so is a Canon raw's previews, 'cr3'), ICO / CUR ('ico', kind 'icons') or ICNS ('icns', the same) gives its
 * pages or images as frames, each its own size at 0,0 (so does a DDS: 'dds', kind 'images', each with a
 * `name`; `group` is 'cube map', 'array', 'volume' or ''; and an OpenEXR file, 'exr', `group` 'layers' or ''); width and height are
 * the largest one's. An OpenRaster file ('ora', kind 'layers') gives its merged
 * image and then its layers, bottom first, at their offsets on its canvas; so
 * does a Photoshop file ('psd', label 'Photoshop' or 'Photoshop PSB').
 * Throws for another format, or a canvas too big to draw.
 */
export async function readFrames(blob) {
  const start = new Uint8Array(await blob.slice(0, 128).arrayBuffer());
  const magic = str(start, 0, 4);
  if (['II*\0', 'MM\0*', 'II+\0', 'MM\0+'].includes(magic)) {
    return pages(await tiffFrames(blob, await import('./tiff.js')));
  }
  if (magic === 'icns') return pages(await icnsFrames(blob));
  if (str(start, 4, 8) === 'ftypcrx ') return pages(await cr3Frames(blob));
  if (magic === 'DDS ') return pages(await ddsFrames(blob, await import('./dds.js')));
  if (magic === 'v/1\x01') return pages(await exrFrames(blob, await import('./exr.js')));
  if (magic === '8BPS') return psdFrames(blob, await import('./psd.js'));
  if (magic === 'PK\x03\x04') {
    const type = zipImageType(start);
    if (type === 'ora') return oraFrames(blob);
    if (type === 'kra') throw new Error("Krita keeps its layers in its own tiled format, which isn't read: convert takes its merged image");
  }
  const b = new Uint8Array(await blob.arrayBuffer());
  let anim;
  if (str(b, 0, 6) === 'GIF87a' || str(b, 0, 6) === 'GIF89a') anim = gifFrames(blob, b);
  else if (be32(b, 0) === 0x89504e47 && be32(b, 4) === 0x0d0a1a0a) anim = pngFrames(blob, b);
  else if (str(b, 0, 4) === 'RIFF' && str(b, 8, 4) === 'WEBP') anim = webpFrames(blob, b);
  else if (isIco(b)) return pages(icoFrames(blob, b));
  else throw new Error('not a file this reads frames from (GIF, APNG, WebP, TIFF, CR3, ICO, ICNS, DDS, EXR, OpenRaster or Photoshop)');
  anim.kind = 'animation';
  if (!anim.frames.length) throw new Error(`this ${anim.label} has no frames`);
  const big = tooBig(anim.width, anim.height);
  if (big) throw new Error(big);
  if (!anim.width || !anim.height) throw new Error(`this ${anim.label} has no size`);
  return anim;
}

// ---------------------------------------------------------------- GIF

const GIF_DISPOSE = ['none', 'none', 'background', 'previous']; // 4-7 are undefined: treated as 0

function gifFrames(blob, b) {
  const notes = [];
  let width = le16(b, 6), height = le16(b, 8);
  const gctSize = b[10] & 0x80 ? 3 << ((b[10] & 7) + 1) : 0;
  const head = b.slice(0, 13 + gctSize);
  head.set(ascii('GIF89a')); // a graphic control extension needs 89a
  const frames = [];
  let loop = null;
  let gce = null; // the graphic control extension for the next image
  let i = 13 + gctSize;
  /** The end of the sub-blocks starting at j (after the 0 terminator), or -1 if the file ends first. */
  const blocksEnd = (j) => {
    while (j < b.length && b[j]) j += b[j] + 1;
    return j < b.length ? j + 1 : -1;
  };
  let cut = false;
  while (i < b.length) {
    const t = b[i];
    if (t === 0x21) {
      const label = b[i + 1];
      const end = blocksEnd(i + 2);
      if (end < 0) { cut = true; break; }
      if (label === 0xf9 && b[i + 2] === 4) gce = b.slice(i, i + 8);
      else if (label === 0xff && b[i + 2] === 11 && /^(NETSCAPE2\.0|ANIMEXTS1\.0)$/.test(str(b, i + 3, 11))
        && b[i + 14] >= 3 && b[i + 15] === 1) loop = le16(b, i + 16);
      i = end;
    } else if (t === 0x2c) {
      if (i + 10 > b.length) { cut = true; break; }
      const x = le16(b, i + 1), y = le16(b, i + 3), w = le16(b, i + 5), h = le16(b, i + 7);
      const packed = b[i + 9];
      const lct = packed & 0x80 ? 3 << ((packed & 7) + 1) : 0;
      const data = i + 10 + lct + 1; // after the LZW minimum code size
      const end = data <= b.length ? blocksEnd(data) : -1;
      if (end < 0) { cut = true; break; }
      tooMany(frames.length + 1);
      const flags = gce ? gce[3] : 0;
      const desc = b.slice(i, i + 10);
      desc.set([0, 0, 0, 0], 1); // at 0,0 of a screen its own size
      const screen = head.slice(0, 13 + gctSize);
      screen.set([w & 255, w >> 8, h & 255, h >> 8], 6);
      let control = null;
      if (gce) {
        control = gce.slice();
        control[3] &= 0x01; // keep the transparency flag; disposal and user input mean nothing in one frame
      }
      frames.push(frame({
        x, y, w, h,
        delay: (gce ? le16(gce, 4) : 0) * 10,
        dispose: GIF_DISPOSE[(flags >> 2) & 7] || 'none',
        data: w && h ? joined([screen, ...(control ? [control] : []), desc, blob.slice(i + 10, end), new Uint8Array([0x3b])], 'image/gif') : null,
      }));
      gce = null;
      i = end;
    } else {
      break; // the trailer (0x3b), or junk after the last frame
    }
  }
  if (cut) notes.push(frames.length ? 'the file is cut off: the last frame is missing' : 'the file is cut off');
  // A screen of 0 × 0 (some writers): the frames' own extent.
  if (!width || !height) {
    width = Math.max(0, ...frames.map((f) => f.x + f.w));
    height = Math.max(0, ...frames.map((f) => f.y + f.h));
  }
  if (frames.length > 1 && frames.some((f) => f.delay <= 10)) notes.push('browsers play a delay of 0 or 10 ms as 100 ms');
  return { format: 'gif', label: 'GIF', width, height, loop, frames, notes };
}

// ---------------------------------------------------------------- APNG

const APNG_DISPOSE = ['none', 'background', 'previous'];

/** A PNG chunk: length, type, data, CRC over type + data. `data` is a Blob (a slice) or bytes; `bytes` the same data as bytes. */
function chunk(type, data, bytes = data) {
  const t = ascii(type);
  const crc = crc32Final(crc32Update(crc32Update(CRC_INIT, t), bytes));
  return [u32be(bytes.length), t, data, u32be(crc)];
}

function pngFrames(blob, b) {
  const notes = [];
  const sig = b.subarray(0, 8);
  let ihdr = null;
  let loop = null;
  let animated = false;
  const shared = []; // chunks before the first IDAT, copied into every frame
  const frames = [];
  let cur = null;     // { fctl, parts }
  let seenIdat = false;
  let defaultImage = []; // IDAT chunks of the image shown by viewers that don't animate
  let cut = false;
  for (let i = 8; ;) {
    if (i + 12 > b.length) { cut = true; break; }
    const len = be32(b, i);
    const type = str(b, i + 4, 4);
    const data = i + 8;
    const end = data + len + 4;
    if (end > b.length) { cut = true; break; }
    const whole = blob.slice(i, end);
    if (type === 'IHDR') ihdr = b.slice(data, data + 13);
    else if (type === 'acTL') { animated = true; loop = be32(b, data + 4); }
    else if (type === 'fcTL') {
      if (len < 26) throw new Error('this APNG has a broken frame header (fcTL)');
      tooMany(frames.length + 1);
      const num = be16(b, data + 20), den = be16(b, data + 22) || 100;
      cur = {
        f: frame({
          w: be32(b, data + 4), h: be32(b, data + 8), x: be32(b, data + 12), y: be32(b, data + 16),
          delay: Math.round(num * 1000 / den),
          dispose: APNG_DISPOSE[b[data + 24]] || 'none',
          blend: b[data + 25] === 1 ? 'over' : 'source',
        }),
        parts: [],
      };
      frames.push(cur);
    } else if (type === 'IDAT') {
      seenIdat = true;
      if (cur) cur.parts.push(whole);
      else defaultImage.push(whole);
    } else if (type === 'fdAT') {
      if (cur && len >= 4) cur.parts.push(...chunk('IDAT', blob.slice(data + 4, data + len), b.subarray(data + 4, data + len)));
    } else if (type === 'IEND') break;
    else if (!seenIdat) shared.push(whole); // PLTE, tRNS, gAMA, iCCP, …: every frame needs them
    i = end;
  }
  if (!ihdr) throw new Error('this PNG has no IHDR chunk');
  const label = animated ? 'APNG' : 'PNG';
  const width = be32(ihdr, 0), height = be32(ihdr, 4);
  if (cut) notes.push('the file is cut off');
  if (!animated) {
    return { format: 'png', label, width, height, loop: null, frames: [frame({ w: width, h: height, data: blob })], notes };
  }
  if (defaultImage.length) notes.push("the first image isn't part of the animation: not listed");
  const iend = chunk('IEND', new Uint8Array(0));
  const list = [];
  for (const { f, parts } of frames) {
    if (!parts.length) {
      if (cut) continue; // the frame's data was in the part that's missing
      list.push(f);      // a frame with no data: nothing drawn, its delay still counts
      continue;
    }
    const head = ihdr.slice();
    head.set(u32be(f.w), 0);
    head.set(u32be(f.h), 4);
    f.data = joined([sig, ...chunk('IHDR', head), ...shared, ...parts, ...iend], 'image/png');
    list.push(f);
  }
  // The spec: a first frame disposed to "previous" is disposed to the background.
  if (list[0]?.dispose === 'previous') list[0].dispose = 'background';
  return { format: 'png', label, width, height, loop, frames: list, notes };
}

// ---------------------------------------------------------------- WebP

/** A RIFF chunk, padded to an even length: header, data (a Blob slice or bytes), pad. */
function riffChunk(type, data, size) {
  return [ascii(type), u32le(size), data, ...(size & 1 ? [new Uint8Array(1)] : [])];
}
const riffSize = (size) => 8 + size + (size & 1);

function webpFrames(blob, b) {
  const notes = [];
  let width = 0, height = 0, loop = null, animated = false;
  const frames = [];
  let still = null; // a VP8 / VP8L at the top level: not animated
  let cut = false;
  for (let i = 12; i + 8 <= b.length;) {
    const type = str(b, i, 4);
    const size = le32(b, i + 4);
    const data = i + 8;
    if (data + size > b.length) { cut = true; break; }
    if (type === 'VP8X') {
      animated = !!(b[data] & 0x02);
      width = le24(b, data + 4) + 1;
      height = le24(b, data + 7) + 1;
    } else if (type === 'ANIM') {
      loop = le16(b, data + 4);
    } else if (type === 'ANMF' && size >= 16) {
      tooMany(frames.length + 1);
      const flags = b[data + 15];
      const f = frame({
        x: le24(b, data) * 2, y: le24(b, data + 3) * 2, w: le24(b, data + 6) + 1, h: le24(b, data + 9) + 1,
        delay: le24(b, data + 12),
        dispose: flags & 1 ? 'background' : 'none',
        blend: flags & 2 ? 'source' : 'over',
      });
      let alph = null, image = null;
      for (let j = data + 16; j + 8 <= data + size;) {
        const t = str(b, j, 4), n = le32(b, j + 4);
        if (j + 8 + n > data + size) break;
        if (t === 'ALPH') alph = [j + 8, n];
        else if (t === 'VP8 ' || t === 'VP8L') { image = [t, j + 8, n]; break; }
        j += riffSize(n);
      }
      if (image) {
        const [t, at, n] = image;
        const parts = [];
        if (t === 'VP8 ' && alph) {
          // A lossy frame with alpha: VP8X (the alpha flag, the frame's size), then ALPH and VP8.
          const vp8x = new Uint8Array(10);
          vp8x[0] = 0x10;
          vp8x.set(u24le(f.w - 1), 4);
          vp8x.set(u24le(f.h - 1), 7);
          parts.push(...riffChunk('VP8X', vp8x, 10), ...riffChunk('ALPH', blob.slice(alph[0], alph[0] + alph[1]), alph[1]));
        }
        parts.push(...riffChunk(t, blob.slice(at, at + n), n));
        const body = parts.reduce((s, p) => s + (p.size ?? p.length), 0);
        f.data = joined([ascii('RIFF'), u32le(4 + body), ascii('WEBP'), ...parts], 'image/webp');
      }
      frames.push(f);
    } else if (type === 'VP8 ' || type === 'VP8L') {
      still = true;
    }
    i += riffSize(size);
  }
  if (cut) notes.push(frames.length ? 'the file is cut off: the last frame is missing' : 'the file is cut off');
  if (!animated) {
    if (!still && !width) throw new Error('this WebP has no image in it');
    // A still WebP: the browser reads its size, so it isn't parsed here.
    const size = width ? [width, height] : webpStillSize(b);
    return { format: 'webp', label: 'WebP', width: size[0], height: size[1], loop: null, frames: [frame({ w: size[0], h: size[1], data: blob })], notes };
  }
  return { format: 'webp', label: 'WebP', width, height, loop, frames, notes };
}

/** A simple (VP8 / VP8L, no VP8X) WebP's size. */
function webpStillSize(b) {
  if (str(b, 12, 4) === 'VP8L') {
    const bits = le32(b, 21);
    return [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1];
  }
  return [le16(b, 26) & 0x3fff, le16(b, 28) & 0x3fff];
}

// ---------------------------------------------------------------- TIFF pages, ICO images

/** A page list's checks: some pages, none too big to draw (those get an error), the canvas the largest. */
function pages(anim) {
  if (!anim.frames.length) throw new Error(`this ${anim.label} has no ${anim.kind === 'pages' ? 'pages' : 'images'}`);
  for (const f of anim.frames) f.error ||= tooBig(f.w, f.h)?.replace('to convert', 'to draw') || null;
  const largest = anim.frames.reduce((a, f) => (f.w * f.h > a.w * a.h ? f : a));
  return { ...anim, width: largest.w, height: largest.h, loop: null };
}

async function tiffFrames(blob, tiff) {
  const list = await tiff.tiffPages(blob, MAX_FRAMES), label = (await tiff.tiffInfo(blob)).label;
  tooMany(list.length);
  // Every page decodes from the whole file: read it once, when the first one is asked for.
  let bytes = null;
  const all = () => (bytes ??= blob.arrayBuffer().then((a) => new Uint8Array(a)));
  const check = (w, h) => {
    const big = tooBig(w, h);
    if (big) throw new Error(big);
  };
  const frames = list.map((p, k) => frame({
    w: p.width, h: p.height,
    stored: [p.compression, p.colour, `${p.depth}-bit`, p.alpha && 'alpha'].filter(Boolean).join(', '),
    note: [p.kind, p.name].filter(Boolean).join(', '),
    error: p.unsupported && `can't decode it: ${p.unsupported}`,
    decode: async () => tiff.readTiff(await all(), check, k),
  }));
  return { format: 'tif', label, kind: 'pages', frames, notes: [] };
}

function icoFrames(blob, b) {
  const cursor = le16(b, 2) === 2;
  const label = cursor ? 'CUR' : 'ICO';
  const n = le16(b, 4);
  const frames = [];
  const notes = [];
  for (let k = 0; k < n; k++) {
    const e = 6 + 16 * k;
    if (e + 16 > b.length) { notes.push('the file is cut off'); break; }
    const size = le32(b, e + 8), at = le32(b, e + 12);
    let w = b[e] || 256, h = b[e + 1] || 256;
    const f = frame({ w, h });
    if (cursor) f.note = `hotspot ${le16(b, e + 4)},${le16(b, e + 6)}`;
    if (at + size > b.length || size < 40) {
      f.error = at >= b.length ? 'its data is missing (the file is cut off?)' : at + size > b.length ? 'its data is cut off' : 'its data is too short';
      f.stored = '';
      frames.push(f);
      continue;
    }
    if (be32(b, at) === 0x89504e47) {
      // Windows Vista and later: a whole PNG file. Its own header has the real size.
      f.w = be32(b, at + 16);
      f.h = be32(b, at + 20);
      const depth = b[at + 24], colour = b[at + 25];
      const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colour] || 1;
      f.bits = depth * channels;
      f.stored = `PNG, ${colour === 3 ? `${depth}-bit palette` : `${f.bits}-bit`}`;
      f.data = blob.slice(at, at + size, 'image/png');
    } else {
      // A DIB (BITMAPINFOHEADER, height doubled for the AND mask): the browser
      // reads it inside an ICO, so it gets one of its own with this image only.
      const bits = le16(b, at + 14);
      const dw = le32(b, at + 4), dh = le32(b, at + 8) >>> 1;
      if (dw && dh) { f.w = dw; f.h = dh; }
      f.bits = bits;
      f.stored = `BMP, ${bits}-bit`;
      let parts = [blob.slice(at, at + size)];
      // A palette shorter than 2^bits (biClrUsed): Firefox's ICO decoder reads a
      // whole one anyway, so the pixels come out shifted. Pad it to 2^bits.
      const hsize = le32(b, at), used = le32(b, at + 32);
      if (bits <= 8 && used && used < 1 << bits && hsize >= 40 && at + hsize + used * 4 <= at + size) {
        const head = b.slice(at, at + hsize);
        head.set(u32le(0), 32);
        const palette = new Uint8Array((1 << bits) * 4);
        palette.set(b.subarray(at + hsize, at + hsize + used * 4));
        parts = [head, palette, blob.slice(at + hsize + used * 4, at + size)];
      }
      const length = parts.reduce((n, p) => n + (p.size ?? p.length), 0);
      const dir = b.slice(0, 22);
      dir.set([0, 0, 1, 0, 1, 0], 0);         // an icon (a cursor's hotspot fields would be read as planes and bits)
      dir.set(b.subarray(e, e + 4), 6);       // width, height, colours, reserved
      dir.set([1, 0, bits & 255, bits >> 8], 10);
      dir.set(u32le(length), 14);
      dir.set(u32le(22), 18);
      f.data = joined([dir, ...parts], 'image/x-icon');
    }
    frames.push(f);
  }
  return { format: 'ico', label, kind: 'icons', frames, notes };
}

/** A macOS .icns: lib/icns.js lists its images. `scale` 2 is an @2x image: twice the size it's drawn at. */
async function icnsFrames(blob) {
  const { images, notes } = await (await import('./icns.js')).icnsImages(blob);
  const frames = images.map(({ type, ...f }) => frame({ ...f, note: f.scale > 1 ? `${f.w / 2} × ${f.h / 2} @2x` : '' }));
  return { format: 'icns', label: 'ICNS', kind: 'icons', frames, notes };
}

/** A Canon .cr3: lib/cr3.js lists its previews and raw images, largest preview first. */
async function cr3Frames(blob) {
  const { images, notes } = await (await import('./cr3.js')).cr3Images(blob);
  return { format: 'cr3', label: 'Canon raw (CR3)', kind: 'pages', frames: images.map(({ raw, ...f }) => frame(f)), notes };
}

/** A DDS texture's images at their full size: a cube map's faces are named px, nx, … (+X, -X), as 3D tools do. */
async function ddsFrames(blob, dds) {
  const t = await dds.ddsInfo(blob);
  if (t.unsupported) throw new Error(`DDS, ${t.width} × ${t.height}: can't read it: ${t.unsupported}`);
  const check = (w, h) => {
    const big = tooBig(w, h);
    if (big) throw new Error(big);
  };
  const frames = t.images.map((m, k) => frame({
    w: t.width, h: t.height, name: m.name, stored: t.stored,
    note: [m.note, m.cut && 'cut off'].filter(Boolean).join(', '),
    decode: () => dds.readDds(blob, check, k),
  }));
  return { format: 'dds', label: 'DDS', kind: 'images', group: t.kind, frames, notes: [
    t.images.length < t.wanted && `the file is cut off: it should have ${t.wanted} images`,
    t.mips > 1 && `its smaller copies (${t.mips - 1} mip level${t.mips === 2 ? '' : 's'}) aren't listed`,
    t.linear && 'linear light made sRGB, clipped to 0-1'].filter(Boolean) };
}

/** An OpenEXR file's layers, parts and lone channels, the likeliest picture first. */
async function exrFrames(blob, exr) {
  const { images, levels } = await exr.exrInfo(blob);
  const check = (w, h) => {
    const big = tooBig(w, h);
    if (big) throw new Error(big);
  };
  const frames = images.map((m, k) => frame({
    w: m.width, h: m.height, name: m.name, stored: m.stored, note: m.note, alpha: m.alpha, depth: m.depth,
    error: m.error && `can't decode it: ${m.error}`,
    decode: () => exr.readExr(blob, check, k),
  }));
  return { format: 'exr', label: 'OpenEXR', kind: 'images', group: frames.length > 1 ? 'layers' : '', frames, notes: [
    images.some((m) => m.missing) && 'the file is cut off or unfinished: what it lacks is left blank',
    levels && "its smaller copies aren't listed",
    images.some((m) => m.primaries) && 'its own colour primaries: colours not converted',
    'linear light made sRGB, clipped to 0-1'].filter(Boolean) };
}

// ---------------------------------------------------------------- OpenRaster layers

/** The most of stack.xml read. */
const STACK_MAX = 8 << 20;

const XML_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unescapeXml = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) => (e[0] === '#'
  ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1)))
  : XML_ENTITIES[e] ?? m));

/** An element's attributes, as a Map of name -> unescaped value. */
function attributes(tag) {
  const out = new Map();
  for (const m of tag.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) out.set(m[1], unescapeXml(m[2] ?? m[3]));
  return out;
}

/** A layer or group name, made safe as one part of a path. */
const pathPart = (s, dflt) => s.replace(/[\\/<>:"|?*\x00-\x1f]/g, '_').replace(/^\.+$/, '_').trim() || dflt;

/**
 * The <layer>s of an OpenRaster stack.xml, top first: { name (the path,
 * groups as folders), src, x, y, opacity, mode, hidden (itself or a group
 * it's in) }. No DOM (a worker has none): its few elements are found by pattern.
 */
export function oraStack(xml) {
  const layers = [];
  const groups = []; // { name, hidden } for each open <stack>; the outermost is the image's own
  for (const m of xml.matchAll(/<(\/?)(stack|layer)\b([^>]*?)(\/?)>/g)) {
    const [, close, el, attrs, empty] = m;
    if (close) { if (el === 'stack') groups.pop(); continue; }
    const a = attributes(attrs);
    const hidden = a.get('visibility') === 'hidden';
    if (el === 'stack') {
      if (!empty) groups.push({ name: pathPart(a.get('name') || '', 'group'), hidden });
      continue;
    }
    const inside = groups.slice(1);
    const num = (k, d) => (Number.isFinite(Number(a.get(k))) && a.get(k) !== '' && a.has(k) ? Number(a.get(k)) : d);
    layers.push({
      name: [...inside.map((g) => g.name), pathPart(a.get('name') || '', 'layer')].join('/'),
      src: a.get('src') || '',
      x: Math.round(num('x', 0)), y: Math.round(num('y', 0)),
      opacity: Math.min(1, Math.max(0, num('opacity', 1))),
      mode: (a.get('composite-op') || 'svg:src-over').replace(/^svg:/, '').replace(/^src-over$/, 'normal'),
      hidden: hidden || inside.some((g) => g.hidden),
    });
  }
  return layers;
}

async function oraFrames(blob) {
  const { readZip, entryBlob, peekEntry } = await import('./zip.js');
  let entries;
  try {
    entries = await readZip(blob);
  } catch {
    throw new Error("can't read this OpenRaster file: it's a damaged or cut-off zip");
  }
  const byName = new Map(entries.map((e) => [e.name, e]));
  const list = byName.get('stack.xml');
  if (!list) throw new Error('this OpenRaster file has no layer list (stack.xml)');
  if (list.size > STACK_MAX) throw new Error(`this OpenRaster file's layer list is over ${STACK_MAX >> 20} MB`);
  const xml = await (await entryBlob(blob, list)).text();
  const size = xml.match(/<image\b([^>]*)>/);
  const image = size ? attributes(size[1]) : new Map();
  const width = Number(image.get('w')) || 0, height = Number(image.get('h')) || 0;
  const stack = oraStack(xml);
  tooMany(stack.length + 1);
  const notes = [];
  /** A PNG entry's size, from its IHDR: [w, h], or a reason it can't be read. */
  const pngSize = async (e) => {
    try {
      const b = await peekEntry(blob, e, 24);
      if (be32(b, 0) !== 0x89504e47 || str(b, 12, 4) !== 'IHDR') return "it isn't a PNG";
      return [be32(b, 16), be32(b, 20)];
    } catch (err) {
      return `can't read it: ${err?.message || err}`;
    }
  };
  const frames = [];
  const merged = byName.get('mergedimage.png');
  if (merged) {
    const s = await pngSize(merged);
    frames.push(frame({ w: width, h: height, merged: true, name: 'merged', mode: '', opacity: 1, hidden: false,
      ...(Array.isArray(s) ? { w: s[0], h: s[1], load: () => entryBlob(blob, merged) } : { error: `mergedimage.png: ${s}` }) }));
  } else notes.push('no merged image (mergedimage.png, required since OpenRaster 0.0.5)');
  // stack.xml is top first; the list is bottom first, as the layers are drawn.
  for (const l of stack.reverse()) {
    const f = frame({ x: l.x, y: l.y, w: 0, h: 0, name: l.name, opacity: l.opacity, mode: l.mode, hidden: l.hidden });
    const e = byName.get(l.src.replace(/^\.?\//, ''));
    if (!e) f.error = l.src ? `its file ${l.src} isn't in the zip` : 'it names no file';
    else {
      const s = await pngSize(e);
      if (Array.isArray(s)) {
        [f.w, f.h] = s;
        f.load = () => entryBlob(blob, e); // read from the zip when it's drawn
      } else f.error = s;
    }
    frames.push(f);
  }
  if (!frames.length) throw new Error('this OpenRaster file has no layers');
  const w = width || Math.max(...frames.map((f) => f.x + f.w)), h = height || Math.max(...frames.map((f) => f.y + f.h));
  const big = tooBig(w, h);
  if (big) throw new Error(big.replace('to convert', 'to draw'));
  for (const f of frames) f.error ||= tooBig(f.w, f.h)?.replace('to convert', 'to draw') || null;
  return { format: 'ora', label: 'OpenRaster', kind: 'layers', width: w, height: h, loop: null, frames, notes };
}

// ---------------------------------------------------------------- Photoshop layers

async function psdFrames(blob, psd) {
  const { info, layers } = await psd.psdLayers(blob);
  tooMany(layers.length + 1);
  const { width, height } = info;
  const big = tooBig(width, height);
  if (big) throw new Error(big.replace('to convert', 'to draw'));
  const check = (w, h) => {
    const b = tooBig(w, h);
    if (b) throw new Error(b);
  };
  // The merged image is real only when it was saved with "Maximize compatibility".
  const why = !info.real ? 'saved without "Maximize compatibility": no real merged image in the file' : info.unsupported;
  const frames = [frame({ w: width, h: height, merged: true, name: 'merged', mode: '', opacity: 1, hidden: false,
    error: why && `can't decode it: ${why}`, decode: () => psd.readPsd(blob, check) })];
  for (const l of layers) {
    const { decode, ...rest } = l;
    frames.push(frame({ ...rest, error: l.error || tooBig(l.w, l.h)?.replace('to convert', 'to draw') || null, decode }));
  }
  const notes = [];
  if (!layers.length) notes.push('no layers: a flattened file');
  return { format: 'psd', label: info.psb ? 'Photoshop PSB' : 'Photoshop', kind: 'layers', width, height, depth: info.depth, loop: null, frames, notes };
}

// ---------------------------------------------------------------- drawing

/** Total play time, in ms (as stored). */
export const duration = (anim) => anim.frames.reduce((n, f) => n + f.delay, 0);

/** How it plays, in words: 'loops forever', 'plays once', 'plays 3 times'. */
export function loopText(anim) {
  if (anim.frames.length < 2) return '';
  const n = playCount(anim);
  return n === Infinity ? 'loops forever' : n === 1 ? 'plays once' : `plays ${n} times`;
}

/** How many times it plays (Infinity: forever). A GIF counts its repeats after the first play. */
export const playCount = (anim) => (anim.loop === 0 ? Infinity : anim.loop == null ? 1 : anim.format === 'gif' ? anim.loop + 1 : anim.loop);

/** A frame's delay as browsers play it: 0 or 10 ms is played as 100 ms (Firefox and Chrome, every format). */
export const playedDelay = (f) => (f.delay <= 10 ? 100 : f.delay);

/**
 * The frame a browser shows `ms` after it started playing the animation:
 * delays as browsers play them, the loop count kept (after the last play the
 * last frame stays). An estimate: a browser may fall behind on a slow page.
 */
export function frameAt(anim, ms) {
  const n = anim.frames.length;
  const total = anim.frames.reduce((s, f) => s + playedDelay(f), 0);
  if (n < 2 || ms >= playCount(anim) * total) return n - 1;
  let t = ms % total;
  for (let i = 0; i < n; i++) {
    t -= playedDelay(anim.frames[i]);
    if (t < 0) return i;
  }
  return n - 1;
}

function needCanvas() {
  if (typeof createImageBitmap === 'undefined' || typeof OffscreenCanvas === 'undefined') {
    throw new Error("this browser can't draw frames (no OffscreenCanvas)");
  }
}

function context(w, h) {
  const ctx = new OffscreenCanvas(w, h).getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error(`can't make a ${w} × ${h} canvas (out of memory?)`);
  return ctx;
}

/** A frame's contact sheet label: '03 · 100 ms', a page's '03 · 640 × 480', an icon's '32 × 32', a layer's name. */
export function frameLabel(anim, i) {
  const f = anim.frames[i];
  const num = String(i + 1).padStart(Math.max(2, String(anim.frames.length).length), '0');
  const size = `${f.w} × ${f.h}`;
  if (anim.kind === 'icons') return size;
  if (anim.kind === 'images') return anim.frames[i].name;
  if (anim.kind === 'pages') return `${num} · ${size}`;
  if (anim.kind !== 'layers') return anim.frames.length > 1 ? `${num} · ${f.delay} ms` : num;
  return f.merged ? 'merged' : [f.name.split('/').pop(), f.opacity < 1 && `${Math.round(f.opacity * 100)}%`, f.hidden && 'hidden'].filter(Boolean).join(' · ');
}

/** A frame's noun, for messages: 'frame 3', 'page 3', 'image 3', 'layer 3'. */
export const itemName = (anim) => ({ pages: 'page', icons: 'image', images: 'image', layers: 'layer' }[anim.kind] || 'frame');

async function bitmap(anim, i) {
  const f = anim.frames[i];
  const what = `${itemName(anim)} ${i + 1}`;
  if (f.error) throw new Error(`${what}: ${f.error}`);
  if (f.decode) {
    // Ours (a TIFF page): its errors already say what's wrong.
    let px;
    try {
      px = await f.decode();
    } catch (e) {
      throw new Error(`${what}: ${e?.message || e}`);
    }
    return createImageBitmap(new ImageData(px.pixels, px.width, px.height));
  }
  try {
    return await createImageBitmap(f.load ? await f.load() : f.data);
  } catch (e) {
    throw new Error(`${what}: the browser couldn't decode it${e?.message ? ` (${e.message})` : ''}`);
  }
}

async function png(canvas) {
  const out = await canvas.convertToBlob({ type: 'image/png' });
  if (!out.size) throw new Error('the browser made an empty PNG (frame too big?)');
  return out;
}

/** The part of the frame's rectangle on the canvas, as [x, y, w, h], or null if none of it is. */
function onCanvas(anim, f) {
  const x0 = Math.min(f.x, anim.width), y0 = Math.min(f.y, anim.height);
  const x1 = Math.min(f.x + f.w, anim.width), y1 = Math.min(f.y + f.h, anim.height);
  return x1 > x0 && y1 > y0 ? [x0, y0, x1 - x0, y1 - y0] : null;
}

/**
 * The canvas, drawn up to some frame. One per user, since moving on changes it.
 * to(i): the canvas showing frame i (starts again from the first frame when i
 * is behind it).
 */
function composer(anim) {
  needCanvas();
  const ctx = context(anim.width, anim.height);
  let next = 0;      // the frame to draw next
  let undo = null;   // the last frame's disposal, done before the next one is drawn
  async function step() {
    undo?.();
    undo = null;
    const i = next++;
    const f = anim.frames[i];
    const r = onCanvas(anim, f);
    const saved = f.dispose === 'previous' && r ? ctx.getImageData(...r) : null;
    if (f.blend === 'source' && r) ctx.clearRect(...r);
    if (f.data && r) {
      const bm = await bitmap(anim, i);
      ctx.drawImage(bm, f.x, f.y);
      bm.close();
    }
    if (f.dispose === 'background' && r) undo = () => ctx.clearRect(...r);
    else if (saved) undo = () => ctx.putImageData(saved, r[0], r[1]);
  }
  return {
    async to(i) {
      if (i < next - 1) {
        ctx.clearRect(0, 0, anim.width, anim.height);
        next = 0;
        undo = null;
      }
      while (next <= i) await step();
      return ctx.canvas;
    },
  };
}

/** Each frame up to `end` as { index, canvas }: one canvas, showing that frame combined until the next is asked for. */
export async function* frameCanvases(anim, end = anim.frames.length) {
  const c = composer(anim);
  for (let index = 0; index < end; index++) yield { index, canvas: await c.to(index) };
}

/** Frame i as stored: its own rectangle, not combined with the frames before it. */
async function rawPng(anim, i) {
  const f = anim.frames[i];
  if (!f.data && !f.decode && !f.load && !f.error) {
    needCanvas();
    return png(context(Math.max(1, f.w), Math.max(1, f.h)).canvas);
  }
  const bm = await bitmap(anim, i);
  try {
    const ctx = context(bm.width, bm.height);
    ctx.drawImage(bm, 0, 0);
    return await png(ctx.canvas);
  } finally {
    bm.close();
  }
}

/**
 * Frames as PNG files: png(i) for one (calls are taken one at a time; moving
 * forward from the last one asked for only draws the frames in between), all()
 * an async iterator of { index, blob } over every frame, with a canvas of its
 * own. `raw`: each frame as stored, its own rectangle, not combined. Pages and
 * icons are always as stored. A layer is placed alone at its offset on a
 * transparent canvas the image's size (`raw`: as stored). all() leaves out
 * pages, icons and layers with an error.
 */
export function framePngs(anim, { raw = false } = {}) {
  const combined = anim.kind === 'animation' && !raw;
  const placedOn = anim.kind === 'layers' && !raw;
  let shared = null;
  let queue = Promise.resolve();
  const make = (i, c) => (combined ? c.to(i).then(png) : placedOn ? placed(anim, i) : rawPng(anim, i));
  return {
    png(i) {
      const job = queue.then(() => make(i, combined && (shared ??= composer(anim))));
      queue = job.catch(() => {});
      return job;
    },
    async* all() {
      const c = combined && composer(anim);
      for (let i = 0; i < anim.frames.length; i++) {
        if (anim.frames[i].error && anim.kind !== 'animation') continue;
        yield { index: i, blob: await make(i, c) };
      }
    },
  };
}

/** Layer i alone at its offset, on a transparent canvas the image's size (the part off the canvas cut away). */
async function placed(anim, i) {
  const f = anim.frames[i];
  if (f.merged) return rawPng(anim, i);
  const bm = await bitmap(anim, i);
  try {
    needCanvas();
    const ctx = context(anim.width, anim.height);
    ctx.drawImage(bm, f.x, f.y);
    return await png(ctx.canvas);
  } finally {
    bm.close();
  }
}

/**
 * `-f`'s value as typed: null (not given), a frame number from 1, or 'last'.
 * Throws a message for anything else.
 */
export function parseFrame(text) {
  const v = String(text ?? '').trim().toLowerCase();
  if (v === '') return null;
  if (v === 'last') return 'last';
  if (/^\d+$/.test(v) && Number(v) >= 1) return Number(v);
  throw new Error(`-f takes a frame number (1 is the first) or last, not '${text}'`);
}

/** The layers' paths, made unique: 'Title', 'Title (2)', … (the merged image is 'merged'). */
export function layerPaths(anim) {
  const seen = new Map();
  return anim.frames.map(({ name }) => {
    const k = (seen.get(name) || 0) + 1;
    seen.set(name, k);
    return k === 1 ? name : `${name} (${k})`;
  });
}

/**
 * The index in a layered file's frames of the layer `-f` names: null (nothing
 * typed), a number (1 is the bottom layer, as `frames` lists them; the merged
 * image isn't counted), 'last' (the top one), 'merged', or a name: the path
 * ('Shapes/Ink'), or its last part. A number is always a number, whatever a
 * layer is called. Throws if there's no such layer, or several.
 */
export function pickLayer(anim, text) {
  const v = String(text ?? '').trim();
  if (!v) return null;
  const file = `this ${anim.label} file`;
  const merged = anim.frames.findIndex((f) => f.merged);
  if (v.toLowerCase() === 'merged') {
    if (merged < 0) throw new Error(`-f merged: ${file} has no merged image`);
    return merged;
  }
  const first = merged + 1; // the merged image, when there is one, comes first
  const count = anim.frames.length - first;
  if (!count) throw new Error(`-f ${v}: ${file} has no layers`);
  if (v.toLowerCase() === 'last') return anim.frames.length - 1;
  if (/^\d+$/.test(v)) {
    const n = Number(v);
    if (n < 1 || n > count) throw new Error(`-f ${v}: ${file} has ${count === 1 ? 'one layer' : `${count} layers`} (1 is the bottom one)`);
    return first + n - 1;
  }
  const paths = layerPaths(anim).slice(first);
  const low = (s) => s.toLowerCase();
  const leaf = (p) => p.slice(p.lastIndexOf('/') + 1);
  // The last part is the layer's own name, without the ' (2)' that makes its path unique: two called that are both found.
  const names = anim.frames.slice(first).map((f) => leaf(f.name));
  for (const same of [(i) => paths[i] === v, (i) => names[i] === v, (i) => low(paths[i]) === low(v), (i) => low(names[i]) === low(v)]) {
    const hits = paths.flatMap((_, i) => (same(i) ? [i] : []));
    if (hits.length === 1) return first + hits[0];
    if (hits.length) throw new Error(`-f ${v}: ${hits.length} layers are called that: give the number (${hits.map((i) => i + 1).join(', ')})`);
  }
  throw new Error(`-f ${v}: ${file} has no layer called that (it has ${paths.slice(0, 5).join(', ')}${count > 5 ? ', …' : ''})`);
}

/** The index (from 0) of frame `pick` (from parseFrame) of an animation with `count` frames ('page' / 'image': `noun`). */
export function frameIndex(pick, count, label, noun = 'frame') {
  if (pick === 'last') return count - 1;
  if (pick > count) throw new Error(`-f ${pick}: this ${label} has ${count === 1 ? `one ${noun}` : `${count} ${noun}s`}`);
  return pick - 1;
}

/** Frame `pick` (a number from 1, or 'last') of the animation in `blob`, combined, as a PNG; a TIFF page or ICO image as it is; a layer alone on the canvas. */
export async function framePng(blob, pick) {
  const anim = await readFrames(blob);
  if (anim.kind === 'layers') return framePngs(anim).png(pickLayer(anim, pick));
  return framePngs(anim).png(frameIndex(pick, anim.frames.length, anim.label, itemName(anim)));
}
