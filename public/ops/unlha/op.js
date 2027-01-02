// Op: open an LHA archive (.lzh, .lha), list its files, view, save one or extract
// everything (lib/lha.js). Each file is packed on its own.
import { archiveOp } from '../../core/archive.js';
import { readLha, openLhaEntry } from '../../lib/lha.js';
import { fmtBytes } from '../../core/ui.js';

export const mount = archiveOp({
  noun: 'LHA archive',
  program: 'lzh', // self-extracting .exe files
  async open(file) {
    const a = await readLha(file);
    const files = a.entries.filter((e) => !e.dir && !e.link && !e.special);
    const others = a.entries.filter((e) => e.special).length;
    const note = [
      a.methods.join(' + '),
      a.missing ? `cut off: ${fmtBytes(a.missing)} missing` : '',
      a.problem ? `the list stops early (${a.problem})` : '',
    ].filter(Boolean).join(', ');
    return {
      entries: a.entries,
      open: (entry) => openLhaEntry(file, entry),
      summary: others ? `${files.length} files, ${fmtBytes(files.reduce((n, e) => n + e.size, 0))} uncompressed, ${others} more can't be extracted` : undefined,
      note,
    };
  },
});
