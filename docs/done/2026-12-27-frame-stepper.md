# 2026-12-27: the viewer's frame stepper

Phase 7, step 4 in [../todo/images.md](../todo/images.md), third part. An
animated GIF, APNG or WebP in the viewer (from `unzip`, `untar`, `convert`,
the file list, …) plays as before, with one row under it now:

```
[Pause] [◀] [▶]  48 frames · playing
[Play]  [◀] [▶]  frame 12 / 48 · 0 ms, played as 100
```

- **Playing** is the browser's own, in the `<img>`. Pause can't ask the
  `<img>` which frame it's on, so `frameAt(anim, ms)` (`lib/frames.js`)
  works it out from the time since it started. It uses the delays as
  browsers play them (`playedDelay`: 0 or 10 ms is 100 ms) and the loop
  count (after the last play, the last frame stays). The paused frame is
  drawn by `framePngs(anim).png(i)`, the same PNG `frames` gives, and shown
  in place of the file.
- **◀ / ▶** step one frame and wrap round. While playing, they pause first,
  on the frame after (or before) the one it was on. A frame not drawn yet
  says "drawing…" until it is. Quick clicks only show the last one asked
  for. Frames already drawn are kept, up to 64 MB of PNGs, since going back
  means drawing again from the first frame.
- **Play** starts again from the first frame, through a new blob: URL of
  the same file: the `<img>` can't resume part way.
- **What gets the row:** a GIF is read whole to find out how many frames it
  has. An APNG or WebP is read only when its first bytes say it's animated
  (`acTL`, the `VP8X` flag). One frame, or a file `readFrames` can't read,
  gets no row and plays (or shows) as before. Text / Hex hide the row.

Tests (`zip-test.js`, after `convert -f`): `frameAt` at set times for
frames.gif (forever, a 0 ms delay), interlaced.gif (plays once) and
frames.webp (plays twice); the viewer on frames.gif: the row, Pause on a
frame, ▶ and ◀ wrapping round, two quick ◀ clicks, the paused frame's bytes
the same as `framePngs` gives, the delay "0 ms, played as 100", Hex hiding
the row, Play from a new URL. frames.webp and frames.png get the row, a
still PNG doesn't. 1689 passed, 0 failed, 1 skipped.

Not done: keyboard keys (space, arrows); resuming from the paused frame
(we'd have to play the frames ourselves, with a PNG per frame); playing a
`frames --raw` view. The pause estimate isn't checked against what the
browser actually shows, which a busy page can put behind. Only Firefox has
run it.
