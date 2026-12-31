// Animated output for `convert` and `animate`: every frame of a GIF / APNG / WebP, combined
// by lib/frames.js, written as an APNG, an animated WebP or an animated GIF. No DOM: runs in a
// worker (lib/tasks.js `image`, with `animate`). See docs/todo/images.md, "Phase 7".
//
//   const plan = animationPlan(anim, { speed: '2', loop: 3, frames: '2-4' });  // { from, to, delays, plays, text }
//   const blob = await convertAnimation(file, { type: 'apng', width: '50%', animate: { speed: '2' } });
//   const blob = await animateImages(files, { type: 'gif', canvas: [64, 48], delay: 100, loop: 0 });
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
//
// GIF: the frames are read twice, first for the colours. If one palette holds
// them all it's used for every frame; otherwise a frame with few enough
// colours gets its own, exact, and the rest share a reduced one. Unchanged
// pixels are written as transparent, which compresses best. So a GIF frame
// can't make a pixel clear again: the frame before it is disposed to the
// background instead.

import { CRC_INIT, crc32Update, crc32Final } from './crc32.js';
import { QUALITY, canWrite, colourRgb, loadBitmap, resizedSize, scaled, tooBig } from './image.js';
import { MAX_FRAMES, readFrames, frameCanvases, playCount, playedDelay, loopText } from './frames.js';
import { gifColours, gifData, gifMost } from './imagefmt.js';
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

/** How long delays (ms) last: '0.4 s'. */
function seconds(delays) {
  const ms = delays.reduce((a, b) => a + b, 0);
  return `${(ms / 1000).toFixed(ms % 1000 && ms < 10000 ? 1 : 0)} s`;
}

// Browsers play a delay of 10 ms or less as 100 ms, so a faster animation stops here.
const SHORTEST = 20;

/**
 * What the output plays: { from, to (frame indexes), delays (ms), plays (0:
 * forever), text ('5 frames kept, 0.4 s, loops forever') }. Delays stay as
 * stored unless `speed` changes them; then a 0 counts as the 100 ms browsers play.
 * `type` 'gif': delays in the 10 ms steps a GIF has (gifDelays).
 */
export function animationPlan(anim, { speed = '', loop = '', frames = '' } = {}, type = '') {
  const count = anim.frames.length;
  const [from, to] = parseRange(frames, count, anim.label) || [0, count - 1];
  const k = parseSpeed(speed);
  const kept = anim.frames.slice(from, to + 1);
  const wanted = kept.map((f) => (k === 1 ? f.delay : Math.max(SHORTEST, Math.round(playedDelay(f) / k))));
  const delays = type === 'gif' ? gifDelays(wanted) : wanted;
  const n = playCount(anim);
  const plays = loop === '' || loop == null ? (n === Infinity ? 0 : n) : Number(loop);
  const held = k > 1 && kept.some((f) => playedDelay(f) / k < SHORTEST);
  const text = [
    kept.length === count ? `${count} frames kept` : `frames ${from + 1} to ${to + 1} of ${count} kept`,
    seconds(delays),
    loopText({ frames: kept, format: 'png', loop: plays }),
    held && `no frame under ${SHORTEST} ms (browsers slow those down)`,
    delays.some((d, i) => d !== wanted[i]) && 'delays rounded to 10 ms',
  ].filter(Boolean).join(', ');
  return { from, to, delays, plays, text };
}

/**
 * The animation in `blob` as OUTPUTS[type] ('apng', 'webp' or 'gif'). `width`, `height`,
 * `crop`, `background`, `quality`, `colours` and `dither` as for convertImage, on every frame; `animate`: animationPlan's
 * options. onBytes(n) reports progress, as a share of the file per frame.
 */
export async function convertAnimation(blob, { type = 'apng', animate = {}, ...options } = {}, onBytes = () => {}) {
  const anim = await readFrames(blob);
  if (anim.kind !== 'animation') throw new Error(`a ${anim.label} isn't an animation`);
  const plan = animationPlan(anim, animate, type);
  let reported = 0;
  return encode(type, anim, { ...options, ...plan }, async function* () {
    for await (const { index, canvas } of frameCanvases(anim, plan.to + 1)) yield index >= plan.from ? canvas : null;
  }, (share) => {
    const upTo = Math.floor(blob.size * share / (plan.to + 1));
    onBytes(upTo - reported);
    reported = upTo;
  });
}

/** What `count` images make: { delays (ms), plays (0: forever), text ('0.5 s (100 ms each), loops forever') }. */
export function imagesPlan(count, { delay = 100, loop = 0 } = {}, type = '') {
  const wanted = Array(count).fill(Number(delay) || 100);
  const delays = type === 'gif' ? gifDelays(wanted) : wanted;
  const plays = Number(loop) || 0;
  const text = [`${seconds(delays)} (${wanted[0]} ms each)`, loopText({ frames: delays, format: 'png', loop: plays }),
    delays.some((d, i) => d !== wanted[i]) && 'delays rounded to 10 ms'].filter(Boolean).join(', ');
  return { delays, plays, text };
}

/**
 * Image files as one animation, a frame each, in the order given. `canvas`:
 * [width, height], big enough for all; a smaller image is centred on it, on
 * nothing unless there's a `background`. `delay` (ms) and `loop` (plays, 0:
 * forever); the rest as for convertAnimation. onBytes(n) as each file is done.
 */
export async function animateImages(files, { type = 'gif', canvas: [width, height], delay, loop, ...options }, onBytes = () => {}) {
  if (files.length > MAX_FRAMES) throw new Error(`too many images: ${files.length} (at most ${MAX_FRAMES})`);
  const ctx = new OffscreenCanvas(width, height).getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error(`can't make a ${width} × ${height} canvas (out of memory?)`);
  const ends = [0]; // bytes up to and including each file
  for (const f of files) ends.push(ends[ends.length - 1] + f.size);
  let reported = 0;
  return encode(type, { width, height }, { ...options, ...imagesPlan(files.length, { delay, loop }, type) }, async function* () {
    for (const file of files) {
      let bitmap;
      try {
        bitmap = await loadBitmap(file);
      } catch (e) {
        throw new Error(`${file.name}: ${e.message}`);
      }
      ctx.clearRect(0, 0, width, height);
      ctx.drawImage(bitmap, Math.floor((width - bitmap.width) / 2), Math.floor((height - bitmap.height) / 2));
      bitmap.close();
      yield ctx.canvas;
    }
  }, (share) => {
    const k = Math.floor(share);
    const upTo = Math.floor(ends[k] + (share - k) * ((files[k]?.size) || 0));
    onBytes(upTo - reported);
    reported = upTo;
  });
}

/**
 * An animation of what `frames()` yields: canvases the size of `source`, each
 * shown until the next is asked for (null: one that isn't kept). Cropped, resized and
 * laid over the background here. `frames` is called once for each time the
 * writer goes over them. onFrame(n): n frames' worth of the work is done.
 */
async function encode(type, source, { width: rw, height: rh, background = '', quality = QUALITY, colours, dither, delays, plays, crop }, frames, onFrame) {
  if (!WRITERS[type]) throw new Error(`can't write an animated ${type}`);
  if (type === 'webp' && !(await canWrite('image/webp'))) throw new Error("this browser can't write WebP");
  if (crop && (crop.x + crop.width > source.width || crop.y + crop.height > source.height)) throw new Error(`the area goes past the image (${source.width} × ${source.height})`);
  const from = crop || source;
  const [width, height] = resizedSize(from.width, from.height, { width: rw, height: rh });
  const big = tooBig(width, height) || (type === 'webp' && webpTooBig(width, height));
  if (big) throw new Error(big);
  const resize = width !== from.width || height !== from.height;
  const fill = background && `rgb(${colourRgb(background).join(',')})`;
  let ctx = null; // the frame as it's written, when that isn't the source canvas itself
  if (resize || fill) {
    ctx = new OffscreenCanvas(width, height).getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error(`can't make a ${width} × ${height} canvas (out of memory?)`);
  }
  const part = crop && new OffscreenCanvas(crop.width, crop.height).getContext('2d', { willReadFrequently: true });
  const writer = WRITERS[type](width, height, { count: delays.length, plays, quality, colours, dither });
  // A writer with look() sees every frame once before the first add().
  const passes = writer.look ? [writer.look, writer.add] : [writer.add];
  let step = 0;
  for (const use of passes) {
    let kept = 0;
    for await (const whole of frames()) {
      if (whole) {
        let canvas = whole;
        if (part) {
          part.clearRect(0, 0, crop.width, crop.height);
          part.drawImage(whole, -crop.x, -crop.y);
          canvas = part.canvas;
        }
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
        await use(px, delays[kept++], c);
      }
      onFrame(++step / passes.length);
    }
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

/** Fill `tries` with the row (`bpp` bytes a pixel) under filters 1-4 (Sub, Up, Average, Paeth); returns the filter with the smallest sum, 0 for none. */
export function filterRow(row, up, [sub, upr, avg, paeth], bpp = 4) {
  const sums = [0, 0, 0, 0, 0];
  const size = (v) => (v < 128 ? v : 256 - v); // as a signed byte
  for (let i = 0; i < row.length; i++) {
    const v = row[i], b = up[i];
    const a = i < bpp ? 0 : row[i - bpp], c = i < bpp ? 0 : up[i - bpp];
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

// ---------------------------------------------------------------- GIF

/**
 * Delays (ms) in the 10 ms steps a GIF stores. What rounding adds or drops is
 * made up in the next frames, so 25 ms frames don't play a fifth too slow.
 * Over 10 ms never becomes 10: browsers would play that as 100.
 */
export function gifDelays(delays) {
  let owed = 0;
  return delays.map((ms) => {
    if (ms <= 10) return Math.round(ms / 10) * 10;
    const d = Math.min(655350, Math.max(SHORTEST, Math.round((ms + owed) / 10) * 10));
    owed = Math.max(-5, Math.min(5, ms + owed - d));
    return d;
  });
}

/** An RGBA frame as words with alpha on or off, as a GIF shows it: a pixel under half alpha is 0. */
function solid(px) {
  const out = new Uint8ClampedArray(px);
  const words = new Uint32Array(out.buffer);
  for (let i = 0, a = 3; i < words.length; i++, a += 4) {
    if (out[a] < 128) words[i] = 0;
    else out[a] = 255;
  }
  return words;
}

/** The rectangle around both. */
const around = ([ax, ay, aw, ah], [bx, by, bw, bh]) => {
  const x = Math.min(ax, bx), y = Math.min(ay, by);
  return [x, y, Math.max(ax + aw, bx + bw) - x, Math.max(ay + ah, by + bh) - y];
};

/** A rectangle of a frame as RGBA bytes; with `shown` (what's on the screen), pixels it already has are left clear. */
function cut(words, width, [x, y, w, h], shown = null) {
  const out = new Uint32Array(w * h);
  for (let r = 0, o = 0; r < h; r++) {
    for (let i = (y + r) * width + x, end = i + w; i < end; i++, o++) if (!shown || words[i] !== shown[i]) out[o] = words[i];
  }
  return new Uint8Array(out.buffer);
}

const le16 = (v) => [v & 255, v >> 8];

/** Write an animated GIF played `plays` times (0: forever): look(RGBA of the whole frame) for every frame, then add(RGBA, ms) each, then finish(). */
function gifWriter(width, height, { plays, colours: most, dither = true }) {
  most = gifMost(most);
  const all = [0, 0, width, height];
  const counter = gifColours();
  let seen = null; // the last frame looked at
  let holes = false; // does any frame have clear pixels?
  let shared = null, usedShared = false;
  const parts = [];
  // What's on the screen before `held`, the frame waiting to be written: how it's disposed depends on the next one.
  let screen = new Uint32Array(width * height);
  let held = null;

  /**
   * Colours and pixels for a rectangle: the shared palette if it's exact, else the frame's own if that is, else
   * the shared one. `needClear`: with a transparent colour, unless that would cost the frame a real one.
   */
  const colour = (words, rect, needClear) => {
    const changed = cut(words, width, rect, screen);
    if (shared.exact) return [shared, changed];
    const own = (px) => {
      const c = gifColours();
      c.add(px);
      return c.pick(most, { needClear, exactOnly: true }) || c.pick(most, { exactOnly: true });
    };
    let c = own(changed);
    if (c) return [c, changed];
    // One colour too many may be the "transparent" of unchanged pixels: try writing those too.
    const whole = cut(words, width, rect);
    c = own(whole);
    return c ? [c, whole] : [shared, changed];
  };

  const write = (next) => {
    const { words, ms } = held;
    let rect = held.first ? all : changedRect(screen, words, width);
    // Pixels the next frame makes clear: put them in this one's rectangle, and clear that when it's over.
    const gone = next && words.some((v, i) => v && !next[i])
      ? changedRect(words, words.map((v, i) => (next[i] ? v : 0)), width) : null;
    if (gone) rect = around(rect, gone);
    const [x, y, w, h] = rect;
    // Some programs (Pillow) only show clear pixels in later frames if the first one has a transparent colour,
    // and only clear a frame to transparent if it has one itself.
    const [c, px] = colour(words, rect, !!gone || (held.first && holes));
    if (c === shared) usedShared = true;
    const clear = c.clearIndex >= 0;
    parts.push(new Uint8Array([0x21, 0xf9, 4, ((gone ? 2 : 1) << 2) | (clear ? 1 : 0), ...le16(Math.round(ms / 10)), clear ? c.clearIndex : 0, 0,
      0x2c, ...le16(x), ...le16(y), ...le16(w), ...le16(h), c === shared ? 0 : 0x80 | (c.bits - 1)]));
    if (c !== shared) parts.push(c.table);
    parts.push(...gifData((top, n) => px.subarray(top * w * 4, (top + n) * w * 4), w, h, c, dither));
    screen = words;
    if (gone) for (let r = y; r < y + h; r++) screen.fill(0, r * width + x, r * width + x + w);
  };

  return {
    look(px) {
      // Only what changed counts, or a still background would take the whole palette.
      const words = solid(px);
      counter.add(cut(words, width, all, seen));
      holes ||= words.includes(0);
      seen = words;
    },
    add(px, ms) {
      seen = null;
      shared ??= counter.pick(most, { needClear: true });
      const words = solid(px);
      if (held) write(words);
      held = { words, ms, first: !held };
    },
    finish() {
      write(null);
      const bits = shared.bits - 1;
      const head = [...fourcc('GIF89a'), ...le16(width), ...le16(height), (usedShared ? 0x80 | bits : 0) | (bits << 4), 0, 0];
      // The loop count is the repeats after the first play; a GIF without one plays once.
      const loop = plays === 1 ? [] : [0x21, 0xff, 11, ...fourcc('NETSCAPE2.0'), 3, 1, ...le16(plays ? plays - 1 : 0), 0];
      return new Blob([new Uint8Array(head), ...(usedShared ? [shared.table] : []), new Uint8Array(loop), ...parts, new Uint8Array([0x3b])], { type: 'image/gif' });
    },
  };
}

const WRITERS = { apng: apngWriter, webp: webpWriter, gif: gifWriter };
