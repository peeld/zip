// A sound and video player: the browser's own <audio controls> or <video controls>,
// fed from a blob: URL (the page's CSP allows media from nowhere else). Used by
// the `audio` op and the viewer. Nothing plays until it's asked to.
//
//   const p = player();  root.append(p.el);
//   p.load(blob, () => wavBlobPromise);  p.stop();
//   const { width, height, seconds } = await p.watch(videoBlob);
//
// `fallback` (optional) makes a file the browser can play, for one it can't
// (AIFF, .au, odd WAVs). It's called at most once a load.
import { el } from './ui.js';

export function player() {
  const audio = el('audio', { controls: true, preload: 'metadata' });
  const video = el('video', { controls: true, preload: 'metadata', playsInline: true, hidden: true });
  const says = el('span', { className: 'muted' });
  const root = el('div', { className: 'player', hidden: true }, video, audio, says);
  let url = null;
  let settle = null; // resolves the watch() under way
  let turn = 0; // bumps per load / stop, so a slow fallback can't land on a later file

  function set(blob) {
    if (url) URL.revokeObjectURL(url);
    audio.src = url = URL.createObjectURL(blob);
  }

  function empty(media) {
    media.onerror = media.onloadedmetadata = null;
    if (!media.hasAttribute('src')) return;
    media.pause();
    media.removeAttribute('src');
    media.load(); // let go of the file
  }

  function stop() {
    turn++;
    empty(audio);
    empty(video);
    video.hidden = true;
    settle?.(null);
    settle = null;
    if (url) URL.revokeObjectURL(url);
    url = null;
    says.textContent = '';
    root.hidden = true;
  }

  function load(blob, fallback) {
    stop();
    const id = turn;
    const fail = (why) => {
      if (id !== turn) return;
      audio.hidden = true;
      says.textContent = `can't play it: ${why}`;
    };
    audio.hidden = false;
    audio.onerror = async () => {
      if (id !== turn) return;
      audio.onerror = () => fail('this browser has no decoder for it');
      if (!fallback) return audio.onerror();
      says.textContent = 'getting it ready to play…';
      try {
        const wav = await fallback();
        if (id !== turn) return;
        says.textContent = '';
        set(wav);
      } catch (e) {
        fail(e.message);
      }
    };
    root.hidden = false;
    set(blob);
  }

  /**
   * Show a video. Resolves to { width, height, seconds } once its header is read (width 0: only its
   * sound can be played; seconds null: not known), or null if it can't be played or another file came.
   * `mime`: what to call it, since browsers turn down some names for files they can play.
   * `codec`: the picture's, to name it in the message (null: it has no picture; undefined: not known).
   */
  function watch(blob, mime, codec) {
    stop();
    const id = turn;
    return new Promise((resolve) => {
      settle = resolve;
      const fail = (media) => () => {
        if (id !== turn) return;
        const damaged = media.error?.code === MediaError.MEDIA_ERR_DECODE;
        media.hidden = true;
        says.textContent = `can't play it: ${damaged ? 'it may be damaged' : `this browser has no decoder for ${codec || 'it'}, or it is damaged`}`;
        resolve(null);
      };
      video.onerror = fail(video);
      video.onloadedmetadata = () => {
        if (id !== turn) return;
        const { videoWidth: width, videoHeight: height, duration } = video;
        if (!width) {
          // No error for this: a browser without the picture's decoder just plays the sound.
          empty(video);
          video.hidden = true;
          audio.hidden = false;
          audio.onerror = fail(audio);
          audio.src = url;
          if (codec !== null) {
            says.textContent = codec ? `only sound: this browser has no decoder for the picture (${codec})`
              : 'only sound: it has no picture, or one this browser has no decoder for';
          }
        }
        resolve({ width, height, seconds: Number.isFinite(duration) ? duration : null });
      };
      audio.hidden = true;
      video.hidden = false;
      root.hidden = false;
      url = URL.createObjectURL(blob.slice(0, blob.size, mime)); // the same bytes, not a copy
      video.src = url;
    });
  }

  return { el: root, audio, video, load, watch, stop, get message() { return says.textContent; } };
}
