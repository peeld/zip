// Viewer that shows bytes as text or as a hex dump, and images as an image.
// The content is untrusted: text is only ever set with textContent, never
// rendered as HTML. Images (SVG included) are only shown through <img> from a
// blob: URL, where SVG can't run script or load anything (docs/ref/formats.md,
// "Untrusted content"). TGA / QOI / PNM, which browsers don't read, are
// converted to PNG first (lib/image.js, in a worker for big files).
// An animated GIF / APNG / WebP plays in the <img>, with a row under it to
// pause and step through the frames (lib/frames.js draws them).
// A sound or video file gets a player (core/player.js) above its bytes.
import { el, button, fmtBytes } from './ui.js';
import { player } from './player.js';

// Bigger images aren't previewed: the whole file is read, and decoded on the page.
export const PREVIEW_BYTES = 64 << 20;
export const PREVIEW_SVG_BYTES = 8 << 20; // SVG is rasterised on the page: a heavy one can stall the tab
export const PREVIEW_PIXELS = 100e6;
const SOUNDS = ['wav', 'aiff', 'au', 'flac', 'mp3', 'ogg'];
const SOUND_NAME = /\.(wav|wave|aiff?|aifc|au|flac|mp3|mp2|aac|m4a|m4b|ogg|oga|opus)$/i;
// The browser is told one of two types: Firefox and Chrome turn down others for files they can play.
const VIDEOS = { mp4: ['MP4', 'video/mp4'], mov: ['QuickTime', 'video/mp4'], webm: ['WebM', 'video/webm'], mkv: ['Matroska', 'video/webm'] };
const BINARY = 'This looks like binary data';
const TINY = 48; // raster images up to this size are shown bigger, pixelated
const FRAME_CACHE_BYTES = 64 << 20; // frames already drawn, kept so stepping back doesn't redraw from the first

/**
 * Decode bytes as UTF-8 text, or return null if they look binary.
 * The bytes may be cut off mid-character (e.g. the first 1000 bytes of a file).
 * Streaming mode holds back an incomplete character at the end instead of failing.
 */
export function decodeText(bytes) {
  let ctrl = 0;
  for (const b of bytes) {
    if (b === 0) return null;
    // Control characters other than \t \n \v \f \r and ESC.
    if (b < 32 && !(b >= 9 && b <= 13) && b !== 27) ctrl++;
  }
  if (ctrl > bytes.length * 0.05) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: true });
  } catch {
    return null;
  }
}

const hex2 = (b) => b.toString(16).padStart(2, '0');

/** Classic hex dump: offset, 16 bytes in two groups of 8, then |ASCII|. */
export function hexDump(bytes) {
  const lines = [];
  for (let off = 0; off < bytes.length; off += 16) {
    const chunk = bytes.subarray(off, off + 16);
    let hex = '';
    for (let i = 0; i < 16; i++) {
      hex += i < chunk.length ? hex2(chunk[i]) + ' ' : '   ';
      if (i === 7) hex += ' ';
    }
    const ascii = Array.from(chunk, (b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : '.')).join('');
    lines.push(`${off.toString(16).padStart(8, '0')}  ${hex} |${ascii}|`);
  }
  return lines.join('\n');
}

/**
 * A panel that shows one file's bytes. Hidden until show() is called.
 *   const v = viewer(); root.append(v.el);
 *   v.show('name.txt', bytes, totalSize, { blob }); v.error('name.txt', 'message'); v.close();
 * `blob` (optional): the whole file, or an async function that returns it.
 * With it, an image opens in Image mode; show() resolves once that's settled.
 */
export function viewer() {
  const title = el('strong');
  const info = el('span', { className: 'muted' });
  const note = el('span', { className: 'muted' });
  const pre = el('pre');
  const img = el('img', { alt: '', hidden: true });
  const imageBtn = button('Image', () => render('image'));
  const textBtn = button('Text', () => render('text'));
  const hexBtn = button('Hex', () => render('hex'));
  const closeBtn = button('x', () => close(), { link: true });
  closeBtn.setAttribute('aria-label', 'close');
  const frames = stepper(img, () => shown, (msg) => { note.textContent += ` · ${msg}`; });
  const sound = player();
  const panel = el('div', { className: 'viewer', hidden: true },
    el('div', { className: 'row' }, title, info, note, el('span', { className: 'spacer' }), imageBtn, textBtn, hexBtn, closeBtn),
    sound.el, pre, img, frames.el);

  let bytes = new Uint8Array();
  let text = null;
  let shown = 0; // bumps per show / error / close, so a slow image load can't land on a later file
  let url = null;
  let imageReady = false;
  let waiting = false; // it may be an image: nothing is shown yet, so the bytes don't flash up before it

  /** Leave the content blank, at the height the panel had (so the page doesn't jump), until render(). */
  function wait(height) {
    waiting = true;
    panel.style.minHeight = `${height}px`;
    pre.textContent = '';
    pre.classList.remove('wrap');
    pre.hidden = true;
    frames.el.hidden = true;
    for (const b of [imageBtn, textBtn, hexBtn]) b.setAttribute('aria-pressed', 'false');
    textBtn.disabled = text === null;
    textBtn.title = text === null ? BINARY : '';
  }

  const renderBytes = () => render(text !== null ? 'text' : 'hex');

  function render(mode) {
    waiting = false;
    panel.style.minHeight = '';
    const isImage = mode === 'image' && imageReady;
    const isText = !isImage && mode === 'text' && text !== null;
    if (!isImage) {
      pre.textContent = isText ? text : hexDump(bytes);
      if (bytes.length === 0) pre.textContent = '(empty file)';
    }
    pre.classList.toggle('wrap', isText);
    pre.hidden = isImage;
    img.hidden = !isImage;
    frames.el.hidden = !isImage || !frames.count;
    imageBtn.setAttribute('aria-pressed', String(isImage));
    textBtn.setAttribute('aria-pressed', String(isText));
    hexBtn.setAttribute('aria-pressed', String(!isImage && !isText));
    textBtn.disabled = text === null;
    textBtn.title = text === null ? BINARY : '';
  }

  function reset() {
    shown++;
    waiting = false;
    panel.style.minHeight = '';
    if (url) URL.revokeObjectURL(url);
    url = null;
    imageReady = false;
    frames.reset();
    sound.stop();
    img.removeAttribute('src');
    img.hidden = true;
    img.classList.remove('tiny');
    imageBtn.hidden = true;
    note.textContent = '';
  }

  function close() {
    reset();
    panel.hidden = true;
    pre.textContent = '';
    bytes = new Uint8Array();
  }

  /** A player for `source` if it's a sound or video file, by its first bytes, or its name where they don't say. */
  async function listen(id, name, total, source) {
    const { sniffType } = await import('../lib/magic.js');
    const type = sniffType(bytes)?.ext;
    const m4a = type === 'mp4' && /^M4[AB] $/.test(String.fromCharCode(...bytes.subarray(8, 12)));
    if (VIDEOS[type] && !m4a && !SOUND_NAME.test(name)) return watch(id, VIDEOS[type], total, source);
    if (type && type !== 'mp4' ? !SOUNDS.includes(type) : !m4a && !SOUND_NAME.test(name)) return;
    const say = (msg) => { if (id === shown) note.textContent = ` · ${msg}`; };
    if (total != null && total > PREVIEW_BYTES) return say(`too big to play here (over ${fmtBytes(PREVIEW_BYTES)})`);
    try {
      const blob = typeof source === 'function' ? await source() : source;
      if (id !== shown) return;
      if (blob.size > PREVIEW_BYTES) return say(`too big to play here (over ${fmtBytes(PREVIEW_BYTES)})`);
      const [{ openSound }, { audioText }] = await Promise.all([import('./sound.js'), import('../lib/audio.js')]);
      const s = await openSound(new File([blob], name));
      if (id !== shown) return;
      say(audioText(s.info));
      sound.load(blob, () => s.playable());
    } catch (e) {
      say(`can't play it: ${e.message}`);
    }
  }

  /** Play a video. One that's a Blob already is read from where it is, so only one to be unpacked has a limit. */
  async function watch(id, [label, mime], total, source) {
    const say = (msg) => { if (id === shown) note.textContent = ` · ${msg}`; };
    const unpack = typeof source === 'function';
    if (unpack && total > PREVIEW_BYTES) return say(`too big to play here (over ${fmtBytes(PREVIEW_BYTES)}): save it first`);
    try {
      if (unpack) say('opening the video…');
      const blob = unpack ? await source() : source;
      if (id !== shown) return;
      say(label);
      const [v, { timeText }] = await Promise.all([sound.watch(blob, mime), import('../lib/audio.js')]);
      if (v) say([label, v.width && `${v.width} × ${v.height}`, v.seconds != null && timeText(v.seconds)].filter(Boolean).join(', '));
    } catch (e) {
      say(`can't play it: ${e.message}`);
    }
  }

  /** Show `source` as an image if it is one this can preview; else leave it to show() to show the bytes. */
  async function preview(id, name, total, source) {
    const { previewType, imageInfo } = await import('../lib/image.js');
    const kind = await previewType(bytes, name).catch(() => null);
    if (id !== shown) return;
    if (!kind) {
      if (waiting) renderBytes(); // now: a sound file can take a while to read
      return listen(id, name, total, source);
    }
    const say = (msg) => { if (id === shown) note.textContent = ` · ${msg}`; };
    const cap = kind.format === 'svg' ? PREVIEW_SVG_BYTES : PREVIEW_BYTES;
    if (total != null && total > cap) return say(`too big to preview (over ${fmtBytes(cap)})`);
    let head = null; // what the image's header says
    if (kind.format !== 'svg') {
      head = await imageInfo(new File([bytes], name)).catch(() => null);
      if (head?.width * head?.height > PREVIEW_PIXELS) return say(`${head.width} × ${head.height}: too big to preview`);
    }
    say('opening the image…');
    let blob;
    try {
      blob = typeof source === 'function' ? await source() : source;
      if (id !== shown) return;
      if (blob.size > cap) return say(`too big to preview (over ${fmtBytes(cap)})`);
      if (kind.convert) {
        const { offload } = await import('../lib/offload.js');
        const { streamToBlob } = await import('./streams.js');
        blob = await streamToBlob(offload('image', blob, { type: 'png' }));
      }
      if (id !== shown) return;
      // The mime type matters for SVG; for the rest it's a hint (the browser sniffs).
      blob = new Blob([blob], { type: kind.mime });
      url = URL.createObjectURL(blob);
      img.src = url;
      await img.decode();
      if (id !== shown) return;
    } catch (e) {
      img.removeAttribute('src');
      return say(`can't show the image: ${e?.name === 'EncodingError' || !e?.message ? "the browser couldn't decode it" : e.message}`);
    }
    const { naturalWidth: w, naturalHeight: h } = img;
    img.classList.toggle('tiny', kind.format !== 'svg' && w <= TINY && h <= TINY);
    say(`${kind.label}, ${w} × ${h}`);
    imageReady = true;
    imageBtn.hidden = false;
    // Only a GIF is read whole to find out: an APNG or WebP says so in its first bytes.
    const animated = kind.format === 'gif' || (['png', 'webp'].includes(kind.format) && head?.animated);
    if (animated) await frames.load(id, blob);
    if (id !== shown) return;
    if (waiting) render('image'); // else Text or Hex was clicked meanwhile: stay there
  }

  return {
    el: panel,
    get mode() { return imageReady && !img.hidden ? 'image' : pre.classList.contains('wrap') ? 'text' : 'hex'; },
    get content() { return pre.textContent; },
    /** The <img> of the image preview (src is a blob: URL, or unset). */
    get image() { return img; },
    /** The player (core/player.js): hidden unless it's a sound or video file. */
    get sound() { return sound; },
    /** The frame stepper: { count (0: not an animation), index (the frame shown, from 0; null while playing) }. */
    get frames() { return { count: frames.count, index: frames.index }; },
    async show(name, data, total = data.length, { blob } = {}) {
      const height = panel.offsetHeight;
      reset();
      const id = shown;
      bytes = data;
      text = decodeText(data);
      title.textContent = name;
      // total: the full size, or null if unknown (only the start was read).
      info.textContent = total == null ? `first ${data.length.toLocaleString()} bytes`
        : total > data.length ? `first ${data.length.toLocaleString()} bytes of ${fmtBytes(total)}`
          : fmtBytes(total);
      info.classList.remove('error');
      textBtn.hidden = hexBtn.hidden = false;
      panel.hidden = false;
      if (!blob || !data.length) return renderBytes();
      wait(height);
      try {
        await preview(id, name, total, blob);
      } finally {
        if (id === shown && waiting) renderBytes(); // not an image, or one that can't be shown
      }
    },
    error(name, message) {
      reset();
      bytes = new Uint8Array();
      title.textContent = name;
      info.textContent = message;
      info.classList.add('error');
      textBtn.hidden = hexBtn.hidden = true;
      pre.textContent = '';
      pre.hidden = true;
      panel.hidden = false;
    },
    close,
  };
}

/**
 * The row under an animated image: Pause / Play, back, forward, "frame 12 / 48".
 * Playing is the browser's own, in the <img>. Pausing works out which frame
 * it's on from the time since it started (lib/frames.js, frameAt) and shows
 * that frame drawn by lib/frames.js instead. Play starts it again from the
 * first frame: the <img> can't be resumed part way.
 *   const s = stepper(img, () => shownId, say); s.load(id, blob); s.reset();
 */
function stepper(img, current, say) {
  const playBtn = button('Pause', () => (index == null ? pause() : play()));
  const backBtn = button('◀', () => step(-1));
  const fwdBtn = button('▶', () => step(1));
  backBtn.title = 'Previous frame';
  fwdBtn.title = 'Next frame';
  backBtn.setAttribute('aria-label', 'Previous frame');
  fwdBtn.setAttribute('aria-label', 'Next frame');
  const pos = el('span', { className: 'muted' });
  const row = el('div', { className: 'row frames', hidden: true }, playBtn, backBtn, fwdBtn, pos);

  let lib = null, anim = null, maker = null;
  let file = null;      // the whole file, played in the <img>
  let playUrl = null;   // its URL while this plays it (the first play is the viewer's own URL)
  let frameUrl = null;  // the frame shown while paused
  let started = 0;      // when the <img> started playing
  let index = null;     // the frame shown, or null while playing
  let want = 0;         // bumps per frame asked for, so a slow draw can't land after a later one
  let cache = new Map(); // index → PNG Blob
  let cached = 0;

  function reset() {
    want++;
    if (frameUrl) URL.revokeObjectURL(frameUrl);
    if (playUrl) URL.revokeObjectURL(playUrl);
    frameUrl = playUrl = file = anim = maker = index = null;
    cache = new Map();
    cached = 0;
    row.hidden = true;
  }

  function label() {
    const n = anim.frames.length;
    if (index == null) {
      playBtn.textContent = 'Pause';
      pos.textContent = `${n} frames · playing`;
      return;
    }
    playBtn.textContent = 'Play';
    const f = anim.frames[index];
    const shown = lib.playedDelay(f) === f.delay ? `${f.delay} ms` : `${f.delay} ms, played as ${lib.playedDelay(f)}`;
    pos.textContent = `frame ${index + 1} / ${n} · ${shown}`;
  }

  async function frame(i) {
    if (cache.has(i)) return cache.get(i);
    const blob = await maker.png(i);
    if (cached + blob.size <= FRAME_CACHE_BYTES) {
      cache.set(i, blob);
      cached += blob.size;
    }
    return blob;
  }

  async function show(i) {
    const id = current(), ask = ++want;
    index = i;
    label();
    if (!cache.has(i)) pos.textContent += ' · drawing…';
    try {
      const blob = await frame(i);
      if (ask !== want || id !== current()) return;
      const next = URL.createObjectURL(blob);
      img.src = next;
      await img.decode().catch(() => {});
      if (ask !== want) return URL.revokeObjectURL(next);
      if (frameUrl) URL.revokeObjectURL(frameUrl);
      frameUrl = next;
      label();
    } catch (e) {
      if (ask !== want || id !== current()) return;
      say(`can't step through the frames: ${e.message}`);
      play();
    }
  }

  function pause() {
    if (anim) show(lib.frameAt(anim, performance.now() - started));
  }

  function play() {
    want++;
    index = null;
    // A new URL for the same file, so the browser starts the animation again.
    if (playUrl) URL.revokeObjectURL(playUrl);
    playUrl = URL.createObjectURL(file);
    img.src = playUrl;
    started = performance.now();
    if (frameUrl) URL.revokeObjectURL(frameUrl);
    frameUrl = null;
    label();
  }

  function step(by) {
    if (!anim) return;
    const n = anim.frames.length;
    const from = index ?? lib.frameAt(anim, performance.now() - started);
    show((from + by + n) % n);
  }

  return {
    el: row,
    get count() { return anim ? anim.frames.length : 0; },
    get index() { return index; },
    reset,
    /** Read the frames of `blob`, playing in the <img>; a still image (one frame) gets no row. */
    async load(id, blob) {
      started = performance.now();
      try {
        lib ??= await import('../lib/frames.js');
        const a = await lib.readFrames(blob);
        if (id !== current() || a.frames.length < 2) return;
        anim = a;
        maker = lib.framePngs(a);
        file = blob;
        label();
      } catch {
        // Not one lib/frames.js reads (or a broken one): it still plays, without the row.
      }
    },
  };
}
