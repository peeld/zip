// Op: the frames of an animated GIF, APNG or WebP as an archive of PNGs
// (lib/frames.js): listed with their delays, viewed, saved one at a time or
// extracted all, and shown as a contact sheet. Each frame is the whole picture
// at that moment, combined with the frames before it as a browser plays it;
// --raw gives each frame as stored instead (its own rectangle, often just the
// part that changed).
//
// A frame's PNG is made when it's asked for. Drawing frame 30 means drawing
// frames 1 to 29 first, so the reader is `sequential`: the contact sheet and
// "Extract all" go through the frames once, in order.
import { archiveOp } from '../../core/archive.js';

const secs = (ms) => `${(ms / 1000).toFixed(ms % 1000 && ms < 10000 ? 1 : 0)} s`;

export const mount = archiveOp({
  noun: 'animation',
  async open(file, { raw = false } = {}) {
    const { readFrames, framePngs, duration, loopText } = await import('../../lib/frames.js');
    const anim = await readFrames(file);
    const maker = framePngs(anim, { raw });
    const n = anim.frames.length;
    const digits = Math.max(2, String(n).length);
    const num = (i) => String(i + 1).padStart(digits, '0');
    const at = (f) => `${f.w} × ${f.h}${f.x || f.y ? ` at ${f.x},${f.y}` : ''}`;
    const entries = anim.frames.map((f, i) => ({
      name: `frame-${num(i)}.png`,
      size: null,
      index: i,
      // The rectangle the file stores: often only the part that changed.
      cells: [at(f), n > 1 ? `${f.delay} ms` : ''],
      label: n > 1 ? `${num(i)} · ${f.delay} ms` : num(i),
    }));
    const summary = [`${n} frame${n === 1 ? '' : 's'}`, `${anim.width} × ${anim.height}`,
      n > 1 && secs(duration(anim)), loopText(anim)].filter(Boolean).join(' · ');
    const note = [n === 1 && `a still ${anim.label}`, raw && n > 1 && 'as stored, not combined', ...anim.notes].filter(Boolean).join('; ');
    const open = async (entry) => (await maker.png(entry.index)).stream();
    return {
      entries,
      columns: [{ label: 'Stored' }, { label: 'Delay', num: true }],
      summary: `${anim.label}, ${summary}`,
      note: note && note[0].toUpperCase() + note.slice(1),
      open,
      // Raw frames stand alone: any one can be read without the others.
      sequential: !raw,
      async* each() {
        for await (const { index, blob } of maker.all()) yield { entry: entries[index], stream: blob.stream() };
      },
    };
  },
});
