// Op: open any file. The shell (app.js) hands a file dropped or clicked while
// `open` runs, or named on the line (`open backup.dat`), to the command that
// reads it (core/files.js openerFor), with a line saying what it is. This
// panel only gets the files that no command reads, and says what they are.
import { el, task } from '../../core/ui.js';
import { describeFile } from '../../lib/fileinfo.js';

export function mount(root) {
  const t = task();
  const next = el('div', { className: 'muted' });
  root.append(t.el, next);
  t.status('drop a file, or click one on the list (or type open <name>): it opens in the command that reads it.');
  let shown = 0; // bumps per file, so a slow describe of an older one is ignored

  async function addFiles([f]) {
    const id = ++shown;
    next.textContent = '';
    t.status(`${f.path}: …`);
    let text;
    try {
      ({ text } = await describeFile(f.file));
    } catch (e) {
      if (id === shown) t.status(`${f.path}: can't read it: ${e.message}`, true);
      return;
    }
    if (id !== shown) return;
    t.status(`${f.path}: ${text}`);
    next.textContent = 'No command here opens it. Its name on the list shows it in the viewer; hex dumps it; zip, tar, gzip, … pack it.';
  }

  // `open <name>` is handled by the shell: the name is never this panel's.
  return { addFiles, getOptions: () => ({ name: '' }), setOptions() {} };
}
