# ZipMedia

File tools that run in the browser (currently: open, file, zip, unzip, tar, untar, ar, unar, cpio, uncpio, un7z, uniso, unpdf, unsquashfs, unxar, uncab, unlha, unrar, gzip, gunzip, unxz, unzstd, bunzip2, lz4, unlz4, unlzip, unlzop, uncompress, brotli, unbrotli, zlib, unzlib, base64, unbase64, uuencode, uudecode, hex, unhex, encode, decode, hash, convert, crop, frames, animate, sheet, pdf, pdfpages, video, audio). Files are never uploaded: all the
work happens in the user's tab. The site is plain static files with no build
step. Third-party code is allowed only when it's light and earns its place,
and it's vendored under `public/vendor/` (see
[docs/ref/adding-an-op.md](docs/ref/adding-an-op.md), "Third-party libraries").

## Using it

The page is a terminal-style prompt (`>`); files can be dropped anywhere on it, or pasted: a screenshot, a copied image, files copied in the file manager, or text (base64, hex, an SVG, …), which becomes a file. Phones have a `[paste]` button. Type `help` to
list commands, then a command such as `unzip` or `zip`. Or just drop files: with no
command running, the page lists the ones that can take them, and the one you click (or type) gets them.
Once a command is running, files it takes go to it, and others go to the command for them:
a single .zip opens in `unzip` (type the password into its panel if the zip is encrypted), a .tar / .tar.gz / .tar.xz / .tar.zst / .tar.bz2 / .tar.lz4 / .tar.lz / .tar.lzo / .tar.Z in `untar`, a .a / .deb in `unar`, a .cpio / .cpio.gz / .cpio.xz / .cpio.zst / .cpio.bz2 / .cpio.lz4 / .cpio.lz / .cpio.lzo / .cpio.Z or an .rpm in `uncpio` (and the `Payload` of a macOS .pkg), a .7z in `un7z`, an .iso (a CD, DVD or Blu-ray image) in `uniso`, a .pdf in `unpdf` (its images), a squashfs image (.sqfs, a .snap, an AppImage) in `unsquashfs`, a .xar or a macOS .pkg / .xip in `unxar`, a Windows .cab / .msu in `uncab`, a .lzh / .lha in `unlha`, a .rar / .cbr in `unrar` (a self-extracting .exe in the one for the archive in it), a .gz in
`gunzip`, a .xz / .lzma in `unxz`, a .zst in `unzstd`, a .bz2 in `bunzip2`, a .lz4 in `unlz4`, a .lz in `unlzip`, a .lzo in `unlzop`, a .Z in `uncompress`, a .br in `unbrotli`, a .zz (or a git object) in `unzlib`, a .b64 in `unbase64`, a .uu in `uudecode`, a .hex (or an xxd / hexdump -C dump) in `unhex`, a .b32 / .a85 / .qp / .urlenc in `decode`, anything else goes to `zip`. Run `open` first and a dropped (or clicked) file goes to
the command that reads it whatever is running, images to `convert` too, a layered Photoshop / OpenRaster file to `frames`; for a file with several pictures in it (frames, pages, layers) it offers the other of the two. `open <name>` does that for a file on the list. The numbered parts of a split file
(`backup.7z.001`, `backup.7z.002`, …, a .zip or .tar cut up the same way too), of a RAR set (`a.part1.rar`, …) of a split zip (`a.z01`, …, `a.zip`), and the cabs of a set, whatever they're called, open as the one file they make: drop them all. `file`
says what each file on the list is (`ELF 64-bit LSB pie executable, x86-64`, `PNG image, 640 × 480`, `Microsoft Word document (.docx)`) and which command opens it. To check a download, run `hash` and drop the file
together with its `SHA256SUMS` (or paste the expected hash). To convert an
image (PNG, JPEG, GIF, WebP, BMP, ICO, ICNS, AVIF, TIFF, a Canon CR2's or CR3's preview, TGA, DDS, OpenEXR, QOI, PBM / PGM / PPM / PAM, SVG, and
Photoshop / OpenRaster / Krita for their merged image in;
PNG, JPEG, WebP, GIF, ICO, BMP, TIFF, TGA, QOI, PPM out, and an animation to
APNG, WebP or GIF with every frame: `convert webp --speed 2`), run
`convert`, or drop it first and pick `convert`. `frames` lists the
frames of an animated GIF, APNG or WebP, each as a PNG of the whole picture at
that moment (`--raw`: as stored), to view, save or extract; `convert -f 12`
converts just frame 12. `frames` (or `pages`) lists the pages of a TIFF, the previews in a CR3,
the sizes in an ICO / CUR / ICNS, the faces of a DDS cube map and the layers of an OpenEXR file the same way, and `-f` picks one of them too, or a
layer (`convert -f 2`, `convert -f "Layer 1"`). `animate` is the reverse: it
packs the images on the list into one GIF, WebP or APNG, in name order
(`animate webp -d 80`). `sheet` puts them on one image as labelled tiles, or the
frames, pages or layers of a single file (`sheet jpeg -c 6`), with a preview first. `pdf` puts them in a PDF, a page
each, JPEGs without recompressing them (`pdf a4 -m 10`; `-q 80` for a smaller file). `unpdf` takes the images out of a PDF, JPEGs as they are. `pdfpages` joins PDFs, and picks, reorders, turns or splits their pages
(`pdfpages 6-9,1-5`, `-s 1` for a file a page, `-r 90`). `crop` cuts an image, or
every frame of an animation, down to a box you drag on its preview (`crop 16:9` keeps the shape).
`video` plays a video file (MP4, QuickTime, WebM, Matroska) and says its codec, size, frame rate and length, and what sound and
subtitles it has. It saves the frame on show, the one at a time (`video -t 1:23.5`), or one every few seconds (`video jpeg -e 5`). It cuts an MP4 or .mov
(`video -f 0:05 -u 0:20`), drops its sound or its metadata (place, date, camera), or saves the sound as an .m4a, with nothing re-encoded. `audio` plays a sound file (WAV, AIFF, AU, FLAC, MP3, AAC / M4A, Ogg, Opus), says what each channel holds, and
writes it as WAV, FLAC, MP3 or AIFF: merged to mono (`audio mp3 -c mono`), a file a channel (`-c split`), or
without the empty channels (`-k active`). Run it first, as with `convert`, or use `open`.
`frames` (or `layers`) lists the layers of an OpenRaster or Photoshop file,
even a PSD saved without "Maximize compatibility". The viewer plays sound and video files (what the browser can decode), and in it an animated GIF / APNG / WebP plays,
with Pause and ◀ / ▶ under it to step through its frames. Commands with
settings take them as flags (`convert webp -q 80 -w 50%`, `convert jpeg -b black`, `zip photos -0`, `zip photos -e`, `lz4 -9`, `hash md5 sha1`), or type the
command and a space to pick them in a popup under the prompt. The usual names
work too: `sha256sum`, `md5sum`, `xxd`, `base32`, `unlzma`, `topng`. Settings and
the command history are kept in the browser for the next visit (`reset`
forgets them). A single file
is matched by its content first (a gzipped tar called `backup.dat` still
opens in `untar`), its name second. A made file that's text or a picture has a `[copy]` link, so a screenshot can be pasted, cropped and
copied back without saving it. A URL pasted at the prompt (`https://example.com/backup.tar.gz`) is
fetched and opened the same way, `gunzip <url>` hands it to that command, and
`open <url>` to the command that reads it. The page itself can't connect, so
the fetch runs in a network frame shown above the file list, which says where
it's connecting and how it's going. It only works for servers that let other
sites read their files (CORS). `help <command>` says what a command takes. `#unzip` in the
URL runs that command on load, with options if they follow
(`#convert?to=webp&q=80`); the address keeps up with the settings, so it can
be copied to share them.

## Layout

```
public/              deploy this folder as the web root
  index.html         shell page (terminal look)
  app.js             command prompt; loads an op's code the first time its command runs
  net/fetch.html     the network frame: fetches a URL typed at the prompt (the only part that can connect)
  style.css
  .htaccess          security headers for Apache
  core/              shared UI, file I/O and stream helpers (ui, files, net, clipboard, viewer, streams, transform, archive, grid, pack, products, options, store, about, wasm, player, stills, sound, decode-audio)
  lib/               shared processing libraries (fileinfo.js, sfx.js, zip.js, tar.js, ar.js, cpio.js, source.js, decompress.js, gzip.js, xz.js, lzma.js, zstd.js, lz4.js, lzip.js, lzop.js, compress.js, pbzx.js, bzip2.js, inflate.js, 7z.js, 7zcrypt.js, bcj2.js, cr3.js, iso.js, udf.js, squashfs.js, xar.js, cab.js, lzx.js, lha.js, rar.js, unrar.js, rarcrypt.js, ppmd.js, blake2sp.js, lzo.js, filters.js, brotli.js, zlib.js, base64.js, uu.js, hex.js, hash.js, textkind.js, crc32.js, zipcrypt.js, codepage.js, rpm.js, textenc.js, magic.js, image.js, imagefmt.js, tiff.js, ccitt.js, icns.js, dds.js, exr.js, piz.js, b44.js, dwa.js, half.js, psd.js, frames.js, animate.js, sheet.js, pdf.js, pdfread.js, pdfimages.js, pdfpages.js, crop.js, boxes.js, video.js, mp4.js, mkv.js, audio.js, pcm.js, flac.js, mp3.js; offload.js, tasks.js and worker.js run decoders in a Web Worker)
  vendor/<name>/     third-party libraries, unmodified, with LICENSE + VERSION (lame: MP3 writing)
  ops/registry.js    list of ops (id = command name), in help order
  ops/<id>/op.js     one folder per operation
test/
  run_tests.py       runs lib code and every op in headless Firefox, checks
                     lazy loading, and verifies written zips/tars/ar/.deb/cpio/checksum lists with Python, `unzip -t`, `tar -t`, `ar t`, `dpkg-deb`, `cpio -id` and `sha256sum -c`
```

To add a new operation, see [docs/ref/adding-an-op.md](docs/ref/adding-an-op.md).

## Docs

- `docs/todo/`: work in progress (`TODO.md` is the index)
- `docs/ref/`: long-term reference (adding an op, the command line, format notes)
- `docs/done/`: history

## Run locally

ES modules don't load from `file://`, so serve the folder:

```
python3 -m http.server -d public 8000
# open http://localhost:8000
```

## Deploy (GitHub Pages)

`.github/workflows/pages.yml` runs the tests on every push and pull request.
On a push to `main` it also publishes `public/` to GitHub Pages. One-time
setup: in the repo, go to Settings -> Pages and set Source to **GitHub
Actions**.

Pages can't set response headers, so `.htaccess` is ignored there. The CSP
and referrer policy are also `<meta>` tags in `index.html`. `frame-ancestors`
and `Permissions-Policy` only work as headers, so Pages doesn't get them.
A worker started from a URL wouldn't get the `<meta>` CSP either, so the
decoders' workers start from `blob:` URLs, which inherit it (see
`docs/ref/formats.md`, "Web Workers").

## Test

```
python3 test/run_tests.py            # everything, a few minutes
python3 test/run_tests.py viewer     # one area; also a command (crop), a group (archives), or several
python3 test/run_tests.py --list     # the areas (test/areas.json)
```

The files the tests read are made afresh for a full run. A run of some areas
keeps them in `~/.cache/zipmedia-tests` (about 180 MB) until the code or tools
that make them change; it's safe to delete.

Use a recent Pillow. 12.3 passes; 9.0.1 (Ubuntu 22.04's) gives 8 false failures in
the GIF, TIFF and PSD tests. A virtual environment with `pillow`, `brotli` and `lz4`
covers all the Python modules.

Needs `firefox`, `zip` and `unzip` (and `gzip`, `tar`, `xxd`, `hexdump`, `od`, binutils `ar`, `dpkg-deb` and coreutils `sha256sum` / `md5sum` for fixtures and extra checks; the ar and .deb checks are skipped without them). `xz` adds a few xz fixtures; `zstd` and `bzip2` make the zstd and bzip2 fixtures (those tests are skipped without them); libarchive (`libarchive13`, used through ctypes) and the 7-Zip command line (`7zz`, or p7zip's `7z`) make the 7z fixtures; `genisoimage` (or `mkisofs`) and `mkzftree` (zisofs-tools) make the ISO fixtures (a hand-built image is always tested); Pillow (`pip install pillow`) makes the image fixtures and checks the converted images (skipped without it); the Python `lz4` module (`pip install lz4`) makes the lz4 fixtures and checks the .lz4 files the browser writes (skipped without it); `lzip` adds lzip-made fixtures and checks the hand-built ones (those are always tested); `lzop` does the same for the lzop ones, which are built around `liblzo2` (through ctypes; stored blocks only without it); `mksquashfs` (squashfs-tools) makes the squashfs fixtures (skipped without it); the Python `brotli` module (`pip install brotli`) is needed for the brotli tests, which are also skipped (SKIP lines) when the browser has no native brotli. Snap Firefox works too. `unrar` checks the RAR fixtures again; without it they're still compared with what it gave before.

## Deploy

- **Apache:** copy `public/` into the document root. `.htaccess` sets a strict
  CSP (`connect-src 'none'`, so the page cannot send data anywhere). It needs
  `AllowOverride` and `mod_headers`. `net/fetch.html` gets its own CSP there
  (`connect-src https: http:`, `frame-ancestors 'self'`).
- **S3 + CloudFront:** upload `public/` to the bucket. Add the same headers as
  `.htaccess` through a CloudFront Response Headers Policy, with a second
  policy for `net/fetch.html` (the page's CSP would stop it fetching and being
  shown). `index.html` and `net/fetch.html` also have a `<meta>` CSP, so they
  are protected even without that policy.

## Browser support

| Feature | Chrome/Edge | Firefox | Safari |
|---|---|---|---|
| Create / open zip | yes | yes | 16.4+ |
| Choose where to save the zip | save dialog | download | download |
| Extract all into a folder | folder picker | one download per file | one download per file |
| All as a zip (any archive) | untested | yes | untested |
| gzip / gunzip | yes | yes | 16.4+ |
| tar / untar (.tar.gz) | yes | yes | 16.4+ |
| ar / unar (.a, .deb) | yes | yes | yes |
| cpio / uncpio (.cpio, .cpio.gz, initramfs, .rpm) | yes | yes | 16.4+ |
| base64 / unbase64 | yes | yes | yes |
| uuencode / uudecode | yes | yes | yes |
| hex / unhex | yes | yes | yes |
| encode / decode (base32, ascii85, quoted-printable, URL) | yes | yes | yes |
| hash (copy needs https or localhost) | yes | yes | yes |
| convert (images) | yes | yes | 16.4+ (no WebP output) |
| frames (GIF / APNG / WebP, TIFF pages, ICO / ICNS sizes, DDS faces, EXR / ORA / PSD layers) | untested | yes | untested |
| animate (images to GIF / WebP / APNG) | untested | yes | untested |
| sheet (contact sheet as an image) | untested | yes | untested |
| pdf (images to PDF) | untested | yes | untested |
| unpdf (images out of a PDF) | untested | yes | untested |
| pdfpages (join, split, reorder PDFs) | untested | yes | untested |
| crop | untested | yes | untested |
| audio | untested | yes | untested |
| video, and playing one in the viewer | untested | yes | untested |
| open / file | untested | yes | untested |
| pasting files and images, [copy] on made files | untested | yes (127 and later for [copy]) | untested |
| unxz / unzstd / bunzip2 / unlz4 / lz4 / unlzip / unlzop / uncompress | untested | yes | untested |
| un7z / uniso / unsquashfs / unxar / uncab / unlha / unrar | untested | yes | untested |
| brotli / unbrotli (the browser's own codec) | untested | yes | untested |
| zlib / unzlib | untested | yes | untested |

Only Firefox runs in CI; "untested" means no one has tried that browser yet.

## Limits of lib/tar.js

- Reads ustar, pax and GNU tars, plain or compressed with gzip, xz, zstd, bzip2, lz4, lzip, lzop or compress (.Z). Symlinks and hard links
  are listed but not extracted; device, fifo and sparse entries are skipped.
- A compressed tar can only be read from the start: viewing or saving one file
  decompresses everything before it.
- Written tars (pax, ustar or GNU: `tar -H`) have been checked with GNU tar,
  Python's tarfile and 7-Zip. Files over 8 GB use a pax size header (GNU:
  base-256) but haven't been tested with a real file.

## Limits of lib/tiff.js

- Reads the first image (page) of a TIFF or BigTIFF: uncompressed, LZW,
  Deflate, PackBits, JPEG, LZMA, zstd and CCITT fax (G3, G4, RLE); grey,
  RGB, palette, CMYK, alpha; 1-32 bits a sample, float too. Not read:
  JPEG 2000, WebP or JPEG XL inside a TIFF, CIELab, camera raw data (a DNG
  or CR2 gives its preview), and old-style JPEG unless it's one whole JPEG
  file (as a CR2's is). Other pages are dropped, and so is an
  ICC profile, without converting the colours.
- Writes 8-bit RGB or RGBA, LZW-compressed (read back by libtiff / Pillow).

## Limits of lib/pdfread.js and lib/pdfimages.js

- `unpdf` lists and saves the images in a PDF, encrypted ones too (with the password). Text and line drawings aren't images, and pages aren't drawn.
- JPEG 2000 and JBIG2 images are saved as they are, not decoded. CMYK, Lab and spot colours are made RGB, CMYK without its colour profile.
- The whole PDF is read into memory. Images in Type 3 fonts aren't listed.

## Limits of lib/pdfpages.js

- `pdfpages` copies pages as they're stored. Links, bookmarks, form fields and layers are kept for the pages that are kept.
- Left out: the tagging that screen readers use, page labels (i, ii, 1, …), attached files, scripts that belong to the whole document, XFA forms, and signatures
  (what they look like stays). A PDF/A file's copy isn't marked as PDF/A.
- The new file isn't encrypted, whatever the old one was.
- One turn for every page (`-r`). Files go in name order; the page numbers can put them in any other.
- The PDFs and what's made of them are in memory.

## Limits of lib/pdf.js

- Writes PDFs of images. No text layer (OCR), links,
  bookmarks or encryption.
- An animation gives its first frame, a layered file its merged image. SVG
  has to be converted to PNG first.
- An image that isn't a JPEG is stored at 8 bits a channel, losslessly, so a
  photo saved as PNG or WebP makes a big page: `-q` stores it as a JPEG.
- Every page is held in memory until the PDF is made.

## Limits of lib/audio.js, lib/pcm.js

- MP3, AAC, ALAC, Ogg and Opus are decoded by the browser, whole, in memory: up
  to about 95 minutes of CD-quality stereo, and only what that browser can decode. WAV, AIFF, AU and
  FLAC are read a piece at a time, whatever their size.
- WAV and AIFF are written up to 4 GB, FLAC up to 24 bits and 8 channels, MP3 up
  to 2 channels and 48000 Hz, at a constant bitrate.
- Mono is the plain average of the channels kept, the bass channel of a 5.1 file too.
- Text tags are kept (title, artist, album, date, genre, track, comment); other
  tags and cover pictures aren't.

## Limits of lib/psd.js

- Reads the merged (flattened) image of a PSD or PSB: raw or RLE; bitmap,
  grey, duotone (its grey only), indexed, RGB, CMYK (naively, no profile),
  Lab; 8 and 16 bits, 32-bit grey / RGB (linear, made sRGB). Layers (for
  `frames`): grey, RGB, CMYK, Lab, duotone; raw, RLE, ZIP and ZIP with
  prediction. They're read one at a time, never combined. Layer masks
  aren't applied, and a layer with no pixels of its own (an adjustment or
  fill layer) is listed but can't be saved.
- Refused, saying why: files saved without "Maximize compatibility" (their
  merged image is white), multichannel, a ZIP-compressed merged image.
- Tested with hand-built files (by the spec, read back by Pillow), and tried
  on 31 real ones, 8 and 16-bit RGB. No real CMYK, Lab, grey, 32-bit or PSB file
  has been tried.

## Limits of lib/frames.js (`frames`)

- Reads the frames of a GIF, an APNG and an animated WebP; a still PNG,
  GIF or WebP is one frame. The browser decodes each frame (split out as a
  one-frame file), and `lib/frames.js` combines them by the formats' rules:
  offsets, disposal (none / background / previous) and blending. A cleared
  area is transparent, as browsers show it, not the GIF's or WebP's
  background colour.
- Frames are drawn on a canvas, which keeps alpha premultiplied: a
  half-transparent pixel can move by a level or two. GIF frames (alpha on or
  off) come out exact.
- Delays are shown as stored. Browsers play a GIF delay of 0 or 10 ms as
  100 ms, and the listing says so.
- At most 10 000 frames, and a canvas within the `convert` limits. A file
  cut off part-way gives the frames before the cut, with a note.
- TIFF pages and ICO / CUR / ICNS images are listed each at its own size, never
  combined. A TIFF page `lib/tiff.js` can't decode (JPEG 2000, say) is
  listed with the reason, and left out of the contact sheet and "Extract
  all". Only the IFD chain: images in SubIFDs (a camera raw's full image)
  aren't pages.
- The faces of a DDS cube map, the layers of an array and the slices of a volume
  are listed at full size (`px.png` is the +X face). Mip levels are only counted.
- The layers, parts and lone channels of an OpenEXR file are listed as images. One in a
  compression `lib/exr.js` doesn't read is listed with the reason.
- Layers of an OpenRaster or Photoshop file: the stored merged image first,
  then each layer alone at its place on a clear canvas (`--raw`: its own
  size), groups as folders. Opacity, blend mode and hidden are listed, not
  applied. Krita's layers (its own tiled format) aren't read.

## Limits of lib/squashfs.js

- Reads squashfs 4 (2009 on) with any compressor: gzip, xz (BCJ filters too),
  lzma, lzo, lz4, zstd; stored metadata and data, fragments, holes in sparse
  files, symlinks (listed, not extracted), device / fifo / socket nodes
  (listed), hard links (each name is a copy). Not read: squashfs 1-3
  (big-endian, or before 2009: refused by name), xattrs, uid / gid.
- An AppImage (type 2) opens as the image inside it. Type 1 AppImages are
  ISO 9660 images (`uniso`).
- "Extract all" decodes on the page, keeping the last fragment block, so
  thousands of small files don't unpack the same block again; saving one
  file decodes it in a Web Worker.

## Limits of lib/xar.js (`unxar`)

- Reads xar version 1 (the only one): files stored as they are or packed with
  zlib, bzip2, xz or lzma. Each file's checksum is checked, and the table of
  contents' too. Signatures aren't checked, and extended attributes aren't read.
- Symlinks, hard links, devices and FIFOs are listed but not extracted.
- The files a .pkg installs are in its `Payload`, a cpio: save it, then open it
  with `uncpio`. A payload in any other form (an Apple Archive, say) isn't read.
- The table of contents can be 128 MB at most, unpacked.

## Limits of lib/cab.js (`uncab`)

- Reads stored, MSZIP and LZX cabs, and checks every block's checksum. Quantum (rare, 1990s)
  is listed but not extracted. Signatures aren't checked.
- The cabs of a set open together when they're all on the list. If some aren't, a file that's partly in one
  of those is listed but not extracted.
- Files share compressed streams, so viewing or saving one decodes what's before it.
- Not opened: a cab inside an .msi, and InstallShield's own .cab files, which
  are another format with the same name.

## Limits of lib/lha.js (`unlha`)

- Reads stored files (lh0, lz4), lh1 and lh4 to lh7, and checks each file's CRC. The rest are
  listed but not extracted: LArc's lzs and lz5, PMarc's pm0 to pm2, and the rare lh2, lh3, lhx and LHARK's lh7.
- Nothing in an archive says what its names are written in. They're taken as UTF-8, then Shift-JIS,
  then Latin, so an accented name from DOS can come out wrong.
- A file from a Mac may still have its 128-byte MacBinary header.
- Symbolic links are listed but not extracted.

## Limits of lib/rar.js (`unrar`)

- Reads versions 4 and 5: stored files and everything RAR 2.9 to 6 packs (PPMd and the
  filters too), and checks each file's CRC-32 or BLAKE2. Compression by RAR 1.5 and 2, and by RAR 7
  for windows over 4 GB, is listed but not extracted.
- Encrypted files, and encrypted lists of files (`rar -hp`), need the password. Version 4 can't tell a wrong
  password from damage. Files encrypted by RAR 1.5 or 2 are listed but not extracted.
- A set (`a.part1.rar`, `a.part2.rar`, …, or `a.rar`, `a.r00`, …) opens as one archive when all its parts are on the list.
  With one missing, a file that goes on in it can't be extracted. Nor can those packed after it, in a solid set.
- In a solid archive, viewing or saving one file decodes everything packed before it.
- Links are listed but not extracted.
- There's no `rar` command, and won't be: the format is proprietary.

## Limits of lib/sfx.js (self-extracting programs)

- Every command that opens an archive has an "All as a zip" button: one download with the folders, dates and permissions in it. Links and devices are left out.
  It holds the largest file and the whole zip in memory.
- `unzip`, `un7z`, `unrar`, `unlha` and `uncab` open the archive in a self-extracting Windows, DOS or Linux program. The program isn't run.
- Installers with a format of their own (NSIS, Inno Setup, InstallShield) aren't read, and neither are shell scripts with an archive at the end.

## Limits of lib/iso.js and lib/udf.js

- Reads ISO 9660 with Rock Ridge or Joliet names, files over 4 GB (several
  extents) and zisofs. The boot image of a bootable CD isn't listed.
- Reads UDF 1.02 to 2.60 (Windows install ISOs, DVDs, Blu-rays, CD-RWs), but not
  chained entries (strategy 4096, write-once optical discs) or named streams.
  Of an image with both, the UDF files are shown, unless the others have Rock Ridge.
- Films on DVD and Blu-ray are usually encrypted, and are saved as they are.

## Limits of lib/ar.js

- Reads GNU, BSD/macOS and plain ar archives (.a libraries, .deb packages).
  Symbol tables are skipped. Thin archives are rejected.
- ar has no folders: `ar` stores only file names, and refuses two files with
  the same name. It writes no symbol table (run `ranlib` for a linkable library).

## Limits of lib/cpio.js

- Reads newc (and newc+crc, checksum not checked), odc and old binary cpios,
  plain or compressed (gzip, xz, zstd, bzip2, lz4, lzip, lzop, compress, pbzx), and several archives end to end.
- An initramfs (an uncompressed microcode cpio, then the main one compressed
  with gzip, xz, lzma, zstd, bzip2, lz4 or lzop) is read in full. Only one
  compressed part is found: data after it is reported, not read.
- .rpm packages: the payload cpio is read; signatures aren't checked. Delta
  rpms and packages with files over 4 GB (rpm's stripped cpio) are refused.
- Symlinks, hard links (newc stores the data once), devices and FIFOs are
  listed but not extracted.
- `cpio` writes newc, 4 GB per file at most.

## Limits of lib/7z.js

- Methods: LZMA, LZMA2, PPMd, Deflate, BZip2, Copy and zstd, with the BCJ (x86, ARM,
  ARM64, PowerPC, RISC-V, SPARC, IA-64), BCJ2 (7-Zip's choice for some .exe / .dll files) and Delta filters.
  Brotli and LZ4 (from forks of 7-Zip) are listed but not extracted, and the status line says why.
- Split archives (.7z.001, .7z.002, …) need all their parts on the list. If the last one is missing, the message
  can only say that the file is cut off.
- Solid archives (the default) can only be read from the start of each
  block: viewing or saving one file decodes everything before it.
- PPMd is slow (about 5 MB/s for text), and one that asks for 2 GB of memory or more isn't read.
- Encrypted files, and encrypted lists of files (`7z -mhe`), need the password. The format
  can't tell a wrong password from damage. In a list opened without the password, an encrypted
  symbolic link shows no target.

## Limits of lib/bzip2.js

- Decode only. Several streams end to end (pbzip2) are read; zero padding
  after the end is ignored, other trailing data is an error.
- Blocks marked "randomised" (written only by bzip2 0.9.0 / 0.9.5, before
  2000) are refused.
- bzip2 doesn't store the uncompressed size, so `bunzip2` can't show it
  before decompressing.

## Limits of lib/compress.js (`uncompress`)

- Decode only. A .Z file has no size, checksum or end mark, so some damage, and a
  file cut off between two codes, can't be noticed.

## Limits of lib/lzop.js (`unlzop`)

- Decode only. A .lzo made from several files is decompressed into one, joined, as
  `lzop -dc` does; the file names inside are only shown.
- Only lzop's own files: raw LZO data has no header to go by.

## Limits of lib/image.js (`convert`)

- The browser does the decoding, so what it reads depends on the browser
  (AVIF: recent ones; HEIC, TIFF, JPEG XL: not Firefox or Chrome). PNG, JPEG
  and WebP are written by the browser. `lib/imagefmt.js` reads TGA, QOI and
  PNM and writes GIF (256 colours a frame), BMP (24-bit), TGA (32-bit,
  uncompressed), QOI and PPM (P6);
  `lib/image.js` makes ICOs (PNG inside: 16, 32, 48 and 256 px, as far as
  the image is big enough; padded to a square). A
  browser that can't write the picked format (Safari: WebP) is told so
  rather than given a PNG with the wrong name.
- As APNG (8-bit RGBA), WebP or GIF every frame of a GIF / PNG / WebP is kept, or a
  range (`-f 2-4`; `lib/animate.js`); as any other format one frame: the first, or the one `-f`
  picks (`-f 3`, `-f last`), drawn with the frames before it the way a
  browser plays them (`lib/frames.js`). An animated AVIF or SVG gives only
  its first. One size of an ICO (the browser's pick, or the one `-f` picks)
  or ICNS (the largest that isn't JPEG 2000, or `-f`'s), the first image of a DDS (or `-f`'s), the main layer of an OpenEXR file (or `-f`'s),
the first page of a TIFF (or `-f`'s), the merged image of a layered file (or
  the layer `-f` picks by number or name, alone on the canvas), the first image of a multi-image PNM.
- EXIF rotation is applied; then EXIF (and GPS), XMP, ICC profiles and text
  chunks are dropped, colours are converted to sRGB and 16-bit images become
  8-bit. The op lists what a file will lose before converting it.
- GIF: an image of 256 colours or fewer keeps them exactly; one with more
  gets a 256-colour median-cut palette with Floyd-Steinberg dithering.
  `-c <2-256>` sets fewer colours, and `--no-dither` maps each pixel to the
  nearest one instead. Transparency is on or off (a pixel under half alpha
  is clear). In an animation that's per frame: a frame that doesn't fit uses a
  palette shared by all of those. Delays are in steps of 10 ms.
- Transparency becomes white in JPEG, BMP and PPM. JPEG / WebP quality is
  90 unless set (`-q`). Resizing (`-w` / `-h`) shrinks by halves, then a
  last high-quality `drawImage` step; it goes through the canvas, so a
  resized image is never pixel-exact.
  Between TGA / DDS / EXR / QOI / PNM in and GIF / BMP / TGA / QOI / PPM out there's no canvas,
  so every pixel is kept exactly; anything else goes through the canvas,
  which loses the colour of fully transparent pixels.
- A DDS is read by `lib/dds.js`: BC1 to BC7 (DXT, ATI1 / ATI2), uncompressed and
  float. Floats become sRGB, clipped to 0-1, so anything brighter is white.
- An OpenEXR file is read by `lib/exr.js`: uncompressed, RLE, ZIP, PXR24, PIZ, B44 or DWA, in rows or tiles,
  shown as a float DDS is. HTJ2K isn't read, nor is deep data.
- A TGA has no magic number: one is recognised by its TGA 2.0 footer or a
  `.tga` name. A 32-bit TGA whose alpha is all zero is taken as opaque.
- At most 32767 pixels a side and 16384² pixels in all (Chrome's canvas
  limit). A cut-off or damaged image converts to whatever the browser could
  decode of it, as when it's shown.

## Limits of lib/zip.js

- Methods: store and deflate; reading also takes Deflate64, bzip2, LZMA,
  zstd and xz entries. Other methods (PPMd, implode) are reported as
  unsupported.
- Encrypted entries (ZipCrypto and WinZip AES-128 / 192 / 256) are read
  with the password typed into the unzip panel. It isn't an option, so it
  never goes into the URL, the saved settings or the history. PKWARE's
  strong encryption isn't read.
- `zip -e` (the Encrypt box) writes AES-256 entries; the password is typed twice into the panel. File names, sizes
  and dates stay readable. 7-Zip and WinZip open such a zip; Windows' own zip folders and Info-ZIP's `unzip` don't.
  The older ZipCrypto, which they do open, is weak and isn't written.
- Split zips (`.z01`, `.z02`, …, `.zip`) are read, with all their parts on the list, but not written.
- ZIP64 is supported for reading and writing. Zips with more than 65535
  entries are tested. Single files over 4 GB follow the spec but haven't been
  tested yet.
- File names that aren't UTF-8 are read as CP437, CP850 or Windows-1252,
  whichever gives the fewest odd characters. If they come out garbled, pick
  the code page: `unzip -O shift-jis`, `-O cp866` (`help unzip` lists them).
  A password that isn't ASCII is tried in that page too, and if it's wrong the error points to `-O`.
  Greek, Turkish, Hebrew, Arabic and Thai pages aren't there.
- A created zip is built as a Blob before it is saved. Chrome spills large
  Blobs to disk; other browsers may run out of memory on archives of several GB.
