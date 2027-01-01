# Video

What the app could do with video files, in order. Nothing here is built yet.

## Now
- `file` names the container (MP4, QuickTime, 3GPP, WebM, Matroska, AVI, Ogg Theora), from the first 4 KB.
  It doesn't say the codec, size or length.
- `audio` takes .mp4, .m4v and .mov: it plays and converts their sound, and says "the video is left out".
- `zip` stores videos without deflating them again.
- The viewer shows a video as hex.

## Rules
- As everywhere: nothing uploaded, `connect-src 'none'` stays, and a format's module loads only when needed.
- A video is shown only through `<video>` from a `blob:` URL. The CSP already allows it (`media-src blob:`).
- No ffmpeg.wasm: about 30 MB. We use the browser's own decoders and say so when it has none
  ("this browser can't play HEVC"), still giving the summary.
- Videos are big. Read the index and slices of the file, never the whole file into memory.
- Nothing is re-encoded unless the user asks for it, and the panel says which it is.

## Steps

### 1. Preview in the viewer
- [ ] `core/player.js` makes a `<video controls>` as well as an `<audio>`. Nothing plays until it's asked to.
- [ ] `core/viewer.js`: `listen()` skips an .mp4 unless its name is a sound's. Send videos to the player instead.
- [ ] `lib/magic.js` knows only `mp4`: add WebM / Matroska. Tell .mov from .mp4 by the brand, as `lib/fileinfo.js` does.
- [ ] The 64 MB limit (`PREVIEW_BYTES`) is for entries that have to be unpacked first. A source that is already
  a Blob can be played from where it is, so it needs no limit.
- [ ] A file with sound but a picture the browser can't decode plays as sound only, with no error. Notice it
  (`videoWidth` is 0) and say so.

### 2. `video`: a summary
```
> video
MP4, H.264, 1920 × 1080, 29.97 fps, 1 min 12 s, 8.1 Mb/s
Sound: AAC, stereo, 48000 Hz
```
- [ ] `lib/video.js`, `videoInfo(file)`: headers only, no DOM. Container, codec, size, rotation, frame rate
  (or "varies"), length, bitrate, and each sound and subtitle track.
- [ ] MP4 / MOV first. Move the box walker out of `lib/audio.js` into a file both use (`lib/cr3.js` has its own; see if it fits too).
  Cases to handle: `moov` at the end, 64-bit sizes, a fragmented file (`moof`), no `moov` (cut short: say so).
- [ ] Then WebM / MKV: a small EBML reader. It also gives `audio` the .webm and .mka it can't read now.
- [ ] `file` uses it for the codec and size, when the index is within reach.
- [ ] AVI: summary only, if at all. Browsers don't play it.

### 3. Stills
- [ ] Save the frame on show, or the one at a time (`-t 1:23.5`), as PNG, JPEG or WebP: `<video>`, a seek, a canvas.
- [ ] A frame every so often (`--every 5`). `sheet` and `animate` can take it from there: a contact sheet
  of a video, or a short clip as a GIF.
- Seeking lands on about the right frame, not always the exact one. Exact frames need `VideoDecoder` and our own index (step 2).

### 4. Changes without re-encoding
Needs our own MP4 writer (`lib/mp4.js`): copy the chosen samples, write a new index. MP4 / MOV only.
- [ ] Sound out as it is: AAC to .m4a, with no loss. `audio` can only re-encode it today.
- [ ] Remove the sound.
- [ ] Remove the metadata: a phone's video holds the place it was taken.
- [ ] Trim. A cut can only start at a keyframe, often seconds apart, so show where it will really fall.
- [ ] Move the index to the front, so that a video starts sooner on the web.
- Joining clips: only when codec, size and settings match. Leave it until someone asks.

### 5. Converting (undecided)
Resize, a smaller file, MP4 to WebM, GIF to MP4. WebCodecs (`VideoDecoder` / `VideoEncoder`) would do the work.
- What it can write depends on the browser and the machine: ask `isConfigSupported()` and offer only that.
- It needs steps 2 and 4 first, a WebM writer for VP9 / AV1, and sound kept in step.
- Decide after step 4, if people want it. [images.md](images.md) has GIF to video as not planned; that stands until then.

## Tests
- Small clips made once with ffmpeg go in `test/video/`, with a README: H.264 + AAC, VP9 + Opus in WebM, a rotated one,
  a fragmented one, one with `moov` at the end, one with no sound. Keep each to a few KB.
- `videoInfo` against `ffprobe`. Files from step 4: the copied samples are the same bytes, and ffmpeg decodes them with no errors.
- A new `video` area in `test/areas.json`.
- H.264 in Firefox depends on the system's codecs: skip, don't fail, where there are none. VP9 and AV1 don't.
- By hand: Chrome and Safari, an iPhone .mov (HEVC, turned), a file over 4 GB.

## Questions
- One `video` command with options, or `video` for the summary and `still` / `trim` for the rest? Suggested: one, with
  aliases, as `audio` has `tomp3`.
- Should `video` be offered for a dropped .mp4, where `audio` is now? Suggested: both, `video` first.

## Not planned
An editor (timeline, titles, filters), HEVC or AV1 decoders of our own, DRM-protected files, streaming playlists (.m3u8).
