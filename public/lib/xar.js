// xar reader (.xar, macOS .pkg installers, .xip), decode only. No DOM.
// Checked against Apple's xar source and libarchive's reader.
//
//   readXar(blob)          -> { entries, created, checksum, signed, encodings, pkg, xip }
//   xarFile(blob, data)    -> ReadableStream of one file, from an entry's `data`
//
// A file is a big-endian header (magic "xar!", header size, version, the
// table of contents' packed and unpacked sizes, a checksum number), the table
// of contents (XML, zlib-compressed), then the "heap": the files' data at the
// offsets the XML gives. The heap starts with the checksum of the packed
// table of contents. Folders are <file> elements with others inside them.
//
// Each file is stored alone, as it is or packed with zlib (which xar calls
// "x-gzip"), bzip2, xz or lzma, so any one can be read without the others.
// The checksum of its unpacked data is checked on the way out.
//
// Lib code can run in a worker, which has no DOMParser, so there's a small XML
// parser here. It knows XML's five entities and no others, so a file can't
// define ones that grow without end.
import { unzlib } from './zlib.js';
import { isGzip, gunzip } from './gzip.js';
import { ALGOS, hasher, hashStream, toHex } from './hash.js';
import { toStream } from './source.js';

const HEADER = 28;
const MAX_TOC = 128 << 20; // unpacked: about 100 000 files
const MAX_DEPTH = 256;

const cutOff = () => new Error('xar archive is cut off');
const corrupt = (what) => new Error(`corrupt xar archive: ${what}`);

export const isXar = (b) => b.length >= 4 && b[0] === 0x78 && b[1] === 0x61 && b[2] === 0x72 && b[3] === 0x21;

// ---------------------------------------------------------------- XML

const ENTITIES = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

const unescapeXml = (s) => (!s.includes('&') ? s : s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (all, e) => {
  if (e[0] !== '#') return ENTITIES[e] ?? all;
  const n = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
  return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '\uFFFD';
}));

const TAG = /<(\/?)([^\s\/<>=]+)((?:\s+[^\s\/<>=]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/y;
const ATTR = /([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

/** Parse XML to its root element: { name, attrs, kids, text }. Throws if it isn't well formed. */
function parseXml(s) {
  const bad = (at) => corrupt(`the table of contents isn't valid XML, near character ${at}`);
  const top = { name: '', attrs: {}, kids: [], text: '' };
  const stack = [top];
  let i = 0;
  const past = (end, from) => {
    const at = s.indexOf(end, from);
    if (at < 0) throw bad(i);
    return at + end.length;
  };
  while (i < s.length) {
    const el = stack[stack.length - 1];
    if (s[i] !== '<') {
      const end = s.indexOf('<', i);
      el.text += unescapeXml(s.slice(i, end < 0 ? s.length : end));
      i = end < 0 ? s.length : end;
    } else if (s.startsWith('<!--', i)) {
      i = past('-->', i + 4);
    } else if (s.startsWith('<![CDATA[', i)) {
      const end = past(']]>', i + 9);
      el.text += s.slice(i + 9, end - 3);
      i = end;
    } else if (s.startsWith('<?', i)) {
      i = past('?>', i + 2);
    } else {
      TAG.lastIndex = i;
      const m = TAG.exec(s); // a <!DOCTYPE isn't matched: xar never writes one
      if (!m) throw bad(i);
      const [, close, name, attrs, empty] = m;
      if (close) {
        if (attrs || empty || stack.length < 2 || el.name !== name) throw bad(i);
        stack.pop();
      } else {
        const kid = { name, attrs: {}, kids: [], text: '' };
        for (const a of attrs.matchAll(ATTR)) kid.attrs[a[1]] = unescapeXml(a[2] ?? a[3]);
        el.kids.push(kid);
        if (!empty) stack.push(kid);
        // A folder is one level of <file>; the rest is a file's own fields.
        if (stack.length > MAX_DEPTH + 8) throw corrupt(`folders more than ${MAX_DEPTH} deep`);
      }
      i = TAG.lastIndex;
    }
  }
  if (stack.length !== 1 || top.kids.length !== 1) throw bad(s.length);
  return top.kids[0];
}

const kid = (el, name) => el?.kids.find((k) => k.name === name);
const text = (el, name) => kid(el, name)?.text.trim() ?? '';

// ---------------------------------------------------------------- the table of contents

function number(el, name) {
  const t = text(el, name);
  const n = Number(t);
  if (!/^\d+$/.test(t) || !Number.isSafeInteger(n)) throw corrupt(`<${name}> isn't a number`);
  return n;
}

/** xar's times are UTC; creation-time is written without the Z. */
function time(s) {
  if (!/^\d{4}-\d\d-\d\dT/.test(s)) return null;
  const d = new Date(/(Z|[+-]\d\d:?\d\d)$/.test(s) ? s : `${s}Z`);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** A checksum element's { algo, hex }, or null: none, or a kind we don't know. */
function sumOf(el) {
  const algo = (el?.attrs.style || '').toLowerCase();
  return algo !== 'crc32' && ALGOS.some((a) => a.id === algo) ? { algo, hex: el.text.trim().toLowerCase() } : null;
}

function nameOf(el) {
  const n = kid(el, 'name');
  if (!n) throw corrupt('a file without a name');
  if (n.attrs.enctype !== 'base64') return n.text;
  // A name XML can't hold (control characters, not UTF-8).
  try {
    return new TextDecoder().decode(Uint8Array.from(atob(n.text.replace(/\s/g, '')), (c) => c.charCodeAt(0)));
  } catch {
    throw corrupt("a file name isn't valid base64");
  }
}

const SPECIAL = { 'character special': 'char device', 'block special': 'block device', fifo: 'fifo', socket: 'socket' };

const ENCODING = {
  'application/octet-stream': 'none', 'application/x-gzip': 'gzip', 'application/x-bzip2': 'bzip2',
  'application/x-lzma': 'lzma', 'application/x-xz': 'xz',
};

/** Every <file> in `el`, folders before what's in them. */
function listFiles(el, heap, prefix, entries, ids) {
  for (const f of el.kids) {
    if (f.name !== 'file') continue;
    const name = prefix + nameOf(f).replace(/^\/+/, '');
    const typeEl = kid(f, 'type');
    const type = typeEl?.text.trim() || 'file';
    const d = kid(f, 'data');
    const entry = {
      name, kind: type, dir: type === 'directory', size: 0, link: null, special: null, data: null,
      mode: parseInt(text(f, 'mode'), 8) || 0,
      mtime: time(text(f, 'mtime')),
    };
    if (type === 'symlink') entry.link = text(f, 'link') || '?';
    // One name of a hard link (link="original") has the data; the others give its id.
    else if (type === 'hardlink' && typeEl.attrs.link !== 'original') entry.linkId = typeEl.attrs.link;
    else if (type === 'file' || type === 'hardlink') {
      entry.kind = 'file';
      if (d) {
        const style = kid(d, 'encoding')?.attrs.style || 'application/octet-stream';
        entry.size = number(d, 'size');
        entry.data = {
          offset: heap + number(d, 'offset'), length: number(d, 'length'), size: entry.size,
          encoding: ENCODING[style] || style,
          // Some package builders on other systems write the second name.
          sum: sumOf(kid(d, 'extracted-checksum') || kid(d, 'unarchived-checksum')),
        };
      }
      entry.data ??= { offset: heap, length: 0, size: 0, encoding: 'none', sum: null }; // xar gives an empty file no <data>
    } else if (!entry.dir) entry.special = SPECIAL[type] || type;
    if (f.attrs.id) ids.set(f.attrs.id, entry);
    entries.push(entry);
    listFiles(f, heap, `${name}/`, entries, ids);
  }
}

/**
 * List a xar Blob: { entries, created (Date or null), checksum (the table of
 * contents' algorithm, checked here, or null), signed, encodings (the
 * compression used, 'none' left out), pkg / xip (a macOS installer package /
 * signed archive), missing (files whose data is past the end of the blob) }.
 *   entries  [{ name, kind, dir, size, mode, mtime, link, special, data }]
 *            `data` ({ offset, length, size, encoding, sum }) is for xarFile.
 * Signatures and certificates aren't checked, and extended attributes aren't read.
 */
export async function readXar(blob) {
  const h = new DataView(await blob.slice(0, HEADER).arrayBuffer());
  if (!isXar(new Uint8Array(h.buffer))) throw new Error('not a xar archive');
  if (h.byteLength < HEADER) throw cutOff();
  const start = h.getUint16(4);
  const version = h.getUint16(6);
  if (version !== 1) throw new Error(`xar version ${version} isn't supported (only version 1 is)`);
  const packed = Number(h.getBigUint64(8));
  const size = Number(h.getBigUint64(16));
  if (start < HEADER) throw corrupt('header size');
  if (size > MAX_TOC) throw new Error(`the table of contents is too big to read (${Math.round(size / 2 ** 20)} MB; the limit is ${MAX_TOC >> 20} MB)`);
  const heap = start + packed;
  if (heap > blob.size) throw cutOff();

  const tocBlob = blob.slice(start, heap);
  const buf = new Uint8Array(size);
  let n = 0;
  const reader = unzlib(tocBlob).getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (n + value.length > size) throw new Error('it unpacks to more than the header says');
      buf.set(value, n);
      n += value.length;
    }
  } catch (e) {
    reader.cancel().catch(() => {});
    throw corrupt(`the table of contents: ${e.message}`);
  }
  if (n !== size) throw corrupt('the table of contents: it unpacks to less than the header says');

  const root = parseXml(new TextDecoder().decode(buf));
  const toc = kid(root, 'toc');
  if (root.name !== 'xar' || !toc) throw corrupt('no table of contents in the XML');

  // Its checksum is in the heap; the XML says where, and which kind by
  // name, so the header's number for it isn't needed.
  const sumEl = kid(toc, 'checksum');
  const algo = sumOf(sumEl)?.algo ?? null;
  if (algo) {
    const at = heap + number(sumEl, 'offset');
    const stored = new Uint8Array(await blob.slice(at, at + number(sumEl, 'size')).arrayBuffer());
    if (toHex(stored) !== (await hashStream(tocBlob.stream(), [algo]))[algo]) throw corrupt("the table of contents doesn't match its checksum");
  }

  const entries = [];
  const ids = new Map();
  listFiles(toc, heap, '', entries, ids);
  for (const e of entries) {
    if (e.linkId === undefined) continue;
    e.link = ids.get(e.linkId)?.name ?? '?';
    e.kind = 'link';
    delete e.linkId;
  }
  const data = entries.filter((e) => e.data).map((e) => e.data);
  const names = new Set(entries.map((e) => e.name));
  return {
    entries,
    created: time(text(toc, 'creation-time')),
    checksum: algo,
    signed: !!(kid(toc, 'signature') || kid(toc, 'x-signature')),
    encodings: [...new Set(data.map((d) => d.encoding))].filter((e) => e !== 'none'),
    pkg: names.has('Distribution') || names.has('PackageInfo'),
    xip: names.has('Content') && names.has('Metadata'),
    missing: data.filter((d) => d.offset + d.length > blob.size).length,
  };
}

// ---------------------------------------------------------------- one file

async function unpacked(blob, { offset, length, encoding }) {
  const part = blob.slice(offset, offset + length);
  switch (encoding) {
    case 'none': return part.stream();
    // Really zlib. Taken as gzip too, in case another tool believed the name.
    case 'gzip': return isGzip(new Uint8Array(await part.slice(0, 3).arrayBuffer())) ? gunzip(part) : unzlib(part);
    case 'bzip2': return (await import('./bzip2.js')).bunzip2(part);
    case 'xz': case 'lzma': return (await import('./xz.js')).unxz(part); // it reads both
    default: throw new Error(`packed with ${encoding}, which isn't supported`);
  }
}

/** One file's data, from an entry's `data`: its size and checksum are checked at the end. */
export function xarFile(blob, data) {
  async function* all() {
    if (data.offset + data.length > blob.size) throw cutOff();
    if (!data.size && !data.length) return;
    const h = data.sum && hasher(data.sum.algo);
    const reader = (await unpacked(blob, data)).getReader();
    let n = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        n += value.length;
        if (n > data.size) throw corrupt('a file unpacks to more than its size');
        h?.update(value);
        yield value;
      }
    } finally {
      reader.cancel().catch(() => {});
    }
    if (n !== data.size) throw corrupt('a file unpacks to less than its size');
    if (h && toHex(h.digest()) !== data.sum.hex) {
      throw new Error(`${ALGOS.find((a) => a.id === data.sum.algo).label} check failed: the data is corrupt`);
    }
  }
  return toStream(all());
}
