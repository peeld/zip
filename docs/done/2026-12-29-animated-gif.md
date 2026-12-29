# 2026-12-29: animated output, third part: `convert gif`

Step 5 of phase 7 in [../todo/images.md](../todo/images.md), GIF. After
[APNG](2026-12-29-apng.md) and [WebP](2026-12-29-animated-webp.md), with the
same options.

```
> convert gif -c 64
dance.webp
WebP, 64 × 48 (alpha, 5 frames). As GIF: …; 5 frames kept, 0.5 s, plays 2 times; 64 colours a frame at most: more are reduced, with dithering.
```

- **An animation to GIF now keeps every frame.** Before, it kept the first.
  `-f 1` still gives a still, and `-f 2-4`, `--speed`, `--loop`, `-w`, `-h`,
  `-b` work as for the others. `-c` and `--no-dither` apply to every frame.
- **Colours** (`lib/animate.js`, `gifWriter`). The frames are drawn twice,
  first to count colours. If one palette holds them all, every frame uses it.
  Otherwise a frame whose changes have few enough colours gets a palette of
  its own and stays exact. The rest share one median-cut palette, so a still
  area doesn't flicker between frames.
- **Size.** Only the rectangle that changed is stored, with the unchanged
  pixels in it written as transparent, which LZW packs best.
- **Holes.** So a frame can't make a pixel clear again. When the next frame
  needs that, this one is disposed to the background, over a rectangle that
  covers the pixels, and the next one redraws what's left.
- **Delays** are in 10 ms steps in a GIF. What rounding adds or drops is made
  up in the next frames (25, 25 ms: 30, 20), and the line says "delays rounded
  to 10 ms". A delay over 10 ms never becomes 10: browsers play that as 100.
- **The still writer** in `lib/imagefmt.js` is cut into `gifColours` and
  `gifData`, which both use.

Pillow found one thing browsers don't mind: it shows clear pixels in later
frames only if the first frame has a transparent colour. So the first frame
gets one when any frame has clear pixels, unless that would cost it a real
colour.

Tests: GIFs made from two GIFs, a WebP and two APNGs, a range with a new speed
and loop, one resized over red, `-c 16` with and without dithering.
`verify_animated` reads them with Pillow: sizes, delays, loop count and alpha
exact, and colours exact where they fit. `flat.png` is a new fixture, written
by hand because Pillow joins two frames that are the same: one shared palette,
and a 1 × 1 frame where nothing changed. Also `gifDelays` and the disposals.
All tests pass: 1806 passed, 0 failed, 1 skipped (no `lzip` tool).

Not done: `animate`. A dropped GIF still switches the format from GIF to PNG
(as for any file already in the picked format), so to speed up a GIF, pick
`gif` again after dropping it. Only Firefox has run it.
