// Op: images -> one animation (GIF, animated WebP or APNG), a frame each, in name order. The
// reverse of `frames`. lib/animate.js writes it, in a worker when it's big.
//
// The images are the whole list on the left (core/pack.js). It takes any
// files, so a folder with a stray text file in it still comes here: what isn't
// an image, or can't be read, is left out and named.
import { packOp } from '../../core/pack.js';
import { offload } from '../../lib/offload.js';
import { output, imageInfo, imageSize, resizedSize, tooBig } from '../../lib/image.js';
import { imagesPlan, webpTooBig } from '../../lib/animate.js';

const FORMATS = ['gif', 'webp', 'apng'].map(output);
const byName = new Intl.Collator('en', { numeric: true }).compare; // frame-2 before frame-10
const few = (names) => (names.length > 3 ? `${names.slice(0, 3).join(', ')} and ${names.length - 3} more` : names.join(', '));

/** The images among `sources`, in order: { items ([{ path, file }]), width, height (of the canvas), mixed, first, left }. */
async function inspect(sources) {
  const out = { items: [], width: 0, height: 0, mixed: false, first: [], left: [] };
  for (const s of [...sources].sort((a, b) => byName(a.path, b.path))) {
    let info, size;
    try {
      info = await imageInfo(s.file);
      if (info.vector) throw new Error('an SVG: convert it to PNG first');
      size = await imageSize(s.file, info);
    } catch (e) {
      // "not an image" needs no reason; an image that can't be used does.
      out.left.push(info ? `${s.path} (${e.message})` : s.path);
      continue;
    }
    if (out.items.length && (size[0] !== out.width || size[1] !== out.height)) out.mixed = true;
    out.width = Math.max(out.width, size[0]);
    out.height = Math.max(out.height, size[1]);
    if (info.animated) out.first.push(s.path);
    out.items.push(s);
  }
  return out;
}

/** The line above the button, or { error } when there's nothing to make. */
function describe({ items, width, height, mixed, first, left }, options) {
  const out = output(options.to);
  const leftOut = left.length ? `left out: ${few(left)}` : '';
  if (items.length < 2) return { error: [`needs two images or more, has ${items.length}`, leftOut].filter(Boolean).join('; ') };
  const [w, h] = resizedSize(width, height, options);
  const big = tooBig(width, height) || tooBig(w, h) || (out.id === 'webp' && webpTooBig(w, h));
  if (big) return { error: big };
  const text = [
    `${items.length} images in name order, ${items[0].path} to ${items[items.length - 1].path}`,
    `${w} × ${h}${mixed ? ' (the images differ in size: smaller ones are centred)' : ''}`,
    imagesPlan(items.length, options, out.id).text,
    first.length && `only the first frame of ${few(first)}`,
    leftOut,
  ].filter(Boolean).join('; ');
  return { text };
}

export const mount = packOp({
  verb: 'Create animation',
  defaultName: 'animation',
  choice: { option: 'to', label: 'As', options: FORMATS.map((o) => [o.id, o.label]) },
  fixName(name, _, { to }) {
    const base = name.trim().replace(/\.(gif|webp|a?png)$/i, '') || 'animation';
    return `${base}.${output(to).ext}`;
  },
  inspect,
  describe,
  save: (_, { to }) => ({ mime: output(to).mime }),
  make(_, { options, found, onProgress }) {
    const { items, width, height } = found;
    const files = items.map((s) => s.file);
    const all = new Blob(files); // nothing is copied: its size is what progress counts
    let done = 0;
    return offload('animate', all, {
      files, canvas: [width, height], type: options.to, delay: options.delay, loop: options.loop,
      width: options.width, height: options.height, background: options.background || '',
      quality: (options.quality ?? 90) / 100, colours: options.colours || 256, dither: options.dither ?? true,
    }, { size: Math.max(all.size, width * height * files.length), onBytes: (n) => onProgress(done += n, all.size) });
  },
});
