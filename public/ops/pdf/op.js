// Op: images -> one PDF, a page each, in name order (a TIFF's pages one after
// another). lib/pdf.js lays it out and writes it, in a worker.
//
// The images are the whole list on the left (core/pack.js), as for `animate`:
// what isn't an image, or can't be read, is left out and named.
import { packOp } from '../../core/pack.js';
import { offload } from '../../lib/offload.js';
import { fewNames, listImages } from '../../lib/image.js';
import { PAPERS, imagePages, pdfPlan } from '../../lib/pdf.js';

async function inspect(sources) {
  const { items, left } = await listImages(sources);
  const { pages, skipped } = await imagePages(items);
  return {
    pages,
    names: items.map((i) => i.source.path),
    first: items.filter((i) => i.info.animated).map((i) => i.source.path),
    jpegs: pages.filter((p) => p.format === 'jpg').length,
    skipped,
    left,
  };
}

const count = (n, noun) => `${n} ${noun}${n === 1 ? '' : 's'}`;

function describe({ pages, names, first, jpegs, skipped, left }, options) {
  const leftOut = left.length ? `left out: ${fewNames(left)}` : '';
  if (!pages.length) return { error: ['needs an image or more, has none', leftOut].filter(Boolean).join('; ') };
  const plan = pdfPlan(pages, options);
  if (plan.error) return plan;
  return {
    text: [
      `${count(pages.length, 'page')}: ${names.length > 1 ? `${names.length} images in name order, ${names[0]} to ${names[names.length - 1]}` : names[0]}`,
      plan.text,
      options.quality ? `JPEG quality ${options.quality} where that's smaller`
        : jpegs === pages.length ? 'JPEG as it is, metadata dropped'
          : jpegs ? 'lossless, JPEGs as they are, metadata dropped' : 'lossless',
      first.length && `only the first frame of ${fewNames(first)}`,
      skipped && `${count(skipped, 'TIFF page')} left out (thumbnails, or can't be read)`,
      leftOut,
    ].filter(Boolean).join('; '),
  };
}

export const mount = packOp({
  verb: 'Create PDF',
  defaultName: 'images',
  choice: { option: 'paper', label: 'Page', options: PAPERS.map(([id, label]) => [id, label]) },
  fixName: (name) => `${name.trim().replace(/\.pdf$/i, '') || 'images'}.pdf`,
  inspect,
  describe,
  save: () => ({ mime: 'application/pdf' }),
  make(_, { options, found: { pages }, onProgress }) {
    let done = 0;
    return offload('pdf', new Blob(), { pages, plan: pdfPlan(pages, options), quality: (options.quality || 0) / 100 },
      { size: pages.reduce((n, p) => n + p.width * p.height, 0), onBytes: (n) => onProgress(done += n, pages.length) });
  },
});
