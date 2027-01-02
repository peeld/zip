// The boxes an MP4 or QuickTime file is made of: a length, a four-letter type,
// then data, or more boxes. For lib/audio.js and lib/video.js. (lib/cr3.js has
// its own: it reads boxes from the file one by one, and knows a uuid's.)

const ascii = (b, p, n) => String.fromCharCode(...b.subarray(p, p + n));
export const view = (b) => new DataView(b.buffer, b.byteOffset, b.byteLength);
const MAX_INDEX = 32 << 20;

/** The boxes in b[p, end): { type, at (of its data), end }. Stops at one that doesn't fit. */
export function* boxes(b, p = 0, end = b.length) {
  const v = view(b);
  while (p + 8 <= end) {
    let size = v.getUint32(p), head = 8;
    if (size === 1 && p + 16 <= end) { size = Number(v.getBigUint64(p + 8)); head = 16; }
    if (size === 0) size = end - p;
    if (size < head || p + size > end) return;
    yield { type: ascii(b, p + 4, 4), at: p + head, end: p + size };
    p += size;
  }
}

/** The box at a path of types inside `box`, or undefined. */
export const inside = (b, box, ...path) => path.reduce((x, type) => x && [...boxes(b, x.at + (x.type === 'meta' ? 4 : 0), x.end)].find((y) => y.type === type), box);

/** The file's own boxes, reading only their headers: { type, at (of the box), head, size }. The last may run past the end of a cut file. */
export async function* topBoxes(file) {
  for (let at = 0; at + 8 <= file.size;) {
    const h = new Uint8Array(await file.slice(at, at + 16).arrayBuffer());
    let size = view(h).getUint32(0), head = 8;
    if (size === 1 && h.length === 16) { size = Number(view(h).getBigUint64(8)); head = 16; }
    if (size === 0) size = file.size - at;
    if (size < head) return;
    yield { type: ascii(h, 4, 4), at, head, size };
    at += size;
  }
}

/** The index (`moov`), whole, as { b, root }. It may be at the end of the file. */
export async function readMoov(file) {
  for await (const box of topBoxes(file)) {
    if (box.type !== 'moov') continue;
    if (box.size > MAX_INDEX) throw new Error('an MP4 whose index is too big to read');
    const b = new Uint8Array(await file.slice(box.at, box.at + box.size).arrayBuffer());
    const [root] = boxes(b);
    if (!root) break; // cut off inside it
    return { b, root };
  }
  throw new Error('an MP4 with no index (moov): it was cut short, or never finished');
}

/** The sound codecs, by the type of the box that describes them. */
export const SOUND_CODECS = { mp4a: 'AAC', alac: 'ALAC', Opus: 'Opus', fLaC: 'FLAC', 'ac-3': 'AC-3', 'ec-3': 'E-AC-3', '.mp3': 'MP3' };
