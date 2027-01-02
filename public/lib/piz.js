// PIZ, one of OpenEXR's compressions (lib/exr.js loads this for a file that
// uses it). Everything is 16-bit numbers; a 32-bit one is two of them. To pack
// a block: the values it uses are numbered from 0, each channel goes through a
// Haar wavelet, and the lot is Huffman coded. Here, backwards. No DOM.
// See docs/ref/formats.md, "OpenEXR".

const le16 = (b, i) => b[i] | (b[i + 1] << 8);
const le32 = (b, i) => (le16(b, i) | (le16(b, i + 2) << 16)) >>> 0;
const damaged = () => new Error("can't decode this image: damaged OpenEXR file (a block of its PIZ data)");

const SYMBOLS = 65537; // every 16-bit number, and one more for "repeat the last"
const MAX_LENGTH = 58; // of a code, in bits
const FAST = 12;       // codes up to this long are looked up in one go

// Kept from block to block: a file has thousands.
const lengths = new Uint8Array(SYMBOLS);
const byLength = new Int32Array(SYMBOLS);
const fast = new Int32Array(1 << FAST);
const values = new Uint16Array(65536);

/** `total` 16-bit numbers, from the Huffman data `b`. lib/dwa.js uses it too. */
export function unhuffman(b, total) {
  if (b.length < 20) throw damaged();
  const from = le32(b, 0), repeat = le32(b, 4), bits = le32(b, 12);
  if (from >= SYMBOLS || repeat >= SYMBOLS || from > repeat) throw damaged();

  let i = 20, held = 0, n = 0; // the last n bits of `held` are still to be used
  const take = (k) => {
    while (n < k) { held = (held << 8) | b[i++]; n += 8; }
    n -= k;
    return (held >>> n) & ((1 << k) - 1);
  };

  // The code lengths, 6 bits each; 59 to 63 are runs of unused numbers.
  const count = new Int32Array(MAX_LENGTH + 2);
  lengths.fill(0);
  for (let s = from; s <= repeat;) {
    if (i > b.length) throw damaged();
    const l = take(6);
    if (l > MAX_LENGTH) s += l === 63 ? take(8) + 6 : l - 57;
    else {
      if (l) count[l]++;
      lengths[s++] = l;
    }
    if (s > repeat + 1) throw damaged();
  }

  // The codes follow from the lengths: in order, the longest from 0. So a long
  // code starts with zeros, and its value is a small number however long it is.
  const first = new Int32Array(MAX_LENGTH + 2), start = new Int32Array(MAX_LENGTH + 2);
  for (let l = MAX_LENGTH; l > 0; l--) first[l] = (first[l + 1] + count[l + 1]) >> 1;
  for (let l = 1; l <= MAX_LENGTH; l++) start[l + 1] = start[l] + count[l];
  const next = new Int32Array(MAX_LENGTH + 2);
  fast.fill(0);
  for (let s = from; s <= repeat; s++) {
    const l = lengths[s];
    if (!l) continue;
    const k = next[l]++;
    byLength[start[l] + k] = s;
    if (l > FAST) continue;
    const at = (first[l] + k) << (FAST - l), end = at + (1 << (FAST - l));
    if (end > fast.length) throw damaged();
    fast.fill((s << 4) | l, at, end);
  }

  const out = new Uint16Array(total), data = i, last = b.length;
  held = n = 0;
  for (let o = 0; o < total;) {
    while (n < 24) { held = (held << 8) | (i < last ? b[i] : 0); i++; n += 8; }
    if (i > last + 4) throw damaged();
    const e = fast[(held >>> (n - FAST)) & (fast.length - 1)];
    let s = e >> 4;
    if (e) n -= e & 15;
    else {
      let l = FAST, v = take(FAST);
      do {
        if (++l > MAX_LENGTH || i > last + 4) throw damaged();
        v = v * 2 + take(1);
      } while (v < first[l]);
      if (v - first[l] >= count[l]) throw damaged();
      s = byLength[start[l] + v - first[l]];
    }
    if (s !== repeat) out[o++] = s;
    else {
      const run = take(8);
      if (!o || o + run > total) throw damaged();
      out.fill(out[o - 1], o, o += run);
    }
  }
  if ((i - data) * 8 - n > bits) throw damaged();
  return out;
}

/**
 * Undoes the wavelet, in place, on nx × ny numbers from `at`, `ox` apart in a
 * row and `oy` from row to row. From the coarsest step to the finest, each
 * average and difference become two numbers. `small`: all are under 2^14, when
 * the sums were plain signed ones; otherwise they wrap round at 16 bits.
 */
function unwavelet(d, at, nx, ox, ny, oy, small) {
  let a = 0, b = 0; // what `split` makes
  const split = small
    ? (l, h) => {
      const diff = (h << 16) >> 16;
      a = ((l << 16) >> 16) + (diff & 1) + (diff >> 1);
      b = a - diff;
    } : (l, h) => {
      b = (l - (h >> 1)) & 0xffff;
      a = (h + b - 0x8000) & 0xffff;
    };
  let p = 1;
  while (p * 2 <= Math.min(nx, ny)) p *= 2;
  for (p >>= 1; p >= 1; p >>= 1) {
    const right = ox * p, down = oy * p;
    let y = 0, row = at;
    for (; y + 2 * p <= ny; y += 2 * p, row += 2 * down) {
      let x = 0, i = row;
      for (; x + 2 * p <= nx; x += 2 * p, i += 2 * right) {
        split(d[i], d[i + down]);
        const a0 = a, b0 = b;
        split(d[i + right], d[i + right + down]);
        const a1 = a, b1 = b;
        split(a0, a1);
        d[i] = a;
        d[i + right] = b;
        split(b0, b1);
        d[i + down] = a;
        d[i + right + down] = b;
      }
      if (nx & p) { // a column left over
        split(d[i], d[i + down]);
        d[i] = a;
        d[i + down] = b;
      }
    }
    if (ny & p) { // a row left over
      for (let x = 0, i = row; x + 2 * p <= nx; x += 2 * p, i += 2 * right) {
        split(d[i], d[i + right]);
        d[i] = a;
        d[i + right] = b;
      }
    }
  }
}

/**
 * A block's `size` bytes, laid out as in an uncompressed one. `planes` are its
 * channels: { nx, ny (the numbers it has here), words (1 or 2 for each), ys (every ys-th row) };
 * the block is rows y0 to y0 + h - 1.
 */
export function unpiz(b, size, planes, y0, h) {
  if (b.length < 8) throw damaged();
  // Which values are used, a bit each, less the zeros at both ends. 0 always counts.
  const min = le16(b, 0), max = le16(b, 2);
  let i = 4, used = 1;
  if (max > 8191 || (min <= max && i + max - min + 5 > b.length)) throw damaged();
  values.fill(0);
  for (let k = min; k <= max; k++) {
    const bits = b[i++];
    for (let j = k ? 0 : 1; j < 8; j++) if (bits & (1 << j)) values[used++] = k * 8 + j;
  }
  const length = le32(b, i);
  i += 4;
  if (i + length > b.length) throw damaged();
  const d = unhuffman(b.subarray(i, i + length), size >> 1);

  const at = [];
  let start = 0;
  for (const { nx, ny, words } of planes) {
    at.push(start);
    for (let w = 0; w < words; w++) unwavelet(d, start + w, nx, words, ny, nx * words, used <= 1 << 14);
    start += nx * ny * words;
  }
  for (let k = 0; k < d.length; k++) d[k] = values[d[k]];

  // One channel after another, to row by row.
  const out = new Uint16Array(size >> 1);
  let o = 0;
  for (let y = y0; y < y0 + h; y++) {
    planes.forEach(({ nx, words, ys }, k) => {
      if (y % ys) return;
      const n = nx * words;
      out.set(d.subarray(at[k], at[k] + n), o);
      at[k] += n;
      o += n;
    });
  }
  return new Uint8Array(out.buffer);
}
