// BCJ2 decode filter (x86), for lib/7z.js. No DOM. From the LZMA SDK's Bcj2.c (public domain).
//
// BCJ2 splits x86 code into four streams, which are compressed apart:
//   main   the code, without the addresses that were taken out
//   call   the addresses of CALL (E8), absolute and big-endian
//   jump   those of JMP (E9) and Jcc (0F 80 to 0F 8F)
//   flags  one range-coded bit for each of those opcodes: was its address taken out?
// The bits use LZMA's range coder, with a probability for each byte that can
// come before an E8, one for E9 and one for Jcc.

const BATCH = 1 << 18; // hand out output every 256 KB
const TOP = 2 ** 24;

/** The bytes of an async iterator of chunks: b[p] is the next one. Call more() when p reaches b.length. */
function feed(it, cutOff) {
  return {
    b: new Uint8Array(0),
    p: 0,
    async more() {
      do {
        const { value, done } = await it.next();
        if (done) throw cutOff();
        this.b = value;
      } while (!this.b.length);
      this.p = 0;
    },
  };
}

/** Put the four streams (async iterators of chunks: main, call, jump, flags) back together: yields `size` bytes. */
export async function* bcj2Chunks(inputs, size, { cutOff }) {
  try {
    if (!size) return;
    const [main, call, jump, flags] = inputs.map((it) => feed(it, cutOff));
    const probs = new Uint16Array(258).fill(1024);
    let range = 0xffffffff, code = 0;
    for (let i = 0; i < 5; i++) { // the first byte is always 0
      if (flags.p === flags.b.length) await flags.more();
      code = ((code << 8) | flags.b[flags.p++]) >>> 0;
    }
    let prev = 0;
    for (let done = 0; done < size;) {
      const want = Math.min(BATCH, size - done);
      const out = new Uint8Array(want + 4); // the last address may run over
      let n = 0;
      while (n < want) {
        if (main.p === main.b.length) await main.more();
        // Copy up to and including the next opcode that has an address.
        const b = main.b, end = Math.min(b.length, main.p + want - n);
        let p = main.p, c = 0, found = false;
        while (p < end) {
          c = b[p++];
          out[n++] = c;
          if ((c & 0xfe) === 0xe8 || (prev === 0x0f && (c & 0xf0) === 0x80)) { found = true; break; }
          prev = c;
        }
        main.p = p;
        if (!found || done + n === size) continue;

        if (range < TOP) {
          if (flags.p === flags.b.length) await flags.more();
          code = ((code << 8) | flags.b[flags.p++]) >>> 0;
          range = (range << 8) >>> 0;
        }
        const i = c === 0xe8 ? prev : c === 0xe9 ? 256 : 257;
        const bound = (range >>> 11) * probs[i];
        if (code < bound) {
          range = bound;
          probs[i] += (2048 - probs[i]) >>> 5;
          prev = c;
          continue;
        }
        range -= bound;
        code -= bound;
        probs[i] -= probs[i] >>> 5;
        const from = c === 0xe8 ? call : jump;
        let to = 0;
        for (let k = 0; k < 4; k++) {
          if (from.p === from.b.length) await from.more();
          to = (to << 8) | from.b[from.p++];
        }
        to = (to - (done + n + 4)) >>> 0; // relative to the next instruction
        out[n++] = to;
        out[n++] = to >>> 8;
        out[n++] = to >>> 16;
        out[n++] = prev = to >>> 24;
      }
      n = Math.min(n, size - done);
      done += n;
      yield out.subarray(0, n);
    }
  } finally {
    for (const it of inputs) it.return?.()?.catch?.(() => {});
  }
}
