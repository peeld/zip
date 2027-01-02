# 2027-01-01: unxz: twice as fast (lib/lzma.js, lib/xz.js)

Speed of the output in headless Firefox, for 30 MB files packed with `xz -6`:

| | before | after |
|---|---|---|
| text and headers | 32 MB/s | 70 MB/s |
| programs (.so files) | 24 MB/s | 46 MB/s |

In Node: 35 to 70, and 28 to 40. `un7z`, `unlzip` and LZMA entries in a zip use the same decoder; they weren't timed.

- **`LzmaDecoder.decode`** is one loop now. Its state is in local variables, not `this.x`, and reading a bit is written out
  in each place instead of being a method. That makes it long, but it's the same step each time.
- **Long matches** (64 bytes up) go through `copyWithin`.
- **CRC64**, the check `xz` uses by default, was a quarter of the time by then. It takes 8 bytes at a time, with eight tables.

Tests: the old and new decoders gave the same output and the same errors on 3,913 files in Node, most of them damaged or cut off on purpose,
with several lc / lp / pb settings and window sizes. New in area `xz`: a file with a 4 KB window and long repeats, and CRC64 in odd pieces.
Areas run: xz, lzip, zstd, 7z, zip, tar, cpio, xar, squashfs, images, files, viewer. The full suite wasn't run.

Not done: Chrome and Safari are untested.
