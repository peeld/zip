# TODO

## Next up
Image phase 7, step 6: a saved contact sheet ([images.md](images.md), "Phase 7",
"Order"). Step 5, animated output, is done: `convert` to APNG
([../done/2026-12-29-apng.md](../done/2026-12-29-apng.md)), WebP
([../done/2026-12-29-animated-webp.md](../done/2026-12-29-animated-webp.md)) and GIF
([../done/2026-12-29-animated-gif.md](../done/2026-12-29-animated-gif.md)), and
`animate` ([../done/2026-12-29-animate.md](../done/2026-12-29-animate.md)).
Step 4 is done: `frames`, `convert -f`, the viewer's
stepper, pages, icons and layers, and `open` / `file` offering `frames`
([../done/2026-12-28-open-frames.md](../done/2026-12-28-open-frames.md)).
Steps 1-3 (contact sheet; ORA / KRA / PSD merged images) are done too: see
[../done/](../done/) for 2026-12-26 and 2026-12-27.

## Zip
- [ ] Test ZIP64 writing with a file over 4 GB (only the >65535-entries path is tested now).
- [ ] Multi-GB outputs: every op now builds its output as a Blob in the "made" list (`core/products.js`) before it's saved, so memory isn't flat any more. Options: a "make straight to a file" path when `showSaveFilePicker` exists and the input is large, or keep the product as a file handle instead of a Blob.
- [ ] Fallback "Extract all" for Firefox/Safari (unzip, untar, unar, uncpio, `core/archive.js`): offer a single re-zipped download, or a warning, instead of many separate downloads.
- [ ] Decode CP437 file names when the UTF-8 flag isn't set.
- [ ] Web Workers: the JS decoders (unxz, unzstd, bunzip2, unlz4, unlzip, zip methods 12/14/93/95, 7z folders, one squashfs file) run in one (`lib/offload.js`). Still on the page: hashing (`hash`, ~65 MB/s for SHA-512), the 7z header, squashfs metadata and "Extract all", peeks. A future wasm codec would go in a worker the same way (`lib/tasks.js`).
- [ ] Optional: a service worker so the app works offline (supports the "nothing is uploaded" claim).

## Viewer ("view" in unzip, untar, and the transform ops)
- [ ] "Show more" button: load the next chunk (re-reads the entry from the start, which is cheap for small entries).
- [ ] Audio/video preview: needs `media-src blob:` added to the CSP in `.htaccess` and `index.html`.
- Rule: never show HTML/SVG/PDF as a live document; images (SVG included) only through `<img>` from a `blob:` URL (see `docs/ref/formats.md`, "Untrusted content").

## Shell / ops
- [ ] Optional: `<link rel="modulepreload">` an op's files when Tab completion settles on its command.
- [ ] URL follow-ups: a fetched file is held whole in memory (stream a big one straight to a save dialog?); servers without CORS can't be read at all (a proxy would see the files, so no). Done: [../done/2026-12-26-url-sources.md](../done/2026-12-26-url-sources.md).

## New ops
- [ ] `crop`: a new command that crops an image. Drag and resize a box on the preview to set the border; an option fixes the aspect ratio. See [images.md](images.md), "`crop` op".
- [ ] Image follow-ups: phase 7 (the thumbnail grid in every archive listing, ORA / KRA / PSD merged images in `convert`, `frames` and `convert -f`, and the viewer's stepper for animated GIF / APNG / WebP, and animated APNG / WebP / GIF output, and `animate` are done): a saved contact sheet. `convert` (the browser's codecs, our own GIF (with `-c` colours and `--no-dither`) / ICO / TGA / QOI / PNM / TIFF (in and out, fax too), SVG in, resize, quality, a background colour) is done. See [images.md](images.md).
- [ ] More archive / compression / encoding commands (Tier 2 left: uncompress (.Z), unlzop, unxar, uncab, unlha, unrar for stored entries; then rar), in tiers by difficulty, plus follow-ups on gzip/brotli/xz/zstd/bzip2/lz4/lzip/7z/iso/squashfs/base64/tar/ar/cpio/uu/hex/hash/encode. `unlzip` and `unsquashfs` (AppImages too) are done. See [new-ops.md](new-ops.md).
- [ ] `file` / `open` follow-ups: `file` names many more formats than any op reads (executables, fonts, databases, video, .Z, lzop, xar, CAB, …), from the first 4 KB; deeper looks (an ELF's PIE flag from its dynamic section, video codecs, zip contents past the names) aren't done. `open` with several files (a split 7z) isn't. See [../done/2026-12-26-file-and-open.md](../done/2026-12-26-file-and-open.md).

## Later
- [ ] Command line follow-ups: a `history` command, `help` usage text and a `man` alias, `tar` / `cpio` compressors past gzip, saying where dropped files went, a `theme` command. (`help` completion, per-op aliases and saved history are done.) See [commands.md](commands.md).
- [ ] Other local media operations (audio/video) using the same static, no-upload approach.
