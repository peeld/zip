# 2026-12-26: URLs as sources

A URL pasted at the prompt is fetched and opened like a dropped file.

- **Lines** (`app.js`): a line of URLs opens each one like a drop (the
  running op's panel stays on screen meanwhile); `<cmd> <url>` runs the
  command and hands it the file (URL words are never options, in the popup
  too); `open <url>` opens it in the command that reads it. Only http(s), and
  not from a `#` link.
- **The network frame** (`net/fetch.html`, `net/fetch.js`, `net/fetch.css`,
  `core/net.js`): the page keeps `connect-src 'none'`. The fetch runs in an
  `<iframe sandbox="allow-scripts">` with its own CSP, shown in the left
  column above the viewer at a readable size, never hidden: a head line with
  the host and the state (connecting, downloading, done, failed; `[x]` stops
  or closes it), and in the frame the GET, redirects, status, type, size, a
  progress bar and the outcome. One GET, no cookies, no referrer; the file is
  posted back and named from `Content-Disposition` or the URL.
- **`.htaccess`**: `fetch.html` gets its own CSP header (`connect-src https:
  http:`, `frame-ancestors 'self'`).
- **Limits:** only servers that allow CORS can be read; the whole file is
  held in memory.
- **Tests** (`urlTests` in `test/zip-test.js`, `/cors/` in
  `test/run_tests.py`): a pasted zip opens in unzip, a server without CORS
  and a 404 fail with a reason and add nothing, `[x]`, `open <url>` with a
  `Content-Disposition` name opening in untar, `hash <url>`, the popup keeping
  the URL, `ftp://` not fetched; on the server side, requests come with
  `Origin: null` (sandboxed) and no Referer or Cookie, and the bare page
  loads nothing from `net/`.
