// Decode filters shared by xz and 7z (lib/xz.js, lib/7z.js). No DOM.
// Each one is { push(bytes) -> bytes ready to go out, end() -> what it held back }.
// push may change `bytes` in place.

/** Delta filter (decode): each byte is added to the one `dist` bytes back. */
export function deltaFilter(dist) {
  const hist = new Uint8Array(256);
  let pos = 0;
  return {
    push(b) {
      for (let i = 0; i < b.length; i++) {
        b[i] = (b[i] + hist[(pos - dist) & 255]) & 255;
        hist[pos++ & 255] = b[i];
      }
      return b;
    },
    end: () => new Uint8Array(0),
  };
}

/**
 * A filter for branches: `code(buf, pos)` changes buf, which starts at `pos` in the
 * program, and returns how many bytes are done. The rest waits for what follows it.
 * At the end, what's left was never changed by the packer either.
 */
function branchFilter(code, start) {
  let pos = start >>> 0;
  let tail = new Uint8Array(0);
  return {
    push(b) {
      let buf = b;
      if (tail.length) { buf = new Uint8Array(tail.length + b.length); buf.set(tail); buf.set(b, tail.length); }
      const done = code(buf, pos);
      pos = (pos + done) >>> 0;
      tail = buf.slice(done);
      return buf.subarray(0, done);
    },
    end() { const t = tail; tail = new Uint8Array(0); return t; },
  };
}

const ALLOWED = [true, true, true, false, true, false, false, false];
const BIT_NUMBER = [0, 1, 2, 2, 3, 3, 3, 3];
const msByte = (b) => b === 0 || b === 0xff;

/**
 * x86 BCJ filter (decode): CALL/JMP targets (E8/E9 + 4 bytes) back from
 * absolute to relative. Port of xz's simple/x86.c.
 */
export function x86Filter(start) {
  let prevMask = 0;
  let prevPos = (start - 5) >>> 0;
  function code(buf, nowPos) {
    const size = buf.length;
    if (size < 5) return 0;
    if (((nowPos - prevPos) >>> 0) > 5) prevPos = (nowPos - 5) >>> 0;
    const limit = size - 5;
    let i = 0;
    while (i <= limit) {
      let b = buf[i];
      if (b !== 0xe8 && b !== 0xe9) { i++; continue; }
      const offset = (nowPos + i - prevPos) >>> 0;
      prevPos = (nowPos + i) >>> 0;
      if (offset > 5) prevMask = 0;
      else for (let k = 0; k < offset; k++) { prevMask &= 0x77; prevMask <<= 1; }
      b = buf[i + 4];
      if (msByte(b) && ALLOWED[(prevMask >>> 1) & 7] && (prevMask >>> 1) < 0x10) {
        let src = ((b << 24) | (buf[i + 3] << 16) | (buf[i + 2] << 8) | buf[i + 1]) >>> 0;
        let dest;
        for (;;) {
          dest = (src - ((nowPos + i + 5) >>> 0)) >>> 0;
          if (prevMask === 0) break;
          const n = BIT_NUMBER[prevMask >>> 1];
          b = (dest >>> (24 - n * 8)) & 0xff;
          if (!msByte(b)) break;
          src = (dest ^ (2 ** (32 - n * 8) - 1)) >>> 0;
        }
        buf[i + 4] = ((dest >>> 24) & 1) ? 0xff : 0;
        buf[i + 3] = (dest >>> 16) & 0xff;
        buf[i + 2] = (dest >>> 8) & 0xff;
        buf[i + 1] = dest & 0xff;
        i += 5;
        prevMask = 0;
      } else {
        i++;
        prevMask |= 1;
        if (msByte(b)) prevMask |= 0x10;
      }
    }
    return i;
  }
  return branchFilter(code, start);
}

// The same for other processors, from xz's simple/*.c (0BSD). `pos` is where buf starts
// in the program. Numbers wrap at 32 bits, as they do there.

/** ARM: BL. */
function arm(b, pos) {
  const size = b.length & ~3;
  for (let i = 0; i < size; i += 4) {
    if (b[i + 3] !== 0xeb) continue;
    const to = (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16)) - ((pos + i + 8) >>> 2);
    b[i] = to;
    b[i + 1] = to >> 8;
    b[i + 2] = to >> 16;
  }
  return size;
}

/** ARM-Thumb: BL, two 16-bit halves with 11 bits of the address each. */
function armThumb(b, pos) {
  let i = 0;
  for (; i + 4 <= b.length; i += 2) {
    if ((b[i + 1] & 0xf8) !== 0xf0 || (b[i + 3] & 0xf8) !== 0xf8) continue;
    const from = ((b[i + 1] & 7) << 19) | (b[i] << 11) | ((b[i + 3] & 7) << 8) | b[i + 2];
    const to = from - ((pos + i + 4) >>> 1);
    b[i + 1] = 0xf0 | ((to >> 19) & 7);
    b[i] = to >> 11;
    b[i + 3] = 0xf8 | ((to >> 8) & 7);
    b[i + 2] = to;
    i += 2;
  }
  return i;
}

/** PowerPC (big-endian): BL. */
function powerPC(b, pos) {
  const size = b.length & ~3;
  for (let i = 0; i < size; i += 4) {
    if (b[i] >> 2 !== 0x12 || (b[i + 3] & 3) !== 1) continue;
    const to = (((b[i] & 3) << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | (b[i + 3] & 0xfc)) - (pos + i);
    b[i] = 0x48 | ((to >> 24) & 3);
    b[i + 1] = to >> 16;
    b[i + 2] = to >> 8;
    b[i + 3] = 1 | (to & 0xfc);
  }
  return size;
}

/** SPARC (big-endian): CALL, when its top bits are all the same. */
function sparc(b, pos) {
  const size = b.length & ~3;
  for (let i = 0; i < size; i += 4) {
    if (!(b[i] === 0x40 && b[i + 1] < 0x40) && !(b[i] === 0x7f && b[i + 1] >= 0xc0)) continue;
    const to = ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) - ((pos + i) >>> 2);
    const v = (to & 0x400000 ? 0x7fc00000 : 0x40000000) | (to & 0x3fffff);
    b[i] = v >> 24;
    b[i + 1] = v >> 16;
    b[i + 2] = v >> 8;
    b[i + 3] = v;
  }
  return size;
}

// IA-64 packs three 41-bit instructions in 16 bytes, after 5 bits that say of what
// kinds: here, for each of those, a bit for each that can be a branch.
const IA64_BRANCHES = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 4, 4, 6, 6, 0, 0, 7, 7, 4, 4, 0, 0, 4, 4, 0, 0];

/** IA-64 (Itanium): br.call. */
function ia64(b, pos) {
  const size = b.length & ~15;
  for (let i = 0; i < size; i += 16) {
    const mask = IA64_BRANCHES[b[i] & 31];
    for (let slot = 0; slot < 3; slot++) {
      if (!((mask >> slot) & 1)) continue;
      const bit = 5 + slot * 41, p = i + (bit >> 3), shift = bit & 7;
      // The 6 bytes it's in, as a 48-bit number: too big for >>, so this divides.
      let all = 0;
      for (let k = 5; k >= 0; k--) all = all * 256 + b[p + k];
      const op = Math.floor(all / 2 ** shift);
      if ((Math.floor(op / 2 ** 37) & 15) !== 5 || ((op >>> 9) & 7) !== 0) continue;
      const low = Math.floor(op / 2 ** 13) & 0xfffff, high = Math.floor(op / 2 ** 36) & 1;
      const to = (low | (high << 20)) - ((pos + i) >>> 4);
      all += (((to & 0xfffff) - low) * 2 ** 13 + (((to >> 20) & 1) - high) * 2 ** 36) * 2 ** shift;
      for (let k = 0; k < 6; k++) {
        b[p + k] = all % 256;
        all = Math.floor(all / 256);
      }
    }
  }
  return size;
}

/** ARM64: BL, and ADRP when it reaches no further than 512 MB. */
function arm64(b, pos) {
  const size = b.length & ~3;
  for (let i = 0; i < size; i += 4) {
    const top = b[i + 3];
    if (top >> 2 === 0x25) {
      const to = (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (top << 24)) - ((pos + i) >>> 2);
      b[i] = to;
      b[i + 1] = to >> 8;
      b[i + 2] = to >> 16;
      b[i + 3] = 0x94 | ((to >> 24) & 3);
    } else if ((top & 0x9f) === 0x90) {
      const op = b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (top << 24);
      const from = ((op >>> 29) & 3) | ((op >>> 3) & 0x1ffffc); // in pages of 4 KB
      if ((from + 0x20000) & 0x1c0000) continue;
      const to = from - ((pos + i) >>> 12);
      const v = (op & 0x9000001f) | ((to & 3) << 29) | ((to & 0x3fffc) << 3) | (to & 0x20000 ? 0xe00000 : 0);
      b[i] = v;
      b[i + 1] = v >> 8;
      b[i + 2] = v >> 16;
      b[i + 3] = v >> 24;
    }
  }
  return size;
}

/**
 * RISC-V: JAL, and AUIPC with the instruction after it. The packer puts such a pair
 * as an AUIPC to x2 that holds most of the second one, then the address, big-endian.
 * A pair that already looked like that was turned into an ordinary one: that's undone too.
 */
function riscv(b, pos) {
  let i = 0;
  const le = (p) => b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24);
  const put = (p, v) => {
    b[p] = v;
    b[p + 1] = v >> 8;
    b[p + 2] = v >> 16;
    b[p + 3] = v >> 24;
  };
  while (i + 8 <= b.length) {
    if (b[i] === 0xef && !(b[i + 1] & 0x0d)) { // JAL to x1 or x5
      const to = (((b[i + 1] & 0xf0) << 13) | (b[i + 2] << 9) | (b[i + 3] << 1)) - (pos + i);
      b[i + 1] = (b[i + 1] & 0x0f) | ((to >> 8) & 0xf0);
      b[i + 2] = ((to >> 16) & 0x0f) | ((to >> 7) & 0x10) | ((to << 4) & 0xe0);
      b[i + 3] = ((to >> 4) & 0x7f) | ((to >> 13) & 0x80);
      i += 4;
    } else if ((b[i] & 0x7f) === 0x17) { // AUIPC
      const op = le(i);
      if (op & 0xe80) { // not to x0 or x2
        const second = le(i + 4);
        if (((op << 8) ^ (second - 3)) & 0xf8003) { i += 6; continue; } // not a pair
        put(i, 0x117 | (second << 12));
        put(i + 4, (op & 0xfffff000) + (second >>> 20));
      } else {
        const reg = op >>> 27;
        if (((op - 0x3117) << 18) >>> 0 >= (reg & 0x1d)) { i += 4; continue; } // not the packer's
        const to = ((b[i + 4] << 24) | (b[i + 5] << 16) | (b[i + 6] << 8) | b[i + 7]) - (pos + i);
        put(i, 0x17 | (reg << 7) | ((to + 0x800) & 0xfffff000));
        put(i + 4, (op >>> 12) | (to << 20));
      }
      i += 8;
    } else i += 2;
  }
  return i;
}

const other = (code) => (start) => branchFilter(code, start);

/** The branch filters by xz's id: { name, align (what the start must be a multiple of), make(start) }. */
export const BRANCH_FILTERS = {
  0x04: { name: 'x86', align: 1, make: x86Filter },
  0x05: { name: 'PowerPC', align: 4, make: other(powerPC) },
  0x06: { name: 'IA-64', align: 16, make: other(ia64) },
  0x07: { name: 'ARM', align: 4, make: other(arm) },
  0x08: { name: 'ARM-Thumb', align: 2, make: other(armThumb) },
  0x09: { name: 'SPARC', align: 4, make: other(sparc) },
  0x0a: { name: 'ARM64', align: 4, make: other(arm64) },
  0x0b: { name: 'RISC-V', align: 2, make: other(riscv) },
};
