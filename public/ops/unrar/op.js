// Op: open a RAR archive (.rar, .cbr), list its files, view, save one or extract
// everything (lib/rar.js). In a solid archive, "Extract all" goes through the
// shared data once.
import { archiveOp } from '../../core/archive.js';
import { readRar, openRarEntry, rarWalk } from '../../lib/rar.js';
import { fmtBytes } from '../../core/ui.js';

export const mount = archiveOp({
  noun: 'RAR archive',
  async open(file) {
    const a = await readRar(file);
    const files = a.entries.filter((e) => !e.dir && e.link == null && !e.special);
    const others = a.entries.filter((e) => e.special).length;
    const note = [
      `RAR ${a.version}`,
      a.methods.join(' + '),
      a.solid ? 'solid' : '',
      a.volume ? `${a.volume.part ? `part ${a.volume.part}` : 'one part'} of a set` : '',
      a.missing ? `cut off: ${fmtBytes(a.missing)} missing` : '',
      a.problem ? `the list stops early (${a.problem})` : '',
    ].filter(Boolean).join(', ');
    return {
      entries: a.entries,
      open: (entry) => openRarEntry(file, a, entry),
      each: a.solid ? () => rarWalk(file, a) : undefined,
      sequential: a.solid,
      summary: others ? `${files.length} files, ${fmtBytes(files.reduce((n, e) => n + e.size, 0))} uncompressed, ${others} more can't be extracted` : undefined,
      note,
    };
  },
});
