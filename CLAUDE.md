# ZipMedia: notes for Claude

Browser file tools behind a terminal-style prompt: archives, compression,
encodings, checksums, image conversion. Plain static files in `public/`, no
build step, nothing uploaded. Start with [README.md](README.md) (layout, what
each command does, deploy, test dependencies).

## Where to look
- **What's next:** [docs/todo/TODO.md](docs/todo/TODO.md), "Next up" first.
  The plans for bigger areas are the other files in `docs/todo/` (`images.md`,
  `new-ops.md`, `commands.md`).
- **How things work:** `docs/ref/`: [adding-an-op.md](docs/ref/adding-an-op.md)
  (the registry, `transformOp` / `archiveOp` / pack ops, the rules),
  [formats.md](docs/ref/formats.md) (every lib's format notes, workers, the
  untrusted-content rules), [command-line.md](docs/ref/command-line.md).
- **What was done and why:** `docs/done/YYYY-MM-DD-<topic>.md`, one per feature.

## Rules the code keeps
- The page has `connect-src 'none'` (in `.htaccess` and a `<meta>` CSP). The
  only network access is `net/fetch.html`, a sandboxed frame the user can see.
  Don't loosen either.
- Untrusted content: never show HTML / SVG / PDF as a live document; images
  (SVG too) only through `<img>` from a `blob:` URL (formats.md, "Untrusted content").
- `lib/` has no DOM, so it can run in a Web Worker (`lib/offload.js`, `lib/tasks.js`).
  Heavy decoders run there. A format's module is loaded only when it's needed
  (`await import(...)`), and ops load on their first use.
- Third-party code only when it's light and earns its place, vendored
  unmodified under `public/vendor/`. 
- Errors say what's wrong in plain words, and why something isn't supported
  (`imageInfo` throws the reason; the op shows it).

## Finishing a feature
1. **Tests.** Fixtures are built (or hand-built by the spec) in
   `test/run_tests.py`; browser-side checks are `check(ok, message)` in
   `test/zip-test.js`; files the browser writes are uploaded back and
   checked with Python / Pillow / system tools in `run_tests.py`. Run
   `python3 test/run_tests.py` (headless Firefox, a few minutes); the result
   line is `N passed, 0 failed, M skipped`.
2. **Docs.** Write a `docs/done/<date>-<topic>.md` (what, how, tests, not done);
   update the line in `docs/todo/TODO.md` and the plan in `docs/todo/*.md`;
   add the reference notes to `docs/ref/`; keep the README's command and
   file lists current.
3. **Commit** only when asked. The subject is `<command or area>: <what> (<main file>)`,
   followed by a wrapped body that says why.

## Writing style (docs, comments, messages)
Plain, short sentences, British spelling ("colours"), and concrete examples
(`file` says "Photoshop image, 40 × 30, grey, 16-bit, 2 layers"). Comments say
why. Don't repeat what the code already says.
