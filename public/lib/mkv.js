// WebM and Matroska headers (EBML: an id, a length, then data or more of the
// same), for lib/video.js. Only the Info and Tracks parts are read, and those
// come before the pictures in nearly every file. No DOM.

const MAX_PART = 32 << 20;
const MAX_SKIP = 1000; // parts to step over, looking for the tracks
const SEGMENT = 0x18538067, INFO = 0x1549a966, TRACKS = 0x1654ae6b;

const VIDEO = { V_VP8: 'VP8', V_VP9: 'VP9', V_AV1: 'AV1', 'V_MPEG4/ISO/AVC': 'H.264', 'V_MPEGH/ISO/HEVC': 'HEVC', 'V_MPEG4/ISO/ASP': 'MPEG-4 Part 2',
  V_MPEG2: 'MPEG-2', V_MPEG1: 'MPEG-1', V_THEORA: 'Theora', V_PRORES: 'ProRes', V_MJPEG: 'Motion JPEG' };
const SOUND = { A_OPUS: 'Opus', A_VORBIS: 'Vorbis', A_FLAC: 'FLAC', A_AC3: 'AC-3', A_EAC3: 'E-AC-3', A_DTS: 'DTS', A_TRUEHD: 'TrueHD', A_ALAC: 'ALAC',
  'A_MPEG/L3': 'MP3', 'A_MPEG/L2': 'MP2', 'A_PCM/INT/LIT': 'PCM', 'A_PCM/INT/BIG': 'PCM', 'A_PCM/FLOAT/IEEE': 'PCM (float)' };
const TEXT = { 'S_TEXT/UTF8': 'SRT', 'S_TEXT/ASS': 'ASS', 'S_TEXT/SSA': 'SSA', 'S_TEXT/WEBVTT': 'WebVTT', 'D_WEBVTT/SUBTITLES': 'WebVTT', 'S_HDMV/PGS': 'PGS, as pictures', S_VOBSUB: 'VobSub, as pictures' };
const codecName = (id) => VIDEO[id] || SOUND[id] || TEXT[id] || (id.startsWith('A_AAC') ? 'AAC' : id.startsWith('A_DTS') ? 'DTS' : id.replace(/^[VASD]_/, ''));

/** The element at b[p]: { id, at (of its data), size (null: not known) }, or null. */
function element(b, p) {
  const num = (at, keep) => {
    const len = Math.clz32(b[at]) - 23; // 1 to 8 bytes, by the first set bit
    if (!b[at] || len > 8 || at + len > b.length) return null;
    let v = keep ? b[at] : b[at] & (0xff >> len), ones = (b[at] | (0xff00 >> len)) === 0xff || (b[at] & (0xff >> len)) === (0xff >> len);
    for (let i = 1; i < len; i++) { v = v * 256 + b[at + i]; ones &&= b[at + i] === 0xff; }
    return { v, len, ones };
  };
  const id = num(p, true);
  const size = id && id.len <= 4 && num(p + id.len, false);
  return size ? { id: id.v, at: p + id.len + size.len, size: size.ones ? null : size.v } : null;
}

/** The elements in b, by id: each a list of its data. */
function children(b) {
  const all = new Map();
  for (let p = 0; p < b.length;) {
    const e = element(b, p);
    if (!e || e.size == null || e.at + e.size > b.length) break;
    if (!all.has(e.id)) all.set(e.id, []);
    all.get(e.id).push(b.subarray(e.at, e.at + e.size));
    p = e.at + e.size;
  }
  const first = (id) => all.get(id)?.[0];
  return {
    all: (id) => all.get(id) || [],
    bytes: first,
    uint: (id, none = 0) => first(id)?.reduce((n, x) => n * 256 + x, 0) ?? none,
    float(id) {
      const d = first(id);
      const v = d && new DataView(d.buffer, d.byteOffset, d.length);
      return d?.length === 8 ? v.getFloat64(0) : d?.length === 4 ? v.getFloat32(0) : 0;
    },
    text: (id) => new TextDecoder().decode(first(id) || new Uint8Array()).replace(/\0[\s\S]*$/, ''),
  };
}

/** Fill in `info` (lib/video.js videoInfo). `configOf(kind, bytes)` reads a codec's own header, as in an MP4. */
export async function readMkv(file, info, configOf) {
  const read = async (at, n) => new Uint8Array(await file.slice(at, at + n).arrayBuffer());
  const ebml = element(await read(0, 16), 0);
  const webm = children(await read(ebml.at, Math.min(ebml.size ?? 0, 4096))).text(0x4282) === 'webm';
  Object.assign(info, webm ? { format: 'webm', label: 'WebM' } : { format: 'mkv', label: 'Matroska' });

  const parts = {};
  let at = ebml.at + (ebml.size ?? 0);
  for (let i = 0; i < MAX_SKIP && at < file.size && !(parts[INFO] && parts[TRACKS]); i++) {
    const e = element(await read(at, 16), 0);
    if (!e) break;
    const data = at + e.at;
    if (e.id === SEGMENT) { // everything else is in here
      if (e.size != null && data + e.size > file.size) info.notes.push('cut short: the end is missing');
      at = data;
      continue;
    }
    if (e.size == null) break; // a live recording's pictures: they go on to the end
    if (e.id === INFO || e.id === TRACKS) {
      if (e.size > MAX_PART) break;
      parts[e.id] = children(await read(data, e.size));
    }
    at = data + e.size;
  }
  if (!parts[TRACKS]) throw new Error(`a ${info.label} file with no list of tracks: it was cut short, or is damaged`);

  const ticks = parts[INFO]?.float(0x4489);
  if (ticks > 0) info.seconds = ticks * parts[INFO].uint(0x2ad7b1, 1e6) / 1e9;
  for (const data of parts[TRACKS].all(0xae)) {
    const t = children(data);
    const kind = { 1: 'video', 2: 'sound', 17: 'text' }[t.uint(0x83)];
    if (!kind) continue;
    const track = { kind, codec: codecName(t.text(0x86)), language: t.text(0x22b59d) || t.text(0x22b59c), name: t.text(0x536e) };
    if (t.all(0x6d80).some((d) => children(d).all(0x6240).some((x) => children(x).bytes(0x5035)))) track.encrypted = true;
    const setup = t.bytes(0x63a2);
    if (kind === 'video') {
      const v = children(t.bytes(0xe0) || new Uint8Array());
      const width = v.uint(0xb0), height = v.uint(0xba);
      const dw = v.uint(0x54b0, width), dh = v.uint(0x54ba, height), unit = v.uint(0x54b2);
      Object.assign(track, { width, height, turn: 0 });
      // Shown at another shape: in pixels (0), or as a ratio (3).
      if (dw && dh && (unit === 0 || unit === 3) && Math.abs(dw / dh / (width / height) - 1) > 0.01) track.shown = Math.round(height * dw / dh);
      const each = t.uint(0x23e383);
      if (each) track.fps = 1e9 / each;
      const colour = children(v.bytes(0x55b0) || new Uint8Array());
      track.depth = colour.uint(0x55b2);
      track.transfer = colour.uint(0x55ba);
      const config = { 'H.264': 'avcC', HEVC: 'hvcC', AV1: 'av1C' }[track.codec];
      if (setup && config) Object.assign(track, configOf(config, setup));
    } else if (kind === 'sound') {
      const s = children(t.bytes(0xe1) || new Uint8Array());
      Object.assign(track, { channels: s.uint(0x9f, 1), rate: Math.round(s.float(0x78b5) || s.float(0xb5) || 8000) });
    }
    info.tracks.push(track);
  }
}
