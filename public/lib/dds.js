// DirectDraw Surface textures (.dds), read only: a header, then the pixels as
// a graphics card takes them, often in blocks of 4 × 4 (BC1 to BC7, once
// called DXT and ATI). One file can hold a cube map's six faces, an array of
// textures or the slices of a volume, each with its smaller copies (mip
// levels). No DOM: pixels in, RGBA out. See docs/ref/formats.md, "DDS".
//
//   const t = await ddsInfo(blob);               // { width, height, format, images, mips, unsupported, … }
//   const img = await readDds(blob, check, k);   // image k at its full size: { width, height, pixels (RGBA) }
//
// Only the bytes of the image asked for are read. The smaller copies are
// counted but not given: they're the same picture.

const le32 = (b, i) => (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0;
const str = (b, at, n) => String.fromCharCode(...b.subarray(at, at + n));

/** The most images listed: a damaged header can claim billions. */
const MAX_IMAGES = 10000;

// ------------------------------------------------------------------ formats
// A pixel format is one of:
//   { name, bc: 1-7, signed, bytes }        blocks of 4 × 4, `bytes` each
//   { name, bits, masks: [r, g, b, a], grey, signed }  one little-endian number a pixel
//   { name, bits, type, channels }          numbers side by side ('f32', 'f16', 'un16', 'sn16')
//   { name, bits, packed: '11f' | '9e5' }   three small floats in 32 bits
//   { name, bits: 8, palette: true }
// and alpha (it can hold transparency), depth (bits a channel), premultiplied.

const bc = (n, name = `BC${n}`, more = {}) => ({ name, bc: n, bytes: n === 1 || n === 4 ? 8 : 16, alpha: n < 4 || n === 7, depth: n === 6 ? 16 : 8, ...more });
const masks = (name, bits, m, more = {}) => ({ name, bits, masks: m, alpha: !!m[3], depth: Math.max(...m.map(ones)), ...more });
const row = (type, channels, name) => ({ name, bits: channels * (type === 'f32' ? 32 : 16), type, channels, alpha: channels === 4, depth: type === 'f32' ? 32 : 16 });

/** How many bits are set. */
function ones(v) {
  let n = 0;
  for (v >>>= 0; v; v >>>= 1) n += v & 1;
  return n;
}

const RGBA8 = [0xff, 0xff00, 0xff0000, 0xff000000];
const BGRA8 = [0xff0000, 0xff00, 0xff, 0xff000000];
const RGB10 = [0x3ff, 0xffc00, 0x3ff00000, 0xc0000000];

/** Numbers in the "four letters" field that are Direct3D 9 formats, and the letters themselves. */
const FOURCC = {
  DXT1: () => bc(1, 'BC1 (DXT1)'),
  DXT2: () => bc(2, 'BC2 (DXT2)', { premultiplied: true }),
  DXT3: () => bc(2, 'BC2 (DXT3)'),
  DXT4: () => bc(3, 'BC3 (DXT4)', { premultiplied: true }),
  DXT5: () => bc(3, 'BC3 (DXT5)'),
  ATI1: () => bc(4), BC4U: () => bc(4), BC4S: () => bc(4, 'BC4', { signed: true }),
  ATI2: () => bc(5), BC5U: () => bc(5), BC5S: () => bc(5, 'BC5', { signed: true }),
  36: () => row('un16', 4, 'RGBA'),
  110: () => row('sn16', 4, 'RGBA'),
  111: () => row('f16', 1, 'one channel, float'), 112: () => row('f16', 2, 'two channels, float'), 113: () => row('f16', 4, 'RGBA float'),
  114: () => row('f32', 1, 'one channel, float'), 115: () => row('f32', 2, 'two channels, float'), 116: () => row('f32', 4, 'RGBA float'),
};

/** The DXGI_FORMAT numbers of a DX10 header, typeless and sRGB ones with their plain kind. */
function dxgi(n) {
  const is = (...list) => list.includes(n);
  if (is(1, 2)) return row('f32', 4, 'RGBA float');
  if (is(5, 6)) return row('f32', 3, 'RGB float');
  if (is(9, 10)) return row('f16', 4, 'RGBA float');
  if (is(11)) return row('un16', 4, 'RGBA');
  if (is(13)) return row('sn16', 4, 'RGBA');
  if (is(15, 16)) return row('f32', 2, 'two channels, float');
  if (is(23, 24)) return masks('RGBA', 32, RGB10);
  if (is(26)) return { name: 'RGB float', bits: 32, packed: '11f', alpha: false, depth: 11 };
  if (is(27, 28, 29)) return masks('RGBA', 32, RGBA8);
  if (is(31)) return masks('RGBA', 32, RGBA8, { signed: true });
  if (is(33, 34)) return row('f16', 2, 'two channels, float');
  if (is(35)) return row('un16', 2, 'two channels');
  if (is(37)) return row('sn16', 2, 'two channels');
  if (is(39, 40, 41)) return row('f32', 1, 'one channel, float');
  if (is(48, 49)) return masks('two channels', 16, [0xff, 0xff00, 0, 0]);
  if (is(51)) return masks('two channels', 16, [0xff, 0xff00, 0, 0], { signed: true });
  if (is(53, 54)) return row('f16', 1, 'one channel, float');
  if (is(55, 56)) return row('un16', 1, 'one channel');
  if (is(58)) return row('sn16', 1, 'one channel');
  if (is(60, 61)) return masks('one channel', 8, [0xff, 0, 0, 0], { grey: true });
  if (is(63)) return masks('one channel', 8, [0xff, 0, 0, 0], { grey: true, signed: true });
  if (is(65)) return masks('alpha only', 8, [0, 0, 0, 0xff]);
  if (is(67)) return { name: 'RGB, shared exponent', bits: 32, packed: '9e5', alpha: false, depth: 9 };
  if (is(70, 71, 72)) return bc(1);
  if (is(73, 74, 75)) return bc(2);
  if (is(76, 77, 78)) return bc(3);
  if (is(79, 80)) return bc(4);
  if (is(81)) return bc(4, 'BC4', { signed: true });
  if (is(82, 83)) return bc(5);
  if (is(84)) return bc(5, 'BC5', { signed: true });
  if (is(85)) return masks('RGB', 16, [0xf800, 0x7e0, 0x1f, 0]);
  if (is(86)) return masks('RGBA', 16, [0x7c00, 0x3e0, 0x1f, 0x8000]);
  if (is(87, 90, 91)) return masks('RGBA', 32, BGRA8);
  if (is(88, 92, 93)) return masks('RGB', 32, [...BGRA8.slice(0, 3), 0]);
  if (is(94, 95)) return bc(6, 'BC6H');
  if (is(96)) return bc(6, 'BC6H', { signed: true });
  if (is(97, 98, 99)) return bc(7);
  if (is(115)) return masks('RGBA', 16, [0xf00, 0xf0, 0xf, 0xf000]);
  return null;
}

/** The pixel format a header names, or a string: why it can't be read. */
function pixelFormat(h) {
  const flags = le32(h, 80), bits = le32(h, 88);
  if (flags & 4) { // DDPF_FOURCC
    const code = le32(h, 84), letters = str(h, 84, 4);
    if (letters === 'DX10') {
      if (h.length < 148) return 'the file is cut off in its header';
      const f = dxgi(le32(h, 128));
      if (!f) return `its pixel format (DXGI ${le32(h, 128)}) isn't read`;
      const mode = le32(h, 144) & 7; // DDS_ALPHA_MODE
      return { ...f, alpha: f.alpha && mode !== 3, opaque: mode === 3, premultiplied: mode === 2 };
    }
    const make = FOURCC[letters] || FOURCC[code];
    return make ? make() : `its pixel format (${/^[ -~]{4}$/.test(letters) ? letters.trim() : code}) isn't read`;
  }
  const m = [92, 96, 100, 104].map((i) => le32(h, i));
  if (flags & 0x20) return bits === 8 ? { name: 'palette', bits, palette: true, alpha: true, depth: 8 } : `a ${bits}-bit palette isn't read`;
  if (![8, 16, 24, 32].includes(bits)) return `${bits} bits a pixel isn't read`;
  const a = flags & 3 ? m[3] : 0; // DDPF_ALPHAPIXELS, DDPF_ALPHA
  const fits = (v) => bits === 32 || v < 2 ** bits;
  if (!m.every(fits)) return 'its colour masks make no sense';
  const signed = !!(flags & 0x80000); // DDPF_BUMPDUDV: a normal map's -1 to 1
  if (flags & 0x20000) return masks(a ? 'grey and alpha' : 'grey', bits, [m[0], 0, 0, a], { grey: true }); // DDPF_LUMINANCE
  if (flags & 0x40 || signed) return m[0] || m[1] || m[2] ? masks(signed ? 'two channels' : a ? 'RGBA' : 'RGB', bits, [m[0], m[1], m[2], a], { signed }) : 'its colour masks are empty';
  if (flags & 2 && a) return masks('alpha only', bits, [0, 0, 0, a]);
  return "its header doesn't say how the pixels are stored";
}

/** The bytes a w × h surface takes. */
const surfaceBytes = (f, w, h) => (f.bc ? Math.ceil(w / 4) * Math.ceil(h / 4) * f.bytes : Math.ceil((w * f.bits) / 8) * h);

const FACES = ['px', 'nx', 'py', 'ny', 'pz', 'nz'];

/**
 * What the header says:
 *   { width, height, format (as above, null if unsupported), stored ('BC7', 'RGBA float, 32-bit'),
 *     alpha, depth, linear (floats: linear light), mips (how many sizes of each image, 1: just the one), kind ('cube map', 'volume', 'array' or ''),
 *     images: [{ name ('image', 'px', 'slice-01', 'layer-02-ny'), note, at (its bytes), size }],
 *     wanted (how many the header says; fewer listed: the file is cut off), unsupported (why it can't be read, or null) }
 * Throws if it isn't a DDS.
 */
export async function ddsInfo(blob) {
  const h = new Uint8Array(await blob.slice(0, 148).arrayBuffer());
  if (h.length < 128 || str(h, 0, 4) !== 'DDS ' || le32(h, 4) !== 124) throw new Error("can't decode this image: not a DDS file");
  const flags = le32(h, 8), caps2 = le32(h, 112);
  const t = { width: le32(h, 16), height: le32(h, 12), format: null, stored: '', alpha: false, depth: 8, mips: 1, kind: '', images: [], wanted: 0, unsupported: null };
  const f = pixelFormat(h);
  if (typeof f === 'string') return { ...t, unsupported: f };
  const dx10 = le32(h, 80) & 4 && str(h, 84, 4) === 'DX10';
  Object.assign(t, { format: f, alpha: f.alpha, depth: f.depth, linear: f.bc === 6 || !!f.packed || /^f/.test(f.type), stored: f.bc ? f.name : `${f.name}, ${f.depth}-bit` });
  if (dx10 && le32(h, 132) === 2) t.height = 1; // a 1D texture
  if (!t.width || !t.height) return { ...t, unsupported: `it says it's ${t.width} × ${t.height}` };

  const volume = dx10 ? le32(h, 132) === 4 : !!(caps2 & 0x200000);
  const depth = volume ? Math.max(1, le32(h, 24)) : 1;
  const cube = !volume && (dx10 ? !!(le32(h, 136) & 4) : !!(caps2 & 0x200));
  // An old file may leave faces out; a DX10 one always has all six.
  const faces = cube ? FACES.filter((_, i) => dx10 || caps2 & (0x400 << i)) : [''];
  const layers = dx10 && !volume ? Math.max(1, le32(h, 140)) : 1;
  // No more levels than it takes to get down to 1 × 1, whatever the header says.
  const most = 32 - Math.clz32(Math.max(t.width, t.height, depth));
  t.mips = Math.min(most, Math.max(1, flags & 0x20000 ? le32(h, 28) : 1));
  t.kind = cube ? 'cube map' : volume && depth > 1 ? 'volume' : layers > 1 ? 'array' : '';
  t.wanted = layers * faces.length * depth;

  const size = surfaceBytes(f, t.width, t.height);
  let chain = 0; // one image with all its levels
  for (let m = 0; m < t.mips; m++) chain += surfaceBytes(f, Math.max(1, t.width >> m), Math.max(1, t.height >> m));
  const num = (i, n) => String(i + 1).padStart(Math.max(2, String(n).length), '0');
  t.start = 128 + (dx10 ? 20 : 0) + (f.palette ? 1024 : 0);
  for (let i = 0; i < t.wanted && i < MAX_IMAGES; i++) {
    // A volume keeps its slices together, level by level; the others each image's levels.
    const at = t.start + i * (volume ? size : chain);
    if (i && at >= blob.size) break;
    const face = faces[i % faces.length], layer = Math.floor(i / faces.length);
    const name = [layers > 1 && `layer-${num(layer, layers)}`, volume && depth > 1 && `slice-${num(i, depth)}`, face].filter(Boolean).join('-') || 'image';
    const note = face && `the ${face[0] === 'p' ? '+' : '-'}${face[1].toUpperCase()} face`;
    t.images.push({ name, note, at, size, cut: at + size > blob.size });
  }
  return t;
}

// ------------------------------------------------------------------ blocks

/** 5-6-5 colour `v` into out at o, as 8 bits a channel. */
function rgb565(v, out, o) {
  const r = v >> 11, g = (v >> 5) & 63, b = v & 31;
  out[o] = (r << 3) | (r >> 2);
  out[o + 1] = (g << 2) | (g >> 4);
  out[o + 2] = (b << 3) | (b >> 2);
}

const pal = new Uint8Array(16);

/** A BC1 colour block at p into the 4 × 4 RGBA `out`. `three`: two colours in the "wrong" order mean three and clear (BC1 only). */
function colourBlock(b, p, out, three) {
  const c0 = b[p] | (b[p + 1] << 8), c1 = b[p + 2] | (b[p + 3] << 8);
  rgb565(c0, pal, 0);
  rgb565(c1, pal, 4);
  const clear = three && c0 <= c1;
  for (let k = 0; k < 3; k++) {
    const x = pal[k], y = pal[4 + k];
    pal[8 + k] = clear ? (x + y) >> 1 : Math.round((2 * x + y) / 3);
    pal[12 + k] = clear ? 0 : Math.round((x + 2 * y) / 3);
  }
  pal[3] = pal[7] = pal[11] = 255;
  pal[15] = clear ? 0 : 255;
  let bits = le32(b, p + 4);
  for (let o = 0; o < 64; o += 4, bits >>>= 2) {
    const c = (bits & 3) * 4;
    out[o] = pal[c]; out[o + 1] = pal[c + 1]; out[o + 2] = pal[c + 2]; out[o + 3] = pal[c + 3];
  }
}

const ramp = new Uint8Array(8);

/** A BC4 block at p (also BC3's alpha, and half a BC5): one channel into out[ch], out[ch + 4], … */
function rampBlock(b, p, out, ch, signed) {
  let x = b[p], y = b[p + 1];
  // Signed: -127 to 127 (-128 means -127 too), shown as 0 to 255.
  if (signed) {
    x = Math.max(-127, (x << 24) >> 24);
    y = Math.max(-127, (y << 24) >> 24);
  }
  const eight = x > y;
  const show = signed ? (v) => Math.round(((v / 127 + 1) / 2) * 255) : Math.round;
  ramp[0] = show(x);
  ramp[1] = show(y);
  const n = eight ? 7 : 5;
  for (let i = 1; i < n; i++) ramp[i + 1] = show(((n - i) * x + i * y) / n);
  if (!eight) { ramp[6] = 0; ramp[7] = 255; }
  for (let half = 0; half < 2; half++) {
    let bits = b[p + 2 + 3 * half] | (b[p + 3 + 3 * half] << 8) | (b[p + 4 + 3 * half] << 16);
    for (let i = 0; i < 8; i++, bits >>= 3) out[(half * 8 + i) * 4 + ch] = ramp[bits & 7];
  }
}

// BC6H and BC7: a block picks one of several layouts ("modes"), and may split
// its pixels into two or three sets, each with its own pair of colours.

// Which set each pixel is in, for the 64 ways to split a block: a bit (two sets) or two (three) a pixel, the first lowest.
const TWO = ('cccc 8888 eeee ecc8 c880 feec fec8 ec80 c800 ffec fe80 e800 ffe8 ff00 fff0 f000 f710 008e 7100 08ce 008c 7310 3100 8cce 088c 3110 6666 366c 17e8 0ff0 718e 399c '
  + 'aaaa f0f0 5a5a 33cc 3c3c 55aa 9696 a55a 73ce 13c8 324c 3bdc 6996 c33c 9966 0660 0272 04e4 4e40 2720 c936 936c 39c6 639c 9336 9cc6 817e e718 ccf0 0fcc 7744 ee22').split(' ').map((v) => parseInt(v, 16));
const THREE = ('aa685050 6a5a5040 5a5a4200 5450a0a8 a5a50000 a0a05050 5555a0a0 5a5a5050 aa550000 aa555500 aaaa5500 90909090 94949494 a4a4a4a4 a9a59450 2a0a4250 a5945040 0a425054 '
  + 'a5a5a500 55a0a0a0 a8a85454 6a6a4040 a4a45000 1a1a0500 0050a4a4 aaa59090 14696914 69691400 a08585a0 aa821414 50a4a450 6a5a0200 a9a58000 5090a0a8 a8a09050 24242424 00aa5500 '
  + '24924924 24499224 50a50a50 500aa550 aaaa4444 66660000 a5a0a5a0 50a050a0 69286928 44aaaa44 66666600 aa444444 54a854a8 95809580 96969600 a85454a8 80959580 aa141414 96960000 '
  + 'aaaa1414 a05050a0 a0a5a5a0 96000000 40804080 a9a8a9a8 aaaaaa44 2a4a5254').split(' ').map((v) => parseInt(v, 16));

// The pixel in each set after the first whose number is stored a bit short (its top bit is always 0); pixel 0 is the first set's.
const SHORT_TWO = [15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 2, 8, 2, 2, 8, 8, 15, 2, 8, 2, 2, 8, 8, 2, 2,
  15, 15, 6, 8, 2, 8, 15, 15, 2, 8, 2, 2, 2, 15, 15, 6, 6, 2, 6, 8, 15, 15, 2, 2, 15, 15, 15, 15, 15, 2, 2, 15];
const SHORT_THREE = [
  [3, 3, 15, 15, 8, 3, 15, 15, 8, 8, 6, 6, 6, 5, 3, 3, 3, 3, 8, 15, 3, 3, 6, 10, 5, 8, 8, 6, 8, 5, 15, 15,
    8, 15, 3, 5, 6, 10, 8, 15, 15, 3, 15, 5, 15, 15, 15, 15, 3, 15, 5, 5, 5, 8, 5, 10, 5, 10, 8, 13, 15, 12, 3, 3],
  [15, 8, 8, 3, 15, 15, 3, 8, 15, 15, 15, 15, 15, 15, 15, 8, 15, 8, 15, 3, 15, 8, 15, 8, 3, 15, 6, 10, 15, 15, 10, 8,
    15, 3, 15, 10, 10, 8, 9, 10, 6, 15, 8, 15, 3, 6, 6, 8, 15, 3, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 3, 15, 15, 8]];

/** How far (of 64) between a set's two colours each pixel number is, for 2, 3 and 4-bit numbers. */
const WEIGHTS = [, , [0, 21, 43, 64], [0, 9, 18, 27, 37, 46, 55, 64], [0, 4, 9, 13, 17, 21, 26, 30, 34, 38, 43, 47, 51, 55, 60, 64]];

// The block being read, 16 bytes from the lowest bit up.
let block = null, start = 0, at = 0;

/** The next n bits (at most 16). */
function take(n) {
  if (!n) return 0;
  const p = start + (at >> 3), v = (block[p] | (block[p + 1] << 8) | (block[p + 2] << 16)) >>> (at & 7); // past the end: undefined, so 0
  at += n;
  return v & ((1 << n) - 1);
}

const numbers = [new Uint8Array(16), new Uint8Array(16)];

/** The 16 pixels' numbers, `bits` each, the first of each set a bit short. */
function takeNumbers(out, bits, sets, split) {
  for (let i = 0; i < 16; i++) {
    const short = i === 0 || (sets === 2 && i === SHORT_TWO[split]) || (sets === 3 && (i === SHORT_THREE[0][split] || i === SHORT_THREE[1][split]));
    out[i] = take(short ? bits - 1 : bits);
  }
}

const setOf = (sets, split, i) => (sets === 1 ? 0 : sets === 2 ? (TWO[split] >> i) & 1 : (THREE[split] >>> (2 * i)) & 3);

// BC7's modes: sets, bits of the split, of the channel swap, of the number swap, of a colour, of an alpha,
// low bits (1: one a colour, 2: one a set), bits of a pixel's number, of its second one.
const BC7 = [
  [3, 4, 0, 0, 4, 0, 1, 3, 0], [2, 6, 0, 0, 6, 0, 2, 3, 0], [3, 6, 0, 0, 5, 0, 0, 2, 0], [2, 6, 0, 0, 7, 0, 1, 2, 0],
  [1, 0, 2, 1, 5, 6, 0, 2, 3], [1, 0, 2, 0, 7, 8, 0, 2, 2], [1, 0, 0, 0, 7, 7, 1, 4, 0], [2, 6, 0, 0, 5, 5, 1, 2, 0]];
const ends = new Int32Array(24); // up to six colours × RGBA

function bc7Block(b, p, out) {
  block = b; start = p;
  const first = b[p];
  if (!first) { out.fill(0, 0, 64); return; } // a reserved mode: clear black
  const mode = 31 - Math.clz32(first & -first);
  at = mode + 1;
  const [sets, splitBits, swapBits, whichBits, colour, alpha, low, bits, bits2] = BC7[mode];
  const split = take(splitBits), swap = take(swapBits), which = take(whichBits);
  const n = 2 * sets;
  for (let ch = 0; ch < 4; ch++) for (let e = 0; e < n; e++) ends[e * 4 + ch] = take(ch < 3 ? colour : alpha);
  const lows = low ? take(low === 1 ? n : sets) : 0;
  for (let e = 0; e < n; e++) {
    for (let ch = 0; ch < 4; ch++) {
      let have = ch < 3 ? colour : alpha, v = ends[e * 4 + ch];
      if (!have) { ends[e * 4 + ch] = 255; continue; }
      if (low) { v = (v << 1) | ((lows >> (low === 1 ? e : e >> 1)) & 1); have++; }
      v <<= 8 - have;
      ends[e * 4 + ch] = v | (v >> have);
    }
  }
  takeNumbers(numbers[0], bits, sets, split);
  if (bits2) takeNumbers(numbers[1], bits2, 1, 0);
  // With two numbers a pixel, one is for the colour and one for the alpha.
  const c = bits2 && which ? 1 : 0, a = bits2 ? 1 - c : 0;
  const cw = WEIGHTS[c ? bits2 : bits], aw = WEIGHTS[a ? bits2 : bits];
  for (let i = 0; i < 16; i++) {
    const e = setOf(sets, split, i) * 8, o = i * 4, w = cw[numbers[c][i]], wa = aw[numbers[a][i]];
    for (let ch = 0; ch < 3; ch++) out[o + ch] = ((64 - w) * ends[e + ch] + w * ends[e + 4 + ch] + 32) >> 6;
    out[o + 3] = ((64 - wa) * ends[e + 3] + wa * ends[e + 7] + 32) >> 6;
    if (swap) { // the alpha changes places with R, G or B
      const v = out[o + 3];
      out[o + 3] = out[o + swap - 1];
      out[o + swap - 1] = v;
    }
  }
}

// BC6H's modes by their number (2 bits, or 5): [bits of the first colour, of the others' R, G, B, whether the
// others are differences from it, the fields in the order they're stored]. w, x are the first set's colours and
// y, z the second's; 'gy3-0' is bits 0 to 3 of y's green, lowest first, and 'rw10-15' is stored highest first.
const BC6 = Object.fromEntries([
  [0, 10, 5, 5, 5, 1, 'gy4 by4 bz4 rw9-0 gw9-0 bw9-0 rx4-0 gz4 gy3-0 gx4-0 bz0 gz3-0 bx4-0 bz1 by3-0 ry4-0 bz2 rz4-0 bz3'],
  [1, 7, 6, 6, 6, 1, 'gy5 gz4 gz5 rw6-0 bz0 bz1 by4 gw6-0 by5 bz2 gy4 bw6-0 bz3 bz5 bz4 rx5-0 gy3-0 gx5-0 gz3-0 bx5-0 by3-0 ry5-0 rz5-0'],
  [2, 11, 5, 4, 4, 1, 'rw9-0 gw9-0 bw9-0 rx4-0 rw10 gy3-0 gx3-0 gw10 bz0 gz3-0 bx3-0 bw10 bz1 by3-0 ry4-0 bz2 rz4-0 bz3'],
  [6, 11, 4, 5, 4, 1, 'rw9-0 gw9-0 bw9-0 rx3-0 rw10 gz4 gy3-0 gx4-0 gw10 gz3-0 bx3-0 bw10 bz1 by3-0 ry3-0 bz0 bz2 rz3-0 gy4 bz3'],
  [10, 11, 4, 4, 5, 1, 'rw9-0 gw9-0 bw9-0 rx3-0 rw10 by4 gy3-0 gx3-0 gw10 bz0 gz3-0 bx4-0 bw10 by3-0 ry3-0 bz1 bz2 rz3-0 bz4 bz3'],
  [14, 9, 5, 5, 5, 1, 'rw8-0 by4 gw8-0 gy4 bw8-0 bz4 rx4-0 gz4 gy3-0 gx4-0 bz0 gz3-0 bx4-0 bz1 by3-0 ry4-0 bz2 rz4-0 bz3'],
  [18, 8, 6, 5, 5, 1, 'rw7-0 gz4 by4 gw7-0 bz2 gy4 bw7-0 bz3 bz4 rx5-0 gy3-0 gx4-0 bz0 gz3-0 bx4-0 bz1 by3-0 ry5-0 rz5-0'],
  [22, 8, 5, 6, 5, 1, 'rw7-0 bz0 by4 gw7-0 gy5 gy4 bw7-0 gz5 bz4 rx4-0 gz4 gy3-0 gx5-0 gz3-0 bx4-0 bz1 by3-0 ry4-0 bz2 rz4-0 bz3'],
  [26, 8, 5, 5, 6, 1, 'rw7-0 bz1 by4 gw7-0 by5 gy4 bw7-0 bz5 bz4 rx4-0 gz4 gy3-0 gx4-0 bz0 gz3-0 bx5-0 by3-0 ry4-0 bz2 rz4-0 bz3'],
  [30, 6, 6, 6, 6, 0, 'rw5-0 gz4 bz0 bz1 by4 gw5-0 gy5 by5 bz2 gy4 bw5-0 gz5 bz3 bz5 bz4 rx5-0 gy3-0 gx5-0 gz3-0 bx5-0 by3-0 ry5-0 rz5-0'],
  [3, 10, 10, 10, 10, 0, 'rw9-0 gw9-0 bw9-0 rx9-0 gx9-0 bx9-0'],
  [7, 11, 9, 9, 9, 1, 'rw9-0 gw9-0 bw9-0 rx8-0 rw10 gx8-0 gw10 bx8-0 bw10'],
  [11, 12, 8, 8, 8, 1, 'rw9-0 gw9-0 bw9-0 rx7-0 rw10-11 gx7-0 gw10-11 bx7-0 bw10-11'],
  [15, 16, 4, 4, 4, 1, 'rw9-0 gw9-0 bw9-0 rx3-0 rw10-15 gx3-0 gw10-15 bx3-0 bw10-15'],
].map(([number, base, r, g, b, diff, fields]) => [number, {
  base, other: [r, g, b], diff, sets: / ry| rz/.test(fields) ? 2 : 1,
  // Each field: its place in `ends`, how many bits, the lowest bit's place, and whether it's back to front.
  fields: fields.split(' ').map((f) => {
    const [, ch, e, from, to = from] = /^([rgb])([wxyz])(\d+)(?:-(\d+))?$/.exec(f);
    const hi = Math.max(from, to), lo = Math.min(from, to);
    return [' wxyz'.indexOf(e) * 4 - 4 + 'rgb'.indexOf(ch), hi - lo + 1, lo, Number(from) < Number(to)];
  }),
}]));

const extend = (v, bits) => (v << (32 - bits)) >> (32 - bits);

/** A stored BC6H colour of `bits` bits, spread over 16. */
function spread(v, bits, signed) {
  if (!signed) return bits >= 15 || !v ? v : v === (1 << bits) - 1 ? 0xffff : ((v << 16) + 0x8000) >>> bits;
  if (bits >= 16 || !v) return v;
  const s = Math.abs(v), r = s >= (1 << (bits - 1)) - 1 ? 0x7fff : ((s << 15) + 0x4000) >> (bits - 1);
  return v < 0 ? -r : r;
}

/** A BC6H block: `out` gets half floats' bits, RGB and a spare. */
function bc6Block(b, p, out, signed) {
  block = b; start = p; at = 0;
  let number = take(2);
  if (number > 1) number |= take(3) << 2;
  const mode = BC6[number];
  if (!mode) { out.fill(0, 0, 64); return; } // reserved: black
  const { base, other, diff, sets } = mode;
  ends.fill(0);
  for (const [k, n, lo, reversed] of mode.fields) {
    let v = take(n);
    if (reversed) { let r = 0; for (let i = 0; i < n; i++, v >>= 1) r = (r << 1) | (v & 1); v = r; }
    ends[k] |= v << lo;
  }
  const split = sets === 2 ? take(5) : 0;
  for (let ch = 0; ch < 3; ch++) {
    if (signed) ends[ch] = extend(ends[ch], base);
    for (let e = 1; e < 2 * sets; e++) {
      let v = ends[e * 4 + ch];
      if (diff) v = (ends[ch] + extend(v, other[ch])) & (2 ** base - 1);
      ends[e * 4 + ch] = signed ? extend(v, base) : v;
    }
    for (let e = 0; e < 2 * sets; e++) ends[e * 4 + ch] = spread(ends[e * 4 + ch], base, signed);
  }
  const bits = sets === 2 ? 3 : 4;
  takeNumbers(numbers[0], bits, sets, split);
  for (let i = 0; i < 16; i++) {
    const e = setOf(sets, split, i) * 8, w = WEIGHTS[bits][numbers[0][i]];
    for (let ch = 0; ch < 3; ch++) {
      const v = ((64 - w) * ends[e + ch] + w * ends[e + 4 + ch] + 32) >> 6;
      out[i * 4 + ch] = !signed ? (v * 31) >> 6 : v < 0 ? 0x8000 | ((-v * 31) >> 5) : (v * 31) >> 5;
    }
  }
}

// ------------------------------------------------------------------ floats

/** A channel of linear light (clipped to 0-1) as an sRGB byte. */
const toSrgb = (v) => (v > 0 ? Math.round(255 * (v >= 1 ? 1 : v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055)) : 0);
const clip = (v) => (v > 0 ? Math.round(255 * Math.min(1, v)) : 0);

function half(v) {
  const e = (v >> 10) & 31, m = v & 1023;
  const x = e === 31 ? (m ? 0 : Infinity) : e ? (1 + m / 1024) * 2 ** (e - 15) : m * 2 ** -24;
  return v & 0x8000 ? -x : x;
}

let halves = null;
/** The sRGB byte of every half float: a table, as there are only 65536. */
const halfSrgb = () => (halves ??= Uint8Array.from({ length: 65536 }, (_, v) => toSrgb(half(v))));

// ------------------------------------------------------------------ surfaces

/** What a channel the file doesn't have is drawn as: 0, which in a signed format is half way. */
const missing = (f) => (f.signed || f.type === 'sn16' ? 128 : 0);

/** The bytes `b` of a w × h surface in `f`, whole blocks drawn into px (RGBA) and cut to its edge. */
function drawBlocks(f, b, w, h, px) {
  const four = f.bc === 6 ? new Uint16Array(64) : new Uint8Array(64);
  const srgb = f.bc === 6 ? halfSrgb() : null;
  const none = missing(f);
  let p = 0;
  for (let y = 0; y < h; y += 4) {
    for (let x = 0; x < w; x += 4, p += f.bytes) {
      if (p + f.bytes > b.length) return; // cut off: the rest stays clear
      if (f.bc === 7) bc7Block(b, p, four);
      else if (f.bc === 6) {
        bc6Block(b, p, four, f.signed);
        for (let i = 0; i < 64; i++) four[i] = (i & 3) === 3 ? 255 : srgb[four[i]];
      } else if (f.bc === 4) {
        rampBlock(b, p, four, 0, f.signed);
        for (let i = 0; i < 64; i += 4) { four[i + 1] = four[i + 2] = four[i]; four[i + 3] = 255; }
      } else if (f.bc === 5) {
        rampBlock(b, p, four, 0, f.signed);
        rampBlock(b, p + 8, four, 1, f.signed);
        for (let i = 0; i < 64; i += 4) { four[i + 2] = none; four[i + 3] = 255; }
      } else {
        colourBlock(b, f.bc === 1 ? p : p + 8, four, f.bc === 1);
        if (f.bc === 2) for (let i = 0; i < 16; i++) four[i * 4 + 3] = ((b[p + (i >> 1)] >> (4 * (i & 1))) & 15) * 17;
        else if (f.bc === 3) rampBlock(b, p, four, 3, false);
      }
      const wide = Math.min(4, w - x) * 4;
      for (let r = 0; r < 4 && y + r < h; r++) for (let i = 0; i < wide; i++) px[((y + r) * w + x) * 4 + i] = four[r * 16 + i];
    }
  }
}

/** One number a pixel, its channels picked out by masks. */
function drawMasks(f, b, n, px) {
  const bytes = f.bits / 8;
  const parts = f.masks.map((m) => {
    if (!m) return null;
    const shift = 31 - Math.clz32(m & -m), max = m >>> shift; // a gap in a mask would be odd, but does no harm
    if (!f.signed) return (v) => Math.round((((v & m) >>> shift) * 255) / max);
    const size = ones(m), top = 2 ** (size - 1) - 1;
    return (v) => Math.round(((Math.max(-1, extend((v & m) >>> shift, size) / top) + 1) / 2) * 255);
  });
  const [r, g, bl, a] = parts, none = missing(f);
  for (let i = 0, p = 0, o = 0; i < n && p + bytes <= b.length; i++, p += bytes, o += 4) {
    let v = b[p];
    if (bytes > 1) v |= b[p + 1] << 8;
    if (bytes > 2) v |= b[p + 2] << 16;
    if (bytes > 3) v |= b[p + 3] << 24;
    px[o] = r ? r(v) : 0;
    px[o + 1] = f.grey ? px[o] : g ? g(v) : none;
    px[o + 2] = f.grey ? px[o] : bl ? bl(v) : none;
    px[o + 3] = a ? a(v) : 255;
  }
}

/** Channels side by side, 16 or 32 bits each. Floats are linear light, so made sRGB (not the alpha). */
function drawRow(f, b, n, px) {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const wide = f.type === 'f32' ? 4 : 2, srgb = f.type === 'f16' ? halfSrgb() : null;
  const colour = { f32: (p) => toSrgb(dv.getFloat32(p, true)), f16: (p) => srgb[dv.getUint16(p, true)],
    un16: (p) => Math.round(dv.getUint16(p, true) / 257), sn16: (p) => Math.round(((Math.max(-1, dv.getInt16(p, true) / 32767) + 1) / 2) * 255) }[f.type];
  const alpha = { f32: (p) => clip(dv.getFloat32(p, true)), f16: (p) => clip(half(dv.getUint16(p, true))) }[f.type] || colour;
  const size = wide * f.channels, none = missing(f);
  for (let i = 0, p = 0, o = 0; i < n && p + size <= b.length; i++, p += size, o += 4) {
    px[o] = colour(p);
    if (f.channels === 1) px[o + 1] = px[o + 2] = px[o];
    else {
      px[o + 1] = colour(p + wide);
      px[o + 2] = f.channels > 2 ? colour(p + 2 * wide) : none;
    }
    px[o + 3] = f.channels === 4 ? alpha(p + 3 * wide) : 255;
  }
}

/** Three floats without a sign in 32 bits: 11, 11 and 10 bits, or 9 each with one exponent of 5. */
function drawPacked(f, b, n, px) {
  const srgb = halfSrgb();
  for (let i = 0, p = 0; i < n && p + 4 <= b.length; i++, p += 4) {
    const v = le32(b, p), o = i * 4;
    if (f.packed === '11f') { // half floats without the sign and the last 4 (or 5) bits
      px[o] = srgb[(v & 0x7ff) << 4];
      px[o + 1] = srgb[((v >>> 11) & 0x7ff) << 4];
      px[o + 2] = srgb[(v >>> 22) << 5];
    } else {
      const scale = 2 ** ((v >>> 27) - 24);
      for (let ch = 0; ch < 3; ch++) px[o + ch] = toSrgb(((v >>> (9 * ch)) & 511) * scale);
    }
    px[o + 3] = 255;
  }
}

/** Image k (as ddsInfo lists them) at its full size. `check(width, height)` throws if it's too big. */
export async function readDds(blob, check, k = 0) {
  const t = await ddsInfo(blob);
  if (t.unsupported) throw new Error(`can't decode this image: ${t.unsupported}`);
  const { width, height, format: f } = t;
  check(width, height);
  const image = t.images[k];
  if (!image) throw new Error("can't decode this image: the file is cut off before it");
  const b = new Uint8Array(await blob.slice(image.at, image.at + image.size).arrayBuffer());
  const px = new Uint8ClampedArray(width * height * 4), n = width * height;
  if (f.bc) drawBlocks(f, b, width, height, px);
  else if (f.masks) drawMasks(f, b, n, px);
  else if (f.type) drawRow(f, b, n, px);
  else if (f.packed) drawPacked(f, b, n, px);
  else {
    const colours = new Uint8Array(await blob.slice(t.start - 1024, t.start).arrayBuffer()); // R, G, B, A
    if (colours.every((v, i) => (i & 3) !== 3 || !v)) colours.forEach((_, i) => { if ((i & 3) === 3) colours[i] = 255; }); // alpha left unset: opaque
    for (let i = 0; i < b.length; i++) for (let ch = 0; ch < 4; ch++) px[i * 4 + ch] = colours[b[i] * 4 + ch];
  }
  if (f.opaque) for (let i = 3; i < px.length; i += 4) px[i] = 255;
  else if (f.premultiplied) {
    for (let i = 0; i < px.length; i += 4) {
      const a = px[i + 3];
      if (a && a < 255) for (let ch = 0; ch < 3; ch++) px[i + ch] = Math.round((px[i + ch] * 255) / a);
    }
  }
  return { width, height, pixels: px, depth: 8 };
}
