// Op: convert one image to PNG, APNG, JPEG, WebP, GIF, ICO, BMP, TIFF, TGA, QOI or PPM
// (lib/image.js; a Photoshop, OpenRaster or Krita file: its merged image), in a worker for big files, optionally resized (-w / -h),
// at a JPEG / WebP quality (-q), laid over a colour (-b), with a GIF's
// colours (-c) and dithering (--no-dither), one frame of an animation (-f):
// registry options, core/options.js. Says next to the file what the
// conversion loses (transparency, frames, metadata, depth).
//
// An animated GIF / APNG / WebP is read through lib/frames.js here, for its
// frame count. With -f, the worker draws that frame (frames combined up to it)
// and converts the PNG; without it, the browser's own decode gives the first.
// As APNG, WebP or GIF every frame is kept (lib/animate.js), or a range (-f 2-4), with
// --speed and --loop.
// -f also picks a page of a TIFF or an image of an ICO / CUR, DDS or OpenEXR file (each as stored),
// or a layer of an OpenRaster or Photoshop file, by number or name: alone at
// its place on the canvas, as `frames` gives it.
//
// An SVG is drawn here, on the page: through <img> from a blob: URL (secure
// image mode: no script, nothing loaded from outside; docs/ref/formats.md,
// "Untrusted content"), at the output size, onto a canvas. That PNG then
// goes the same way as any other image.
import { transformOp } from '../../core/transform.js';
import { offload } from '../../lib/offload.js';
import { sniffFile } from '../../lib/magic.js';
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

// The layered files lib/frames.js reads (it says why it doesn't read Krita's layers).
const LAYERED = ['ora', 'psd', 'kra'];
const ICONS = ['ico', 'icns'];

/** info for the layer `-f` picks: its number, name and what of it isn't applied. */
function withLayer(lib, anim, info, typed) {
  const k = lib.pickLayer(anim, typed);
  const f = anim.frames[k];
  if (f.merged) return info;
  const count = anim.frames.filter((l) => !l.merged).length;
  const frame = k - (anim.frames.length - count) + 1;
  if (f.error) throw new Error(`${info.label}, layer ${frame} (${f.name}): ${f.error}`);
  const unapplied = [f.opacity < 1 && `${Math.round(f.opacity * 100)}% opacity`, f.mode && f.mode !== 'normal' && `${f.mode} blending`,
    f.mask && 'mask', f.clipped && 'clipping'].filter(Boolean);
  return { ...info, width: anim.width, height: anim.height, alpha: true, frames: count, frame, item: 'layer', itemName: lib.layerPaths(anim)[k], unapplied };
}

/**
 * info for a layered file with no merged image to convert (`why`: the error
 * that says so): -f can still pick one of its layers. Without -f, the error,
 * with that added.
 */
async function layersOnly(file, typed, why) {
  if (!LAYERED.includes(await sniffFile(file).catch(() => null))) throw why;
  const lib = await import('../../lib/frames.js');
  const anim = await lib.readFrames(file).catch(() => null);
  const count = anim?.frames.filter((f) => !f.merged).length;
  if (!count) throw why;
  const pick = String(typed ?? '').trim();
  if (!pick || pick.toLowerCase() === 'merged') throw new Error(`${why.message}. -f picks one of its layers (${count === 1 ? '1' : `1 to ${count}`}, or a name)`);
  return withLayer(lib, anim, { format: anim.format, label: anim.label, depth: anim.depth || 8, orientation: 1, meta: [], layers: count }, pick);
}

/**
 * info with frames (the count) and frame (the one -f picks, from 1) when it's
 * an animation lib/frames.js reads. -f also picks a page of a TIFF, a preview in a .cr3 or an image
 * of an ICO or ICNS; then `item` is 'page' or 'image', and the size is that one's; or
 * a layer (withLayer). When the output (an OUTPUTS entry) holds an animation, and -f
 * doesn't pick one frame, `kept` says what's kept and `animate` is lib/animate.js's options.
 */
async function withFrames(file, info, { frame: typed, speed, loop }, out) {
  const lib = await import('../../lib/frames.js');
  if (LAYERED.includes(info.format)) {
    if (!String(typed ?? '').trim()) return info;
    const anim = await lib.readFrames(file).catch((e) => { throw new Error(`${info.label}: ${e.message}`); });
    return withLayer(lib, anim, info, typed);
  }
  if (out.animated && info.animated && ANIMATIONS.includes(info.format) && (!String(typed ?? '').trim() || String(typed).includes('-'))) {
    const { animationPlan } = await import('../../lib/animate.js');
    const anim = await lib.readFrames(file).catch((e) => { throw new Error(`${info.label}: ${e.message}`); });
    const animate = { speed, loop, frames: typed };
    if (anim.frames.length > 1) return { ...info, frames: anim.frames.length, kept: animationPlan(anim, animate, out.id).text, animate };
  }
  const pick = lib.parseFrame(typed);
  let anim = null;
  const several = info.pages > 1 || (ICONS.includes(info.format) && info.sizes > 1) || info.images > 1;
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
    // An OpenEXR file's layers differ in these.
    const own = f.alpha == null ? {} : { alpha: f.alpha, depth: f.depth };
    return { ...out, width: f.w, height: f.h, ...own };
  }
  if (info.animated) throw new Error(`-f picks a frame of a GIF, APNG or WebP: of an animated ${info.label}, only the first frame can be read`);
  if (pick !== 1 && pick !== 'last') throw new Error(`-f ${pick}: this ${info.label} has one ${'pages' in info ? 'page' : ICONS.includes(info.format) || info.images ? 'image' : 'frame'}`);
  return info;
}

const workerArgs = (choice, options) => ({ type: choice, quality: (options.quality ?? 90) / 100, background: options.background || '',
  colours: options.colours || 256, dither: options.dither ?? true });

export const mount = transformOp({
  verb: 'Convert',
  choice: { option: 'to', label: 'To', options: OUTPUTS.map((o) => [o.id, o.label]) },
  async inspect(file, { choice, arrived, options = {} }) {
    let info, why;
    try {
      info = await imageInfo(file);
    } catch (e) {
      why = e;
    }
    if (why) info = await layersOnly(file, options.frame, why);
    const to = arrived ? pickFor(info, choice) : choice;
    const out = output(to);
    if (!why) info = await withFrames(file, info, options, out);
    const size = info.width != null ? `${info.width} × ${info.height}` : 'size unknown';
    const limit = info.vector ? svgTooBig : tooBig;
    const big = info.width != null && (limit(info.width, info.height)
      || limit(...resizedSize(info.width, info.height, options))?.replace('too big to convert', 'too big to resize to'));
    if (big) throw new Error(`${info.label}, ${big}`);
    if (!(await canWrite(out.mime))) throw new Error(`this browser can't write ${out.label}: pick another format`);
    const kind = [info.gzipped && 'gzipped', info.alpha && !info.vector && 'alpha', info.animated && (info.frames ? `${info.frames} frames` : 'animated'), info.depth > 8 && `${info.depth}-bit`].filter(Boolean);
    const text = `${info.label}, ${size}${kind.length ? ` (${kind.join(', ')})` : ''}. As ${out.label}: ${imageNotes(info, to, options).join('; ')}.`;
    return { ...info, choice: to, text };
  },
  outName: (file, info, to) => convertedName(file.name, to),
  transform({ file, info, onBytes, choice, options = {} }) {
    if (!info.vector) {
      const args = { ...workerArgs(choice, options), width: options.width, height: options.height, frame: info.frame, animate: info.animate };
      // A small file can hold many frames: what's drawn decides whether it goes to a worker.
      const size = info.animate ? Math.max(file.size, info.width * info.height * info.frames) : file.size;
      return offload('image', file, args, { onBytes, size });
    }
    return later(async () => {
      const png = await drawSvg(file, ...resizedSize(info.width, info.height, options));
      onBytes(file.size);
      return offload('image', png, workerArgs(choice, options));
    });
  },
  save: (to) => ({ description: `${output(to).label} image`, mime: output(to).mime, ext: `.${output(to).ext}` }),
});
