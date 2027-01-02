// 16-bit floats (lib/exr.js, lib/b44.js, lib/dwa.js). No DOM.

let halves = null;
/** The value of every one of the 65536. */
export function halfTable() {
  return (halves ??= Float32Array.from({ length: 65536 }, (_, v) => {
    const e = (v >> 10) & 31, m = v & 1023;
    const n = e === 31 ? (m ? NaN : Infinity) : e ? (1 + m / 1024) * 2 ** (e - 15) : m * 2 ** -24;
    return v & 0x8000 ? -n : n;
  }));
}

const f = new Float32Array(1), bits = new Uint32Array(f.buffer);
/** A number as the nearest 16-bit float's bits; a tie goes to the even one. 65520 and up is infinity. */
export function toHalf(v) {
  f[0] = v;
  const n = bits[0], sign = (n >>> 16) & 0x8000, a = n & 0x7fffffff;
  if (a >= 0x477ff000) return sign | (a > 0x7f800000 ? 0x7e00 : 0x7c00);
  if (a < 0x38800000) { // under 2^-14, where they're 2^-24 apart
    const k = Math.abs(f[0]) * 2 ** 24, low = Math.floor(k), rest = k - low;
    return sign | (rest > 0.5 || (rest === 0.5 && low & 1) ? low + 1 : low);
  }
  // Half a step is added, less a little if that's already even; what's carried goes up into the exponent.
  return sign | ((a - 0x38000000 + 0xfff + ((a >> 13) & 1)) >> 13);
}
