// Samples in, samples out: read any of the sources lib/audio.js describes, look
// at how loud each channel is (audioLevels), and write WAV, AIFF, FLAC or MP3
// (convertAudio), picking or mixing channels and changing the rate on the way.
// Runs in a worker (lib/tasks.js). No DOM.
//
// Samples travel as Float64Array blocks, one a channel, from -1 to 1. A double
// holds every whole number up to 32 bits exactly, so a WAV to FLAC to WAV gives
// back the same bits. A block at a time, so a file needn't fit in memory.
import { TAGS } from './audio.js';

const FRAMES = 65536; // read at a time
const PART = 8 << 20; // output gathered into a Blob (which may go to disk) at a time

// ---------------------------------------------------------------- reading

function lawTable(law) {
  return Float64Array.from({ length: 256 }, (_, i) => {
    let v;
    if (law === 'µ-law') {
      const u = ~i & 255;
      v = ((((u & 15) << 3) + 0x84) << ((u >> 4) & 7)) - 0x84;
      if (u & 0x80) v = -v;
    } else {
      const a = i ^ 0x55, e = (a >> 4) & 7;
      v = e ? (((a & 15) << 4) + 0x108) << (e - 1) : ((a & 15) << 4) + 8;
      if (!(a & 0x80)) v = -v;
    }
    return v / 32768;
  });
}

/** Read sample `i` (in samples, not bytes) of `b`: a function for the source's encoding. */
function reader({ width, little, unsigned, law, float }) {
  if (law) {
    const t = lawTable(law);
    return (b) => (i) => t[b[i]];
  }
  if (float) return (b, v) => (width === 4 ? (i) => v.getFloat32(i * 4, little) : (i) => v.getFloat64(i * 8, little));
  if (width === 1) return (b, v) => (unsigned ? (i) => (b[i] - 128) / 128 : (i) => v.getInt8(i) / 128);
  if (width === 2) return (b, v) => (i) => v.getInt16(i * 2, little) / 32768;
  if (width === 4) return (b, v) => (i) => v.getInt32(i * 4, little) / 2147483648;
  const [hi, lo] = little ? [2, 0] : [0, 2];
  return (b) => (i) => ((b[i * 3 + hi] << 24) | (b[i * 3 + 1] << 16) | (b[i * 3 + lo] << 8)) / 2147483648;
}

async function* readPcm(blob, src, onBytes) {
  const make = reader(src);
  const { channels, width, offset, frames } = src;
  // Decoded by the browser: each channel whole, one after another (core/decode-audio.js).
  const stride = src.planar ? 1 : channels;
  const slice = async (at, n) => {
    const b = new Uint8Array(await blob.slice(at, at + n).arrayBuffer());
    if (b.length < n) throw new Error('the file ends too soon');
    return make(b, new DataView(b.buffer));
  };
  for (let at = 0; at < frames; at += FRAMES) {
    const n = Math.min(FRAMES, frames - at);
    const whole = src.planar ? null : await slice(offset + at * width * channels, n * width * channels);
    const out = [];
    for (let c = 0; c < channels; c++) {
      const get = whole || await slice(offset + (c * frames + at) * width, n * width);
      const x = new Float64Array(n);
      for (let i = 0, p = whole ? c : 0; i < n; i++, p += stride) x[i] = get(p);
      out.push(x);
    }
    onBytes(n * width * channels);
    yield out;
  }
}

async function* samples(blob, src, onBytes) {
  if (src.kind === 'flac') yield* (await import('./flac.js')).decodeFlac(blob, src, onBytes);
  else yield* readPcm(blob, src, onBytes);
}

// ---------------------------------------------------------------- levels

/**
 * How loud each channel is: { frames, channels: [{ peak, rms, dc, clipped, same, inverse }] }.
 * `same` / `inverse`: the first earlier channel this one is a copy of (upside down), or null.
 */
export async function audioLevels(blob, src, onBytes = () => {}) {
  const n = src.channels;
  const stats = Array.from({ length: n }, () => ({ peak: 0, square: 0, sum: 0, clipped: 0 }));
  // Pairs drop out at their first difference, which is nearly always in the first block.
  let pairs = [];
  for (let b = 1; b < Math.min(n, 64); b++) for (let a = 0; a < b; a++) pairs.push({ a, b, same: true, inverse: true });
  let frames = 0;
  const full = src.float ? 1 : 1 - 2 ** (1 - (src.bits || src.width * 8)) * 1.5;
  for await (const block of samples(blob, src, onBytes)) {
    frames += block[0].length;
    block.forEach((x, c) => {
      const s = stats[c];
      let { peak, square, sum, clipped } = s;
      for (let i = 0; i < x.length; i++) {
        const v = x[i], m = v < 0 ? -v : v;
        if (m > peak) peak = m;
        if (m >= full) clipped++;
        square += v * v;
        sum += v;
      }
      Object.assign(s, { peak, square, sum, clipped });
    });
    pairs = pairs.filter((p) => {
      const x = block[p.a], y = block[p.b];
      for (let i = 0; i < x.length && (p.same || p.inverse); i++) {
        if (x[i] !== y[i]) p.same = false;
        if (x[i] !== -y[i]) p.inverse = false;
      }
      return p.same || p.inverse;
    });
  }
  return {
    frames,
    channels: stats.map((s, c) => ({
      peak: s.peak,
      rms: frames ? Math.sqrt(s.square / frames) : 0,
      dc: frames ? s.sum / frames : 0,
      clipped: s.clipped > 1 ? s.clipped : 0, // one at the limit is just a normalised file
      same: s.peak ? pairs.find((p) => p.b === c && p.same)?.a ?? null : null,
      inverse: s.peak ? pairs.find((p) => p.b === c && p.inverse)?.a ?? null : null,
    })),
  };
}

// ---------------------------------------------------------------- changing the rate

const CROSSINGS = 64, BETA = 9; // about 90 dB down outside the band
const gcd = (a, b) => (b ? gcd(b, a % b) : a);

function bessel(x) {
  let sum = 1, t = 1;
  for (let k = 1; t > sum * 1e-12; k++) { t *= (x / (2 * k)) ** 2; sum += t; }
  return sum;
}

/** One channel from rate `from` to `to`, by windowed sinc: { push(Float64Array), end(total) } → Float64Array. */
function resampler(from, to) {
  const g = gcd(from, to), up = to / g, down = from / g;
  const cut = Math.min(1, up / down) * 0.95;
  const half = Math.ceil(CROSSINGS / cut / 2) * 2; // even, so the filter's length divides by 4
  const taps = half * 2, norm = bessel(BETA);
  const rows = []; // the filter at each of the `up` places between two samples
  function row(phase) {
    let r = rows[phase];
    if (r) return r;
    r = new Float64Array(taps);
    let sum = 0;
    for (let i = 0; i < taps; i++) {
      const t = i - half + 1 - phase / up;
      const x = Math.PI * cut * t, w = 1 - (t / half) ** 2;
      sum += r[i] = (x ? Math.sin(x) / x : 1) * (w > 0 ? bessel(BETA * Math.sqrt(w)) / norm : 0);
    }
    for (let i = 0; i < taps; i++) r[i] /= sum;
    if (up * taps < 16e6) rows[phase] = r; // an odd rate has too many to keep
    return r;
  }
  let held = new Float64Array(half - 1); // the input still needed, with silence before the start
  let first = -(half - 1);               // where held[0] is in the input
  let n = 0;                             // samples made
  function run(x, limit = Infinity) {
    const buf = new Float64Array(held.length + x.length);
    buf.set(held);
    buf.set(x, held.length);
    const out = new Float64Array(Math.ceil(x.length * up / down) + 1);
    let made = 0;
    for (; n < limit; n++) {
      const pos = n * down, at = Math.floor(pos / up);
      const p = at - half + 1 - first;
      if (p + taps > buf.length) break;
      const r = row(pos - at * up);
      // Four sums side by side: the processor can overlap them.
      let s0 = 0, s1 = 0, s2 = 0, s3 = 0;
      for (let i = 0, q = p; i < taps; i += 4, q += 4) {
        s0 += buf[q] * r[i];
        s1 += buf[q + 1] * r[i + 1];
        s2 += buf[q + 2] * r[i + 2];
        s3 += buf[q + 3] * r[i + 3];
      }
      out[made++] = s0 + s1 + s2 + s3;
    }
    const drop = Math.max(0, Math.min(buf.length, Math.floor(n * down / up) - half + 1 - first));
    held = buf.slice(drop);
    first += drop;
    return out.subarray(0, made);
  }
  return { push: (x) => run(x), end: (total) => run(new Float64Array(taps), Math.ceil(total * up / down)) };
}

// ---------------------------------------------------------------- writing

/** Samples to whole numbers of `bits` bits, clipped at full scale. */
function quantiser(bits, dither) {
  const full = 2 ** (bits - 1), top = full - 1;
  let seed = 0x2545f491; // the same file always comes out the same
  const random = () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) / 2 ** 32;
  };
  return (x) => {
    const out = new Int32Array(x.length);
    for (let i = 0; i < x.length; i++) {
      let v = x[i] * full;
      // Triangular dither: rounding error becomes even noise, not distortion. Silence stays silent.
      if (dither && v) v += random() - random();
      v = Math.round(v);
      out[i] = v > top ? top : v < -full ? -full : v;
    }
    return out;
  };
}

const enc = new TextEncoder();
const joined = (...parts) => {
  const list = parts.map((p) => (typeof p === 'string' ? enc.encode(p) : p instanceof Uint8Array ? p : Uint8Array.from(p)));
  const out = new Uint8Array(list.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of list) { out.set(p, at); at += p.length; }
  return out;
};
const num = (n, width, little) => {
  const b = Array.from({ length: width }, (_, i) => Math.floor(n / 256 ** i) & 255);
  return little ? b : b.reverse();
};
const le = (n, width = 4) => num(n, width, true);
const be = (n, width = 4) => num(n, width, false);
/** A RIFF / IFF chunk, padded to an even length. */
const chunk = (id, size, body) => joined(id, size(body.length), body, body.length & 1 ? [0] : []);

const given = (tags) => TAGS.filter(([name]) => tags[name]);

/** Text tags as ID3v2.3 with UTF-16, which everything reads. Empty when there are none. */
export function id3Tag(tags) {
  const wide = (s) => { const b = [0xff, 0xfe]; for (let i = 0; i < s.length; i++) b.push(...le(s.charCodeAt(i), 2)); return b; };
  const frames = given(tags).map(([name, , id]) => {
    const value = name === 'date' ? tags.date.slice(0, 4) : tags[name];
    const body = id === 'COMM' ? joined([1], 'eng', wide(''), [0, 0], wide(value)) : joined([1], wide(value));
    return joined(id, be(body.length), [0, 0], body);
  });
  if (!frames.length) return new Uint8Array();
  const n = frames.reduce((t, f) => t + f.length, 0);
  return joined('ID3', [3, 0, 0, (n >> 21) & 127, (n >> 14) & 127, (n >> 7) & 127, n & 127], ...frames);
}

function vorbisComments(tags, mask, channels) {
  const list = given(tags).map(([name, id]) => `${id}=${tags[name]}`);
  // Only needed when it isn't the usual layout; harmless otherwise.
  if (mask && channels > 2) list.push(`WAVEFORMATEXTENSIBLE_CHANNEL_MASK=0x${mask.toString(16)}`);
  const str = (s) => { const b = enc.encode(s); return joined(le(b.length), b); };
  return joined(str('zip.media'), le(list.length), ...list.map(str));
}

function wavHeader({ channels, rate, bits, float, mask, tags, size }) {
  const width = bits / 8, plain = channels <= 2 && bits <= 16;
  const code = float ? 3 : 1;
  const base = [...le(channels, 2), ...le(rate), ...le(rate * channels * width), ...le(channels * width, 2), ...le(bits, 2)];
  const GUID = [0, 0, 0, 0, 0x10, 0, 0x80, 0, 0, 0xaa, 0, 0x38, 0x9b, 0x71];
  const fmt = plain || (float && channels <= 2) ? joined(le(code, 2), base, float ? [0, 0] : [])
    : joined(le(0xfffe, 2), base, le(22, 2), le(bits, 2), le(mask), le(code, 2), GUID);
  const info = given(tags).map(([name, , , id]) => chunk(id, le, joined(tags[name], [0])));
  const parts = [chunk('fmt ', le, fmt), float ? chunk('fact', le, joined(le(size / (width * channels)))) : [],
    info.length ? chunk('LIST', le, joined('INFO', ...info)) : []];
  const before = joined(...parts);
  const total = 4 + before.length + 8 + size + (size & 1);
  if (total > 0xffffffff) throw new Error('over 4 GB, more than a WAV can hold: use FLAC, fewer bits or a lower rate');
  return joined('RIFF', le(total), 'WAVE', before, 'data', le(size));
}

function aiffHeader({ channels, rate, bits, tags, size }) {
  const width = bits / 8;
  const e = Math.floor(Math.log2(rate));
  const comm = joined(be(channels, 2), be(size / (width * channels)), be(bits, 2), be(16383 + e, 2), be(rate * 2 ** (31 - e)), be(0));
  const tag = id3Tag(tags);
  const before = joined(chunk('COMM', be, comm), tag.length ? chunk('ID3 ', be, tag) : []);
  const total = 4 + before.length + 16 + size + (size & 1);
  if (total > 0xffffffff) throw new Error('over 4 GB, more than an AIFF can hold: use FLAC, fewer bits or a lower rate');
  return joined('FORM', be(total), 'AIFF', before, 'SSND', be(8 + size), be(0), be(0));
}

/** Interleave blocks into bytes. */
function pcmBytes(block, { bits, float, little, unsigned }) {
  const n = block[0].length, channels = block.length, width = bits / 8;
  const out = new Uint8Array(n * channels * width), v = new DataView(out.buffer);
  block.forEach((x, c) => {
    for (let i = 0, p = c * width; i < n; i++, p += channels * width) {
      if (float) v.setFloat32(p, x[i], little);
      else if (width === 2) v.setInt16(p, x[i], little);
      else if (width === 4) v.setInt32(p, x[i], little);
      else if (width === 1) out[p] = unsigned ? x[i] + 128 : x[i];
      else {
        out[p + 1] = x[i] >> 8;
        out[p + (little ? 0 : 2)] = x[i];
        out[p + (little ? 2 : 0)] = x[i] >> 16;
      }
    }
  });
  return out;
}

/** What writes each format: { push(block) → [bytes], end() → [bytes], header() → [bytes], after() → [bytes] }. */
async function writer(job, channels) {
  const { to, rate, bits, float, mask, bitrate, tags } = job;
  if (to === 'mp3') {
    const e = await (await import('./mp3.js')).mp3Encoder({ channels, rate, bitrate });
    return { push: (b) => [e.push(b)], end: () => [e.end()], header: () => [id3Tag(tags)] };
  }
  const whole = float ? null : Array.from({ length: channels }, () => quantiser(bits, job.dither));
  const ints = (b) => (whole ? b.map((x, c) => whole[c](x)) : b);
  if (to === 'flac') {
    const e = (await import('./flac.js')).flacEncoder({ channels, rate, bits });
    return { push: (b) => e.push(ints(b)), end: () => e.end(), header: () => e.header(vorbisComments(tags, mask, channels)) };
  }
  const little = to === 'wav';
  const head = little ? wavHeader : aiffHeader;
  return {
    push: (b) => [pcmBytes(ints(b), { bits, float, little, unsigned: little })],
    end: () => [],
    header: (size) => [head({ channels, rate, bits, float, mask, tags, size })],
    after: (size) => (size & 1 ? [new Uint8Array(1)] : []),
  };
}

/**
 * Write one file; returns a Blob. `job`: { src, from (its rate), channels (to keep, from 0), mix,
 * to, rate, bits, float, dither, bitrate, mask, tags }, as audioPlan works out.
 */
export async function convertAudio(blob, job, onBytes = () => {}) {
  const count = job.mix ? 1 : job.channels.length;
  const w = await writer(job, count);
  const change = job.rate === job.from ? null : Array.from({ length: count }, () => resampler(job.from, job.rate));
  const done = [];
  let parts = [], held = 0, size = 0, frames = 0;
  const keep = (list) => {
    for (const b of list) {
      if (!b.length) continue;
      parts.push(b);
      held += b.length;
      size += b.length;
    }
    if (held < PART) return;
    done.push(new Blob(parts));
    parts = [];
    held = 0;
  };
  for await (const all of samples(blob, job.src, onBytes)) {
    let block = job.channels.map((c) => all[c]);
    frames += block[0].length;
    if (job.mix) {
      const sum = new Float64Array(block[0].length);
      for (const x of block) for (let i = 0; i < sum.length; i++) sum[i] += x[i];
      for (let i = 0; i < sum.length; i++) sum[i] /= block.length;
      block = [sum];
    }
    if (change) block = block.map((x, c) => change[c].push(x));
    if (block[0].length) keep(w.push(block));
  }
  if (change) {
    const block = change.map((r) => r.end(frames));
    if (block[0].length) keep(w.push(block));
  }
  keep(w.end());
  const after = w.after?.(size) || [];
  return new Blob([...w.header(size), ...done, ...parts, ...after]);
}
