// MP3 writing: LAME 3.100 as WebAssembly (public/vendor/lame/), fetched the
// first time an MP3 is made. Runs in the worker with the rest. No DOM.
import { loadWasm } from '../core/wasm.js';

/**
 * An encoder at a constant bitrate: { push(Float64Array[], -1 to 1) → bytes, end() → bytes }.
 * `rate` must be one MP3 has. One instance an encoder: its memory goes with it.
 */
export async function mp3Encoder({ channels, rate, bitrate }) {
  const { exports: lame } = await loadWasm(new URL('../vendor/lame/mp3.wasm.js', import.meta.url), {
    env: { emscripten_notify_memory_growth() {} },
    wasi_snapshot_preview1: { proc_exit(code) { throw new Error(`the MP3 encoder stopped (${code})`); } },
  });
  lame._initialize();
  // The wrapper's own parameters: channels, rate in, bitrate, VBR quality (a float; -1: constant), rate out.
  const args = lame.malloc(20);
  const v = new DataView(lame.memory.buffer, args, 20);
  v.setInt32(0, channels, true);
  v.setInt32(4, rate, true);
  v.setInt32(8, bitrate, true);
  v.setFloat32(12, -1, true);
  v.setInt32(16, rate, true);
  const enc = lame.enc_init(args);
  lame.free(args);
  if (!enc) throw new Error(`the MP3 encoder doesn't take ${rate} Hz at ${bitrate} kb/s`);

  /** The bytes a call made. Its memory may have grown (and moved), so look it up again each time. */
  function made(n) {
    if (n < 0) throw new Error(`the MP3 encoder failed (${n})`);
    return new Uint8Array(lame.memory.buffer, lame.enc_get_out_buf(enc), n).slice();
  }

  return {
    push(chunk) {
      const n = chunk[0].length;
      const table = lame.enc_get_pcm(enc, n);
      if (!table) throw new Error('the MP3 encoder ran out of memory');
      const at = new Uint32Array(lame.memory.buffer, table, channels).slice();
      chunk.forEach((c, i) => new Float32Array(lame.memory.buffer, at[i], n).set(c));
      return made(lame.enc_encode(enc, n));
    },
    end: () => made(lame.enc_flush(enc)),
  };
}
