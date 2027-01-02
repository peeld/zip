# 2027-01-01: stills of a video

```
> video jpeg -t 1:23.5      the frame at that time
> video -e 5                a frame every 5 seconds
```

Step 3 of [../todo/video.md](../todo/video.md).

- **The frame on show.** Play, pause or drag to a place, or type a time in "At", then [ Save frame ]. PNG, JPEG or WebP (`-q`).
- **One every so often**, from the first frame: [ Save frames ], with a progress bar and [ Stop ]. 1000 at most, as they're held in
  memory; past that it says which gap would fit.
- **Names sort by time**: `clip-00-01-23.50.png`, so `sheet` and `animate` take them in order. "put them on the list" adds them
  to the files on the left (`ctx.list`, new), so that those commands have them without saving first.
- **How.** `core/stills.js`: the browser decodes the video in a second `<video>`, out of sight, and each frame is drawn on a canvas. The
  one on show is drawn straight from the player. A turned video comes out turned.
- **Length not given** (a live recording): seeking far past the end finds it.

Tests: in the `video` area. The still at 0.55 s has the same pixels as the frame ffmpeg gets there, and differs from the ones either side.

Not done: stepping a frame at a time; `sheet clip.mp4` in one go. The browser picks the frame, so it may be one off in some files. HDR is
turned into ordinary colours the browser's way. Only Firefox has run it.
