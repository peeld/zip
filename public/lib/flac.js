// FLAC, both ways: decodeFlac (samples out of a .flac) and flacEncoder. Our own
// code, whole numbers throughout, so both are lossless. No DOM.
//
// The encoder: blocks of 4096, the best of left/right, left/side, side/right and
// mid/side, fixed predictors or an 8th order linear one, Rice-coded in up to 64
// partitions. About what `flac -5` does. The decoder reads all of the format.
//
// Predictions are summed in doubles, not 32-bit ints: a 24-bit sample times a
// 15-bit coefficient, up to 32 times over, is under 2^53.
import { hasher } from './hash.js';

const BLOCK = 4096;

const CRC8 = new Uint8Array(256), CRC16 = new Uint16Array(256);
for (let i = 0; i < 256; i++) {
  let a = i, b = i << 8;
  for (let k = 0; k < 8; k++) {
    a = a & 0x80 ? (a << 1) ^ 0x07 : a << 1;
    b = b & 0x8000 ? (b << 1) ^ 0x8005 : b << 1;
  }
  CRC8[i] = a;
  CRC16[i] = b;
}
function crc8(b, from, to) {
  let c = 0;
  for (let i = from; i < to; i++) c = CRC8[c ^ b[i]];
  return c;
}
function crc16(b, from, to) {
  let c = 0;
  for (let i = from; i < to; i++) c = ((c << 8) & 0xffff) ^ CRC16[(c >> 8) ^ b[i]];
  return c;
}

// ---------------------------------------------------------------- decoding

const damaged = (what) => new Error(`damaged FLAC data: ${what}`);

class BitReader {
  constructor(bytes, pos) { this.b = bytes; this.p = pos; this.bit = 0; }
  /** `n` bits (0 to 32), unsigned. */
  read(n) {
    let v = 0;
    while (n > 0) {
      const left = 8 - this.bit, take = Math.min(left, n);
      v = v * (1 << take) + ((this.b[this.p] >> (left - take)) & ((1 << take) - 1));
      this.bit += take;
      n -= take;
      if (this.bit === 8) { this.bit = 0; this.p++; }
    }
    return v;
  }
  signed(n) {
    const v = this.read(n);
    return n && v >= 2 ** (n - 1) ? v - 2 ** n : v;
  }
  /** Zeros before the next 1. */
  unary() {
    let n = 0;
    for (;;) {
      if (this.p >= this.b.length) throw damaged('it ends too soon');
      const v = (this.b[this.p] << (24 + this.bit)) >>> 0;
      if (v) {
        const z = Math.clz32(v);
        this.bit += z + 1;
        if (this.bit === 8) { this.bit = 0; this.p++; }
        return n + z;
      }
      n += 8 - this.bit;
      this.bit = 0;
      this.p++;
    }
  }
  align() { if (this.bit) { this.bit = 0; this.p++; } }
}

const FIXED = [[], [1], [2, -1], [3, -3, 1], [4, -6, 4, -1]];

function residual(r, out, order) {
  const n = out.length;
  const method = r.read(2);
  if (method > 1) throw damaged('an unknown residual coding');
  const width = method ? 5 : 4, escape = method ? 31 : 15;
  const parts = 1 << r.read(4);
  const each = n / parts;
  if (each % 1 || each < order) throw damaged('a bad partition');
  for (let part = 0, i = order; part < parts; part++) {
    const end = (part + 1) * each;
    const k = r.read(width);
    if (k === escape) {
      const bits = r.read(5);
      for (; i < end; i++) out[i] = r.signed(bits);
    } else {
      const mul = 2 ** k;
      for (; i < end; i++) {
        const v = r.unary() * mul + r.read(k);
        out[i] = v % 2 ? -(v + 1) / 2 : v / 2;
      }
    }
  }
}

function subframe(r, n, bits) {
  if (r.read(1)) throw damaged('a bad subframe');
  const type = r.read(6);
  const wasted = r.read(1) ? r.unary() + 1 : 0;
  bits -= wasted;
  if (bits < 1) throw damaged('a bad subframe');
  const out = new Float64Array(n);
  if (type === 0) out.fill(r.signed(bits));
  else if (type === 1) for (let i = 0; i < n; i++) out[i] = r.signed(bits);
  else {
    const lpc = type >= 32;
    const order = lpc ? type - 31 : type - 8;
    if (order < 0 || (!lpc && order > 4) || order > n) throw damaged('an unknown kind of subframe');
    for (let i = 0; i < order; i++) out[i] = r.signed(bits);
    let coef = FIXED[order], div = 1;
    if (lpc) {
      const precision = r.read(4) + 1, shift = r.signed(5);
      if (precision === 16 || shift < 0) throw damaged('a bad predictor');
      coef = Array.from({ length: order }, () => r.signed(precision));
      div = 2 ** shift;
    }
    residual(r, out, order);
    for (let i = order; i < n; i++) {
      let sum = 0;
      for (let j = 0; j < order; j++) sum += coef[j] * out[i - 1 - j];
      out[i] += lpc ? Math.floor(sum / div) : sum;
    }
  }
  if (wasted) for (let i = 0; i < n; i++) out[i] *= 2 ** wasted;
  return out;
}

const SIZES = [0, 192, 576, 1152, 2304, 4608, 0, 0, 256, 512, 1024, 2048, 4096, 8192, 16384, 32768];
const DEPTHS = [0, 8, 12, 0, 16, 20, 24, 32];

/** One frame at `at` in `b`: { channels: [Float64Array of whole numbers], bits, end }. */
function frame(b, at, stream) {
  if (b[at] !== 0xff || (b[at + 1] & 0xfe) !== 0xf8) throw damaged('a frame doesn\'t start where it should');
  const r = new BitReader(b, at + 2);
  const sizeCode = r.read(4), rateCode = r.read(4), layout = r.read(4), depthCode = r.read(3);
  r.read(1);
  // The frame's number, coded like UTF-8.
  const lead = r.read(8);
  for (let m = 0x40; lead & 0x80 && lead & m; m >>= 1) r.read(8);
  const n = sizeCode === 6 ? r.read(8) + 1 : sizeCode === 7 ? r.read(16) + 1 : SIZES[sizeCode];
  if (rateCode === 12) r.read(8); else if (rateCode > 12) r.read(16);
  if (crc8(b, at, r.p) !== r.read(8)) throw damaged('a frame header fails its checksum');
  const count = layout < 8 ? layout + 1 : 2;
  const bits = DEPTHS[depthCode] || stream.bits;
  if (!n || layout > 10 || count !== stream.channels) throw damaged('a frame header makes no sense');
  const channels = [];
  for (let c = 0; c < count; c++) channels.push(subframe(r, n, bits + (layout === 8 && c === 1) + (layout === 9 && c === 0) + (layout === 10 && c === 1)));
  r.align();
  if (crc16(b, at, r.p) !== r.read(16)) throw damaged('a frame fails its checksum');
  const [x, y] = channels;
  if (layout === 8) for (let i = 0; i < n; i++) y[i] = x[i] - y[i];
  else if (layout === 9) for (let i = 0; i < n; i++) x[i] += y[i];
  else if (layout === 10) {
    for (let i = 0; i < n; i++) {
      const side = y[i], sum = x[i] * 2 + (side & 1);
      x[i] = (sum + side) / 2;
      y[i] = (sum - side) / 2;
    }
  }
  return { channels, bits, end: r.p };
}

const CHUNK = 4 << 20;

/** The samples of a FLAC file, a frame at a time, from -1 to 1. `src` is audioInfo's. */
export async function* decodeFlac(blob, src, onBytes = () => {}) {
  // No frame is bigger than its samples stored plainly, and a bit over.
  const most = src.maxBlock * src.channels * (src.bits / 8 + 1) + 1024;
  let b = new Uint8Array(), p = 0, at = src.offset, done = 0;
  for (;;) {
    if (b.length - p < most && at < blob.size) {
      const more = new Uint8Array(await blob.slice(at, at + Math.max(CHUNK, most)).arrayBuffer());
      const joined = new Uint8Array(b.length - p + more.length);
      joined.set(b.subarray(p));
      joined.set(more, b.length - p);
      at += more.length;
      b = joined;
      p = 0;
    }
    if (p >= b.length || (src.frames && done >= src.frames)) break;
    const f = frame(b, p, src);
    onBytes(f.end - p);
    p = f.end;
    const scale = 2 ** (1 - f.bits);
    for (const c of f.channels) for (let i = 0; i < c.length; i++) c[i] *= scale;
    done += f.channels[0].length;
    yield f.channels;
  }
  if (src.frames && done < src.frames) throw damaged('it ends too soon');
}

// ---------------------------------------------------------------- encoding

class BitWriter {
  constructor(size) { this.b = new Uint8Array(size); this.p = 0; this.acc = 0; this.n = 0; }
  /** The low `bits` (0 to 32) bits of a whole number. */
  write(v, bits) {
    if (bits > 16) { this.write(Math.floor(v / 65536), bits - 16); bits = 16; }
    if (!bits) return;
    this.acc = (this.acc << bits) | (v & ((1 << bits) - 1));
    this.n += bits;
    while (this.n >= 8) {
      this.n -= 8;
      this.put((this.acc >> this.n) & 255);
    }
    this.acc &= (1 << this.n) - 1;
  }
  put(byte) {
    if (this.p === this.b.length) {
      const b = new Uint8Array(this.b.length * 2);
      b.set(this.b);
      this.b = b;
    }
    this.b[this.p++] = byte;
  }
  align() { if (this.n) this.write(0, 8 - this.n); }
}

const fold = (r) => (r >= 0 ? r * 2 : -r * 2 - 1);

/** The Rice parameter for `n` values adding up to `sum` (folded), and about how many bits they take. */
function rice(sum, n) {
  const k = sum > n ? Math.min(30, Math.floor(Math.log2(sum / n))) : 0;
  return { k, bits: n * (k + 1) + sum / 2 ** k };
}

/** The best way to split a residual: { bits, order, ks }. */
function partitions(res, order) {
  const n = res.length;
  let top = 0;
  while (top < 6 && n % (2 << top) === 0 && n >> (top + 1) > order) top++;
  const each = n >> top;
  let sums = new Float64Array(1 << top);
  for (let i = order; i < n; i++) sums[(i / each) | 0] += fold(res[i]);
  let best = null;
  for (let po = top; po >= 0; po--) {
    const size = n >> po;
    const ks = [];
    let bits = 6;
    for (let i = 0; i < sums.length; i++) {
      const r = rice(sums[i], size - (i ? 0 : order));
      ks.push(r.k);
      bits += r.bits + 5;
    }
    if (!best || bits < best.bits) best = { bits, order: po, ks };
    sums = Float64Array.from({ length: sums.length >> 1 }, (_, i) => sums[2 * i] + sums[2 * i + 1]);
  }
  return best;
}

function fixedResidual(x, order) {
  let r = x;
  for (let o = 0; o < order; o++) {
    const d = new Float64Array(x.length);
    for (let i = o + 1; i < x.length; i++) d[i] = r[i] - r[i - 1];
    r = d;
  }
  return r;
}

const LPC_ORDER = 8, PRECISION = 14;
const windows = new Map();

/** A Tukey window: flat, with a cosine at each end. */
function tukey(n) {
  if (!windows.has(n)) {
    const w = new Float64Array(n).fill(1), edge = Math.floor(n / 4);
    for (let i = 0; i < edge; i++) w[i] = w[n - 1 - i] = 0.5 - 0.5 * Math.cos(Math.PI * (i + 0.5) / edge);
    windows.clear(); // only the last block is another size
    windows.set(n, w);
  }
  return windows.get(n);
}

/** An 8th order linear predictor in whole numbers: { coef, shift }, or null when there's no use in one. */
function predictor(x) {
  const n = x.length;
  if (n <= LPC_ORDER * 4) return null;
  const w = tukey(n);
  const y = Float64Array.from(x, (v, i) => v * w[i]);
  const r = new Float64Array(LPC_ORDER + 1);
  for (let lag = 0; lag <= LPC_ORDER; lag++) {
    let sum = 0;
    for (let i = lag; i < n; i++) sum += y[i] * y[i - lag];
    r[lag] = sum;
  }
  if (!r[0]) return null;
  // Levinson-Durbin.
  let a = new Float64Array(LPC_ORDER);
  let err = r[0];
  for (let i = 0; i < LPC_ORDER; i++) {
    let k = r[i + 1];
    for (let j = 0; j < i; j++) k -= a[j] * r[i - j];
    k /= err;
    const next = a.slice();
    next[i] = k;
    for (let j = 0; j < i; j++) next[j] = a[j] - k * a[i - 1 - j];
    a = next;
    err *= 1 - k * k;
    if (!(err > 0)) return null;
  }
  const most = a.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
  if (!(most > 0)) return null;
  const shift = Math.min(15, PRECISION - 2 - Math.floor(Math.log2(most)));
  if (shift < 0) return null;
  const limit = 2 ** (PRECISION - 1);
  let carry = 0;
  const coef = Array.from(a, (v) => {
    const want = v * 2 ** shift + carry;
    const q = Math.max(-limit, Math.min(limit - 1, Math.round(want)));
    carry = want - q;
    return q;
  });
  return { coef, shift };
}

function lpcResidual(x, { coef, shift }) {
  const [a, b, c, d, e, f, g, h] = coef;
  const div = 2 ** shift;
  const r = new Float64Array(x.length);
  for (let i = LPC_ORDER; i < x.length; i++) {
    r[i] = x[i] - Math.floor((a * x[i - 1] + b * x[i - 2] + c * x[i - 3] + d * x[i - 4] + e * x[i - 5] + f * x[i - 6] + g * x[i - 7] + h * x[i - 8]) / div);
    if (Math.abs(r[i]) >= 2 ** 30) return null;
  }
  return r;
}

/** How to store one channel of a block: { bits (about), write(BitWriter) }. */
function planSubframe(samples, bits) {
  const n = samples.length;
  let any = 0, flat = true;
  for (let i = 0; i < n; i++) { any |= samples[i]; if (samples[i] !== samples[0]) flat = false; }
  if (flat) return { bits: 8 + bits, write: (w) => { w.write(0, 8); w.write(samples[0], bits); } };
  // Bits that are 0 in every sample (16-bit sound in a 24-bit file) are said once.
  const wasted = 31 - Math.clz32(any & -any);
  const x = wasted ? samples.map((v) => v / 2 ** wasted) : samples;
  bits -= wasted;
  const head = (w, type) => {
    w.write(type << 1 | (wasted ? 1 : 0), 8);
    if (wasted) w.write(1, wasted);
  };
  let best = { bits: n * bits, write: (w) => { head(w, 1); for (let i = 0; i < n; i++) w.write(x[i], bits); } };
  const consider = (order, res, type, extra = 0, more = () => {}) => {
    const p = partitions(res, order);
    const cost = p.bits + order * bits + extra;
    if (cost >= best.bits) return;
    best = {
      bits: cost,
      write(w) {
        head(w, type);
        for (let i = 0; i < order; i++) w.write(x[i], bits);
        more(w);
        const wide = p.ks.some((k) => k > 14);
        w.write(wide ? 1 : 0, 2);
        w.write(p.order, 4);
        const each = n >> p.order;
        p.ks.forEach((k, part) => {
          w.write(k, wide ? 5 : 4);
          const mul = 2 ** k;
          for (let i = part ? part * each : order; i < (part + 1) * each; i++) {
            const v = fold(res[i]);
            const q = Math.floor(v / mul);
            for (let z = q; z > 0; z -= 16) w.write(0, Math.min(z, 16));
            w.write(1, 1);
            w.write(v - q * mul, k);
          }
        });
      },
    };
  };
  // The fixed predictor with the smallest residual.
  let small = Infinity, pick = 0, res = x;
  for (let order = 0; order <= Math.min(4, n - 1); order++) {
    const r = fixedResidual(x, order);
    let sum = 0;
    for (let i = 4; i < n; i++) sum += Math.abs(r[i]);
    if (sum < small) { small = sum; pick = order; res = r; }
  }
  consider(pick, res, 8 + pick);
  const lpc = predictor(x);
  const r = lpc && lpcResidual(x, lpc);
  if (r) {
    consider(LPC_ORDER, r, 31 + LPC_ORDER, 9 + LPC_ORDER * PRECISION, (w) => {
      w.write(PRECISION - 1, 4);
      w.write(lpc.shift, 5);
      for (const c of lpc.coef) w.write(c, PRECISION);
    });
  }
  return best;
}

/** About how many bits a channel takes, from its second differences. */
function guess(x) {
  let sum = 0;
  for (let i = 2; i < x.length; i++) sum += Math.abs(x[i] - 2 * x[i - 1] + x[i - 2]);
  return rice(sum * 2, x.length).bits;
}

/** One block of whole numbers (Int32Array a channel) as a FLAC frame. */
function encodeFrame(block, number, bits) {
  const n = block[0].length;
  let layout = block.length - 1;
  let subs;
  if (block.length === 2) {
    const [l, r] = block;
    const mid = new Int32Array(n), side = new Int32Array(n);
    for (let i = 0; i < n; i++) { mid[i] = (l[i] + r[i]) >> 1; side[i] = l[i] - r[i]; }
    // A quick guess at each picks the pair; only those two are worked out in full.
    const [L, R, M, S] = [l, r, mid, side].map(guess);
    const ways = [[L + R, 1, l, r], [L + S, 8, l, side], [S + R, 9, side, r], [M + S, 10, mid, side]];
    ways.sort((a, b) => a[0] - b[0]);
    const pair = ways[0].slice(2);
    layout = ways[0][1];
    subs = pair.map((c) => planSubframe(c, bits + (c === side)));
  } else {
    subs = block.map((c) => planSubframe(c, bits));
  }
  const w = new BitWriter(1024 + n * block.length * (bits / 8 + 1));
  w.write(0xfff8, 16);
  w.write(n === BLOCK ? 12 : 7, 4);
  w.write(0, 4); // the rate: as STREAMINFO says
  w.write(layout, 4);
  w.write({ 8: 1, 16: 4, 24: 6 }[bits], 3);
  w.write(0, 1);
  if (number < 0x80) w.write(number, 8);
  else {
    let more = 1;
    while (number >= 2 ** (6 * more + 6 - more)) more++;
    w.write((0xff00 >> (more + 1)) & 0xff | Math.floor(number / 2 ** (6 * more)), 8);
    for (let i = more - 1; i >= 0; i--) w.write(0x80 | (Math.floor(number / 2 ** (6 * i)) & 63), 8);
  }
  if (n !== BLOCK) w.write(n - 1, 16);
  w.write(crc8(w.b, 0, w.p), 8);
  for (const s of subs) s.write(w);
  w.align();
  w.write(crc16(w.b, 0, w.p), 16);
  return w.b.slice(0, w.p);
}

/** A metadata block. */
export function metadata(type, body, last = false) {
  const b = new Uint8Array(4 + body.length);
  b.set([type | (last ? 0x80 : 0), body.length >> 16, body.length >> 8, body.length]);
  b.set(body, 4);
  return b;
}

/**
 * Write a FLAC file: { push(Int32Array[]) → bytes to add, end() → bytes, header(commentBytes) → bytes to go in front }.
 * The header comes last: it has the length and the MD5 of the samples.
 */
export function flacEncoder({ channels, rate, bits }) {
  const md5 = hasher('md5');
  const width = bits / 8;
  let held = Array.from({ length: channels }, () => new Int32Array(BLOCK));
  let fill = 0, number = 0, total = 0, small = Infinity, big = 0;

  function emit(n) {
    const block = n === BLOCK ? held : held.map((c) => c.slice(0, n));
    const raw = new Uint8Array(n * channels * width);
    for (let i = 0, p = 0; i < n; i++) for (let c = 0; c < channels; c++) for (let k = 0; k < width; k++) raw[p++] = block[c][i] >> (8 * k);
    md5.update(raw);
    const f = encodeFrame(block, number++, bits);
    total += n;
    small = Math.min(small, f.length);
    big = Math.max(big, f.length);
    fill = 0;
    return f;
  }

  return {
    push(chunk) {
      const out = [];
      for (let p = 0, n = chunk[0].length; p < n;) {
        const take = Math.min(BLOCK - fill, n - p);
        for (let c = 0; c < channels; c++) held[c].set(chunk[c].subarray(p, p + take), fill);
        fill += take;
        p += take;
        if (fill === BLOCK) out.push(emit(BLOCK));
      }
      return out;
    },
    end: () => (fill ? [emit(fill)] : []),
    header(comments) {
      const b = new Uint8Array(34), v = new DataView(b.buffer);
      v.setUint16(0, BLOCK);
      v.setUint16(2, BLOCK);
      const min = small === Infinity ? 0 : small;
      b.set([min >> 16, min >> 8, min, big >> 16, big >> 8, big], 4);
      v.setUint32(10, ((rate << 12) | ((channels - 1) << 9) | ((bits - 1) << 4)) >>> 0 | Math.floor(total / 2 ** 32) & 15);
      v.setUint32(14, total >>> 0);
      b.set(md5.digest(), 18);
      return [new TextEncoder().encode('fLaC'), metadata(0, b), metadata(4, comments, true)];
    },
  };
}
