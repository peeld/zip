// The frames of an animated GIF, APNG or animated WebP, for the `frames` op.
// No DOM: the frames are drawn on an OffscreenCanvas, which a worker has too.
// See docs/todo/images.md, "Phase 7".
//
//   const anim = await readFrames(file);   // { format, label, width, height, loop, frames, notes }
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
import { tooBig } from './image.js';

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
 */
const frame = (f) => ({ x: 0, y: 0, delay: 0, dispose: 'none', blend: 'over', data: null, ...f });

/**
 * Read the frame list of a GIF, PNG (APNG) or WebP. A still image is one frame.
 *   { format: 'gif' | 'png' | 'webp', label ('GIF', 'APNG', 'PNG', 'WebP'),
 *     width, height (the canvas), loop (0: forever; GIF: repeats after the first
 *     play; APNG / WebP: plays in all; null: no loop count, plays once),
 *     frames, notes: [short phrases: a cut-off file, odd delays] }
 * Throws for another format, or a canvas too big to draw.
 */
export async function readFrames(blob) {
  const b = new Uint8Array(await blob.arrayBuffer());
  let anim;
  if (str(b, 0, 6) === 'GIF87a' || str(b, 0, 6) === 'GIF89a') anim = gifFrames(blob, b);
  else if (be32(b, 0) === 0x89504e47 && be32(b, 4) === 0x0d0a1a0a) anim = pngFrames(blob, b);
  else if (str(b, 0, 4) === 'RIFF' && str(b, 8, 4) === 'WEBP') anim = webpFrames(blob, b);
  else throw new Error('not an animation this reads (GIF, APNG or WebP)');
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

// ---------------------------------------------------------------- drawing

/** Total play time, in ms (as stored). */
export const duration = (anim) => anim.frames.reduce((n, f) => n + f.delay, 0);

/** How it plays, in words: 'loops forever', 'plays once', 'plays 3 times'. */
export function loopText(anim) {
  if (anim.frames.length < 2) return '';
  const n = plays(anim);
  return n === Infinity ? 'loops forever' : n === 1 ? 'plays once' : `plays ${n} times`;
}

/** How many times it plays (Infinity: forever). A GIF counts its repeats after the first play. */
const plays = (anim) => (anim.loop === 0 ? Infinity : anim.loop == null ? 1 : anim.format === 'gif' ? anim.loop + 1 : anim.loop);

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
  if (n < 2 || ms >= plays(anim) * total) return n - 1;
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

async function bitmap(anim, i) {
  const f = anim.frames[i];
  try {
    return await createImageBitmap(f.data);
  } catch (e) {
    throw new Error(`frame ${i + 1}: the browser couldn't decode it${e?.message ? ` (${e.message})` : ''}`);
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

/** Frame i as stored: its own rectangle, not combined with the frames before it. */
async function rawPng(anim, i) {
  const f = anim.frames[i];
  if (!f.data) {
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
 * own. `raw`: each frame as stored, its own rectangle, not combined.
 */
export function framePngs(anim, { raw = false } = {}) {
  let shared = null;
  let queue = Promise.resolve();
  return {
    png(i) {
      const job = queue.then(async () => {
        if (raw) return rawPng(anim, i);
        shared ??= composer(anim);
        return png(await shared.to(i));
      });
      queue = job.catch(() => {});
      return job;
    },
    async* all() {
      const c = raw ? null : composer(anim);
      for (let i = 0; i < anim.frames.length; i++) {
        yield { index: i, blob: raw ? await rawPng(anim, i) : await png(await c.to(i)) };
      }
    },
  };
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

/** The index (from 0) of frame `pick` (from parseFrame) of an animation with `count` frames. */
export function frameIndex(pick, count, label) {
  if (pick === 'last') return count - 1;
  if (pick > count) throw new Error(`-f ${pick}: this ${label} has ${count === 1 ? 'one frame' : `${count} frames`}`);
  return pick - 1;
}

/** Frame `pick` (a number from 1, or 'last') of the animation in `blob`, combined, as a PNG. */
export async function framePng(blob, pick) {
  const anim = await readFrames(blob);
  return framePngs(anim).png(frameIndex(pick, anim.frames.length, anim.label));
}
