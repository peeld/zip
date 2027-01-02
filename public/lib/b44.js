// B44 and B44A, two of OpenEXR's compressions (lib/exr.js loads this for a
// file that has one). Every 4 × 4 pixels of a 16-bit channel take 14 bytes, so
// it's lossy, and always the same size; B44A puts 16 equal pixels in 3.
// See docs/ref/formats.md, "OpenEXR".

const damaged = () => new Error("can't decode this image: damaged OpenEXR file (a block of its B44 data)");

let logs = null; // for every 16-bit float, 8 × its logarithm, as one
function logTable() {
  if (logs) return logs;
  logs = new Uint16Array(65536); // below 0, infinite or not a number: 0
  const f = new Float32Array(1), bits = new Uint32Array(f.buffer);
  logs[0] = logs[0x8000] = 0xfc00; // 0 and -0: minus infinity
  for (let v = 1; v < 0x7c00; v++) {
    const e = v >> 10, m = v & 1023;
    f[0] = 8 * Math.log(e ? (1 + m / 1024) * 2 ** (e - 15) : m * 2 ** -24);
    // From 32 bits to 16. The results are all 0 or from 2^-8 to 134, so never too small or too big for it.
    const a = bits[0] & 0x7fffffff;
    if (!a) continue;
    let h = (a - 0x38000000) >> 13;
    const rest = a & 0x1fff;
    if (rest > 0x1000 || (rest === 0x1000 && h & 1)) h++;
    logs[v] = ((bits[0] >>> 16) & 0x8000) | h;
  }
  return logs;
}

/**
 * B44 data as an uncompressed block has it, `size` bytes. `planes`: each channel's { nx, ny, ys, bytes, half, linear }.
 * One channel comes after another; only the 16-bit floats are packed, the others are as they are.
 */
export function unb44(b, size, planes, y0, h) {
  const out = new Uint8Array(size);
  // Where each channel's rows go: an uncompressed block has them row by row.
  const places = planes.map(() => []);
  for (let y = y0, o = 0; y < y0 + h; y++) {
    planes.forEach((c, k) => {
      if (y % c.ys) return;
      places[k].push(o);
      o += c.nx * c.bytes;
    });
  }
  const s = new Uint16Array(16);
  let i = 0;
  planes.forEach(({ nx, ny, bytes, half, linear }, k) => {
    const rows = places[k];
    if (!half) {
      if (i + nx * ny * bytes > b.length) throw damaged();
      for (const o of rows) out.set(b.subarray(i, i += nx * bytes), o);
      return;
    }
    const table = linear && logTable();
    for (let y = 0; y < ny; y += 4) {
      for (let x = 0; x < nx; x += 4) {
        i += unpack(b, i, s);
        // The 4 × 4 at the right and bottom edges go past them.
        const across = Math.min(4, nx - x), down = Math.min(4, ny - y);
        for (let r = 0; r < down; r++) {
          for (let c = 0, o = rows[y + r] + 2 * x; c < across; c++) {
            // Kept so that a bigger number is a bigger float: the sign bit is the other way up, and below 0 so are the rest.
            let v = s[4 * r + c];
            v = v & 0x8000 ? v & 0x7fff : ~v & 0xffff;
            if (table) v = table[v];
            out[o++] = v;
            out[o++] = v >> 8;
          }
        }
      }
    }
  });
  return out;
}

/**
 * The 16 numbers at b[i], into `s`; returns how many bytes they took. The first is
 * whole (top byte first). Then a 6-bit shift, and 15 6-bit steps: down the
 * left column, then from each column to the next one.
 */
function unpack(b, i, s) {
  if (i + 3 > b.length) throw damaged();
  const first = (b[i] << 8) | b[i + 1], shift = b[i + 2] >> 2;
  if (shift >= 13) { // more than a step can need: they're all the same
    s.fill(first);
    return 3;
  }
  if (i + 14 > b.length) throw damaged();
  s[0] = first;
  let bits = b[i + 2], have = 2, at = i + 3; // the low 2 bits of the shift's byte are the first step's
  for (let k = 1; k < 16; k++) {
    if (have < 6) {
      bits = ((bits & 63) << 8) | b[at++];
      have += 8;
    }
    have -= 6;
    const step = (((bits >> have) & 63) - 32) << shift;
    if (k < 4) s[4 * k] = s[4 * k - 4] + step;
    else {
      const to = 4 * (k & 3) + (k >> 2); // row, then column
      s[to] = s[to - 1] + step;
    }
  }
  return 14;
}
