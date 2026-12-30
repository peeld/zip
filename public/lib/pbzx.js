// pbzx, decode only: what Apple wraps the cpio in a .pkg's Payload or a
// .xip's Content with. No DOM. There's no spec: this follows the open source
// pbzx tools, and what the files hold.
//
// "pbzx", then big-endian 64-bit numbers: the chunk size (16 MB), and for each
// chunk its size, its packed size and the data, an .xz file of its own. A chunk
// that didn't shrink is stored: its two sizes are equal. It ends with the
// file, or after a chunk smaller than the chunk size.
import { blobReader, toStream } from './source.js';
import { unxz, isXz } from './xz.js';

const cutOff = () => new Error('pbzx data is cut off');

/** Decompress a pbzx Blob to a stream. onBytes(n) reports progress through the input. */
export function unpbzx(blob, { onBytes = () => {} } = {}) {
  async function* all() {
    const src = blobReader(blob, cutOff);
    const head = await src.read(12);
    if (String.fromCharCode(...head.subarray(0, 4)) !== 'pbzx') throw new Error('not pbzx data');
    if (head.length < 12) throw cutOff();
    const u64 = (b, at) => Number(new DataView(b.buffer, b.byteOffset).getBigUint64(at));
    const full = u64(head, 4);
    onBytes(12);
    for (;;) {
      const at = src.pos;
      const h = await src.read(16);
      if (!h.length) return;
      if (h.length < 16) throw cutOff();
      const size = u64(h, 0), packed = u64(h, 8);
      if (size > full || !packed) throw new Error(`corrupt pbzx data: chunk size, at byte ${at}`);
      const start = src.pos;
      if (start + packed > blob.size) throw cutOff();
      const chunk = blob.slice(start, start + packed);
      const xz = isXz(new Uint8Array(await chunk.slice(0, 6).arrayBuffer()));
      if (!xz && packed !== size) throw new Error(`the pbzx chunk at byte ${at} isn't xz, which is the only kind supported`);
      let n = 0;
      const reader = (packed === size ? chunk.stream() : unxz(chunk)).getReader();
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          n += value.length;
          if (n > size) break;
          yield value;
        }
      } finally {
        reader.cancel().catch(() => {});
      }
      if (n !== size) throw new Error(`corrupt pbzx data: the chunk at byte ${at} has the wrong size`);
      await src.skip(packed);
      onBytes(src.pos - at);
      if (size < full) return;
    }
  }
  return toStream(all());
}
