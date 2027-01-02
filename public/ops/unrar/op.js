// Op: open a RAR archive (.rar, .cbr), list its files, view, save one or extract
// everything (lib/rar.js). In a solid archive, "Extract all" goes through the
// shared data once. The parts of a set come as one file (joinSplit in app.js). Encrypted files, and lists of files, take the password typed in the panel.
import { archiveOp } from '../../core/archive.js';
import { readRar, openRarEntry, rarWalk, rarParts } from '../../lib/rar.js';
import { fmtBytes } from '../../core/ui.js';

export const mount = archiveOp({
  noun: 'RAR archive',
  program: 'rar', // self-extracting .exe files
  async open(file, { password } = {}) {
    const a = await readRar(file, { password });
    const files = a.entries.filter((e) => !e.dir && e.link == null && !e.special);
    const others = a.entries.filter((e) => e.special).length;
    const note = [
      `RAR ${a.version}`,
      a.methods.join(' + '),
      a.solid ? 'solid' : '',
      a.encrypted ? `${a.encrypted === files.length ? 'all' : a.encrypted} encrypted${a.lockedList ? ', the list of files too' : ''}` : '',
      rarParts(a),
      a.volume?.more && !a.problem && !a.missing ? 'the next part is missing: add it too' : '',
      a.missing ? `cut off: ${fmtBytes(a.missing)} missing` : '',
      a.problem ? `the list stops early (${a.problem})` : '',
    ].filter(Boolean).join(', ');
    return {
      entries: a.entries,
      encrypted: a.encrypted,
      open: (entry, opts) => openRarEntry(file, a, entry, opts),
      each: a.solid ? (opts) => rarWalk(file, a, opts) : undefined,
      sequential: a.solid,
      summary: others ? `${files.length} files, ${fmtBytes(files.reduce((n, e) => n + e.size, 0))} uncompressed, ${others} more can't be extracted` : undefined,
      note,
    };
  },
});
