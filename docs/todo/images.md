# Image conversion: plan

Status (2026-12-29): **phases 1, 2 and 3 done, and GIF writing and TIFF from phase
4**: `convert` turns one image (PNG, JPEG, GIF, WebP, BMP, ICO, AVIF, TIFF, TGA,
QOI, PNM, SVG / SVGZ) into PNG, JPEG, WebP, GIF, ICO, BMP, TIFF, TGA, QOI or PPM,
in the browser, with nothing uploaded, with a background colour (`-b`) if
wanted
([../done/2026-11-20-image-convert.md](../done/2026-11-20-image-convert.md),
[../done/2026-11-20-image-formats.md](../done/2026-11-20-image-formats.md),
[../done/2026-11-23-svg-and-background.md](../done/2026-11-23-svg-and-background.md),
[../done/2026-11-24-gif-writing.md](../done/2026-11-24-gif-writing.md);
how it works: [../ref/formats.md](../ref/formats.md), "Images"). The later
phases below are open, but **phase 7, frames, layers and contact
sheets**, is done: a thumbnail grid in every archive listing
([../done/2026-12-26-contact-sheet.md](../done/2026-12-26-contact-sheet.md)),
OpenRaster / Krita merged images in `convert`
([../done/2026-12-27-ora-kra.md](../done/2026-12-27-ora-kra.md)), and the
Photoshop merged image in `convert`
([../done/2026-12-27-psd.md](../done/2026-12-27-psd.md)), then `frames`:
animated GIF / APNG / WebP, TIFF pages, ICO sizes, OpenRaster and Photoshop
layers. `convert` keeps every frame of an animation as APNG
([../done/2026-12-29-apng.md](../done/2026-12-29-apng.md)), WebP
([../done/2026-12-29-animated-webp.md](../done/2026-12-29-animated-webp.md)) or GIF
([../done/2026-12-29-animated-gif.md](../done/2026-12-29-animated-gif.md)), and
`animate` makes one from separate images
([../done/2026-12-29-animate.md](../done/2026-12-29-animate.md)).
`sheet` saves a contact sheet
([../done/2026-12-29-sheet.md](../done/2026-12-29-sheet.md)).

The rule it relies on was relaxed for it: images (SVG included) may be
decoded through `<img>` from a `blob:` URL or with `createImageBitmap`, never
shown as a live document. See [../ref/formats.md](../ref/formats.md),
"Untrusted content".

## Checked already

Probed in headless Firefox 159 (Linux), on the page and in a module worker
started from a `blob:` URL (the same way `lib/offload.js` starts workers):

| | Decode (`createImageBitmap`) | Encode (`OffscreenCanvas.convertToBlob`) |
|---|---|---|
| PNG, JPEG, WebP | yes (probed) | yes, on the page and in a worker |
| BMP | yes (24-bit, tested) | yes (24-bit: 9270 bytes for 64×48); we write our own anyway |
| GIF, APNG, animated WebP | yes, first frame only (tested) | GIF: **no**, silently returns a PNG (we write our own) |
| ICO | yes: the largest size (48 of 16/32/48, tested) | not probed |
| AVIF | expected (not probed) | **no**: silently returns a PNG |
| JPEG XL | expected no | no (silently PNG) |
| HEIC, TIFF | expected no (Safari decodes them); TIFF is ours now (`lib/tiff.js`) | not probed; expect no (TIFF: ours) |

"Expected" is what browsers are known to do, not something checked here:
probe it before relying on it.

- `convertToBlob` never fails for an unsupported type: it returns
  `image/png`. Always compare the result's `type` with what was asked for.
- Canvases of 16384², 32767×1000 and 20000² all encoded in Firefox. Chrome and
  Safari are said to limit the area more (check), so check the size first and
  fail with a clear message.
- Firefox: `imageOrientation: 'from-image'` applies EXIF orientation 6
  (tested); a 16-bit PNG comes out within 0.5 of value / 257; a cut-off or
  corrupt image decodes partially instead of failing.
- SVG: `<img>` + `img.decode()` + `drawImage` on the page works in Firefox
  (tested); an SVG with no width / height / viewBox draws as nothing unless
  given a size, so the root tag is rewritten to the output size.
- Not checked yet: Chrome and Safari (Safari can't encode WebP: `convert`
  says so; Chrome may taint the canvas for an SVG with `<foreignObject>`),
  AVIF input (no fixture).
- Test fixtures: Pillow 9.0 is installed with webp, webp_anim, jpg, zlib and
  libtiff. ImageMagick, cwebp and exiftool are not.

## Phase 1: PNG / JPEG / WebP / BMP (done)

Built as planned below, with these differences: BMP is written by us in
every browser; the output format is kept from one file to the next (a file
already in the picked format goes to JPEG if it's a PNG, else PNG); `convert`
only takes images while it's running. The original plan:


- **`lib/image.js`** (no DOM; works in a worker): `convertImage(blob,
  { type, quality, background })` returns a Blob. Steps: `createImageBitmap(blob)`,
  then an `OffscreenCanvas` of the same size (filled with `background` first
  for JPEG / BMP, which have no alpha), then `convertToBlob`. Also
  `imageInfo(blob)` for `inspect` (format from `lib/magic.js` `sniffType`,
  width × height).
- **In a worker:** add an `image` task to `lib/tasks.js` that returns
  `(await convertImage(blob, args)).stream()`. `offload` takes streams, so it
  needs no change. Decoding and encoding a 50-megapixel photo takes long
  enough to freeze the page.
- **Op:** `transformOp` with a `choice` select for the output format (PNG,
  JPEG, WebP, BMP), as `encode` / `decode` use it. `inspect` reports the format,
  size and what will be lost. `outName` swaps the extension. The registry
  entry gets a new group (`image`?) and `accept` / `sniff` for image types.
  Images dropped while another op is running must still route as now (an
  image currently goes to `zip`): decide whether `convert` claims them by
  default or only while it's running (probably only while running, like `hash`).
- **What to say next to the file** (honest output):
  - Transparency to JPEG / BMP: filled with white (say so; only if the image
    has any transparent pixel, which costs one `getImageData` pass, or just
    whenever the source format can hold alpha).
  - Animation (GIF, animated WebP / PNG): only the first frame is kept
    (since phase 7, APNG and WebP keep them all).
  - Metadata dropped: EXIF (including GPS), ICC profile and text chunks are
    gone. Say so; it's a privacy plus. EXIF orientation is applied first.
  - 16-bit PNG comes out 8-bit, and colours are converted to sRGB.
  - The browser can't write that format (the PNG fallback): refuse with
    "this browser can't write WebP" rather than save a mislabelled file.
- **Quality:** fixed default (0.9 for JPEG and WebP) until the command
  line has arguments. Whether WebP at quality 1 is lossless differs by
  browser (check before promising it) (`convert -q 80`, [commands.md](commands.md)).
- **Tests** (`test/run_tests.py` + `test/zip-test.js`): Pillow makes fixtures
  in each format (opaque, with alpha, an EXIF-rotated JPEG, an animated GIF,
  16-bit PNG). Check the output with Pillow: format, size, pixels close to the
  source (JPEG / WebP within a tolerance), rotation applied, alpha filled,
  no EXIF left. Also the fallback check (ask for AVIF, expect the refusal),
  and that it ran in a worker (`offloadStats`).

## Later phases

1. ~~**Resize**~~: done, as `convert -w` / `-h` (pixels or %, both = fit
   inside), with `-q` for JPEG / WebP quality
   ([../done/2026-11-21-command-options.md](../done/2026-11-21-command-options.md)).
   ~~A background colour~~: done, `convert -b <colour>`
   ([../done/2026-11-23-svg-and-background.md](../done/2026-11-23-svg-and-background.md)).
   Crop is a command of its own ("`crop` op", below).
2. ~~**Our own writers in pure JS**: ICO, QOI, PPM / PGM, TGA, and readers.~~
   Done: `lib/imagefmt.js`. Left: PGM / PAM output (grey, 16-bit), RLE TGA
   output, ICO with BMP entries for Windows XP, .cur hotspots.
3. ~~**SVG to PNG**~~: done, to every output format, drawn at the output
   size (`-w` / `-h`), .svgz too
   ([../done/2026-11-23-svg-and-background.md](../done/2026-11-23-svg-and-background.md)).
   Left: SVGZ preview in the viewer; trying Chrome / Safari.
4. ~~**GIF writing**~~: done, one frame, exact up to 256 colours, else median
   cut + Floyd-Steinberg
   ([../done/2026-11-24-gif-writing.md](../done/2026-11-24-gif-writing.md)).
   Options: `-c <2-256>` colours and `--no-dither`
   ([../done/2026-12-26-gif-options.md](../done/2026-12-26-gif-options.md)).
   Animated GIF out came with phase 7. Left: interlaced output.
   ~~**TIFF reading**~~: done, and TIFF writing (LZW)
   ([../done/2026-12-26-tiff.md](../done/2026-12-26-tiff.md)); its other
   pages through `frames` and `convert -f` (phase 7). Left: ICC
   profiles applied, CIELab, JPEG-in-TIFF with CMYK, TIFF output options
   (Deflate, 16-bit, grey, CMYK).
5. **AVIF / JPEG XL / HEIC:** would need WebAssembly codecs of ~1 MB+ each
   (Tier 3 in [new-ops.md](new-ops.md)). Skip unless asked. HEIC also has
   patent / licence questions.
6. ~~**Image preview in the viewer**~~: done
   ([../done/2026-11-20-image-preview.md](../done/2026-11-20-image-preview.md)).
   SVG preview works through `<img>` already, which phase 3 (SVG to PNG) can build on.

## `crop` op (done)

Asked for 2026-12-29 and built: [../done/2026-12-29-crop.md](../done/2026-12-29-crop.md).
The shape is typed as `crop 16:9`; the format is the file's own unless `-t` says
another; the box can be typed too (`-a 800x600+10+20`), and the arrow keys move it.
Left: picking a frame, page or layer; SVG; several images with one box.

## Phase 7: frames, layers and contact sheets (done)

Planned 2026-12-26. Then, `convert` kept the first frame of an animated GIF /
APNG / WebP (`imageInfo` already spots the animation: APNG `acTL`, a second
GIF image, the WebP VP8X flag), and `file` names a PSD
(`lib/fileinfo.js`, `8BPS`) that nothing reads. The idea: **a file with
several pictures in it is an archive of them**. It gets listed, viewed,
saved and extracted through `core/archive.js` like any other archive.
Animations are built back up the way `zip` / `tar` pack through
`core/pack.js`. Nothing below is built or probed yet unless it says so.

### One reader interface

**Built for GIF / APNG / WebP** ([../done/2026-12-27-frames.md](../done/2026-12-27-frames.md)),
not quite as below. `readFrames(blob)` gives `{ format, label, width, height,
loop, frames, notes }`, where each frame is `{ x, y, w, h, delay, dispose,
blend, data }` and `data` is the one-frame file. `framePngs(anim, { raw })`
gives PNGs: `png(i)` for one, `all()` for every frame in one pass. There's no
`decode()` per item, and no `{ trim }`: `raw` gives each frame's own
rectangle. It runs on the page, not in a worker. The GIF / APNG / WebP notes
below are what was built, and so are TIFF pages and ICO / CUR
([../done/2026-12-28-pages-icons.md](../done/2026-12-28-pages-icons.md)):
`kind` is 'pages' or 'icons', each item its own size, never combined. So are
ORA and PSD layers ([../done/2026-12-28-layers.md](../done/2026-12-28-layers.md)):
`kind` is 'layers'. So is .icns
([../done/2026-12-30-icns.md](../done/2026-12-30-icns.md)). A Canon .cr3's previews
are 'pages' ([../done/2027-01-01-cr3.md](../done/2027-01-01-cr3.md)). A DDS texture's faces, layers
or slices are `kind` 'images' ([../done/2026-12-30-dds.md](../done/2026-12-30-dds.md)), and so are an OpenEXR file's layers
([../done/2027-01-01-exr.md](../done/2027-01-01-exr.md), PIZ in [../done/2027-01-01-exr-piz.md](../done/2027-01-01-exr-piz.md),
PXR24 in [../done/2027-01-01-exr-pxr24.md](../done/2027-01-01-exr-pxr24.md),
B44 in [../done/2027-01-01-exr-b44.md](../done/2027-01-01-exr-b44.md),
DWA in [../done/2027-01-01-exr-dwa.md](../done/2027-01-01-exr-dwa.md)). The rest of the list
(multi-image PNM, KRA layers, XCF) is still to do.

`lib/frames.js` (name open), loaded only when needed:
`readFrames(blob) -> { kind: 'animation' | 'layers' | 'pages', width,
height, loop?, items }`, where each item is `{ name, w, h, x, y, delay?,
opacity?, blend?, hidden?, decode() }`. `decode()` gives full-canvas
RGBA rows, or an ImageBitmap; `{ trim: true }` gives just the item's
own rectangle. It's an async iterator, so frames are combined and handed
on one at a time. Users of it: `convert -f`, the `frames` op (an
`archiveOp` reader whose entries are these items, each entry's data a PNG
made on demand), the viewer's frame stepper, and the contact sheet.
Formats, each its own small module:

- **GIF, all frames:** split the file into one-frame GIFs (the header and
  the global palette, or the frame's local one, its graphic control
  extension with the transparent index, its image descriptor set to 0,0 with
  the logical screen the frame's own size, then the frame's LZW data as it
  is). The browser decodes each with `createImageBitmap`, so no LZW decoder
  is needed. We combine them ourselves on a canvas or in RGBA: offset, and
  disposal 0/1 (leave), 2 (clear the rectangle to transparent), 3 (put
  back what was there before). Delay is in 1/100 s; browsers play 0 or 1
  as 10 (100 ms): show and keep the stored value, and say so.
- **APNG:** per `fcTL`, a standalone PNG: IHDR with the frame's width and
  height, the other chunks before IDAT (PLTE, tRNS, …) copied, then the
  frame's `fdAT` chunks renamed `IDAT` **with the 4-byte sequence number
  taken off and the CRC recomputed** (`lib/crc32.js`; libpng rejects a bad
  CRC on a critical chunk). Frame 0 is the IDAT itself when an `fcTL`
  comes before it. Combine with `dispose_op` (none / background /
  previous) and `blend_op` (source / over). The default image when it's
  not part of the animation (no `fcTL` before IDAT) is skipped as a frame.
- **Animated WebP:** each `ANMF` (offset ×2, w − 1, h − 1, 24-bit duration
  in ms, blend and dispose bits) holds `VP8L`, or `VP8` with an optional
  `ALPH` first. Wrap each as a standalone RIFF WEBP (`VP8L` alone; `VP8` +
  `ALPH` needs a `VP8X` header with the alpha flag) for `createImageBitmap`.
  `ANIM` gives the loop count and background colour (browsers ignore the
  background; so do we, transparent).
- **`ImageDecoder` (WebCodecs):** where the browser has it, it gives every
  frame of GIF / APNG / WebP already combined, so it could replace all
  three. Probe Firefox 159 (on the page and in a worker) before relying on
  it. The demuxers above still work everywhere and in Node tests.
- ~~**TIFF pages:**~~ done: `tiffPages` lists the IFD chain, `readTiff`
  takes a page index, each page its own size. SubIFDs aren't followed.
- ~~**ICO**~~ / CUR: done, every image as an item (a BMP one wrapped in an
  ICO of its own), and **.icns** (`lib/icns.js`; its JPEG 2000 images are
  refused). Left: **multi-image PNM**.
- **OpenRaster (.ora):** a zip (`mimetype` first, `image/openraster`)
  with `stack.xml` (layer names, x / y, opacity, `visibility`,
  `composite-op`, nested `<stack>` = groups), the layer PNGs and
  `mergedimage.png` (required since ORA 0.0.5). Read with `lib/zip.js`; the
  merged image is what `convert` takes (done), and `frames` lists the layers
  (done: [../done/2026-12-28-layers.md](../done/2026-12-28-layers.md)).
- **Krita (.kra):** also a zip with `mergedimage.png` (and
  `preview.png`); `convert` takes the merged image (done). Its layers are in Krita's own tiled
  format (`maindoc.xml` + `layers/*`): layers later, if anyone asks.
- **PSD / PSB:** the image data section at the end is the flattened image
  (raw or PackBits RLE, planar, 8/16/32-bit, RGB / grey / CMYK / indexed /
  bitmap). It's real only when the file was saved with "maximize
  compatibility" (Photoshop's default); without it the flattened image may
  be blank or white. Done: `lib/psd.js` reads it for `convert`, and refuses
  a file whose version info says it isn't real
  ([../done/2026-12-27-psd.md](../done/2026-12-27-psd.md)); still to check
  against files from real Photoshop. Layers: done as planned
  ([../done/2026-12-28-layers.md](../done/2026-12-28-layers.md)): the
  layer records, channels raw / RLE / ZIP / ZIP with prediction, groups from
  `lsct`, PSB lengths, `luni` names; never combined. Text and smart objects
  give their raster; a layer without pixels (adjustment, fill) is listed as
  `special`. Left: **layer masks** are noted ("mask not applied"), not
  applied or saved: apply, or save each as its own grey PNG (decide).
- **GIMP (.xcf):** no flattened image is stored, so `convert` would have
  to combine the layers ourselves. Layers out (tiles, RLE or zlib) are easy;
  combining Normal mode is easy, the other modes a long list. Lowest
  priority; maybe never.

Memory: 200 frames of 1000 × 1000 are 800 MB of RGBA. Never hold every
frame: decode, combine, hand on, drop. Combining needs the one canvas, plus
a saved copy for "restore previous" disposal. Keep the existing size limits
(32767 a side, 16384² pixels) per frame, and cap the frame count (10 000?)
with a clear message.

### `frames` op (unpacking; aliases `layers`, `pages`; name open)

**Built for animations**, with `frames` as the name; then for TIFF pages
and ICO / CUR images, with the `pages` alias (columns Size, Stored, Note;
names `page-01.png`, `32x32.png`, `32x32-8bit.png` when sizes repeat), then
for ORA / PSD layers, with the `layers` alias. Differences from the plan below: the columns are Stored (the
frame's rectangle in the file, "32 × 22 at 8,4") and Delay. Size isn't shown,
since the PNG is made on demand. Only `--raw` is there (no `--trim`). The
status line is "GIF, 5 frames · 64 × 48 · 0.4 s · loops forever".

An `archiveOp`. Its entries are the items as PNG files. Groups are folders
(entries are paths already), so Extract all writes the group structure:

```
> frames
  dance.gif   48 frames · 320 × 240 · 4.8 s · loops forever

  Path              Size     Delay
  frame-01.png      18 KB    100 ms   [view] [save]
  …

  poster.psd   12 layers · 2480 × 3508

  Path                    Size     Opacity  Mode
  merged.png              1.2 MB                       [view] [save]
  Background.png          800 KB   100%     normal     [view] [save]
  Text/Title.png          40 KB    100%     normal     [view] [save]
  Text/Subtitle.png       22 KB     80%     multiply   hidden  [view] [save]
```

- `archiveOp` needs optional extra `columns` (delay, opacity, blend,
  hidden). "Size" is unknown until a PNG is made: show the w × h there
  instead, or make the PNG lazily.
- The merged / flattened image is the first entry (layered files) and the
  one the viewer opens first.
- Default: full canvas with transparency around (so layers stack back in
  place). `--trim`: each item's own rectangle (and the default for TIFF
  pages, ICO sizes). `--raw`: GIF / APNG / WebP frames as stored, not
  combined.
- Names: `frame-01.png` padded to the count; layers by their names,
  made safe (`safePath`) and unique (`Title (2).png`).

### `convert` with frames

**`-f` built** for GIF / APNG / WebP, with a number or `last` (ranges with
animated output, layers by number or name since): [../done/2026-12-27-convert-frame.md](../done/2026-12-27-convert-frame.md).
The line says "GIF, 64 × 48 (alpha, 5 frames). As PNG: only the first of 5
frames is kept (-f picks another)", or "only frame 3 of 5 is kept".

The line next to the file says what happens to them:

```
dance.gif → dance.webp   48 frames kept · 4.8 s
dance.gif → dance.jpg    first frame only (-f 12 for another)
poster.psd → poster.png  merged image · 12 layers not kept
```

- `-f <n>`: one frame / page / layer; `-f last`; `-f 10-20` keeps a
  range of an animation; for PSD / ORA a layer name too. In the URL as
  `f=` like the other options.
- `--still` wasn't needed: `-f 1` gives a still.
- `--speed <x>`, `--loop <n>` (0 = forever): built. `--delay <ms>` isn't.
- `-w` / `-h` / `-b` apply to every frame; `-c` is the most
  colours in each GIF frame.
- Animated output, once the reader exists:
  - **APNG:** done ([../done/2026-12-29-apng.md](../done/2026-12-29-apng.md)),
    as the format `apng`; `--speed`, `--loop` and `-f 2-4` with it. Left: a
    palette when there are few colours. `acTL`, then per frame `fcTL` + IDAT / `fdAT` (sequence
    numbers), the data from native `CompressionStream('deflate')` (zlib
    framing, which is what IDAT holds) over filtered rows (filter type
    per row: try None / Sub / Up / Paeth, or just Paeth).
  - **Animated WebP:** done ([../done/2026-12-29-animated-webp.md](../done/2026-12-29-animated-webp.md)).
    Each frame through `convertToBlob('image/webp')`
    (browser lossy or lossless per `-q`), its `VP8` / `VP8L` (+ `ALPH`)
    taken out of the RIFF and wrapped in `ANMF`, with `VP8X` + `ANIM` in
    front. Not Safari (can't encode WebP; `convert` already says so).
  - **Animated GIF:** done ([../done/2026-12-29-animated-gif.md](../done/2026-12-29-animated-gif.md)).
    One palette if it holds every frame's colours, else a frame's own if
    that's exact, else one median-cut palette they share. Left: a reduced
    palette per scene, for a long animation whose colours change a lot.
  - A still output format (JPEG, PNG, BMP, …) keeps `-f`'s frame, default
    the first, as now. PNG out stays one frame (decided: most tools that aren't browsers show only frame 1 of an APNG, which is
    a reason to keep plain PNG the default and make APNG `apng`).
- `inspect` / `imageNotes` grow: frame count, duration, loop count; layer
  count; "merged image only" for PSD / ORA / KRA.

### `animate` op (the reverse)

**Built** ([../done/2026-12-29-animate.md](../done/2026-12-29-animate.md)): images
on the list, not in an archive; centred on a canvas that holds them all. The plan was:

A `pack.js` op: drop images (or an archive's images: decide), ordered by
name, out comes one GIF / APNG / WebP. Takes `--delay` (default 100 ms),
`--loop`, and `convert`'s `-w` / `-h` / `-b` / `-c` / `-q`. Images of
different sizes: centre on the first one's canvas, or on the largest
(decide). `frames` then `animate` is a round trip: unpack, edit the frames
elsewhere, pack them back.

### Viewer

- ~~An animated file: one row under the image, pause / step back / step
  forward, "frame 12 / 48", with frames taken from the reader rather than
  the `<img>`~~: done
  ([../done/2026-12-27-frame-stepper.md](../done/2026-12-27-frame-stepper.md)).
- ~~Layered: shows the merged image; clicking a layer row (or tile) shows
  that layer on the checkerboard~~: that's what `frames` does, since each
  layer is an entry (`merged.png` first).

### Contact sheet (grid view), for every archive

**Done** (step 1), as planned below with these differences: images are picked
by name only (no `peek`); the grid has no non-image tiles (they're only in
List); thumbnails are always PNG blobs at 256 px, scaled by CSS for the tile
size; labels are file names only (frame and layer labels come with step 4).
See [../done/2026-12-26-contact-sheet.md](../done/2026-12-26-contact-sheet.md).
The plan as written:

A thumbnail grid that any `archiveOp` gets for free, when the entries are
images: `frames`, and also `unzip` / `untar` / `un7z` / `uniso` /
`unsquashfs` of a folder of photos. It's useful before any of the frame
work exists, so **build it first**.

```
  dance.gif   48 frames · 320 × 240 · 4.8 s              [List] [Grid]

  ┌──────┐ ┌──────┐ ┌──────┐ ┌──────┐ ┌──────┐ ┌──────┐
  │      │ │      │ │      │ │      │ │      │ │      │
  └──────┘ └──────┘ └──────┘ └──────┘ └──────┘ └──────┘
   01 100ms  02 100ms  03 100ms  04 100ms  05 100ms  06 100ms
```

- A List / Grid toggle in the listing's row, shown only when some entries
  are images (by name, then `previewType` on the first bytes via `peek`).
  Grid is the default when most entries are images (`frames` always).
  Mixed archives: the grid shows only the images, and List stays the default.
- Click a tile: open it in the viewer below, as clicking "view" does now.
  Save / Extract all unchanged.
- Labels under each tile: frame number and delay; layer name, opacity, a
  hidden mark; a photo's file name (cut short in the middle).
- Thumbnails are made lazily: an `IntersectionObserver` on the tiles, a
  few at a time (2 to 4 in flight), in the `image` worker task, decoded
  straight to tile size (`createImageBitmap` `resizeWidth` /
  `resizeHeight` / `resizeQuality`, falling back to our `scaled`). Give
  the page back a small blob (a JPEG, or a PNG for alpha) or an ImageBitmap
  for a `bitmaprenderer` canvas (decide). Cached per open file, dropped
  (URLs revoked) when the next file opens. Each open bumps a counter, as the
  viewer does, so a slow thumbnail can't land in a newer listing. Formats
  the browser can't decode (TGA, QOI, PNM, TIFF, SVG) go through the
  readers we have; SVG is drawn on the page, so SVG thumbnails cost more:
  cap them.
- An entry that's an archive or not an image is a plain tile with its
  name and size; one that fails to decode gets a broken-image tile, and the
  listing goes on.
- Big entries: skip thumbnails over the viewer's limits (64 MB, 100
  megapixels by the header) and show the size instead. Entries from a
  `.tar.gz` (only readable from the start, `each()`) would need one pass
  over the whole archive to make every thumbnail: do it only when the grid is
  shown, and say "making thumbnails" with progress.
- Tile size: small / medium / large (about 8 / 5 / 3 across at the usual
  width), a setting kept like the others. Transparent images on the
  checkerboard. Keyboard: arrow keys move between tiles, Enter views.

**As a saved image**: built as `sheet`
([../done/2026-12-29-sheet.md](../done/2026-12-29-sheet.md)), which also does what
`frames --sheet` was for; columns are `-c`, `-n` is the name; archives aren't
read. The plan was: one PNG / JPEG of the grid with labels, for
sharing frames or a proof sheet of photos.

```
> frames --sheet            # the open file's frames as one image
> sheet -n 8 -w 160         # drop images or an archive: one sheet out
```

`-n` columns, `-w` tile width (height by aspect), `-b` background,
`--no-labels`, `-q` / format as `convert` (the writers we have). Labels
drawn with canvas `fillText` (check that an `OffscreenCanvas` in a worker
has a usable font in Firefox and Chrome; else draw on the page). Past the
16384² canvas limit, split into `sheet-1.png`, `sheet-2.png`, …. It's a
`pack.js` op, the same shape as `animate`.

### Order

1. ~~Grid view in `archiveOp` with lazy thumbnails~~: done
   ([../done/2026-12-26-contact-sheet.md](../done/2026-12-26-contact-sheet.md)).
2. ~~ORA / KRA merged image in `convert`~~: done
   ([../done/2026-12-27-ora-kra.md](../done/2026-12-27-ora-kra.md)).
3. ~~PSD flattened image in `convert`~~: done
   ([../done/2026-12-27-psd.md](../done/2026-12-27-psd.md)). PSD layers
   move to step 4, with `frames`.
4. The frame reader for GIF / APNG / WebP, `frames` and labels in the grid:
   done ([../done/2026-12-27-frames.md](../done/2026-12-27-frames.md)).
   `convert -f` (a number or `last`) is done too
   ([../done/2026-12-27-convert-frame.md](../done/2026-12-27-convert-frame.md)).
   So is the viewer's stepper
   ([../done/2026-12-27-frame-stepper.md](../done/2026-12-27-frame-stepper.md)).
   TIFF pages and ICO sizes too
   ([../done/2026-12-28-pages-icons.md](../done/2026-12-28-pages-icons.md)).
   PSD and ORA layers too
   ([../done/2026-12-28-layers.md](../done/2026-12-28-layers.md)).
   So are `open` / `file` offering `frames`, and `convert -f` with a layer
   ([../done/2026-12-28-open-frames.md](../done/2026-12-28-open-frames.md)).
   Step 4 is done.
5. Animated output: ~~APNG, `--speed` / `--loop`, `-f` ranges~~ (done:
   [../done/2026-12-29-apng.md](../done/2026-12-29-apng.md)), ~~WebP~~ (done:
   [../done/2026-12-29-animated-webp.md](../done/2026-12-29-animated-webp.md)),
   ~~GIF~~ (done: [../done/2026-12-29-animated-gif.md](../done/2026-12-29-animated-gif.md)),
   ~~`animate`~~ (done: [../done/2026-12-29-animate.md](../done/2026-12-29-animate.md)).
   Step 5 is done.
6. ~~Saved contact sheet~~: done, as `sheet`
   ([../done/2026-12-29-sheet.md](../done/2026-12-29-sheet.md)), with a preview
   ([../done/2027-01-01-sheet-preview.md](../done/2027-01-01-sheet-preview.md)).
7. Not planned: combining XCF layers ourselves; video out (GIF to MP4 /
   WebM through `VideoEncoder` / `MediaRecorder`); an editor (layer
   visibility toggles that redraw, a timeline, reordering frames).
   "`frames`, edit elsewhere, `animate`" covers those.

### Tests

- Pillow 9 (installed) writes animated GIF (with disposal and per-frame
  durations), APNG and animated WebP (`webp_anim` is in): fixtures for
  each, frames checked against Pillow's own `ImageSequence` reading (it
  combines GIF frames; for APNG / WebP check what it does first). Edge
  cases: GIF with local palettes, transparency + disposal 3, a frame
  smaller than the screen, interlaced frames; APNG whose default image
  isn't a frame; WebP lossy + alpha frames.
- ORA / KRA: build them in the test script with `zipfile` (ORA by the spec;
  KRA just needs `mimetype` + `mergedimage.png` for `convert`).
- PSD: Pillow reads PSD (composite and layers) but can't write it.
  Hand-build small PSDs in the test script (raw and RLE, a group, a hidden
  layer, 16-bit, a PSB), and if possible add one or two real
  Photoshop-saved files (with and without "maximize compatibility") as
  checked-in fixtures, if their licence allows.
- Grid: a zip of a few hundred small PNGs plus a few non-images; check
  that thumbnails appear, stay bounded in flight (count the `image` tasks),
  and that a newer open wins over a slow older one.
- Output round trips: GIF to APNG / WebP / GIF keeps frame count,
  delays and loop count (read back with Pillow); `frames` then `animate`
  gives the same frames.

## Open questions

- Phase 7 names: `frames` (aliases `layers`, `pages`) and `animate`, and `sheet` (alias `montage`), are built; or
  `un…`-style names to match the archive commands?
- ~~Phase 7 `open` routing~~: layered files (PSD / ORA) to `frames`, animated
  files to `convert`, each with the other offered; KRA to `convert`.
- Name: went with `convert`, with aliases `topng`, `tojpg`, `towebp`, `togif`, `toico`.
- Several files at once (a folder of HEIC → JPEG is a common wish)?
  `transformOp` is one file in, one out; a batch would want a zip of the outputs.
- ~~Transparency in JPEG / BMP~~: white unless `-b` says otherwise.
