# 2027-01-01: videos play in the viewer

Step 1 of [../todo/video.md](../todo/video.md). `view` on an .mp4, .mov, .webm or .mkv, dropped, just made or
inside an archive, shows a player above the bytes, and "MP4, 1920 × 1080, 1:12" beside the name.

- **How.** `watch()` in `core/player.js`: the browser's own `<video controls>`, from a `blob:` URL. The CSP already
  allowed it. Nothing plays until it's asked to.
- **Known by content.** `lib/magic.js` now tells .mov, .webm and .mkv apart from .mp4. HEIC and HEIF photos have a
  type too: they start like an MP4, so `audio` was offered for them, and the viewer would have tried to play them.
- **The type given to the browser** is always `video/mp4` or `video/webm`: some browsers turn down `video/quicktime`
  or `video/x-matroska` for files they can play.
- **No size limit for a file that's on disk**, as it's read from where it is. One in an archive has to be unpacked
  into memory first, so there the limit is 64 MB, and it says to save it first.
- **Only sound.** A browser that can't decode the picture gives no error and plays the sound. The player
  notices (`videoWidth` is 0), shows the sound player and says so. An .mp4 with no picture at all looks the same from
  here, so the message covers both.

Tests: a new area, `video`, with clips made by ffmpeg in `test/video/`. The H.264 checks are skipped where the system has no decoder.

Not done: the codec's name (step 2); a stored video over 64 MB in a zip, which could be played from where it is; AVI, and
old QuickTime files with no `ftyp`, which are still shown as hex. Only Firefox has run it.
