# 2026-12-26: contact sheet (grid view) in every archive listing

Step 1 of phase 7 in [../todo/images.md](../todo/images.md): a thumbnail
grid that every `archiveOp` (unzip, untar, unar, uncpio, un7z, uniso,
unsquashfs, uudecode) gets with no work in the op.

- **When:** List / Grid buttons appear in the listing's row when some files
  are images **by name** (`isImageName`: png, apng, jpg / jpeg / jfif, gif,
  webp, bmp / dib, ico, avif, tif / tiff, tga, qoi, pbm / pgm / ppm / pnm /
  pam, svg). Grid is the default when more than half the files are images.
  The grid shows only the images; List shows everything as before. Entries
  with no image extension aren't peeked at (that would cost a read per
  entry), so an image named `photo` is in List only. `.svgz` isn't shown.
- **Tiles** (`core/grid.js`): a square thumbnail on the checkerboard, and the
  file name cut in the middle (`cutMiddle`, keeping 60% from the end, so the
  counter in `IMG_0412.jpg` and the extension stay) to the width the tile
  really has (measured, and again on resize). The full path and size are the
  tooltip. Click (or Enter / Space) views the entry in the viewer below, as
  [view] does; the tile is marked. Arrow keys, Home and End move between
  tiles, which are one tab stop. Sizes S / M / L (about 8 / 5 / 3 across),
  kept between visits in `core/store.js` (`loadPref` / `savePref`, a new
  `prefs` key; `reset` clears it).
- **Thumbnails:** `lib/image.js` `thumbnail(blob, { size = 256, maxPixels
  = 100e6 })`: a PNG fitted inside 256 × 256, never enlarged, EXIF orientation
  applied, through the same `load()` as `convert`, so TIFF / TGA / QOI / PNM get
  thumbnails too. Run as the `thumb` task (`lib/tasks.js`), in a worker for
  entries over 128 KB. Images up to 48 px are shown at half the tile,
  pixelated. SVG entries (up to 1 MB) are shown as they are, through `<img>`
  from a `blob:` URL (no worker: it can't draw SVG).
- **Lazily:** an `IntersectionObserver` (root: the grid, which scrolls; 200 px
  margin) queues tiles in view; at most 3 thumbnails are made at once, and a
  queued tile scrolled away before its turn goes back to waiting. With 153
  photos, about 30 are made when the grid opens.
- **One pass for sequential readers:** a reader with `sequential: true`
  (untar and uncpio when compressed, un7z when solid) would decompress from
  the start for every `open()`. Its thumbnails are made in one `each()` pass
  instead, the first time the grid is shown, with "making thumbnails n/N" by
  the size buttons. The pass reads each image entry to a Blob and cancels the
  rest.
- **Limits and failures:** entries over the viewer's 64 MB (SVG: 1 MB) get
  their size in place of a thumbnail; an image over 100 megapixels by its
  header gets "can't show" (the reason is in the tooltip). A broken image says
  "can't show"; an encrypted one without the password says "password",
  and Enter in the password field retries those tiles.
- **Stale work:** each open bumps a counter and revokes the last file's
  thumbnail URLs; a thumbnail that finishes for an older file is dropped. The
  three-at-once limit counts across files, so opening files quickly doesn't
  pile up work in the worker.
- **Fixed on the way:** `.row { display: flex }` beat the `hidden` attribute,
  so archive listings showed the password field even for zips with no
  encryption (since the zip encryption change). `.row[hidden]` and
  `.actions[hidden]` now hide.

Tests (`test/zip-test.js`, fixtures `sheet.zip` / `sheet.tar.gz` from
`make_sheet_fixtures`): 150 photos (PNG and JPEG), an SVG, a QOI, a broken PNG
and a text file. It opens as a grid of 153; thumbnails stay near the view with at
most 3 at once (the test loads `public/style.css` so the grid scrolls), more
after scrolling; SVG and QOI tiles, the broken one says so; clicking views;
arrow keys and Home; the size is kept; List brings the table back; a newer file
replaces the tiles of a slower one; python.zip (1 image of 7) opens as a list;
`sheet.tar.gz` makes all 12 thumbnails in one pass. `cutMiddle`,
`isImageName`.

Not done: thumbnails for images named without an image extension; a saved
contact sheet image (`sheet`, step 6); frame labels (step 4).
