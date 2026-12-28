# 2026-12-27: `convert -f`, one frame of an animation

Phase 7, step 4 in [../todo/images.md](../todo/images.md), second part.
`convert` used to keep only the first frame of an animated GIF / APNG / WebP.
Now `-f` picks one, drawn with the frames before it as a browser plays it:

```
> convert jpeg -f 3
GIF, 320 × 240 (alpha, 48 frames). As JPEG: any transparency becomes white; only frame 3 of 48 is kept; lossy, quality 90.
```

Without `-f` the line now gives the count: "only the first of 48 frames is
kept (-f picks another)". `-f last` is the last frame. In a URL it's
`#convert?to=jpeg&f=3`.

- **Where it's drawn.** The image task in `lib/tasks.js` takes `frame` in its
  args. In the worker it calls `framePng(blob, n)` (`lib/frames.js`), which
  reads the frames, combines them up to frame n on one canvas, and gives a
  PNG. That PNG then goes through `convertImage` like any other image, so
  `-w`, `-b`, `-q`, `-c` all apply. The `frames` op draws on the page
  instead, since it goes through many frames in turn.
- **What's checked first.** `inspect` reads the frame list on the page
  (`readFrames`) whenever `imageInfo` says the file is animated. That gives
  the count for the line, and turns `-f 9` on a 5-frame GIF into "-f 9:
  this GIF has 5 frames" before any work starts. Without `-f`, a file
  `readFrames` can't read still converts (the browser's first frame), with
  no count. On a still image, `-f 1` and `-f last` are fine, and `-f 2` says
  "this PNG has one frame". An animated AVIF or SVG can't pick a frame: the
  browser only gives the first.
- **An APNG whose first image isn't a frame.** Without `-f`, the browser
  decodes that image, as before. With `-f 1`, it's the animation's first frame.
- **The option.** `frame` (short `-f`, `text`, not remembered) in the
  registry, parsed by `parseFrame` in `lib/frames.js`: a whole number from 1,
  or `last`. Not remembered, so a later still image isn't refused because of
  an old `-f`.

## Tests
- `parseFrame` / `frameIndex`: numbers, `last`, blank, 0 and `2-4` refused,
  past the end.
- The op: the count on the line, `-f 3` of a GIF, `-f last` of an APNG, `-f 1`
  of the APNG with a default image, `-f 2` of a WebP to JPEG. Then `-f 9`
  past the end, on a still PNG, `-f last` on a still, and `-f x`.
- `run_tests.py` checks the uploaded results against Pillow's combined
  frames (`ImageSequence`): the PNGs exactly, the JPEG within 1.1 on average.
- 1681 passed, 0 failed, 1 skipped (lzip not installed).

## Not done
- Ranges (`-f 10-20`), which wait for animated output.
- Layer names for PSD / ORA, and TIFF pages / ICO sizes: those wait for the
  readers in `frames`.
- `--still`, `--speed`, `--loop`: animated output again.
