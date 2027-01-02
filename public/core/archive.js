// Shared UI for ops that open an archive (unzip, untar, …): list the entries,
// view the start of one, save one, or extract everything into a folder.
//
//   import { archiveOp } from '../../core/archive.js';
//   export const mount = archiveOp({
//     noun: 'zip',
//     open: async (file) => {
//       const entries = await readZip(file);
//       return { entries, open: (entry) => openEntry(file, entry) };
//     },
//   });
//
// `open(file)` resolves to a reader (throw to reject the file):
//   entries   [{ name, size, dir, link, special, cells, label }]: `link` (a link
//             target) or `special` (a word like 'fifo', 'char device') means the
//             entry is listed but can't be saved or extracted (its `cells` are
//             still shown, when the reader has columns). `size` null: not
//             known until the entry is read (a frame drawn as a PNG). `cells`: the
//             entry's values for the reader's `columns`; `label`: its contact
//             sheet label (default: the file name).
//   open(entry)        ReadableStream (or a promise of one) of the entry's data.
//   peek(entry, n)     optional: first n bytes, if the reader can do it faster than open().
//   each()             optional: async iterator of { entry, stream } over all
//                      entries in one pass (for formats that can only be read
//                      from the start, like .tar.gz). Used by "Extract all".
//   sequential         optional: reading one entry means reading every one
//                      before it (a .tar.gz, a solid 7z), so the contact sheet
//                      makes its thumbnails in one each() pass instead.
//   note               optional text added to the status line.
//   summary            optional: says what's in the file, in place of "N files, X uncompressed".
//   columns            optional [{ label, num }]: the table's columns in place of
//                      Size, filled from each entry's `cells`.
//   encrypted          optional: how many entries need a password. A password
//                      field is shown, and open / peek get { password } as their
//                      last argument. They throw an error with `password` set
//                      ('needed' or 'wrong') when it's missing or wrong. When the list
//                      itself is encrypted, `open(file, { password })` throws one.
// `sizeLabel` is the word after the total size in the status line ('uncompressed').
// `program`: a type of lib/sfx.js ('rar'). A program with an archive of that type in it opens as the archive.
//
// Registry options reach `open(file, options)`; a change opens the file again.
// When some entries are images (by name), List / Grid buttons switch the table
// for a contact sheet of them (core/grid.js); Grid is the default when most are.
import { button, el, fmtBytes, table, task, isAbort } from './ui.js';
import { viewer } from './viewer.js';
import { download, pickDirectory, makeDirs, writeToDirectory, safePath } from './files.js';
import { countBytes, readStart, streamToBlob } from './streams.js';
import { grid, isImageName } from './grid.js';

const PEEK_BYTES = 1000;

/** An entry that can be viewed, saved and extracted. */
const isFile = (e) => !e.dir && !e.link && !e.special;

/** `file`, or the archive in it if it's a program with one of this type inside: { file, inside }. */
async function takeOut(file, type) {
  const { isProgram } = await import('../lib/magic.js');
  if (!isProgram(new Uint8Array(await file.slice(0, 4).arrayBuffer()))) return { file, inside: false };
  const found = await (await import('../lib/sfx.js')).archiveInside(file);
  return found?.type === type ? { file: found.file, inside: true } : { file, inside: false };
}

export function archiveOp({ noun, open: openFile, sizeLabel = 'uncompressed', program = null }) {
  return function mount(root, { options: given = {} } = {}) {
    let reader = null;
    let current = null; // the open file, opened again when the options change
    let opts = { ...given };
    let opened = 0; // bumps per file, so a slow open of an older file is ignored
    const t = task();
    const SIZE = [{ label: 'Size', num: true }];
    let columns = SIZE;
    let list = table([{ label: 'Path' }, ...columns, { label: '' }]);
    const extractAll = button('Extract all…', extract, { primary: true, disabled: true });
    const view = viewer();
    const sheet = grid({ onView: (entry) => viewOne(entry) });
    const listWrap = el('div', {}, list.el);
    const listBtn = button('List', () => setMode('list'), { link: true });
    const gridBtn = button('Grid', () => setMode('grid'), { link: true });
    const modes = el('span', { className: 'actions', hidden: true }, listBtn, gridBtn);
    function setMode(mode) {
      listWrap.hidden = mode === 'grid';
      sheet.setVisible(mode === 'grid');
      listBtn.setAttribute('aria-pressed', String(mode === 'list'));
      gridBtn.setAttribute('aria-pressed', String(mode === 'grid'));
    }
    let viewing = 0; // bumps on each view click, so a slow earlier read can't replace a later one
    // Kept in this field only (not an option): never in the URL, the history or storage.
    const pw = el('input', { type: 'password', autocomplete: 'off', spellcheck: false, size: 24 });
    const pwRow = el('p', { className: 'row', hidden: true }, el('label', {}, 'Password ', pw));
    let retry = null; // what failed for want of a password: Enter in the field runs it again
    pw.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      const again = retry;
      retry = null;
      again?.();
      sheet.retry();
    });
    const pwOpts = () => ({ password: pw.value });
    /** After an error: if a password would fix it, point at the field. */
    const askPassword = (e, again) => {
      if (!e?.password) return;
      retry = again;
      pw.focus();
      pw.select();
    };

    root.append(t.el, el('p', { className: 'row' }, extractAll, modes, sheet.controls), pwRow, listWrap, sheet.el, view.el);

    t.status(`no ${noun} open yet`);
    return {
      addFiles: ([{ file }]) => openArchive(file),
      getOptions: () => ({ ...opts }),
      setOptions(values) {
        const changed = Object.keys(values).some((k) => values[k] !== opts[k]);
        opts = { ...opts, ...values };
        if (changed && current) return openArchive(current);
      },
    };

    async function openArchive(file) {
      const id = ++opened;
      current = file;
      reader = null;
      retry = null;
      pwRow.hidden = true;
      extractAll.disabled = true;
      list.setRows([]);
      sheet.close();
      modes.hidden = true;
      listWrap.hidden = false;
      viewing++;
      view.close();
      t.status(`Reading ${file.name}…`);
      let r;
      try {
        const { file: archive, inside } = program ? await takeOut(file, program) : { file, inside: false };
        r = await openFile(archive, { ...opts, ...pwOpts() });
        if (inside) r.note = [`Inside a program, which isn't run`, r.note].filter(Boolean).join('. ');
      } catch (e) {
        if (id !== opened) return;
        t.status(`${file.name}: ${e.message}`, true);
        if (e.password) { // the list itself is encrypted
          pwRow.hidden = false;
          askPassword(e, () => openArchive(file));
        }
        return;
      }
      if (id !== opened) return;
      reader = r;
      pwRow.hidden = !r.encrypted;
      const files = r.entries.filter(isFile);
      const links = r.entries.filter((e) => e.link);
      const specials = r.entries.filter((e) => e.special && !e.link);
      const cols = r.columns || SIZE;
      if (cols !== columns) {
        columns = cols;
        const next = table([{ label: 'Path' }, ...columns, { label: '' }]);
        list.el.replaceWith(next.el);
        list = next;
      }
      const blank = columns.map(() => '');
      const cells = (entry) => (r.columns ? entry.cells : [entry.size == null ? '' : fmtBytes(entry.size)]);
      list.setRows(r.entries.filter((e) => !e.dir).map((entry) => entry.link
        ? [`${entry.name} -> ${entry.link}`, ...blank, el('span', { className: 'muted' }, 'link')]
        : entry.special ? [entry.name, ...(r.columns && entry.cells ? entry.cells : blank), el('span', { className: 'muted' }, entry.special)]
        : [entry.name, ...cells(entry), el('span', { className: 'actions' },
          button('view', () => viewOne(entry), { link: true }),
          button('save', () => saveOne(entry), { link: true }))]));
      extractAll.disabled = files.length === 0;
      const images = files.filter((e) => isImageName(e.name));
      if (images.length) {
        sheet.show(images, {
          load: async (entry) => streamToBlob(await r.open(entry, pwOpts())),
          each: r.sequential && r.each ? () => r.each(pwOpts()) : null,
        });
        modes.hidden = false;
        setMode(images.length * 2 > files.length ? 'grid' : 'list');
      }
      const parts = r.summary ? [r.summary] : [`${files.length} files`, `${fmtBytes(files.reduce((n, e) => n + e.size, 0))} ${sizeLabel}`];
      if (links.length) parts.push(`${links.length} links (not extracted)`);
      // A reader's summary says itself what it can't extract (a page it can't decode).
      if (specials.length && !r.summary) parts.push(`${specials.length} devices/FIFOs (not extracted)`);
      t.status(`${file.name}: ${parts.join(', ')}${r.note ? `. ${r.note}` : ''}`);
      if (r.encrypted && !pw.value) pw.focus();
    }

    async function viewOne(entry) {
      const id = ++viewing;
      const r = reader;
      try {
        const o = pwOpts();
        if (entry.size == null) {
          // Made on demand (a frame drawn as a PNG): make it once, then its size is known.
          const blob = await streamToBlob(await r.open(entry, o));
          const bytes = new Uint8Array(await blob.slice(0, PEEK_BYTES).arrayBuffer());
          if (id === viewing) await view.show(entry.name, bytes, blob.size, { blob });
        } else {
          const bytes = r.peek ? await r.peek(entry, PEEK_BYTES, o) : (await readStart(await r.open(entry, o), PEEK_BYTES)).bytes;
          if (id === viewing) await view.show(entry.name, bytes, entry.size, { blob: async () => streamToBlob(await r.open(entry, o)) });
        }
      } catch (e) {
        if (id === viewing) { view.error(entry.name, e.message); askPassword(e, () => viewOne(entry)); }
      }
      if (id === viewing) view.el.scrollIntoView({ block: 'nearest' });
    }

    async function saveOne(entry) {
      try {
        download(await streamToBlob(await reader.open(entry, pwOpts())), safePath(entry.name).pop() || 'file');
      } catch (e) {
        t.fail(e);
        askPassword(e, () => saveOne(entry));
      }
    }

    /** { entry, stream } for every entry, in order: the reader's own single pass, or open() per file. */
    async function* everything(r, o) {
      if (r.each) { yield* r.each(o); return; }
      for (const entry of r.entries) {
        yield { entry, stream: isFile(entry) ? await r.open(entry, o) : null };
      }
    }

    async function extract() {
      const r = reader;
      const files = r.entries.filter(isFile);
      const o = pwOpts();
      if (r.encrypted && !o.password) {
        t.status('Some files are encrypted: type the password first', true);
        return askPassword({ password: 'needed' }, extract);
      }
      let dir;
      try {
        dir = await pickDirectory();
      } catch (e) {
        if (isAbort(e)) return;
        return t.fail(e);
      }
      if (!dir && !confirm(`Your browser can't write to a folder, so the ${files.length} files will be downloaded one at a time. Continue?`)) {
        return;
      }
      // Try the password on one encrypted file before writing anything.
      const locked = r.encrypted && files.find((e) => e.encrypted);
      if (locked) {
        try {
          await (await r.open(locked, o)).cancel();
        } catch (e) {
          t.status(e.message, true);
          return askPassword(e, extract);
        }
      }

      // Sizes not known until each entry is made: progress counts entries instead.
      const bySize = files.every((e) => e.size != null);
      const total = bySize ? files.reduce((n, e) => n + e.size, 0) : files.length;
      let done = 0;
      const tick = (n) => { if (bySize) { done += n; t.progress(done, total); } };
      let n = 0;
      extractAll.disabled = true;
      try {
        for await (const { entry, stream } of everything(r, o)) {
          const parts = safePath(entry.name);
          if (!parts.length || entry.link || entry.special || (!entry.dir && !stream)) { await stream?.cancel(); continue; }
          if (entry.dir) {
            if (dir) await makeDirs(dir, parts);
            continue;
          }
          t.status(`Extracting ${n + 1}/${files.length}: ${entry.name}`);
          const counted = stream.pipeThrough(countBytes(tick));
          if (dir) {
            await writeToDirectory(dir, parts, counted);
          } else {
            download(await streamToBlob(counted), parts[parts.length - 1]);
            await new Promise((res) => setTimeout(res, 250)); // browsers throttle rapid downloads
          }
          n++;
          if (!bySize) t.progress(n, total);
        }
        t.status(`Extracted ${n} files${dir ? ` to ${dir.name}` : ''}`);
      } catch (e) {
        t.status(`Error after ${n} files: ${e.message}`, true);
        askPassword(e, extract);
      } finally {
        t.progress(null);
        extractAll.disabled = false;
      }
    }
  };
}
