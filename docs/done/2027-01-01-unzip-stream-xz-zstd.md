# 2027-01-01: unzip: encrypted xz and zstd entries as a stream (lib/xz.js, lib/zstd.js)

An encrypted xz or zstd entry was decrypted whole into a Blob before any of it was decoded, because those two decoders took a Blob.
Now they're decoded as they're decrypted, as the other methods were. A look at the start of a big entry no longer decrypts all of it.

- `xzChunks(src)` and `zstdChunks(src)` take a `lib/source.js` reader, as `bunzip2Chunks` does. `unxz` and `unzstd` are built on them, and still take a Blob.
- `un7z` uses `zstdChunks` too, for zstd behind a password or a filter.
- Both read to the end of the stream, so a wrong AES code after the xz data is still an error.
- `xzChunks` doesn't read legacy `.lzma`: a zip's method 95 is always xz.

One message changes. If an AES entry is damaged inside its data, the decoder may fail before the AES code is reached,
so the error can be "corrupt xz file: …" and not "the AES authentication code doesn't match". Deflate, bzip2 and LZMA entries already did that.

Tests: every xz and zstd fixture is also read from a stream that can only be read once, in odd-sized pieces, with the same errors for cut-off files and junk at the end,
and output has to start before half of the input is read. A 7-Zip zip with AES-256 over xz is new, and the same one with a wrong AES code.
Areas run: zip, xz, zstd, 7z, tar, cpio, squashfs, xar, images, files, viewer, lazy. The full suite wasn't run.

Not done: memory use wasn't measured. Chrome and Safari are untested.
