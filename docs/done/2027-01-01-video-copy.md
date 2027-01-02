# 2027-01-01: a video cut, or without its sound or metadata, with nothing re-encoded

```
> video -f 0:05 -u 0:20     a copy of that part (also: trim)
> video --no-sound          also: mute
> video --no-metadata       without the place, date, camera, title, …
> video -m sound            only the sound, as an .m4a (also: tom4a)
```

Step 4 of [../todo/video.md](../todo/video.md). MP4 and QuickTime. [ Save a copy ] makes the file; the line under it says first what it will be.

- **How.** `lib/mp4.js` picks the samples (coded frames) to keep, and writes a new index for them. The result is slices of the
  original behind that index, so nothing is read until it's saved, whatever the size. The index goes at the front, so a plain copy
  starts sooner on the web. A fragmented file comes out as an ordinary one.
- **Cutting.** A video can only start at a keyframe, so it starts at the one at or before the time asked for, and says how much
  early that is. The sound is cut at the same moment. The end can be anywhere.
- **Hidden leftovers.** Lossy sound needs a run-up, so up to 0.1 s from before the cut is in the file, hidden by the edit list. At the end, a few frames past the cut can be there
  too, when later ones had to be decoded first.
- **Metadata.** It says what the file gives away ("the place it was made, the camera, the date"). Without it: no `udta`, `meta` or XMP,
  no dates, no names of the maker's software in the index, and no track of notes taken while filming (an iPhone's or GoPro's place and motion).
  What an encoder wrote inside the pictures themselves stays: x264 puts its settings there.
- **Sound as an .m4a**: AAC, ALAC, Opus, FLAC, AC-3, MP3. QuickTime's own way of describing it is rewritten as an MP4's. PCM isn't for an .m4a: it
  says to use `audio`.
- **Refused, saying why**: DRM, a file cut short, pictures in another file, trimming one that another program already cut with an edit list.

Tests: in the `video` area. Every sample of each copy is the original's, byte for byte; the browser shows the same pictures at the right
times; ffmpeg reads each copy with no complaint; 450 damaged files. By hand: 7 files of ffmpeg's (H.264 with B-frames,
HEVC, ProRes, VP9, AAC, ALAC, PCM, two kinds of fragments, sound that starts late), 7 changes each, with the sound after a cut lined up to within
a few samples; and a file over 4 GB.

Not done: joining clips; WebM and Matroska; picking one of several sound tracks for the .m4a (it takes the first). No phone's own file has
been tried. Only Firefox has run it.
