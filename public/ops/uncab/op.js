// Op: open a Windows cabinet (.cab, .msu), list its files, view, save one or
// extract everything (lib/cab.js). A folder in a cab is one compressed stream of
// many files, so "Extract all" goes through each once.
import { archiveOp } from '../../core/archive.js';
import { readCab, openCabEntry, cabWalk } from '../../lib/cab.js';
import { fmtBytes } from '../../core/ui.js';

export const mount = archiveOp({
  noun: 'cab',
  program: 'cab', // self-extracting .exe files
  async open(file) {
    const c = await readCab(file);
    const files = c.entries.filter((e) => !e.special);
    const split = c.entries.length - files.length;
    const around = [c.prev && `${c.prev} before it`, c.next && `${c.next} after it`].filter(Boolean).join(', ');
    const note = [
      c.methods.join(' + '),
      around ? `part ${c.part} of a set (${around})` : '',
      c.missing ? `cut off: ${fmtBytes(c.missing)} missing` : '',
      c.problem ? `${c.problem}: those files can be listed but not extracted` : '',
    ].filter(Boolean).join(', ');
    return {
      entries: c.entries,
      open: (entry) => openCabEntry(file, c, entry),
      each: () => cabWalk(file, c),
      sequential: true,
      summary: split ? `${files.length} files, ${fmtBytes(files.reduce((n, e) => n + e.size, 0))} uncompressed, ${split} more partly in other cabs (not extracted)` : undefined,
      note,
    };
  },
});
