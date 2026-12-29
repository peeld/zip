# 2026-12-28: TIFF pages and ICO sizes in `frames` and `convert -f`

Step 4 of phase 7 in [../todo/images.md](../todo/images.md), next part. A
multi-page TIFF and an ICO / CUR open in `frames` (alias `pages`) as an
archive of PNGs, one per page or image, each its own size. `convert -f`
picks one of them.

```
> pages
pages.tiff: TIFF, 5 pages · up to 40 × 30 · 1 can't be read (not extracted)

  Path          Size      Stored                    Note
  page-01.png   40 × 30   LZW, RGB, 8-bit                                   [view] [save]
  page-04.png   8 × 6     uncompressed, RGB, 8-bit  thumbnail, small        [view] [save]
  page-05.png   8 × 6     JPEG 2000, RGB, 8-bit     can't decode it: JPEG 2000 isn't read   can't read

> frames
mixed.ico: ICO, 4 images · 16 to 32 px
  32x32-32bit.png  32x32-32bit (2).png  32x32-8bit.png  16x16.png
```

- **`lib/tiff.js`.** `parse` keeps every chained IFD (`ifds`). `readTiff(bytes,
  check, page)` decodes any page. `tiffPages(blob)` lists them: size after
  Orientation, compression, colour, depth, alpha, NewSubfileType (thumbnail,
  mask), PageName, and why one won't decode.
- **`lib/frames.js`.** `readFrames` takes TIFF (`kind: 'pages'`) and ICO / CUR
  (`kind: 'icons'`) too. A TIFF page has `decode()` (ours: the browser can't
  decode TIFF), from the file read once. An ICO's PNG entry is the PNG as it
  is. A BMP entry is put in an ICO of its own, with the planes and bits set
  from the DIB (a CUR has its hotspot in those fields). Pages and icons are
  never combined. A page with an `error` is left out of `all()`. `itemName`
  gives 'frame' / 'page' / 'image' for messages, and `frameIndex` says "this
  TIFF has 5 pages".
- **`frames` op.** Columns Size, Stored, Note (a page's kind and name, a
  cursor's hotspot, or why it can't be read). A page it can't decode is a
  `special` entry: listed with the reason, but not viewed, in the grid or
  extracted. `core/archive.js` now shows a special entry's cells, and doesn't
  add its "devices/FIFOs" phrase when the reader gives its own summary.
- **`convert -f`** picks a TIFF page or an ICO image ("only page 2 of 5 is
  kept"). The size in the line is that page's. Without `-f`, the TIFF and ICO
  notes now say `-f` picks another.
- **Routing** is unchanged: a dropped TIFF or ICO goes to `convert` unless
  `frames` is running.

**Found on the way:** Firefox's ICO decoder reads a BMP entry's palette as
2^bits colours, whatever `biClrUsed` says. Pillow writes an 8-bit icon with a
226-colour palette, and Firefox decoded it with its pixels shifted. The same
DIB as a BMP file was fine. The one-image ICO now has its palette padded to
full size. It's in [../ref/formats.md](../ref/formats.md), "Browser gotchas".

Tests: `make_page_fixtures` builds `pages.tiff` (Pillow: 40 × 30 RGB, 20 × 50
grey, 16 × 16 RGBA, LZW; then by hand, `append_tiff_page`, an 8 × 6 thumbnail
named "small" and a JPEG 2000 page). It also builds `sizes.ico` (PNG entries),
`mixed.ico` (a 32 × 32 PNG, 32-bit BMP and 8-bit BMP, and a 16 × 16 BMP,
`ico_file` by hand) and `pointer.cur` (BMP, hotspot 5,7). The browser lists
them, draws every image and uploads it, and converts `-f 2` of the TIFF and
`-f 3` of `mixed.ico`. `verify_pages` compares each with Pillow's reading of
that page, or of that entry as an ICO of its own: alpha exact, colour within
5 where alpha is over 50 (the canvas premultiplies). The op is tested too:
rows, columns, status line, the unreadable page, contact sheet labels and
ICO names. Also tested: the `-f` errors (an unreadable page, past the end)
and the `pages` alias. 1705 passed, 0 failed, 1 skipped.

Not done: PSD / ORA layers (the `layers` alias), .icns, multi-image PNM,
SubIFDs (a camera raw's full image), `open` / `file` offering `frames` for a
multi-page or animated file. TIFF pages and ICOs from real-world tools other
than Pillow aren't fixtures. Only Firefox has run it.
