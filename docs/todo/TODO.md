# TODO

## Next up
Every compression in `.exr` but HTJ2K is read now: see [../done/2027-01-01-exr-dwa.md](../done/2027-01-01-exr-dwa.md).
`un7z` opens encrypted archives: see [../done/2027-01-01-un7z-passwords.md](../done/2027-01-01-un7z-passwords.md).
It reads BCJ2 too, which 7-Zip picks for some .exe and .dll files: see [../done/2027-01-01-un7z-bcj2.md](../done/2027-01-01-un7z-bcj2.md).
And PPMd: see [../done/2027-01-01-un7z-ppmd.md](../done/2027-01-01-un7z-ppmd.md).
`un7z` and `unxz` undo the filters for every processor: see [../done/2027-01-01-bcj-filters.md](../done/2027-01-01-bcj-filters.md).
Split files (.7z.001, …) open: see [../done/2027-01-01-split-files.md](../done/2027-01-01-split-files.md).
`unzip` reads old file names and Windows passwords: see [../done/2027-01-01-zip-code-pages.md](../done/2027-01-01-zip-code-pages.md).
`unzip -O shift-jis` picks the code page of the names, and of a password: see [../done/2027-01-01-unzip-names-option.md](../done/2027-01-01-unzip-names-option.md).
A password that isn't ASCII and fails gets a hint about `-O`: see [../done/2027-01-01-unzip-password-hint.md](../done/2027-01-01-unzip-password-hint.md).
Encrypted xz and zstd entries are decoded as they're decrypted, not gathered first: see [../done/2027-01-01-unzip-stream-xz-zstd.md](../done/2027-01-01-unzip-stream-xz-zstd.md).
`zip -e` writes encrypted zips (AES-256): see [../done/2027-01-01-zip-encrypt.md](../done/2027-01-01-zip-encrypt.md).
`unxz`, and everything else that reads LZMA, is about twice as fast: see [../done/2027-01-01-unxz-speed.md](../done/2027-01-01-unxz-speed.md).
`unrar` opens the parts of a set as one archive: see [../done/2027-01-01-unrar-sets.md](../done/2027-01-01-unrar-sets.md).
`unzip` opens split zips (`.z01`, …, `.zip`): see [../done/2027-01-01-unzip-split.md](../done/2027-01-01-unzip-split.md).
`uncab` opens the cabs of a set together: see [../done/2027-01-01-uncab-sets.md](../done/2027-01-01-uncab-sets.md).
Self-extracting `.exe` files open in the command for the archive in them: see [../done/2027-01-01-self-extracting.md](../done/2027-01-01-self-extracting.md).
`uniso` reads UDF: Windows install ISOs, DVDs and Blu-rays: see [../done/2027-01-01-uniso-udf.md](../done/2027-01-01-uniso-udf.md).
`unpdf` takes the images out of a PDF: see [../done/2027-01-01-unpdf.md](../done/2027-01-01-unpdf.md).
`pdfpages` joins PDFs, and splits, reorders and turns their pages: see [../done/2027-01-01-pdfpages.md](../done/2027-01-01-pdfpages.md).
Every archive command has "All as a zip": one download, with the folders: see [../done/2027-01-01-all-as-zip.md](../done/2027-01-01-all-as-zip.md).
Nothing is picked for next. The small things left for the archive commands are in [new-ops.md](new-ops.md), "Follow-ups".

HEIC is on hold. Image phase 7, `crop`, `.icns`, `.cr3`, `.dds`, `.exr`, `pdf`, `audio` and the archive commands up to `unrar` are done: see [../done/](../done/).

## Picking this up
- Work is on `main`, one commit per feature (the `zlib` branch is older work, all of it
  in `main`). Run `git status` first: a finished feature waits there, uncommitted, until
  someone asks for the commit.
- The last run of every test, with split files in (2027-01-01): about 2640 passed, 0 failed, 2 skipped (no `lzip` or `lzop` tool).
  It was all 36 areas in four runs side by side, on new fixtures, in under two minutes. One run of everything in one page
  was last done with `video`'s stills in.
  Now and then a `cli-zc*.zip` or `infozip-zc.zip: no password / a wrong one` check fails by chance: 1 wrong ZipCrypto password in 256
  gets past its check byte, and those zips are salted afresh each time the fixtures are made. The saved copy (`~/.cache/zipmedia-tests`) keeps failing: delete it and run it again. Use a Python with a recent Pillow; see the README, "Test".
- A quicker loop than the full run (a few minutes): `python3 test/run_tests.py <area or command>`, see the README.
  `node --check` a copy of the test file first: a syntax error there only shows up as a run that times out with no results.
  `lib/` runs in Node on real files, except what needs a canvas.
- Don't start two runs at once just after changing the fixtures: they can delete each other's saved copy. Once one has been made, it's fine.
- The suite sets `setOffloadThreshold(0)`, so every decode goes through a worker. A test must not reset it: later checks count worker jobs.
- For a format with no spec, another open source reader is the best check, and its own test files are good samples:
  `unlha` was compared with lhasa on 233 of them ([../done/2026-12-31-unlha.md](../done/2026-12-31-unlha.md)),
  and `unrar` with the `unrar` tool on libarchive's and rarfile's. Small ones can go in `test/` (`test/rar/`, `test/audio/`), with a README saying whose they are.
- Pillow isn't always right (BC6H, one kind of `.icns`): when it disagrees, find a second opinion before changing our code.
- Still to try by hand: a .cr3 taken with the camera turned (or from another camera than an EOS 250D), a real block-compressed (BC1 to BC7) .dds, a real .exr with tiles, parts or chroma, or in PIZ, PXR24, B44 or DWA from another program, CMYK, Lab, grey and PSB Photoshop files, a .Z file made by a real `compress`, a large encrypted .rar made by RAR 4 and 5, a split .zip made by WinZip, a Blu-ray, CD-R or CD-RW image, a self-extracting .exe made by WinZip, IExpress or LHA, a .zip with accented names or an accented password made on Windows, a real macOS .xip and a .pkg with a pbzx payload, and the
  commands the README's browser table marks "untested" in Chrome and Safari.

## Home page
- [x] Files, pictures, URLs and text can be pasted, and made files copied ([../done/2027-01-01-clipboard.md](../done/2027-01-01-clipboard.md),
  [../done/2027-01-01-paste-text.md](../done/2027-01-01-paste-text.md)). Left: `[copy]` for more image types. See [commands.md](commands.md).
- [x] A file dropped with no command running lists the commands that can take it ([../done/2026-12-31-choose-command.md](../done/2026-12-31-choose-command.md)).
- [ ] The page starts bare and `clear` strips it to one line ([../done/2026-12-31-bare-homepage.md](../done/2026-12-31-bare-homepage.md)); `help` wraps; `info`, `thanks` and `eula` are in.

## Sound
- [ ] `audio` plays, sums up and converts sound files ([../done/2026-12-31-audio.md](../done/2026-12-31-audio.md)). Follow-ups: trimming
  and volume, Opus output (`AudioEncoder` where the browser has it, with our own Ogg writer), cover pictures, several files at once.

## PDF
- [ ] `pdf` writes a PDF of images ([../done/2026-12-30-pdf.md](../done/2026-12-30-pdf.md)). Follow-ups: an animation's frames or a file's layers as pages, SVG, palette images stored as such, G4 for black and white.
- [x] `unpdf` lists the images in a PDF and saves them ([../done/2027-01-01-unpdf.md](../done/2027-01-01-unpdf.md)). Follow-ups: decoding JBIG2 and JPEG 2000.
- [x] `pdfpages` joins, splits, reorders and turns pages ([../done/2027-01-01-pdfpages.md](../done/2027-01-01-pdfpages.md)). Follow-ups: turning only some pages, page labels, the tagging, attached files, images and PDFs in one go.
- [ ] Drawing pages (thumbnails to pick from) is another matter: pdf.js is about 1 MB with its worker. No plan yet.

## Zip
- [ ] Test ZIP64 writing with a file over 4 GB (only the >65535-entries path is tested now).
- [ ] Multi-GB outputs: every op now builds its output as a Blob in the "made" list (`core/products.js`) before it's saved, so memory isn't flat any more. Options: a "make straight to a file" path when `showSaveFilePicker` exists and the input is large, or keep the product as a file handle instead of a Blob.
- [x] "All as a zip" makes one download of any archive, where a browser can't write to a folder ([../done/2027-01-01-all-as-zip.md](../done/2027-01-01-all-as-zip.md)). The dates in .rar, .lzh and .cab are kept too ([../done/2027-01-01-archive-dates.md](../done/2027-01-01-archive-dates.md)). So are the permissions in .zip and .7z. Follow-up: a symbolic link in a .zip is listed as a small text file.
- [x] File names in CP437, CP850 or Windows-1252 ([../done/2027-01-01-zip-code-pages.md](../done/2027-01-01-zip-code-pages.md)). The others (Shift-JIS, CP866, …) with `-O` ([../done/2027-01-01-unzip-names-option.md](../done/2027-01-01-unzip-names-option.md)).
- [ ] Web Workers: the JS decoders (unxz, unzstd, bunzip2, unlz4, unlzip, unlzop, uncompress, zip methods 12/14/93/95, 7z folders, one squashfs, xar or LHA file, RAR files, cab folders) run in one (`lib/offload.js`). Still on the page: hashing (`hash`, ~65 MB/s for SHA-512), the 7z header, squashfs metadata and "Extract all", peeks. A future wasm codec would go in a worker the same way (`lib/tasks.js`).
- [ ] Optional: a service worker so the app works offline (supports the "nothing is uploaded" claim).

## Viewer ("view" in unzip, untar, and the transform ops)
- [ ] "Show more" button: load the next chunk (re-reads the entry from the start, which is cheap for small entries).
- [x] Videos play ([../done/2027-01-01-video-preview.md](../done/2027-01-01-video-preview.md)). Follow-up: a stored one over 64 MB in a zip.
- Rule: never show HTML/SVG/PDF as a live document; images (SVG included) only through `<img>` from a `blob:` URL (see `docs/ref/formats.md`, "Untrusted content").

## Shell / ops
- [ ] Optional: `<link rel="modulepreload">` an op's files when Tab completion settles on its command.
- [ ] URL follow-ups: a fetched file is held whole in memory (stream a big one straight to a save dialog?); servers without CORS can't be read at all (a proxy would see the files, so no). Done: [../done/2026-12-26-url-sources.md](../done/2026-12-26-url-sources.md).

## New ops
- [ ] `crop` follow-ups: picking a frame, page or layer, SVG, several images with one box. See [../done/2026-12-29-crop.md](../done/2026-12-29-crop.md).
- [ ] Image follow-ups: phase 7 is done (see "Next up"). `convert` (the browser's codecs, our own GIF (with `-c` colours and `--no-dither`) / ICO / TGA / QOI / PNM / TIFF (in and out, fax too), SVG in, resize, quality, a background colour) is done. `sheet` shows a preview ([../done/2027-01-01-sheet-preview.md](../done/2027-01-01-sheet-preview.md)); `animate` and `pdf` could too. See [images.md](images.md).
- [ ] More archive / compression / encoding commands (Tier 2 is done), in tiers by difficulty, plus follow-ups on gzip/brotli/xz/zstd/bzip2/lz4/lzip/7z/iso/squashfs/base64/tar/ar/cpio/uu/hex/hash/encode. `unlzip`, `uncompress`, `unlzop`, `unxar`, `uncab`, `unlha`, `unrar` and `unsquashfs` (AppImages too) are done. See [new-ops.md](new-ops.md).
- [ ] `file` / `open` follow-ups: `file` names many more formats than any op reads (executables, fonts, databases, video, …), from the first 4 KB; deeper looks (an ELF's PIE flag from its dynamic section, zip contents past the names) aren't done. See [../done/2026-12-26-file-and-open.md](../done/2026-12-26-file-and-open.md).

## Later
- [ ] Command line follow-ups: a `history` command, `help` usage text and a `man` alias, `tar` / `cpio` compressors past gzip, saying where dropped files went, a `theme` command. (`help` completion, per-op aliases and saved history are done.) See [commands.md](commands.md).
- [ ] Video: the preview, `video`'s summary, stills, and cutting without re-encoding are done ([../done/2027-01-01-video-copy.md](../done/2027-01-01-video-copy.md)). Converting is undecided. To try by hand: a phone's own files (an iPhone .mov). See [video.md](video.md).
