// Animated output for `convert`: every frame of a GIF / APNG / WebP, combined
// by lib/frames.js, written as an APNG or an animated WebP. No DOM: runs in a worker (lib/tasks.js
// `image`, with `animate`). See docs/todo/images.md, "Phase 7".
//
//   const plan = animationPlan(anim, { speed: '2', loop: 3, frames: '2-4' });  // { from, to, delays, plays, text }
//   const blob = await convertAnimation(file, { type: 'apng', width: '50%', animate: { speed: '2' } });
//
// Each frame is drawn whole, resized and laid over the background if asked,
// then compared with the one before: only the rectangle that changed is
// stored, replacing what was there (blend "source", dispose "none"). So the
// result plays the same whatever disposal and blending the original used. One
// frame is held at a time, plus the one before it and the compressed output.
//
// WebP: the browser encodes each rectangle, and the image chunks of what it
// makes are wrapped up as frames here.
//
// APNG: the pixels are 8-bit RGBA. Each row gets the PNG filter with the smallest sum
// of differences; flat drawings often compress better with no filter at all,
// so both are deflated and the smaller is kept.

import { CRC_INIT, crc32Update, crc32Final } from './crc32.js';
import { QUALITY, canWrite, colourRgb, resizedSize, scaled, tooBig } from './image.js';
import { readFrames, frameCanvases, playCount, playedDelay, loopText } from './frames.js';
import { zlib } from './zlib.js';

/** `--speed` as typed: '2', '0.5', '2x' or '50%' -> a factor; '' -> 1. */
export function parseSpeed(text) {
  const v = String(text ?? '').trim();
  if (!v) return 1;
  const m = /^(\d+(?:\.\d+)?|\.\d+)(x|%)?$/i.exec(v);
  const k = m ? Number(m[1]) / (m[2] === '%' ? 100 : 1) : 0;
  if (!(k >= 0.01 && k <= 100)) throw new Error(`--speed takes a factor from 0.01 to 100 (2: twice as fast, 0.5 or 50%: half), not '${text}'`);
  return k;
}

/** `-f`'s value as a range ('10-20', '3-last'): [from, to] from 0, or null if it isn't one. Throws if it's outside `count` frames. */
export function parseRange(text, count, label) {
  const m = /^(\d+)\s*-\s*(\d+|last)$/i.exec(String(text ?? '').trim());
  if (!m) return null;
  const from = Number(m[1]), to = m[2].toLowerCase() === 'last' ? count : Number(m[2]);
  if (from < 1 || to > count) throw new Error(`-f ${text}: this ${label} has ${count} frames`);
  if (from > to) throw new Error(`-f ${text}: the range is backwards`);
  return [from - 1, to - 1];
}

// Browsers play a delay of 10 ms or less as 100 ms, so a faster animation stops here.
const SHORTEST = 20;

/**
 * What the output plays: { from, to (frame indexes), delays (ms), plays (0:
 * forever), text ('5 frames kept, 0.4 s, loops forever') }. Delays stay as
 * stored unless `speed` changes them; then a 0 counts as the 100 ms browsers play.
 */
export function animationPlan(anim, { speed = '', loop = '', frames = '' } = {}) {
  const count = anim.frames.length;
  const [from, to] = parseRange(frames, count, anim.label) || [0, count - 1];
  const k = parseSpeed(speed);
  const kept = anim.frames.slice(from, to + 1);
  const delays = kept.map((f) => (k === 1 ? f.delay : Math.max(SHORTEST, Math.round(playedDelay(f) / k))));
  const n = playCount(anim);
  const plays = loop === '' || loop == null ? (n === Infinity ? 0 : n) : Number(loop);
  const ms = delays.reduce((a, b) => a + b, 0);
  const held = k > 1 && kept.some((f) => playedDelay(f) / k < SHORTEST);
  const text = [
    kept.length === count ? `${count} frames kept` : `frames ${from + 1} to ${to + 1} of ${count} kept`,
    `${(ms / 1000).toFixed(ms % 1000 && ms < 10000 ? 1 : 0)} s`,
    loopText({ frames: kept, format: 'png', loop: plays }),
    held && `no frame under ${SHORTEST} ms (browsers slow those down)`,
  ].filter(Boolean).join(', ');
  return { from, to, delays, plays, text };
}

/**
 * The animation in `blob` as OUTPUTS[type] ('apng' or 'webp'). `width`, `height`,
 * `background` and `quality` as for convertImage, on every frame; `animate`: animationPlan's
 * options. onBytes(n) reports progress, as a share of the file per frame.
 */
export async function convertAnimation(blob, { type = 'apng', width: rw, height: rh, background = '', quality = QUALITY, animate = {} } = {}, onBytes = () => {}) {
  if (!WRITERS[type]) throw new Error(`can't write an animated ${type}`);
  if (type === 'webp' && !(await canWrite('image/webp'))) throw new Error("this browser can't write WebP");
  const anim = await readFrames(blob);
  if (anim.kind !== 'animation') throw new Error(`a ${anim.label} isn't an animation`);
  const plan = animationPlan(anim, animate);
  const [width, height] = resizedSize(anim.width, anim.height, { width: rw, height: rh });
  const big = tooBig(width, height) || (type === 'webp' && webpTooBig(width, height));
  if (big) throw new Error(big);
  const resize = width !== anim.width || height !== anim.height;
  const fill = background && `rgb(${colourRgb(background).join(',')})`;
  let ctx = null; // the frame as it's written, when that isn't the combined frame itself
  if (resize || fill) {
    ctx = new OffscreenCanvas(width, height).getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error(`can't make a ${width} × ${height} canvas (out of memory?)`);
  }
  const writer = WRITERS[type](width, height, { count: plan.delays.length, plays: plan.plays, quality });
  let reported = 0;
  for await (const { index, canvas } of frameCanvases(anim, plan.to + 1)) {
    if (index >= plan.from) {
      let c = canvas;
      if (ctx) {
        ctx.clearRect(0, 0, width, height);
        if (fill) {
          ctx.fillStyle = fill;
          ctx.fillRect(0, 0, width, height);
        }
        ctx.drawImage(resize ? scaled(canvas, width, height) : canvas, 0, 0);
        c = ctx.canvas;
      }
      const px = c.getContext('2d').getImageData(0, 0, width, height).data;
      await writer.add(px, plan.delays[index - plan.from], c);
    }
    const upTo = Math.floor(blob.size * (index + 1) / (plan.to + 1));
    onBytes(upTo - reported);
    reported = upTo;
  }
  return writer.finish();
}

/** The rectangle [x, y, w, h] where two RGBA frames of `width` differ (Uint32Arrays); 1 × 1 at 0,0 if nowhere. */
export function changedRect(a, b, width) {
  const height = a.length / width;
  let top = 0, bottom = height - 1;
  const same = (y) => {
    for (let i = y * width, end = i + width; i < end; i++) if (a[i] !== b[i]) return false;
    return true;
  };
  while (top < height && same(top)) top++;
  if (top === height) return [0, 0, 1, 1];
  while (same(bottom)) bottom--;
  let left = width, right = -1;
  for (let y = top; y <= bottom; y++) {
    const row = y * width;
    for (let x = 0; x < left; x++) if (a[row + x] !== b[row + x]) { left = x; break; }
    for (let x = width - 1; x > right; x--) if (a[row + x] !== b[row + x]) { right = x; break; }
  }
  return [left, top, right - left + 1, bottom - top + 1];
}

// ---------------------------------------------------------------- APNG

const be32 = (v) => [v >>> 24, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
const be16 = (v) => [v >> 8, v & 255];

/** A PNG chunk; `lead`: bytes before the data (fdAT's sequence number). */
function chunk(type, data, lead = []) {
  const n = lead.length + data.length;
  const out = new Uint8Array(12 + n);
  out.set(be32(n));
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(lead, 8);
  out.set(data, 8 + lead.length);
  out.set(be32(crc32Final(crc32Update(CRC_INIT, out.subarray(4, 8 + n)))), 8 + n);
  return out;
}

/** A delay as fcTL's fraction of a second: 16 bits each, so a long one is in coarser units. */
function fraction(ms) {
  for (const [den, unit] of [[1000, 1], [100, 10], [10, 100]]) if (Math.round(ms / unit) <= 65535) return [Math.round(ms / unit), den];
  return [Math.min(65535, Math.round(ms / 1000)), 1];
}

/** Write an APNG of `count` frames played `plays` times (0: forever): add(RGBA of the whole frame, ms) each, then finish(). */
function apngWriter(width, height, { count, plays }) {
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', [...be32(width), ...be32(height), 8, 6, 0, 0, 0]),
    chunk('acTL', [...be32(count), ...be32(plays)]),
  ];
  let seq = 0;
  let before = null;
  return {
    async add(px, ms) {
      const words = new Uint32Array(px.buffer, px.byteOffset, px.length / 4);
      // The first frame is the IDAT image, which has to be the whole canvas.
      const [x, y, w, h] = before ? changedRect(before, words, width) : [0, 0, width, height];
      const [num, den] = fraction(ms);
      parts.push(chunk('fcTL', [...be32(seq++), ...be32(w), ...be32(h), ...be32(x), ...be32(y), ...be16(num), ...be16(den), 0, 0]));
      const data = await pngData(px, width, x, y, w, h);
      parts.push(before ? chunk('fdAT', data, be32(seq++)) : chunk('IDAT', data));
      before = words;
    },
    finish: () => new Blob([...parts, chunk('IEND', [])], { type: 'image/apng' }),
  };
}

const deflated = async (bytes) => new Uint8Array(await new Response(zlib(new Blob([bytes]).stream())).arrayBuffer());

/** The zlib data of a rectangle of an RGBA image: filtered row by row, or not at all if that's smaller. */
async function pngData(px, width, x, y, w, h) {
  const n = w * 4;
  const plain = new Uint8Array((n + 1) * h);
  const filtered = new Uint8Array((n + 1) * h);
  let up = new Uint8Array(n); // the row above the first one counts as zeros
  const tries = [1, 2, 3, 4].map(() => new Uint8Array(n));
  for (let r = 0; r < h; r++) {
    const from = ((y + r) * width + x) * 4;
    const row = px.subarray(from, from + n);
    const at = r * (n + 1);
    plain.set(row, at + 1);
    const type = filterRow(row, up, tries);
    filtered[at] = type;
    filtered.set(type ? tries[type - 1] : row, at + 1);
    up = row;
  }
  const [a, b] = await Promise.all([deflated(plain), deflated(filtered)]);
  return a.length <= b.length ? a : b;
}

/** Fill `tries` with the row under filters 1-4 (Sub, Up, Average, Paeth); returns the filter with the smallest sum, 0 for none. */
function filterRow(row, up, [sub, upr, avg, paeth]) {
  const sums = [0, 0, 0, 0, 0];
  const size = (v) => (v < 128 ? v : 256 - v); // as a signed byte
  for (let i = 0; i < row.length; i++) {
    const v = row[i], b = up[i];
    const a = i < 4 ? 0 : row[i - 4], c = i < 4 ? 0 : up[i - 4];
    const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
    sums[0] += size(v);
    sums[1] += size(sub[i] = (v - a) & 255);
    sums[2] += size(upr[i] = (v - b) & 255);
    sums[3] += size(avg[i] = (v - ((a + b) >> 1)) & 255);
    sums[4] += size(paeth[i] = (v - (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255);
  }
  return sums.indexOf(Math.min(...sums));
}

// ---------------------------------------------------------------- WebP

const WEBP_MAX_SIDE = 16383; // VP8 has 14 bits for a side

/** Why a WebP can't be width × height, or null. */
export const webpTooBig = (width, height) => (Math.max(width, height) <= WEBP_MAX_SIDE ? null
  : `too big for WebP: ${width} × ${height} (at most ${WEBP_MAX_SIDE} pixels a side)`);

/** A rectangle grown to start on even pixels: WebP stores a frame's offset halved. */
export const evenRect = ([x, y, w, h]) => [x & ~1, y & ~1, w + (x & 1), h + (y & 1)];

const le24 = (v) => [v & 255, (v >> 8) & 255, (v >> 16) & 255];
const le32 = (v) => [...le24(v), v >>> 24];
const fourcc = (s) => Array.from(s, (c) => c.charCodeAt(0));

/** A RIFF chunk of `parts` (byte arrays), padded to an even length. */
function riff(type, ...parts) {
  const n = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(8 + n + (n & 1));
  out.set(fourcc(type));
  out.set(le32(n), 4);
  let at = 8;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

/** The image chunks of a still WebP, padding included: ALPH (if there) and VP8, or VP8L. */
function webpImage(b) {
  const parts = [];
  for (let i = 12; i + 8 <= b.length;) {
    const type = String.fromCharCode(...b.subarray(i, i + 4));
    const size = (b[i + 4] | (b[i + 5] << 8) | (b[i + 6] << 16) | (b[i + 7] << 24)) >>> 0;
    const end = i + 8 + size + (size & 1);
    if (type === 'ALPH' || type === 'VP8 ' || type === 'VP8L') parts.push(b.subarray(i, end));
    i = end;
  }
  if (!parts.length) throw new Error('the browser made a WebP with no image in it');
  return parts;
}

/** Write an animated WebP played `plays` times (0: forever): add(RGBA of the whole frame, ms, its canvas) each, then finish(). */
function webpWriter(width, height, { plays, quality }) {
  const frames = [];
  let before = null;
  return {
    async add(px, ms, canvas) {
      const words = new Uint32Array(px.buffer, px.byteOffset, px.length / 4);
      const [x, y, w, h] = before ? evenRect(changedRect(before, words, width)) : [0, 0, width, height];
      before = words;
      const part = new OffscreenCanvas(w, h);
      const ctx = part.getContext('2d');
      if (!ctx) throw new Error(`can't make a ${w} × ${h} canvas (out of memory?)`);
      ctx.drawImage(canvas, x, y, w, h, 0, 0, w, h);
      const still = await part.convertToBlob({ type: 'image/webp', quality });
      if (still.type !== 'image/webp' || !still.size) throw new Error("the browser couldn't encode a frame as WebP");
      // Flags: 2, replace what's there rather than blend with it; not disposed.
      frames.push(riff('ANMF', [...le24(x / 2), ...le24(y / 2), ...le24(w - 1), ...le24(h - 1), ...le24(Math.min(ms, 0xffffff)), 2],
        ...webpImage(new Uint8Array(await still.arrayBuffer()))));
    },
    finish() {
      const chunks = [
        riff('VP8X', [0x12, 0, 0, 0, ...le24(width - 1), ...le24(height - 1)]), // animated, may have alpha
        riff('ANIM', [0, 0, 0, 0, plays & 255, (plays >> 8) & 255]),            // a clear background
        ...frames,
      ];
      const size = chunks.reduce((s, c) => s + c.length, 4);
      return new Blob([new Uint8Array([...fourcc('RIFF'), ...le32(size), ...fourcc('WEBP')]), ...chunks], { type: 'image/webp' });
    },
  };
}

const WRITERS = { apng: apngWriter, webp: webpWriter };
