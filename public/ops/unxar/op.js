// Op: open a xar archive (.xar, a macOS .pkg installer, a .xip), list its
// files, view, save one or extract everything (lib/xar.js). Big files are
// unpacked and checked in a Web Worker.
import { archiveOp } from '../../core/archive.js';
import { readXar, xarFile } from '../../lib/xar.js';
import { algo } from '../../lib/hash.js';
import { offload } from '../../lib/offload.js';

export const mount = archiveOp({
  noun: 'xar archive',
  async open(file) {
    const x = await readXar(file);
    const cpios = x.entries.filter((e) => e.data && /(^|\/)(Payload|Scripts|Content)$/.test(e.name)).map((e) => e.name.split('/').pop());
    const note = [
      x.pkg ? 'a macOS installer package' : x.xip ? 'a macOS .xip' : '',
      x.encodings.length ? `${x.encodings.join(' + ')}-compressed` : '',
      x.checksum ? `${algo(x.checksum).label} checksum` : '',
      x.created ? `made ${x.created.toISOString().slice(0, 10)}` : '',
      x.signed ? "signed (the signature isn't checked)" : '',
      x.missing ? `cut off: the data of ${x.missing} file${x.missing === 1 ? ' is' : 's is'} missing` : '',
      // The files it installs are one level further in.
      (x.pkg || x.xip) && cpios.length ? `save ${[...new Set(cpios)].join(' / ')} and open it with uncpio to see the files inside` : '',
    ].filter(Boolean).join(', ');
    return {
      entries: x.entries,
      open: (entry) => (entry.size ? offload('xar', file, entry.data, { size: entry.size }) : xarFile(file, entry.data)),
      note,
    };
  },
});
