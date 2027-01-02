// Op: a video file played and summed up (lib/video.js): codec, size, frame
// rate, length, and its sound and subtitle tracks. Only headers are read, and
// the browser plays the file from where it is, so its size doesn't matter.
// Stills (core/stills.js): the frame on show, or one every so many seconds.
// An MP4 or QuickTime file can be cut, or lose its sound or metadata, or give
// its sound as an .m4a, with nothing re-encoded (lib/mp4.js).
import { button, el, fmtBytes, row, task } from '../../core/ui.js';
import { player } from '../../core/player.js';
import { products } from '../../core/products.js';
import { drawFrame, stills } from '../../core/stills.js';
import { clockText, parseTime, stillName, stillTimes, videoInfo, videoText, trackTexts } from '../../lib/video.js';

const FORMATS = [['png', 'PNG', 'image/png'], ['jpeg', 'JPEG', 'image/jpeg'], ['webp', 'WebP', 'image/webp']];

export function mount(root, { options = {}, openOptions, list } = {}) {
  const t = task();
  const about = el('div', { className: 'muted' });
  const play = player();
  const { video } = play;
  const made = products();
  const to = el('select', {}, ...FORMATS.map(([value, text]) => el('option', { value }, text)));
  const at = el('input', { spellcheck: false, autocomplete: 'off', size: 10 });
  const every = el('input', { spellcheck: false, autocomplete: 'off', size: 5, placeholder: 'off' });
  const go = button('Save frame', run, { primary: true, disabled: true });
  const stop = button('Stop', () => stopper?.abort(), { disabled: true });
  const give = button('put them on the list', putOnList, { link: true });
  const controls = row(el('label', {}, 'As ', to), el('label', {}, 'At ', at), el('label', {}, 'or every ', every, ' s'), go, stop,
    ...(openOptions ? [button('options', () => openOptions(), { link: true })] : []));
  const make = el('select', {}, el('option', { value: 'video' }, 'the video'), el('option', { value: 'sound' }, 'only its sound (.m4a)'));
  const from = el('input', { spellcheck: false, autocomplete: 'off', size: 8, placeholder: 'the start' });
  const until = el('input', { spellcheck: false, autocomplete: 'off', size: 8, placeholder: 'the end' });
  const sound = el('input', { type: 'checkbox', checked: true });
  const metadata = el('input', { type: 'checkbox', checked: true });
  const copy = button('Save a copy', saveCopy, { disabled: true });
  const here = (field) => button('here', () => { field.value = clockText(video.currentTime); plan(); }, { link: true });
  const hereFrom = here(from), hereUntil = here(until);
  hereFrom.setAttribute('aria-label', 'start where the player is');
  hereUntil.setAttribute('aria-label', 'end where the player is');
  const cut = row(el('label', {}, 'Copy ', make), el('label', {}, 'from ', from), hereFrom, el('label', {}, 'to ', until), hereUntil,
    el('label', {}, sound, ' sound'), el('label', {}, metadata, ' metadata'), copy);
  const cutSays = el('div', { className: 'muted' });
  const after = row(give, el('span', { className: 'muted' }, 'for sheet, animate, zip, …'));
  const asFiles = new WeakMap(); // product → its File, so the list knows one it has already
  let quality = 90;
  let asked = '';      // the time that was asked for: kept for the next file, unlike where playing has got to
  let opened = 0;      // bumps per file, so a slow read of an older one is ignored
  let current = null;  // { file, info }, once it has a picture on show
  let movie = null;    // { file, mp4 (lib/mp4.js openMp4), edit } for a file that can be cut
  let stopper = null;  // AbortController while saving

  root.append(t.el, about, play.el, controls, cut, cutSays, made.el, after);
  after.hidden = cut.hidden = true;
  controls.hidden = true;
  set(options);
  t.status('no file yet: drop one, or click a file on the list');

  function set(o) {
    if (o.to) to.value = o.to;
    if (o.quality) ({ quality } = o);
    if (o.every != null) every.value = o.every;
    if (o.at != null) at.value = asked = o.at;
    if (o.make) make.value = o.make;
    if (o.from != null) from.value = o.from;
    if (o.until != null) until.value = o.until;
    if (o.sound != null) sound.checked = o.sound;
    if (o.metadata != null) metadata.checked = o.metadata;
    label();
  }

  function label() {
    go.textContent = every.value.trim() ? 'Save frames' : 'Save frame';
    at.disabled = !!every.value.trim();
  }
  every.oninput = label;

  /** Show the frame at the time asked for. */
  function seek() {
    if (!current || !asked) return;
    try {
      const s = parseTime(asked);
      if (current.info.seconds != null && s > current.info.seconds) throw new Error(`it's only ${clockText(current.info.seconds)} long`);
      video.pause();
      video.currentTime = s;
      t.status(current.says);
    } catch (e) {
      t.fail(e);
    }
  }
  at.onchange = () => { asked = at.value.trim(); seek(); };
  const follow = () => { if (current && document.activeElement !== at) at.value = clockText(video.currentTime); };
  video.addEventListener('timeupdate', follow);
  video.addEventListener('seeked', follow);

  for (const x of [make, from, until, sound, metadata]) x.onchange = plan;

  /** Work out the copy, and say what it will be. It's quick: nothing is read but the index, which openMp4 has. */
  function plan() {
    if (!movie) return;
    const { file, mp4, edit } = movie;
    const only = make.value === 'sound' ? 'sound' : '';
    sound.disabled = !!only;
    movie.copy = null;
    let error = '';
    try {
      const time = (x) => (x.value.trim() ? parseTime(x.value) : null);
      const start = time(from), end = time(until);
      const r = edit(mp4, { from: start ?? 0, to: end, sound: sound.checked, metadata: metadata.checked, only });
      const trimmed = r.start > 0 || r.end < mp4.seconds - 0.01;
      const [, base, ext] = /^(.*?)(\.[^.]*)?$/.exec(file.name);
      const marks = [trimmed && '-cut', !only && !sound.checked && '-silent', !metadata.checked && '-clean'].filter(Boolean).join('');
      const name = only ? `${base}${trimmed ? '-cut' : ''}.m4a` : `${base}${marks || '-copy'}${/^\.(mp4|m4v|mov|qt|3gp|3g2)$/i.test(ext || '') ? ext : r.mime === 'video/mp4' ? '.mp4' : '.mov'}`;
      movie.copy = { ...r, name };
      const snapped = start > 0 && start - r.start > 0.02;
      const holds = mp4.holds.length ? `The metadata (${mp4.holds.join(', ')}) is ${metadata.checked ? 'kept' : 'left out'}.` : '';
      cutSays.textContent = [
        `${trimmed ? `${clockText(r.start)} to ${clockText(r.end)}, ` : ''}${fmtBytes(r.blob.size)}, nothing re-encoded.`,
        snapped && `It starts ${(start - r.start).toFixed(2)} s early: a video can only be cut at a keyframe.`, holds].filter(Boolean).join(' ');
    } catch (e) {
      error = e.message;
      cutSays.textContent = error;
    }
    cutSays.classList.toggle('error', !!error);
    copy.disabled = !movie.copy;
  }

  function saveCopy() {
    plan();
    if (!movie?.copy) return;
    const { blob, name, mime } = movie.copy;
    made.add(name, blob, { mime });
    t.status(`${movie.file.name} -> ${name} (${fmtBytes(blob.size)})`);
    after.hidden = !list;
  }

  /** Get a file ready to be cut, if it's of a kind that can be. */
  async function prepare(file, info, id) {
    movie = null;
    if (!['mp4', 'mov'].includes(info.format)) {
      cutSays.textContent = `Cutting, and taking the sound or metadata out, is for MP4 and QuickTime files, not ${info.label}.`;
      return;
    }
    try {
      const { openMp4, editMp4 } = await import('../../lib/mp4.js');
      const mp4 = await openMp4(file);
      if (id !== opened) return;
      movie = { file, mp4, edit: editMp4, copy: null };
      cut.hidden = false;
      plan();
    } catch (e) {
      if (id === opened) cutSays.textContent = `It can't be cut: ${e.message}`;
    }
  }

  function putOnList() {
    list(made.items.map((p) => {
      if (!asFiles.has(p)) asFiles.set(p, new File([p.blob], p.name, { type: p.blob.type }));
      return { path: p.name, file: asFiles.get(p) };
    }));
  }

  async function open(file) {
    const id = ++opened;
    stopper?.abort();
    current = movie = null;
    go.disabled = true;
    controls.hidden = cut.hidden = true;
    cutSays.textContent = '';
    cutSays.classList.remove('error');
    play.stop();
    about.replaceChildren();
    t.status(`${file.name}: reading its header…`);
    let info;
    try {
      info = await videoInfo(file);
    } catch (e) {
      if (id === opened) t.status(`${file.name}: ${e.message}`, true);
      return;
    }
    if (id !== opened) return;
    const says = `${file.name}: ${videoText(info)}`;
    t.status(says);
    const sound = info.tracks.some((x) => x.kind === 'sound');
    const lines = [
      ...trackTexts(info),
      ...(info.video && !sound ? ['No sound.'] : []),
      ...(!info.video && sound ? ['It has no picture: audio plays and converts sound.'] : []),
      ...(info.video && info.seconds == null ? ["The file doesn't say how long it is: a live recording often doesn't."] : []),
      ...(info.chapters ? ['It has chapters.'] : []),
      ...(info.notes.length ? [`Note: ${info.notes.join('; ')}.`] : []),
    ];
    about.append(...lines.map((line) => el('div', {}, line)));
    const ready = prepare(file, info, id);
    const shown = await play.watch(file, info.mime, info.video?.codec ?? null);
    await ready;
    hereFrom.hidden = hereUntil.hidden = !shown?.width;
    if (id !== opened || !shown?.width) return;
    current = { file, info, says };
    controls.hidden = false;
    go.disabled = false;
    at.value = clockText(0);
    seek();
  }

  async function run() {
    const { file, info } = current;
    const mime = FORMATS.find(([id]) => id === to.value)[2];
    const as = { mime, quality };
    const ext = to.value === 'jpeg' ? 'jpg' : to.value;
    const gap = every.value.trim();
    stopper = new AbortController();
    const { signal } = stopper;
    go.disabled = true;
    stop.disabled = false;
    let source = null;
    try {
      const add = (blob, s) => made.add(stillName(file.name, s, ext), blob, { mime });
      if (!gap) {
        video.pause();
        if (video.seeking) await new Promise((r) => { video.addEventListener('seeked', r, { once: true }); signal.addEventListener('abort', r); });
        if (signal.aborted) return;
        const s = video.currentTime;
        // The player may only have read the header (Safari, to save data).
        if (video.readyState < 2) source = await stills(file, info.mime);
        const p = add(source ? await source.at(s, as) : await drawFrame(video, as), s);
        t.status(`${file.name}, ${clockText(s)} -> ${p.name}`);
      } else {
        const step = parseTime(gap);
        t.status(`${file.name}: saving frames…`);
        source = await stills(file, info.mime);
        const times = stillTimes(source.seconds, step);
        let n = 0;
        for (const s of times) {
          if (signal.aborted) break;
          add(await source.at(s, as), s);
          t.progress(++n, times.length);
        }
        if (current?.file === file) t.status(`${file.name} -> ${n} frame${n === 1 ? '' : 's'}${n < times.length ? ` of ${times.length}: stopped` : ''}`);
      }
    } catch (e) {
      if (current?.file === file) t.fail(e);
    } finally {
      source?.close();
      t.progress(null);
      if (stopper?.signal === signal) stopper = null;
      stop.disabled = true;
      go.disabled = !current;
      after.hidden = !list || !made.items.length;
    }
  }

  return {
    addFiles: ([f]) => open(f.file),
    products: made,
    getOptions: () => ({ to: to.value, at: asked, every: every.value.trim(), quality,
      make: make.value, from: from.value.trim(), until: until.value.trim(), sound: sound.checked, metadata: metadata.checked }),
    setOptions(o) { set(o); if (o.at) seek(); plan(); },
  };
}
