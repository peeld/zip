// A sound player: the browser's own <audio controls>, fed from a blob: URL
// (the page's CSP allows media from nowhere else). Used by the `audio` op and
// the viewer. Nothing plays until it's asked to.
//
//   const p = player();  root.append(p.el);
//   p.load(blob, () => wavBlobPromise);  p.stop();
//
// `fallback` (optional) makes a file the browser can play, for one it can't
// (AIFF, .au, odd WAVs). It's called at most once a load.
import { el } from './ui.js';

export function player() {
  const audio = el('audio', { controls: true, preload: 'metadata' });
  const says = el('span', { className: 'muted' });
  const root = el('div', { className: 'player', hidden: true }, audio, says);
  let url = null;
  let turn = 0; // bumps per load / stop, so a slow fallback can't land on a later file

  function set(blob) {
    if (url) URL.revokeObjectURL(url);
    audio.src = url = URL.createObjectURL(blob);
  }

  function stop() {
    turn++;
    audio.onerror = null;
    audio.pause();
    audio.removeAttribute('src');
    audio.load(); // let go of the file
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

  return { el: root, audio, load, stop, get message() { return says.textContent; } };
}
