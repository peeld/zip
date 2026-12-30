# TODO

## Next up
Image phase 7 is done: contact sheets, layered files, `frames`, animated output,
`animate` and `sheet` ([../done/2026-12-29-sheet.md](../done/2026-12-29-sheet.md);
the others are in [../done/](../done/) from 2026-12-26 on), and so is `crop`
([../done/2026-12-29-crop.md](../done/2026-12-29-crop.md)). Of the archive commands in
[new-ops.md](new-ops.md), `uncompress` and `unlzop` are done
([../done/2026-12-29-uncompress.md](../done/2026-12-29-uncompress.md),
[../done/2026-12-30-unlzop.md](../done/2026-12-30-unlzop.md)); `unxar` is next: see the Tier 2
table in [new-ops.md](new-ops.md). It has no plan yet.

## Picking this up
- Work is on the `zlib` branch (the name is from an older feature), one commit per
  feature, well ahead of `main` and not pushed. Run `git status` first: a finished feature waits there, uncommitted, until
  someone asks for the commit.
- The last full test run, with `unlzop` in and a home-built `lzop` on the PATH: 1968 passed,
  0 failed, 1 skipped (no `lzip` tool). Without `lzop`, expect 5 fewer passes and 1 more skip. Use a Python with a recent Pillow; see the README, "Test".
- Still to try by hand: a .Z file made by a real `compress`, and the
  commands the README's browser table marks "untested" in Chrome and Safari.

## Zip
- [ ] Test ZIP64 writing with a file over 4 GB (only the >65535-entries path is tested now).
- [ ] Multi-GB outputs: every op now builds its output as a Blob in the "made" list (`core/products.js`) before it's saved, so memory isn't flat any more. Options: a "make straight to a file" path when `showSaveFilePicker` exists and the input is large, or keep the product as a file handle instead of a Blob.
- [ ] Fallback "Extract all" for Firefox/Safari (unzip, untar, unar, uncpio, `core/archive.js`): offer a single re-zipped download, or a warning, instead of many separate downloads.
- [ ] Decode CP437 file names when the UTF-8 flag isn't set.
- [ ] Web Workers: the JS decoders (unxz, unzstd, bunzip2, unlz4, unlzip, unlzop, uncompress, zip methods 12/14/93/95, 7z folders, one squashfs file) run in one (`lib/offload.js`). Still on the page: hashing (`hash`, ~65 MB/s for SHA-512), the 7z header, squashfs metadata and "Extract all", peeks. A future wasm codec would go in a worker the same way (`lib/tasks.js`).
- [ ] Optional: a service worker so the app works offline (supports the "nothing is uploaded" claim).

## Viewer ("view" in unzip, untar, and the transform ops)
- [ ] "Show more" button: load the next chunk (re-reads the entry from the start, which is cheap for small entries).
- [ ] Audio/video preview: needs `media-src blob:` added to the CSP in `.htaccess` and `index.html`.
- Rule: never show HTML/SVG/PDF as a live document; images (SVG included) only through `<img>` from a `blob:` URL (see `docs/ref/formats.md`, "Untrusted content").

## Shell / ops
- [ ] Optional: `<link rel="modulepreload">` an op's files when Tab completion settles on its command.
- [ ] URL follow-ups: a fetched file is held whole in memory (stream a big one straight to a save dialog?); servers without CORS can't be read at all (a proxy would see the files, so no). Done: [../done/2026-12-26-url-sources.md](../done/2026-12-26-url-sources.md).

## New ops
- [ ] `crop` follow-ups: picking a frame, page or layer, SVG, several images with one box. See [../done/2026-12-29-crop.md](../done/2026-12-29-crop.md).
- [ ] Image follow-ups: phase 7 is done (see "Next up"). `convert` (the browser's codecs, our own GIF (with `-c` colours and `--no-dither`) / ICO / TGA / QOI / PNM / TIFF (in and out, fax too), SVG in, resize, quality, a background colour) is done. See [images.md](images.md).
- [ ] More archive / compression / encoding commands (Tier 2 left: unxar, uncab, unlha, unrar for stored entries; then rar), in tiers by difficulty, plus follow-ups on gzip/brotli/xz/zstd/bzip2/lz4/lzip/7z/iso/squashfs/base64/tar/ar/cpio/uu/hex/hash/encode. `unlzip`, `uncompress`, `unlzop` and `unsquashfs` (AppImages too) are done. See [new-ops.md](new-ops.md).
- [ ] `file` / `open` follow-ups: `file` names many more formats than any op reads (executables, fonts, databases, video, xar, CAB, …), from the first 4 KB; deeper looks (an ELF's PIE flag from its dynamic section, video codecs, zip contents past the names) aren't done. `open` with several files (a split 7z) isn't. See [../done/2026-12-26-file-and-open.md](../done/2026-12-26-file-and-open.md).

## Later
- [ ] Command line follow-ups: a `history` command, `help` usage text and a `man` alias, `tar` / `cpio` compressors past gzip, saying where dropped files went, a `theme` command. (`help` completion, per-op aliases and saved history are done.) See [commands.md](commands.md).
- [ ] Other local media operations (audio/video) using the same static, no-upload approach.
