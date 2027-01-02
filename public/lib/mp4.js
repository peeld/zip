// Changes to an MP4 or QuickTime file with nothing re-encoded: cut it shorter,
// drop its sound or its metadata, or take the sound out as an .m4a. The chosen
// samples (coded frames) are copied as they are, and a new index is written,
// at the front, so the result also starts sooner on the web. No DOM.
//
//   const movie = await openMp4(file);      // movie.holds: what its metadata gives away
//   const { blob, start, end } = editMp4(movie, { from: 5, to: 20, sound: false, metadata: false, only: 'sound' });
//
// The result is slices of the file behind a new index: nothing is read until
// it's saved, so the size doesn't matter. A file in fragments comes out whole.
import { boxes, inside, readMoov, topBoxes, view } from './boxes.js';

const ascii = (b, p, n) => String.fromCharCode(...b.subarray(p, p + n));
const MAX_SAMPLES = 20e6;
const MAX_FRAGMENT = 4 << 20;
const LOSSY_LEAD = 0.1; // seconds of sound before a cut, for its decoder to settle; the edit list hides them
// The sound an .m4a can hold.
const M4A = ['mp4a', 'alac', 'Opus', 'fLaC', 'ac-3', 'ec-3', '.mp3'];

// ---------------------------------------------------------------- reading

/** A number that points outside the file's own boxes comes out as a RangeError: say what it means. */
const plain = (e) => (e instanceof RangeError ? new Error('a damaged MP4: its index doesn\'t add up') : e);

export const openMp4 = (file) => open(file).catch((e) => { throw plain(e); });

export function editMp4(movie, options) {
  try {
    return edit(movie, options);
  } catch (e) {
    throw plain(e);
  }
}

async function open(file) {
  const { b, root } = await readMoov(file);
  const v = view(b);
  const mvhd = inside(b, root, 'mvhd');
  if (!mvhd) throw new Error(inside(b, root, 'cmov') ? "a QuickTime file whose index is compressed: this doesn't read those" : 'a damaged MP4: its index has no header');
  const movie = { file, b, root, mvhd, scale: v.getUint32(mvhd.at + (b[mvhd.at] === 1 ? 20 : 12)) || 1000, tracks: [], ftyp: null, extra: [], fragmented: !!inside(b, root, 'mvex') };
  for (const box of boxes(b, root.at, root.end)) if (box.type === 'trak') movie.tracks.push(readTrack(b, box, movie.scale));
  for await (const box of topBoxes(file)) {
    if (box.type !== 'ftyp' && box.type !== 'uuid') continue;
    if (box.size > MAX_FRAGMENT || box.at + box.size > file.size) continue;
    const bytes = new Uint8Array(await file.slice(box.at, box.at + box.size).arrayBuffer());
    if (box.type === 'ftyp') movie.ftyp ??= bytes;
    else movie.extra.push(bytes); // XMP, usually
  }
  if (movie.fragmented) await readFragments(movie);
  for (const t of movie.tracks) finish(t);
  movie.seconds = Math.max(0, ...movie.tracks.map((t) => t.ends));
  movie.holds = holds(movie);
  return movie;
}

/** One track: its sample table, as runs and chunks. Nothing is listed sample by sample but the sizes. */
function readTrack(b, trak, movieScale) {
  const v = view(b);
  const need = (...path) => {
    const box = inside(b, trak, ...path);
    if (!box) throw new Error(`a damaged MP4: a track has no ${path.at(-1)}`);
    return box;
  };
  const tkhd = need('tkhd'), mdhd = need('mdia', 'mdhd'), hdlr = need('mdia', 'hdlr');
  const stbl = need('mdia', 'minf', 'stbl'), stsd = need('mdia', 'minf', 'stbl', 'stsd');
  const table = (type, width) => {
    const box = inside(b, stbl, type);
    if (!box) return null;
    const rows = [];
    for (let p = box.at + 8, n = v.getUint32(box.at + 4); n-- > 0 && p + width <= box.end; p += width) rows.push(p);
    return rows;
  };
  const t = { trak, tkhd, mdhd, stbl, stsd, id: v.getUint32(tkhd.at + (b[tkhd.at] === 1 ? 20 : 12)), kind: ascii(b, hdlr.at + 8, 4),
    scale: v.getUint32(mdhd.at + (b[mdhd.at] === 1 ? 20 : 12)) || 1, entry: [...boxes(b, stsd.at + 8, stsd.end)][0], problem: '', wait: 0, skip: 0, lasts: 0, edits: null };
  if (/^enc[vast]/.test(t.entry?.type || '')) t.problem = 'it is encrypted, with DRM';
  const dref = inside(b, trak, 'mdia', 'minf', 'dinf', 'dref');
  if (dref) for (const d of boxes(b, dref.at + 8, dref.end)) if (!(b[d.at + 3] & 1)) t.problem = 'its pictures or sound are in another file';

  t.times = (table('stts', 8) || []).map((p) => [v.getUint32(p), v.getUint32(p + 4)]);
  t.shifts = table('ctts', 8)?.map((p) => [v.getUint32(p), v.getInt32(p + 4)]) || null;
  t.sync = table('stss', 4)?.map((p) => v.getUint32(p) - 1) || null;
  const stsz = inside(b, stbl, 'stsz');
  if (stsz) {
    t.each = t.says = v.getUint32(stsz.at + 4);
    t.count = v.getUint32(stsz.at + 8);
    if (!t.each) {
      t.count = Math.min(t.count, (stsz.end - stsz.at - 12) >> 2);
      t.sizes = Array.from({ length: t.count }, (_, i) => v.getUint32(stsz.at + 12 + i * 4));
    }
  } else if (inside(b, stbl, 'stz2')) t.problem = 'its index is of a rare kind (stz2)';
  t.sizes ??= [];
  t.each ??= 0;
  t.count ??= 0;
  // QuickTime's plain sound says 1 byte a sample, whatever it is.
  const e = t.entry;
  if (t.kind === 'soun' && t.each === 1 && e && e.at + 28 <= e.end) {
    const version = v.getUint16(e.at + 8);
    if (version === 1 && v.getUint32(e.at + 28) > 1) t.problem = 'its sound is of an old QuickTime kind';
    t.each = version === 1 ? v.getUint32(e.at + 36) : version === 0 ? v.getUint16(e.at + 16) * v.getUint16(e.at + 18) / 8 : 1;
    if (version === 2 || !(t.each >= 1)) t.problem = 'its sound is of an old QuickTime kind';
  }
  const wide = inside(b, stbl, 'co64');
  const at = wide ? table('co64', 8).map((p) => Number(v.getBigUint64(p))) : (table('stco', 4) || []).map((p) => v.getUint32(p));
  const runs = (table('stsc', 12) || []).map((p) => [v.getUint32(p), v.getUint32(p + 4), v.getUint32(p + 8)]);
  t.chunks = [];
  let r = 0, left = t.count;
  for (let i = 0; i < at.length && left > 0 && runs.length; i++) {
    while (r + 1 < runs.length && runs[r + 1][0] <= i + 1) r++;
    const count = Math.min(left, runs[r][1]);
    if (count) t.chunks.push({ at: at[i], count, desc: runs[r][2] });
    left -= count;
  }
  if (left > 0 && t.count) t.problem ||= 'its index is damaged';

  // The edit list: how much of the start to wait (an empty edit) or skip (a codec's run-up).
  const elst = inside(b, trak, 'edts', 'elst');
  if (elst) {
    const big = b[elst.at] === 1, width = big ? 20 : 12;
    t.edits = [];
    for (let p = elst.at + 8, n = v.getUint32(elst.at + 4); n-- > 0 && p + width <= elst.end; p += width) {
      const media = big ? Number(v.getBigInt64(p + 8)) : v.getInt32(p + 4);
      t.edits.push({ lasts: (big ? Number(v.getBigUint64(p)) : v.getUint32(p)) / movieScale, media, speed: v.getInt32(p + width - 4) });
    }
    const real = t.edits.filter((x) => x.media >= 0);
    if (real.length > 1 || real[0]?.speed !== 0x10000) t.cuts = true; // edited in another program: times don't map simply
    for (const x of t.edits) { if (x.media >= 0) break; t.wait += x.lasts; }
    if (real[0]) { t.skip = real[0].media; t.lasts = real[0].lasts; }
  }
  return t;
}

/** The samples of a fragmented file are listed in pieces (`moof`) through it: add them to the tracks. */
async function readFragments(movie) {
  const { file, b: m } = movie;
  const mv = view(m);
  const usual = new Map(); // track → what trex says of its samples
  const mvex = inside(m, movie.root, 'mvex');
  for (const x of boxes(m, mvex.at, mvex.end)) {
    if (x.type === 'trex' && x.at + 24 <= x.end) usual.set(mv.getUint32(x.at + 4), { desc: mv.getUint32(x.at + 8), ticks: mv.getUint32(x.at + 12), size: mv.getUint32(x.at + 16), flags: mv.getUint32(x.at + 20) });
  }
  for (const t of movie.tracks) {
    if (t.each && t.count) t.problem = 'its index is of a rare kind (part whole, part in pieces)';
    t.each = t.says = 0;
    t.now = t.times.reduce((n, [c, d]) => n + c * d, 0);
    if (!t.shifts) t.shifts = t.count ? [[t.count, 0]] : [];
    t.sync ??= Array.from(t.sizes, (_, i) => i);
  }
  const add = (runs, value) => { const last = runs.at(-1); if (last && last[1] === value) last[0]++; else runs.push([1, value]); };
  let total = 0;
  for await (const box of topBoxes(file)) {
    if (box.at + box.size > file.size) throw new Error('the file is cut short: the end is missing');
    if (box.type !== 'moof') continue;
    if (box.size > MAX_FRAGMENT) throw new Error('a damaged MP4: a piece of its index is too big');
    const b = new Uint8Array(await file.slice(box.at, box.at + box.size).arrayBuffer());
    const v = view(b);
    const [root] = boxes(b);
    let end = box.at; // where the last track's data stopped
    for (const traf of root ? boxes(b, root.at, root.end) : []) {
      const tfhd = traf.type === 'traf' && inside(b, traf, 'tfhd');
      if (!tfhd) continue;
      const id = v.getUint32(tfhd.at + 4);
      const t = movie.tracks.find((x) => x.id === id);
      const own = { desc: 1, ticks: 0, size: 0, flags: 0, ...usual.get(id) };
      const f = v.getUint32(tfhd.at) & 0xffffff;
      let p = tfhd.at + 8, base = f & 0x20000 ? box.at : end;
      if (f & 1) { base = Number(v.getBigUint64(p)); p += 8; }
      for (const [bit, name] of [[2, 'desc'], [8, 'ticks'], [16, 'size'], [32, 'flags']]) if (f & bit) { own[name] = v.getUint32(p); p += 4; }
      const tfdt = inside(b, traf, 'tfdt');
      if (t && tfdt) {
        const starts = b[tfdt.at] === 1 ? Number(v.getBigUint64(tfdt.at + 4)) : v.getUint32(tfdt.at + 4);
        if (!t.count) t.now = t.starts = starts;
        else if (starts > t.now) { // a gap: the sample before it lasts through it
          const last = t.times.at(-1);
          last[0]--;
          if (!last[0]) t.times.pop();
          t.times.push([1, last[1] + starts - t.now]);
          t.now = starts;
        }
      }
      let at = base;
      for (const trun of boxes(b, traf.at, traf.end)) {
        if (trun.type !== 'trun') continue;
        const g = v.getUint32(trun.at) & 0xffffff, count = v.getUint32(trun.at + 4);
        let q = trun.at + 8;
        if (g & 1) { at = base + v.getInt32(q); q += 4; }
        const first = g & 4 ? v.getUint32(q) : null;
        if (g & 4) q += 4;
        const step = 4 * [0x100, 0x200, 0x400, 0x800].filter((bit) => g & bit).length;
        if (q + step * count > trun.end || (total += count) > MAX_SAMPLES) throw new Error('a damaged MP4: a piece of its index is too long');
        if (t && count) t.chunks.push({ at, count, desc: own.desc });
        for (let i = 0; i < count; i++) {
          const take = (bit, none) => { if (!(g & bit)) return none; q += 4; return v.getUint32(q - 4); };
          const ticks = take(0x100, own.ticks), size = take(0x200, own.size);
          const flags = take(0x400, i === 0 && first != null ? first : own.flags), shift = take(0x800, 0) | 0;
          at += size;
          if (!t) continue;
          add(t.times, ticks);
          add(t.shifts, shift);
          if (!(flags & 0x10000)) t.sync.push(t.count);
          t.sizes.push(size);
          t.count++;
          t.now += ticks;
        }
      }
      end = at;
    }
  }
  const scaled = movie.tracks.filter((t) => t.count).map((t) => (t.starts || 0) / t.scale);
  const zero = Math.min(...scaled); // a piece of a broadcast starts where the broadcast had got to
  for (const t of movie.tracks) {
    if (t.starts) t.wait += t.starts / t.scale - zero;
    if (t.sync.length === t.count) t.sync = null;
    if (!t.shifts.some(([, s]) => s)) t.shifts = null;
    t.lasts = 0;
  }
}

function finish(t) {
  if (t.count > MAX_SAMPLES && (!t.each || t.kind === 'vide' || t.sync || t.shifts)) { t.count = 0; t.problem = 'its index is damaged'; }
  t.ticks = t.times.reduce((n, [c, d]) => n + c * d, 0);
  // Frames stored out of order are shown later than they're decoded, the last ones too.
  let last = t.ticks;
  if (t.shifts) eachShown(t, (i, shown) => { last = Math.max(last, shown + (t.times.at(-1)?.[1] || 0)); });
  const all = (last - t.skip) / t.scale;
  t.ends = t.count ? t.wait + Math.max(0, t.lasts ? Math.min(all, t.lasts) : all) : 0;
}

/** What the metadata gives away: ['the place', 'the camera', 'the date', …]. */
function holds({ b, root, mvhd, tracks, extra }) {
  const found = new Set();
  const scan = (box) => {
    const text = new TextDecoder('latin1').decode(b.subarray(box.at, box.end));
    if (/\xa9xyz|loci|location|GPS/i.test(text)) found.add('the place it was made');
    if (/\xa9mak|\xa9mod|\.make|\.model|manufacturer/i.test(text)) found.add('the camera');
    if (/\xa9day|creationdate/i.test(text)) found.add('the date');
    if (/\xa9nam|\xa9cmt|\xa9ART|\xa9des|\.title|\.author|\.comment/.test(text)) found.add('a title or comment');
    if (/\xa9too|\xa9swr|\.software/.test(text)) found.add('the program that made it');
  };
  for (const box of boxes(b, root.at, root.end)) {
    if (/^(udta|meta|uuid)$/.test(box.type)) scan(box);
    if (box.type === 'trak') for (const x of boxes(b, box.at, box.end)) if (/^(udta|meta)$/.test(x.type)) scan(x);
  }
  if (view(b).getUint32(mvhd.at + 4 + (b[mvhd.at] === 1 ? 4 : 0))) found.add('the date');
  if (tracks.some((t) => t.kind === 'meta' && t.count)) found.add('notes taken while filming (often the place)');
  if (extra.length) found.add('XMP');
  return [...found];
}

// ---------------------------------------------------------------- choosing

/** Each run cut to the samples [from, to). */
function slice(runs, from, to) {
  const out = [];
  let i = 0;
  for (const [n, value] of runs) {
    const c = Math.min(i + n, to) - Math.max(i, from);
    if (c > 0) out.push([c, value]);
    i += n;
  }
  return out;
}

/** The time (in the track's ticks) sample `i` is decoded at. */
function timeOf(t, i) {
  let at = 0;
  for (const [n, d] of t.times) {
    if (i <= n) return at + i * d;
    at += n * d;
    i -= n;
  }
  return at;
}

/** The sample on at a time in ticks. */
function sampleAt(t, ticks) {
  let i = 0;
  for (const [n, d] of t.times) {
    if (ticks < n * d) return i + Math.max(0, Math.floor(ticks / d));
    ticks -= n * d;
    i += n;
  }
  return t.count;
}

/** Calls fn(i, shown) for every sample: when it's shown, in ticks. */
function eachShown(t, fn) {
  let i = 0, at = 0, r = 0, left = t.shifts?.[0]?.[0] ?? Infinity;
  for (const [n, d] of t.times) {
    for (let k = 0; k < n && i < t.count; k++, i++, at += d) {
      while (left === 0) left = t.shifts[++r]?.[0] ?? Infinity;
      fn(i, at + (t.shifts?.[r]?.[1] ?? 0));
      left--;
    }
  }
}

const inTrack = (t, seconds) => Math.round((seconds - t.wait) * t.scale) + t.skip;
const inMovie = (t, ticks) => (ticks - t.skip) / t.scale + t.wait;

/** The last keyframe shown at or before `ticks` (or the first one): { i, shown }. */
function keyframe(t, ticks) {
  const keys = t.sync && new Set(t.sync);
  let best = null;
  eachShown(t, (i, shown) => {
    if ((!keys || keys.has(i)) && (!best || (shown <= ticks && shown >= best.shown))) best = { i, shown };
  });
  return best || { i: 0, shown: 0 };
}

/** What of a track falls in [start, end): { first, count, skip (ticks hidden at its start), wait, lasts (seconds) }, or null. */
function pick(t, start, end) {
  let wait = Math.max(0, t.wait - start);
  let from = inTrack(t, Math.max(start, t.wait)), to = inTrack(t, Math.min(end, t.ends));
  let lasts = Math.min(end, t.ends) - Math.max(start, t.wait);
  if (!t.count || lasts <= 1e-6) return null;
  let first, last = 0;
  if (t.kind === 'vide' || t.sync || t.shifts) {
    let opens = Infinity; // when its first picture is shown
    first = keyframe(t, from).i;
    eachShown(t, (i, shown) => {
      if (shown < to) last = i + 1;
      if (i >= first && shown >= from) opens = Math.min(opens, shown);
    });
    if (opens > from && opens < to && keyframe(t, from).shown > from) { // nothing to show yet: wait for it
      wait += (opens - from) / t.scale;
      lasts -= (opens - from) / t.scale;
      from = opens;
    }
  } else {
    const plain = t.each > 0 || t.kind !== 'soun';
    first = sampleAt(t, Math.max(0, from - (plain ? 0 : Math.round(LOSSY_LEAD * t.scale))));
    last = sampleAt(t, to - 1) + 1;
  }
  last = Math.min(last, t.count);
  if (last <= first) return null;
  return { first, count: last - first, skip: Math.max(0, from - timeOf(t, first)), wait, lasts };
}

/**
 * Make the new file. Options: `from`, `to` (seconds), `sound: false` and `metadata: false` to leave those out,
 * `only: 'sound'` for an .m4a. Gives { blob, mime, start, end } (seconds: where it was really cut).
 */
function edit(movie, { from = 0, to = null, sound = true, metadata = true, only = '' } = {}) {
  let tracks = movie.tracks.filter((t) => t.count);
  if (only === 'sound') {
    tracks = tracks.filter((t) => t.kind === 'soun').slice(0, 1);
    if (!tracks.length) throw new Error('it has no sound');
    const { type } = tracks[0].entry;
    if (!M4A.includes(type)) throw new Error("its sound isn't of a kind an .m4a holds: audio can write it as WAV, which is as good");
  } else if (!sound) {
    tracks = tracks.filter((t) => t.kind !== 'soun');
    if (!tracks.length) throw new Error('there is nothing but sound in it');
  }
  // Notes taken while filming, and the camera's clock.
  if (!metadata) tracks = tracks.filter((t) => t.kind !== 'meta' && t.kind !== 'tmcd');
  if (!tracks.length) throw new Error('there is nothing in it to keep');
  const bad = tracks.find((t) => t.problem);
  if (bad) throw new Error(`can't change it: ${bad.problem}`);

  const length = Math.max(...tracks.map((t) => t.ends));
  const trim = from > 0 || (to != null && to < length);
  const end = to == null ? length : Math.min(to, length);
  if (from >= length) throw new Error('the start is past the end of it');
  if (end <= from) throw new Error('the end has to come after the start');
  if (trim && tracks.some((t) => t.cuts)) throw new Error("can't trim it: it was cut in another program, which left the parts in and only lists which to play");
  // The pictures decide where it can start: each is a change to the one before, but for the keyframes.
  const lead = tracks.find((t) => t.kind === 'vide');
  const start = from > 0 && lead ? Math.max(0, inMovie(lead, keyframe(lead, inTrack(lead, from) + 1).shown)) : from;

  const rewrite = trim || movie.fragmented;
  const parts = tracks.map((t) => ({ t, ...(rewrite ? pick(t, start, end) : { first: 0, count: t.count, whole: true }) })).filter((x) => x.count);
  if (!parts.length) throw new Error('there is nothing in that part of it');
  for (const x of parts) x.chunks = cutChunks(x, movie.file.size);

  // The data keeps the order it had, so sound and pictures stay side by side.
  const order = parts.flatMap((x) => x.chunks).sort((a, b) => a.at - b.at);
  const pieces = [];
  let size = 0;
  for (const c of order) {
    c.put = size;
    size += c.size;
    const last = pieces.at(-1);
    if (last && last[1] === c.at) last[1] += c.size;
    else pieces.push([c.at, c.at + c.size]);
  }
  const ftyp = only === 'sound' ? box('ftyp', ascii4('M4A '), u32(0), ascii4('M4A '), ascii4('mp42'), ascii4('isom'))
    : movie.fragmented ? box('ftyp', ascii4('isom'), u32(0x200), ascii4('isom'), ascii4('iso2'), ascii4('mp41')) : movie.ftyp || new Uint8Array();
  const extra = metadata && !only ? movie.extra : [];
  const front = ftyp.length + extra.reduce((n, x) => n + x.length, 0);
  const big = size + front + movie.b.length * 2 > 0xf0000000;
  const head = size + 16 > 0xffffffff ? new Uint8Array([0, 0, 0, 1, ...ascii4('mdat'), ...u64(size + 16)]) : new Uint8Array([...u32(size + 8), ...ascii4('mdat')]);
  const how = { movie, parts, rewrite, metadata, only, big };
  const moovSize = writeMoov(how, 0).length; // the same whatever the places in it
  const moov = writeMoov(how, front + moovSize + head.length);
  const mime = only === 'sound' ? 'audio/mp4' : movie.ftyp && ascii(movie.ftyp, 8, 4) !== 'qt  ' ? 'video/mp4' : 'video/quicktime';
  return { blob: new Blob([ftyp, ...extra, moov, head, ...pieces.map(([a, b]) => movie.file.slice(a, b))], { type: mime }), mime, start, end };
}

/** The chunks that hold the samples chosen, cut down to them: { at, count, size, desc }. */
function cutChunks({ t, first, count }, fileSize) {
  const out = [];
  let i = 0;
  const weigh = (a, b) => {
    if (t.each) return (b - a) * t.each;
    let n = 0;
    for (let k = a; k < b; k++) n += t.sizes[k];
    return n;
  };
  for (const c of t.chunks) {
    const a = Math.max(i, first), b = Math.min(i + c.count, first + count);
    if (b > a) {
      const at = c.at + weigh(i, a), size = weigh(a, b);
      if (at + size > fileSize) throw new Error("can't change it: the file is cut short, or damaged");
      out.push({ at, count: b - a, size, desc: c.desc });
    }
    i += c.count;
    if (i >= first + count) break;
  }
  return out;
}

// ---------------------------------------------------------------- writing

const u32 = (n) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const u64 = (n) => [...u32(Math.floor(n / 2 ** 32)), ...u32(n % 2 ** 32)];
const ascii4 = (s) => Array.from(s, (c) => c.charCodeAt(0));

function box(type, ...parts) {
  const size = parts.reduce((n, p) => n + p.length, 8);
  const out = new Uint8Array(size);
  out.set([...u32(size), ...ascii4(type)]);
  let at = 8;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

/** A box of a count, then rows of numbers of `width` bytes. */
function list(type, version, rows, width = 4) {
  const n = rows.length * (rows[0]?.length || 0);
  const out = new Uint8Array(8 + n * width);
  const v = view(out);
  out[0] = version;
  v.setUint32(4, rows.length);
  let p = 8;
  for (const r of rows) for (const x of r) { if (width === 8) v.setBigUint64(p, BigInt(x)); else v.setUint32(p, x); p += width; }
  return box(type, out);
}

/** A copy of an mvhd, tkhd or mdhd with another length (null: as it is), and no dates if they're to go. */
function header(b, { type, at, end }, lasts, metadata) {
  const out = b.slice(at, end);
  const v = view(out);
  const wide = out[0] === 1;
  if (!metadata) out.fill(0, 4, wide ? 20 : 12);
  if (lasts != null) {
    const p = (wide ? 24 : 16) + (type === 'tkhd' ? 4 : 0);
    if (wide) v.setBigUint64(p, BigInt(lasts));
    else v.setUint32(p, Math.min(lasts, 0xffffffff));
  }
  if (type === 'tkhd') out[3] |= 1; // in use
  return box(type, out);
}

const copy = (b, { type, at, end }) => box(type, b.subarray(at, end));

function writeMoov(how, dataAt) {
  const { movie: { b, root, mvhd, scale }, parts, rewrite, metadata, only } = how;
  const kept = new Set(parts.map((x) => x.t.id));
  const ticks = (s) => Math.round(s * scale);
  const lasts = rewrite ? Math.max(...parts.map((x) => ticks(x.wait) + ticks(x.lasts)))
    : ticks(Math.max(...parts.map((x) => x.t.ends)));
  const out = [header(b, mvhd, lasts, metadata)];
  for (const x of boxes(b, root.at, root.end)) {
    if (x.type === 'trak') {
      const part = parts.find((y) => y.t.trak.at === x.at);
      if (part) out.push(writeTrack(how, part, kept, dataAt, ticks));
    } else if (!/^(mvhd|mvex|iods|free|skip)$/.test(x.type) && metadata) out.push(copy(b, x));
  }
  return box('moov', ...out);
}

function writeTrack(how, part, kept, dataAt, ticks) {
  const { movie: { b }, rewrite, metadata, only } = how;
  const v = view(b);
  const { t } = part;
  const out = [];
  for (const x of boxes(b, t.trak.at, t.trak.end)) {
    if (x.type === 'tkhd') {
      out.push(header(b, x, rewrite ? ticks(part.wait) + ticks(part.lasts) : null, metadata));
      if (rewrite) {
        const rows = [...(ticks(part.wait) ? [[ticks(part.wait), 0xffffffff, 0x10000]] : []), [ticks(part.lasts), part.skip, 0x10000]];
        out.push(box('edts', list('elst', 0, rows)));
      }
    } else if (x.type === 'edts') {
      if (!rewrite) out.push(copy(b, x));
    } else if (x.type === 'tref') {
      // Only to tracks that are still there.
      const refs = [];
      for (const r of boxes(b, x.at, x.end)) {
        const ids = [];
        for (let p = r.at; p + 4 <= r.end; p += 4) if (kept.has(v.getUint32(p))) ids.push(...u32(v.getUint32(p)));
        if (ids.length) refs.push(box(r.type, ids));
      }
      if (refs.length) out.push(box('tref', ...refs));
    } else if (x.type === 'mdia') {
      const inner = [];
      for (const y of boxes(b, x.at, x.end)) {
        if (y.type === 'mdhd') inner.push(header(b, y, rewrite ? slice(t.times, part.first, part.first + part.count).reduce((n, [c, d]) => n + c * d, 0) : null, metadata));
        else if (y.type === 'hdlr' && !metadata) inner.push(box('hdlr', b.subarray(y.at, y.at + 24), [0])); // its name can be the maker's
        else if (y.type === 'minf') {
          inner.push(box('minf', ...[...boxes(b, y.at, y.end)].map((z) => (z.type === 'stbl' ? writeTable(how, part, dataAt) : copy(b, z)))));
        } else if (metadata || y.type === 'elng') inner.push(copy(b, y));
      }
      out.push(box('mdia', ...inner));
    } else if (metadata || x.type === 'tapt') out.push(copy(b, x));
  }
  return box('trak', ...out);
}

function writeTable({ movie: { b }, rewrite, only, big }, { t, first, count, chunks }, dataAt) {
  const end = first + count;
  const out = [only === 'sound' ? plainSound(b, t.stsd) : copy(b, t.stsd), list('stts', 0, slice(t.times, first, end))];
  if (t.shifts) {
    const rows = slice(t.shifts, first, end);
    out.push(list('ctts', rows.some(([, s]) => s < 0) ? 1 : 0, rows));
  }
  if (t.sync) out.push(list('stss', 0, t.sync.filter((i) => i >= first && i < end).map((i) => [i - first + 1])));
  const runs = [];
  chunks.forEach((c, i) => { const last = runs.at(-1); if (!last || last[1] !== c.count || last[2] !== c.desc) runs.push([i + 1, c.count, c.desc]); });
  out.push(list('stsc', 0, runs));
  const sizes = new Uint8Array(12 + (t.each ? 0 : count * 4));
  view(sizes).setUint32(4, t.each ? t.says : 0);
  view(sizes).setUint32(8, count);
  if (!t.each) for (let i = 0; i < count; i++) view(sizes).setUint32(12 + i * 4, t.sizes[first + i]);
  out.push(box('stsz', sizes), list(big ? 'co64' : 'stco', 0, chunks.map((c) => [dataAt + c.put]), big ? 8 : 4));
  // The rest describes samples by number: right only while they're all there.
  if (!rewrite) for (const x of boxes(b, t.stbl.at, t.stbl.end)) if (!/^(stsd|stts|ctts|stss|stsc|stsz|stco|co64|free|skip)$/.test(x.type)) out.push(copy(b, x));
  return box('stbl', ...out);
}

/** A sound description as an .m4a has it: QuickTime's has more fields, and wraps the codec's header in a `wave` box. */
function plainSound(b, stsd) {
  const v = view(b);
  const entries = [...boxes(b, stsd.at + 8, stsd.end)].map((e) => {
    const version = e.at + 28 <= e.end ? v.getUint16(e.at + 8) : 0;
    const skip = { 1: 44, 2: 64 }[version];
    if (!skip || e.at + skip > e.end) return copy(b, e);
    const all = [...boxes(b, e.at + skip, e.end)];
    const wave = all.find((x) => x.type === 'wave');
    const own = [...all, ...(wave ? boxes(b, wave.at, wave.end) : [])].find((x) => ['esds', 'alac', 'dOps', 'dfLa', 'dac3', 'dec3'].includes(x.type));
    const fixed = b.slice(e.at, e.at + 28);
    fixed.fill(0, 8, 16);
    if (version === 2) { // its own fields say the channels and rate; these are fillers
      view(fixed).setUint16(16, v.getUint32(e.at + 40));
      view(fixed).setUint32(24, Math.min(65535, v.getFloat64(e.at + 32)) * 65536);
    }
    view(fixed).setUint32(20, 0);
    return box(e.type, fixed, ...(own ? [copy(b, own)] : []));
  });
  return box('stsd', b.subarray(stsd.at, stsd.at + 8), ...entries);
}
