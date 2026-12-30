// macOS icons (.icns): the list of images in one, and their pixels. No DOM.
// lib/image.js and lib/frames.js load this only for an .icns. See
// docs/ref/formats.md, "icns".
//
//   const { images, notes } = await icnsImages(blob);
//   // [{ w, h, scale, type, stored, bits, error, data (a PNG Blob) or decode() }, …]
//   const best = largest(images);             // what `convert` takes without -f
//
// The file is 'icns' and its length, then chunks: a four-letter type, a
// length that counts these 8 bytes, and the data. The type says the size. Since
// Mac OS X 10.5 an image is a PNG or JPEG 2000 file; before that, channels
// packed one after another, with the transparency in a chunk of its own; and
// before that, Mac OS 8's palette and black-and-white icons, which old files
// still carry. Any mix of them may be in one file.

const str = (b, at, n) => String.fromCharCode(...b.subarray(at, at + n));
const be32 = (b, i) => ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;

// type: [width, height, how it's stored, scale (2: the @2x image of half this size)].
// 'file' is a PNG or JPEG 2000, but the smaller ones may be 'ARGB' or RGB instead: the data says.
const IMAGES = {
  icp4: [16, 16, 'file'], icp5: [32, 32, 'file'], icp6: [64, 64, 'file'],
  ic04: [16, 16, 'file'], ic05: [32, 32, 'file', 2], ic07: [128, 128, 'file'], ic08: [256, 256, 'file'],
  ic09: [512, 512, 'file'], ic10: [1024, 1024, 'file', 2], ic11: [32, 32, 'file', 2], ic12: [64, 64, 'file', 2],
  ic13: [256, 256, 'file', 2], ic14: [512, 512, 'file', 2],
  icsb: [18, 18, 'file'], icsB: [36, 36, 'file', 2], sb24: [24, 24, 'file'], SB24: [48, 48, 'file', 2],
  is32: [16, 16, 'rgb'], il32: [32, 32, 'rgb'], ih32: [48, 48, 'rgb'], it32: [128, 128, 'rgb'],
  icm8: [16, 12, 8], ics8: [16, 16, 8], icl8: [32, 32, 8], ich8: [48, 48, 8],
  icm4: [16, 12, 4], ics4: [16, 16, 4], icl4: [32, 32, 4], ich4: [48, 48, 4],
  'icm#': [16, 12, 1], 'ics#': [16, 16, 1], 'ICN#': [32, 32, 1], 'ich#': [48, 48, 1], ICON: [32, 32, 1],
};
// The transparency for the types above that have none of their own, by size.
const MASK8 = { '16x16': 's8mk', '32x32': 'l8mk', '48x48': 'h8mk', '128x128': 't8mk' };
const MASK1 = { '16x12': 'icm#', '16x16': 'ics#', '32x32': 'ICN#', '48x48': 'ich#' }; // the picture, then its mask

const MAX_CHUNKS = 1000; // a real file has under 30

/** The Mac's system palettes, as [r, g, b] by index. */
const PALETTE4 = ['ffffff', 'fcf305', 'ff6402', 'dd0806', 'f20884', '4600a5', '0000d4', '02abea',
  '1fb714', '006411', '562c05', '90713a', 'c0c0c0', '808080', '404040', '000000'].map((c) => [0, 2, 4].map((i) => parseInt(c.slice(i, i + 2), 16)));
let palette8 = null;
function mac256() {
  if (palette8) return palette8;
  palette8 = [];
  // The 6 × 6 × 6 cube from white down, without black; ramps of red, green,
  // blue and grey through the steps the cube misses; then black.
  for (let i = 0; i < 215; i++) palette8.push([255 - 51 * Math.floor(i / 36), 255 - 51 * (Math.floor(i / 6) % 6), 255 - 51 * (i % 6)]);
  for (const [r, g, b] of [[1, 0, 0], [0, 1, 0], [0, 0, 1], [1, 1, 1]]) {
    for (const v of [0xee, 0xdd, 0xbb, 0xaa, 0x88, 0x77, 0x55, 0x44, 0x22, 0x11]) palette8.push([r * v, g * v, b * v]);
  }
  palette8.push([0, 0, 0]);
  return palette8;
}

/** Undo the packing of `planes` channels of n bytes: 0-127 is that many + 1 bytes as they are, 128-255 is a byte 3-130 times. */
function unpack(b, planes, n) {
  const out = new Uint8Array(planes * n);
  let p = 0, o = 0;
  while (o < out.length) {
    if (p + 1 >= b.length) throw new Error('its data is cut off');
    const c = b[p++];
    if (c < 128) {
      const run = b.subarray(p, p + Math.min(c + 1, out.length - o));
      out.set(run, o);
      p += c + 1;
      o += run.length;
    } else {
      out.fill(b[p++], o, o + c - 125);
      o += c - 125;
    }
  }
  return out;
}

/** What a chunk holds from its first bytes: 'png', 'jp2', 'argb' or, for a 'file' type, plain 'rgb'. */
function kindOf(b, how) {
  if (how !== 'file') return how;
  if (be32(b, 0) === 0x89504e47) return 'png';
  if (str(b, 4, 4) === 'jP  ' || be32(b, 0) === 0xff4fff51) return 'jp2';
  return str(b, 0, 4) === 'ARGB' ? 'argb' : 'rgb';
}

/**
 * The images in an .icns, in file order (see the top of this file), and notes
 * on what else it says. An image that can't be read has `error`. Only the
 * chunks' headers are read until one is decoded.
 */
export async function icnsImages(blob) {
  const read = async (at, n) => new Uint8Array(await blob.slice(at, at + n).arrayBuffer());
  const head = await read(0, 8);
  if (head.length < 8 || str(head, 0, 4) !== 'icns') throw new Error('not an .icns file');
  const notes = [];
  const end = Math.min(blob.size, be32(head, 4));
  if (be32(head, 4) > blob.size) notes.push('the file is cut off');
  const chunks = new Map(); // type -> { at, size } of the first of each, for the masks
  const list = [];
  for (let at = 8, n = 0; at + 8 <= end; n++) {
    const b = await read(at, 8 + 32);
    const type = str(b, 0, 4), length = be32(b, 4);
    if (length < 8 || n >= MAX_CHUNKS) { notes.push('the file is damaged'); break; }
    const chunk = { type, at: at + 8, size: Math.min(length - 8, blob.size - at - 8), whole: at + length <= blob.size, head: b.subarray(8) };
    if (!chunks.has(type)) chunks.set(type, chunk);
    if (Object.hasOwn(IMAGES, type)) list.push(chunk);
    at += length;
  }

  /** The alpha channel of a w × h image from a mask chunk, or null if the file has none for it. */
  const mask = async (w, h, order) => {
    for (const types of order) {
      const c = chunks.get(types[`${w}x${h}`]);
      if (!c) continue;
      const n = w * h;
      if (types === MASK8) {
        if (c.size >= n) return read(c.at, n);
      } else if (c.size >= n / 4) {
        const bits = await read(c.at + n / 8, n / 8);
        return Uint8Array.from({ length: n }, (_, i) => ((bits[i >> 3] >> (7 - (i & 7))) & 1) * 255);
      }
    }
    return null;
  };

  const images = list.map((c) => {
    const [w, h, how, scale = 1] = IMAGES[c.type];
    const kind = kindOf(c.head, how);
    const n = w * h;
    const image = { type: c.type, w, h, scale, error: null };
    if (!c.whole || !c.size) image.error = 'its data is cut off';
    if (kind === 'png') {
      // Its own header has the real size.
      if (c.size >= 26) { image.w = be32(c.head, 16); image.h = be32(c.head, 20); }
      const depth = c.head[24], colour = c.head[25];
      image.bits = depth * ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colour] || 1);
      image.stored = `PNG, ${colour === 3 ? `${depth}-bit palette` : `${image.bits}-bit`}`;
      image.data = blob.slice(c.at, c.at + c.size, 'image/png');
      return image;
    }
    if (kind === 'jp2') {
      image.stored = 'JPEG 2000';
      image.error ||= "can't decode it: JPEG 2000 isn't read";
      return image;
    }
    const pixels = (colour) => {
      const px = new Uint8ClampedArray(n * 4);
      for (let i = 0; i < n; i++) colour(px, i * 4, i);
      return { width: w, height: h, pixels: px };
    };
    if (kind === 'argb' || kind === 'rgb') {
      image.bits = 32;
      image.stored = kind === 'argb' ? 'ARGB, 32-bit' : chunks.has(MASK8[`${w}x${h}`]) ? 'RGB and a mask, 32-bit' : 'RGB, 24-bit';
      image.decode = async () => {
        let b = await read(c.at, c.size);
        if (kind === 'argb') {
          const p = unpack(b.subarray(4), 4, n);
          return pixels((px, o, i) => { px[o] = p[n + i]; px[o + 1] = p[2 * n + i]; px[o + 2] = p[3 * n + i]; px[o + 3] = p[i]; });
        }
        const alpha = await mask(w, h, [MASK8, MASK1]);
        const a = (i) => (alpha ? alpha[i] : 255);
        if (c.type === 'it32' && be32(b, 0) === 0) b = b.subarray(4); // this type starts with four zero bytes
        const p = unpack(b, 3, n);
        return pixels((px, o, i) => { px[o] = p[i]; px[o + 1] = p[n + i]; px[o + 2] = p[2 * n + i]; px[o + 3] = a(i); });
      };
      return image;
    }
    image.bits = how;
    image.stored = how === 1 ? 'black and white' : `${how}-bit, the Mac's palette`;
    if (c.size < n * how / 8) image.error ||= 'its data is too short';
    image.decode = async () => {
      const b = await read(c.at, n * how / 8);
      const alpha = await mask(w, h, [MASK1, MASK8]);
      const map = how === 1 ? [[255, 255, 255], [0, 0, 0]] : how === 4 ? PALETTE4 : mac256();
      return pixels((px, o, i) => {
        px.set(map[(b[(i * how) >> 3] >> (8 - how - ((i * how) & 7))) & ((1 << how) - 1)], o);
        px[o + 3] = alpha ? alpha[i] : 255;
      });
    };
    return image;
  });
  return { images, notes };
}

/** The image `convert` takes when none is asked for: the largest that can be read, with the most colours. */
export function largest(images) {
  return images.filter((i) => !i.error).reduce((a, i) => (!a || i.w * i.h > a.w * a.h || (i.w * i.h === a.w * a.h && i.bits > a.bits) ? i : a), null);
}
