// Op: open a .7z, list its contents, view, save one file or extract everything.
// Encrypted files, and lists of files, take the password typed in the panel.
import { archiveOp } from '../../core/archive.js';
import { read7z, open7zEntry, sevenZipWalk } from '../../lib/7z.js';

export const mount = archiveOp({
  noun: '7z',
  program: '7z', // self-extracting .exe files
  async open(file, { password } = {}) {
    const a = await read7z(file, { password });
    const files = a.entries.filter((e) => !e.dir && !e.link).length;
    const note = [
      a.methods.join(', '),
      // Solid: one stream holds many files, so viewing or saving one decodes everything before it.
      a.solid ? 'solid' : '',
      a.encrypted ? `${a.encrypted === files ? 'all' : a.encrypted} encrypted${a.lockedList ? ', the list of files too' : ''}` : '',
      a.problem ? `${a.problem}: the files can be listed but not extracted` : '',
    ].filter(Boolean).join(', ');
    return {
      entries: a.entries,
      encrypted: a.encrypted,
      open: (entry, opts) => open7zEntry(file, a, entry, opts),
      each: (opts) => sevenZipWalk(file, a, opts),
      sequential: a.solid,
      note,
    };
  },
});
