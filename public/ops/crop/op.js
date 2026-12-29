// Op: one image cut down to a box dragged on its preview, in the file's own
// format or another. lib/crop.js has the box's arithmetic; the cutting is
// lib/image.js convertImage's `crop` (every frame of an animation:
// lib/animate.js), in a worker.
//
// The preview is a small PNG from the `thumb` task, whatever the format, so a
// TIFF or a Photoshop file shows too, and always through <img> from a blob: URL.
import { transformOp } from '../../core/transform.js';
import { el, row } from '../../core/ui.js';
import { streamToBlob } from '../../core/streams.js';
import { offload } from '../../lib/offload.js';
import { OUTPUTS, MAX_PIXELS, output, imageInfo, imageNotes, imageSize, canWrite, tooBig, convertedName } from '../../lib/image.js';
import { areaText, fitRatio, moveBox, parseArea, parseRatio, resizeBox } from '../../lib/crop.js';

const PREVIEW = 1200;   // the preview's longer side, at most
const SHOWN_MIN = 320;  // an image smaller than this is shown enlarged

// The format a file keeps. Any other (AVIF, ICO, layered files) has no writer
// that would give back what it was, so it becomes a PNG.
const OWN = { png: 'png', jpg: 'jpeg', webp: 'webp', gif: 'gif', bmp: 'bmp', tif: 'tiff', tga: 'tga', qoi: 'qoi', pnm: 'ppm' };
const ANIMATIONS = ['gif', 'png', 'webp']; // what lib/frames.js reads

async function outputFor(info, choice) {
  if (choice !== 'same') return output(choice);
  const moving = info.animated && ANIMATIONS.includes(info.format);
  const own = output(moving && info.format === 'png' ? 'apng' : OWN[info.format] || 'png');
  return (await canWrite(own.mime)) ? own : output(moving ? 'apng' : 'png'); // Safari can't write WebP
}

let last = {}; // the last file previewed: { file, preview }, as an option's change looks at the file again

async function previewOf(file) {
  if (last.file === file) return last.preview;
  const preview = await streamToBlob(offload('thumb', file, { size: PREVIEW, maxPixels: MAX_PIXELS }));
  last = { file, preview };
  return preview;
}

async function inspect(file, { choice, options }) {
  parseRatio(options.ratio); // a wrong one is said before any decoding
  const info = await imageInfo(file);
  if (info.vector) throw new Error('an SVG: convert it to PNG first');
  const big = info.width && tooBig(info.width, info.height);
  if (big) throw new Error(`${info.label}, ${big.replace('convert', 'crop')}`);
  const out = await outputFor(info, choice);
  if (!(await canWrite(out.mime))) throw new Error(`this browser can't write ${out.label}: pick another format`);
  const preview = await previewOf(file);
  [info.width, info.height] = await imageSize(file, info);
  if (out.animated && info.animated && ANIMATIONS.includes(info.format)) {
    const [{ readFrames }, { animationPlan }] = await Promise.all([import('../../lib/frames.js'), import('../../lib/animate.js')]);
    const anim = await readFrames(file).catch((e) => { throw new Error(`${info.label}: ${e.message}`); });
    if (anim.frames.length > 1) Object.assign(info, { frames: anim.frames.length, kept: animationPlan(anim, {}, out.id).text, animate: {} });
  }
  const notes = imageNotes(info, out.id, options).map((n) => n.replace(/ \(-f [^)]*\)/, '')); // -f is convert's
  return { ...info, preview, out, text: `${info.label}, ${info.width} × ${info.height}. As ${out.label}: ${notes.join('; ')}.` };
}

const ARROWS = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };

/** The preview with the box on it, and the box as text under it (transformOp's `panel`). */
function cropPanel() {
  let image = null; // { width, height, ratio } of the file on show
  let box = null;
  let url = null;
  const img = el('img', { alt: 'preview', draggable: false });
  const shade = el('div', { className: 'crop-shade' }, el('div'));
  const frame = el('div', { className: 'crop-box', tabIndex: 0 },
    ...['n', 's', 'w', 'e', 'nw', 'ne', 'sw', 'se'].map((sides) => el('span', { className: `crop-${sides}` })));
  frame.setAttribute('role', 'group');
  [...frame.children].forEach((h) => { h.dataset.sides = h.className.slice(5); });
  const stage = el('div', { className: 'crop' }, img, shade, frame);
  const area = el('input', { spellcheck: false, autocomplete: 'off', size: 22 });
  const says = el('span', { className: 'muted' });
  const root = el('div', { hidden: true }, stage, row(el('label', {}, 'Area ', area), says));

  const isWhole = () => box.width === image.width && box.height === image.height;

  function draw(error = '') {
    const pct = (v, of) => `${(v / of) * 100}%`;
    for (const e of [frame, shade.firstChild]) {
      Object.assign(e.style, { left: pct(box.x, image.width), top: pct(box.y, image.height), width: pct(box.width, image.width), height: pct(box.height, image.height) });
    }
    area.value = areaText(box);
    frame.setAttribute('aria-label', `crop box ${area.value}: arrow keys move it, Shift and arrow keys resize it`);
    says.textContent = error || (isWhole() ? 'the whole image: drag the sides or corners of the box in' : `of ${image.width} × ${image.height}`);
    says.classList.toggle('error', !!error);
  }

  const change = (to) => { box = to; draw(); };

  area.onchange = () => {
    try {
      change(fitRatio(parseArea(area.value, image.width, image.height), image.ratio));
    } catch (e) {
      draw(e.message);
    }
  };

  frame.onpointerdown = (e) => {
    if (e.button) return;
    e.preventDefault(); // no text selection; so focus by hand
    frame.focus({ preventScroll: true });
    const { sides } = e.target.dataset;
    const from = box;
    const scale = image.width / stage.getBoundingClientRect().width;
    frame.setPointerCapture(e.pointerId);
    frame.onpointermove = (m) => {
      if (m.pointerId !== e.pointerId) return;
      const dx = (m.clientX - e.clientX) * scale, dy = (m.clientY - e.clientY) * scale;
      change(sides ? resizeBox(from, sides, dx, dy, image) : moveBox(from, dx, dy, image));
    };
  };
  frame.onlostpointercapture = () => { frame.onpointermove = null; };

  frame.onkeydown = (e) => {
    const [dx, dy] = ARROWS[e.key] || [];
    if (dx == null || e.ctrlKey || e.altKey || e.metaKey) return;
    e.preventDefault();
    if (!e.shiftKey) return change(moveBox(box, dx, dy, image));
    // The right or bottom side; the top left corner stays put if there's room.
    const to = resizeBox(box, dx ? 'e' : 's', dx, dy, image);
    change({ ...to, x: Math.min(box.x, image.width - to.width), y: Math.min(box.y, image.height - to.height) });
  };

  return {
    el: root,
    show(info, options) {
      const { width, height } = info;
      const ratio = parseRatio(options.ratio);
      // The box stays for another image of the same size (a row of screenshots); for any other it starts again.
      const typed = image && (image.width !== width || image.height !== height) ? '' : options.area;
      const next = fitRatio(typed ? parseArea(typed, width, height) : { x: 0, y: 0, width, height }, ratio);
      image = { width, height, ratio };
      if (url) URL.revokeObjectURL(url);
      img.src = url = URL.createObjectURL(info.preview);
      const enlarge = Math.max(1, SHOWN_MIN / Math.max(width, height));
      img.classList.toggle('tiny', enlarge >= 2);
      stage.style.width = `min(100%, ${(60 * width) / height}vh, ${width * enlarge}px)`;
      stage.style.aspectRatio = `${width} / ${height}`;
      root.hidden = false;
      change(next);
    },
    hide() { root.hidden = true; },
    // The largest box is the starting one: '' lets another shape start from the whole image again.
    options() {
      if (!image) return {};
      const start = fitRatio({ x: 0, y: 0, width: image.width, height: image.height }, image.ratio);
      return { area: areaText(box) === areaText(start) ? '' : areaText(box) };
    },
  };
}

export const mount = transformOp({
  verb: 'Crop',
  choice: { option: 'to', label: 'As', options: [['same', 'the same format'], ...OUTPUTS.filter((o) => o.id !== 'ico').map((o) => [o.id, o.label])] },
  inspect,
  panel: cropPanel,
  outName: (file, info) => convertedName(file.name, info.out.id).replace(/(\.[^.]+)$/, '-crop$1'),
  transform({ file, info, onBytes, options }) {
    const { width, height } = info;
    const whole = { x: 0, y: 0, width, height };
    const crop = fitRatio(options.area ? parseArea(options.area, width, height) : whole, parseRatio(options.ratio));
    return offload('image', file, { type: info.out.id, crop, quality: (options.quality ?? 90) / 100, background: options.background || '', animate: info.animate },
      { onBytes, size: info.animate ? Math.max(file.size, width * height * info.frames) : file.size });
  },
  save: (_, info) => ({ mime: info.out.mime }),
});
