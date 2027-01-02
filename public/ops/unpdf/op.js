// Op: take the images out of a PDF (lib/pdfimages.js): listed by page, viewed, saved or all
// extracted. A JPEG comes out as it was put in; other pictures as PNGs with the same pixels.
// Each is made when it's asked for, in a worker. An encrypted PDF takes the password typed in the panel.
import { archiveOp } from '../../core/archive.js';
import { listPdfImages } from '../../lib/pdfimages.js';
import { offload } from '../../lib/offload.js';

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

export const mount = archiveOp({
  noun: 'PDF',
  async open(file, { password } = {}) {
    const pdf = await listPdfImages(file, { password });
    const entries = pdf.images.map((i, index) => ({
      index,
      name: i.name,
      size: null,
      special: i.error ? "can't read" : undefined,
      cells: [i.width ? `${i.width} × ${i.height}` : '', i.stored, i.error || i.note],
      label: `p. ${i.page} · ${i.width} × ${i.height}`,
      job: i.job,
      stored: i.size,
    }));
    const n = entries.length, bad = entries.filter((e) => e.special).length;
    const as = (ext) => entries.filter((e) => e.name.endsWith(ext)).length;
    const note = [
      pdf.encrypted && 'encrypted',
      !n && 'text and line drawings aren\'t images, so there is nothing to take out',
      as('.jp2') && 'browsers other than Safari can\'t show JPEG 2000 (.jp2): save them',
      as('.jb2') && 'JBIG2 images are saved as they are (.jb2), which few programs open',
    ].filter(Boolean).join('; ');
    return {
      entries,
      columns: [{ label: 'Size' }, { label: 'Stored' }, { label: 'Note' }],
      summary: [`PDF ${pdf.version}`, plural(pdf.pages, 'page'), n ? plural(n, 'image') : 'no images', bad && `${bad} can't be read (not extracted)`].filter(Boolean).join(', '),
      note: note && note[0].toUpperCase() + note.slice(1),
      open: (entry) => offload('pdfimage', file, entry.job, { size: entry.stored }),
    };
  },
});
