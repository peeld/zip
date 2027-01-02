// PDFs made of the pages of others: joined, split, reordered, turned (the pdfpages command). No DOM.
//
//   const info = await pdfInfo(blob, { password });       // { pages, encrypted, signed, attachments }
//   const plan = pagePlan([info.pages, …], { pages: '6-9,1-5', split: 0 });  // { picked, parts, error }
//   const made = unpackPdfs(await writePages({ files: [{ blob, password }], parts: plan.parts, turn: 90 }));
//
// Nothing is drawn or recompressed: a page's objects (contents, fonts, images) are copied
// as they're stored, with new numbers. What belongs to the whole document has to be put together again
// for the pages that are left: links and bookmarks that point at a page, form fields, layers.
// See docs/ref/formats.md, "Copying PDF pages".
import { openPdf, Lexer, Name, Ref, Op, Stream, nameOf } from './pdfread.js';
import { hasher } from './hash.js';

const MAX_PARTS = 1000;    // files from one split
const MAX_PICKED = 100_000;
const MAX_DEPTH = 100;
const PACK = 100;          // objects in an object stream
const LETTER = [0, 0, 612, 792];

const latin1 = (b) => { let s = ''; for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192)); return s; };
const ascii = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0));
const isMap = (v) => v instanceof Map;

// ------------------------------------------------------------------ what to make

/** The pages `text` names, from 0: '1-3,7', '9-6' (backwards), '5-' (to the end), 'last', 'odd', 'even', '' (all). Throws what's wrong with it. */
export function pageList(text, count) {
  const out = [];
  const words = String(text ?? '').toLowerCase().split(/[\s,]+/).filter(Boolean);
  if (!words.length) words.push('1-');
  for (const w of words) {
    const m = /^(\d+|last)(?:(-)(\d+|last)?)?$/.exec(w);
    let from = 1, to = count, step = 1;
    if (w === 'odd' || w === 'even') { from = w === 'odd' ? 1 : 2; step = 2; }
    else if (!m) throw new Error(`'${w}' isn't a page or a range: 3, 1-4, 9-6, 5-, last, odd or even`);
    else {
      const n = (x) => (x === 'last' ? count : Number(x));
      from = n(m[1]);
      to = m[3] ? n(m[3]) : m[2] ? count : from;
      const past = [from, to].find((x) => x < 1 || x > count);
      if (past != null) throw new Error(past < 1 ? 'pages count from 1' : `there is no page ${past}: the last is ${count}`);
      if (to < from) step = -1;
    }
    for (let p = from; step > 0 ? p <= to : p >= to; p += step) {
      if (out.length >= MAX_PICKED) throw new Error(`more than ${MAX_PICKED} pages`);
      out.push(p - 1);
    }
  }
  if (!out.length) throw new Error('no pages are left');
  return out;
}

/**
 * What to write, for files with `counts` pages each, numbered on from one to the next: { picked (page numbers
 * from 0), parts (the files to make, each a list of [file, page]) } or { error }. `split`: pages in each file made, 0 for one file.
 */
export function pagePlan(counts, { pages = '', split = 0 } = {}) {
  const all = counts.flatMap((n, file) => Array.from({ length: n }, (_, page) => [file, page]));
  let picked;
  try { picked = pageList(pages, all.length); } catch (e) { return { error: e.message }; }
  const each = split || picked.length;
  const n = Math.ceil(picked.length / each);
  if (n > MAX_PARTS) return { error: `that would make ${n} files: ${MAX_PARTS} is the most (-s)` };
  return { picked, parts: Array.from({ length: n }, (_, i) => picked.slice(i * each, (i + 1) * each).map((p) => all[p])) };
}

/** What the panel says about a PDF. `pages` is counted, as the number a PDF gives can be wrong. */
export async function pdfInfo(blob, { password } = {}) {
  const doc = await openPdf(blob, { password });
  let pages = 0;
  for await (const _ of doc.pages()) pages++;
  const root = await doc.top('Root');
  const form = await doc.get(root.get('AcroForm')), names = await doc.get(root.get('Names'));
  return {
    pages,
    encrypted: doc.encrypted,
    signed: isMap(form) && (await doc.get(form.get('SigFlags')) & 1) === 1,
    attachments: isMap(names) && isMap(await doc.get(names.get('EmbeddedFiles'))),
  };
}

// ------------------------------------------------------------------ writing

const number = (n) => {
  if (!Number.isFinite(n)) return '0';
  if (Number.isInteger(n)) return Math.abs(n) < 1e21 ? String(n || 0) : '0';
  return n.toFixed(10).replace(/\.?0+$/, '').replace(/^-0$/, '0');
};
const nameText = (s) => `/${s.replace(/[^!-~]|[#()<>[\]{}/%]/g, (c) => `#${c.charCodeAt(0).toString(16).padStart(2, '0')}`)}`;

/** A value as PDF text, a character a byte. */
function write(v) {
  if (typeof v === 'number') return number(v);
  if (v instanceof Name) return nameText(v.name);
  if (v instanceof Ref) return `${v.num} 0 R`;
  if (v instanceof Uint8Array) return `(${latin1(v).replace(/[\\()]/g, '\\$&').replace(/\r/g, '\\r')})`;
  if (Array.isArray(v)) return `[${v.map(write).join(' ')}]`;
  if (isMap(v)) return `<<${[...v].map(([k, x]) => `${nameText(k)} ${write(x)}`).join('')}>>`;
  return typeof v === 'boolean' ? String(v) : 'null';
}

async function deflate(bytes) {
  const out = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate'));
  return new Blob([await new Response(out).arrayBuffer()]);
}

/** The objects of a new PDF. Only streams are written on their own: the rest goes into object streams (PDF 1.5), which are compressed. */
class Writer {
  constructor() { this.objects = [null]; }

  reserve() { return new Ref(this.objects.push(null) - 1, 0); }
  set(ref, value, data = null) { this.objects[ref.num] = { value, data }; }
  add(value) { const ref = this.reserve(); this.set(ref, value); return ref; }

  async blob(version, trailer) {
    // The second line's high bytes tell a mail program or FTP that this isn't text.
    const parts = [ascii(`%PDF-${version}\n%\xe2\xe3\xcf\xd3\n`)];
    let at = parts[0].length;
    const places = []; // of each object: [1, position, 0], or [2, the object stream, its place in it]
    const put = (p) => { parts.push(p); at += p.size ?? p.length; };
    const stream = (num, dict, data) => {
      places[num] = [1, at, 0];
      dict.set('Length', data.size ?? data.length);
      put(ascii(`${num} 0 obj\n${write(dict)}\nstream\n`));
      put(data);
      put(ascii('\nendstream\nendobj\n'));
    };
    const small = [];
    let next = this.objects.length;
    for (const [num, o] of this.objects.entries()) {
      if (o?.data) stream(num, o.value, o.data);
      else if (o) small.push([num, write(o.value)]);
    }
    for (let i = 0; i < small.length; i += PACK) {
      const some = small.slice(i, i + PACK), pack = next++;
      let head = '', body = '';
      for (const [k, [num, text]] of some.entries()) {
        places[num] = [2, pack, k];
        head += `${num} ${body.length} `;
        body += `${text}\n`;
      }
      stream(pack, new Map([['Type', new Name('ObjStm')], ['N', some.length], ['First', head.length], ['Filter', new Name('FlateDecode')]]), await deflate(ascii(head + body)));
    }
    const start = at, size = next + 1;
    places[next] = [1, at, 0];
    const table = new Uint8Array(size * 8), view = new DataView(table.buffer);
    for (let i = 0; i < size; i++) {
      const [kind, a, b] = places[i] || [0, 0, 0];
      table[i * 8] = kind;
      table[i * 8 + 1] = Math.floor(a / 2 ** 32);
      view.setUint32(i * 8 + 2, a);
      view.setUint16(i * 8 + 6, b);
    }
    const md5 = hasher('md5');
    md5.update(table);
    const id = md5.digest();
    stream(next, new Map([['Type', new Name('XRef')], ['Size', size], ['W', [1, 5, 2]], ...trailer, ['ID', [id, id]], ['Filter', new Name('FlateDecode')]]), await deflate(table));
    put(ascii(`startxref\n${start}\n%%EOF\n`));
    return new Blob(parts, { type: 'application/pdf' });
  }
}

// ------------------------------------------------------------------ a PDF to copy from

/** An open PDF with what its pages share: where named destinations go, and its bookmarks. */
class Source {
  constructor(doc) { this.doc = doc; this.pages = []; this.pageOf = new Map(); }

  static async open({ blob, password }) {
    const s = new Source(await openPdf(blob, { password }));
    for await (const p of s.doc.pages()) {
      if (p.num != null) s.pageOf.set(p.num, s.pages.length);
      s.pages.push(p);
    }
    s.root = await s.doc.top('Root');
    return s;
  }

  async map(v) { const m = await this.doc.get(v); return isMap(m) ? m : null; }
  async list(v) { const a = await this.doc.get(v); return Array.isArray(a) ? a : []; }

  /** The names links use for places: text -> destination. */
  async names() {
    if (this.named) return this.named;
    this.named = new Map();
    for (const [k, v] of await this.map(this.root.get('Dests')) || []) this.named.set(k, v);
    const seen = new Set();
    const walk = async (v, depth) => {
      const node = await this.map(v);
      if (!node || seen.has(node) || depth > MAX_DEPTH) return;
      seen.add(node);
      const pairs = await this.list(node.get('Names'));
      for (let i = 0; i + 1 < pairs.length; i += 2) {
        const key = await this.doc.get(pairs[i]);
        if (key instanceof Uint8Array) this.named.set(latin1(key), pairs[i + 1]);
      }
      for (const k of await this.list(node.get('Kids'))) await walk(k, depth + 1);
    };
    await walk((await this.map(this.root.get('Names')))?.get('Dests'), 0);
    return this.named;
  }

  /** Where a destination goes: { page, view (the rest of it) }, or null if that's nowhere in this file. */
  async place(dest) {
    let d = await this.doc.get(dest);
    if (d instanceof Name || d instanceof Uint8Array) d = await this.doc.get((await this.names()).get(d instanceof Name ? d.name : latin1(d)));
    if (isMap(d)) d = await this.doc.get(d.get('D'));
    if (!Array.isArray(d)) return null;
    const page = d[0] instanceof Ref ? this.pageOf.get(d[0].num) : d[0]; // a number is wrong here, but is used
    return Number.isInteger(page) && this.pages[page] ? { page, view: d.slice(1) } : null;
  }

  /** Where a link or a bookmark goes in this file: as place() says; undefined if it does something else. */
  async target(dict) {
    if (dict.has('Dest')) return this.place(dict.get('Dest'));
    const a = await this.map(dict.get('A'));
    return a && nameOf(await this.doc.get(a.get('S'))) === 'GoTo' ? this.place(a.get('D')) : undefined;
  }

  /** The bookmarks: [{ dict, to, kids }]. */
  async bookmarks() {
    if (this.marks) return this.marks;
    const seen = new Set();
    const level = async (first, depth) => {
      const out = [];
      for (let v = first; v && depth < MAX_DEPTH;) {
        const dict = await this.map(v);
        if (!dict || seen.has(dict)) break;
        seen.add(dict);
        out.push({ dict, to: await this.target(dict) || null, kids: await level(dict.get('First'), depth + 1) });
        v = dict.get('Next');
      }
      return out;
    };
    return (this.marks = await level((await this.map(this.root.get('Outlines')))?.get('First'), 0));
  }

  /** The names of a page's fonts and images its contents use, or null when that can't be told for certain. */
  async used(page, resources) {
    const { get } = this.doc;
    const contents = await get(page.dict.get('Contents'));
    const names = new Set();
    const bytes = [];
    for (const c of Array.isArray(contents) ? contents : [contents]) {
      const s = await get(c);
      if (!(s instanceof Stream)) continue;
      const d = await this.doc.data(s);
      if (!d.clean || d.rest?.length) return null;
      bytes.push(d.bytes, ascii('\n'));
    }
    const all = new Uint8Array(await new Blob(bytes).arrayBuffer());
    const lex = new Lexer(all, 0, false);
    for (;;) {
      const v = lex.value();
      if (v instanceof Name) names.add(v.name);
      else if (v instanceof Op) {
        if (v.op === 'BI') return null; // an inline image: its data could be read as anything
        if (v.op === '' && lex.pos >= all.length) break;
      }
    }
    // An old form or Type 3 font without resources uses the page's.
    for (const [kind, type] of [['XObject', 'Form'], ['Font', 'Type3']]) {
      const dict = await this.map(resources.get(kind));
      for (const n of names) {
        const v = await get(dict?.get(n)), d = v instanceof Stream ? v.dict : v;
        if (isMap(d) && nameOf(await get(d.get('Subtype'))) === type && !await this.map(d.get('Resources'))) return null;
      }
    }
    return names;
  }

  /** A page's resources without the fonts and images it doesn't use: some programs give every page the whole file's. */
  async trimmed(page) {
    const res = await this.map(page.resources);
    if (!res) return page.resources;
    const kinds = [];
    for (const k of ['XObject', 'Font']) { const d = await this.map(res.get(k)); if (d?.size > 1) kinds.push([k, d]); }
    const names = kinds.length ? await this.used(page, res) : null;
    if (!names) return page.resources;
    const out = new Map(res);
    for (const [k, d] of kinds) out.set(k, new Map([...d].filter(([n]) => names.has(n))));
    return out;
  }
}

// ------------------------------------------------------------------ copying

// A page's: where it was, threads of text through the document, its place in the tagging.
const NOT_PAGE = new Set(['Parent', 'B', 'StructParents', 'Annots', 'Resources', 'MediaBox', 'CropBox', 'Rotate', 'Type']);
const NOT_COPIED = new Set(['StructParent', 'StructParents', 'SD']); // the tagging is left out
const OUTSIDE = new Set(['Pages', 'Catalog', 'StructTreeRoot', 'StructElem', 'ObjStm', 'XRef']);

/** Copies what some pages of one file need into one new PDF. */
class Copier {
  constructor(source, out) {
    Object.assign(this, { source, out, doc: source.doc });
    this.copied = new Map();  // object number -> Ref in the new file
    this.queue = [];
    this.pageRefs = new Map(); // page -> Ref of its (first) copy
    this.fields = new Set();  // the form fields that are kept, by object number
    this.changes = new Map(); // object number -> entries to put in place of its own
  }

  /** The new Ref for an object, which is copied later; null for one that stays behind. */
  async ref(r) {
    const page = this.source.pageOf.get(r.num);
    if (page != null) return this.pageRefs.get(page) || null;
    if (this.copied.has(r.num)) return this.copied.get(r.num);
    const v = await this.doc.get(r);
    const d = v instanceof Stream ? v.dict : v;
    const left = v == null || (isMap(d) && OUTSIDE.has(nameOf(d.get('Type'))));
    const to = left ? null : this.out.reserve();
    this.copied.set(r.num, to);
    if (to) this.queue.push([r.num, v, to]);
    return to;
  }

  async drain() {
    while (this.queue.length) {
      const [num, v, to] = this.queue.pop();
      if (v instanceof Stream) await this.stream(v, to);
      else this.out.set(to, await this.value(v, num));
    }
  }

  async stream(s, to) {
    const dict = await this.dict(s.dict, -1);
    dict.delete('Length');
    const kinds = await this.doc.filters(s.dict);
    if (kinds.some((f) => f.name === 'Crypt')) { // "not encrypted", in an encrypted file
      const names = await this.source.list(s.dict.get('Filter')), parms = await this.source.list(s.dict.get('DecodeParms'));
      const keep = kinds.map((f, i) => (f.name === 'Crypt' ? -1 : i)).filter((i) => i >= 0);
      dict.delete('DecodeParms');
      dict.delete('Filter');
      if (keep.length) {
        dict.set('Filter', await this.value(keep.map((i) => names[i])));
        if (parms.length) dict.set('DecodeParms', await this.value(keep.map((i) => parms[i] ?? null)));
      }
    }
    this.out.set(to, dict, await this.doc.raw(s));
  }

  async value(v, num = -1) {
    if (v instanceof Ref) return this.ref(v);
    if (Array.isArray(v)) { const out = []; for (const x of v) out.push(await this.value(x)); return out; }
    return isMap(v) ? this.dict(v, num) : v;
  }

  /** A dictionary's copy; null for a jump to a page that isn't there. */
  async dict(d, num) {
    const out = new Map();
    const jump = d.has('Dest') || nameOf(d.get('S')) === 'GoTo';
    const key = d.has('Dest') ? 'Dest' : 'D';
    for (const [k, v] of [...d, ...this.changes.get(num) || []]) {
      if (NOT_COPIED.has(k) || (jump && k === key)) continue;
      let x = v;
      if (k === 'Kids' && this.fields.has(num)) x = (await this.source.list(v)).filter((r) => r instanceof Ref && this.fields.has(r.num));
      x = await this.value(x);
      if (x != null) out.set(k, x);
      else out.delete(k); // a change can take one out
    }
    if (jump) {
      const to = await this.dest(await this.source.place(d.get(key)));
      if (to) out.set(key, to);
      else if (key === 'D') return null;
    }
    return out;
  }

  /** place()'s answer as a destination in the new file, or null. Names become plain places, as two files can use the same one. */
  async dest(place) {
    const page = place && this.pageRefs.get(place.page);
    return page ? [page, ...await this.value(place.view)] : null;
  }

  async page(index, to, tree, turn, trim) {
    const page = this.source.pages[index];
    const { inherited } = page;
    const out = new Map([['Type', new Name('Page')], ['Parent', tree]]);
    const box = await this.source.list(inherited.get('MediaBox'));
    out.set('MediaBox', box.length === 4 ? await this.value(box) : LETTER);
    if (inherited.has('CropBox')) { const v = await this.value(inherited.get('CropBox')); if (v) out.set('CropBox', v); }
    out.set('Resources', await this.value(trim ? await this.source.trimmed(page) : page.resources) ?? new Map());
    const was = await this.doc.get(inherited.get('Rotate'));
    const rotate = (((Number.isFinite(was) ? Math.round(was / 90) * 90 : 0) + turn) % 360 + 360) % 360;
    if (rotate) out.set('Rotate', rotate);
    for (const [k, v] of page.dict) {
      if (NOT_PAGE.has(k) || (k === 'Thumb' && turn)) continue;
      const x = await this.value(v);
      if (x != null) out.set(k, x);
    }
    const notes = [];
    for (const a of await this.source.list(page.dict.get('Annots'))) {
      const d = await this.source.map(a);
      if (!d) continue;
      if (nameOf(await this.doc.get(d.get('Subtype'))) === 'Link') { // one to a page that's left out goes too
        const at = await this.source.target(d);
        if (at !== undefined && !(at && this.pageRefs.has(at.page))) continue;
      }
      const x = await this.value(a);
      if (x != null) notes.push(x);
    }
    if (notes.length) out.set('Annots', notes);
    this.out.set(to, out);
  }

  /** Find the form fields on the kept pages, before anything is copied: [[object number, dictionary]] of the top ones. */
  async form(pages) {
    this.acro = await this.source.map(this.source.root.get('AcroForm'));
    const tops = new Map();
    if (!this.acro) return tops;
    for (const index of pages) {
      for (const a of await this.source.list(this.source.pages[index].dict.get('Annots'))) {
        let d = await this.source.map(a), ref = a;
        if (!d || !(a instanceof Ref) || nameOf(await this.doc.get(d.get('Subtype'))) !== 'Widget') continue;
        for (let i = 0; i < MAX_DEPTH; i++) {
          this.fields.add(ref.num);
          if (nameOf(await this.doc.get(d.get('FT'))) === 'Sig') this.changes.set(ref.num, new Map([['V', null], ['Lock', null], ['SV', null]])); // it signed the whole file
          const up = d.get('Parent'), above = up instanceof Ref && !this.fields.has(up.num) ? await this.source.map(up) : null;
          if (!above) { if (!(up instanceof Ref)) tops.set(ref.num, d); break; }
          [ref, d] = [up, above];
        }
      }
    }
    return tops;
  }
}

/** One new PDF: `part` is its pages, [[file, page], …]. */
async function writePart(sources, part, turn, onPage) {
  const out = new Writer();
  const catalog = out.reserve(), tree = out.reserve();
  const copiers = new Map(); // file -> Copier, in the order they come
  const kids = part.map(([file, page]) => {
    if (!copiers.has(file)) copiers.set(file, new Copier(sources[file], out));
    const { pageRefs } = copiers.get(file);
    const ref = out.reserve();
    if (!pageRefs.has(page)) pageRefs.set(page, ref);
    return ref;
  });
  const all = [...copiers.values()];

  const fields = [], taken = new Set(); // form fields; two files can use the same name for theirs
  for (const c of all) {
    const tops = await c.form(c.pageRefs.keys());
    const names = new Set();
    for (const [num, d] of tops) {
      const more = new Map(c.changes.get(num));
      for (const k of ['DA', 'Q']) if (!d.has(k) && c.acro.has(k)) more.set(k, c.acro.get(k));
      const title = await c.doc.get(d.get('T'));
      if (title instanceof Uint8Array) {
        const name = latin1(title), wide = name.startsWith('\xfe\xff');
        const more2 = (n) => `${name}${wide ? [...`-${n}`].map((x) => `\0${x}`).join('') : `-${n}`}`;
        let now = name;
        for (let n = 2; taken.has(now); n++) now = more2(n);
        if (now !== name) more.set('T', ascii(now));
        names.add(now);
      }
      c.changes.set(num, more);
    }
    for (const n of names) taken.add(n);
    c.tops = [...tops.keys()];
  }

  for (const [i, [file, page]] of part.entries()) {
    const c = copiers.get(file);
    await c.page(page, kids[i], tree, turn, c.pageRefs.size < c.source.pages.length);
    await c.drain();
    onPage(1);
  }

  const root = new Map([['Type', new Name('Catalog')], ['Pages', tree]]);
  out.set(tree, new Map([['Type', new Name('Pages')], ['Count', kids.length], ['Kids', kids]]));

  // Bookmarks: one file's after another's, those whose page is here or that have one below them that is.
  const marks = async (c, items, parent) => {
    const made = [];
    for (const { dict, to, kids: below } of items) {
      const ref = out.reserve();
      const under = await marks(c, below, ref);
      const dest = await c.dest(to);
      if (!dest && !under.length) { out.set(ref, null); continue; }
      const d = new Map([['Title', await c.doc.get(dict.get('Title')) ?? new Uint8Array(0)], ['Parent', parent]]);
      for (const k of ['C', 'F']) { const v = await c.value(dict.get(k)); if (v != null) d.set(k, v); }
      if (dest) d.set('Dest', dest);
      const open = await c.doc.get(dict.get('Count')) > 0;
      link(d, under, open);
      made.push({ ref, d, shown: 1 + (open ? count(under) : 0) });
    }
    return made;
  };
  const count = (items) => items.reduce((n, m) => n + m.shown, 0);
  const link = (d, items, open) => {
    if (!items.length) return;
    d.set('First', items[0].ref).set('Last', items.at(-1).ref).set('Count', open ? count(items) : -count(items));
    for (const [i, m] of items.entries()) {
      if (i) m.d.set('Prev', items[i - 1].ref);
      if (items[i + 1]) m.d.set('Next', items[i + 1].ref);
      out.set(m.ref, m.d);
    }
  };
  const outlines = out.reserve(), top = [];
  for (const c of all) top.push(...await marks(c, await c.source.bookmarks(), outlines));
  if (top.length) {
    const d = new Map([['Type', new Name('Outlines')]]);
    link(d, top, true);
    out.set(outlines, d);
    root.set('Outlines', outlines);
  }

  // The form: its fields, and the fonts they're typed in.
  const form = new Map(), fonts = new Map(), order = [];
  let look = null;
  for (const c of all) {
    for (const num of c.tops) { const r = await c.ref(new Ref(num, 0)); if (r) fields.push(r); }
    if (!c.tops.length) continue;
    const dr = await c.source.map(c.acro.get('DR'));
    if (dr) {
      for (const [k, v] of await c.source.map(dr.get('Font')) || []) if (!fonts.has(k)) { const f = await c.value(v); if (f != null) fonts.set(k, f); }
      look ??= await c.value(new Map([...dr].filter(([k]) => k !== 'Font')));
    }
    if (await c.doc.get(c.acro.get('NeedAppearances')) === true) form.set('NeedAppearances', true);
    for (const r of await c.source.list(c.acro.get('CO'))) if (r instanceof Ref && c.fields.has(r.num)) order.push(await c.ref(r));
  }
  if (fields.length) {
    form.set('Fields', fields);
    if (look || fonts.size) form.set('DR', new Map([...look || [], ['Font', fonts]]));
    if (order.length) form.set('CO', order);
    root.set('AcroForm', form);
  }
  for (const c of all) await c.drain();

  // Layers: without this, the hidden ones would show.
  const layers = { OCGs: [], OFF: [], Order: [], AS: [], Locked: [], RBGroups: [] };
  for (const c of all) {
    const oc = await c.source.map(c.source.root.get('OCProperties'));
    if (!oc) continue;
    const mine = (await c.source.list(oc.get('OCGs'))).filter((r) => r instanceof Ref && c.copied.get(r.num));
    if (!mine.length) continue;
    const nums = new Set(mine.map((r) => r.num));
    /** The layers in a list that are kept, lists in it too; a list's own first text is its heading. */
    const only = async (v, depth = 0) => {
      const list = [];
      for (const x of await c.source.list(v)) {
        if (x instanceof Ref && nums.has(x.num)) { list.push(c.copied.get(x.num)); continue; }
        const inner = depth < MAX_DEPTH ? await c.doc.get(x) : null;
        if (Array.isArray(inner)) { const l = await only(inner, depth + 1); if (l.some((y) => !(y instanceof Uint8Array))) list.push(l); }
        else if (inner instanceof Uint8Array) list.push(inner);
      }
      return list;
    };
    const d = await c.source.map(oc.get('D')) || new Map();
    layers.OCGs.push(...await only(mine));
    if (nameOf(await c.doc.get(d.get('BaseState'))) === 'OFF') {
      const on = new Set((await c.source.list(d.get('ON'))).map((r) => r?.num));
      layers.OFF.push(...await only(mine.filter((r) => !on.has(r.num))));
    } else layers.OFF.push(...await only(d.get('OFF')));
    for (const k of ['Order', 'Locked', 'RBGroups']) layers[k].push(...await only(d.get(k)));
    for (const x of await c.source.list(d.get('AS'))) {
      const use = await c.source.map(x);
      const some = use ? await only(use.get('OCGs')) : [];
      if (some.length) layers.AS.push(new Map([['Event', await c.value(use.get('Event'))], ['Category', await c.value(use.get('Category'))], ['OCGs', some]]));
    }
  }
  if (layers.OCGs.length) {
    const { OCGs, ...rest } = layers;
    root.set('OCProperties', new Map([['OCGs', OCGs], ['D', new Map(Object.entries(rest).filter(([, v]) => v.length))]]));
  }

  // From one file, what it says about itself is still true.
  const trailer = new Map([['Root', catalog]]);
  if (all.length === 1) {
    const [c] = all;
    for (const k of ['Lang', 'OutputIntents', 'ViewerPreferences', 'PageLayout']) { const v = await c.value(c.source.root.get(k)); if (v != null) root.set(k, v); }
    const info = new Map();
    const was = await c.doc.top('Info');
    for (const k of ['Title', 'Author', 'Subject', 'Keywords', 'Creator', 'Producer', 'CreationDate', 'ModDate']) {
      const v = await c.doc.get(was.get(k));
      if (v instanceof Uint8Array) info.set(k, v);
    }
    if (info.size) trailer.set('Info', out.add(info));
  }
  for (const c of all) await c.drain();
  out.set(catalog, root);
  const version = all.map((c) => c.doc.version).filter((v) => /^\d/.test(v)).concat('1.5').sort().at(-1);
  return out.blob(version, trailer);
}

/**
 * The PDFs a plan makes: `files` [{ blob, password }], `parts` from pagePlan, `turn` in degrees clockwise. They come as one Blob, for
 * the worker to hand over (unpackPdfs takes it apart): how many, the size of each, then each. onPage(1) after each page.
 */
export async function writePages({ files, parts, turn = 0 }, onPage = () => {}) {
  const sources = [];
  for (const [i, f] of files.entries()) if (parts.some((p) => p.some(([file]) => file === i))) sources[i] = await Source.open(f);
  const made = [];
  for (const p of parts) made.push(await writePart(sources, p, turn, onPage));
  return new Blob([Float64Array.of(made.length, ...made.map((m) => m.size)), ...made]);
}

export async function unpackPdfs(blob) {
  const numbers = async (from, n) => new Float64Array(await blob.slice(from * 8, (from + n) * 8).arrayBuffer());
  const [n] = await numbers(0, 1);
  let at = (n + 1) * 8;
  return [...await numbers(1, n)].map((size) => blob.slice(at, at += size, 'application/pdf'));
}
