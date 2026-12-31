// What an audio file is, from its headers: format, codec, channels, rate,
// bits, length, tags. And what `audio` will make of it (audioPlan). No DOM.
//
//   const info = await audioInfo(file);
//   // { format: 'wav', label: 'WAVE', codec: 'PCM', channels: 2, rate: 44100, bits: 16, float: false,
//   //   frames, seconds, about (seconds is an estimate), bitrate, lossless, mask, tags, picture, notes, src }
//
// `src` says how lib/pcm.js reads the samples: { kind: 'pcm', … } for WAVE, AIFF
// and AU, { kind: 'flac' } for FLAC. It's null for what only the browser can
// decode (MP3, AAC, Ogg, …): see core/decode-audio.js.
// Nothing but headers is read, so a file of any size is quick.

const ascii = (b, p, n) => String.fromCharCode(...b.subarray(p, p + n));
const view = (b) => new DataView(b.buffer, b.byteOffset, b.byteLength);
const read = async (file, at, n) => new Uint8Array(await file.slice(at, at + n).arrayBuffer());
const syncsafe = (b, p) => (b[p] << 21) | (b[p + 1] << 14) | (b[p + 2] << 7) | b[p + 3];

const HEAD = 64 << 10;
const MAX_META = 32 << 20; // tags with pictures in them, an MP4's moov

/** The text tags kept from one format to the next: [our name, Vorbis comment, ID3v2, WAVE INFO, MP4]. */
export const TAGS = [
  ['title', 'TITLE', 'TIT2', 'INAM', '\xa9nam'],
  ['artist', 'ARTIST', 'TPE1', 'IART', '\xa9ART'],
  ['album', 'ALBUM', 'TALB', 'IPRD', '\xa9alb'],
  ['date', 'DATE', 'TYER', 'ICRD', '\xa9day'],
  ['genre', 'GENRE', 'TCON', 'IGNR', '\xa9gen'],
  ['track', 'TRACKNUMBER', 'TRCK', 'ITRK', null],
  ['comment', 'COMMENT', 'COMM', 'ICMT', '\xa9cmt'],
];
const tagFor = (column, id) => TAGS.find((t) => t[column] === id)?.[0];

function setTag(info, name, value) {
  const v = value.replace(/\0[\s\S]*$/, '').trim().slice(0, 2000);
  if (name && v && !info.tags[name]) info.tags[name] = v;
}

/** UTF-8, or Latin-1 when it isn't (older files). */
function text(b) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(b);
  } catch {
    return new TextDecoder('latin1').decode(b);
  }
}

export async function audioInfo(file) {
  const info = { channels: 0, rate: 0, bits: 0, float: false, frames: null, seconds: null, about: false, bitrate: 0, lossless: false, mask: 0,
    tags: {}, picture: false, notes: [], src: null };
  const b = await read(file, 0, HEAD);
  const id = ascii(b, 0, 4), form = ascii(b, 8, 4);
  if (/^(RIFF|RF64|BW64)$/.test(id) && form === 'WAVE') await wave(file, info);
  else if (id === 'FORM' && /^AIF[FC]$/.test(form)) await aiff(file, info, form === 'AIFC');
  else if (id === '.snd') au(file, b, info);
  else if (id === 'fLaC') await flac(file, 0, info);
  else if (id === 'OggS') await ogg(file, info);
  else if (ascii(b, 4, 4) === 'ftyp') await mp4(file, info);
  else await mpeg(file, b, info);

  if (!info.channels || !info.rate) throw new Error(`a damaged ${info.label} file: its header gives no channels or sample rate`);
  if (info.frames != null) info.seconds = info.frames / info.rate;
  if (!info.bitrate && info.seconds) info.bitrate = Math.round((info.size ?? file.size) * 8 / info.seconds);
  return info;
}

// ---------------------------------------------------------------- PCM files

/** Fill in `src` and `frames` for PCM at `offset`. `width`: bytes a sample takes; the value is in its top `bits` bits. */
function pcm(file, info, { offset, size, width, little = true, unsigned = false, law = null }) {
  if (offset + size > file.size) {
    size = Math.max(0, file.size - offset);
    info.notes.push('cut short: the end is missing');
  }
  const frame = width * info.channels;
  info.frames = Math.floor(size / frame);
  info.size = size;
  info.lossless = true;
  info.src = { kind: 'pcm', offset, width, little, unsigned, law, float: info.float, channels: info.channels, frames: info.frames };
}

async function wave(file, info) {
  Object.assign(info, { format: 'wav', label: 'WAVE' });
  let fmt = null, data = null, big = 0;
  for (let at = 12, n = 0; at + 8 <= file.size && n < 10000; n++) {
    const h = await read(file, at, 8);
    const id = ascii(h, 0, 4);
    let size = view(h).getUint32(4, true);
    const body = at + 8;
    if (id === 'ds64') {
      big = Number(view(await read(file, body, 16)).getBigUint64(8, true));
    } else if (id === 'fmt ') {
      fmt = await read(file, body, Math.min(size, 64));
    } else if (id === 'data' && !data) {
      if (size === 0xffffffff && big) size = big;
      // A recorder or a pipe that never went back to fill the size in.
      else if (size === 0xffffffff || (size === 0 && body < file.size)) size = file.size - body;
      data = { offset: body, size };
    } else if (id === 'LIST' && size < MAX_META) {
      infoList(await read(file, body, size), info);
    } else if (/^id3 $/i.test(id) && size < MAX_META) {
      id3(await read(file, body, size), info);
    }
    at = body + size + (size & 1);
  }
  if (!fmt || fmt.length < 16) throw new Error('a damaged WAVE file: it has no format (fmt) chunk');
  if (!data) throw new Error('a damaged WAVE file: it has no data chunk');
  const v = view(fmt);
  let codec = v.getUint16(0, true);
  info.channels = v.getUint16(2, true);
  info.rate = v.getUint32(4, true);
  const align = v.getUint16(12, true);
  info.bits = v.getUint16(14, true);
  if (codec === 0xfffe && fmt.length >= 40) {
    codec = v.getUint16(24, true);
    info.mask = v.getUint32(20, true);
    const valid = v.getUint16(18, true);
    if (valid && valid < info.bits) info.bits = valid;
  }
  const width = align / (info.channels || 1);
  info.float = codec === 3;
  const law = { 6: 'A-law', 7: 'µ-law' }[codec];
  info.codec = { 1: 'PCM', 3: 'float', 2: 'ADPCM', 0x11: 'IMA ADPCM', 0x55: 'MP3', 0x50: 'MP2', 0xff: 'AAC' }[codec] || law || `codec 0x${codec.toString(16)}`;
  const fits = codec === 1 ? [1, 2, 3, 4].includes(width) : codec === 3 ? [4, 8].includes(width) : law && width === 1;
  if (fits) pcm(file, info, { ...data, width, law, unsigned: codec === 1 && width === 1 });
  else {
    info.size = data.size;
    const bytes = v.getUint32(8, true);
    if (bytes) Object.assign(info, { seconds: data.size / bytes, about: true });
  }
}

function infoList(b, info) {
  if (ascii(b, 0, 4) !== 'INFO') return;
  for (let p = 4; p + 8 <= b.length;) {
    const n = view(b).getUint32(p + 4, true);
    setTag(info, tagFor(3, ascii(b, p, 4)), text(b.subarray(p + 8, p + 8 + n)));
    p += 8 + n + (n & 1);
  }
}

/** The 80-bit float AIFF gives its sample rate in. */
function extended(v, p) {
  return Number(v.getBigUint64(p + 2)) * 2 ** ((v.getUint16(p) & 0x7fff) - 16383 - 63);
}

async function aiff(file, info, aifc) {
  Object.assign(info, { format: 'aiff', label: aifc ? 'AIFF-C' : 'AIFF' });
  let kind = 'NONE', data = null, frames = 0;
  for (let at = 12, n = 0; at + 8 <= file.size && n < 10000; n++) {
    const h = await read(file, at, 8);
    const id = ascii(h, 0, 4), size = view(h).getUint32(4), body = at + 8;
    if (id === 'COMM') {
      const c = await read(file, body, Math.min(size, 64));
      if (c.length < 18) throw new Error('a damaged AIFF file: its COMM chunk is too short');
      const v = view(c);
      info.channels = v.getUint16(0);
      frames = v.getUint32(2);
      info.bits = v.getUint16(6);
      info.rate = Math.round(extended(v, 8));
      if (aifc && c.length >= 22) kind = ascii(c, 18, 4);
    } else if (id === 'SSND') {
      const skip = view(await read(file, body, 8)).getUint32(0);
      data = { offset: body + 8 + skip, size: Math.max(0, size - 8 - skip) };
    } else if (size < MAX_META && /^(NAME|AUTH|ANNO|ID3 )$/.test(id)) {
      const c = await read(file, body, size);
      if (id === 'ID3 ') id3(c, info);
      else setTag(info, { NAME: 'title', AUTH: 'artist', ANNO: 'comment' }[id], text(c));
    }
    at = body + size + (size & 1);
  }
  if (!info.channels) throw new Error('a damaged AIFF file: it has no COMM chunk');
  const law = { ulaw: 'µ-law', ULAW: 'µ-law', alaw: 'A-law', ALAW: 'A-law' }[kind];
  info.float = /^(fl32|FL32|fl64|FL64)$/.test(kind);
  if (info.float) info.bits = kind.endsWith('32') ? 32 : 64;
  info.codec = law || (info.float ? 'float' : /^(NONE|sowt|twos|in24|in32)$/.test(kind) ? 'PCM' : kind.trim());
  if (!law && !info.float && info.codec !== 'PCM') {
    info.size = data?.size;
    Object.assign(info, { seconds: frames / info.rate, about: true });
    return;
  }
  const width = law ? 1 : Math.ceil(info.bits / 8);
  if (!data && frames) throw new Error('a damaged AIFF file: it has no sound (SSND) chunk');
  if (![1, 2, 3, 4, 8].includes(width)) throw new Error(`AIFF with ${info.bits}-bit samples isn't supported`);
  if (law) info.bits = 8;
  pcm(file, info, { ...(data || { offset: 0, size: 0 }), size: Math.min(data?.size ?? 0, frames * width * info.channels), width, law, little: kind === 'sowt' });
}

function au(file, b, info) {
  const v = view(b);
  const kind = v.getUint32(12);
  Object.assign(info, { format: 'au', label: 'Sun / NeXT .au', rate: v.getUint32(16), channels: v.getUint32(20) });
  const [codec, width] = { 1: ['µ-law', 1], 2: ['PCM', 1], 3: ['PCM', 2], 4: ['PCM', 3], 5: ['PCM', 4], 6: ['float', 4], 7: ['float', 8], 27: ['A-law', 1] }[kind] || [];
  if (!codec) throw new Error(`an .au file with encoding ${kind}, which isn't supported`);
  if (info.channels > 255) throw new Error('a damaged .au file: its header makes no sense');
  Object.assign(info, { codec, bits: width * 8, float: codec === 'float' });
  const offset = v.getUint32(4), size = v.getUint32(8);
  pcm(file, info, { offset, size: size === 0xffffffff ? Math.max(0, file.size - offset) : size, width, little: false, law: codec.endsWith('law') ? codec : null });
}

// ---------------------------------------------------------------- FLAC, Ogg

async function flac(file, start, info) {
  Object.assign(info, { format: 'flac', label: 'FLAC', codec: 'FLAC', lossless: true });
  let at = start + 4, last = false;
  while (!last && at + 4 <= file.size) {
    const h = await read(file, at, 4);
    const type = h[0] & 0x7f, size = (h[1] << 16) | (h[2] << 8) | h[3];
    last = !!(h[0] & 0x80);
    if (type === 0) streamInfo(await read(file, at + 4, 34), info);
    else if (type === 4) comments(await read(file, at + 4, size), info);
    else if (type === 6) info.picture = true;
    at += 4 + size;
  }
  if (!info.rate) throw new Error('a damaged FLAC file: it has no STREAMINFO');
  info.size = file.size - at;
  info.src = { kind: 'flac', offset: at, channels: info.channels, bits: info.bits, frames: info.frames, maxBlock: info.maxBlock };
}

function streamInfo(b, info) {
  if (b.length < 34) throw new Error('a damaged FLAC file: its STREAMINFO is cut short');
  const v = view(b);
  info.maxBlock = v.getUint16(2);
  info.rate = v.getUint32(10) >>> 12;
  info.channels = ((b[12] >> 1) & 7) + 1;
  info.bits = (((b[12] & 1) << 4) | (b[13] >> 4)) + 1;
  // 0: the encoder didn't know (it wrote to a pipe).
  info.frames = (b[13] & 15) * 2 ** 32 + v.getUint32(14) || null;
}

/** Vorbis comments: NAME=value, in FLAC, Vorbis and Opus. */
function comments(b, info) {
  if (b.length < 8) return;
  const v = view(b);
  let p = 4 + v.getUint32(0, true);
  if (p + 4 > b.length) return;
  const n = v.getUint32(p, true);
  p += 4;
  for (let i = 0; i < n && p + 4 <= b.length; i++) {
    const size = v.getUint32(p, true);
    const head = ascii(b, p + 4, Math.min(size, 64, b.length - p - 4));
    const name = head.split('=')[0].toUpperCase();
    if (name === 'METADATA_BLOCK_PICTURE') info.picture = true;
    else if (name === 'WAVEFORMATEXTENSIBLE_CHANNEL_MASK') info.mask = Number(head.split('=')[1]) || 0;
    else setTag(info, tagFor(1, name), text(b.subarray(p + 5 + name.length, p + 4 + size)));
    p += 4 + size;
  }
}

/** The first `want` packets of an Ogg stream (the first one in the file). */
async function oggPackets(file, want) {
  const packets = [];
  let parts = [], serial = null;
  for (let at = 0, total = 0; packets.length < want && total < MAX_META;) {
    const h = await read(file, at, 27 + 255);
    if (h.length < 27 || ascii(h, 0, 4) !== 'OggS') break;
    const id = view(h).getUint32(14, true), lace = h.subarray(27, 27 + h[26]);
    const size = lace.reduce((n, x) => n + x, 0);
    serial ??= id;
    if (id === serial) {
      const body = await read(file, at + 27 + h[26], size);
      let p = 0;
      for (const n of lace) {
        parts.push(body.subarray(p, p + n));
        p += n;
        if (n < 255) {
          packets.push(new Uint8Array(await new Blob(parts).arrayBuffer()));
          parts = [];
        }
      }
    }
    at += 27 + h[26] + size;
    total += size;
  }
  return { packets, serial };
}

async function ogg(file, info) {
  info.format = 'ogg';
  info.label = 'Ogg';
  const { packets: [first = new Uint8Array(), second = new Uint8Array()], serial } = await oggPackets(file, 2);
  const v = view(first);
  let skip = 0;
  if (ascii(first, 0, 8) === 'OpusHead' && first.length >= 19) {
    // Opus always decodes at 48 kHz; the header's rate is only what the source had.
    Object.assign(info, { codec: 'Opus', channels: first[9], rate: 48000 });
    skip = v.getUint16(10, true);
    if (ascii(second, 0, 8) === 'OpusTags') comments(second.subarray(8), info);
  } else if (ascii(first, 0, 7) === '\x01vorbis' && first.length >= 30) {
    Object.assign(info, { codec: 'Vorbis', channels: first[11], rate: v.getUint32(12, true) });
    if (ascii(second, 0, 7) === '\x03vorbis') comments(second.subarray(7), info);
  } else if (ascii(first, 0, 5) === '\x7fFLAC' && first.length >= 51) {
    Object.assign(info, { codec: 'FLAC', lossless: true });
    streamInfo(first.subarray(17), info);
    comments(second.subarray(4), info);
    return;
  } else {
    throw new Error(ascii(first, 0, 7) === '\x80theora' ? 'an Ogg video (Theora), which isn\'t supported' : 'an Ogg file with no Vorbis, Opus or FLAC sound in it');
  }
  // The last page's position is the length.
  const tail = await read(file, Math.max(0, file.size - HEAD), HEAD);
  for (let p = tail.length - 27; p >= 0; p--) {
    if (tail[p] !== 0x4f || ascii(tail, p, 4) !== 'OggS' || view(tail).getUint32(p + 14, true) !== serial) continue;
    const at = Number(view(tail).getBigInt64(p + 6, true));
    if (at < 0) continue;
    info.frames = Math.max(0, at - skip);
    break;
  }
}

// ---------------------------------------------------------------- MP3, AAC (ADTS)

const RATES = [44100, 48000, 32000];
const KBPS = {
  '1-1': [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448], '1-2': [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
  '1-3': [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  '2-1': [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256], '2-2': [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};
KBPS['2-3'] = KBPS['2-2'];

/** An MPEG audio frame header at `p`: { layer, rate, channels, kbps, size, samples, low (MPEG-2 or 2.5) }, or null. */
export function mpegFrame(b, p) {
  if (p + 4 > b.length || b[p] !== 0xff || (b[p + 1] & 0xe0) !== 0xe0) return null;
  const version = (b[p + 1] >> 3) & 3, layer = 4 - ((b[p + 1] >> 1) & 3);
  const kbpsAt = b[p + 2] >> 4, rateAt = (b[p + 2] >> 2) & 3;
  if (version === 1 || layer === 4 || !kbpsAt || kbpsAt === 15 || rateAt === 3) return null;
  const low = version !== 3;
  const rate = RATES[rateAt] / (version === 3 ? 1 : version === 2 ? 2 : 4);
  const kbps = KBPS[`${low ? 2 : 1}-${layer}`][kbpsAt];
  const samples = layer === 1 ? 384 : layer === 3 && low ? 576 : 1152;
  const pad = (b[p + 2] >> 1) & 1;
  const size = layer === 1 ? (Math.floor(12000 * kbps / rate) + pad) * 4 : Math.floor(samples * 125 * kbps / rate) + pad;
  return { layer, rate, channels: b[p + 3] >> 6 === 3 ? 1 : 2, kbps, size, samples, low };
}

const ADTS_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

function adtsFrame(b, p) {
  if (p + 7 > b.length || b[p] !== 0xff || (b[p + 1] & 0xf6) !== 0xf0) return null;
  const rate = ADTS_RATES[(b[p + 2] >> 2) & 15];
  const size = ((b[p + 3] & 3) << 11) | (b[p + 4] << 3) | (b[p + 5] >> 5);
  if (!rate || size < 7) return null;
  const c = ((b[p + 2] & 1) << 2) | (b[p + 3] >> 6);
  return { rate, channels: c === 7 ? 8 : c, size };
}

/** Where a run of frames starts in `b`: `parse` has to work on the next frame too. */
function findFrames(b, parse) {
  for (let p = 0; p + 4 < b.length; p++) {
    const f = b[p] === 0xff && parse(b, p);
    if (!f) continue;
    const next = p + f.size;
    if (next + 7 > b.length ? p === 0 : parse(b, next)?.rate === f.rate) return { at: p, f };
  }
  return null;
}

async function mpeg(file, b, info) {
  let start = 0;
  if (ascii(b, 0, 3) === 'ID3' && b.length > 10) {
    const size = syncsafe(b, 6);
    if (size < MAX_META) id3(await read(file, 0, 10 + size), info);
    start = 10 + size + (b[5] & 0x10 ? 10 : 0);
    b = await read(file, start, HEAD);
    if (ascii(b, 0, 4) === 'fLaC') return flac(file, start, info);
  }
  const adts = findFrames(b, adtsFrame);
  if (adts && adts.at === 0) {
    Object.assign(info, { format: 'aac', label: 'AAC', codec: 'AAC', rate: adts.f.rate, channels: adts.f.channels });
    // No length anywhere: guess from the frames in the first 64 KB.
    let p = 0, n = 0;
    for (let f = adts.f; f && p + f.size <= b.length; f = adtsFrame(b, p)) { p += f.size; n++; }
    if (n) Object.assign(info, { seconds: (file.size - start) / (p / n) * 1024 / info.rate, about: true });
    return;
  }
  const found = findFrames(b, mpegFrame);
  if (!found) throw new Error('not an audio file this can read (WAV, AIFF, AU, FLAC, MP3, AAC / M4A, Ogg Vorbis or Opus)');
  const { at, f } = found;
  Object.assign(info, { format: 'mp3', label: `MP${f.layer}`, codec: `MP${f.layer}`, rate: f.rate, channels: f.channels });
  let end = file.size;
  if (end > 128) {
    const t = await read(file, end - 128, 128);
    if (ascii(t, 0, 3) === 'TAG') {
      end -= 128;
      for (const [name, p, n] of [['title', 3, 30], ['artist', 33, 30], ['album', 63, 30], ['date', 93, 4], ['comment', 97, 30]]) setTag(info, name, text(t.subarray(p, p + n)));
    }
  }
  info.size = end - start - at;
  // Xing / Info (LAME) or VBRI (Fraunhofer) in the first frame gives the number of frames.
  const side = at + 4 + (f.low ? (f.channels === 1 ? 9 : 17) : f.channels === 1 ? 17 : 32);
  const v = view(b);
  const xing = side + 12 <= b.length ? ascii(b, side, 4) : '';
  let count = 0;
  if ((xing === 'Xing' || xing === 'Info') && (b[side + 7] & 1)) {
    count = v.getUint32(side + 8);
    info.vbr = xing === 'Xing';
  } else if (at + 36 + 18 <= b.length && ascii(b, at + 36, 4) === 'VBRI') {
    count = v.getUint32(at + 36 + 14);
    info.vbr = true;
  }
  if (count) {
    info.seconds = count * f.samples / f.rate;
  } else {
    info.seconds = info.size * 8 / (f.kbps * 1000);
    info.about = true;
    info.bitrate = f.kbps * 1000;
  }
}

/** An ID3v2 tag (2.2, 2.3 or 2.4) at the start of `b`. */
function id3(b, info) {
  if (ascii(b, 0, 3) !== 'ID3' || b.length < 20) return;
  const old = b[3] === 2;
  const end = Math.min(b.length, 10 + syncsafe(b, 6));
  const OLD = { TT2: 'TIT2', TP1: 'TPE1', TAL: 'TALB', TYE: 'TYER', TCO: 'TCON', TRK: 'TRCK', COM: 'COMM', PIC: 'APIC' };
  let p = 10;
  if (!old && b[5] & 0x40) p += b[3] === 4 ? syncsafe(b, 10) : 4 + view(b).getUint32(10);
  while (p + (old ? 6 : 10) < end && b[p]) {
    const raw = ascii(b, p, old ? 3 : 4);
    const id = old ? OLD[raw] : raw === 'TDRC' ? 'TYER' : raw;
    const size = old ? (b[p + 3] << 16) | (b[p + 4] << 8) | b[p + 5] : b[3] === 4 ? syncsafe(b, p + 4) : view(b).getUint32(p + 4);
    p += old ? 6 : 10;
    if (size <= 0 || p + size > end) break;
    const name = tagFor(2, id);
    if (id === 'APIC') info.picture = true;
    else if (name) {
      let body = b.subarray(p + 1, p + size);
      const wide = b[p] === 1 || b[p] === 2;
      const label = b[p] === 1 && body[0] === 0xfe ? 'utf-16be' : b[p] === 2 ? 'utf-16be' : wide ? 'utf-16le' : b[p] === 3 ? 'utf-8' : null;
      const decode = (x) => (label ? new TextDecoder(label).decode(x) : text(x));
      let s = '';
      if (id === 'COMM') {
        // A language, a short description, then the comment. One with a description is some program's own.
        body = body.subarray(3);
        const [about, ...rest] = decode(body).split('\0');
        s = about.replace(/^\uFEFF/, '') ? '' : rest.join('').replace(/^\uFEFF/, '');
      } else {
        s = decode(body).replace(/^\uFEFF/, '');
        if (id === 'TCON') s = s.replace(/^\(\d+\)(?=.)/, '');
      }
      setTag(info, name, s);
    }
    p += size;
  }
}

// ---------------------------------------------------------------- MP4 / M4A

function* boxes(b, p = 0, end = b.length) {
  while (p + 8 <= end) {
    let size = view(b).getUint32(p), head = 8;
    if (size === 1 && p + 16 <= end) { size = Number(view(b).getBigUint64(p + 8)); head = 16; }
    if (size === 0) size = end - p;
    if (size < head || p + size > end) return;
    yield { type: ascii(b, p + 4, 4), at: p + head, end: p + size };
    p += size;
  }
}
const inside = (b, box, ...path) => path.reduce((x, type) => x && [...boxes(b, x.at + (x.type === 'meta' ? 4 : 0), x.end)].find((y) => y.type === type), box);

async function mp4(file, info) {
  Object.assign(info, { format: 'm4a', label: 'MP4 / M4A' });
  let moov = null;
  for (let at = 0; at + 8 <= file.size;) {
    const h = await read(file, at, 16);
    let size = view(h).getUint32(0);
    if (size === 1 && h.length === 16) size = Number(view(h).getBigUint64(8));
    if (size === 0) size = file.size - at;
    if (size < 8) break;
    if (ascii(h, 4, 4) === 'moov') {
      if (size > MAX_META) throw new Error('an MP4 whose index is too big to read');
      moov = await read(file, at, size);
      break;
    }
    at += size;
  }
  if (!moov) throw new Error('an MP4 with no index (moov): it was cut short, or never finished');
  const [root] = boxes(moov);
  const tracks = [...boxes(moov, root.at, root.end)].filter((x) => x.type === 'trak').map((t) => {
    const hdlr = inside(moov, t, 'mdia', 'hdlr');
    return { t, kind: hdlr && ascii(moov, hdlr.at + 8, 4) };
  });
  const sound = tracks.filter((x) => x.kind === 'soun');
  if (!sound.length) throw new Error('an MP4 with no sound track');
  if (tracks.some((x) => x.kind === 'vide' )) { info.video = true; info.notes.push('the video is left out'); }
  if (sound.length > 1) info.notes.push(`${sound.length} sound tracks: the browser picks one`);
  const { t } = sound[0];
  const v = view(moov);
  const stsd = inside(moov, t, 'mdia', 'minf', 'stbl', 'stsd');
  const [entry] = stsd ? boxes(moov, stsd.at + 8, stsd.end) : [];
  if (!entry) throw new Error('a damaged MP4: its sound track has no description');
  info.codec = { mp4a: 'AAC', alac: 'ALAC', Opus: 'Opus', fLaC: 'FLAC', 'ac-3': 'AC-3', 'ec-3': 'E-AC-3', '.mp3': 'MP3' }[entry.type] || entry.type.trim();
  info.lossless = info.codec === 'ALAC' || info.codec === 'FLAC';
  info.channels = v.getUint16(entry.at + 16);
  info.rate = v.getUint32(entry.at + 24) >>> 16;
  if (info.lossless) info.bits = v.getUint16(entry.at + 18);
  const mdhd = inside(moov, t, 'mdia', 'mdhd');
  if (mdhd) {
    const wide = moov[mdhd.at] === 1;
    const scale = v.getUint32(mdhd.at + (wide ? 20 : 12));
    if (scale) info.seconds = (wide ? Number(v.getBigUint64(mdhd.at + 24)) : v.getUint32(mdhd.at + 16)) / scale;
    info.rate ||= scale; // over 65535 Hz it doesn't fit in the description
  }
  const stsz = inside(moov, t, 'mdia', 'minf', 'stbl', 'stsz');
  if (stsz) {
    const each = v.getUint32(stsz.at + 4), n = v.getUint32(stsz.at + 8);
    info.size = each * n;
    if (!each) for (let i = 0; i < n && stsz.at + 16 + i * 4 <= stsz.end; i++) info.size += v.getUint32(stsz.at + 12 + i * 4);
  }
  const ilst = inside(moov, root, 'udta', 'meta', 'ilst');
  for (const item of ilst ? boxes(moov, ilst.at, ilst.end) : []) {
    const data = inside(moov, item, 'data');
    if (!data) continue;
    if (item.type === 'covr') info.picture = true;
    else if (item.type === 'trkn') setTag(info, 'track', String(v.getUint16(data.at + 10) || ''));
    else setTag(info, tagFor(4, item.type), text(moov.subarray(data.at + 8, data.end)));
  }
}

// ---------------------------------------------------------------- in words

// Speaker positions, by the bit WAVE and FLAC use for each: [short, name in a file name, full].
const SPEAKERS = [['L', 'left', 'Left'], ['R', 'right', 'Right'], ['C', 'centre', 'Centre'], ['LFE', 'lfe', 'Bass (LFE)'], ['Ls', 'back-left', 'Back left'],
  ['Rs', 'back-right', 'Back right'], ['Lc', 'front-left-centre', 'Front left of centre'], ['Rc', 'front-right-centre', 'Front right of centre'],
  ['Cs', 'back-centre', 'Back centre'], ['Sl', 'side-left', 'Side left'], ['Sr', 'side-right', 'Side right']];
// The usual layout for each number of channels, when the file doesn't say.
const USUAL = [0, 0x4, 0x3, 0x7, 0x33, 0x37, 0x3f, 0x70f, 0x63f];

/** Each channel's speaker as its mask bit, or 0 when it isn't known. */
export function speakers({ channels, mask, format }) {
  const bits = [];
  // AIFF orders surround channels its own way: don't name them wrongly.
  const m = mask || (channels > 2 && (format === 'aiff' || format === 'au') ? 0 : USUAL[channels] || 0);
  for (let i = 0; i < SPEAKERS.length; i++) if (m & (1 << i)) bits.push(1 << i);
  return Array.from({ length: channels }, (_, i) => (bits.length === channels ? bits[i] : 0));
}
const speaker = (bit) => (bit ? SPEAKERS[Math.log2(bit)] : null);

/** The channels' names, as listed: 'Left', 'Right', 'Channel 3'. */
export const channelNames = (info) => (info.channels === 1 ? ['Mono'] : speakers(info).map((bit, i) => speaker(bit)?.[2] || `Channel ${i + 1}`));

export const channelsText = (n) => (n === 1 ? 'mono' : n === 2 ? 'stereo' : `${n} channels`);

export function timeText(s) {
  if (s < 60) return `${s < 10 ? s.toFixed(2) : s.toFixed(1)} s`;
  const t = Math.round(s), h = Math.floor(t / 3600), two = (n) => String(n).padStart(2, '0');
  return `${h ? `${h}:${two(Math.floor(t / 60) % 60)}` : Math.floor(t / 60)}:${two(t % 60)}`;
}

/** "MP3, stereo, 44100 Hz, 3:25, 192 kb/s". */
export function audioText(info) {
  const codec = info.codec === info.label ? '' : ` (${info.codec})`;
  return [`${info.label}${codec}`, channelsText(info.channels), `${info.rate} Hz`, info.bits && `${info.bits}-bit`,
    info.seconds != null && `${info.about ? 'about ' : ''}${timeText(info.seconds)}`,
    info.bitrate && `${Math.round(info.bitrate / 1000)} kb/s${info.vbr ? ' on average' : ''}`].filter(Boolean).join(', ');
}

/** "Title: X · Artist: Y", or ''. */
export const tagsText = (info) => [...TAGS.filter(([n]) => info.tags[n]).map(([n]) => `${n[0].toUpperCase()}${n.slice(1)}: ${info.tags[n].replace(/\s+/g, ' ').slice(0, 120)}`),
  info.picture && 'Cover picture'].filter(Boolean).join(' · ');

export const dB = (v) => (v > 0 ? `${(20 * Math.log10(v)).toFixed(1).replace('-', '−')} dB` : '-');

/** A channel whose loudest sample is under this (−60 dB) counts as silent. */
export const QUIET = 0.001;

/** What there is to say of each channel, from lib/pcm.js levels. */
export function channelNotes(levels) {
  const names = levels.names;
  return levels.channels.map((c) => {
    if (!c.peak) return 'empty';
    const says = [];
    if (c.peak < QUIET) says.push('silent but for faint noise');
    if (c.same != null) says.push(`the same as ${names[c.same]}`);
    if (c.inverse != null) says.push(`${names[c.inverse]} upside down: they cancel out in mono`);
    if (c.clipped) says.push(`${c.clipped} samples at the limit (clipped?)`);
    if (Math.abs(c.dc) > 0.01) says.push(`off centre by ${(c.dc * 100).toFixed(1)}%`);
    return says.join('; ');
  });
}

// ---------------------------------------------------------------- what will be made

export const OUTPUTS = [
  { id: 'wav', label: 'WAV', ext: 'wav', mime: 'audio/wav', bits: 32, float: true, channels: 65535 },
  { id: 'flac', label: 'FLAC', ext: 'flac', mime: 'audio/flac', bits: 24, channels: 8, rate: 655350 },
  { id: 'mp3', label: 'MP3', ext: 'mp3', mime: 'audio/mpeg', channels: 2 },
  { id: 'aiff', label: 'AIFF', ext: 'aiff', mime: 'audio/aiff', bits: 32, channels: 65535 },
];
export const output = (id) => OUTPUTS.find((o) => o.id === id);

const MP3_RATES = [8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000];

/** The channels `keep` picks, from 0: 'all', 'active' (needs levels) or '1,3-4'. Throws, saying what's wrong. */
export function keptChannels(keep, count, levels) {
  const every = Array.from({ length: count }, (_, i) => i);
  const word = (keep || 'all').trim().toLowerCase();
  if (word === 'all') return every;
  if (word === 'active') {
    if (!levels) return every;
    const on = every.filter((i) => levels.channels[i].peak >= QUIET);
    if (!on.length) throw new Error('every channel is silent');
    return on;
  }
  const picked = new Set();
  for (const part of word.split(',').map((s) => s.trim()).filter(Boolean)) {
    const [, a, z = a] = /^(\d+)(?:-(\d+))?$/.exec(part) || [];
    if (!a) throw new Error(`-k ${keep}: give channel numbers (1,3 or 1-4), all or active`);
    if (+a < 1 || +z > count || +a > +z) throw new Error(`-k ${part}: this file has ${count === 1 ? 'only channel 1' : `channels 1 to ${count}`}`);
    for (let i = +a; i <= +z; i++) picked.add(i - 1);
  }
  if (!picked.size) throw new Error('no channel is ticked');
  return [...picked].sort((x, y) => x - y);
}

/**
 * What the options make of a file: { out, rate, bits, float, dither, bitrate, lossless, files: [{ channels, mix, mask, suffix }], text }.
 * Throws, saying why, when it can't be done.
 */
export function audioPlan(info, options = {}, levels = null) {
  const out = output(options.to || 'wav');
  const kept = keptChannels(options.keep, info.channels, levels);
  const mode = options.channels || 'keep';
  const at = speakers(info);
  const maskOf = (list) => (list.every((i) => at[i]) ? list.reduce((m, i) => m | at[i], 0) : 0);
  const files = mode === 'split'
    ? kept.map((i) => ({ channels: [i], mix: false, mask: 0, suffix: info.channels === 1 ? '' : `-${speaker(at[i])?.[1] || `ch${i + 1}`}` }))
    : [{ channels: kept, mix: mode === 'mono' && kept.length > 1, mask: mode === 'mono' ? 0 : maskOf(kept), suffix: '' }];
  const each = files[0].mix ? 1 : files[0].channels.length;
  if (each > out.channels) {
    throw new Error(`${out.label} holds ${out.channels} channels at most, this would have ${each}: merge them to mono, split them, or untick some`);
  }

  let rate = options.rate && options.rate !== 'same' ? Number(options.rate) : info.rate;
  let why = '';
  if (out.id === 'mp3' && !MP3_RATES.includes(rate)) {
    rate = rate > 48000 ? (rate % 11025 ? 48000 : 44100) : MP3_RATES.find((r) => r >= rate);
    why = ", MP3's nearest";
  }
  if (out.rate && rate > out.rate) throw new Error(`${out.label} goes up to ${out.rate} Hz: pick a rate (-r)`);

  // The exact size a sample needs: µ-law and A-law unpack to 16 bits; what the browser decodes from a lossy file has none.
  const law = info.codec === 'µ-law' || info.codec === 'A-law';
  const real = law ? 16 : info.lossless ? info.bits : 0;
  const plan = { out, rate, files, bits: 0, float: false, bitrate: 0, dither: false, lossless: false };
  const says = [];
  if (out.id === 'mp3') {
    const cap = rate < 16000 ? 64 : rate < 32000 ? 160 : 320;
    plan.bitrate = Math.min(Number(options.bitrate) || 192, cap);
    says.push(`${plan.bitrate} kb/s`);
  } else {
    const want = options.bits || 'same';
    if (want === 'float' && !out.float) throw new Error(`${out.label} is written with whole numbers only: float needs WAV`);
    plan.float = want === 'float' || (want === 'same' && info.float && !!out.float);
    const changed = rate !== info.rate || files[0].mix;
    // 8-bit sound that's mixed or resampled gets room for what falls between its steps.
    plan.bits = plan.float ? 32 : want !== 'same' ? Number(want) : info.float ? 24 : Math.min(out.bits, Math.max(changed ? 16 : 8, Math.ceil((real || 16) / 8) * 8));
    if (plan.bits > out.bits) throw new Error(`${out.label} is written with ${out.bits} bits at most`);
    // A 32-bit float has 24 bits of precision.
    plan.lossless = info.lossless && !changed && (plan.float ? real <= (info.float ? 32 : 24) : !info.float && plan.bits >= real);
    plan.dither = !plan.float && plan.bits < 32 && (changed || !real || info.float || plan.bits < real);
    says.push(plan.float ? '32-bit float' : `${plan.bits}-bit`);
  }
  const what = files.length > 1 || mode === 'split' ? `${files.length} mono file${files.length === 1 ? '' : 's'}`
    : files[0].mix ? `${kept.length} channels merged to mono` : channelsText(each);
  const dropped = info.channels - kept.length;
  if (rate !== info.rate) says.push(`${rate} Hz${why} (from ${info.rate})`);
  if (plan.lossless) says.push('lossless');
  plan.kept = kept;
  plan.text = `As ${out.label}: ${[what, ...says, dropped && `${dropped} channel${dropped === 1 ? '' : 's'} left out`].filter(Boolean).join(', ')}.`;
  return plan;
}
