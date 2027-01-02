// PPMd variant H, decode only, for RAR (Ppmd) and 7z (ppmdChunks): the same model, with
// a range coder each. No DOM. Ported from Igor Pavlov's Ppmd7.c (public domain), after
// Dmitry Shkarin's PPMd var.H (public domain).
//
//   const m = new Ppmd(memoryBytes);
//   m.init(order);          // forget everything
//   m.start(next);          // next() gives a byte: starts the range coder
//   m.symbol(next)          // -> a byte, or -1 when the data is corrupt (or an end mark)
//
// The model guesses the next byte from the ones before it: a tree of contexts
// ("after `th`"), each with the bytes seen there and how often. It lives in one
// block of memory, in units of 12 bytes, and offsets into it are the pointers:
//   context  u16 number of states, u16 sum of their counts, u32 states, u32 suffix (the shorter context)
//   state    u8 byte, u8 count, u32 successor (not aligned: two u16)
// A context with one state keeps it in place of the sum and the pointer.
// The order of every step matters, memory included: when it runs out, both
// sides start the model again at the same byte.

const MAX_FREQ = 124;
const UNIT = 12;
const INDEXES = 38;      // sizes of block that are kept apart: 1 to 128 units
const BIN_SCALE = 1 << 14;
const INIT_BIN_ESC = [0x3cdd, 0x1f3f, 0x59bf, 0x48f3, 0x64a1, 0x5abc, 0x6632, 0x6051];
const EXP_ESCAPE = [25, 14, 9, 7, 5, 5, 4, 4, 4, 3, 3, 3, 2, 2, 2, 2];
const BASE = 4;          // offset 0 means none
const DUMMY_SEE = 25 * 16;

const unitsOf = new Uint8Array(INDEXES), indexOf = new Uint8Array(129);
for (let i = 0, k = 0; i < INDEXES; i++) {
  for (let step = i >= 12 ? 4 : (i >> 2) + 1; step; step--) indexOf[++k] = i;
  unitsOf[i] = k;
}
const NS2BS = new Uint8Array(256).fill(6);
NS2BS[0] = 0;
NS2BS[1] = 2;
NS2BS.fill(4, 2, 11);
const NS2INDEX = new Uint8Array(256);
for (let i = 0, m = 0, k = 1; i < 256; i++) {
  if (i < 3) { NS2INDEX[i] = i; m = i + 1; continue; }
  NS2INDEX[i] = m;
  if (--k === 0) k = ++m - 2;
}
const highBits = (sym) => (sym >= 0x40 ? 8 : 0);

export class Ppmd {
  constructor(size) {
    this.size = size; // a multiple of 4
    const heap = new ArrayBuffer(BASE + size + UNIT);
    this.b = new Uint8Array(heap);
    this.h = new Uint16Array(heap);
    this.w = new Uint32Array(heap);
    this.free = new Uint32Array(INDEXES);
    this.binSumm = new Uint16Array(128 * 64);
    this.seeSumm = new Uint16Array(DUMMY_SEE + 1);
    this.seeShift = new Uint8Array(DUMMY_SEE + 1);
    this.seeCount = new Uint8Array(DUMMY_SEE + 1);
    this.masked = new Uint8Array(256);
    this.states = new Uint32Array(256);
    this.path = new Uint32Array(64);
  }

  init(order) {
    this.order = order;
    this.restart();
  }

  // -------------------------------------------------------------- memory

  insert(at, index) {
    this.w[at >> 2] = this.free[index];
    this.free[index] = at;
  }

  remove(index) {
    const at = this.free[index];
    this.free[index] = this.w[at >> 2];
    return at;
  }

  split(at, oldIndex, newIndex) {
    const n = unitsOf[oldIndex] - unitsOf[newIndex];
    at += unitsOf[newIndex] * UNIT;
    let i = indexOf[n];
    if (unitsOf[i] !== n) {
      const k = unitsOf[--i];
      this.insert(at + k * UNIT, n - k - 1);
    }
    this.insert(at, i);
  }

  /** Join free blocks that touch. A free node: u16 0 (in use: not 0), u16 units, u32 next, u32 previous. */
  glue() {
    const { h, w, free } = this;
    const head = BASE + this.size;
    let n = head;
    this.glueCount = 255;
    for (let i = 0; i < INDEXES; i++) {
      let next = free[i];
      free[i] = 0;
      while (next) {
        const node = next;
        w[(node >> 2) + 1] = n;
        w[(n >> 2) + 2] = node;
        n = node;
        next = w[node >> 2];
        h[node >> 1] = 0;
        h[(node >> 1) + 1] = unitsOf[i];
      }
    }
    h[head >> 1] = 1;
    w[(head >> 2) + 1] = n;
    w[(n >> 2) + 2] = head;
    if (this.lo !== this.hi) h[this.lo >> 1] = 1;
    while (n !== head) {
      let units = h[(n >> 1) + 1];
      for (;;) {
        const other = n + units * UNIT;
        units += h[(other >> 1) + 1];
        if (h[other >> 1] || units >= 0x10000) break;
        const next = w[(other >> 2) + 1], prev = w[(other >> 2) + 2];
        w[(prev >> 2) + 1] = next;
        w[(next >> 2) + 2] = prev;
        h[(n >> 1) + 1] = units;
      }
      n = w[(n >> 2) + 1];
    }
    for (n = w[(head >> 2) + 1]; n !== head;) {
      const next = w[(n >> 2) + 1];
      let units = h[(n >> 1) + 1];
      for (; units > 128; units -= 128, n += 128 * UNIT) this.insert(n, INDEXES - 1);
      let i = indexOf[units];
      if (unitsOf[i] !== units) {
        const k = unitsOf[--i];
        this.insert(n + k * UNIT, units - k - 1);
      }
      this.insert(n, i);
      n = next;
    }
  }

  /** A block when there's none of that size ready. 0: out of memory. */
  allocRare(index) {
    if (!this.glueCount) {
      this.glue();
      if (this.free[index]) return this.remove(index);
    }
    let i = index;
    do {
      if (++i === INDEXES) {
        const n = unitsOf[index] * UNIT;
        this.glueCount--;
        return this.unitsStart - this.text > n ? (this.unitsStart -= n) : 0;
      }
    } while (!this.free[i]);
    const at = this.remove(i);
    this.split(at, i, index);
    return at;
  }

  alloc(index) {
    if (this.free[index]) return this.remove(index);
    const n = unitsOf[index] * UNIT;
    if (n <= this.hi - this.lo) {
      this.lo += n;
      return this.lo - n;
    }
    return this.allocRare(index);
  }

  shrink(at, oldUnits, newUnits) {
    const i0 = indexOf[oldUnits], i1 = indexOf[newUnits];
    if (i0 === i1) return at;
    if (this.free[i1]) {
      const to = this.remove(i1);
      this.b.copyWithin(to, at, at + newUnits * UNIT);
      this.insert(at, i0);
      return to;
    }
    this.split(at, i0, i1);
    return at;
  }

  // -------------------------------------------------------------- the model

  restart() {
    const { b, h, w } = this;
    this.free.fill(0);
    this.text = BASE;
    this.hi = BASE + this.size;
    this.lo = this.unitsStart = this.hi - Math.floor(this.size / 8 / UNIT) * 7 * UNIT;
    this.glueCount = 0;
    this.orderFall = this.order;
    this.runLength = this.initRL = -Math.min(this.order, 12) - 1;
    this.prevSuccess = 0;
    this.hiBits = 0;
    this.initEsc = 0;
    const c = this.hi -= UNIT;
    this.min = this.max = c;
    w[(c >> 2) + 2] = 0;
    h[c >> 1] = 256;
    h[(c >> 1) + 1] = 257;
    const s = this.found = this.lo;
    this.lo += 128 * UNIT;
    w[(c >> 2) + 1] = s;
    for (let i = 0; i < 256; i++) {
      b[s + i * 6] = i;
      b[s + i * 6 + 1] = 1;
      this.setSuccessor(s + i * 6, 0);
    }
    for (let i = 0; i < 128; i++) {
      for (let k = 0; k < 64; k++) this.binSumm[i * 64 + k] = BIN_SCALE - Math.floor(INIT_BIN_ESC[k & 7] / (i + 2));
    }
    for (let i = 0; i < DUMMY_SEE; i++) {
      this.seeSumm[i] = (5 * (i >> 4) + 10) << 3;
      this.seeShift[i] = 3;
      this.seeCount[i] = 4;
    }
    this.seeSumm[DUMMY_SEE] = 0;
    this.seeShift[DUMMY_SEE] = 7;
    this.seeCount[DUMMY_SEE] = 64;
  }

  successor(s) { return (this.h[(s >> 1) + 1] | (this.h[(s >> 1) + 2] << 16)) >>> 0; }

  setSuccessor(s, to) {
    this.h[(s >> 1) + 1] = to;
    this.h[(s >> 1) + 2] = to >>> 16;
  }

  copyState(to, from) {
    const { h } = this;
    to >>= 1;
    from >>= 1;
    h[to] = h[from];
    h[to + 1] = h[from + 1];
    h[to + 2] = h[from + 2];
  }

  /** Move the state at `s` down to `to`, and those between up one. */
  moveDown(s, to) {
    const { h } = this;
    const i = s >> 1;
    const a = h[i], b = h[i + 1], c = h[i + 2];
    h.copyWithin((to >> 1) + 3, to >> 1, i);
    h[to >> 1] = a;
    h[(to >> 1) + 1] = b;
    h[(to >> 1) + 2] = c;
  }

  /** The state of byte `sym` in context `c`, which has it. */
  stateOf(c, sym) {
    if (this.h[c >> 1] === 1) return c + 2;
    let s = this.w[(c >> 2) + 1];
    while (this.b[s] !== sym) s += 6;
    return s;
  }

  createSuccessors(skip) {
    const { b, h, w, path } = this;
    let c = this.min;
    const up = this.successor(this.found);
    const sym = b[this.found];
    let n = 0;
    if (!skip) path[n++] = this.found;
    while (w[(c >> 2) + 2]) {
      c = w[(c >> 2) + 2];
      const s = this.stateOf(c, sym);
      const to = this.successor(s);
      if (to !== up) {
        c = to;
        if (!n) return c;
        break;
      }
      path[n++] = s;
    }
    const upSym = b[up];
    let freq;
    if (h[c >> 1] === 1) freq = b[c + 3];
    else {
      const cf = b[this.stateOf(c, upSym) + 1] - 1;
      const s0 = h[(c >> 1) + 1] - h[c >> 1] - cf;
      freq = 1 + (2 * cf <= s0 ? (5 * cf > s0 ? 1 : 0) : Math.floor((2 * cf + 3 * s0 - 1) / (2 * s0)));
    }
    while (n) {
      let child;
      if (this.hi !== this.lo) child = this.hi -= UNIT;
      else if (this.free[0]) child = this.remove(0);
      else if (!(child = this.allocRare(0))) return 0;
      h[child >> 1] = 1;
      b[child + 2] = upSym;
      b[child + 3] = freq;
      this.setSuccessor(child + 2, up + 1);
      w[(child >> 2) + 2] = c;
      this.setSuccessor(path[--n], child);
      c = child;
    }
    return c;
  }

  update() {
    const { b, h, w, found } = this;
    const sym = b[found], freq = b[found + 1];
    let next = this.successor(found);
    if (freq < MAX_FREQ / 4 && w[(this.min >> 2) + 2]) {
      const c = w[(this.min >> 2) + 2];
      let s = this.stateOf(c, sym);
      if (h[c >> 1] === 1) {
        if (b[s + 1] < 32) b[s + 1]++;
      } else {
        if (s !== w[(c >> 2) + 1] && b[s + 1] >= b[s - 5]) {
          this.moveDown(s, s - 6);
          s -= 6;
        }
        if (b[s + 1] < MAX_FREQ - 9) {
          b[s + 1] += 2;
          h[(c >> 1) + 1] += 2;
        }
      }
    }
    if (!this.orderFall) {
      this.min = this.max = this.createSuccessors(true);
      if (!this.min) return this.restart();
      this.setSuccessor(found, this.min);
      return;
    }
    b[this.text++] = sym;
    let successor = this.text;
    if (this.text >= this.unitsStart) return this.restart();
    if (next) {
      if (next <= successor) {
        next = this.createSuccessors(false);
        if (!next) return this.restart();
      }
      if (--this.orderFall === 0) {
        successor = next;
        if (this.max !== this.min) this.text--;
      }
    } else {
      this.setSuccessor(found, successor);
      next = this.min;
    }

    const ns = h[this.min >> 1];
    const s0 = h[(this.min >> 1) + 1] - ns - (freq - 1);
    for (let c = this.max; c !== this.min; c = w[(c >> 2) + 2]) {
      const n = h[c >> 1];
      const sumAt = (c >> 1) + 1;
      if (n !== 1) {
        if (!(n & 1)) { // the states fill their units: room for one more
          const units = n >> 1, i = indexOf[units];
          if (i !== indexOf[units + 1]) {
            const to = this.alloc(i + 1);
            if (!to) return this.restart();
            const from = w[(c >> 2) + 1];
            b.copyWithin(to, from, from + units * UNIT);
            this.insert(from, i);
            w[(c >> 2) + 1] = to;
          }
        }
        h[sumAt] += (2 * n < ns ? 1 : 0) + (4 * n <= ns && h[sumAt] <= 8 * n ? 2 : 0);
      } else {
        const s = this.alloc(0);
        if (!s) return this.restart();
        this.copyState(s, c + 2);
        w[(c >> 2) + 1] = s;
        b[s + 1] = b[s + 1] < MAX_FREQ / 4 - 1 ? b[s + 1] << 1 : MAX_FREQ - 4;
        h[sumAt] = b[s + 1] + this.initEsc + (ns > 3 ? 1 : 0);
      }
      let cf = 2 * freq * (h[sumAt] + 6);
      const sf = s0 + h[sumAt];
      if (cf < 6 * sf) {
        cf = 1 + (cf > sf ? 1 : 0) + (cf >= 4 * sf ? 1 : 0);
        h[sumAt] += 3;
      } else {
        cf = 4 + (cf >= 9 * sf ? 1 : 0) + (cf >= 12 * sf ? 1 : 0) + (cf >= 15 * sf ? 1 : 0);
        h[sumAt] += cf;
      }
      const s = w[(c >> 2) + 1] + n * 6;
      this.setSuccessor(s, successor);
      b[s] = sym;
      b[s + 1] = cf;
      h[c >> 1] = n + 1;
    }
    this.max = this.min = next;
  }

  /** Halve the counts of a context whose first state has reached the limit. */
  rescale() {
    const { b, h, w, min } = this;
    const stats = w[(min >> 2) + 1];
    if (this.found !== stats) this.moveDown(this.found, stats);
    let s = stats;
    let esc = h[(min >> 1) + 1] - b[s + 1];
    const adder = this.orderFall ? 1 : 0;
    let sum = b[s + 1] = (b[s + 1] + 4 + adder) >> 1;
    const count = h[min >> 1];
    for (let i = count - 1; i; i--) {
      s += 6;
      esc -= b[s + 1];
      const f = b[s + 1] = (b[s + 1] + adder) >> 1;
      sum += f;
      if (f > b[s - 5]) {
        let to = s - 6;
        while (to !== stats && f > b[to - 5]) to -= 6;
        this.moveDown(s, to);
      }
    }
    if (!b[s + 1]) {
      let gone = 0;
      do { gone++; s -= 6; } while (!b[s + 1]);
      esc += gone;
      const left = count - gone;
      h[min >> 1] = left;
      const units = (count + 1) >> 1;
      if (left === 1) {
        let f = b[stats + 1];
        do {
          f -= f >> 1;
          esc >>= 1;
        } while (esc > 1);
        this.copyState(min + 2, stats);
        b[min + 3] = f;
        this.insert(stats, indexOf[units]);
        this.found = min + 2;
        return;
      }
      if (units !== (left + 1) >> 1) w[(min >> 2) + 1] = this.shrink(stats, units, (left + 1) >> 1);
    }
    h[(min >> 1) + 1] = sum + esc - (esc >> 1);
    this.found = w[(min >> 2) + 1];
  }

  nextContext() {
    const c = this.successor(this.found);
    if (!this.orderFall && c > this.text) this.min = this.max = c;
    else this.update();
  }

  // -------------------------------------------------------------- the range coder

  start(next) {
    this.low = 0;
    this.range = 0xffffffff;
    this.code = 0;
    for (let i = 0; i < 4; i++) this.code = ((this.code << 8) | next()) >>> 0;
  }

  threshold(total) {
    this.range = Math.floor(this.range / total);
    return this.range ? Math.floor(((this.code - this.low) >>> 0) / this.range) : 0xffffffff;
  }

  take(next, start, size) {
    let low = (this.low + start * this.range) >>> 0, range = (this.range * size) >>> 0, { code } = this;
    for (;;) {
      if (((low ^ (low + range)) >>> 0) >= 1 << 24) {
        if (range >= 0x8000) break;
        range = -low & 0x7fff;
      }
      code = ((code << 8) | next()) >>> 0;
      range = (range << 8) >>> 0;
      low = (low << 8) >>> 0;
    }
    this.low = low;
    this.range = range;
    this.code = code;
  }

  /** One of two things, the first with a chance of `prob` in BIN_SCALE: was it that one? */
  first(next, prob) {
    const yes = this.threshold(BIN_SCALE) < prob;
    if (yes) this.take(next, 0, prob);
    else this.take(next, prob, BIN_SCALE - prob);
    return yes;
  }

  symbol(next) {
    const { b, h, w, masked, states } = this;
    let count = h[this.min >> 1];
    if (count !== 1) {
      let s = w[(this.min >> 2) + 1];
      const total = h[(this.min >> 1) + 1];
      const at = this.threshold(total);
      let high = b[s + 1];
      if (at < high) {
        this.take(next, 0, high);
        this.found = s;
        const sym = b[s];
        this.prevSuccess = 2 * high > total ? 1 : 0;
        this.runLength += this.prevSuccess;
        h[(this.min >> 1) + 1] += 4;
        b[s + 1] += 4;
        if (b[s + 1] > MAX_FREQ) this.rescale();
        this.nextContext();
        return sym;
      }
      this.prevSuccess = 0;
      for (let i = count - 1; i; i--) {
        s += 6;
        const f = b[s + 1];
        high += f;
        if (high > at) {
          this.take(next, high - f, f);
          const sym = b[s];
          b[s + 1] = f + 4;
          h[(this.min >> 1) + 1] += 4;
          this.found = s;
          if (b[s + 1] > b[s - 5]) {
            this.moveDown(s, s - 6);
            this.found = s - 6;
            if (b[s - 5] > MAX_FREQ) this.rescale();
          }
          this.nextContext();
          return sym;
        }
      }
      if (at >= total) return -1;
      this.hiBits = highBits(b[this.found]);
      this.take(next, high, total - high);
      masked.fill(0);
      for (let i = count; i; i--, s -= 6) masked[b[s]] = 1;
    } else {
      const s = this.min + 2, sym = b[s];
      this.hiBits = highBits(b[this.found]);
      const suffix = w[(this.min >> 2) + 2];
      const p = (b[s + 1] - 1) * 64 + this.prevSuccess + NS2BS[h[suffix >> 1] - 1] + this.hiBits
        + 2 * highBits(sym) + ((this.runLength >> 26) & 0x20);
      const prob = this.binSumm[p], mean = (prob + 32) >> 7;
      if (this.first(next, prob)) {
        this.binSumm[p] = prob + 128 - mean;
        this.found = s;
        if (b[s + 1] < 128) b[s + 1]++;
        this.prevSuccess = 1;
        this.runLength++;
        this.nextContext();
        return sym;
      }
      this.binSumm[p] = prob - mean;
      this.initEsc = EXP_ESCAPE[(prob - mean) >> 10];
      masked.fill(0);
      masked[sym] = 1;
      this.prevSuccess = 0;
    }
    // Not in this context: try shorter ones, without the bytes already ruled out.
    for (;;) {
      const gone = h[this.min >> 1];
      do {
        this.orderFall++;
        const suffix = w[(this.min >> 2) + 2];
        if (!suffix) return -1;
        this.min = suffix;
      } while (h[this.min >> 1] === gone);
      const { min } = this;
      count = h[min >> 1];
      const left = count - gone;
      let high = 0, i = 0;
      for (let s = w[(min >> 2) + 1]; i < left; s += 6) {
        if (masked[b[s]]) continue;
        high += b[s + 1];
        states[i++] = s;
      }
      let see = DUMMY_SEE, total = 1;
      const sum = h[(min >> 1) + 1];
      if (count !== 256) {
        const suffix = w[(min >> 2) + 2];
        see = NS2INDEX[left - 1] * 16 + (left < ((h[suffix >> 1] - count) >>> 0) ? 1 : 0)
          + (sum < 11 * count ? 2 : 0) + (gone > left ? 4 : 0) + this.hiBits;
        const r = this.seeSumm[see] >> this.seeShift[see];
        this.seeSumm[see] -= r;
        total = r || 1;
      }
      total += high;
      const at = this.threshold(total);
      if (at < high) {
        let k = 0, top = b[states[0] + 1];
        while (top <= at) top += b[states[++k] + 1];
        const s = states[k], f = b[s + 1];
        this.take(next, top - f, f);
        if (this.seeShift[see] < 7 && --this.seeCount[see] === 0) {
          this.seeSumm[see] <<= 1;
          this.seeCount[see] = 3 << this.seeShift[see]++;
        }
        this.found = s;
        const sym = b[s];
        h[(min >> 1) + 1] += 4;
        b[s + 1] += 4;
        if (b[s + 1] > MAX_FREQ) this.rescale();
        this.runLength = this.initRL;
        this.update();
        return sym;
      }
      if (at >= total) return -1;
      this.take(next, high, total - high);
      this.seeSumm[see] += total;
      while (i) masked[b[states[--i]]] = 1;
    }
  }
}

/** The model with 7z's range coder: no `low`, and a different way to round for two choices. */
class Ppmd7z extends Ppmd {
  threshold(total) {
    this.range = Math.floor(this.range / total);
    return Math.floor(this.code / this.range);
  }

  take(next, start, size) {
    this.code -= start * this.range;
    this.range *= size;
    this.fill(next);
  }

  first(next, prob) {
    const bound = (this.range >>> 14) * prob; // BIN_SCALE is 2^14
    const yes = this.code < bound;
    if (yes) this.range = bound;
    else {
      this.code -= bound;
      this.range -= bound; // what the division left over goes to the second
    }
    this.fill(next);
    return yes;
  }

  fill(next) {
    while (this.range < 1 << 24) {
      this.code = ((this.code << 8) | next()) >>> 0;
      this.range = (this.range << 8) >>> 0;
    }
  }
}

const BATCH = 1 << 18;   // hand out output every 256 KB
const AHEAD = 1024;      // more than one symbol can use: up to 64 contexts, 3 bytes each

/**
 * A 7z PPMd stream (an async iterator of chunks): yields `size` bytes. `props` is the
 * order (1 byte) and the memory (4). `corrupt(what)` makes the error for bad data.
 */
export async function* ppmdChunks(it, props, size, { corrupt }) {
  try {
    const order = props[0], memory = (props[1] | (props[2] << 8) | (props[3] << 16) | (props[4] << 24)) >>> 0;
    if (props.length < 5 || order < 2 || order > 64 || memory < 1 << 11 || memory & 3) throw corrupt('PPMd properties');
    if (!size) return;
    const tooBig = () => new Error(`this 7z needs ${Math.ceil(memory / 2 ** 20)} MB of memory for PPMd, more than the browser gives`);
    if (memory > 2 ** 31 - 64) throw tooBig(); // offsets go through >>, which is signed
    let model;
    try { model = new Ppmd7z(memory); } catch { throw tooBig(); }

    let b = new Uint8Array(0), p = 0, ended = false;
    const next = () => (p < b.length ? b[p++] : (p++, 0)); // past the end: zeros, and p says so
    const more = async () => {
      while (!ended && b.length - p < AHEAD) {
        const { value, done } = await it.next();
        if (done) { ended = true; break; }
        const joined = new Uint8Array(b.length - p + value.length);
        joined.set(b.subarray(p));
        joined.set(value, b.length - p);
        b = joined;
        p = 0;
      }
    };
    await more();
    if (next() !== 0) throw corrupt('PPMd data');
    model.start(next);
    model.init(order);
    for (let done = 0; done < size;) {
      const out = new Uint8Array(Math.min(BATCH, size - done));
      for (let n = 0; n < out.length;) {
        if (!ended && b.length - p < AHEAD) await more();
        const safe = ended ? Infinity : b.length - AHEAD;
        do {
          const c = model.symbol(next);
          if (p > b.length) throw corrupt('the PPMd data ends early');
          if (c < 0) throw corrupt('PPMd data');
          out[n++] = c;
        } while (n < out.length && p <= safe);
      }
      done += out.length;
      yield out;
    }
  } finally {
    it.return?.()?.catch?.(() => {});
  }
}
