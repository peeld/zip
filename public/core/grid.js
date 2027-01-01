// Contact sheet: an archive's images as a grid of thumbnails, shown by
// core/archive.js in place of its table (the List / Grid buttons).
//
//   const g = grid({ onView: (entry) => … });
//   root.append(g.el);  toolbar.append(g.controls);
//   g.show(imageEntries, { load: (entry) => Promise<Blob>, each });
//   g.setVisible(true);  g.retry();  g.close();
//
// Thumbnails are made lazily: only for tiles scrolled into (or near) view, at
// most IN_FLIGHT at a time, in the `thumb` worker task (lib/tasks.js,
// lib/image.js thumbnail), so a zip of a thousand photos doesn't decode a
// thousand photos at once. A reader that can only be read from the start (a
// .tar.gz, a solid 7z: `each` given) gets one pass over the whole archive
// instead, the first time the grid is shown, since reading one entry there
// means decompressing everything before it.
// SVG tiles show the entry itself through <img> from a blob: URL, as the
// viewer does (docs/ref/formats.md, "Untrusted content").
// Everything made belongs to one show(): a newer show() or close() revokes the
// URLs, and a thumbnail that finishes late for an older one is dropped.
import { el, button, fmtBytes } from './ui.js';
import { loadPref, savePref } from './store.js';
import { streamToBlob } from './streams.js';
import { PREVIEW_BYTES } from './viewer.js';

const IMAGE_NAME = /\.(png|apng|jpe?g|jfif|gif|webp|bmp|dib|ico|icns|avif|tiff?|cr[23]|tga|dds|exr|qoi|p[bgpn]m|pam|svg|ora|kra|psd|psb)$/i;
/** Whether an entry's name says it's an image the grid can show. */
export const isImageName = (name) => IMAGE_NAME.test(name);

const isSvgName = (name) => /\.svg$/i.test(name);
const SVG_BYTES = 1 << 20; // an SVG is drawn on the page at full cost: only small ones get a thumbnail
const IN_FLIGHT = 3;
const TINY = 48; // shown bigger, pixelated
// Tile sizes (about 8 / 5 / 3 across the output column): id, button, label
// length until the tiles are laid out (then it's what fits: relabel()).
const SIZES = [['s', 'S', 11, 'small'], ['m', 'M', 17, 'medium'], ['l', 'L', 28, 'large']];

/** For the tests: thumbnails made and failed, and the most made at once. */
export const gridStats = { made: 0, failed: 0, inFlight: 0, maxInFlight: 0 };

/**
 * `text` cut to `n` characters with an ellipsis in the middle, keeping more of
 * the end: the extension, and the counter that tells IMG_0412.jpg from IMG_0413.jpg.
 */
export function cutMiddle(text, n) {
  if (text.length <= n) return text;
  const tail = Math.ceil((n - 1) * 0.6);
  return `${text.slice(0, n - 1 - tail)}…${text.slice(-tail)}`;
}

export function grid({ onView }) {
  let chars = 0; // label length that fits a tile, once measured
  let size = loadPref('tile', 'm');
  if (!SIZES.some(([id]) => id === size)) size = 'm';
  const box = el('div', { className: 'grid', hidden: true });
  const note = el('span', { className: 'muted' });
  const sizeBtns = SIZES.map(([id, label, , word]) => {
    const b = button(label, () => setSize(id), { link: true });
    b.title = `${word} tiles`;
    b.dataset.size = id;
    return b;
  });
  const controls = el('span', { className: 'actions', hidden: true }, ...sizeBtns, note);

  let gen = 0;          // bumps per show / close
  let tiles = [];
  let byEl = new Map();
  let urls = [];
  let queue = [];
  let source = null;    // { load, each } of the current show()
  let passed = false;   // the one-pass reader has been started for this show()
  let current = null;
  let visible = false;
  let observer = null;
  const waiters = [];   // the one pass, waiting for a free slot

  function setSize(id) {
    size = id;
    savePref('tile', id);
    box.dataset.size = id;
    for (const b of sizeBtns) b.setAttribute('aria-pressed', String(b.dataset.size === id));
    chars = 0;
    relabel();
  }

  // One character of a label, measured once laid out.
  const probe = el('span', { className: 'label', ariaHidden: 'true' }, '0'.repeat(20));
  probe.style.cssText = 'position: absolute; visibility: hidden; pointer-events: none';
  let charWidth = 0;
  /** Cut each label to what fits its tile (or the size's default before layout). */
  function relabel() {
    if (!tiles.length) return;
    if (!probe.isConnected) box.append(probe);
    charWidth ||= probe.getBoundingClientRect().width / 20;
    const w = tiles[0].label.clientWidth;
    const n = w && charWidth ? Math.max(6, Math.floor(w / charWidth)) : SIZES.find(([s]) => s === size)[2];
    if (n === chars) return;
    chars = n;
    for (const t of tiles) t.label.textContent = cutMiddle(t.base, n);
  }
  if (typeof ResizeObserver !== 'undefined') new ResizeObserver(() => relabel()).observe(box);
  setSize(size);

  function mark(t) {
    if (current) {
      current.el.removeAttribute('aria-current');
      current.el.tabIndex = -1;
    }
    current = t;
    t.el.setAttribute('aria-current', 'true');
    t.el.tabIndex = 0;
  }

  function setThumb(t, ...nodes) {
    t.thumb.replaceChildren(...nodes);
  }

  function makeTile(entry) {
    // A frame's label ('12 · 100 ms') from the reader, else the file name.
    const base = entry.label || entry.name.split('/').filter(Boolean).pop() || entry.name;
    const thumb = el('span', { className: 'thumb' });
    const label = el('span', { className: 'label' });
    const about = entry.size == null ? entry.label || '' : fmtBytes(entry.size);
    const b = el('button', { type: 'button', className: 'tile', tabIndex: -1, title: `${entry.name}\n${about}` }, thumb, label);
    const t = { entry, base, el: b, thumb, label, about: b.title, state: 'new', visible: false };
    b.onclick = () => { mark(t); onView(entry); };
    if (entry.size > PREVIEW_BYTES || (isSvgName(entry.name) && entry.size > SVG_BYTES)) {
      t.state = 'skip';
      setThumb(t, el('span', { className: 'muted' }, fmtBytes(entry.size)));
      b.title += '\ntoo big for a thumbnail';
    }
    return t;
  }

  /** A blob: URL of the tile's thumbnail, from the entry's whole data. */
  async function thumbUrl(t, blob) {
    if (isSvgName(t.entry.name)) {
      if (blob.size > SVG_BYTES) throw new Error('too big for a thumbnail');
      return URL.createObjectURL(new Blob([blob], { type: 'image/svg+xml' }));
    }
    const { offload } = await import('../lib/offload.js');
    return URL.createObjectURL(await streamToBlob(offload('thumb', blob, {})));
  }

  async function run(t, g, data) {
    t.state = 'busy';
    gridStats.inFlight++;
    gridStats.maxInFlight = Math.max(gridStats.maxInFlight, gridStats.inFlight);
    let url = null;
    try {
      url = await thumbUrl(t, data ?? await source.load(t.entry));
      const img = el('img', { alt: '', src: url });
      await img.decode();
      if (g !== gen) return;
      urls.push(url);
      url = null;
      img.classList.toggle('tiny', !isSvgName(t.entry.name) && img.naturalWidth <= TINY && img.naturalHeight <= TINY);
      setThumb(t, img);
      t.state = 'done';
      gridStats.made++;
    } catch (e) {
      if (g !== gen) return;
      gridStats.failed++;
      t.state = e?.password ? 'locked' : 'failed';
      setThumb(t, el('span', { className: 'muted' }, e?.password ? 'password' : "can't show"));
      t.el.title = `${t.about}\n${e?.name === 'EncodingError' || !e?.message ? "the browser couldn't decode it" : e.message}`;
    } finally {
      if (url) URL.revokeObjectURL(url);
      gridStats.inFlight--;
      waiters.shift()?.();
      pump();
    }
  }

  /** Start queued tiles that are still in view, up to IN_FLIGHT at once. */
  function pump() {
    while (gridStats.inFlight < IN_FLIGHT && queue.length) {
      const t = queue.shift();
      if (t.state !== 'queued') continue;
      if (!t.visible) { t.state = 'new'; continue; }
      run(t, gen);
    }
  }

  function enqueue(t) {
    if (t.state !== 'new' || !t.visible || source.each) return;
    t.state = 'queued';
    queue.push(t);
  }

  /** The one pass over a reader that can only be read from the start. */
  async function pass(g) {
    const want = new Map(tiles.filter((t) => t.state === 'new').map((t) => [t.entry.name, t]));
    const total = want.size;
    let n = 0;
    const say = () => { if (g === gen) note.textContent = n < total ? `making thumbnails ${n}/${total}` : ''; };
    say();
    try {
      for await (const { entry, stream } of source.each()) {
        if (g !== gen) { await stream?.cancel(); break; }
        const t = want.get(entry.name);
        if (!t || !stream || t.state !== 'new') { await stream?.cancel(); continue; }
        want.delete(entry.name);
        const blob = await streamToBlob(stream);
        while (gridStats.inFlight >= IN_FLIGHT) await new Promise((r) => waiters.push(r));
        if (g !== gen) break;
        run(t, g, blob).then(() => { n++; say(); });
        if (!want.size) break;
      }
    } catch (e) {
      if (g !== gen) return;
      for (const t of want.values()) {
        if (t.state !== 'new') continue;
        t.state = e?.password ? 'locked' : 'failed';
        setThumb(t, el('span', { className: 'muted' }, e?.password ? 'password' : "can't read"));
        t.el.title += `\n${e?.message || e}`;
      }
      n = total;
      say();
    }
  }

  function start() {
    if (!visible || !source) return;
    if (source.each) {
      if (!passed) { passed = true; pass(gen); }
      return;
    }
    for (const t of tiles) enqueue(t);
    pump();
  }

  // Arrow keys move between tiles (one tab stop for the whole grid); Enter / Space view.
  box.addEventListener('keydown', (e) => {
    const at = tiles.findIndex((t) => t.el === e.target.closest?.('.tile'));
    if (at < 0) return;
    const top = tiles[0].el.offsetTop;
    let cols = 1;
    while (cols < tiles.length && tiles[cols].el.offsetTop === top) cols++;
    const to = { ArrowRight: at + 1, ArrowLeft: at - 1, ArrowDown: at + cols, ArrowUp: at - cols, Home: 0, End: tiles.length - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    const t = tiles[Math.max(0, Math.min(tiles.length - 1, to))];
    tiles[at].el.tabIndex = -1;
    t.el.tabIndex = 0;
    t.el.focus();
    t.el.scrollIntoView({ block: 'nearest' });
  });

  function close() {
    gen++;
    for (const u of urls) URL.revokeObjectURL(u);
    urls = [];
    queue = [];
    tiles = [];
    byEl = new Map();
    source = null;
    passed = false;
    current = null;
    observer?.disconnect();
    observer = null;
    box.replaceChildren();
    note.textContent = '';
    waiters.splice(0).forEach((r) => r());
  }

  return {
    el: box,
    /** The tile-size buttons (and the one-pass progress), for the toolbar. */
    controls,
    /** How many tiles there are now. */
    get count() { return tiles.length; },
    /**
     * Lay out a tile per entry (images, by name). `load(entry)` gives the entry's
     * data as a Blob; `each` (optional) is the reader's one pass, { entry, stream }
     * per entry, used instead when reading one entry means reading all before it.
     */
    show(entries, { load, each = null }) {
      close();
      source = { load, each };
      tiles = entries.map(makeTile);
      byEl = new Map(tiles.map((t) => [t.el, t]));
      if (tiles[0]) tiles[0].el.tabIndex = 0;
      box.append(...tiles.map((t) => t.el));
      chars = 0;
      relabel();
      if (!each && typeof IntersectionObserver !== 'undefined') {
        observer = new IntersectionObserver((seen) => {
          for (const s of seen) {
            const t = byEl.get(s.target);
            if (!t) continue;
            t.visible = s.isIntersecting;
            if (visible) enqueue(t);
          }
          pump();
        }, { root: box, rootMargin: '200px 0px' });
        for (const t of tiles) observer.observe(t.el);
      } else if (!each) {
        for (const t of tiles) t.visible = true; // no observer: make them all, IN_FLIGHT at a time
      }
      start();
    },
    /** Show or hide the grid; thumbnails are only made while it's shown. */
    setVisible(on) {
      visible = on;
      box.hidden = !on;
      controls.hidden = !on;
      if (on) { chars = 0; relabel(); }
      start();
    },
    /** Try the tiles that needed a password again (it has been typed). */
    retry() {
      const locked = tiles.filter((t) => t.state === 'locked');
      if (!locked.length) return;
      for (const t of locked) { t.state = 'new'; setThumb(t); }
      passed = false;
      start();
    },
    close() {
      close();
      box.hidden = controls.hidden = true;
      visible = false;
    },
  };
}
