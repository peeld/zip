// What a video file is, from its headers: container, codec, size, frame rate,
// length, and each sound and subtitle track. No DOM.
//
//   const info = await videoInfo(file);
//   // { format: 'mp4', label: 'MP4', mime, seconds (null: not known), bitrate, video (the first picture track, or null),
//   //   tracks: [{ kind: 'video', codec, width, height, turn, shown, fps, varies, depth, transfer, encrypted },
//   //            { kind: 'sound', codec, channels, rate, bitrate, language }, { kind: 'text', codec, language }], notes }
//
// MP4 and QuickTime here, WebM and Matroska in lib/mkv.js. Only headers are
// read, so a file of any size is quick.
import { boxes, inside, readMoov, topBoxes, view, SOUND_CODECS } from './boxes.js';
import { channelsText, timeText } from './audio.js';

const ascii = (b, p, n) => String.fromCharCode(...b.subarray(p, p + n));
const MAX_FRAGMENTS = 20000; // each is a read: hours of video
const MAX_FRAGMENT = 4 << 20;

const VIDEO_CODECS = { avc1: 'H.264', avc3: 'H.264', hvc1: 'HEVC', hev1: 'HEVC', dvh1: 'HEVC (Dolby Vision)', dvhe: 'HEVC (Dolby Vision)', av01: 'AV1', vp08: 'VP8', vp09: 'VP9',
  mp4v: 'MPEG-4 Part 2', s263: 'H.263', h263: 'H.263', jpeg: 'Motion JPEG', mjpa: 'Motion JPEG', mjpb: 'Motion JPEG', apcn: 'ProRes 422', apch: 'ProRes 422 HQ',
  apcs: 'ProRes 422 LT', apco: 'ProRes 422 Proxy', ap4h: 'ProRes 4444', ap4x: 'ProRes 4444 XQ' };
const MORE_SOUND = { ...SOUND_CODECS, sowt: 'PCM', twos: 'PCM', lpcm: 'PCM', ipcm: 'PCM', in24: 'PCM', in32: 'PCM', fl32: 'PCM (float)', 'raw ': 'PCM', samr: 'AMR', sawb: 'AMR-WB', ulaw: 'µ-law', alaw: 'A-law' };
const TEXT_CODECS = { tx3g: 'timed text', 'text': 'timed text', wvtt: 'WebVTT', stpp: 'TTML', c608: 'closed captions', c708: 'closed captions' };
// MPEG-4's own codec numbers, in an `esds` box.
const OBJECTS = { 0x60: 'MPEG-2', 0x61: 'MPEG-2', 0x62: 'MPEG-2', 0x63: 'MPEG-2', 0x64: 'MPEG-2', 0x65: 'MPEG-2', 0x69: 'MP3', 0x6a: 'MPEG-1', 0x6b: 'MP3', 0x6c: 'Motion JPEG' };

export async function videoInfo(file) {
  const info = { format: '', label: '', mime: 'video/mp4', seconds: null, bitrate: 0, video: null, tracks: [], notes: [] };
  const b = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) {
    info.mime = 'video/webm';
    await (await import('./mkv.js')).readMkv(file, info, config);
  } else if (/^(ftyp|moov|mdat|wide|free|skip)$/.test(ascii(b, 4, 4))) { // the oldest QuickTime files have no ftyp
    const brand = ascii(b, 4, 4) === 'ftyp' ? ascii(b, 8, 4) : 'qt  ';
    Object.assign(info, brand === 'qt  ' ? { format: 'mov', label: 'QuickTime' } : { format: 'mp4', label: brand.startsWith('3g') ? '3GPP' : 'MP4' });
    await readMp4(file, info);
  } else throw new Error('not a video this can read: it takes MP4, QuickTime, WebM and Matroska');
  info.video = info.tracks.find((t) => t.kind === 'video') || null;
  if (info.seconds) info.bitrate = Math.round(file.size * 8 / info.seconds);
  if (info.tracks.some((t) => t.encrypted)) info.notes.push('encrypted, with DRM');
  return info;
}

async function readMp4(file, info) {
  const { b, root } = await readMoov(file);
  const v = view(b);
  const has = (box, n) => box && box.at + n <= box.end;
  /** { scale, ticks } of an mvhd or mdhd box. */
  const clock = (box) => {
    if (!has(box, 20)) return { scale: 0, ticks: 0 };
    const wide = b[box.at] === 1;
    if (wide && !has(box, 32)) return { scale: 0, ticks: 0 };
    const ticks = wide ? Number(v.getBigUint64(box.at + 24)) : v.getUint32(box.at + 16);
    return { scale: v.getUint32(box.at + (wide ? 20 : 12)), ticks: ticks >= (wide ? 2 ** 63 : 2 ** 32 - 1) ? 0 : ticks };
  };
  const movie = clock(inside(b, root, 'mvhd'));
  if (movie.scale && movie.ticks) info.seconds = movie.ticks / movie.scale;
  else if (inside(b, root, 'cmov')) throw new Error("a QuickTime file whose index is compressed: this doesn't read those");

  const byId = new Map();
  const chapters = new Set();
  for (const trak of boxes(b, root.at, root.end)) {
    if (trak.type !== 'trak') continue;
    const hdlr = inside(b, trak, 'mdia', 'hdlr');
    const tkhd = inside(b, trak, 'tkhd');
    const kind = has(hdlr, 12) && { vide: 'video', soun: 'sound', sbtl: 'text', subt: 'text', text: 'text', clcp: 'text' }[ascii(b, hdlr.at + 8, 4)];
    const stsd = inside(b, trak, 'mdia', 'minf', 'stbl', 'stsd');
    const [entry] = stsd ? boxes(b, stsd.at + 8, stsd.end) : [];
    if (!kind || !entry || !has(tkhd, b[tkhd?.at] === 1 ? 96 : 84)) continue;
    const mdhd = inside(b, trak, 'mdia', 'mdhd');
    const track = { kind, language: language(b, mdhd) };
    const wide = b[tkhd.at] === 1;
    const id = v.getUint32(tkhd.at + (wide ? 20 : 12));
    const chap = inside(b, trak, 'tref', 'chap');
    if (chap) for (let p = chap.at; p + 4 <= chap.end; p += 4) chapters.add(v.getUint32(p));
    const stbl = inside(b, trak, 'mdia', 'minf', 'stbl');
    const times = { ...clock(mdhd), ...sampleTimes(b, stbl), bytes: sampleBytes(b, stbl) };
    describe(b, entry, track);
    if (kind === 'video') track.turn = turned(v, tkhd.at + (wide ? 52 : 40));
    byId.set(id, { track, times });
  }
  const mvex = inside(b, root, 'mvex');
  const cut = mvex ? await fragments(file, b, mvex, byId) : false;
  for await (const box of topBoxes(file)) {
    if (box.at + box.size > file.size) { info.notes.push('cut short: the end is missing'); break; }
    if (mvex && box.type === 'moof') break; // fragments() has been through the rest
  }
  if (cut && !info.notes.length) info.notes.push('cut short: the end is missing');
  for (const [id, { track, times }] of byId) {
    if (chapters.has(id)) { info.chapters = true; continue; } // a text or picture track that only names the chapters
    const seconds = times.scale && times.spent / times.scale;
    if (track.kind === 'video' && times.count > 1 && seconds) {
      track.fps = times.count / seconds;
      track.varies = varies(times);
    }
    if (track.kind === 'sound' && seconds && times.bytes) track.bitrate = Math.round(times.bytes * 8 / seconds);
    if (!(movie.ticks && movie.scale) && seconds > (info.seconds || 0)) info.seconds = seconds;
    info.tracks.push(track);
  }
}

/** What a sample description says of its track. */
function describe(b, entry, track) {
  const v = view(b);
  const fits = (n) => entry.at + n <= entry.end;
  let type = entry.type;
  // Where the boxes inside start: after the fixed fields, which QuickTime has more of for sound.
  let skip = 78;
  if (track.kind === 'sound') {
    const version = fits(28) ? v.getUint16(entry.at + 8) : 0;
    skip = { 1: 44, 2: 64 }[version] || 28;
  }
  const sub = (name) => (fits(skip) ? [...boxes(b, entry.at + skip, entry.end)].find((x) => x.type === name) : undefined);
  const sinf = /^enc[va]$/.test(type) && sub('sinf');
  if (sinf) {
    track.encrypted = true;
    const frma = inside(b, sinf, 'frma');
    if (frma && frma.at + 4 <= frma.end) type = ascii(b, frma.at, 4);
  }
  const esds = sub('esds') || (sub('wave') && inside(b, sub('wave'), 'esds'));
  const names = { video: VIDEO_CODECS, sound: MORE_SOUND, text: TEXT_CODECS }[track.kind];
  const mpeg4 = esds && readEsds(b, esds);
  track.codec = (mpeg4 && OBJECTS[mpeg4.type]) || names[type] || type.trim();
  if (track.kind === 'video') {
    Object.assign(track, fits(28) ? { width: v.getUint16(entry.at + 24), height: v.getUint16(entry.at + 26) } : { width: 0, height: 0 });
    const pasp = sub('pasp');
    if (pasp && pasp.at + 8 <= pasp.end) {
      const h = v.getUint32(pasp.at), w = v.getUint32(pasp.at + 4);
      if (h && w && Math.abs(h / w - 1) > 0.01) track.shown = Math.round(track.width * h / w);
    }
    for (const name of ['avcC', 'hvcC', 'av1C', 'vpcC']) {
      const box = sub(name);
      if (box) Object.assign(track, config(name, b.subarray(box.at, box.end)));
    }
    const colr = sub('colr');
    if (colr && colr.at + 8 <= colr.end && /^ncl[xc]$/.test(ascii(b, colr.at, 4))) track.transfer = v.getUint16(colr.at + 6);
  } else if (track.kind === 'sound' && fits(28)) {
    const v2 = skip === 64 && fits(44);
    track.channels = v2 ? v.getUint32(entry.at + 40) : v.getUint16(entry.at + 16);
    track.rate = v2 ? Math.round(v.getFloat64(entry.at + 32)) : v.getUint32(entry.at + 24) >>> 16;
    if (/^AMR/.test(track.codec)) track.channels = 1;
    // Writers often put 2 channels above, whatever there are: AAC's own header knows.
    if (track.codec === 'AAC' && mpeg4?.setup) Object.assign(track, aacSetup(mpeg4.setup));
  }
}

/** The bits a colour has ({ depth }, and { transfer }), from a codec's own header. */
function config(name, c) {
  if (name === 'hvcC' && c.length > 17) return { depth: (c[17] & 7) + 8 };
  if (name === 'av1C' && c.length > 2) return { depth: c[2] & 0x40 ? (c[2] & 0x20 ? 12 : 10) : 8 };
  if (name === 'vpcC' && c.length > 8) return { depth: c[6] >> 4, transfer: c[8] };
  if (name === 'avcC' && [100, 110, 122, 244].includes(c[1])) {
    // After the two lists of parameter sets; older writers leave it out.
    let p = 5;
    for (const mask of [31, 255]) {
      let n = c[p++] & mask;
      while (n-- && p + 2 <= c.length) p += 2 + ((c[p] << 8) | c[p + 1]);
    }
    if (p + 1 < c.length) return { depth: (c[p + 1] & 7) + 8 };
  }
  return {};
}

/** An esds box: { type (the codec's number), setup (its own header) }. Descriptor 3, 4 inside it, 5 inside that. */
function readEsds(b, { at, end }) {
  let p = at + 4;
  const open = (tag) => {
    if (b[p++] !== tag) return false;
    while (p < end && b[p] & 0x80) p++; // its length, in 1 to 4 bytes
    p++;
    return p < end;
  };
  if (!open(3)) return null;
  const flags = b[p + 2];
  p += 3 + (flags & 0x80 ? 2 : 0) + (flags & 0x20 ? 2 : 0);
  if (flags & 0x40 || !open(4)) return null; // 0x40: it names another file
  const type = b[p];
  p += 13;
  return { type, setup: open(5) ? b.subarray(p, end) : null };
}

/** The channels and rate in AAC's header (AudioSpecificConfig), where it gives them. */
function aacSetup(c) {
  let at = 0;
  const bits = (n) => { let x = 0; while (n--) { x = x * 2 + ((c[at >> 3] >> (7 - (at & 7))) & 1); at++; } return x; };
  const RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
  const rate = () => { const i = bits(4); return i === 15 ? bits(24) : RATES[i]; };
  let kind = bits(5);
  if (kind === 31) kind = 32 + bits(6);
  let hz = rate();
  const n = bits(4);
  if (kind === 5 || kind === 29) hz = rate(); // HE-AAC: the rate it's played at
  const channels = kind === 29 && n === 1 ? 2 : [0, 1, 2, 3, 4, 5, 6, 8][n];
  return { ...(channels && { channels }), ...(hz && { rate: hz }) };
}

/** How far the picture is turned to show it, clockwise: 0, 90, 180 or 270. */
function turned(v, at) {
  const deg = Math.atan2(v.getInt32(at + 4), v.getInt32(at)) * 180 / Math.PI;
  return (Math.round(deg / 90) * 90 + 360) % 360;
}

/** An mdhd's language: three letters, 5 bits each. */
function language(b, mdhd) {
  const at = mdhd && mdhd.at + (b[mdhd.at] === 1 ? 32 : 20);
  const n = at && at + 2 <= mdhd.end ? (b[at] << 8) | b[at + 1] : 0;
  return n < 0x400 || n === 0x7fff ? '' : String.fromCharCode(...[10, 5, 0].map((s) => ((n >> s) & 31) + 0x60)); // below: an old Macintosh number
}

/** How long the frames last: { count, spent (ticks in all), lasts: Map(ticks → frames) }. */
function sampleTimes(b, stbl) {
  const out = { count: 0, spent: 0, lasts: new Map() };
  const stts = stbl && inside(b, stbl, 'stts');
  if (stts) {
    const v = view(b);
    for (let p = stts.at + 8; p + 8 <= stts.end; p += 8) lasting(out, v.getUint32(p), v.getUint32(p + 4));
  }
  return out;
}
function lasting(times, n, ticks) {
  times.count += n;
  times.spent += n * ticks;
  times.lasts.set(ticks, (times.lasts.get(ticks) || 0) + n);
}

function sampleBytes(b, stbl) {
  const stsz = stbl && inside(b, stbl, 'stsz');
  if (!stsz || stsz.at + 12 > stsz.end) return 0;
  const v = view(b);
  const each = v.getUint32(stsz.at + 4), n = v.getUint32(stsz.at + 8);
  if (each) return each * n;
  let sum = 0;
  for (let p = stsz.at + 12, i = 0; i < n && p + 4 <= stsz.end; i++, p += 4) sum += v.getUint32(p);
  return sum;
}

/** Whether the frame rate varies: over 1 in 100 frames lasts a tenth longer or shorter than the rest (or a tick: 29.97 fps in ms is 33, 33, 34). */
function varies({ count, spent, lasts }) {
  const usual = spent / count;
  let odd = 0;
  for (const [ticks, n] of lasts) if (Math.abs(ticks - usual) > Math.max(1, usual / 10)) odd += n;
  return odd > Math.max(1, count / 100); // the last frame often is
}

/** A fragmented file keeps its frames' times in pieces (`moof`) all through it. Adds them up; true if the file is cut off. */
async function fragments(file, moov, mvex, byId) {
  const usual = new Map(); // track → what a frame lasts and weighs, unless its fragment says
  const mv = view(moov);
  for (const x of boxes(moov, mvex.at, mvex.end)) {
    if (x.type === 'trex' && x.at + 20 <= x.end) usual.set(mv.getUint32(x.at + 4), { ticks: mv.getUint32(x.at + 12), bytes: mv.getUint32(x.at + 16) });
  }
  let n = 0;
  for await (const box of topBoxes(file)) {
    if (box.at + box.size > file.size) return true;
    if (box.type !== 'moof') continue;
    if (++n > MAX_FRAGMENTS || box.size > MAX_FRAGMENT) return false;
    const b = new Uint8Array(await file.slice(box.at, box.at + box.size).arrayBuffer());
    const [root] = boxes(b);
    if (!root) return true;
    const v = view(b);
    for (const traf of boxes(b, root.at, root.end)) {
      const tfhd = traf.type === 'traf' && inside(b, traf, 'tfhd');
      if (!tfhd) continue;
      const times = byId.get(v.getUint32(tfhd.at + 4))?.times;
      if (!times) continue;
      const own = { ...usual.get(v.getUint32(tfhd.at + 4)) };
      const flags = v.getUint32(tfhd.at) & 0xffffff;
      let p = tfhd.at + 8 + (flags & 1 ? 8 : 0) + (flags & 2 ? 4 : 0);
      if (flags & 8) { own.ticks = v.getUint32(p); p += 4; }
      if (flags & 16) own.bytes = v.getUint32(p);
      for (const trun of boxes(b, traf.at, traf.end)) {
        if (trun.type !== 'trun') continue;
        const f = v.getUint32(trun.at) & 0xffffff, count = v.getUint32(trun.at + 4);
        const step = 4 * [0x100, 0x200, 0x400, 0x800].filter((bit) => f & bit).length;
        let q = trun.at + 8 + (f & 1 ? 4 : 0) + (f & 4 ? 4 : 0);
        if (!(f & 0x300)) { // nothing said frame by frame
          lasting(times, count, own.ticks || 0);
          times.bytes += count * (own.bytes || 0);
          continue;
        }
        for (let i = 0; i < count && q + step <= trun.end; i++, q += step) {
          lasting(times, 1, f & 0x100 ? v.getUint32(q) : own.ticks || 0);
          times.bytes += f & 0x200 ? v.getUint32(q + (f & 0x100 ? 4 : 0)) : own.bytes || 0;
        }
      }
    }
  }
  return false;
}

// ---------------------------------------------------------------- in words

const rateText = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)} Mb/s` : `${Math.round(n / 1000)} kb/s`);
const fpsText = ({ fps, varies: odd }) => fps && (odd ? `about ${Math.round(fps)} fps (it varies)` : `${Number(fps.toFixed(2))} fps`);

/** "1080 × 1920" as it's shown: turned, and at its real shape where the pixels aren't square. */
function sizeText({ width, height, turn, shown }) {
  const side = (w) => (turn % 180 ? `${height} × ${w}` : `${w} × ${height}`);
  return width && height ? side(width) + (shown ? ` (shown as ${side(shown)})` : '') : '';
}

/** "HEVC, 10-bit, HDR". */
const pictureText = (t) => [t.codec, t.depth > 8 && `${t.depth}-bit`, (t.transfer === 16 || t.transfer === 18) && 'HDR'].filter(Boolean).join(', ');

/** "H.264, 1920 × 1080, 29.97 fps, 1:12, 8.1 Mb/s". */
export const videoDetails = ({ video, seconds, bitrate }) => [video && pictureText(video), video && sizeText(video), video && fpsText(video),
  seconds != null && timeText(seconds), bitrate && rateText(bitrate)].filter(Boolean).join(', ');

/** The same, after the container: "MP4, H.264, …". */
export const videoText = (info) => [info.label, videoDetails(info)].filter(Boolean).join(', ');

function languageText(code) {
  if (!code || code === 'und') return '';
  try {
    return new Intl.DisplayNames(['en'], { type: 'language' }).of(code);
  } catch {
    return code;
  }
}

/** Every track but the picture, a line each: "Sound: AAC, stereo, 48000 Hz, 128 kb/s, English". */
export const trackTexts = (info) => info.tracks.filter((t) => t !== info.video).map((t) => {
  const what = t.kind === 'sound' ? [t.codec, t.channels && channelsText(t.channels), t.rate && `${t.rate} Hz`, t.bitrate && rateText(t.bitrate)]
    : t.kind === 'text' ? [t.codec] : [pictureText(t), sizeText(t), fpsText(t)];
  const label = { sound: 'Sound', text: 'Subtitles', video: 'Another picture' }[t.kind];
  return `${label}: ${[...what, languageText(t.language), t.name && `“${t.name.slice(0, 100)}”`].filter(Boolean).join(', ')}`;
});

// ---------------------------------------------------------------- stills

export const MAX_STILLS = 1000; // they're held in memory until they're saved

/** Seconds from '1:23.5', '1:02:03', '83.5' or '83.5s'. */
export function parseTime(text) {
  const m = /^(?:(?:(\d+):)?(\d+):)?(\d+(?:\.\d*)?|\.\d+)\s*s?$/i.exec(String(text).trim());
  if (!m || (m[2] != null && Number(m[3]) >= 60) || (m[1] != null && Number(m[2]) >= 60)) throw new Error(`'${text}' isn't a time: type 83.5 or 1:23.5`);
  return Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3]);
}

/** '1:23.50', '1:02:03.00': what parseTime reads. Cut off, not rounded up, so it's never past the end. */
export function clockText(seconds) {
  const c = Math.floor(seconds * 100 + 1e-6), two = (n) => String(n).padStart(2, '0');
  const h = Math.floor(c / 360000), m = Math.floor(c / 6000) % 60;
  return `${h ? `${h}:${two(m)}` : m}:${two(Math.floor(c / 100) % 60)}.${two(c % 100)}`;
}

/** 'clip-00-01-23.50.png': names that sort by time. */
export function stillName(fileName, seconds, ext) {
  const [s, m, h = '0'] = clockText(seconds).split(':').reverse();
  return `${fileName.replace(/\.[^.]+$/, '')}-${[h, m, s].map((x, i) => x.padStart(i === 2 ? 5 : 2, '0')).join('-')}.${ext}`;
}

/** The times of a still every `step` seconds, from the first frame. */
export function stillTimes(seconds, step) {
  if (!(step >= 0.01)) throw new Error('the gap between frames must be 0.01 s or more');
  const n = Math.max(1, Math.ceil(seconds / step - 1e-6));
  if (n > MAX_STILLS) throw new Error(`that would be ${n.toLocaleString('en')} frames, and ${MAX_STILLS.toLocaleString('en')} is the most: try every ${Math.ceil(seconds / MAX_STILLS * 100) / 100} s`);
  return Array.from({ length: n }, (_, i) => i * step);
}
