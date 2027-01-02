// Local file input/output shared by all ops: picking, dropping, saving,
// and writing into a folder. Nothing here touches the network.

import { el, isAbort } from './ui.js';
import { streamToBlob } from './streams.js';

// ---------------------------------------------------------------- input
// Files are passed around as { path, file }: `path` is relative to whatever
// the user picked ("photos/2024/a.jpg"), `file` is the File object.

/** Open the browser's file chooser. Resolves to [] if cancelled. */
export function chooseFiles({ multiple = false, folder = false, accept = '' } = {}) {
  return new Promise((resolve) => {
    const input = el('input', { type: 'file', multiple, accept, hidden: true });
    if (folder) input.webkitdirectory = true;
    const finish = (files) => { input.remove(); resolve(files); };
    input.onchange = () => finish([...input.files].map((file) => ({ path: file.webkitRelativePath || file.name, file })));
    input.oncancel = () => finish([]);
    document.body.append(input); // Safari needs it in the document
    input.click();
  });
}

/** Files from a drag-and-drop, walking into dropped folders. */
export async function filesFromDrop(dt) {
  // Entries must be grabbed synchronously, before any await.
  const roots = [...dt.items].map((i) => i.webkitGetAsEntry && i.webkitGetAsEntry()).filter(Boolean);
  if (!roots.length) return [...dt.files].map((file) => ({ path: file.name, file }));

  const out = [];
  async function walk(entry, prefix) {
    if (entry.isFile) {
      const file = await new Promise((res, rej) => entry.file(res, rej));
      out.push({ path: prefix + entry.name, file });
    } else if (entry.isDirectory) {
      const reader = entry.createReader();
      for (;;) {
        const batch = await new Promise((res, rej) => reader.readEntries(res, rej));
        if (!batch.length) break;
        for (const child of batch) await walk(child, `${prefix}${entry.name}/`);
      }
    }
  }
  for (const r of roots) await walk(r, '');
  return out;
}

const two = (n) => String(n).padStart(2, '0');
const upTo99 = (start) => Array.from({ length: 99 }, (_, i) => `${start}${two(i + 1)}`).join();
/** What the chooser adds for an op that reads split files, by its `input.split`: .001 to .099, .r00 to .r99, or .z01 to .z99 (and .001: 7-Zip cuts a zip that way). */
export const PART_NAMES = {
  numbers: upTo99('.0'),
  zip: `${upTo99('.z')},${upTo99('.0')}`,
  rar: Array.from({ length: 100 }, (_, i) => `.r${two(i)}`).join(),
};

/**
 * What a part's name says: { path (of the whole), n (its number, from 1), style, ext (n -> the end of that part's name) }, or null.
 * Besides a.7z.001: RAR's a.part1.rar (or .part01.rar), and its older a.rar, a.r00, …, a.r99, a.s00.
 * Any a.rar may be the first of an old set: splitSet looks for the others. And zip's a.z01, a.z02, …, with a.zip
 * the last: that one is number 0, as its name doesn't say how many come before it.
 */
function partOf(path) {
  let m = /^(.+\.[^./]+)\.(\d{3,})$/.exec(path);
  if (m) return Number(m[2]) ? { path: m[1], n: Number(m[2]), style: 'numbers', ext: (n) => `.${String(n).padStart(3, '0')}` } : null;
  m = /^(.*[^/])\.part(\d+)\.(?:rar|exe)$/i.exec(path); // the first may be a self-extracting .exe
  if (m) return Number(m[2]) ? { path: `${m[1]}.rar`, n: Number(m[2]), style: 'rar', ext: (n) => `.part${String(n).padStart(m[2].length, '0')}.rar` } : null;
  m = /^(.*[^/])\.(?:zip|z(\d{2,}))$/i.exec(path);
  if (m) return m[2] && !Number(m[2]) ? null : { path: `${m[1]}.zip`, n: Number(m[2] || 0), style: 'zip', ext: (n) => (n ? `.z${two(n)}` : '.zip') };
  m = /^(.*[^/])\.(?:rar|([r-v])(\d\d))$/i.exec(path);
  if (!m) return null;
  const r = 'r'.charCodeAt(0), n = m[2] ? (m[2].toLowerCase().charCodeAt(0) - r) * 100 + Number(m[3]) + 2 : 1;
  return { path: `${m[1]}.rar`, n, style: 'oldrar', ext: (k) => (k === 1 ? '.rar' : `.${String.fromCharCode(r + Math.floor((k - 2) / 100))}${two((k - 2) % 100)}`) };
}

/**
 * A file cut into numbered parts (`a.7z.001`, `a.7z.002`, … as 7-Zip does), or a RAR or zip set (partOf): if `files` are all
 * parts of the same one, { path ('a.7z', with its folder), parts (entries, in order), style ('numbers', 'rar', 'oldrar', 'zip'),
 * missing (numbers with no part, up to the last one there is), ext (number -> '.002'), byNumber }, else null. Its other parts are
 * taken from `all`, the whole list. Whether the last one is there, nobody can tell, but for a zip: its .zip says how many there are.
 */
export function splitSet(files, all = files) {
  const found = files.map((f) => partOf(f.path)), [first] = found;
  const same = (p) => p?.path === first.path && p.style === first.style;
  if (!first || !found.every(same)) return null;
  const byNumber = new Map();
  for (const f of [...all, ...files]) {
    const p = partOf(f.path);
    if (same(p)) byNumber.set(p.n, f);
  }
  const last = first.style === 'zip' ? byNumber.get(0) : null;
  if (byNumber.size === 1 && (last || (first.style === 'oldrar' && byNumber.has(1)))) return null; // only a .zip or a .rar
  const numbers = [...byNumber.keys()].filter(Boolean).sort((a, b) => a - b), missing = [];
  for (let n = 1, i = 0; i < numbers.length && missing.length < 100; n++) {
    if (numbers[i] === n) i++; else missing.push(n);
  }
  if (first.style === 'zip' && !last) missing.push(0);
  const parts = numbers.map((n) => byNumber.get(n));
  return { path: first.path, parts: last ? [...parts, last] : parts, style: first.style, missing, ext: first.ext, byNumber };
}

/** Make an element accept drops. `handler` gets the DataTransfer. */
export function dropZone(zone, handler) {
  zone.addEventListener('dragover', (e) => { e.preventDefault(); zone.classList.add('over'); });
  zone.addEventListener('dragleave', () => zone.classList.remove('over'));
  zone.addEventListener('drop', (e) => {
    e.preventDefault();
    zone.classList.remove('over');
    handler(e.dataTransfer);
  });
}

/**
 * Does `input` (an op's registry `input`: { accept, sniff, multiple, folders }) take these files?
 * accept uses the same syntax as <input accept>: ".zip,application/zip,image/*". Empty = anything.
 * `types` (optional, one per file) is each file's content type from sniffFile ('zip', 'tar.gz', …)
 * or null. When an op has `sniff` and a file's type is known, the type decides; `accept`
 * (the name) is only the fallback for content no magic number identifies.
 * `except`: extensions it never takes, whatever the type.
 * `running`: the op is the one running, so its `input.running` types count too.
 */
export function acceptsFiles(input, files, types = [], running = false) {
  if (!input || !files.length) return false;
  if (files.length > 1 && !input.multiple) return false;
  const except = (input.except || '').split(',').filter(Boolean);
  if (files.some(({ file }) => except.some((ext) => file.name.toLowerCase().endsWith(ext)))) return false;
  const tokens = (input.accept || '').split(',').map((t) => t.trim().toLowerCase()).filter(Boolean);
  return files.every(({ file }, i) => {
    if (input.sniff && types[i]) return input.sniff.includes(types[i]) || (running && !!input.running?.includes(types[i]));
    return !tokens.length || tokens.some((t) =>
      t.startsWith('.') ? file.name.toLowerCase().endsWith(t)
        : t.endsWith('/*') ? (file.type || '').startsWith(t.slice(0, -1))
          : file.type === t);
  });
}

/** Which op gets dropped files (with none running the shell asks: opsFor): the running one if it takes them, else the first in the registry that does. */
export function pickOp(ops, files, currentId, types = []) {
  const cur = ops.find((o) => o.id === currentId);
  if (cur && acceptsFiles(cur.input, files, types, true)) return cur;
  return ops.find((o) => acceptsFiles(o.input, files, types)) || null;
}

/** An op that takes any file (no `accept`, no `sniff`): zip, gzip, hash, … */
export const takesAnything = (input) => !input.accept && !input.sniff;

/**
 * Which op reads these files (the `open` command): the first in the registry
 * that takes them, by content or by name, leaving out the ops that take any
 * file. Unlike pickOp, the running op doesn't count, and an op that only
 * takes files while it's running (convert) does. Null if none reads them.
 */
export function openerFor(ops, files, types = []) {
  return ops.find((o) => o.input && !takesAnything(o.input) && acceptsFiles(o.input, files, types)) || null;
}

/**
 * The ops to open a file in, best first: openerFor's, and for a file with
 * several pictures in it (`several`, from lib/fileinfo.js describeFile) the
 * op whose `input.several` names that kind, before it ('first') or after it
 * ('also'). `open` runs the first and offers the other. Empty if none reads it.
 */
export function openersFor(ops, files, types = [], several = null) {
  const main = openerFor(ops, files, types);
  const op = several && ops.find((o) => o.input?.several?.[several]);
  if (!op || op === main) return main ? [main] : [];
  return (op.input.several[several] === 'first' ? [op, main] : [main, op]).filter(Boolean);
}

/**
 * The ops that can do something with these files, in registry order: the list
 * the shell shows when files come and no op is running. An op has to take them
 * (acceptsFiles), and one that takes any file but works on images
 * (`input.images`: how many it needs) needs one among them, and enough in `all`,
 * the whole list, which is what it works on. An op with `input.several` is
 * left out unless the file has several pictures of a kind it names.
 * `without`: ids to leave out. `open` is left out: it only picks one of these.
 */
export function opsFor(ops, files, types = [], { several = null, all = files, without = [] } = {}) {
  const pictures = ops.find((o) => o.id === 'crop')?.input; // the images convert reads, but not SVG: those ops refuse it
  const isImage = (f) => {
    const type = types[files.indexOf(f)];
    return acceptsFiles(pictures, [f], type ? [type] : []);
  };
  return ops.filter(({ id, input }) => {
    if (id === 'open' || without.includes(id) || !acceptsFiles(input, files, types)) return false;
    if (input.several && !input.several[several]) return false;
    if (!input.images) return true;
    if (!files.some(isImage)) return false;
    return all.filter(isImage).length >= input.images || !!(input.orSeveral && several);
  });
}

// ---------------------------------------------------------------- output

/** Save a Blob through a normal browser download. */
export function download(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = el('a', { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/**
 * Ask where to save BEFORE doing the work: the save dialog needs the click's
 * user activation, which expires during long jobs.
 *   const out = await prepareSave('archive.zip', { description: 'Zip archive', mime: 'application/zip', ext: '.zip' });
 *   …work…
 *   await out.write(blob);   // a Blob or a ReadableStream
 * Uses the save dialog where supported, otherwise a download. With the save
 * dialog a stream goes straight to disk; a download has to collect it into a
 * Blob first.
 * Throws an AbortError if the user cancels (check with isAbort).
 */
export async function prepareSave(name, { description = 'File', mime = 'application/octet-stream', ext } = {}) {
  if (window.showSaveFilePicker) {
    try {
      const handle = await window.showSaveFilePicker({
        suggestedName: name,
        types: ext ? [{ description, accept: { [mime]: [ext] } }] : undefined,
      });
      return {
        name: handle.name,
        write: async (data) => (data instanceof Blob ? data.stream() : data).pipeTo(await handle.createWritable()),
      };
    } catch (e) {
      if (isAbort(e)) throw e;
      // Picker not allowed here (e.g. inside an iframe): fall through to download.
    }
  }
  return { name, write: async (data) => download(data instanceof Blob ? data : await streamToBlob(data), name) };
}

/**
 * Let the user pick a folder to write into (Chrome/Edge).
 * Returns the directory handle, or null if the browser can't do this.
 * Throws an AbortError if the user cancels.
 */
export async function pickDirectory() {
  if (!window.showDirectoryPicker) return null;
  try {
    return await window.showDirectoryPicker({ mode: 'readwrite' });
  } catch (e) {
    if (isAbort(e)) throw e;
    return null;
  }
}

/** Create nested folders under `dir`; returns the innermost handle. */
export async function makeDirs(dir, parts) {
  for (const p of parts) dir = await dir.getDirectoryHandle(p, { create: true });
  return dir;
}

/** Write a stream or Blob to dir/parts[0]/…/parts[n-1], creating folders. */
export async function writeToDirectory(dir, parts, data) {
  const d = await makeDirs(dir, parts.slice(0, -1));
  const fh = await d.getFileHandle(parts[parts.length - 1], { create: true });
  const stream = data instanceof Blob ? data.stream() : data;
  await stream.pipeTo(await fh.createWritable());
}

/**
 * Turn an untrusted path (e.g. from an archive) into safe segments for
 * writing to disk. Drops empty, "." and ".." segments (prevents "zip slip")
 * and replaces characters that are invalid in file names on common OSes.
 */
export function safePath(name) {
  return name
    .replace(/\\/g, '/')
    .split('/')
    .filter((s) => s && s !== '.' && s !== '..')
    .map((s) => s.replace(/[<>:"|?*\x00-\x1f]/g, '_'));
}
