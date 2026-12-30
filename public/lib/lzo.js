// LZO1X decompression (what squashfs's "lzo" compressor and lzop use: lib/lzop.js), one
// block at a time. Decode only. No DOM. Follows the Linux kernel's
// lzo1x_decompress_safe: every read and write is bounds-checked, and the
// block must end with the end-of-stream marker (a distance-16384 M4 match
// of length 3) exactly at the end of the input.
//
// Instructions, by the first byte t (state: literals copied after the last one):
//   0-15   state 0: a literal run (t + 3, longer with zero bytes);
//          state 1-3: a 2-byte match up to 1 KB back; state 4: a 3-byte one 2-3 KB back.
//   16-31  M4: up to 48 KB back (16384 + …); distance 16384 is the end.
//   32-63  M3: up to 16 KB back, length (t & 31) + 2 (longer with zero bytes).
//   64-255 M2: up to 2 KB back, length (t >> 5) + 1.
// The low 2 bits of a match's distance bytes are 0-3 literals to copy after it.

const corrupt = (what) => new Error(`corrupt LZO data${what ? `: ${what}` : ''}`);
const MAX_255_COUNT = (2 ** 32 - 1) / 255 - 2; // the kernel's limit on runs of zero length bytes

/** Decompress one LZO1X block `src` to at most `max` bytes. Throws if it's corrupt. */
export function lzo1xDecode(src, max) {
  const out = new Uint8Array(max);
  const end = src.length;
  let ip = 0, op = 0, state = 0, t, next = 0, m = 0;
  const needIn = (n) => { if (ip + n > end) throw corrupt('cut off'); };
  const needOut = (n) => { if (op + n > max) throw corrupt('output too big'); };
  const literals = (n) => {
    needIn(n);
    needOut(n);
    out.set(src.subarray(ip, ip + n), op);
    ip += n;
    op += n;
  };
  /** A length longer than its field: each zero byte adds 255, then the next byte. */
  const longLength = (base) => {
    const from = ip;
    for (;;) {
      needIn(1);
      if (src[ip] !== 0) break;
      ip++;
    }
    const zeros = ip - from;
    if (zeros > MAX_255_COUNT) throw corrupt('length');
    return zeros * 255 + base + src[ip++];
  };

  needIn(1);
  if (src[0] > 17) {
    // The first byte may start with a literal run of t - 17.
    t = src[ip++] - 17;
    literals(t);
    state = t < 4 ? t : 4;
  }
  for (;;) {
    let copy; // match length to copy, from `m`
    needIn(1);
    t = src[ip++];
    if (t < 16) {
      if (state === 0) {
        if (t === 0) t = longLength(15);
        literals(t + 3);
        state = 4;
        continue;
      }
      needIn(1);
      next = t & 3;
      if (state !== 4) {
        m = op - 1 - (t >> 2) - (src[ip++] << 2);
        copy = 2;
      } else {
        m = op - (1 + 0x0800) - (t >> 2) - (src[ip++] << 2);
        copy = 3;
      }
    } else if (t >= 64) {
      needIn(1);
      next = t & 3;
      m = op - 1 - ((t >> 2) & 7) - (src[ip++] << 3);
      copy = (t >> 5) + 1;
    } else if (t >= 32) {
      copy = (t & 31) + 2;
      if (copy === 2) copy = longLength(31) + 2;
      needIn(2);
      const d = src[ip] | (src[ip + 1] << 8);
      ip += 2;
      m = op - 1 - (d >> 2);
      next = d & 3;
    } else {
      m = op - ((t & 8) << 11);
      copy = (t & 7) + 2;
      if (copy === 2) copy = longLength(7) + 2;
      needIn(2);
      const d = src[ip] | (src[ip + 1] << 8);
      ip += 2;
      m -= d >> 2;
      next = d & 3;
      if (m === op) {
        // The end marker: it must be the M4 of length 3, at the end of the input.
        if (copy !== 3) throw corrupt('bad end marker');
        if (ip !== end) throw corrupt('data after the end marker');
        return out.subarray(0, op);
      }
      m -= 0x4000;
    }
    if (m < 0) throw corrupt('match points before the data');
    needOut(copy);
    for (const e = op + copy; op < e;) out[op++] = out[m++];
    state = next;
    literals(next);
  }
}
