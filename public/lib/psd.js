// Photoshop files (.psd, and .psb, the "large document" form): the merged
// image, which Photoshop stores at the end of the file, flattened. It's real
// only when the file was saved with "Maximize compatibility" (the default);
// without it the image data is white and the version info resource says so
// (hasRealMergedData 0): psdInfo refuses those with the reason. Layers are
// read one at a time, each as its own picture (psdLayers, for `frames`), but
// never combined: that would need every blend mode. No DOM: runs in a worker
// (lib/image.js load). Loaded only when a PSD turns up.
//
//   const info = await psdInfo(blob);               // size, mode, depth, alpha, layers, meta, unsupported
//   const { width, height, pixels } = await readPsd(blob, checkSize);   // RGBA
//   const { layers } = await psdLayers(blob);       // [{ name, x, y, w, h, opacity, mode, hidden, …, decode() }]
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

/**
 * Where the layer info is: { b (the start of the layer section, up to
 * LAYER_READ), p (where in b the layer count is), at (where b starts in the
 * file) }; its own layer info, or (16 / 32-bit files) an Lr16 / Lr32 block
 * after the global mask. Null when there are no layers; p -1 when b is too short.
 */
async function layerBlock(s) {
  const [at, len] = s.layers;
  if (!len) return null;
  const b = await s.read(at, Math.min(len, LAYER_READ));
  const L = s.psb ? 8 : 4;
  if (b.length < L) return { b, p: -1, at };
  const infoLen = s.psb ? be64(b, 0) : be32(b, 0);
  if (infoLen) return { b, p: L, at };
  let p = L + 4 + (b.length >= L + 4 ? be32(b, L) : 0); // skip the global layer mask
  while (p + 12 <= b.length) {
    const sig = str(b, p, 4);
    if (sig !== '8BIM' && sig !== '8B64') break;
    const key = str(b, p + 4, 4);
    const long = s.psb && LONG_KEYS.has(key);
    const data = p + 8 + (long ? 8 : 4);
    if (key === 'Lr16' || key === 'Lr32' || key === 'Layr') return { b, p: data, at };
    p = data + (long ? be64(b, p + 8) : be32(b, p + 8));
    p += p & 1;
  }
  return null;
}

/** The layer section's counts: { layers, groups, alpha }. */
async function layerInfo(s) {
  const L = await layerBlock(s);
  if (!L) return { layers: 0, groups: 0, alpha: false };
  if (L.p < 0) return { layers: null, groups: 0, alpha: false };
  return countLayers(L.b, L.p, s.psb);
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
 * ('raw' / 'RLE' / …), real (false: saved without "Maximize compatibility"),
 * unsupported (why the merged image can't be decoded, or null) }.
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
    alpha, mergedAlpha: L.alpha && s.channels > BASE[s.mode], layers: L.layers, groups: L.groups, meta, real,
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
 * RGBA pixels from a w × h image's planes, each `depth` bits a sample: the
 * colour planes of `mode` ('RGB', 'grey', …), and the transparency `alpha`
 * (or null: opaque). `matted`: the colours were laid over white (the merged
 * image), so that's taken out again. Indexed: `palette` (768 bytes, planar)
 * and the `transparent` index.
 */
function toRgba(planes, w, h, mode, depth, { alpha = null, matted = false, palette = null, transparent = null } = {}) {
  const rowBytes = depth === 1 ? Math.ceil(w / 8) : w * depth / 8;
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
    const pal = palette || new Uint8Array(768);
    const p = planes[0], t = transparent;
    for (let i = 0; i < n; i++) {
      const k = p[i];
      px[4 * i] = pal[k];
      px[4 * i + 1] = pal[256 + k];
      px[4 * i + 2] = pal[512 + k];
      px[4 * i + 3] = k === t ? 0 : 255;
    }
  } else {
    const ch = planes.map((p) => eight(p, true));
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
    if (alpha) {
      const a = eight(alpha, false);
      for (let i = 0; i < n; i++) {
        const al = a[i];
        px[4 * i + 3] = al;
        if (al === 255 || !matted) continue;
        // Laid over white: c = c0 * a + 255 * (1 - a). Undo it.
        for (let k = 0; k < 3; k++) px[4 * i + k] = al ? Math.round((px[4 * i + k] - (255 - al)) * 255 / al) : 0;
      }
    } else {
      for (let i = 0; i < n; i++) px[4 * i + 3] = 255;
    }
  }
  return px;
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
  const pal = MODES[s.mode] === 'indexed' && s.colourData[1] >= 768 ? await s.read(s.colourData[0], 768) : null;
  const px = toRgba(planes.slice(0, base), w, h, MODES[s.mode], depth, {
    alpha: info.mergedAlpha ? planes[base] : null, matted: true, palette: pal, transparent: info.transparentIndex,
  });
  return { width: w, height: h, pixels: px };
}

// ------------------------------------------------------------------ layers

const BLEND = {
  norm: 'normal', diss: 'dissolve', dark: 'darken', 'mul ': 'multiply', idiv: 'colour burn', lbrn: 'linear burn',
  dkCl: 'darker colour', lite: 'lighten', scrn: 'screen', 'div ': 'colour dodge', lddg: 'linear dodge', lgCl: 'lighter colour',
  over: 'overlay', sLit: 'soft light', hLit: 'hard light', vLit: 'vivid light', lLit: 'linear light', pLit: 'pin light',
  hMix: 'hard mix', diff: 'difference', smud: 'exclusion', fsub: 'subtract', fdiv: 'divide', 'hue ': 'hue', 'sat ': 'saturation',
  colr: 'colour', 'lum ': 'luminosity', pass: 'pass through',
};
// Additional layer info keys that say what a layer is, when it isn't plain pixels.
const KIND_KEYS = {
  TySh: 'text', tySh: 'text', SoLd: 'smart object', PlLd: 'smart object', SoLE: 'smart object',
  SoCo: 'fill', GdFl: 'fill', PtFl: 'fill',
  ...Object.fromEntries(['levl', 'curv', 'brit', 'blnc', 'hue ', 'hue2', 'selc', 'mixr', 'grdm', 'phfl', 'expA', 'vibA', 'thrs',
    'post', 'nvrt', 'CgEd', 'blwh', 'clrL'].map((k) => [k, 'adjustment'])),
};
const LAYER_MODES = new Set(['grey', 'RGB', 'CMYK', 'Lab', 'duotone']);

/** A name made safe as one part of a path. */
const pathPart = (s, dflt) => s.replace(/[\\/<>:"|?*\x00-\x1f]/g, '_').replace(/^\.+$/, '_').trim() || dflt;

/**
 * Every layer record from p (the layer count) on: { top, left, bottom, right,
 * channels: [{ id, length, at (in the file) }], blend, opacity (0-255),
 * clipped, hidden, name, section (lsct: 1 or 2 a group, 3 its end marker),
 * kind, mask (a user mask: { top, left, bottom, right, colour }) }, stored
 * bottom first. Throws if the records run past `b`.
 */
function layerRecords(b, p, psb, at) {
  const short = () => bad('its layer list is cut off, or too long to read');
  if (p + 2 > b.length) throw short();
  const n = Math.abs(s16(b, p));
  p += 2;
  const out = [];
  const s32 = (i) => be32(b, i) | 0;
  for (let k = 0; k < n; k++) {
    if (p + 18 > b.length) throw short();
    const r = { top: s32(p), left: s32(p + 4), bottom: s32(p + 8), right: s32(p + 12), channels: [], section: 0, kind: '', mask: null };
    const nc = be16(b, p + 16);
    p += 18;
    for (let c = 0; c < nc; c++, p += psb ? 10 : 6) {
      if (p + (psb ? 10 : 6) > b.length) throw short();
      r.channels.push({ id: s16(b, p), length: psb ? be64(b, p + 2) : be32(b, p + 2) });
    }
    if (p + 16 > b.length) throw short();
    r.blend = str(b, p + 4, 4);
    r.opacity = b[p + 8];
    r.clipped = b[p + 9] === 1;
    r.hidden = !!(b[p + 10] & 2);
    const end = p + 16 + be32(b, p + 12);
    if (end > b.length) throw short();
    p += 16;
    const maskLen = be32(b, p);
    if (maskLen >= 18) {
      const m = p + 4;
      r.mask = { top: s32(m), left: s32(m + 4), bottom: s32(m + 8), right: s32(m + 12), colour: b[m + 16], disabled: !!(b[m + 17] & 2) };
    }
    p += 4 + maskLen;
    p += 4 + be32(b, p); // blending ranges
    r.name = new TextDecoder('latin1').decode(b.subarray(p + 1, p + 1 + b[p]));
    p += (b[p] + 4) & ~3; // a Pascal string, padded to 4
    while (p + 12 <= end) {
      const sig = str(b, p, 4);
      if (sig !== '8BIM' && sig !== '8B64') break;
      const key = str(b, p + 4, 4);
      const long = psb && LONG_KEYS.has(key);
      const data = p + 8 + (long ? 8 : 4);
      const size = long ? be64(b, p + 8) : be32(b, p + 8);
      if (key === 'lsct' || key === 'lsdk') r.section = be32(b, data);
      else if (key === 'luni' && data + 4 <= end) {
        // The name in UTF-16, when there is one: the Pascal string is cut to 255 bytes of a legacy encoding.
        const len = Math.min(be32(b, data), (end - data - 4) >> 1);
        r.name = String.fromCharCode(...Array.from({ length: len }, (_, i) => be16(b, data + 4 + 2 * i))).replace(/\0+$/, '');
      } else if (KIND_KEYS[key]) r.kind ||= KIND_KEYS[key];
      p = data + size;
    }
    p = end;
    out.push(r);
  }
  // The channels' data follows the records, layer by layer, channel by channel.
  let data = at + p;
  for (const r of out) for (const c of r.channels) { c.at = data; data += c.length; }
  return out;
}

/** Undo "ZIP with prediction": each row's samples are differences from the one before (32-bit: per byte, the bytes of a row in planes). */
function unpredictRows(d, w, h, depth) {
  if (depth === 8) {
    for (let y = 0; y < h; y++) for (let x = 1, o = y * w; x < w; x++) d[o + x] = (d[o + x] + d[o + x - 1]) & 255;
  } else if (depth === 16) {
    for (let y = 0; y < h; y++) {
      for (let x = 1, o = y * w * 2; x < w; x++) {
        const v = (((d[o + 2 * x] << 8) | d[o + 2 * x + 1]) + ((d[o + 2 * x - 2] << 8) | d[o + 2 * x - 1])) & 0xffff;
        d[o + 2 * x] = v >> 8;
        d[o + 2 * x + 1] = v & 255;
      }
    }
  } else if (depth === 32) {
    const row = new Uint8Array(w * 4);
    for (let y = 0; y < h; y++) {
      const o = y * w * 4;
      for (let i = 1; i < w * 4; i++) d[o + i] = (d[o + i] + d[o + i - 1]) & 255;
      for (let x = 0; x < w; x++) for (let k = 0; k < 4; k++) row[x * 4 + k] = d[o + k * w + x];
      d.set(row, o);
    }
  }
  return d;
}

/** zlib-inflate bytes (the browser's own deflate). */
async function inflateBytes(b) {
  const out = new Response(new Blob([b]).stream().pipeThrough(new DecompressionStream('deflate')));
  return new Uint8Array(await out.arrayBuffer());
}

/** One channel of a w × h rectangle, `depth` bits a sample, as raw rows: raw, RLE, ZIP or ZIP with prediction. */
async function readChannel(blob, c, w, h, depth, psb) {
  const rowBytes = w * depth / 8;
  const plane = new Uint8Array(rowBytes * h);
  if (c.length < 2) return plane;
  const b = new Uint8Array(await blob.slice(c.at, c.at + c.length).arrayBuffer());
  const comp = be16(b, 0);
  if (comp === 0) plane.set(b.subarray(2, 2 + plane.length));
  else if (comp === 1) {
    const W = psb ? 4 : 2;
    let at = 2 + h * W;
    for (let y = 0; y < h; y++) {
      const i = 2 + y * W;
      const n = i + W <= b.length ? (W === 4 ? be32(b, i) : be16(b, i)) : 0;
      unpackRow(b, at, Math.min(at + n, b.length), plane, y * rowBytes, rowBytes);
      at += n;
    }
  } else if (comp === 2 || comp === 3) {
    let d;
    try {
      d = await inflateBytes(b.subarray(2));
    } catch {
      throw bad('a layer\'s ZIP-compressed data is damaged');
    }
    plane.set(d.subarray(0, plane.length));
    if (comp === 3) unpredictRows(plane, w, h, depth);
  } else throw bad(`a layer has compression ${comp}, which isn't known`);
  return plane;
}

/**
 * A Photoshop file's layers, bottom first, for lib/frames.js: { info
 * (psdInfo), layers: [{ name (its path, groups as folders), x, y, w, h,
 * opacity (0-1), mode ('normal', 'multiply', …), hidden (itself or a group
 * it's in), clipped, kind ('text', 'smart object', 'adjustment', 'fill' or
 * ''), mask (it has a user mask, not applied), error (why it can't be read,
 * or null), decode() -> { width, height, pixels } (RGBA, the layer's own
 * rectangle) }] }. Groups and their end markers aren't layers.
 */
export async function psdLayers(blob) {
  const info = await psdInfo(blob);
  const s = await sections(blob);
  const L = await layerBlock(s);
  if (!L) return { info, layers: [] };
  if (L.p < 0) throw bad('its layer list is cut off');
  const records = layerRecords(L.b, L.p, s.psb, L.at);
  const mode = MODES[s.mode];
  const base = BASE[s.mode];
  // Top first, to know the groups each layer is in (a group's record comes after its contents).
  const groups = [];
  const list = [];
  for (const r of [...records].reverse()) {
    if (r.section === 1 || r.section === 2) { groups.push({ name: pathPart(r.name, 'group'), hidden: r.hidden }); continue; }
    if (r.section === 3) { groups.pop(); continue; }
    const w = Math.max(0, r.right - r.left), h = Math.max(0, r.bottom - r.top);
    const colour = Array.from({ length: base }, (_, k) => r.channels.find((c) => c.id === k));
    const alpha = r.channels.find((c) => c.id === -1) || null;
    let error = null;
    if (!LAYER_MODES.has(mode)) error = `${mode} layers aren't read`;
    else if (!w || !h) error = r.kind ? `a${r.kind === 'adjustment' ? 'n' : ''} ${r.kind} layer: no pixels` : 'no pixels';
    else if (colour.some((c) => !c)) error = 'a colour channel is missing';
    list.push({
      name: [...groups.map((g) => g.name), pathPart(r.name, 'layer')].join('/'),
      x: r.left, y: r.top, w, h, opacity: r.opacity / 255, mode: BLEND[r.blend] || r.blend.trim(),
      hidden: r.hidden || groups.some((g) => g.hidden), clipped: r.clipped, kind: r.kind, mask: !!(r.mask && !r.mask.disabled),
      error,
      decode: async () => {
        const planes = [];
        for (const c of colour) planes.push(await readChannel(blob, c, w, h, s.depth, s.psb));
        const a = alpha && await readChannel(blob, alpha, w, h, s.depth, s.psb);
        return { width: w, height: h, pixels: toRgba(planes, w, h, mode, s.depth, { alpha: a }) };
      },
    });
  }
  return { info, layers: list.reverse() };
}
