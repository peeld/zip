# TODO

## Next up
In this order, as a suggestion. None has a plan beyond what's here.
1. **`.cr3` previews** (Canon's newer raw files) in `convert` and `frames`, as `.cr2` is read now
   ([../done/2026-12-30-icns.md](../done/2026-12-30-icns.md)). An MP4-like box file (`ftypcrx `), not a TIFF.
   `sniffType` calls it `mp4` now, so it needs a type of its own, before that one. Only the JPEGs in it are
   wanted, not the raw data. One real file (a 24-megapixel camera's) has three:
   - **full size**, 6000 × 4000: the first `trak` in `moov`. Its `stsd` entry is `CRAW` with the width and height, its size is in
     `stsz` and its place in `co64`, both a single one. The other `CRAW` tracks are the raw data.
   - **1620 × 1080**: a `PRVW` box in the top-level `uuid` box `eaf42b5e-1c98-4b88-b9fb-b7dc406e4d16`, 8 bytes in.
   - **160 × 120**: a `THMB` box in the `uuid` box `85c0b687-820f-11e0-8111-f4ce462b6a48` in `moov`. That also has
     `CMT1`, which should be a small TIFF with the orientation (not checked).
2. **`unrar`**, which lists any RAR and extracts stored files: see the Tier 2 table in [new-ops.md](new-ops.md). Most
   files in real ones are compressed: of nine tried, every one had some compressed files, and three had nothing else. So it will often only list.
3. **`.exr`**: floats in linear light, so shown as `lib/dds.js` shows them (sRGB, clipped to 0-1). It has its own
   compressions (ZIP, PIZ, PXR24, B44, DWA) and tiles as well as rows; start with none, RLE and ZIP, and refuse the rest by name.

HEIC is on hold. Image phase 7, `crop`, `.icns`, `.dds`, `pdf`, `audio` and the archive commands up to `unlha` are done: see [../done/](../done/).

## Picking this up
- Work is on `main`, one commit per feature (the `zlib` branch is older work, all of it
  in `main`). Run `git status` first: a finished feature waits there, uncommitted, until
  someone asks for the commit.
- The last full test run, with `unlha` in: 2301 passed, 0 failed, 2 skipped (no `lzip` or `lzop` tool).
  Now and then a `cli-zc*.zip: no password / a wrong one` check fails by chance: 1 wrong ZipCrypto password in 256
  gets past its check byte, and 7-Zip salts those zips afresh each run. Run it again. Use a Python with a recent Pillow; see the README, "Test".
- A quicker loop than the full run (about 3.5 minutes): run one block of `test/zip-test.js` on its own page, with
  the fixtures `run_tests.py` makes for it. `node --check` a copy of the test file first: a syntax error there only
  shows up as a run that times out with no results. `lib/` runs in Node on real files, except what needs a canvas.
- The suite sets `setOffloadThreshold(0)`, so every decode goes through a worker. A test must not reset it: later checks count worker jobs.
- For a format with no spec, another open source reader is the best check, and its own test files are good samples:
  `unlha` was compared with lhasa on 233 of them ([../done/2026-12-31-unlha.md](../done/2026-12-31-unlha.md)).
- Pillow isn't always right (BC6H, one kind of `.icns`): when it disagrees, find a second opinion before changing our code.
- Still to try by hand: a real block-compressed (BC1 to BC7) .dds, CMYK, Lab, grey and PSB Photoshop files, a .Z file made by a real `compress`, a real macOS .xip and a .pkg with a pbzx payload, and the
  commands the README's browser table marks "untested" in Chrome and Safari.

## Home page
- [x] A file dropped with no command running lists the commands that can take it ([../done/2026-12-31-choose-command.md](../done/2026-12-31-choose-command.md)).
- [ ] The page starts bare and `clear` strips it to one line ([../done/2026-12-31-bare-homepage.md](../done/2026-12-31-bare-homepage.md)); `help` wraps; `info`, `thanks` and `eula` are in.

## Sound
- [ ] `audio` plays, sums up and converts sound files ([../done/2026-12-31-audio.md](../done/2026-12-31-audio.md)). Follow-ups: trimming
  and volume, Opus output (`AudioEncoder` where the browser has it, with our own Ogg writer), cover pictures, several files at once.

## PDF
- [ ] `pdf` writes a PDF of images ([../done/2026-12-30-pdf.md](../done/2026-12-30-pdf.md)). Follow-ups: an animation's frames or a file's layers as pages, SVG, palette images stored as such, G4 for black and white.
- [ ] Reading PDFs. Easy first step: list the images inside one and save them (JPEGs as they are), as `pdfimages` does; it needs a parser for objects, xref streams and object streams, on `lib/inflate.js`. Joining, splitting and reordering pages builds on the same parser. Drawing pages is another matter: pdf.js is about 1 MB with its worker. No plan yet.

## Zip
- [ ] Test ZIP64 writing with a file over 4 GB (only the >65535-entries path is tested now).
- [ ] Multi-GB outputs: every op now builds its output as a Blob in the "made" list (`core/products.js`) before it's saved, so memory isn't flat any more. Options: a "make straight to a file" path when `showSaveFilePicker` exists and the input is large, or keep the product as a file handle instead of a Blob.
- [ ] Fallback "Extract all" for Firefox/Safari (unzip, untar, unar, uncpio, `core/archive.js`): offer a single re-zipped download, or a warning, instead of many separate downloads.
- [ ] Decode CP437 file names when the UTF-8 flag isn't set.
- [ ] Web Workers: the JS decoders (unxz, unzstd, bunzip2, unlz4, unlzip, unlzop, uncompress, zip methods 12/14/93/95, 7z folders, one squashfs, xar or LHA file, cab folders) run in one (`lib/offload.js`). Still on the page: hashing (`hash`, ~65 MB/s for SHA-512), the 7z header, squashfs metadata and "Extract all", peeks. A future wasm codec would go in a worker the same way (`lib/tasks.js`).
- [ ] Optional: a service worker so the app works offline (supports the "nothing is uploaded" claim).

## Viewer ("view" in unzip, untar, and the transform ops)
- [ ] "Show more" button: load the next chunk (re-reads the entry from the start, which is cheap for small entries).
- [ ] Video preview: `media-src blob:` is in the CSP now, and sound files have a player (`core/player.js`).
- Rule: never show HTML/SVG/PDF as a live document; images (SVG included) only through `<img>` from a `blob:` URL (see `docs/ref/formats.md`, "Untrusted content").

## Shell / ops
- [ ] Optional: `<link rel="modulepreload">` an op's files when Tab completion settles on its command.
- [ ] URL follow-ups: a fetched file is held whole in memory (stream a big one straight to a save dialog?); servers without CORS can't be read at all (a proxy would see the files, so no). Done: [../done/2026-12-26-url-sources.md](../done/2026-12-26-url-sources.md).

## New ops
- [ ] `crop` follow-ups: picking a frame, page or layer, SVG, several images with one box. See [../done/2026-12-29-crop.md](../done/2026-12-29-crop.md).
- [ ] Image follow-ups: phase 7 is done (see "Next up"). `convert` (the browser's codecs, our own GIF (with `-c` colours and `--no-dither`) / ICO / TGA / QOI / PNM / TIFF (in and out, fax too), SVG in, resize, quality, a background colour) is done. See [images.md](images.md).
- [ ] More archive / compression / encoding commands (Tier 2 left: unrar for stored entries; then rar), in tiers by difficulty, plus follow-ups on gzip/brotli/xz/zstd/bzip2/lz4/lzip/7z/iso/squashfs/base64/tar/ar/cpio/uu/hex/hash/encode. `unlzip`, `uncompress`, `unlzop`, `unxar`, `uncab`, `unlha` and `unsquashfs` (AppImages too) are done. See [new-ops.md](new-ops.md).
- [ ] `file` / `open` follow-ups: `file` names many more formats than any op reads (executables, fonts, databases, video, …), from the first 4 KB; deeper looks (an ELF's PIE flag from its dynamic section, video codecs, zip contents past the names) aren't done. `open` with several files (a split 7z) isn't. See [../done/2026-12-26-file-and-open.md](../done/2026-12-26-file-and-open.md).

## Later
- [ ] Command line follow-ups: a `history` command, `help` usage text and a `man` alias, `tar` / `cpio` compressors past gzip, saying where dropped files went, a `theme` command. (`help` completion, per-op aliases and saved history are done.) See [commands.md](commands.md).
- [ ] Video operations using the same static, no-upload approach.
