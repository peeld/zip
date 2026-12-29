// Op: say what each file on the list is, like file(1), from its content
// (lib/fileinfo.js), and which command opens it (core/files.js openersFor).
// The files are the whole list on the left (the shell sends it with setFiles).
// A command in the "opens with" column runs `open <path>` (the shell's `open`);
// a second one there (`frames` for an animated GIF) opens the file in that command.
import { el, button, fmtBytes, table, task } from '../../core/ui.js';
import { openersFor } from '../../core/files.js';
import { OPS } from '../registry.js';
import { describeFile } from '../../lib/fileinfo.js';

export function mount(root, { open } = {}) {
  const t = task();
  const rows = table([{ label: 'File' }, { label: 'Size', num: true }, { label: 'What it is' }, { label: 'Opens with' }]);
  const found = new WeakMap(); // File -> { type, text, several } once described
  let files = [];
  let run = 0; // bumps per list, so describing an older list stops
  let drawing = null;

  root.append(t.el, rows.el);
  render();

  function render() {
    rows.setRows(files.map((f) => {
      const d = found.get(f.file);
      const openers = d ? openersFor(OPS, [f], [d.type], d.several) : [];
      const opens = !d ? '' : !openers.length ? '-' : el('span', {}, ...openers.flatMap((op, i) => {
        if (!open) return i ? [', ', op.id] : [op.id];
        const b = button(op.id, () => (i ? open(f.path, op.id) : open(f.path)), { link: true });
        b.setAttribute('aria-label', `open ${f.path} with ${op.id}`);
        return i ? [', ', b] : [b];
      }));
      return [f.path, fmtBytes(f.file.size), d ? d.text : '…', opens];
    }));
    const done = files.filter((f) => found.has(f.file)).length;
    if (!files.length) t.status('no files yet: drop some, or a folder. Every file on the list is described.');
    else t.status(done < files.length ? `looking at ${done + 1} of ${files.length}…` : `${files.length} file${files.length === 1 ? '' : 's'}`);
  }

  /** Redraw at most every 100 ms while a long list is described. */
  function later() {
    drawing ??= setTimeout(() => { drawing = null; render(); }, 100);
  }

  async function setFiles(list) {
    files = list;
    const id = ++run;
    render();
    for (let i = 0; i < files.length; i++) {
      const { file } = files[i];
      if (found.has(file)) continue;
      let d;
      try {
        d = await describeFile(file);
      } catch (e) {
        d = { type: null, text: `can't read it: ${e.message}` };
      }
      if (id !== run) return;
      found.set(file, d);
      t.progress(i + 1, files.length);
      later();
    }
    t.progress(null);
    clearTimeout(drawing);
    drawing = null;
    render();
  }

  return {
    setFiles,
    addFiles: (more) => setFiles([...files, ...more.filter((f) => !files.includes(f))]),
  };
}
