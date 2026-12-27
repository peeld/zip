// The network frame (fetch.html#<url>): GET the URL in the hash, show each step,
// and post the file to the page. The page gets
//   { state: 'connecting' | 'reading', url }    as it goes
//   { state: 'done', file }                      a File named from the response
//   { state: 'failed', error }                   a sentence saying what went wrong
// Only http(s), only GET, no cookies (credentials: 'omit'), no referrer. The
// response is never shown or run, only counted and handed on.
// A classic script (see fetch.html): no imports, so fmtBytes and textBar are
// copies of core/ui.js's.
(() => {
  const log = document.getElementById('log');
  const say = (text, className = '') => {
    const d = document.createElement('div');
    d.textContent = text;
    if (className) d.className = className;
    log.append(d);
    // The newest line in view (scrollIntoView could scroll the page around the frame too).
    document.scrollingElement.scrollTop = document.scrollingElement.scrollHeight;
    return d;
  };
  // The parent has this frame's URL's origin; the frame itself is opaque ('null').
  const tell = (msg) => parent.postMessage(msg, /^https?:$/.test(location.protocol) ? location.origin : '*');

  function fmtBytes(n) {
    const u = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
    return `${i ? n.toFixed(1) : n} ${u[i]}`;
  }
  const BAR_WIDTH = 30;
  function textBar(f) {
    f = Math.max(0, Math.min(1, f || 0));
    const n = Math.round(f * BAR_WIDTH);
    return `[${'#'.repeat(n)}${'.'.repeat(BAR_WIDTH - n)}] ${String(Math.floor(f * 100)).padStart(3)}%`;
  }

  /** filename*=UTF-8''a%20b.zip or filename="a b.zip" (only if the server exposes the header to other sites). */
  function dispositionName(h) {
    if (!h) return '';
    let m = /filename\*\s*=\s*[^']*'[^']*'([^;]+)/i.exec(h);
    if (m) {
      try { return decodeURIComponent(m[1].trim().replace(/^"|"$/g, '')); } catch { /* the plain one, then */ }
    }
    m = /filename\s*=\s*(?:"([^"]*)"|([^;]+))/i.exec(h);
    return m ? (m[1] ?? m[2]).trim() : '';
  }

  /** The file's name: the server's, else the URL's last part (after redirects), else the host. */
  function fileName(res, url) {
    let name = dispositionName(res.headers.get('content-disposition'));
    if (!name) {
      const last = url.pathname.split('/').filter(Boolean).pop() || '';
      try { name = decodeURIComponent(last); } catch { name = last; }
    }
    name = name.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim();
    return name && name !== '.' && name !== '..' ? name : url.hostname;
  }

  const fail = (text) => {
    say(text, 'error');
    tell({ state: 'failed', error: text });
  };

  async function main() {
    say('# this frame is the only part of the page that can connect to the network.', 'muted');
    let url;
    try { url = new URL(decodeURIComponent(location.hash.slice(1))); } catch { url = null; }
    if (!url || !/^https?:$/.test(url.protocol)) return fail(`not an http(s) URL: ${location.hash.slice(1)}`);
    say(`GET ${url.href}`, 'hi');
    say(`connecting to ${url.host} …`);
    tell({ state: 'connecting', url: url.href });

    let res;
    try {
      res = await fetch(url.href, { credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'follow', cache: 'no-store' });
    } catch {
      return fail(`couldn't read it from ${url.host}: the server is unreachable, or it doesn't let other sites read its files (no CORS header). Download it and drop it on the page instead.`);
    }
    const final = new URL(res.url || url.href);
    if (final.href !== url.href) say(`redirected to ${final.href}`, 'muted');
    const type = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const total = Number(res.headers.get('content-length')) || 0;
    say(`${res.status} ${res.statusText || ''}`.trim() + (type ? ` · ${type}` : '') + (total ? ` · ${fmtBytes(total)}` : ''));
    if (!res.ok) return fail(`${final.host} said ${res.status}${res.statusText ? ` ${res.statusText}` : ''}`);
    tell({ state: 'reading', url: final.href });

    const name = fileName(res, final);
    const bar = say(total ? textBar(0) : '0 B');
    bar.setAttribute('role', 'progressbar');
    bar.setAttribute('aria-valuemin', '0');
    bar.setAttribute('aria-valuemax', '100');
    const chunks = [];
    let got = 0, shown = 0;
    const show = () => {
      // Content-Length counts the bytes on the wire: with gzip transfer encoding there are more.
      bar.textContent = total && got <= total ? `${textBar(got / total)}  ${fmtBytes(got)} of ${fmtBytes(total)}` : fmtBytes(got);
      if (total) bar.setAttribute('aria-valuenow', String(Math.floor(Math.min(1, got / total) * 100)));
      shown = performance.now();
    };
    try {
      const reader = res.body.getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        chunks.push(value);
        got += value.length;
        if (performance.now() - shown > 100) show();
      }
    } catch (e) {
      show();
      return fail(`the connection to ${final.host} broke after ${fmtBytes(got)}${e && e.message ? ` (${e.message})` : ''}`);
    }
    show();
    const modified = Date.parse(res.headers.get('last-modified') || '');
    const file = new File(chunks, name, { type, lastModified: Number.isFinite(modified) ? modified : Date.now() });
    say(`done: ${name}, ${fmtBytes(file.size)}, handed to the page. nothing more is sent or fetched.`, 'hi');
    tell({ state: 'done', file });
  }

  main();
})();
