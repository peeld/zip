// URLs as sources. The page can't connect (connect-src 'none'), so a URL is
// fetched by the network frame (net/fetch.html): sandboxed, shown in the left
// column above the file list, with a head line saying where it's connecting
// and how it's going, and [x] to stop it or put it away. The frame posts the
// file back; it then goes on the list like a dropped one.

import { el, fmtBytes } from './ui.js';

/** Is this word an http(s) URL (what the prompt fetches)? */
export function isUrl(word) {
  if (!/^https?:\/\/\S/i.test(word)) return false;
  try { return !!new URL(word).host; } catch { return false; }
}

/**
 * Fetch `url` in a new network frame at the top of `box`. Resolves to { path, file },
 * rejects with an Error saying what went wrong (an AbortError if [x] stopped it).
 */
export function fetchUrl(url, box) {
  const u = new URL(url);
  const state = el('span', { className: 'state', textContent: 'connecting …' });
  const close = el('button', { type: 'button', className: 'link', textContent: 'x' });
  close.setAttribute('aria-label', `stop fetching ${u.href}`);
  const frame = document.createElement('iframe');
  // An opaque origin: the frame can't reach into the page, nor the page into it. Set before src.
  frame.setAttribute('sandbox', 'allow-scripts');
  frame.setAttribute('referrerpolicy', 'no-referrer');
  frame.title = `network: fetching ${u.href}`;
  const item = el('div', { className: 'fetch busy' },
    el('div', { className: 'fetch-head' },
      el('span', { className: 'ps1', textContent: 'network' }),
      el('span', { className: 'host', textContent: u.host, title: u.href }),
      state,
      el('span', { className: 'actions' }, close)),
    frame);
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (text, className, err, value) => {
      if (settled) return;
      settled = true;
      removeEventListener('message', onMessage);
      state.textContent = text;
      state.className = `state ${className}`;
      item.classList.remove('busy');
      close.setAttribute('aria-label', `close the frame for ${u.href}`);
      if (err) reject(err); else resolve(value);
    };
    function onMessage(e) {
      if (e.source !== frame.contentWindow || !e.data || typeof e.data !== 'object') return;
      const { state: s, file, error } = e.data;
      if (s === 'reading') state.textContent = 'downloading …';
      else if (s === 'done' && file instanceof Blob) {
        const name = file.name || u.hostname;
        finish(`done · ${fmtBytes(file.size)} · disconnected`, '', null, { path: name, file: file instanceof File ? file : new File([file], name) });
      } else if (s === 'failed') finish('failed', 'error', new Error(String(error || 'the fetch failed')));
    }
    addEventListener('message', onMessage);
    close.onclick = () => {
      item.remove(); // stops the fetch if it's still going
      finish('stopped', 'muted', Object.assign(new Error('stopped'), { name: 'AbortError' }));
    };
    box.prepend(item);
    frame.src = `net/fetch.html#${encodeURIComponent(u.href)}`;
  });
}
