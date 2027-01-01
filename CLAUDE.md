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
- **OpenEXR's own library**, to check `lib/exr.js` against (on this machine, not in the repo):
  3.4.3, static, in `/data/git/recorder/build_pkg/usr/openexr-static-gcc11-3.4.3`
  (`include/`, `lib/`), with Imath beside it in `imath-static-gcc11-3.2.2`.
  `test/exr/topiz.cpp` is a small program that uses it. Link it in this order:
  `-lOpenEXR-3_4 -lOpenEXRCore-3_4 -lIlmThread-3_4 -lIex-3_4 -lImath-3_2 -lopenjph -lpthread -ldl`.
  Don't search the whole disk for it: that takes minutes.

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
   checked with Python / Pillow / system tools in `run_tests.py`.
   **Run only the tests for what changed**, by area: `python3 test/run_tests.py
   viewer`, or a command's name (`crop`), or several (`--list` shows them;
   they're in `test/areas.json`). Most take under 10 seconds. Say which areas
   ran, and that the full suite didn't.
   **Adding tests**, so that they run with their area:
   - Library and UI checks: in that area's `if (wants('<area>')) { … }` block in
     `test/zip-test.js`. A block must work on its own: don't use variables or
     files made by another area's block.
   - A command's checks: in the ops loop, under `if (op.id === '<id>')`. They
     run with the area that lists the command.
   - Sound: `test/audio-test.js`, which has a page of its own.
   - Fixtures: a `make_*_fixtures` function called from `make_fixtures`. Area
     runs remake their saved copy when that code changes.
   - Files the browser uploads: a `verify_*` function, listed beside its area
     at the end of `main()`.
   - A new area: a line in `test/areas.json`, `"<area>": {"ops": ["<id>"]}`
     (`[]` if it has no command; `"group"` is optional), then a `wants` block.
     Every op must be in one area.
   **Run the full suite only when asked**: `python3 test/run_tests.py`
   (headless Firefox, several minutes); the result line is
   `N passed, 0 failed, M skipped`.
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
