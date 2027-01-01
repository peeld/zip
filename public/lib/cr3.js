// Canon's newer camera raw (.cr3): the JPEG previews in one, and a list of the
// raw images, which aren't read. No DOM. lib/image.js and lib/frames.js load
// this only for a .cr3. See docs/ref/formats.md, "cr3".
//
//   const { images, orientation, meta, notes } = await cr3Images(blob);
//   // [{ w, h, raw, stored, error, load() (a Promise of a JPEG Blob) }, …], the largest preview first
//   const best = images.find((i) => !i.error);   // what `convert` takes without -f
//
// The file is made of boxes, as an MP4 is (a length, a four-letter type, the
// data): `ftyp` with the brand 'crx ', then `moov`, which has a `trak` for each
// image in `mdat`. The first is a JPEG of the full size. Canon's own `uuid`
// boxes hold two smaller JPEGs, and the EXIF cut into small TIFFs (CMT1 to CMT4).

import { jpegHeader, firstIfd } from './tiff.js';

const str = (b, at, n) => String.fromCharCode(...b.subarray(at, at + n));
const be16 = (b, i) => (b[i] << 8) | b[i + 1];
const be32 = (b, i) => ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
const be64 = (b, i) => be32(b, i) * 2 ** 32 + be32(b, i + 4);

const CANON = '85c0b687820f11e08111f4ce462b6a48'; // in moov: CMT1 to CMT4, THMB
const PREVIEW = 'eaf42b5e1c984b88b9fbb7dc406e4d16'; // PRVW, after 8 bytes
const XMP = 'be7acfcb97a942e89c71999491e3afac';

const MAX_BOXES = 1000; // in one box; a real file has under 20

const ORIENTATION = 274, TEXT = [270, 305, 315, 33432]; // description, software, artist, copyright

/** An EXIF block that says only which way up the image is, for the start of a JPEG. */
const exifTurn = (o) => new Uint8Array([0xff, 0xe1, 0, 34, 0x45, 0x78, 0x69, 0x66, 0, 0, // 'Exif'
  0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 1, 18, 0, 3, 0, 0, 0, 1, 0, o, 0, 0, 0, 0, 0, 0]);

/**
 * The images in a .cr3: the previews, largest first, then any that can't be
 * read (with `error`), the camera's raw data (`raw`) last. Sizes are as shown:
 * the camera stores every image as the sensor saw it and says how to turn it
 * once (`orientation`, 1-8), so that's put in each JPEG for the browser to do.
 * `meta`: ['EXIF', 'GPS location', 'XMP', 'text'], those it has.
 * Only headers are read until an image is decoded.
 */
export async function cr3Images(blob) {
  const read = async (at, n) => new Uint8Array(await blob.slice(at, at + n).arrayBuffer());
  const head = await read(0, 12);
  if (str(head, 4, 8) !== 'ftypcrx ') throw new Error('not a .cr3 file');
  const notes = new Set();

  /** The boxes between two places: { type, id (a uuid's), at (of its data), end }. */
  const boxes = async (at, end) => {
    const list = [];
    while (at + 8 <= end) {
      const b = await read(at, 32);
      if (b.length < 8) break;
      let size = be32(b, 0), skip = 8;
      if (size === 1 && b.length >= 16) { size = be64(b, 8); skip = 16; }
      if (size === 0) size = end - at; // the rest
      const box = { type: str(b, 4, 4), at: at + skip, end: at + size };
      if (box.type === 'uuid') {
        box.id = Array.from(b.subarray(skip, skip + 16), (v) => v.toString(16).padStart(2, '0')).join('');
        box.at += 16;
      }
      if (box.end < box.at || list.length >= MAX_BOXES) { notes.add('the file is damaged'); break; }
      if (box.end > end) { notes.add('the file is cut off'); box.end = end; }
      list.push(box);
      at += size;
    }
    return list;
  };
  const inside = (box, skip = 0) => (box ? boxes(box.at + skip, box.end) : []);
  const find = (list, type) => list.find((b) => b.type === type);

  const top = await boxes(0, blob.size);
  const moov = await inside(find(top, 'moov'));
  const canon = await inside(moov.find((b) => b.id === CANON));

  const meta = [];
  const ifd = async (type) => {
    const box = find(canon, type);
    // Damaged, or not there: the images can still be read.
    return box ? firstIfd(blob.slice(box.at, box.end)).catch(() => null) : null;
  };
  const first = await ifd('CMT1'), gps = await ifd('CMT4');
  const turn = first ? (await first.get(ORIENTATION))[0] : 1;
  const orientation = turn >= 1 && turn <= 8 ? turn : 1;
  if (find(canon, 'CMT2')) meta.push('EXIF');
  if (gps && [...gps.fields.keys()].some((k) => k !== 0)) meta.push('GPS location'); // tag 0 is only a version
  if (top.some((b) => b.id === XMP)) meta.push('XMP');
  if (TEXT.some((k) => first?.fields.get(k)?.count > 1)) meta.push('text'); // one byte: a blank

  /** An image of w × h (as the file says) whose JPEG is `size` bytes at `at`. */
  const jpeg = async (at, size, w, h) => {
    const image = { w, h, raw: false, stored: 'JPEG', error: null };
    const j = at + size <= blob.size ? await jpegHeader(read, at, size) : null;
    if (at + size > blob.size) image.error = 'its data is cut off';
    else if (!j || j.lossless) image.error = "can't decode it: it isn't a JPEG";
    else {
      [image.w, image.h] = [j.width, j.height];
      image.stored = `JPEG, ${j.channels === 1 ? 'grey' : 'YCbCr'}, ${j.depth}-bit`;
      // Any EXIF of its own is left out: the browser should turn it once.
      image.load = async () => {
        const b = await read(at, size);
        const parts = [b.subarray(0, 2), ...(orientation > 1 ? [exifTurn(orientation)] : [])];
        let from = 2;
        for (const [s, e] of [...j.exif, [size, size]]) { parts.push(b.subarray(from, s)); from = e; }
        // As one array: Firefox goes by a Blob's first part to tell the format, and two bytes aren't enough.
        const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
        let o = 0;
        for (const p of parts) { out.set(p, o); o += p.length; }
        return new Blob([out], { type: 'image/jpeg' });
      };
    }
    return image;
  };

  const images = [];
  for (const trak of moov.filter((b) => b.type === 'trak')) {
    let list = await inside(trak);
    for (const type of ['mdia', 'minf', 'stbl']) list = await inside(find(list, type));
    const data = async (type, n) => { const b = find(list, type); return b ? read(b.at, Math.min(n, b.end - b.at)) : new Uint8Array(); };
    const desc = await data('stsd', 256), sizes = await data('stsz', 16);
    if (str(desc, 12, 4) !== 'CRAW') continue; // the camera's settings, or sound
    const w = be16(desc, 40), h = be16(desc, 42);
    if (str(desc, 0, desc.length).includes('CMP1')) { // how the raw data is compressed
      images.push({ w, h, raw: true, stored: 'camera raw', error: "can't decode it: the camera's raw data isn't read" });
      continue;
    }
    const wide = await data('co64', 16), narrow = await data('stco', 12);
    const at = wide.length === 16 ? be64(wide, 8) : be32(narrow, 8);
    images.push(await jpeg(at, be32(sizes, 4) || be32(sizes, 12), w, h));
  }
  // Canon's own boxes: some fields, with the size among them, then the JPEG.
  const small = async (box, size, length) => {
    if (!box) return;
    const b = await read(box.at, 16);
    images.push(await jpeg(box.at + 16, be32(b, length), be16(b, size), be16(b, size + 2)));
  };
  await small(find(await inside(top.find((b) => b.id === PREVIEW), 8), 'PRVW'), 6, 12);
  await small(find(canon, 'THMB'), 4, 8);

  if (orientation >= 5) for (const i of images) [i.w, i.h] = [i.h, i.w];
  const rank = (i) => (i.raw ? 2 : i.error ? 1 : 0);
  images.sort((a, b) => rank(a) - rank(b) || b.w * b.h - a.w * a.h);
  return { images, orientation, meta, notes: [...notes] };
}
