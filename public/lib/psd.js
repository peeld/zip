// Photoshop files (.psd, and .psb, the "large document" form): the merged
// image, which Photoshop stores at the end of the file, flattened. It's real
// only when the file was saved with "Maximize compatibility" (the default);
// without it the image data is white and the version info resource says so
// (hasRealMergedData 0): psdInfo refuses those with the reason. Layers are
// counted, not read (they'd need every blend mode to combine). No DOM: runs in
// a worker (lib/image.js load). Loaded only when a PSD turns up.
//
//   const info = await psdInfo(blob);               // size, mode, depth, alpha, layers, meta, unsupported
//   const { width, height, pixels } = await readPsd(blob, checkSize);   // RGBA
//
// Read: bitmap (1-bit), grey, duotone (as its grey), indexed (with the
// transparent index), RGB, CMYK (naively: no profile), Lab (to sRGB); 8 and
// 16 bits, 32-bit float for grey / RGB (linear, so made sRGB); raw or
// PackBits (RLE). The merged transparency is the first extra channel when the
// layer count is negative; Photoshop stores the colours laid over white
// there, so that's taken out again (as psd-tools does).
// Spec: Adobe's "Photoshop File Formats Specification".

const MODES = { 0: 'bitmap', 1: 'grey', 2: 'indexed', 3: 'RGB', 4: 'CMYK', 7: 'multichannel', 8: 'duotone', 9: 'Lab' };
const BASE = { 0: 1, 1: 1, 2: 1, 3: 3, 4: 4, 8: 1, 9: 3 }; // colour channels per mode
// Additional layer info keys with 8-byte lengths in a PSB.
const LONG_KEYS = new Set(['LMsk', 'Lr16', 'Lr32', 'Layr', 'Mt16', 'Mt32', 'Mtrn', 'Alph', 'FMsk', 'lnk2', 'FEid', 'FXid', 'PxSD']);
const LAYER_READ = 16 << 20; // the most of the layer section read to count layers
const RESOURCES_MAX = 64 << 20;

const str = (b, at, n) => String.fromCharCode(...b.subarray(at, at + n));
const be16 = (b, i) => (b[i] << 8) | b[i + 1];
const be32 = (b, i) => ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
const be64 = (b, i) => be32(b, i) * 2 ** 32 + be32(b, i + 4);
const s16 = (b, i) => (be16(b, i) << 16) >> 16;

const bad = (why) => new Error(`can't decode this Photoshop file: ${why}`);

/** Where each section is: a few small reads from the start. */
async function sections(blob) {
  const read = async (at, n) => new Uint8Array(await blob.slice(at, at + n).arrayBuffer());
  const h = await read(0, 26);
  if (h.length < 26 || str(h, 0, 4) !== '8BPS') throw bad('no Photoshop header');
  const version = be16(h, 4);
  if (version !== 1 && version !== 2) throw bad(`version ${version} isn't read`);
  const psb = version === 2;
  const s = { psb, channels: be16(h, 12), height: be32(h, 14), width: be32(h, 18), depth: be16(h, 22), mode: be16(h, 24) };
  let at = 26;
  const length = async (n) => {
    const b = await read(at, n);
    if (b.length < n) throw bad('cut off before its image data');
    at += n;
    return n === 8 ? be64(b, 0) : be32(b, 0);
  };
  const cm = await length(4);
  s.colourData = [at, cm];
  at += cm;
  const res = await length(4);
  s.resources = [at, res];
  at += res;
  const lm = await length(psb ? 8 : 4);
  s.layers = [at, lm];
  at += lm;
  s.imageAt = at;
  s.cut = at + 2 > blob.size;
  s.compression = s.cut ? null : be16(await read(at, 2), 0);
  s.read = read;
  return s;
}

/** Image resources ('8BIM' blocks) as a Map of id -> bytes. */
function parseResources(b) {
  const out = new Map();
  for (let i = 0; i + 12 <= b.length;) {
    if (!/^(8BIM|MeSa|AgHg|PHUT|DCSR)$/.test(str(b, i, 4))) break;
    const id = be16(b, i + 4);
    const p = i + 6 + ((b[i + 6] + 2) & ~1); // a Pascal string, padded to even
    if (p + 4 > b.length) break;
    const size = be32(b, p);
    out.set(id, b.subarray(p + 4, Math.min(p + 4 + size, b.length)));
    i = p + 4 + size + (size & 1);
  }
  return out;
}

/**
 * Count the layers in a layer info block that starts at `p` (its count):
 * { layers (not groups or their end markers), groups, alpha (a negative count:
 * the merged image has transparency) }, or layers null if it runs past `b`.
 */
function countLayers(b, p, psb) {
  if (p + 2 > b.length) return { layers: null, groups: 0, alpha: false };
  let n = s16(b, p);
  const alpha = n < 0;
  n = Math.abs(n);
  p += 2;
  let layers = 0, groups = 0;
  for (let k = 0; k < n; k++) {
    if (p + 18 > b.length) return { layers: null, groups, alpha };
    p += 18 + be16(b, p + 16) * (psb ? 10 : 6) + 12; // bounds, channels, blend mode, opacity, flags
    if (p + 4 > b.length) return { layers: null, groups, alpha };
    const end = p + 4 + be32(b, p);
    if (end > b.length) return { layers: null, groups, alpha };
    p += 4;
    p += 4 + be32(b, p); // layer mask data
    p += 4 + be32(b, p); // blending ranges
    p += (b[p] + 4) & ~3; // name: a Pascal string, padded to 4
    let kind = 0;
    while (p + 12 <= end) {
      const sig = str(b, p, 4);
      if (sig !== '8BIM' && sig !== '8B64') break;
      const key = str(b, p + 4, 4);
      const long = psb && LONG_KEYS.has(key);
      const data = p + 8 + (long ? 8 : 4);
      if (key === 'lsct' || key === 'lsdk') kind = be32(b, data);
      p = data + (long ? be64(b, p + 8) : be32(b, p + 8));
    }
    p = end;
    if (kind === 1 || kind === 2) groups++; // an open or closed group
    else if (kind !== 3) layers++;          // 3: a group's end marker
  }
  return { layers, groups, alpha };
}

/** The layer section: its own layer info, or (16 / 32-bit files) an Lr16 / Lr32 block after the global mask. */
async function layerInfo(s) {
  const [at, len] = s.layers;
  if (!len) return { layers: 0, groups: 0, alpha: false };
  const b = await s.read(at, Math.min(len, LAYER_READ));
  const L = s.psb ? 8 : 4;
  if (b.length < L) return { layers: null, groups: 0, alpha: false };
  const infoLen = s.psb ? be64(b, 0) : be32(b, 0);
  if (infoLen) return countLayers(b, L, s.psb);
  let p = L + 4 + (b.length >= L + 4 ? be32(b, L) : 0); // skip the global layer mask
  while (p + 12 <= b.length) {
    const sig = str(b, p, 4);
    if (sig !== '8BIM' && sig !== '8B64') break;
    const key = str(b, p + 4, 4);
    const long = s.psb && LONG_KEYS.has(key);
    const data = p + 8 + (long ? 8 : 4);
    if (key === 'Lr16' || key === 'Lr32' || key === 'Layr') return countLayers(b, data, s.psb);
    p = data + (long ? be64(b, p + 8) : be32(b, p + 8));
    p += p & 1;
  }
  return { layers: 0, groups: 0, alpha: false };
}

/** Why a file with these sections can't be decoded, or null. */
function unsupported(s, real) {
  const mode = MODES[s.mode];
  if (!mode) return `colour mode ${s.mode} isn't read`;
  if (mode === 'multichannel') return "multichannel images aren't read";
  const depths = mode === 'bitmap' ? [1] : mode === 'indexed' ? [8] : mode === 'grey' || mode === 'RGB' ? [8, 16, 32] : [8, 16];
  if (!depths.includes(s.depth)) return `${s.depth}-bit ${mode} isn't read`;
  if (s.channels < BASE[s.mode]) return `${s.channels} channel${s.channels === 1 ? '' : 's'} for ${mode}`;
  if (!real) {
    return 'it was saved without "Maximize compatibility", so the merged image in it isn\'t real (Photoshop leaves it white), '
      + "and convert doesn't combine layers itself";
  }
  if (s.cut) return 'cut off before its merged image';
  if (s.compression === 2 || s.compression === 3) return "a ZIP-compressed merged image isn't read";
  if (s.compression > 3) return `compression ${s.compression} isn't known`;
  return null;
}

/**
 * What a Photoshop file's header says: { psb, width, height, depth, mode
 * ('RGB', 'CMYK', …), channels, alpha, layers (not counting groups; null if
 * unknown), groups, meta (['ICC profile', 'EXIF', 'XMP', 'IPTC']), compression
 * ('raw' / 'RLE' / …), unsupported (why it can't be decoded, or null) }.
 */
export async function psdInfo(blob) {
  const s = await sections(blob);
  const res = s.resources[1] <= RESOURCES_MAX ? parseResources(await s.read(s.resources[0], s.resources[1])) : new Map();
  const version = res.get(1057);
  const real = !version || version.length < 5 || version[4] !== 0;
  const L = await layerInfo(s).catch(() => ({ layers: null, groups: 0, alpha: false }));
  const meta = [];
  if (res.has(1039)) meta.push('ICC profile');
  if (res.has(1058) || res.has(1059)) meta.push('EXIF');
  if (res.has(1060)) meta.push('XMP');
  if (res.has(1028)) meta.push('IPTC');
  const alpha = (L.alpha && s.channels > BASE[s.mode]) || (s.mode === 2 && res.has(1047));
  return {
    psb: s.psb, width: s.width, height: s.height, depth: s.depth, mode: MODES[s.mode] || `mode ${s.mode}`, channels: s.channels,
    alpha, mergedAlpha: L.alpha && s.channels > BASE[s.mode], layers: L.layers, groups: L.groups, meta,
    compression: { 0: 'raw', 1: 'RLE', 2: 'ZIP', 3: 'ZIP with prediction' }[s.compression] ?? null,
    unsupported: unsupported(s, real), transparentIndex: res.has(1047) ? be16(res.get(1047), 0) : null,
  };
}

/** PackBits-decode one row of `n` bytes from `b` at `at` into `out` at `o`. */
function unpackRow(b, at, end, out, o, n) {
  const stop = o + n;
  while (o < stop && at < end) {
    const c = (b[at++] << 24) >> 24;
    if (c >= 0) {
      const k = Math.min(c + 1, stop - o, end - at);
      out.set(b.subarray(at, at + k), o);
      o += k;
      at += c + 1;
    } else if (c !== -128) {
      const k = Math.min(1 - c, stop - o);
      out.fill(b[at++], o, o + k);
      o += k;
    }
  }
}

const toSrgb = (v) => {
  const c = v <= 0 ? 0 : v >= 1 ? 1 : v;
  return Math.round(255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055));
};

/** CIELab (D50) to sRGB, 0-255 each. */
function labToRgb(L, a, b) {
  const fy = (L + 16) / 116, fx = fy + a / 500, fz = fy - b / 200;
  const f = (t) => (t > 6 / 29 ? t ** 3 : 3 * (6 / 29) ** 2 * (t - 4 / 29));
  const X = 0.96422 * f(fx), Y = f(fy), Z = 0.82521 * f(fz);
  // XYZ (D50) to linear sRGB, Bradford-adapted to D65.
  return [
    toSrgb(3.1338561 * X - 1.6168667 * Y - 0.4906146 * Z),
    toSrgb(-0.9787684 * X + 1.9161415 * Y + 0.0334540 * Z),
    toSrgb(0.0719453 * X - 0.2289914 * Y + 1.4052427 * Z),
  ];
}

/**
 * Decode a Photoshop file's merged image to RGBA. `check(width, height)`
 * throws if it's too big. Reads the header, then the image data at the end.
 */
export async function readPsd(blob, check) {
  const info = await psdInfo(blob);
  if (info.unsupported) throw bad(info.unsupported);
  const { width: w, height: h, depth } = info;
  if (!w || !h) throw bad(`it says it's ${w} × ${h}`);
  check(w, h);
  const s = await sections(blob);
  const b = new Uint8Array(await blob.slice(s.imageAt).arrayBuffer());
  const base = BASE[s.mode];
  const use = base + (info.mergedAlpha ? 1 : 0);
  const rowBytes = depth === 1 ? Math.ceil(w / 8) : w * depth / 8;
  const planeBytes = rowBytes * h;
  const planes = [];
  if (s.compression === 0) {
    for (let c = 0; c < use; c++) {
      const plane = new Uint8Array(planeBytes); // a cut-off file: the rest is 0
      plane.set(b.subarray(2 + c * planeBytes, 2 + (c + 1) * planeBytes));
      planes.push(plane);
    }
  } else {
    const W = s.psb ? 4 : 2;
    const rows = s.channels * h;
    let at = 2 + rows * W;
    for (let c = 0; c < use; c++) {
      const plane = new Uint8Array(planeBytes);
      for (let y = 0; y < h; y++) {
        const i = 2 + (c * h + y) * W;
        const n = i + W <= b.length ? (W === 4 ? be32(b, i) : be16(b, i)) : 0;
        unpackRow(b, at, Math.min(at + n, b.length), plane, y * rowBytes, rowBytes);
        at += n;
      }
      planes.push(plane);
    }
  }
  // Each plane as 8-bit samples (32-bit: linear light, to sRGB, but not the alpha).
  const n = w * h;
  const eight = (plane, colour) => {
    if (depth === 8) return plane;
    const out = new Uint8Array(n);
    if (depth === 16) for (let i = 0; i < n; i++) out[i] = Math.round(((plane[2 * i] << 8) | plane[2 * i + 1]) / 257);
    else if (depth === 32) {
      const dv = new DataView(plane.buffer, plane.byteOffset, plane.byteLength);
      for (let i = 0; i < n; i++) {
        const v = dv.getFloat32(4 * i);
        out[i] = colour ? toSrgb(v) : Math.round(255 * Math.min(1, Math.max(0, v || 0)));
      }
    }
    return out;
  };
  const px = new Uint8ClampedArray(n * 4);
  const mode = MODES[s.mode];
  if (mode === 'bitmap') {
    const p = planes[0];
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const v = (p[y * rowBytes + (x >> 3)] >> (7 - (x & 7))) & 1 ? 0 : 255; // 1 is black
        px.fill(v, (y * w + x) * 4, (y * w + x) * 4 + 3);
        px[(y * w + x) * 4 + 3] = 255;
      }
    }
  } else if (mode === 'indexed') {
    const [cmAt, cmLen] = s.colourData;
    const pal = cmLen >= 768 ? await s.read(cmAt, 768) : new Uint8Array(768);
    const p = planes[0], t = info.transparentIndex;
    for (let i = 0; i < n; i++) {
      const k = p[i];
      px[4 * i] = pal[k];
      px[4 * i + 1] = pal[256 + k];
      px[4 * i + 2] = pal[512 + k];
      px[4 * i + 3] = k === t ? 0 : 255;
    }
  } else {
    const ch = planes.slice(0, base).map((p) => eight(p, true));
    if (mode === 'grey' || mode === 'duotone') {
      for (let i = 0; i < n; i++) px.fill(ch[0][i], 4 * i, 4 * i + 3);
    } else if (mode === 'RGB') {
      for (let i = 0; i < n; i++) {
        px[4 * i] = ch[0][i];
        px[4 * i + 1] = ch[1][i];
        px[4 * i + 2] = ch[2][i];
      }
    } else if (mode === 'CMYK') {
      // Stored inverted (255: no ink), so each colour is its stored value times the stored K.
      for (let i = 0; i < n; i++) {
        const k = ch[3][i];
        px[4 * i] = Math.round(ch[0][i] * k / 255);
        px[4 * i + 1] = Math.round(ch[1][i] * k / 255);
        px[4 * i + 2] = Math.round(ch[2][i] * k / 255);
      }
    } else if (mode === 'Lab') {
      for (let i = 0; i < n; i++) {
        const rgb = labToRgb(ch[0][i] * 100 / 255, ch[1][i] - 128, ch[2][i] - 128);
        px[4 * i] = rgb[0];
        px[4 * i + 1] = rgb[1];
        px[4 * i + 2] = rgb[2];
      }
    }
    if (info.mergedAlpha) {
      const a = eight(planes[base], false);
      for (let i = 0; i < n; i++) {
        const al = a[i];
        px[4 * i + 3] = al;
        if (al === 255) continue;
        // Laid over white: c = c0 * a + 255 * (1 - a). Undo it.
        for (let k = 0; k < 3; k++) px[4 * i + k] = al ? Math.round((px[4 * i + k] - (255 - al)) * 255 / al) : 0;
      }
    } else {
      for (let i = 0; i < n; i++) px[4 * i + 3] = 255;
    }
  }
  return { width: w, height: h, pixels: px };
}
