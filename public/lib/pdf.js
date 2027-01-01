// Images as a PDF, a page each (the `pdf` command). Writing only: nothing here
// reads a PDF. No DOM: runs in a worker (lib/tasks.js `pdf`).
//
//   const pages = await imagePages(items);            // items: lib/image.js listImages'
//   const plan = pdfPlan(pages, { paper: 'a4' });     // { pages: [{ width, height, box }], text } or { error }
//   const blob = await writePdf(pages, { plan });
//
// A PDF is numbered objects, then a table of where each starts. Each page here
// is three: the page, a line or two that draw its image, and the image. A JPEG goes
// in as it is (PDF has a JPEG filter), less its metadata, so it loses nothing
// and costs no more than the file. Everything else is decoded and deflated with
// PNG's row filters: black and white at 1 bit, grey at 8, colour at 24, and
// transparency as a second, grey image (the soft mask).

import { filterRow } from './animate.js';
import { STRIP } from './imagefmt.js';
import { imageRows, loadBitmap } from './image.js';

const MM = 72 / 25.4;      // PDF's unit is 1/72 inch
const DPI = 96;            // for an image that doesn't say
const MAX_SIDE = 14400;    // the largest page Acrobat takes (200 inches)
const MIN_SIDE = 3;        // and the smallest

/** Page sizes, [id, label, width, height in points]; 'fit' is the image's own size. */
export const PAPERS = [
  ['fit', 'Image size'],
  ['a4', 'A4', 210 * MM, 297 * MM],
  ['letter', 'Letter', 612, 792],
  ['a3', 'A3', 297 * MM, 420 * MM],
  ['a5', 'A5', 148 * MM, 210 * MM],
  ['legal', 'Legal', 612, 1008],
];

const be16 = (b, i) => (b[i] << 8) | b[i + 1];
const be32 = (b, i) => ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
const str = (b, at, n) => String.fromCharCode(...b.subarray(at, at + n));

// ------------------------------------------------------------------ JPEG

/**
 * A JPEG's parts, from its bytes `b` (or its first few KB, for the header):
 * { sof (the frame marker), depth, width, height (as stored), channels, ids,
 * adobe (has Adobe's marker), dpi ([x, y] from JFIF, or null), icc (its colour
 * profile, or null), keep (the pieces of `b` a decoder needs) }. Left out of
 * `keep`: EXIF (where the photo was taken), XMP, comments, and whatever follows
 * the image (a phone's second picture or video clip).
 */
export function jpegParts(b) {
  const j = { sof: 0, keep: [b.subarray(0, 2)], adobe: false, dpi: null, icc: null };
  const icc = [];
  let i = 2;
  while (i + 2 <= b.length && b[i] === 0xff) {
    const m = b[i + 1];
    if (m === 0xff) { i++; continue; } // fill byte
    if (m === 0xd9 || i + 4 > b.length) break; // the end of the image, or of `b`
    const at = i + 4, end = i + 2 + be16(b, i + 2);
    let keep = !(m >= 0xe0 && m <= 0xef) && m !== 0xfe;
    if (m === 0xe0 && str(b, at, 5) === 'JFIF\0') {
      keep = true;
      const unit = b[at + 7], k = { 1: 1, 2: 2.54 }[unit];
      if (k) j.dpi = [be16(b, at + 8) * k, be16(b, at + 10) * k];
    } else if (m === 0xee && str(b, at, 5) === 'Adobe') {
      keep = j.adobe = true;
    } else if (m === 0xe2 && str(b, at, 12) === 'ICC_PROFILE\0') {
      icc.push([b[at + 12], b.subarray(at + 14, end)]);
    } else if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      const channels = b[at + 5];
      Object.assign(j, { sof: m, depth: b[at], height: be16(b, at + 1), width: be16(b, at + 3), channels,
        ids: Array.from({ length: channels }, (_, k) => b[at + 6 + 3 * k]) });
    }
    if (keep) j.keep.push(b.subarray(i, end));
    i = end;
    if (m === 0xda) { // the scan's data runs to the next real marker
      const from = i;
      for (;;) {
        i = b.indexOf(0xff, i);
        if (i < 0 || i + 1 >= b.length) { i = b.length; break; }
        const n = b[i + 1];
        if (n === 0 || (n >= 0xd0 && n <= 0xd7)) i += 2;
        else if (n === 0xff) i++;
        else break;
      }
      j.keep.push(b.subarray(from, i));
    }
  }
  j.keep.push(new Uint8Array([0xff, 0xd9]));
  if (icc.length) j.icc = joined(icc.sort((x, y) => x[0] - y[0]).map((x) => x[1]));
  return j;
}

function joined(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

const SPACES = { 1: ['/DeviceGray', 'GRAY'], 3: ['/DeviceRGB', 'RGB '], 4: ['/DeviceCMYK', 'CMYK'] };

/** Whether PDF's JPEG filter reads it: baseline, extended or progressive, 8-bit, grey / RGB / CMYK. */
const plainJpeg = (j) => j.sof >= 0xc0 && j.sof <= 0xc2 && j.depth === 8 && j.width > 0 && j.height > 0 && !!SPACES[j.channels];

/** A JPEG file as a PDF image. */
function jpegImage(j, orientation = 1) {
  const [device, kind] = SPACES[j.channels];
  return {
    width: j.width, height: j.height, orientation, bits: 8, space: device, filter: '/DCTDecode',
    icc: j.icc && j.icc.length > 128 && str(j.icc, 36, 4) === 'acsp' && str(j.icc, 16, 4) === kind ? j.icc : null,
    channels: j.channels,
    // Adobe writes CMYK upside down (0 is full ink), and everyone follows. Channels called R, G, B aren't YCbCr.
    more: j.channels === 4 && j.adobe ? ' /Decode [1 0 1 0 1 0 1 0]'
      : j.channels === 3 && !j.adobe && j.ids.join() === '82,71,66' ? ' /DecodeParms << /ColorTransform 0 >>' : '',
    data: new Blob(j.keep),
  };
}

// ------------------------------------------------------------------ pages

/** A PNG's pHYs as [x, y] dots an inch, or null. */
function pngDpi(b) {
  for (let i = 8; i + 17 <= b.length; i += be32(b, i) + 12) {
    const type = str(b, i + 4, 4);
    if (type === 'IDAT') break;
    if (type === 'pHYs' && b[i + 16] === 1) return [be32(b, i + 8) * 0.0254, be32(b, i + 12) * 0.0254];
  }
  return null;
}

/** 72 (or less) is what a camera or an editor writes when it has no idea, so only more than that counts. */
const known = (dpi) => (dpi?.every((d) => d > 73 && d <= 10000) ? dpi : null);

/**
 * The pages `items` (listImages') make: { file, path, format, page (a TIFF's
 * page, from 0, or null), width, height, dpi ([x, y], or null), orientation (a
 * JPEG's, applied when it's drawn) }. A TIFF gives a page for each of its own,
 * but for thumbnails, masks and ones it can't decode (`skipped` counts those).
 */
export async function imagePages(items) {
  const pages = [];
  let skipped = 0;
  for (const { source: { path, file }, info, size: [width, height] } of items) {
    const one = { file, path, format: info.format, page: null, width, height, dpi: null, orientation: 1 };
    if (info.format === 'tif' && !info.raw) {
      const list = await (await import('./tiff.js')).tiffPages(file);
      list.forEach((p, page) => {
        if (p.unsupported || (p.kind && list.length > 1)) skipped++;
        else pages.push({ ...one, page, width: p.width, height: p.height, dpi: known(p.dpi) });
      });
      continue;
    }
    if (info.format === 'jpg' || info.format === 'png') {
      const head = new Uint8Array(await file.slice(0, 1 << 16).arrayBuffer());
      if (info.format === 'png') one.dpi = known(pngDpi(head));
      else {
        const turned = info.orientation >= 5;
        const dpi = known(jpegParts(head).dpi);
        one.dpi = dpi && turned ? [dpi[1], dpi[0]] : dpi;
        one.orientation = info.orientation;
      }
    }
    pages.push(one);
  }
  return { pages, skipped };
}

const mm = (pt) => Math.round(pt / MM);

/**
 * Where each page's image goes: { pages: [{ width, height, box: [x, y, w, h], white }]
 * (points, from the bottom left; `white`: paint the page first), text }, or { error }. `paper`: a PAPERS id.
 * On paper an image fills the page inside `margin` (mm), keeping its shape, and
 * the page is turned to suit it.
 */
export function pdfPlan(images, { paper = 'fit', margin = 0 } = {}) {
  const [, label, pw, ph] = PAPERS.find((p) => p[0] === paper) || PAPERS[0];
  const m = (Number(margin) || 0) * MM;
  if (pw && 2 * m > pw - 10 * MM) return { error: `a margin of ${margin} mm leaves no room on ${label} (-m)` };
  const pages = images.map(({ width, height, dpi }) => {
    let w = (width / (dpi?.[0] || DPI)) * 72, h = (height / (dpi?.[1] || DPI)) * 72;
    const [W, H] = !pw ? [MAX_SIDE, MAX_SIDE] : w > h ? [ph, pw] : [pw, ph];
    const fill = Math.min((W - 2 * m) / w, (H - 2 * m) / h);
    const k = pw ? fill : Math.min(1, fill);
    w *= k;
    h *= k;
    const page = pw ? [W, H] : [Math.max(MIN_SIDE, w + 2 * m), Math.max(MIN_SIDE, h + 2 * m)];
    return { width: page[0], height: page[1], box: [(page[0] - w) / 2, (page[1] - h) / 2, w, h], white: !!pw || m > 0 };
  });
  const sizes = new Set(pages.map((p) => `${mm(p.width)} × ${mm(p.height)} mm`));
  const text = pw ? `${label}${pages.some((p) => p.width > p.height) ? ', turned for wide images' : ''}`
    : sizes.size === 1 ? [...sizes][0] : 'each page the size of its image';
  return { pages, text: text + (m ? `, ${margin} mm margin` : '') };
}

// ------------------------------------------------------------------ pixels

function deflater() {
  const cs = new CompressionStream('deflate');
  const w = cs.writable.getWriter();
  const out = new Response(cs.readable).blob();
  return { write: (b) => w.write(b), end: async () => { await w.close(); return out; } };
}

/** The strips of an image's rows, a few at a time. */
function* strips({ width, height, rows }) {
  for (let top = 0; top < height; top += STRIP) {
    const n = Math.min(STRIP, height - top);
    yield { px: rows(top, n), n, width };
  }
}

/** What the pixels need: { alpha, grey, bilevel (only black and white) }. */
function look(img) {
  const has = { alpha: false, grey: true, bilevel: true };
  for (const { px } of strips(img)) {
    for (let i = 0; i < px.length; i += 4) {
      const r = px[i];
      if (px[i + 3] !== 255) has.alpha = true;
      if (r !== px[i + 1] || r !== px[i + 2]) { has.grey = has.bilevel = false; if (has.alpha) return has; }
      else if (r !== 0 && r !== 255) has.bilevel = false;
    }
  }
  return has;
}

/** Black and white at a bit a pixel, deflated. */
async function packBits(img) {
  const rowBytes = (img.width + 7) >> 3;
  const out = deflater();
  for (const { px, n, width } of strips(img)) {
    const bits = new Uint8Array(rowBytes * n);
    for (let y = 0, i = 0; y < n; y++) {
      for (let x = 0; x < width; x++, i += 4) if (px[i]) bits[y * rowBytes + (x >> 3)] |= 128 >> (x & 7);
    }
    await out.write(bits);
  }
  return out.end();
}

/** `channels` (indexes into RGBA) of the pixels, deflated behind PNG's filters, or behind none if that's smaller. */
async function packBytes(img, channels) {
  const c = channels.length, rowBytes = img.width * c;
  const plain = deflater(), filtered = deflater();
  const tries = [1, 2, 3, 4].map(() => new Uint8Array(rowBytes));
  let up = new Uint8Array(rowBytes);
  for (const { px, n, width } of strips(img)) {
    const a = new Uint8Array((rowBytes + 1) * n), b = new Uint8Array((rowBytes + 1) * n);
    for (let y = 0; y < n; y++) {
      const at = y * (rowBytes + 1);
      const row = a.subarray(at + 1, at + 1 + rowBytes);
      for (let x = 0, i = y * width * 4, o = 0; x < width; x++, i += 4) for (let k = 0; k < c; k++) row[o++] = px[i + channels[k]];
      const type = filterRow(row, up, tries, c);
      b[at] = type;
      b.set(type ? tries[type - 1] : row, at + 1);
      up = row;
    }
    await Promise.all([plain.write(a), filtered.write(b)]);
  }
  const [p, f] = await Promise.all([plain.end(), filtered.end()]);
  return p.size <= f.size ? p : f;
}

/** Decoded pixels (lib/image.js imageRows) as a PDF image, exactly; as a JPEG with `quality` (0-1), if that's smaller and nothing is transparent. */
async function pixelImage(img, quality) {
  const { width, height } = img;
  const has = look(img);
  const image = (channels, data) => ({
    width, height, bits: 8, channels, space: SPACES[channels][0], filter: '/FlateDecode',
    more: ` /DecodeParms << /Predictor 15 /Colors ${channels} /Columns ${width} >>`, data,
  });
  const exact = has.bilevel ? { ...image(1, await packBits(img)), bits: 1, more: '' }
    : has.grey ? image(1, await packBytes(img, [0])) : image(3, await packBytes(img, [0, 1, 2]));
  if (has.alpha) return { ...exact, mask: image(1, await packBytes(img, [3])) };
  if (!quality) return exact;
  const lossy = await toJpeg(await img.bitmap(), quality);
  return lossy.data.size < exact.data.size ? lossy : exact;
}

async function toJpeg(bitmap, quality) {
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) throw new Error(`can't make a ${bitmap.width} × ${bitmap.height} canvas (out of memory?)`);
  ctx.drawImage(bitmap, 0, 0);
  const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality });
  if (blob.type !== 'image/jpeg' || !blob.size) throw new Error("the browser couldn't write it as a JPEG");
  return jpegImage(jpegParts(new Uint8Array(await blob.arrayBuffer())));
}

async function pageImage({ file, format, page, orientation }, quality) {
  if (format === 'jpg') {
    const j = jpegParts(new Uint8Array(await file.arrayBuffer()));
    if (plainJpeg(j)) {
      // Decoded even when it goes in as it is: a broken one should fail here, not in the reader's hands.
      const bitmap = await loadBitmap(file);
      try {
        const same = jpegImage(j, orientation);
        if (!quality) return same;
        const lossy = await toJpeg(bitmap, quality);
        return lossy.data.size < same.data.size ? lossy : same;
      } finally {
        bitmap.close();
      }
    }
  }
  const { readTiff } = page == null ? {} : await import('./tiff.js');
  const img = await imageRows(file, readTiff && ((check) => file.arrayBuffer().then((a) => readTiff(new Uint8Array(a), check, page))));
  try {
    return await pixelImage(img, quality);
  } finally {
    img.close();
  }
}

// ------------------------------------------------------------------ the file

// How each EXIF orientation puts an image's unit square (up is up) on the page's.
const TURNS = {
  1: [1, 0, 0, 1, 0, 0], 2: [-1, 0, 0, 1, 1, 0], 3: [-1, 0, 0, -1, 1, 1], 4: [1, 0, 0, -1, 0, 1],
  5: [0, -1, -1, 0, 1, 1], 6: [0, -1, 1, 0, 0, 1], 7: [0, 1, 1, 0, 0, 0], 8: [0, 1, -1, 0, 1, 0],
};

const num = (v) => String(Math.round(v * 1000) / 1000);

/**
 * The PDF, as a Blob. `images`: imagePages' pages; `plan`: pdfPlan's for them.
 * `quality` (0-1): JPEG where that's smaller, else nothing is lost. onPage(1)
 * after each. Throws for an image that can't be decoded, naming it.
 */
export async function writePdf(images, { plan, quality = 0 }, onPage = () => {}) {
  // The second line's high bytes tell a mail program or FTP that this isn't text.
  const parts = [new Uint8Array([...new TextEncoder().encode('%PDF-1.4\n%'), 0xe2, 0xe3, 0xcf, 0xd3, 10])];
  let at = parts[0].length;
  const offsets = []; // of object i + 1
  const put = (...add) => {
    for (const p of add) {
      const blob = new Blob([p]);
      parts.push(blob);
      at += blob.size;
    }
  };
  const reserve = () => offsets.push(0);
  const object = (body, data = null, id = reserve()) => {
    offsets[id - 1] = at;
    if (data) put(`${id} 0 obj\n<< ${body} /Length ${data.size} >>\nstream\n`, data, '\nendstream\nendobj\n');
    else put(`${id} 0 obj\n<< ${body} >>\nendobj\n`);
    return id;
  };

  const profiles = []; // { icc, id }: photos off one phone share a profile
  const profile = (icc, channels) => {
    let p = profiles.find((q) => q.icc.length === icc.length && q.icc.every((v, i) => v === icc[i]));
    if (!p) profiles.push(p = { icc, id: object(`/N ${channels}`, new Blob([icc])) });
    return p.id;
  };
  const picture = (img) => {
    const mask = img.mask ? ` /SMask ${picture(img.mask)} 0 R` : '';
    const space = img.icc ? `[/ICCBased ${profile(img.icc, img.channels)} 0 R]` : img.space;
    return object(`/Type /XObject /Subtype /Image /Width ${img.width} /Height ${img.height} /ColorSpace ${space} /BitsPerComponent ${img.bits}`
      + `${mask} /Filter ${img.filter}${img.more}`, img.data);
  };

  const catalog = reserve(), tree = reserve();
  const kids = [];
  for (const [i, source] of images.entries()) {
    let img;
    try {
      img = await pageImage(source, quality);
    } catch (e) {
      throw new Error(`${source.path}${source.page == null ? '' : `, page ${source.page + 1}`}: ${e?.message || e}`);
    }
    const { width, height, box: [x, y, w, h], white } = plan.pages[i];
    const [a, b, c, d, e, f] = TURNS[img.orientation] || TURNS[1];
    // Bare page isn't white to every program: some show it clear, or crop the page to what's drawn on it.
    const paint = white ? `1 g 0 0 ${num(width)} ${num(height)} re f\n` : '';
    const draw = `${paint}q ${[w * a, h * b, w * c, h * d, x + w * e, y + h * f].map(num).join(' ')} cm /Im Do Q`;
    const image = picture(img), content = object('', new Blob([draw]));
    kids.push(object(`/Type /Page /Parent ${tree} 0 R /MediaBox [0 0 ${num(width)} ${num(height)}] /Resources << /XObject << /Im ${image} 0 R >> >> /Contents ${content} 0 R`));
    onPage(1);
  }
  object(`/Type /Pages /Count ${kids.length} /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}]`, null, tree);
  object(`/Type /Catalog /Pages ${tree} 0 R`, null, catalog);

  const xref = at;
  // Each entry is exactly 20 bytes, the space before the line end included.
  put(`xref\n0 ${offsets.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`
    + `trailer\n<< /Size ${offsets.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return new Blob(parts, { type: 'application/pdf' });
}
