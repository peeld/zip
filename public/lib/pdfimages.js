// The images in a PDF, listed and saved as files (the unpdf command). No DOM.
//
// listPdfImages goes through each page's contents for what it draws: images
// by name ("/Im1 Do"), inline ones ("BI … EI"), and those inside forms, patterns, soft masks and
// annotations. An image on several pages is listed once, at its first.
//
// pdfImage gives one as a file, and runs in a worker (lib/tasks.js). A JPEG, JPEG
// 2000 or JBIG2 comes out as it's stored. Anything else is pixels (deflated, LZW, fax, …)
// and becomes a PNG with exactly those: same bits a sample, same palette, same colour profile. CMYK, Lab
// and spot colours aren't in PNG, so they're made RGB. A soft mask of the same size becomes transparency;
// for a JPEG, which has none, it's a file of its own.
import { openPdf, unfilter, unlock, Lexer, Name, Ref, Op, Stream, nameOf } from './pdfread.js';
import { CRC_INIT, crc32Update, crc32Final } from './crc32.js';
import { filterRow } from './animate.js';

const MAX_PIXELS = 2 ** 28;
const MAX_IMAGES = 100_000;
const MAX_DEPTH = 12;   // forms in forms, colour spaces in colour spaces
const AS_IS = { DCTDecode: ['jpg', 'JPEG'], JPXDecode: ['jp2', 'JPEG 2000'], JBIG2Decode: ['jb2', 'JBIG2'] };
const CODECS = { FlateDecode: 'Deflate', LZWDecode: 'LZW', CCITTFaxDecode: 'fax', RunLengthDecode: 'run lengths' };
const SPACE_NAMES = { gray: 'grey', rgb: 'RGB', cmyk: 'CMYK', lab: 'Lab', indexed: 'palette', tint: 'spot colour' };

// Inline images have short names for everything.
const KEYS = { BPC: 'BitsPerComponent', CS: 'ColorSpace', D: 'Decode', DP: 'DecodeParms', F: 'Filter', H: 'Height', IM: 'ImageMask', I: 'Interpolate', W: 'Width' };
const SPACES = { DeviceGray: 'gray', G: 'gray', CalGray: 'gray', DeviceRGB: 'rgb', RGB: 'rgb', CalRGB: 'rgb', DeviceCMYK: 'cmyk', CMYK: 'cmyk', CalCMYK: 'cmyk' };
const COUNT = { gray: 1, rgb: 3, cmyk: 4, lab: 3, indexed: 1 };

// ------------------------------------------------------------------ the list

/**
 * { version, encrypted, pages, images }: each { name, page, width, height, stored
 * ('JPEG, RGB'), note, error (why it can't be read, or null), job (for pdfImage), size (stored bytes) }.
 */
export async function listPdfImages(blob, { password } = {}) {
  const doc = await openPdf(blob, { password });
  const { get } = doc;
  const found = new Map(); // an image's object number, or its stream when it's inline -> { stream, pages }
  const scans = new Map(); // what a form draws, by object number

  /** What contents draw: [key, stream] for each image, forms gone into. Of damaged contents, whatever they could draw (`whole` false). */
  async function scan(bytes, resources, depth, whole) {
    const hits = [];
    const res = await get(resources);
    const part = async (kind, name) => {
      const all = res instanceof Map ? await get(res.get(kind)) : null;
      return all instanceof Map ? all.get(name) : null;
    };
    const drawn = new Map(); // in order, each name once
    for (const item of contentItems(bytes)) drawn.set(item.inline ? item : `${item.kind} ${item.name}`, item);
    const all = whole ? null : await get(res?.get?.('XObject'));
    if (all instanceof Map) for (const name of all.keys()) drawn.set(`XObject ${name}`, { kind: 'XObject', name });
    for (const item of drawn.values()) {
      if (item.inline) {
        const s = await inlineImage(item, bytes, part);
        hits.push([s, s]);
        continue;
      }
      let ref = await part(item.kind, item.name);
      if (item.kind === 'ExtGState') ref = (await get((await get(ref))?.get?.('SMask')))?.get?.('G'); // a soft mask that's drawn
      hits.push(...await object(ref, resources, depth + 1));
    }
    return hits;
  }

  /** An image, or the images in a form, a tiling pattern or an annotation's look. */
  async function object(ref, outer, depth) {
    const key = ref instanceof Ref ? ref.num : ref;
    if (key == null || depth > MAX_DEPTH) return [];
    if (scans.has(key)) return scans.get(key);
    scans.set(key, []); // a form that draws itself
    const s = await get(ref);
    if (!(s instanceof Stream)) return [];
    let hits;
    if (nameOf(await get(s.dict.get('Subtype'))) === 'Image') hits = [[key, s]];
    else {
      const { bytes, rest, clean } = await doc.data(s);
      hits = rest.length ? [] : await scan(bytes, s.dict.get('Resources') ?? outer, depth, clean);
    }
    scans.set(key, hits);
    return hits;
  }

  const listOf = (v) => (Array.isArray(v) ? v : []);
  let pages = 0;
  for await (const { dict, resources } of doc.pages()) {
    pages++;
    const contents = await get(dict.get('Contents'));
    const parts = [];
    let whole = true;
    for (const c of Array.isArray(contents) ? contents : [contents]) {
      const s = await get(c);
      if (!(s instanceof Stream)) continue;
      const d = await doc.data(s);
      whole &&= d.clean;
      parts.push(d.bytes, Uint8Array.of(10));
    }
    const hits = parts.length ? await scan(joined(parts), resources, 0, whole) : [];
    for (const a of listOf(await get(dict.get('Annots')))) {
      const look = (await get((await get(a))?.get?.('AP')))?.get?.('N');
      const n = await get(look);
      for (const x of n instanceof Map ? n.values() : [look]) hits.push(...await object(x, resources, 1)); // a button has a look for each state
    }
    for (const [key, stream] of hits) {
      const f = found.get(key);
      if (!f) { if (found.size < MAX_IMAGES) found.set(key, { stream, pages: [pages] }); }
      else if (f.pages.at(-1) !== pages) f.pages.push(pages);
    }
  }

  const images = [];
  const digits = String(pages).length;
  const onPage = new Map();
  for (const { stream, pages: on } of found.values()) {
    const n = (onPage.get(on[0]) || 0) + 1;
    onPage.set(on[0], n);
    const base = `page-${String(on[0]).padStart(digits, '0')}-${n}`;
    let image, mask = null;
    try {
      image = await describe(stream);
      const m = image.maskStream;
      if (m) {
        mask = await describe(m, true);
        const merge = !image.as && !mask.as && !mask.error && mask.job.width === image.width && mask.job.height === image.height;
        if (merge) {
          image.job.mask = mask.job;
          image.stored += ', transparency';
          mask = null;
        }
      }
    } catch (e) {
      image = { ...(image || { width: 0, height: 0, stored: '', note: '' }), error: e.message };
    }
    const also = on.length > 1 ? `on ${on.length} pages` : '';
    for (const [d, suffix, what] of [[image, '', ''], [mask, '-mask', `the transparency of ${base}`]]) {
      if (!d) continue;
      images.push({
        name: `${base}${suffix}.${d.as || 'png'}`, page: on[0], width: d.width, height: d.height, stored: d.stored,
        note: [what, also, d.note].filter(Boolean).join('; '), error: d.error || null, job: d.job, size: d.size,
      });
    }
  }
  return { version: doc.version, encrypted: doc.encrypted, pages, images };

  // ---------------- one image

  /** { width, height, stored, note, as (a file type that comes out as it's stored), job, maskStream }. */
  async function describe(s, isMask = false) {
    const d = s.dict;
    const width = await get(d.get('Width')), height = await get(d.get('Height'));
    const stencil = await get(d.get('ImageMask')) === true;
    const filters = s.filters || await doc.filters(d);
    const last = filters.at(-1);
    const as = AS_IS[last?.name];
    const out = { width, height, stored: '', note: '', error: null, as: as?.[0], size: s.len ?? s.data.length, job: null, maskStream: null };
    if (!(width > 0 && height > 0 && Number.isInteger(width) && Number.isInteger(height))) return { ...out, width: 0, height: 0, error: 'its size is missing' };
    const job = out.job = { width, height, filters: await plainFilters(filters), lock: s.lock || null, ...(s.data ? { data: s.data } : { pos: s.pos, len: s.len }) };
    if (!isMask) {
      const soft = await get(d.get('SMask')), mask = await get(d.get('Mask'));
      if (soft instanceof Stream) out.maskStream = soft;
      else if (mask instanceof Stream) out.maskStream = mask;
      else if (Array.isArray(mask)) job.key = await numbers(mask);
    }
    const cs = d.get('ColorSpace');
    let space = null;
    try {
      space = stencil ? { kind: 'gray', n: 1 } : cs == null ? null : await colourSpace(cs, d.spaces);
    } catch (e) {
      if (!as) return { ...out, error: e.message };
    }
    const bits = stencil ? 1 : await get(d.get('BitsPerComponent')) ?? (last?.name === 'CCITTFaxDecode' ? 1 : 8);
    const kind = stencil ? 'stencil, 1-bit' : space ? `${SPACE_NAMES[space.kind]}${as ? '' : `, ${bits}-bit`}` : '';
    out.stored = [as?.[1] || CODECS[last?.name] || 'uncompressed', kind].filter(Boolean).join(', ');
    if (as) {
      if (space?.kind === 'tint') out.note = 'spot colour: saved as grey or plain channels';
      else if (job.key) out.note = 'some colours are see-through in the PDF';
      return out;
    }
    if (last && !CODECS[last.name] && !['ASCII85Decode', 'ASCIIHexDecode', 'Crypt'].includes(last.name)) return { ...out, stored: kind, error: `compressed in a way that isn't read (${last.name})` };
    if (!space) return { ...out, error: 'its colours aren\'t described' };
    if (![1, 2, 4, 8, 16].includes(bits)) return { ...out, error: `${bits} bits a sample isn't read` };
    if (width * height > MAX_PIXELS) return { ...out, error: `too big: ${width} × ${height}` };
    job.space = space;
    job.bits = bits;
    job.stencil = stencil;
    job.decode = await numbers(await get(d.get('Decode')));
    if (isMask) job.invert = stencil; // a stencil mask's 1 is the part left out
    const from = space.kind === 'indexed' ? space.base.kind : space.kind;
    if (from === 'cmyk') out.note = 'CMYK, made RGB without a colour profile: colours are rough';
    else if (from === 'tint') out.note = 'spot colour, made RGB';
    else if (from === 'lab') out.note = 'Lab, made RGB';
    return out;
  }

  async function numbers(v) {
    if (!Array.isArray(v)) return null;
    const out = [];
    for (const x of v) out.push(Number(await get(x)) || 0);
    return out;
  }

  /** Filters that can be sent to a worker: only numbers and booleans, and JBIG2's shared part as bytes. */
  async function plainFilters(filters) {
    const out = [];
    for (const { name, parms } of filters) {
      const p = {};
      for (const [k, v] of Object.entries(parms)) if (typeof v === 'number' || typeof v === 'boolean') p[k] = v;
      if (parms.JBIG2Globals instanceof Stream) p.globals = (await doc.data(parms.JBIG2Globals)).bytes.slice();
      out.push({ name, parms: p });
    }
    return out;
  }

  /**
   * A colour space as plain data: { kind, n } and, for some, icc (the profile), base / top / table
   * (a palette), alt / fn (spot colours: the space they're shown in, and the way there), range / white (Lab).
   */
  async function colourSpace(v, local = null, depth = 0) {
    if (depth > MAX_DEPTH) throw new Error('its colours can\'t be read');
    const cs = await get(v);
    if (cs instanceof Name) {
      if (SPACES[cs.name]) return { kind: SPACES[cs.name], n: COUNT[SPACES[cs.name]] };
      const other = local && await local(cs.name);
      if (other && !(other instanceof Name && other.name === cs.name)) return colourSpace(other, local, depth + 1);
      throw new Error(`its colours aren't read (${cs.name})`);
    }
    if (!Array.isArray(cs)) throw new Error('its colours can\'t be read');
    const type = nameOf(await get(cs[0]));
    if (SPACES[type]) return { kind: SPACES[type], n: COUNT[SPACES[type]] };
    if (type === 'ICCBased') {
      const s = await get(cs[1]);
      const n = s instanceof Stream ? await get(s.dict.get('N')) : 0;
      const kind = { 1: 'gray', 3: 'rgb', 4: 'cmyk' }[n];
      if (!kind) throw new Error('its colour profile can\'t be read');
      const alt = s.dict.has('Alternate') ? await colourSpace(s.dict.get('Alternate'), local, depth + 1).catch(() => null) : null;
      if (alt?.kind === 'lab') return alt;
      const icc = kind === 'cmyk' ? null : (await doc.data(s)).bytes;
      return { kind, n, icc: icc && icc.length > 128 && icc.length < 1 << 21 && ascii(icc, 36, 4) === 'acsp'
        && ascii(icc, 16, 4) === (n === 1 ? 'GRAY' : 'RGB ') ? icc.slice() : null };
    }
    if (type === 'Lab') {
      const d = await get(cs[1]);
      return { kind: 'lab', n: 3, range: await numbers(await get(d?.get?.('Range'))) || [-100, 100, -100, 100], white: await numbers(await get(d?.get?.('WhitePoint'))) || [0.9505, 1, 1.089] };
    }
    if (type === 'Indexed' || type === 'I') {
      const base = await colourSpace(cs[1], local, depth + 1);
      if (base.kind === 'indexed') throw new Error('its colours can\'t be read');
      const t = await get(cs[3]);
      const table = t instanceof Stream ? (await doc.data(t)).bytes : t;
      if (!(table instanceof Uint8Array)) throw new Error('its palette is missing');
      return { kind: 'indexed', n: 1, base, top: Math.min(255, Math.max(0, await get(cs[2]) | 0)), table: table.slice() };
    }
    if (type === 'Separation' || type === 'DeviceN') {
      const names = await get(cs[1]);
      return { kind: 'tint', n: Array.isArray(names) ? names.length : 1, alt: await colourSpace(cs[2], local, depth + 1), fn: await functionOf(cs[3]) };
    }
    throw new Error(`its colours aren't read (${type || 'no name'})`);
  }

  /** A PDF function as plain data. */
  async function functionOf(v, depth = 0) {
    const f = await get(v);
    if (depth > 4) throw new Error('its colours can\'t be read');
    if (Array.isArray(f)) {
      const all = [];
      for (const x of f) all.push(await functionOf(x, depth + 1));
      return { type: 'each', all };
    }
    const d = f instanceof Stream ? f.dict : f;
    if (!(d instanceof Map)) throw new Error('its spot colour isn\'t described');
    const list = async (k) => numbers(await get(d.get(k)));
    const type = await get(d.get('FunctionType'));
    const out = { type, domain: await list('Domain') || [0, 1], range: await list('Range') };
    if (type === 0 && f instanceof Stream && out.range) {
      const size = await list('Size');
      return { ...out, size, bits: await get(d.get('BitsPerSample')), encode: await list('Encode') || size.flatMap((n) => [0, n - 1]),
        decode: await list('Decode') || out.range, table: (await doc.data(f)).bytes.slice() };
    }
    if (type === 2) return { ...out, c0: await list('C0') || [0], c1: await list('C1') || [1], power: await get(d.get('N')) ?? 1 };
    if (type === 3) {
      const all = [];
      for (const x of await get(d.get('Functions')) || []) all.push(await functionOf(x, depth + 1));
      return { ...out, all, bounds: await list('Bounds') || [], encode: await list('Encode') || [] };
    }
    if (type === 4 && f instanceof Stream && out.range) return { ...out, code: program((await doc.data(f)).bytes) };
    throw new Error('its spot colour is described in a way that isn\'t read');
  }

  /** An inline image as a Stream's likeness: { dict, data, filters, lock }. */
  async function inlineImage({ entries, from, to }, bytes, part) {
    const dict = new Map();
    for (let i = 0; i + 1 < entries.length; i += 2) if (entries[i] instanceof Name) dict.set(KEYS[entries[i].name] || entries[i].name, entries[i + 1]);
    dict.spaces = (name) => part('ColorSpace', name);
    return { dict, data: bytes.slice(from, to), filters: await doc.filters(dict), lock: null };
  }
}

function joined(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

const ascii = (b, at, n) => String.fromCharCode(...b.subarray(at, at + n));
const isSpace = (c) => c === 32 || c === 10 || c === 13 || c === 9 || c === 0 || c === 12;

/** What page contents draw: { kind: 'XObject' | 'Pattern' | 'ExtGState', name } and { inline, entries, from, to }, in order. */
function* contentItems(b) {
  const lex = new Lexer(b, 0, false);
  let last = null;
  for (;;) {
    const at = lex.pos;
    const v = lex.value();
    if (!(v instanceof Op)) { last = v; continue; }
    if (v.op === '') { if (lex.pos >= b.length) return; continue; }
    if (v.op === 'Do' && last instanceof Name) yield { kind: 'XObject', name: last.name };
    else if ((v.op === 'scn' || v.op === 'SCN') && last instanceof Name) yield { kind: 'Pattern', name: last.name };
    else if (v.op === 'gs' && last instanceof Name) yield { kind: 'ExtGState', name: last.name };
    else if (v.op === 'BI') {
      const entries = [];
      for (;;) {
        const e = lex.value();
        if (e instanceof Op) { if (e.op === 'ID') break; if (e.op === '' || e.op === 'EI') { lex.pos = Math.max(lex.pos, at + 2); break; } continue; }
        entries.push(e);
      }
      const from = lex.pos + (b[lex.pos] === 13 && b[lex.pos + 1] === 10 ? 2 : isSpace(b[lex.pos]) ? 1 : 0);
      const to = inlineEnd(b, from, entries);
      yield { inline: true, entries, from, to };
      lex.pos = to;
      const end = b.indexOf(69, to); // past "EI"
      if (end >= 0 && b[end + 1] === 73) lex.pos = end + 2;
    }
    last = null;
  }
}

/** Where an inline image's data ends. Nothing says so: by its size when it isn't compressed, or at an "EI" with page contents after it. */
function inlineEnd(b, from, entries) {
  const d = new Map();
  for (let i = 0; i + 1 < entries.length; i += 2) if (entries[i] instanceof Name) d.set(KEYS[entries[i].name] || entries[i].name, entries[i + 1]);
  const n = d.get('ImageMask') === true ? 1 : COUNT[SPACES[nameOf(d.get('ColorSpace'))]] || 1;
  const bits = d.get('ImageMask') === true ? 1 : d.get('BitsPerComponent') || 8;
  let start = from;
  const plain = d.get('Filter') == null || (Array.isArray(d.get('Filter')) && !d.get('Filter').length);
  if (plain) start = Math.min(b.length, from + Math.ceil((d.get('Width') * n * bits) / 8) * d.get('Height') || from);
  for (let i = b.indexOf(69, start); i >= 0; i = b.indexOf(69, i + 1)) {
    if (b[i + 1] !== 73 || (i + 2 < b.length && !isSpace(b[i + 2])) || (i > from && i !== start && !isSpace(b[i - 1]))) continue;
    let text = true;
    for (let k = i + 2; k < Math.min(b.length, i + 14); k++) if (b[k] > 126 || (b[k] < 32 && !isSpace(b[k]))) text = false;
    if (text) return plain && i - start < 3 ? start : isSpace(b[i - 1]) && i - 1 >= from ? i - 1 : i;
  }
  return b.length;
}

// ------------------------------------------------------------------ one image, as a file

/** The image a job from listPdfImages describes, as a Blob. `blob`: the PDF. */
export async function pdfImage(blob, job) {
  const { bytes, rest } = await stored(blob, job);
  if (!bytes.length) throw new Error('the image has no data, or it\'s damaged');
  const [last] = rest;
  if (last?.name === 'DCTDecode') return new Blob([bytes], { type: 'image/jpeg' });
  if (last?.name === 'JPXDecode') return new Blob([bytes], { type: 'image/jp2' });
  if (last && last.name !== 'CCITTFaxDecode' && last.name !== 'JBIG2Decode') throw new Error(`compressed in a way that isn't read (${last.name})`);
  if (last?.name === 'JBIG2Decode') return jbig2File(bytes, last.parms.globals, job);
  return new Blob(await png(samples(bytes, last, job), job, job.mask && await alphaOf(blob, job.mask)), { type: 'image/png' });
}

async function stored(blob, { pos, len, data, lock, filters }) {
  if (pos != null && pos + len > blob.size) throw new Error('the PDF is cut off');
  const raw = data || new Uint8Array(await blob.slice(pos, pos + len).arrayBuffer());
  return unfilter(unlock(raw, lock), filters);
}

/** Packed rows of samples, padded with zeros when there's too little. */
function samples(bytes, filter, { width, height, space, bits }) {
  let b = bytes;
  const row = Math.ceil((width * space.n * bits) / 8);
  if (filter?.name === 'CCITTFaxDecode') {
    return fax(bytes, filter.parms, height, row); // a promise
  }
  if (b.length < row * height) { b = new Uint8Array(row * height); b.set(bytes); }
  return b;
}

let ccittLib = null;
async function fax(bytes, { K = 0, Columns = 1728, BlackIs1 = false, EncodedByteAlign = false }, height, row) {
  const { ccitt } = await (ccittLib ||= import('./ccitt.js'));
  const width = Columns;
  const out = ccitt(bytes, { width, rows: height, mode: K < 0 ? 4 : 3, options: K > 0 ? 1 : 0, align: EncodedByteAlign });
  if (!BlackIs1) for (let i = 0; i < out.length; i++) out[i] ^= 255;
  const has = (width + 7) >> 3;
  if (has === row) return out;
  const fit = new Uint8Array(row * height); // coded wider or narrower than the image says
  for (let y = 0; y < height; y++) fit.set(out.subarray(y * has, y * has + Math.min(has, row)), y * row);
  return fit;
}

/** A mask's rows as one byte a pixel, 255 where the image shows. */
async function alphaOf(blob, job) {
  const { bytes, rest } = await stored(blob, job);
  const b = await samples(bytes, rest[0], job);
  const { width, height, bits } = job;
  const top = 2 ** bits - 1;
  const [lo, hi] = job.decode || [0, 1];
  const level = bits === 16 ? null : Uint8Array.from({ length: top + 1 }, (_, v) => { const x = clamp(lo + (v / top) * (hi - lo)) * 255; return job.invert ? 255 - x : x + 0.5; });
  const out = new Uint8Array(width * height);
  const line = new Uint16Array(width);
  for (let y = 0; y < height; y++) {
    unpack(b, y * Math.ceil((width * bits) / 8), bits, line);
    for (let x = 0; x < width; x++) out[y * width + x] = level ? level[line[x]] : clamp(lo + (line[x] / top) * (hi - lo)) * 255 + 0.5;
  }
  return out;
}

const clamp = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

/** Samples of `bits` each, high bits first, from b[at] into `line`. */
function unpack(b, at, bits, line) {
  const n = line.length;
  if (bits === 8) for (let i = 0; i < n; i++) line[i] = b[at + i];
  else if (bits === 16) for (let i = 0; i < n; i++) line[i] = (b[at + 2 * i] << 8) | b[at + 2 * i + 1];
  else for (let i = 0, mask = (1 << bits) - 1; i < n; i++) { const p = i * bits; line[i] = (b[at + (p >> 3)] >> (8 - bits - (p & 7))) & mask; }
}

/**
 * The image as a PNG's parts. Kept as it's stored when PNG has that (grey and RGB, and a palette
 * for anything with one channel of up to 8 bits); 8-bit RGB otherwise, RGBA with a mask or see-through colours.
 */
async function png(rowsOf, job, alpha) {
  const b = await rowsOf;
  const { width, height, bits, decode, key, space } = job;
  const { n } = space;
  const top = 2 ** bits - 1;
  const row = Math.ceil((width * n * bits) / 8);
  const chunks = [];
  if (space.icc) chunks.push(chunk('iCCP', ascii8('PDF\0\0'), await deflate([space.icc])));
  const native = space.kind === 'gray' || space.kind === 'rgb';
  const usual = !decode || decode.every((v, i) => v === (i & 1));
  const flipped = decode && native && decode.every((v, i) => v === 1 - (i & 1));
  const seeThrough = !!alpha || key?.length >= 2 * n;

  if (!seeThrough && native && (usual || flipped) && (n === 1 || bits >= 8)) { // as it's stored
    let data = b;
    if (flipped) { data = b.slice(0, row * height); for (let i = 0; i < data.length; i++) data[i] ^= 255; }
    return file(width, height, bits, n === 1 ? 0 : 2, chunks, await rows(data, row, height, bits < 8 ? 0 : (n * bits) >> 3));
  }
  const colour = converter(space, bits, decode);
  const palette = n === 1 && bits <= 8 ? Uint8Array.from({ length: 3 * (top + 1) }, () => 0) : null;
  if (palette) for (let v = 0, rgb = [0, 0, 0]; v <= top; v++) { colour([v], 0, rgb); palette.set(rgb.map(byte), 3 * v); }
  const icc = space.icc ? chunks : space.base?.icc && space.base.kind === 'rgb' ? [chunk('iCCP', ascii8('PDF\0\0'), await deflate([space.base.icc]))] : [];
  if (palette && !seeThrough) {
    return file(width, height, bits, 3, [...icc, chunk('PLTE', palette.subarray(0, 3 * (top + 1)))], await rows(b, row, height, 0));
  }

  const c = seeThrough ? 4 : 3;
  const out = new Uint8Array(width * height * c);
  const line = new Uint16Array(width * n), rgb = [0, 0, 0];
  for (let y = 0, o = 0; y < height; y++) {
    unpack(b, y * row, bits, line);
    for (let x = 0, i = 0; x < width; x++, i += n, o += c) {
      if (palette) { const p = 3 * line[i]; out[o] = palette[p]; out[o + 1] = palette[p + 1]; out[o + 2] = palette[p + 2]; }
      else { colour(line, i, rgb); out[o] = byte(rgb[0]); out[o + 1] = byte(rgb[1]); out[o + 2] = byte(rgb[2]); }
      if (c === 3) continue;
      let a = alpha ? alpha[y * width + x] : 0;
      if (!alpha) for (let k = 0; k < n; k++) if (line[i + k] < key[2 * k] || line[i + k] > key[2 * k + 1]) { a = 255; break; }
      out[o + 3] = a;
    }
  }
  // A grey profile can't go in a colour PNG.
  return file(width, height, 8, c === 4 ? 6 : 2, space.kind === 'gray' ? [] : icc, await rows(out, width * c, height, c));
}

const byte = (v) => (v <= 0 ? 0 : v >= 1 ? 255 : Math.round(v * 255));

// ------------------------------------------------------------------ colour

/** A function (samples, at, rgb) that puts a pixel's colour, 0 to 1, in `rgb`. */
function converter(space, bits, decode) {
  const top = 2 ** bits - 1;
  const { n, kind } = space;
  const usual = kind === 'indexed' ? [0, top] : kind === 'lab' ? [0, 100, ...space.range] : Array.from({ length: 2 * n }, (_, i) => i & 1);
  const d = decode?.length >= 2 * n ? decode : usual;
  const v = new Array(n);
  const to = toRgb(space);
  let last = null; // spot colours are slow to work out, and neighbours are often the same
  return (samples, at, rgb) => {
    if (kind === 'tint' && last && last.every((x, k) => x === samples[at + k])) { rgb[0] = last.r; rgb[1] = last.g; rgb[2] = last.b; return; }
    for (let k = 0; k < n; k++) v[k] = d[2 * k] + (samples[at + k] / top) * (d[2 * k + 1] - d[2 * k]);
    to(v, rgb);
    if (kind === 'tint') { last = Array.from({ length: n }, (_, k) => samples[at + k]); [last.r, last.g, last.b] = rgb; }
  };
}

function toRgb(space) {
  const { kind } = space;
  if (kind === 'gray') return (v, rgb) => { rgb[0] = rgb[1] = rgb[2] = v[0]; };
  if (kind === 'rgb') return (v, rgb) => { [rgb[0], rgb[1], rgb[2]] = v; };
  if (kind === 'cmyk') return (v, rgb) => { const k = 1 - clamp(v[3]); for (let i = 0; i < 3; i++) rgb[i] = (1 - clamp(v[i])) * k; };
  if (kind === 'lab') return lab(space);
  if (kind === 'indexed') {
    const { base, top, table } = space;
    const to = toRgb(base), v = new Array(base.n);
    const r = base.kind === 'lab' ? [0, 100, ...base.range] : null;
    return (x, rgb) => {
      const i = Math.min(top, Math.max(0, Math.round(x[0]))) * base.n;
      for (let k = 0; k < base.n; k++) { const t = (table[i + k] || 0) / 255; v[k] = r ? r[2 * k] + t * (r[2 * k + 1] - r[2 * k]) : t; }
      to(v, rgb);
    };
  }
  const fn = evaluator(space.fn), to = toRgb(space.alt);
  return (v, rgb) => to(fn(v), rgb);
}

/** CIE Lab to sRGB, its white made sRGB's white. */
function lab({ range }) {
  const back = (t) => (t > 6 / 29 ? t ** 3 : 3 * (6 / 29) ** 2 * (t - 4 / 29));
  const gamma = (v) => (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055);
  const within = (v, k) => Math.min(range[k + 1], Math.max(range[k], v));
  return ([L, a, b], rgb) => {
    const m = (L + 16) / 116;
    const x = 0.95047 * back(m + within(a, 0) / 500), y = back(m), z = 1.08883 * back(m - within(b, 2) / 200);
    rgb[0] = gamma(3.2406 * x - 1.5372 * y - 0.4986 * z);
    rgb[1] = gamma(-0.9689 * x + 1.8758 * y + 0.0415 * z);
    rgb[2] = gamma(0.0557 * x - 0.204 * y + 1.057 * z);
  };
}

/** A PDF function (functionOf's data) as a JavaScript one, from an array to an array. */
function evaluator(f) {
  const into = (v, r, k) => (r && r.length > 2 * k + 1 ? Math.min(r[2 * k + 1], Math.max(r[2 * k], v)) : v);
  const map = (x, a, b, c, d) => (b === a ? c : c + ((x - a) * (d - c)) / (b - a));
  if (f.type === 'each') { const all = f.all.map(evaluator); return (v) => all.map((g) => g(v)[0]); }
  if (f.type === 2) return (v) => { const x = into(v[0], f.domain, 0) ** f.power; return f.c0.map((c, k) => into(c + x * (f.c1[k] - c), f.range, k)); };
  if (f.type === 3) {
    const all = f.all.map(evaluator);
    return (v) => {
      const x = into(v[0], f.domain, 0);
      let k = 0;
      while (k < f.bounds.length && k < all.length - 1 && x >= f.bounds[k]) k++;
      const lo = k ? f.bounds[k - 1] : f.domain[0], hi = k < f.bounds.length ? f.bounds[k] : f.domain[1];
      return all[k]([map(x, lo, hi, f.encode[2 * k] ?? 0, f.encode[2 * k + 1] ?? 1)]);
    };
  }
  if (f.type === 0) return sampled(f, into, map);
  return (v) => {
    const s = v.map((x, k) => into(x, f.domain, k));
    run(f.code, s);
    const n = f.range.length >> 1;
    return Array.from({ length: n }, (_, k) => into(Number(s[s.length - n + k]) || 0, f.range, k));
  };
}

/** A table of samples, with straight lines between them. */
function sampled(f, into, map) {
  const inputs = f.size.length, outputs = f.range.length >> 1, top = 2 ** f.bits - 1;
  if (inputs > 8) throw new Error('its spot colour has too many inks');
  const sample = (i) => {
    let v = 0;
    for (let p = i * f.bits, left = f.bits; left > 0;) { // up to 32 bits, from any bit
      const take = Math.min(left, 8 - (p & 7));
      v = v * 2 ** take + (((f.table[p >> 3] || 0) >> (8 - (p & 7) - take)) & ((1 << take) - 1));
      p += take;
      left -= take;
    }
    return v;
  };
  return (v) => {
    const low = [], part = [];
    for (let k = 0; k < inputs; k++) {
      const e = Math.min(f.size[k] - 1, Math.max(0, map(into(v[k] ?? 0, f.domain, k), f.domain[2 * k], f.domain[2 * k + 1], f.encode[2 * k], f.encode[2 * k + 1])));
      low.push(Math.min(Math.floor(e), Math.max(0, f.size[k] - 2)));
      part.push(e - low[k]);
    }
    const out = new Array(outputs).fill(0);
    for (let corner = 0; corner < 1 << inputs; corner++) {
      let weight = 1, at = 0, step = 1;
      for (let k = 0; k < inputs; k++) {
        const up = (corner >> k) & 1;
        weight *= up ? part[k] : 1 - part[k];
        at += (low[k] + up) * step;
        step *= f.size[k];
      }
      if (weight) for (let j = 0; j < outputs; j++) out[j] += weight * sample(at * outputs + j);
    }
    return out.map((x, j) => into(map(x, 0, top, f.decode[2 * j], f.decode[2 * j + 1]), f.range, j));
  };
}

/** A PostScript function's text as nested arrays of numbers and words. */
function program(bytes) {
  const lex = new Lexer(bytes, 0, false);
  const block = (depth) => {
    const out = [];
    for (;;) {
      const v = lex.value();
      if (v instanceof Op) {
        if (v.op === '{' && depth < 32) out.push(block(depth + 1));
        else if (v.op === '}' || v.op === '') return out;
        else out.push(v.op);
      } else if (typeof v === 'number' || typeof v === 'boolean') out.push(v);
    }
  };
  return block(0)[0] || [];
}

const two = (f) => (s) => { const b = s.pop(), a = s.pop(); s.push(f(a, b)); };
const one = (f) => (s) => s.push(f(s.pop()));
const deg = Math.PI / 180;
const WORDS = {
  add: two((a, b) => a + b), sub: two((a, b) => a - b), mul: two((a, b) => a * b), div: two((a, b) => (b ? a / b : 0)),
  idiv: two((a, b) => (b ? Math.trunc(a / b) : 0)), mod: two((a, b) => (b ? a % b : 0)), exp: two((a, b) => a ** b), atan: two((a, b) => (Math.atan2(a, b) / deg + 360) % 360),
  neg: one((a) => -a), abs: one(Math.abs), ceiling: one(Math.ceil), floor: one(Math.floor), round: one(Math.round), truncate: one(Math.trunc), cvi: one(Math.trunc), cvr: one((a) => a),
  sqrt: one((a) => Math.sqrt(Math.max(0, a))), sin: one((a) => Math.sin(a * deg)), cos: one((a) => Math.cos(a * deg)), ln: one(Math.log), log: one(Math.log10),
  eq: two((a, b) => a === b), ne: two((a, b) => a !== b), gt: two((a, b) => a > b), ge: two((a, b) => a >= b), lt: two((a, b) => a < b), le: two((a, b) => a <= b),
  and: two((a, b) => (typeof a === 'boolean' ? a && b : a & b)), or: two((a, b) => (typeof a === 'boolean' ? a || b : a | b)),
  xor: two((a, b) => (typeof a === 'boolean' ? a !== b : a ^ b)), not: one((a) => (typeof a === 'boolean' ? !a : ~a)), bitshift: two((a, b) => (b > 0 ? a << b : a >> -b)),
  pop: (s) => s.pop(), exch: (s) => { const b = s.pop(), a = s.pop(); s.push(b, a); }, dup: (s) => s.push(s[s.length - 1]),
  copy: (s) => { const n = s.pop(); if (n > 0 && n <= s.length) s.push(...s.slice(-n)); }, index: (s) => { const n = s.pop(); s.push(s[s.length - 1 - n]); },
  roll: (s) => {
    const j = s.pop(), n = s.pop();
    if (!(n > 0 && n <= s.length)) return;
    const part = s.splice(-n), by = ((j % n) + n) % n;
    s.push(...part.slice(n - by), ...part.slice(0, n - by));
  },
};

function run(code, s) {
  for (let i = 0; i < code.length; i++) {
    const v = code[i];
    if (typeof v === 'string') {
      if (!Object.hasOwn(WORDS, v)) throw new Error(`its spot colour uses a word that isn't read (${v.slice(0, 20)})`);
      WORDS[v](s);
    } else if (!Array.isArray(v)) s.push(v);
    else if (code[i + 1] === 'if') { if (s.pop()) run(v, s); i++; }
    else if (code[i + 2] === 'ifelse') { run(s.pop() ? v : code[i + 1], s); i += 2; }
    if (s.length > 1000) throw new Error('its spot colour can\'t be worked out');
  }
}

// ------------------------------------------------------------------ files

const ascii8 = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0));
const be32 = (v) => Uint8Array.of(v >>> 24, v >>> 16, v >>> 8, v);

/** A PNG chunk's parts. */
function chunk(type, ...data) {
  const name = ascii8(type);
  let crc = crc32Update(CRC_INIT, name), size = 0;
  for (const d of data) { crc = crc32Update(crc, d); size += d.length; }
  return [be32(size), name, ...data, be32(crc32Final(crc))];
}

async function deflate(parts) {
  return new Uint8Array(await new Response(new Blob(parts).stream().pipeThrough(new CompressionStream('deflate'))).arrayBuffer());
}

/** Rows as PNG image data. `bpp`: bytes a pixel for PNG's filters, which help photos; 0 for none. */
async function rows(b, row, height, bpp) {
  const out = new Uint8Array((row + 1) * height);
  const tries = bpp ? [1, 2, 3, 4].map(() => new Uint8Array(row)) : null;
  let up = new Uint8Array(row);
  for (let y = 0; y < height; y++) {
    const line = b.subarray(y * row, (y + 1) * row), at = y * (row + 1);
    const type = bpp ? filterRow(line, up, tries, bpp) : 0;
    out[at] = type;
    out.set(type ? tries[type - 1] : line, at + 1);
    up = line;
  }
  return deflate([out]);
}

function file(width, height, bits, type, chunks, data) {
  return [Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10), ...chunk('IHDR', be32(width), be32(height), Uint8Array.of(bits, type, 0, 0, 0)),
    ...chunks.flat(), ...chunk('IDAT', data), ...chunk('IEND')];
}

/** A PDF keeps JBIG2 without the file's own header, and what several pages share apart: put back together as a .jb2. */
function jbig2File(bytes, globals) {
  const end = (type, number, page) => Uint8Array.of(0, 0, 0xff, number, type, 0, page, 0, 0, 0, 0); // numbers of segments must grow
  return new Blob([Uint8Array.of(0x97, 0x4a, 0x42, 0x32, 13, 10, 26, 10, 1, 0, 0, 0, 1), globals || new Uint8Array(0), bytes, end(49, 254, 1), end(51, 255, 0)], { type: 'image/x-jbig2' });
}
