// Op: a contact sheet saved as one image: a tile for each image on the list, in
// name order, with its name under it. When there's only one and it has several
// pictures in it (an animation's frames, a TIFF's pages, an ICO's sizes, a
// layered file's layers), a tile for each of those.
//
// lib/sheet.js lays it out and draws it, in a worker. A sheet too big for one
// image comes out as several (sheet-1.png, sheet-2.png, …).
import { packOp } from '../../core/pack.js';
import { offload } from '../../lib/offload.js';
import { fewNames, listImages, output } from '../../lib/image.js';
import { SHEET_TYPES, sheetPlan } from '../../lib/sheet.js';

/** The pictures in a file that has several: { picked (frame indexes), sizes, labels, what }, or null. */
async function picturesIn(file) {
  const lib = await import('../../lib/frames.js');
  const anim = await lib.readFrames(file).catch(() => null);
  if (!anim) return null;
  const picked = anim.frames.map((f, i) => i).filter((i) => anim.kind === 'animation' || !anim.frames[i].error);
  if (picked.length < 2) return null;
  const merged = anim.kind === 'layers' && anim.frames[0].merged;
  const whole = anim.kind === 'animation' || anim.kind === 'layers'; // drawn on the whole canvas
  return {
    picked,
    sizes: picked.map((i) => (whole ? [anim.width, anim.height] : [anim.frames[i].w, anim.frames[i].h])),
    labels: picked.map((i) => lib.frameLabel(anim, i)),
    what: merged ? `the merged image and ${picked.length - 1} layer${picked.length > 2 ? 's' : ''} of` : `the ${picked.length} ${lib.itemName(anim)}s of`,
  };
}

async function inspect(sources) {
  const { items, left } = await listImages(sources);
  const files = items.map((i) => i.source.file);
  const several = items.length === 1 ? await picturesIn(files[0]) : null;
  if (several) return { ...several, files, what: `${several.what} ${items[0].source.path}`, left };
  return {
    files,
    picked: null,
    sizes: items.map((i) => i.size),
    labels: files.map((f) => f.name),
    what: items.length && `${items.length} images in name order, ${items[0].source.path} to ${items[items.length - 1].source.path}`,
    left,
  };
}

function describe({ sizes, what, left }, options) {
  const leftOut = left.length ? `left out: ${fewNames(left)}` : '';
  if (sizes.length < 2) {
    return { error: [`needs two images or more, or one with frames, pages or layers; has ${sizes.length || 'none'}`, leftOut].filter(Boolean).join('; ') };
  }
  const plan = sheetPlan(sizes, options);
  return plan.error ? plan : { text: [what, plan.text, leftOut].filter(Boolean).join('; ') };
}

export const mount = packOp({
  verb: 'Create sheet',
  defaultName: 'sheet',
  choice: { option: 'to', label: 'As', options: SHEET_TYPES.map((o) => [o.id, o.label]) },
  option: { name: 'labels', label: 'Labels', checked: true },
  fixName(name, _, { to }) {
    const base = name.trim().replace(/\.(png|jpe?g|webp)$/i, '') || 'sheet';
    return `${base}.${output(to).ext}`;
  },
  inspect,
  describe,
  save: (_, { to }) => ({ mime: output(to).mime }),
  make(_, { name, options, found: { files, picked, sizes, labels }, onProgress }) {
    const plan = sheetPlan(sizes, options);
    const [base, ext] = [name.slice(0, name.lastIndexOf('.')), output(options.to).ext];
    let done = 0;
    return plan.pages.map(({ width, height }, page) => ({
      name: plan.pages.length > 1 ? `${base}-${page + 1}.${ext}` : name,
      data: offload('sheet', new Blob(), {
        what: { files, picked, labels },
        how: { plan, page, type: options.to, background: options.background || '', quality: (options.quality ?? 90) / 100 },
      }, { size: width * height, onBytes: (n) => onProgress(done += n, sizes.length) }),
    }));
  },
});
