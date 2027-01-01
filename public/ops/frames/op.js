// Op: the frames of an animated GIF, APNG or WebP as an archive of PNGs
// (lib/frames.js): listed with their delays, viewed, saved one at a time or
// extracted all, and shown as a contact sheet. Each frame is the whole picture
// at that moment, combined with the frames before it as a browser plays it;
// --raw gives each frame as stored instead (its own rectangle, often just the
// part that changed). Also the pages of a TIFF (alias `pages`), the previews in a Canon .cr3 and the images
// of an ICO / CUR / ICNS, each its own size; the faces, layers or slices of a DDS texture; the layers and channels of an OpenEXR file; and the layers of an OpenRaster or Photoshop file
// (alias `layers`): its merged image first, then each layer alone on the
// image's canvas (--raw: as stored), groups as folders.
//
// A frame's PNG is made when it's asked for. Drawing frame 30 means drawing
// frames 1 to 29 first, so the reader is `sequential`: the contact sheet and
// "Extract all" go through the frames once, in order. Pages and icons stand
// alone. One that can't be decoded is listed with the reason, not extracted.
import { archiveOp } from '../../core/archive.js';

const secs = (ms) => `${(ms / 1000).toFixed(ms % 1000 && ms < 10000 ? 1 : 0)} s`;
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const sizeOf = (f) => `${f.w} × ${f.h}`;

/** Names made unique: 'a.png', 'a (2).png', … */
function unique(names) {
  const seen = new Map();
  return names.map((n) => {
    const k = (seen.get(n) || 0) + 1;
    seen.set(n, k);
    return k === 1 ? n : n.replace(/\.png$/, ` (${k}).png`);
  });
}

/** An icon file's names: '32x32.png', '16x16@2x.png' (as Apple's iconutil names them), and the bits when two images share a size ('32x32-8bit.png'). */
function iconNames(frames) {
  const base = frames.map((f) => (f.scale === 2 ? `${f.w / 2}x${f.h / 2}@2x` : `${f.w}x${f.h}`));
  const shared = (k) => base.filter((b) => b === k).length > 1;
  return unique(frames.map((f, i) => `${base[i]}${shared(base[i]) && f.bits ? `-${f.bits}bit` : ''}.png`));
}

function animation(anim, raw, num) {
  const n = anim.frames.length;
  const at = (f) => `${sizeOf(f)}${f.x || f.y ? ` at ${f.x},${f.y}` : ''}`;
  const entries = anim.frames.map((f, i) => ({
    name: `frame-${num(i)}.png`,
    size: null,
    index: i,
    // The rectangle the file stores: often only the part that changed.
    cells: [at(f), n > 1 ? `${f.delay} ms` : ''],
    label: anim.lib.frameLabel(anim, i),
  }));
  const { duration, loopText } = anim.lib;
  const summary = [plural(n, 'frame'), sizeOf({ w: anim.width, h: anim.height }), n > 1 && secs(duration(anim)), loopText(anim)];
  const notes = [n === 1 && `a still ${anim.label}`, raw && n > 1 && 'as stored, not combined'];
  return { entries, columns: [{ label: 'Stored' }, { label: 'Delay', num: true }], summary, notes, sequential: !raw };
}

function pages(anim, num) {
  const icons = anim.kind === 'icons';
  const names = icons ? iconNames(anim.frames) : anim.kind === 'images' ? anim.frames.map((f) => `${f.name}.png`) : anim.frames.map((f, i) => `page-${num(i)}.png`);
  const entries = anim.frames.map((f, i) => ({
    name: names[i],
    size: null,
    index: i,
    // Listed, with the reason in the table, but not viewed or extracted.
    special: f.error ? "can't read" : undefined,
    cells: [sizeOf(f), f.stored, f.error || f.note || ''],
    label: anim.lib.frameLabel(anim, i),
  }));
  const n = anim.frames.length;
  const sizes = [...new Set(anim.frames.map(sizeOf))];
  const bad = anim.frames.filter((f) => f.error).length;
  const summary = [anim.group, plural(n, anim.lib.itemName(anim)),
    sizes.length === 1 ? sizes[0] : icons ? `${Math.min(...anim.frames.map((f) => f.w))} to ${anim.width} px` : `up to ${sizeOf({ w: anim.width, h: anim.height })}`,
    bad && `${bad} can't be read (not extracted)`];
  return { entries, columns: [{ label: 'Size' }, { label: 'Stored' }, { label: 'Note' }], summary, notes: [], sequential: false };
}

const percent = (v) => `${Math.round(v * 100)}%`;

function layers(anim) {
  const names = anim.lib.layerPaths(anim).map((n) => `${n}.png`);
  const entries = anim.frames.map((f, i) => ({
    name: names[i],
    size: null,
    index: i,
    special: f.error ? "can't read" : undefined,
    cells: [f.merged ? sizeOf(f) : `${sizeOf(f)}${f.x || f.y ? ` at ${f.x},${f.y}` : ''}`, f.merged ? '' : percent(f.opacity), f.mode,
      f.error || [f.merged && 'all layers combined', f.kind, f.hidden && 'hidden', f.clipped && 'clipped to the layer below',
        f.mask && 'mask not applied'].filter(Boolean).join(', ')],
    label: anim.lib.frameLabel(anim, i),
  }));
  const count = anim.frames.filter((f) => !f.merged).length;
  const hidden = anim.frames.filter((f) => f.hidden).length;
  const bad = anim.frames.filter((f) => f.error).length;
  const summary = [plural(count, 'layer'), sizeOf({ w: anim.width, h: anim.height }), hidden && `${hidden} hidden`, bad && `${bad} can't be read (not extracted)`];
  return { entries, columns: [{ label: 'Size' }, { label: 'Opacity', num: true }, { label: 'Mode' }, { label: 'Note' }], summary, notes: [], sequential: false };
}

export const mount = archiveOp({
  noun: 'image',
  async open(file, { raw = false } = {}) {
    const lib = await import('../../lib/frames.js');
    const anim = { ...(await lib.readFrames(file)), lib };
    const maker = lib.framePngs(anim, { raw });
    const digits = Math.max(2, String(anim.frames.length).length);
    const num = (i) => String(i + 1).padStart(digits, '0');
    const r = anim.kind === 'animation' ? animation(anim, raw, num) : anim.kind === 'layers' ? layers(anim) : pages(anim, num);
    if (raw && anim.kind === 'layers') r.notes.push('each layer as stored, its own size');
    const note = [...r.notes, ...anim.notes].filter(Boolean).join('; ');
    const { entries } = r;
    return {
      entries,
      columns: r.columns,
      summary: `${anim.label}, ${r.summary.filter(Boolean).join(' · ')}`,
      note: note && note[0].toUpperCase() + note.slice(1),
      open: async (entry) => (await maker.png(entry.index)).stream(),
      // Raw frames, pages and icons stand alone: any one can be read without the others.
      sequential: r.sequential,
      async* each() {
        for await (const { index, blob } of maker.all()) yield { entry: entries[index], stream: blob.stream() };
      },
    };
  },
});
