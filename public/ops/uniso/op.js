// Op: open a disc image (.iso: CD, DVD, Blu-ray), list its files, view, save
// one or extract everything. ISO 9660 with Rock Ridge and Joliet names
// (lib/iso.js), and UDF (lib/udf.js).
import { archiveOp } from '../../core/archive.js';
import { readDisc } from '../../lib/iso.js';

const NAMES = { rockridge: 'Rock Ridge names', joliet: 'Joliet names', iso9660: 'plain ISO 9660 names' };

export const mount = archiveOp({
  noun: 'ISO image',
  sizeLabel: 'in all',
  async open(file) {
    const disc = await readDisc(file);
    const note = [
      disc.volume && `volume "${disc.volume}"`,
      NAMES[disc.names] || `UDF ${disc.revision}`,
      disc.boot && 'bootable (El Torito; the boot image isn\'t listed)',
      disc.udfError && `also has UDF, which can't be read (${disc.udfError}): if files are missing, they may only be in that part`,
      disc.entries.some((e) => e.zisofs) && 'some files zisofs-compressed',
    ].filter(Boolean).join(', ');
    return { entries: disc.entries, open: disc.open, note };
  },
});
