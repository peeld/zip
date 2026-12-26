// zlib (RFC 1950): a 2-byte header, raw Deflate, then an Adler-32 of the
// output (big-endian). .zz files (pigz -z, zlib-flate, openssl zlib), git's
// loose objects, the streams inside PDFs. No DOM.
//
//   zlib(stream)                 -> ReadableStream (CompressionStream('deflate'))
//   unzlib(blob, { onBytes })    -> ReadableStream
//   zlibInfo(bytes)              -> { window, level, dict } or throws
//   gitObject(bytes)             -> { type, size } of a git loose object's header, or null
//
// Decompressing goes through the native DecompressionStream('deflate') first.
// It refuses anything after the stream and its errors say little, so when it
// fails our own inflater (lib/inflate.js) runs instead, skipping what was
// already passed on: it finds the end of the Deflate data, checks the
// Adler-32 there and ignores what follows (as Python's zlib and zlib-flate do), or
// says what's wrong.
import { blobReader, toStream } from './source.js';

const LEVELS = ['fastest', 'fast', 'default', 'maximum']; // FLEVEL: what the compressor says it did

/** Is this the start of a zlib stream? CM 8 (deflate), a window of 32 KB at most, the header checksum. */
export const isZlib = (b) => b.length >= 2 && (b[0] & 0x0f) === 8 && b[0] >> 4 <= 7 && ((b[0] << 8) | b[1]) % 31 === 0;

/**
 * The header: { window (bytes), level (FLEVEL's word), dict (a preset
 * dictionary is needed) }. Throws if it isn't zlib.
 */
export function zlibInfo(b) {
  if (!isZlib(b)) throw new Error('not zlib data (no zlib header)');
  return { window: 1 << ((b[0] >> 4) + 8), level: LEVELS[b[1] >> 6], dict: !!(b[1] & 0x20) };
}

const DICT = "this zlib stream needs a preset dictionary (FDICT), which isn't supported";

/** Compress a stream to zlib (the browser's default level). */
export function zlib(stream) {
  return stream.pipeThrough(new CompressionStream('deflate'));
}

/** Adler-32 (RFC 1950), streaming: { update(bytes), value() }. */
export function adler32() {
  let a = 1, b = 0;
  return {
    update(d) {
      for (let i = 0; i < d.length;) {
        // zlib's NMAX: the most bytes before a and b need the modulo (in 32 bits; doubles have room to spare).
        const end = Math.min(d.length, i + 5552);
        for (; i < end; i++) { a += d[i]; b += a; }
        a %= 65521; b %= 65521;
      }
    },
    value: () => ((b << 16) | a) >>> 0,
  };
}

/**
 * Decompress a zlib Blob to a stream. The Adler-32 is checked; bytes after
 * the end of the stream are ignored. onBytes(n) reports progress through the input.
 */
export function unzlib(blob, { onBytes = () => {} } = {}) {
  let reported = 0;
  const report = (pos) => { if (pos > reported) { onBytes(pos - reported); reported = pos; } };
  async function* all() {
    const info = zlibInfo(new Uint8Array(await blob.slice(0, 2).arrayBuffer()));
    if (info.dict) throw new Error(DICT);
    let emitted = 0;
    try {
      for await (const c of native(blob, report)) { emitted += c.length; yield c; }
      report(blob.size);
      return;
    } catch { /* ours says why, or reads past trailing bytes */ }
    yield* ours(blob, emitted, report);
  }
  return toStream(all());
}

async function* native(blob, report) {
  let read = 0;
  const tap = new TransformStream({ transform(c, ctl) { read += c.length; report(read); ctl.enqueue(c); } });
  const reader = blob.stream().pipeThrough(tap).pipeThrough(new DecompressionStream('deflate')).getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}

/** Our inflater from the start, yielding after the first `skip` output bytes, then the Adler-32 check. */
async function* ours(blob, skip, report) {
  const { inflateChunks } = await import('./inflate.js');
  const cutOff = () => new Error('zlib data is cut off');
  let end = 2;
  const sum = adler32();
  let out = 0;
  for await (const c of inflateChunks(blobReader(blob.slice(2), cutOff), { cutOff, onPos: (p) => { end = 2 + p; report(end); } })) {
    sum.update(c);
    const cut = Math.max(0, skip - out);
    out += c.length;
    if (cut < c.length) yield cut ? c.subarray(cut) : c;
  }
  const t = new Uint8Array(await blob.slice(end, end + 4).arrayBuffer());
  if (t.length < 4) throw cutOff();
  if ((((t[0] << 24) | (t[1] << 16) | (t[2] << 8) | t[3]) >>> 0) !== sum.value()) {
    throw new Error('corrupt zlib data: the Adler-32 checksum does not match');
  }
  report(blob.size);
}

/**
 * The start of a git loose object (`blob 123\0…`, also tree, commit, tag),
 * or null: { type, size }.
 */
export function gitObject(b) {
  const m = /^(blob|tree|commit|tag) (\d+)\0/.exec(String.fromCharCode(...b.subarray(0, 32)));
  return m ? { type: m[1], size: +m[2] } : null;
}
