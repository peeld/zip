// A contact sheet as one image: tiles in rows, each a picture fitted in a box
// with its name under it (the `sheet` command). No DOM: drawn in a worker
// (lib/tasks.js `sheet`).
//
//   const plan = sheetPlan([[64, 48], [20, 40]], { width: 160 });  // { columns, tile, pages, text } or { error }
//   const blob = await drawSheet({ files, labels }, { plan, page: 0, type: 'png' });
//
// Pictures are never made bigger. A sheet too big for one canvas is split into
// pages, each drawn on its own.

import { OUTPUTS, QUALITY, canWrite, colourRgb, loadBitmap, output, scaled } from './image.js';
import { framePngs, readFrames } from './frames.js';

export const GAP = 8;          // around and between tiles
export const LABEL = 18;       // the line under a tile
const FONT = '12px monospace';
const WIDTH = 160;             // a tile's width unless -w says (less if every picture is smaller)
const MAX_SIDE = 16383;        // WebP's limit, and within every browser's canvas
const MAX_PIXELS = 64e6;       // of one page: 256 MB while it's drawn
const PREVIEW_WIDTH = 1200;    // a preview's pixels across, at most
const PREVIEW_HEIGHT = 4000;   // and down, unless one row is taller
const PREVIEW_TILES = 100;     // each one is an image to decode

/** The formats a sheet can be. */
export const SHEET_TYPES = OUTPUTS.filter((o) => ['png', 'jpeg', 'webp'].includes(o.id));

/**
 * How pictures of `sizes` ([w, h] each) are laid out: { columns, tile: [w, h],
 * labels, pages: [{ from, to (indexes, `to` not included), width, height }],
 * text }, or { error }. A tile has the pictures' own shape when they share
 * one, else it's no taller than wide.
 */
export function sheetPlan(sizes, { width, columns, labels = true } = {}) {
  const n = sizes.length;
  const w = Number(width) || Math.min(WIDTH, Math.max(...sizes.map((s) => s[0])));
  const shapes = sizes.map(([a, b]) => b / a);
  const tallest = Math.max(...shapes);
  const one = tallest - Math.min(...shapes) < 0.02;
  const h = Math.max(1, Math.round(w * (one ? tallest : Math.min(1, tallest))));
  const cw = w + GAP, ch = h + GAP + (labels ? LABEL : 0);
  const widest = Math.floor((MAX_SIDE - GAP) / cw);
  // Left alone, the sheet comes out about 3:2.
  const cols = Math.min(n, Number(columns) || Math.max(1, Math.min(widest, Math.round(Math.sqrt(1.5 * n * ch / cw)))));
  const sheetWidth = cols * cw + GAP;
  if (cols > widest) return { error: `${cols} columns of ${w} px are too wide for one image (at most ${MAX_SIDE} pixels a side): fewer columns (-c) or narrower tiles (-w)` };
  const rows = Math.floor((Math.min(MAX_SIDE, MAX_PIXELS / sheetWidth) - GAP) / ch);
  if (rows < 1) return { error: `tiles of ${w} × ${h} are too big: narrower ones (-w)` };
  const pages = [];
  for (let from = 0; from < n; from += rows * cols) {
    const to = Math.min(n, from + rows * cols);
    pages.push({ from, to, width: sheetWidth, height: Math.ceil((to - from) / cols) * ch + GAP });
  }
  const text = [`${cols} across, tiles of ${w} × ${h}`,
    pages.length > 1 ? `too big for one image: ${pages.length} sheets, the first ${pages[0].width} × ${pages[0].height}` : `${pages[0].width} × ${pages[0].height} in all`].join('; ');
  return { columns: cols, tile: [w, h], labels, pages, text };
}

/**
 * `plan` cut down for a preview: the first rows of its first page, drawn
 * smaller (`scale`) when it's wide. `total`: how many pictures the whole has.
 */
export function previewPlan(plan) {
  const { columns, tile: [, h], pages } = plan;
  const { width, to: last } = pages[0];
  const ch = h + GAP + (plan.labels ? LABEL : 0);
  const scale = Math.min(1, PREVIEW_WIDTH / width);
  const rows = Math.max(1, Math.min(Math.floor(PREVIEW_TILES / columns), Math.floor((PREVIEW_HEIGHT / scale - GAP) / ch)));
  const to = Math.min(last, rows * columns, PREVIEW_TILES);
  return { ...plan, scale, total: pages[pages.length - 1].to, pages: [{ from: 0, to, width, height: Math.ceil(to / columns) * ch + GAP }] };
}

/** `text` cut in the middle until it's at most `width` wide in ctx's font. The end keeps more: the number and the extension. */
function fitText(ctx, text, width) {
  if (ctx.measureText(text).width <= width) return text;
  const chars = [...text];
  for (let n = chars.length - 1; n > 0; n--) {
    const tail = Math.ceil(n * 0.6);
    const cut = `${chars.slice(0, n - tail).join('')}…${chars.slice(-tail).join('')}`;
    if (ctx.measureText(cut).width <= width) return cut;
  }
  return '';
}

/** The pictures from..to: { index, bitmap }, or { index, error }. `picked`: the frame each tile shows, when it's one file's frames. */
async function* pictures(files, picked, { from, to }) {
  if (!picked) {
    for (let index = from; index < to; index++) {
      try {
        yield { index, bitmap: await loadBitmap(files[index]) };
      } catch (error) {
        yield { index, error };
      }
    }
    return;
  }
  const at = new Map(picked.map((frame, index) => [frame, index]));
  for await (const { index: frame, blob } of framePngs(await readFrames(files[0])).all()) {
    const index = at.get(frame);
    if (index >= to) return;
    if (index >= from) yield { index, bitmap: await createImageBitmap(blob) };
  }
}

/**
 * Page `page` of `plan` (sheetPlan's) as a Blob of OUTPUTS[type]. `files`: a
 * picture each; or one file and `picked`, the indexes of its frames
 * (lib/frames.js) to show. `labels`: a text per tile. A picture that can't be
 * decoded leaves a box that says so. onTile(1) after each tile. For a preview
 * (previewPlan's plan) the files can be small copies, with the pictures' real
 * `sizes` to lay them out by.
 */
export async function drawSheet({ files, picked = null, labels, sizes = null }, { plan, page, type = 'png', background = '', quality = QUALITY }, onTile = () => {}) {
  const out = output(type);
  if (!(await canWrite(out.mime))) throw new Error(`this browser can't write ${out.label}`);
  const { columns, tile: [w, h], pages, scale = 1 } = plan;
  const { from, width, height } = pages[page];
  const canvas = new OffscreenCanvas(Math.round(width * scale), Math.ceil(height * scale));
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) throw new Error(`can't make a ${width} × ${height} canvas (out of memory?)`);
  const bg = colourRgb(background || 'white');
  ctx.fillStyle = `rgb(${bg.join(',')})`;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.scale(scale, scale);
  // Text in whichever of black and white stands out.
  ctx.fillStyle = ctx.strokeStyle = bg[0] * 0.299 + bg[1] * 0.587 + bg[2] * 0.114 > 140 ? '#000' : '#fff';
  ctx.font = FONT;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for await (const { index, bitmap, error } of pictures(files, picked, pages[page])) {
    const x = GAP + ((index - from) % columns) * (w + GAP);
    const y = GAP + Math.floor((index - from) / columns) * (h + GAP + (plan.labels ? LABEL : 0));
    if (error) {
      ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
      ctx.fillText(fitText(ctx, "can't read", w), x + w / 2, y + h / 2);
    } else {
      // By the longer side, so it doesn't matter if the size is from before an EXIF turn.
      const real = sizes ? Math.max(...sizes[index]) / Math.max(bitmap.width, bitmap.height) : 1;
      const rw = bitmap.width * real, rh = bitmap.height * real;
      const k = Math.min(1, w / rw, h / rh);
      const pw = Math.max(1, Math.round(rw * k)), ph = Math.max(1, Math.round(rh * k));
      const dw = Math.max(1, Math.round(pw * scale)), dh = Math.max(1, Math.round(ph * scale)); // in the canvas's own pixels
      const smaller = dw < bitmap.width || dh < bitmap.height;
      ctx.drawImage(smaller ? scaled(bitmap, dw, dh) : bitmap, x + Math.floor((w - pw) / 2), y + Math.floor((h - ph) / 2), pw, ph);
      bitmap.close();
    }
    if (plan.labels) ctx.fillText(fitText(ctx, labels[index], w), x + w / 2, y + h + LABEL / 2);
    onTile(1);
  }
  const blob = await canvas.convertToBlob(out.lossy ? { type: out.mime, quality } : { type: out.mime });
  if (blob.type !== out.mime || !blob.size) throw new Error(`the browser couldn't write the sheet as ${out.label} (too big?)`);
  return blob;
}
