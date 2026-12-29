# 2026-12-29: animated output, second part: `convert webp`

Step 5 of phase 7 in [../todo/images.md](../todo/images.md), WebP. After
[APNG](2026-12-29-apng.md), with the same options.

```
> convert webp -q 80
dance.gif
GIF, 64 × 48 (alpha, 5 frames). As WebP: 5 frames kept, 0.4 s, loops forever; lossy, quality 80.
```

- **An animation to WebP now keeps every frame.** Before, it kept the first.
  Unlike APNG there is no separate format: what shows WebP shows animated
  WebP. `-f 1` still gives a still WebP, and `-f 2-4`, `--speed`, `--loop`,
  `-w`, `-h`, `-b` work as for APNG. `-q` is the quality of every frame.
- **How** (`lib/animate.js`, `webpWriter`): the browser encodes each changed
  rectangle as a WebP of its own (`convertToBlob`). Its `VP8L`, or `VP8` with
  its `ALPH`, is taken out and put in an `ANMF` chunk, replacing what was
  there. `VP8X` and `ANIM` go in front. Offsets are stored halved, so a
  rectangle starts on an even pixel (`evenRect`).
- **Limits.** 16383 pixels a side, WebP's own. A browser that can't write
  WebP (Safari) is told so, as for a still.

Tests: WebPs made from a GIF, an APNG and a WebP, a range with a new speed and
loop, and a resized one over red. `verify_animated` reads them with Pillow and
compares each frame with the original's: sizes, delays, loop count and alpha
exact, colour on average within a few levels, since it's lossy. Also that a
lower `-q` is smaller, that `-f 1` is a still, `evenRect`, and the size limit.
All tests pass: 0 failed, 1 skipped (no `lzip` tool).

Not done: GIF output, then `animate`. No lossless WebP option: canvas encoding
only takes a quality. Only Firefox has run it.
