// Op: convert one image to PNG, JPEG, WebP, GIF, ICO, BMP, TIFF, TGA, QOI or PPM
// (lib/image.js; a Photoshop, OpenRaster or Krita file: its merged image), in a worker for big files, optionally resized (-w / -h),
// at a JPEG / WebP quality (-q), laid over a colour (-b), with a GIF's
// colours (-c) and dithering (--no-dither), one frame of an animation (-f):
// registry options, core/options.js. Says next to the file what the
// conversion loses (transparency, frames, metadata, depth).
//
// An animated GIF / APNG / WebP is read through lib/frames.js here, for its
// frame count. With -f, the worker draws that frame (frames combined up to it)
// and converts the PNG; without it, the browser's own decode gives the first.
// -f also picks a page of a TIFF or an image of an ICO / CUR (each as stored).
//
// An SVG is drawn here, on the page: through <img> from a blob: URL (secure
// image mode: no script, nothing loaded from outside; docs/ref/formats.md,
// "Untrusted content"), at the output size, onto a canvas. That PNG then
// goes the same way as any other image.
import { transformOp } from '../../core/transform.js';
import { offload } from '../../lib/offload.js';
import { OUTPUTS, output, imageInfo, imageNotes, canWrite, tooBig, svgTooBig, convertedName, resizedSize, svgText, sizedSvg } from '../../lib/image.js';

// A new file keeps the picked format, unless it's already in that format:
// then a PNG goes to JPEG (the usual reason to convert one), anything else to PNG.
const SAME = { png: 'png', jpg: 'jpeg', webp: 'webp', gif: 'gif', bmp: 'bmp', ico: 'ico', tif: 'tiff', tga: 'tga', qoi: 'qoi', pnm: 'ppm' };
const pickFor = (info, picked) => (SAME[info.format] !== picked ? picked : info.format === 'png' ? 'jpeg' : 'png');

/** The SVG `file` drawn at width × height, as a PNG Blob. Page only (needs <img>). */
export async function drawSvg(file, width, height) {
  const markup = sizedSvg(await svgText(file), width, height);
  const url = URL.createObjectURL(new Blob([markup], { type: 'image/svg+xml' }));
  try {
    const img = new Image(width, height);
    img.src = url;
    try {
      await img.decode();
    } catch {
      throw new Error("the browser couldn't draw this SVG (is it well-formed XML?)");
    }
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error(`can't make a ${width} × ${height} canvas (out of memory?)`);
    ctx.drawImage(img, 0, 0, width, height);
    try {
      return await canvas.convertToBlob({ type: 'image/png' });
    } catch (e) {
      // Chrome won't let a page read back an SVG with HTML in it (<foreignObject>).
      if (e?.name === 'SecurityError') throw new Error("this browser won't let the page read back this SVG (HTML inside it?)");
      throw e;
    }
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** A ReadableStream of what `make()` (a Promise of a stream) gives, started on the first read. */
function later(make) {
  let reader = null;
  return new ReadableStream({
    async pull(ctl) {
      reader ??= (await make()).getReader();
      const { value, done } = await reader.read();
      if (done) ctl.close();
      else ctl.enqueue(value);
    },
    cancel: (why) => reader?.cancel(why),
  });
}

// lib/frames.js reads these; imageInfo spots an animated AVIF or SVG too, which it doesn't.
const ANIMATIONS = ['gif', 'png', 'webp'];

/**
 * info with frames (the count) and frame (the one -f picks, from 1) when it's
 * an animation lib/frames.js reads. -f also picks a page of a TIFF or an image
 * of an ICO; then `item` is 'page' or 'image', and the size is that one's.
 */
async function withFrames(file, info, typed) {
  const lib = await import('../../lib/frames.js');
  const pick = lib.parseFrame(typed);
  let anim = null;
  const several = (info.format === 'tif' && info.pages > 1) || (info.format === 'ico' && info.sizes > 1);
  if ((info.animated && ANIMATIONS.includes(info.format)) || (several && pick != null)) {
    try {
      anim = await lib.readFrames(file);
    } catch (e) {
      // Without -f the browser's first frame is still there to convert.
      if (pick != null) throw new Error(`${info.label}: ${e.message}`);
    }
  }
  if (pick == null) return anim ? { ...info, frames: anim.frames.length } : info;
  if (anim) {
    const noun = lib.itemName(anim);
    const k = lib.frameIndex(pick, anim.frames.length, anim.label, noun);
    const out = { ...info, frames: anim.frames.length, frame: k + 1, item: noun };
    if (anim.kind === 'animation') return out;
    const f = anim.frames[k];
    if (f.error) throw new Error(`${info.label}, ${noun} ${k + 1}: ${f.error}`);
    return { ...out, width: f.w, height: f.h };
  }
  if (info.animated) throw new Error(`-f picks a frame of a GIF, APNG or WebP: of an animated ${info.label}, only the first frame can be read`);
  if (pick !== 1 && pick !== 'last') throw new Error(`-f ${pick}: this ${info.label} has one ${info.format === 'tif' ? 'page' : info.format === 'ico' ? 'image' : 'frame'}`);
  return info;
}

const workerArgs = (choice, options) => ({ type: choice, quality: (options.quality ?? 90) / 100, background: options.background || '',
  colours: options.colours || 256, dither: options.dither ?? true });

export const mount = transformOp({
  verb: 'Convert',
  choice: { option: 'to', label: 'To', options: OUTPUTS.map((o) => [o.id, o.label]) },
  async inspect(file, { choice, arrived, options = {} }) {
    const info = await withFrames(file, await imageInfo(file), options.frame);
    const size = info.width != null ? `${info.width} × ${info.height}` : 'size unknown';
    const limit = info.vector ? svgTooBig : tooBig;
    const big = info.width != null && (limit(info.width, info.height)
      || limit(...resizedSize(info.width, info.height, options))?.replace('too big to convert', 'too big to resize to'));
    if (big) throw new Error(`${info.label}, ${big}`);
    const to = arrived ? pickFor(info, choice) : choice;
    const out = output(to);
    if (!(await canWrite(out.mime))) throw new Error(`this browser can't write ${out.label}: pick another format`);
    const kind = [info.gzipped && 'gzipped', info.alpha && !info.vector && 'alpha', info.animated && (info.frames ? `${info.frames} frames` : 'animated'), info.depth > 8 && `${info.depth}-bit`].filter(Boolean);
    const text = `${info.label}, ${size}${kind.length ? ` (${kind.join(', ')})` : ''}. As ${out.label}: ${imageNotes(info, to, options).join('; ')}.`;
    return { ...info, choice: to, text };
  },
  outName: (file, info, to) => convertedName(file.name, to),
  transform({ file, info, onBytes, choice, options = {} }) {
    if (!info.vector) {
      return offload('image', file, { ...workerArgs(choice, options), width: options.width, height: options.height, frame: info.frame }, { onBytes });
    }
    return later(async () => {
      const png = await drawSvg(file, ...resizedSize(info.width, info.height, options));
      onBytes(file.size);
      return offload('image', png, workerArgs(choice, options));
    });
  },
  save: (to) => ({ description: `${output(to).label} image`, mime: output(to).mime, ext: `.${output(to).ext}` }),
});
