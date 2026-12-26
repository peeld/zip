# 2026-12-26: GIF options, `-c` and `--no-dither`

The options left over from [2026-11-24-gif-writing.md](2026-11-24-gif-writing.md).

- **`-c` / `--colours <2-256>`** (default 256): the most colours in the
  palette, transparent counted as one. An image with that many or fewer
  stays exact (`convert gif -c 16` of a 16-colour image changes nothing);
  one with more gets a median cut to that many.
- **`--no-dither`** (`dither`, on by default): when colours are reduced,
  each pixel takes its nearest palette colour, with no error diffusion. Flat
  areas stay flat, so it suits logos and screenshots; photos band.
- Both go from the registry (`ops/registry.js`) through `convert`'s worker
  args to `convertImage` and on to `WRITERS.gif(rows, w, h, bg, { colours,
  dither })`. Other formats ignore them. `imageNotes` says `16 colours at
  most: more are reduced, without dithering`.
- Tests: parsing and `formatArgs` round trip (`gif -c 16 --no-dither`, `-c 1`
  refused), the notes, the popup's fields and Tab's flags. Read back with
  Pillow: a 3072-colour PNG at `-c 16` has 16 colours or fewer and is close;
  with `--no-dither` every pixel of one source colour gets the same output
  colour; a 16-colour TGA at `-c 16` is exact, at `-c 8` an 8-entry palette;
  PNG with alpha at `-c 2` is transparent plus one colour. 1193 pass.
