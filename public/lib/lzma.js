// LZMA decoder (LZMA1 and LZMA2), written from the format as xz-embedded and
// the LZMA SDK describe it. Decode only. No DOM. Used by lib/xz.js (.xz and
// legacy .lzma files) and lib/7z.js.
//
//   LzmaDecoder   the range decoder + LZMA state + dictionary (history window)
//   lzma2Chunks   async iterator: an LZMA2 stream (one xz block's data) -> output chunks
//   lzmaAlone     async iterator: a legacy .lzma file -> output chunks
//   lzmaRaw       async iterator: raw LZMA1 data, properties given (7z) -> output chunks
//
// Sources are lib/source.js readers ({ pos, read(n) }).

const corrupt = (what = 'corrupt LZMA data') => new Error(what);

// Probability array layout (all Uint16, 11-bit probabilities starting at 1024).
const STATES = 12;
const POS_STATES = 16;
const IS_MATCH = 0;                              // [state][posState]
const IS_REP = IS_MATCH + STATES * POS_STATES;    // [state]
const IS_REP0 = IS_REP + STATES;
const IS_REP1 = IS_REP0 + STATES;
const IS_REP2 = IS_REP1 + STATES;
const IS_REP0_LONG = IS_REP2 + STATES;           // [state][posState]
const DIST_SLOT = IS_REP0_LONG + STATES * POS_STATES; // [lenState 0..3][64]
const DIST_SPECIAL = DIST_SLOT + 4 * 64;         // reverse trees for slots 4..13
const DIST_ALIGN = DIST_SPECIAL + 114;           // 4-bit reverse tree
const LEN_SIZE = 2 + POS_STATES * 8 * 2 + 256;   // choice, choice2, low[16][8], mid[16][8], high[256]
const MATCH_LEN = DIST_ALIGN + 16;
const REP_LEN = MATCH_LEN + LEN_SIZE;
const LITERAL = REP_LEN + LEN_SIZE;              // 0x300 per literal context

const END_POS_MODEL = 14; // slots below this use DIST_SPECIAL; above use direct bits + DIST_ALIGN
const MIN_DICT = 4096;
const NATIVE_COPY = 64; // matches from this long are quicker through copyWithin

/** lc / lp / pb from an LZMA properties byte. */
export function parseProps(d) {
  if (d >= 9 * 5 * 5) throw corrupt('corrupt LZMA properties');
  return { lc: d % 9, lp: Math.floor(d / 9) % 5, pb: Math.floor(d / 45) };
}

/** Dictionary size from an LZMA2 dictionary byte (xz filter properties). */
export function lzma2DictSize(b) {
  if (b > 40) throw corrupt('corrupt LZMA2 dictionary size');
  return b === 40 ? 0xffffffff : (2 | (b & 1)) * 2 ** (Math.floor(b / 2) + 11);
}

export class LzmaDecoder {
  /** `dictSize` is the history window; pass the output size instead when that's smaller and known. */
  constructor(dictSize) {
    const size = Math.max(MIN_DICT, Math.ceil(dictSize / 16) * 16);
    try { this.dict = new Uint8Array(size); }
    catch { throw new Error(`not enough memory for the ${Math.round(size / 2 ** 20)} MB LZMA dictionary`); }
    this.dsize = size;
    this.lc = this.lp = this.pb = -1;
    this.probs = null;
    this.out = [];
    this.resetDict();
  }

  setProps({ lc, lp, pb }) {
    if (lc !== this.lc || lp !== this.lp) this.probs = new Uint16Array(LITERAL + (0x300 << (lc + lp)));
    this.lc = lc;
    this.lp = lp;
    this.pb = pb;
  }

  /** Forget the history (LZMA2 dictionary reset; the start of a stream). */
  resetDict() {
    this.flush();
    this.dpos = 0;      // write position in this.dict
    this.from = 0;      // start of the part of this.dict not yet handed out
    this.total = 0;     // bytes written since the last dictionary reset
    this.pending = 0;   // bytes left of a match that didn't fit the last output limit
  }

  /** Probabilities, state and the four recent distances back to their start. */
  resetState() {
    this.probs.fill(1024);
    this.state = 0;
    this.rep0 = this.rep1 = this.rep2 = this.rep3 = 0;
    this.pending = 0;
  }

  /** Start the range decoder on `buf` at `pos` (5 bytes: a zero, then the code). */
  rcInit(buf, pos = 0) {
    this.buf = buf;
    this.ipos = pos + 5;
    if (buf.length < pos + 5) throw corrupt('LZMA data is cut off');
    if (buf[pos] !== 0) throw corrupt();
    this.range = 0xffffffff;
    this.code = ((buf[pos + 1] << 24) | (buf[pos + 2] << 16) | (buf[pos + 3] << 8) | buf[pos + 4]) >>> 0;
  }

  /** Take in the next byte when the range has run low. decode() does the same in place. */
  normalize() {
    if (this.range < 0x1000000) {
      this.range = (this.range << 8) >>> 0;
      this.code = ((this.code << 8) | this.buf[this.ipos++]) >>> 0;
    }
  }

  /** Hand out what's been written since the last flush (the window is about to be reused). */
  flush() {
    if (this.dict && this.dpos > this.from) this.out.push(this.dict.slice(this.from, this.dpos));
    this.from = this.dpos;
  }

  /** The output so far, as chunks, and forget it. */
  take() {
    this.flush();
    const out = this.out;
    this.out = [];
    return out;
  }

  /** Copy `len` bytes from `dist + 1` back, stopping at `limit` (this.total); returns what's left. */
  copy(dist, len, limit) {
    const { dict, dsize } = this;
    let src = this.dpos - dist - 1;
    if (src < 0) src += dsize;
    while (len > 0 && this.total < limit) {
      const b = dict[src++];
      if (src === dsize) src = 0;
      dict[this.dpos++] = b;
      this.total++;
      len--;
      if (this.dpos === dsize) { this.flush(); this.dpos = this.from = 0; }
    }
    return len;
  }

  /** Uncompressed bytes (an LZMA2 stored chunk): they go out as is and become history. */
  putRaw(bytes) {
    for (let i = 0; i < bytes.length;) {
      const n = Math.min(bytes.length - i, this.dsize - this.dpos);
      this.dict.set(bytes.subarray(i, i + n), this.dpos);
      this.dpos += n;
      this.total += n;
      i += n;
      if (this.dpos === this.dsize) { this.flush(); this.dpos = this.from = 0; }
    }
  }

  /**
   * Decode until this.total reaches `limit`, or (between symbols) the input
   * position passes `inLimit`. Returns true if an end marker was read.
   *
   * All the time goes here, so the state is in local variables while it runs (an
   * engine keeps those in registers, and `this.x` not), and reading one bit is
   * written out in each place. It's always the same step:
   *   take in a byte if the range is low (normalize); split the range by the
   *   bit's probability `p`; the half the code falls in is the bit, `p` moves towards it.
   */
  decode(limit, inLimit = Infinity) {
    if (this.pending) this.pending = this.copy(this.rep0, this.pending, limit);
    const { dict, dsize, probs, buf, lc } = this;
    const pbMask = (1 << this.pb) - 1, lpMask = (1 << this.lp) - 1;
    const start = this.total, count = limit - start; // `done` stays a small integer, and this.total needn't be
    const low = start & 0xffff;                      // enough of it for pbMask and lpMask
    let { range, code, ipos, dpos, state, rep0, rep1, rep2, rep3 } = this;
    let done = 0, ended = false;
    let p = 0, i = 0, b = 0, bound = 0;
    while (done < count && ipos <= inLimit) {
      const posState = (low + done) & pbMask;
      if (range < 0x1000000) { range = (range << 8) >>> 0; code = ((code << 8) | buf[ipos++]) >>> 0; }
      p = probs[i = IS_MATCH + state * POS_STATES + posState];
      bound = (range >>> 11) * p;
      if (code < bound) {
        range = bound;
        probs[i] = p + ((2048 - p) >>> 5);
        b = 0;
      } else {
        range -= bound;
        code -= bound;
        probs[i] = p - (p >>> 5);
        b = 1;
      }
      if (!b) {
        // Literal: 8 bits, in the context of the previous byte (and, after a match, the byte at rep0).
        const prev = done || start ? dict[(dpos || dsize) - 1] : 0;
        const base = LITERAL + 0x300 * ((((low + done) & lpMask) << lc) + (prev >>> (8 - lc)));
        let s = 1;
        if (state >= 7) {
          const m = dpos - rep0 - 1;
          let match = dict[m < 0 ? m + dsize : m];
          let offset = 0x100;
          // Until a bit differs from the matched byte's: from then on it's an ordinary literal.
          while (s < 0x100 && offset) {
            match <<= 1;
            const mb = match & offset;
            if (range < 0x1000000) { range = (range << 8) >>> 0; code = ((code << 8) | buf[ipos++]) >>> 0; }
            p = probs[i = base + offset + mb + s];
            bound = (range >>> 11) * p;
            if (code < bound) {
              range = bound;
              probs[i] = p + ((2048 - p) >>> 5);
              s <<= 1;
              offset ^= mb;
            } else {
              range -= bound;
              code -= bound;
              probs[i] = p - (p >>> 5);
              s = (s << 1) | 1;
              offset = mb;
            }
          }
        }
        while (s < 0x100) {
          if (range < 0x1000000) { range = (range << 8) >>> 0; code = ((code << 8) | buf[ipos++]) >>> 0; }
          p = probs[i = base + s];
          bound = (range >>> 11) * p;
          if (code < bound) {
            range = bound;
            probs[i] = p + ((2048 - p) >>> 5);
            s <<= 1;
          } else {
            range -= bound;
            code -= bound;
            probs[i] = p - (p >>> 5);
            s = (s << 1) | 1;
          }
        }
        dict[dpos++] = s;
        done++;
        if (dpos === dsize) { this.dpos = dpos; this.flush(); dpos = this.from = 0; }
        state = state < 4 ? 0 : state < 10 ? state - 3 : state - 6;
        continue;
      }

      let len = 0, lens = MATCH_LEN;
      if (range < 0x1000000) { range = (range << 8) >>> 0; code = ((code << 8) | buf[ipos++]) >>> 0; }
      p = probs[i = IS_REP + state];
      bound = (range >>> 11) * p;
      if (code < bound) {
        range = bound;
        probs[i] = p + ((2048 - p) >>> 5);
        b = 0;
      } else {
        range -= bound;
        code -= bound;
        probs[i] = p - (p >>> 5);
        b = 1;
      }
      const fresh = !b;
      if (b) {
        // A repeat of one of the last four distances.
        lens = REP_LEN;
        if (range < 0x1000000) { range = (range << 8) >>> 0; code = ((code << 8) | buf[ipos++]) >>> 0; }
        p = probs[i = IS_REP0 + state];
        bound = (range >>> 11) * p;
        if (code < bound) {
          range = bound;
          probs[i] = p + ((2048 - p) >>> 5);
          b = 0;
        } else {
          range -= bound;
          code -= bound;
          probs[i] = p - (p >>> 5);
          b = 1;
        }
        if (!b) {
          if (range < 0x1000000) { range = (range << 8) >>> 0; code = ((code << 8) | buf[ipos++]) >>> 0; }
          p = probs[i = IS_REP0_LONG + state * POS_STATES + posState];
          bound = (range >>> 11) * p;
          if (code < bound) {
            range = bound;
            probs[i] = p + ((2048 - p) >>> 5);
            b = 0;
          } else {
            range -= bound;
            code -= bound;
            probs[i] = p - (p >>> 5);
            b = 1;
          }
          if (!b) len = 1;
        } else {
          let dist = rep1;
          if (range < 0x1000000) { range = (range << 8) >>> 0; code = ((code << 8) | buf[ipos++]) >>> 0; }
          p = probs[i = IS_REP1 + state];
          bound = (range >>> 11) * p;
          if (code < bound) {
            range = bound;
            probs[i] = p + ((2048 - p) >>> 5);
            b = 0;
          } else {
            range -= bound;
            code -= bound;
            probs[i] = p - (p >>> 5);
            b = 1;
          }
          if (b) {
            if (range < 0x1000000) { range = (range << 8) >>> 0; code = ((code << 8) | buf[ipos++]) >>> 0; }
            p = probs[i = IS_REP2 + state];
            bound = (range >>> 11) * p;
            if (code < bound) {
              range = bound;
              probs[i] = p + ((2048 - p) >>> 5);
              b = 0;
            } else {
              range -= bound;
              code -= bound;
              probs[i] = p - (p >>> 5);
              b = 1;
            }
            if (b) { dist = rep3; rep3 = rep2; } else dist = rep2;
            rep2 = rep1;
          }
          rep1 = rep0;
          rep0 = dist;
        }
        state = len ? (state < 7 ? 9 : 11) : state < 7 ? 8 : 11;
      }

      if (!len) {
        // The length: 2 to 9, 10 to 17 or 18 to 273, each with a tree of its own.
        let base = lens + 2 + posState * 8, size = 8;
        len = 2;
        if (range < 0x1000000) { range = (range << 8) >>> 0; code = ((code << 8) | buf[ipos++]) >>> 0; }
        p = probs[i = lens];
        bound = (range >>> 11) * p;
        if (code < bound) {
          range = bound;
          probs[i] = p + ((2048 - p) >>> 5);
          b = 0;
        } else {
          range -= bound;
          code -= bound;
          probs[i] = p - (p >>> 5);
          b = 1;
        }
        if (b) {
          base += POS_STATES * 8;
          len = 10;
          if (range < 0x1000000) { range = (range << 8) >>> 0; code = ((code << 8) | buf[ipos++]) >>> 0; }
          p = probs[i = lens + 1];
          bound = (range >>> 11) * p;
          if (code < bound) {
            range = bound;
            probs[i] = p + ((2048 - p) >>> 5);
            b = 0;
          } else {
            range -= bound;
            code -= bound;
            probs[i] = p - (p >>> 5);
            b = 1;
          }
          if (b) { base = lens + 2 + POS_STATES * 16; len = 18; size = 256; }
        }
        let s = 1;
        while (s < size) {
          if (range < 0x1000000) { range = (range << 8) >>> 0; code = ((code << 8) | buf[ipos++]) >>> 0; }
          p = probs[i = base + s];
          bound = (range >>> 11) * p;
          if (code < bound) {
            range = bound;
            probs[i] = p + ((2048 - p) >>> 5);
            s <<= 1;
          } else {
            range -= bound;
            code -= bound;
            probs[i] = p - (p >>> 5);
            s = (s << 1) | 1;
          }
        }
        len += s - size;
      }

      if (fresh) {
        // A new distance: a 6-bit slot says how many bits follow, and the highest two.
        const slots = DIST_SLOT + (len < 6 ? len - 2 : 3) * 64;
        let s = 1;
        while (s < 64) {
          if (range < 0x1000000) { range = (range << 8) >>> 0; code = ((code << 8) | buf[ipos++]) >>> 0; }
          p = probs[i = slots + s];
          bound = (range >>> 11) * p;
          if (code < bound) {
            range = bound;
            probs[i] = p + ((2048 - p) >>> 5);
            s <<= 1;
          } else {
            range -= bound;
            code -= bound;
            probs[i] = p - (p >>> 5);
            s = (s << 1) | 1;
          }
        }
        const slot = s - 64;
        let dist = slot;
        if (slot >= 4) {
          let n = (slot >>> 1) - 1, base = DIST_ALIGN;
          dist = ((2 | (slot & 1)) << n) >>> 0;
          if (slot < END_POS_MODEL) base = DIST_SPECIAL + dist - slot - 1;
          else {
            // The middle bits are written as they are, without probabilities; the last four have a tree.
            let r = 0;
            for (n -= 4; n > 0; n--) {
              if (range < 0x1000000) { range = (range << 8) >>> 0; code = ((code << 8) | buf[ipos++]) >>> 0; }
              range >>>= 1;
              if (code >= range) { code -= range; r = (r << 1) | 1; } else r <<= 1;
            }
            dist += r * 16;
            n = 4;
          }
          s = 1;
          for (let k = 0; k < n; k++) { // lowest bit first
            if (range < 0x1000000) { range = (range << 8) >>> 0; code = ((code << 8) | buf[ipos++]) >>> 0; }
            p = probs[i = base + s];
            bound = (range >>> 11) * p;
            if (code < bound) {
              range = bound;
              probs[i] = p + ((2048 - p) >>> 5);
              s <<= 1;
            } else {
              range -= bound;
              code -= bound;
              probs[i] = p - (p >>> 5);
              s = (s << 1) | 1;
              dist += 1 << k;
            }
          }
        }
        if (dist === 0xffffffff) { ended = true; break; } // end marker
        rep3 = rep2; rep2 = rep1; rep1 = rep0; rep0 = dist;
        state = state < 7 ? 7 : 10;
      }

      if (rep0 >= dsize || rep0 >= start + done) throw corrupt();
      let src = dpos - rep0 - 1;
      if (src >= 0 && dpos + len < dsize && len <= count - done) {
        done += len;
        if (len >= NATIVE_COPY && rep0 >= len - 1) { // (a shorter distance repeats what it's just written)
          dict.copyWithin(dpos, src, src + len);
          dpos += len;
        } else for (const end = dpos + len; dpos < end;) dict[dpos++] = dict[src++];
      } else { // round the end of the window, or past the limit
        this.dpos = dpos;
        this.total = start + done;
        this.pending = this.copy(rep0, len, limit);
        dpos = this.dpos;
        done = this.total - start;
      }
    }
    Object.assign(this, { range, code, ipos, dpos, state, rep0, rep1, rep2, rep3, total: start + done });
    if (ended) this.normalize();
    return ended;
  }
}

const exact = async (src, n, cutOff) => {
  const b = await src.read(n);
  if (b.length < n) throw cutOff();
  return b;
};

/**
 * Decode an LZMA2 stream from `src`, up to and including its end byte.
 * Yields the output in chunks (up to 2 MB each). `dictSize` from the filter
 * properties; `maxSize` (if known) caps the window so a small file doesn't
 * allocate a 64 MB dictionary.
 */
export async function* lzma2Chunks(src, { dictSize, maxSize = Infinity, cutOff }) {
  const dec = new LzmaDecoder(Math.min(dictSize, maxSize));
  let needDict = true, needProps = true;
  for (;;) {
    const ctrl = (await exact(src, 1, cutOff))[0];
    if (ctrl === 0) return;
    if (ctrl >= 0xe0 || ctrl === 1) { needProps = true; needDict = false; dec.resetDict(); }
    else if (needDict) throw corrupt();
    if (ctrl >= 0x80) {
      const h = await exact(src, ctrl >= 0xc0 ? 5 : 4, cutOff);
      const usize = (ctrl & 0x1f) * 65536 + (h[0] << 8) + h[1] + 1;
      const csize = (h[2] << 8) + h[3] + 1;
      if (ctrl >= 0xc0) {
        const props = parseProps(h[4]);
        if (props.lc + props.lp > 4) throw corrupt();
        dec.setProps(props);
        needProps = false;
        dec.resetState();
      } else if (needProps) throw corrupt();
      else if (ctrl >= 0xa0) dec.resetState();
      const data = await exact(src, csize, cutOff);
      dec.rcInit(data);
      const end = dec.total + usize;
      if (dec.decode(end)) throw corrupt(); // LZMA2 chunks have no end marker
      dec.normalize();
      if (dec.pending || dec.total !== end || dec.ipos !== csize || dec.code !== 0) throw corrupt();
    } else if (ctrl <= 2) {
      const h = await exact(src, 2, cutOff);
      dec.putRaw(await exact(src, (h[0] << 8) + h[1] + 1, cutOff));
    } else {
      throw corrupt();
    }
    yield* dec.take();
  }
}

/** The 13-byte header of a legacy .lzma file: { props, dictSize, size (null = unknown) }. Throws if it can't be one. */
export function parseAloneHeader(b) {
  if (b.length < 13) throw new Error('not an lzma file');
  const props = parseProps(b[0]);
  const dictSize = (b[1] | (b[2] << 8) | (b[3] << 16) | (b[4] << 24)) >>> 0;
  const lo = (b[5] | (b[6] << 8) | (b[7] << 16) | (b[8] << 24)) >>> 0;
  const hi = (b[9] | (b[10] << 8) | (b[11] << 16) | (b[12] << 24)) >>> 0;
  const unknown = lo === 0xffffffff && hi === 0xffffffff;
  // Sizes over 2^53 can't be real; xz itself refuses anything over 256 GB-ish in practice.
  if (!unknown && hi >= 2 ** 21) throw new Error('not an lzma file');
  return { props, dictSize, size: unknown ? null : hi * 2 ** 32 + lo };
}

/** Does this look like the start of a legacy .lzma file? (There's no magic number: a careful guess.) */
export function isLzmaAlone(b) {
  if (b.length < 14 || b[13] !== 0 || b[0] >= 225) return false;
  let h;
  try { h = parseAloneHeader(b); } catch { return false; }
  // xz and LZMA Utils write 2^n or 2^n + 2^(n-1) dictionaries; the size is unknown or plausible.
  const d = h.dictSize;
  const pow = d >= 4096 && (d & (d - 1)) === 0;
  const pow15 = d >= 4096 && ((d / 3) & (d / 3 - 1)) === 0 && d % 3 === 0;
  return (pow || pow15 || d === 0xffffffff) && (h.size === null || h.size < 2 ** 40);
}

const WINDOW = 1 << 16; // input read ahead for .lzma (no chunk sizes to go by)
const MARGIN = 64;      // one symbol never needs more input than this
const BATCH = 1 << 21;  // hand out output every 2 MB

/**
 * Decode a legacy .lzma file (13-byte header + LZMA1 data) from `src`.
 * Yields output chunks. Ends at the stored size, or at the end marker when the size is unknown.
 */
export async function* lzmaAlone(src, { cutOff }) {
  const { props, dictSize, size } = parseAloneHeader(await exact(src, 13, cutOff));
  yield* lzmaRaw(src, { props, dictSize, size, cutOff });
}

/**
 * Decode raw LZMA1 data (no header: 7z gives the properties and size
 * separately). Ends at `size`, or at the end marker when size is null.
 * Reads ahead of the data's end; `onEnd(used)` is told how many bytes of
 * `src` the data took (lzip: its trailer follows).
 */
export async function* lzmaRaw(src, { props, dictSize, size, cutOff, onEnd = () => {} }) {
  const dec = new LzmaDecoder(size === null ? dictSize : Math.min(dictSize, size));
  dec.setProps(props);
  dec.resetState();
  let buf = await src.read(WINDOW);
  let eof = buf.length < WINDOW;
  let bufStart = 0; // where buf starts in the data
  dec.rcInit(buf);
  const limit = size ?? Infinity;
  for (;;) {
    const ended = dec.decode(Math.min(limit, dec.total + BATCH), eof ? Infinity : buf.length - MARGIN);
    if (dec.ipos > buf.length) throw cutOff();
    yield* dec.take();
    if (ended) {
      if (size !== null && dec.total !== size) throw corrupt();
      if (dec.code !== 0) throw corrupt();
      return onEnd(bufStart + dec.ipos);
    }
    if (dec.total === limit) {
      if (dec.pending) throw corrupt(); // a match runs past the end
      return onEnd(bufStart + dec.ipos);
    }
    if (dec.ipos > buf.length - MARGIN && !eof) {
      const more = await src.read(WINDOW);
      eof = more.length < WINDOW;
      const next = new Uint8Array(buf.length - dec.ipos + more.length);
      next.set(buf.subarray(dec.ipos));
      next.set(more, buf.length - dec.ipos);
      bufStart += dec.ipos;
      buf = dec.buf = next;
      dec.ipos = 0;
    }
  }
}
