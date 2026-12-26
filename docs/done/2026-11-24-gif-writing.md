# 2026-11-24: `convert` writes GIF

GIF writing from phase 4 of [../todo/images.md](../todo/images.md). No
browser's canvas writes GIF (`convertToBlob` quietly gives a PNG), so it's
ours, in `lib/imagefmt.js`: `convert gif`, or `togif`.

- **`WRITERS.gif`**: GIF89a, one frame, a global palette. It reads `rows`
  twice: the first pass collects the exact colours (up to 256, transparent
  counted as one) and a 5-bit-a-channel histogram. With 256 or fewer, every
  pixel comes out exactly. With more, `medianCut` (exported) builds a
  256-colour palette from the histogram and the pixels are mapped with
  serpentine Floyd-Steinberg dithering, the nearest colour cached by 6 bits a
  channel. Alpha under 128 is transparent (a graphic control extension), and
  any other alpha is solid in its own colour. `-b` flattens first, as it does for every format.
- **LZW**: variable-width codes, a clear code when the table is full, the
  dictionary an open-addressed hash. The data goes out in 255-byte sub-blocks
  as they fill. Checked with Pillow and with Firefox's own decoder
  (a 512 × 512 gradient: many table resets).
- `lib/image.js`: a `gif` entry in `OUTPUTS` (`ours`, `colours: 256`), so
  `canWrite('image/gif')` is true. `imageNotes` says `256 colours at most:
  more are reduced, with dithering` instead of "lossless", and for an
  image with alpha, `transparency is on or off: …`. Registry: `gif` in the
  `to` menu (after WebP), the `togif` alias, and a GIF that's already a GIF goes to PNG.
- Quality, measured against the source: a 3072-colour 64 × 48 pattern comes
  out 3.8 off per channel; the 512 × 512 gradient 4.3 off per pixel but 0.8
  over 8 × 8 blocks. That is about what Pillow's median cut gives per pixel,
  and much closer on average, because Pillow 9 doesn't dither an RGB median cut.
  Node writes a 2000 × 1500 image in about 0.5 s.
- Tests: TGA with 16 colours, PGM greys and a 300 × 300 checkerboard come out exact
  (Pillow); PNG with alpha keeps its transparent and red pixels; a QOI with every
  alpha value is clear exactly where alpha < 128; a 3072-colour PNG ends up
  at 256 colours or fewer and close; `-b` with GIF; the notes; the gradient
  read back by the browser. 1182 pass.
