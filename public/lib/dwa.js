// DWAA and DWAB, two of OpenEXR's compressions (lib/exr.js loads this for a
// file that has one). They differ only in how many rows a block has. Colours
// are lossy, as in a JPEG: 8 × 8 pixels at a time through a cosine transform.
// Alpha is run lengths and the rest is Deflate, both exact. No DOM.
// See docs/ref/formats.md, "OpenEXR".

import { inflate, unmix, unrle } from './exr.js';
import { unhuffman } from './piz.js';
import { halfTable, toHalf } from './half.js';

const damaged = () => new Error("can't decode this image: damaged OpenEXR file (a block of its DWA data)");

const PLAIN = 0, LOSSY = 1, RUNS = 2; // how a channel is kept
const UINT = 0, HALF = 1, FLOAT = 2; // pixel types

/** Where each number of a block goes in its 8 × 8: from the top left corner, zigzag. */
const ZIGZAG = [
  0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28,
  35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63,
];

/** Files from before the rules were in the block (OpenEXR 2.2): by the channel's name, in any case. */
const OLD_RULES = [
  ...[['r', 0], ['red', 0], ['g', 1], ['grn', 1], ['green', 1], ['b', 2], ['blu', 2], ['blue', 2], ['y', -1], ['by', -1], ['ry', -1]]
    .flatMap(([name, colour]) => [HALF, FLOAT].map((type) => ({ name, type, colour, how: LOSSY, anyCase: true }))),
  ...[UINT, HALF, FLOAT].map((type) => ({ name: 'a', type, colour: -1, how: RUNS, anyCase: true })),
];

let lights = null; // for every 16-bit float as it's kept, the light it stands for, as one
function lightTable() {
  // A power up to 1, and e^2.2 to the power above: 0 for what isn't a finite number.
  const base = Math.fround(2.7182818 ** 2.2), power = Math.fround(2.2);
  return (lights ??= Uint16Array.from(halfTable(), (v) => {
    const a = Math.abs(v);
    return a < Infinity ? toHalf((v < 0 ? -1 : 1) * (a <= 1 ? a ** power : base ** (a - 1))) : 0;
  }));
}

/** The rules at b[i]: { rules, end }. Each is a name, a byte of how, and a pixel type. */
function readRules(b, i) {
  const end = i + (b[i] | (b[i + 1] << 8)), rules = [];
  if (!(end >= i + 2 && end <= b.length)) throw damaged();
  for (i += 2; i < end;) {
    const stop = b.indexOf(0, i);
    if (stop < 0 || stop + 3 > end) throw damaged();
    const how = b[stop + 1], r = { name: new TextDecoder().decode(b.subarray(i, stop)), type: b[stop + 2], colour: (how >> 4) - 1, how: (how >> 2) & 3, anyCase: !!(how & 1) };
    if (r.colour > 2 || r.how > RUNS || r.type > FLOAT || (r.how === LOSSY && r.type === UINT)) throw damaged();
    rules.push(r);
    i = stop + 3;
  }
  return { rules, end };
}

/** How each channel is kept, and the sets of three that were made brightness and two colours together. */
function sortChannels(planes, rules) {
  const layers = new Map();
  const how = planes.map(({ name, type }, k) => {
    const dot = name.lastIndexOf('.') + 1, layer = name.slice(0, dot), last = name.slice(dot);
    if (!layers.has(layer)) layers.set(layer, []);
    let way = PLAIN;
    for (const r of rules) { // the last that fits counts
      if (r.type !== type || (r.anyCase ? r.name.toLowerCase() !== last.toLowerCase() : r.name !== last)) continue;
      way = r.how;
      if (r.colour >= 0) layers.get(layer)[r.colour] = k;
    }
    return way;
  });
  const threes = [...layers.values()].filter(([r, g, b]) => r >= 0 && g >= 0 && b >= 0
    && [g, b].every((k) => planes[k].xs === planes[r].xs && planes[k].ys === planes[r].ys));
  if (threes.flat().some((k) => how[k] !== LOSSY)) throw damaged();
  return { how, threes };
}

/**
 * DWA data as an uncompressed block has it, `size` bytes. `planes`: each channel's
 * { name, type, nx, ny, xs, ys, bytes, linear }; the block is rows y0 to y0 + h - 1.
 */
export async function undwa(b, size, planes, y0, h) {
  if (b.length < 88) throw damaged();
  const view = new DataView(b.buffer, b.byteOffset, 88);
  const [version, plainSize, plainPacked, acPacked, dcPacked, runsPacked, runsSize, runsRaw, acCount, dcCount, acDeflated] =
    Array.from({ length: 11 }, (_, k) => view.getUint32(8 * k, true) + view.getUint32(8 * k + 4, true) * 2 ** 32);
  if (version > 2) throw damaged();
  const { rules, end } = version < 2 ? { rules: OLD_RULES, end: 88 } : readRules(b, 88);
  if (end + plainPacked + acPacked + dcPacked + runsPacked > b.length) throw damaged();
  const { how, threes } = sortChannels(planes, rules);

  // What the channels need. The file's own numbers have to fit, or they aren't believed.
  const sum = (way, each) => planes.reduce((n, c, k) => n + (how[k] === way ? each(c) : 0), 0);
  const all = (c) => c.nx * c.ny * c.bytes, squares = sum(LOSSY, (c) => Math.ceil(c.nx / 8) * Math.ceil(c.ny / 8));
  if (plainSize !== sum(PLAIN, all) || runsRaw !== sum(RUNS, all) || runsSize > 2 * runsRaw || dcCount !== squares || acCount > 63 * squares) throw damaged();

  let i = end;
  const next = (n) => b.subarray(i, i += n);
  const plainData = next(plainPacked), acData = next(acPacked), dcData = next(dcPacked), runsData = next(runsPacked);
  const numbers = (bytes) => new Uint16Array(bytes.buffer, 0, bytes.length >> 1);
  let plain, ac, dc, runs;
  try {
    plain = plainSize ? await inflate(plainData, plainSize) : null;
    ac = !acCount ? new Uint16Array() : acDeflated ? numbers(await inflate(acData, acCount * 2)) : unhuffman(acData, acCount);
    dc = dcCount ? numbers(unmix(await inflate(dcData, dcCount * 2))) : null;
    runs = runsRaw ? unrle(await inflate(runsData, runsSize), runsRaw) : null;
  } catch {
    throw damaged();
  }

  const out = new Uint8Array(size);
  const places = planes.map(() => []); // where each channel's rows go
  for (let y = y0, o = 0; y < y0 + h; y++) {
    planes.forEach((c, k) => {
      if (y % c.ys) return;
      places[k].push(o);
      o += c.nx * c.bytes;
    });
  }

  // The lossy ones: the sets of three, then the others.
  const sets = [...threes, ...how.flatMap((way, k) => (way === LOSSY && !threes.some((t) => t.includes(k)) ? [[k]] : []))];
  const from = { ac, dc, acAt: 0, dcAt: 0 };
  for (const set of sets) unlossy(from, set.map((k) => ({ ...planes[k], rows: places[k] })), out);

  let plainAt = 0, runsAt = 0;
  planes.forEach((c, k) => {
    const line = c.nx * c.bytes;
    if (how[k] === PLAIN) for (const o of places[k]) out.set(plain.subarray(plainAt, plainAt += line), o);
    if (how[k] !== RUNS) return;
    // All the channel's lowest bytes, then the next ones up.
    for (let byte = 0; byte < c.bytes; byte++) {
      for (const o of places[k]) for (let x = 0; x < c.nx; x++) out[o + x * c.bytes + byte] = runs[runsAt++];
    }
  });
  return out;
}

/** One channel, or three that go together, into `out`. Takes its numbers from `from`. */
function unlossy(from, set, out) {
  const { nx, ny } = set[0], across = Math.ceil(nx / 8), down = Math.ceil(ny / 8);
  const halves = halfTable(), { ac, dc } = from;
  const light = set.length === 3 || !set[0].linear ? lightTable() : null;
  const px = set.map(() => new Float64Array(64));
  let acAt = from.acAt, dcAt = from.dcAt; // the averages of one channel are all before the next one's
  const view = new DataView(out.buffer);
  for (let by = 0; by < down; by++) {
    for (let bx = 0; bx < across; bx++, dcAt++) {
      let flat = true;
      for (let c = 0; c < set.length; c++) {
        const d = px[c];
        d.fill(0);
        d[0] = halves[dc[dcAt + c * across * down]];
        let last = 0;
        for (let k = 1; k < 64;) {
          if (acAt >= ac.length) throw damaged();
          const v = ac[acAt++];
          if (v >= 0xff00) k += (v & 255) || 64; // a run of zeros; of 0: to the end
          else {
            d[ZIGZAG[k]] = halves[v];
            last = k++;
          }
        }
        if (last) {
          flat = false;
          uncosine(d, last);
        } else d.fill(d[0] / 8);
      }
      const n = flat ? 1 : 64;
      if (set.length === 3) {
        const [p, q, s] = px;
        for (let k = 0; k < n; k++) {
          const y = p[k], cb = q[k], cr = s[k];
          p[k] = y + 1.5747 * cr;
          q[k] = y - 0.1873 * cb - 0.4682 * cr;
          s[k] = y + 1.8556 * cb;
        }
      }
      const w = Math.min(8, nx - 8 * bx), tall = Math.min(8, ny - 8 * by);
      for (let c = 0; c < set.length; c++) {
        const d = px[c], { rows, bytes } = set[c];
        let v = 0;
        for (let y = 0; y < tall; y++) {
          for (let x = 0, o = rows[8 * by + y] + 8 * bx * bytes; x < w; x++, o += bytes) {
            if (!flat || !(x | y)) {
              v = toHalf(d[8 * y + x]);
              if (light) v = light[v];
            }
            if (bytes === 2) {
              out[o] = v;
              out[o + 1] = v >> 8;
            } else view.setFloat32(o, halves[v], true);
          }
        }
      }
    }
  }
  from.acAt = acAt;
  from.dcAt = dcAt + (set.length - 1) * across * down;
}

const cosine = (k) => Math.cos((k * Math.PI) / 16) / 2;
const C1 = cosine(1), C2 = cosine(2), C3 = cosine(3), C4 = cosine(4), C5 = cosine(5), C6 = cosine(6), C7 = cosine(7);

/** The first zigzag number on each row: the rows from there on are 0 if the last number comes before it. */
const ROW_STARTS = [0, 2, 3, 9, 10, 20, 21, 35];

/** The inverse cosine transform of an 8 × 8, in place. `last`: the last number, in zigzag order, that isn't 0. */
function uncosine(d, last) {
  for (let r = 0; r < 8 && ROW_STARTS[r] <= last; r++) eight(d, 8 * r, 1);
  for (let c = 0; c < 8; c++) eight(d, c, 8);
}

function eight(d, i, step) {
  const at1 = i + step, at2 = at1 + step, at3 = at2 + step, at4 = at3 + step, at5 = at4 + step, at6 = at5 + step, at7 = at6 + step;
  const d1 = d[at1], d2 = d[at2], d3 = d[at3], d5 = d[at5], d6 = d[at6], d7 = d[at7];
  const sum = C4 * (d[i] + d[at4]), diff = C4 * (d[i] - d[at4]), p = C2 * d2 + C6 * d6, q = C6 * d2 - C2 * d6;
  const e0 = sum + p, e1 = diff + q, e2 = diff - q, e3 = sum - p;
  const o0 = C1 * d1 + C3 * d3 + C5 * d5 + C7 * d7, o1 = C3 * d1 - C7 * d3 - C1 * d5 - C5 * d7;
  const o2 = C5 * d1 - C1 * d3 + C7 * d5 + C3 * d7, o3 = C7 * d1 - C5 * d3 + C3 * d5 - C1 * d7;
  d[i] = e0 + o0;
  d[at1] = e1 + o1;
  d[at2] = e2 + o2;
  d[at3] = e3 + o3;
  d[at4] = e3 - o3;
  d[at5] = e2 - o2;
  d[at6] = e1 - o1;
  d[at7] = e0 - o0;
}
