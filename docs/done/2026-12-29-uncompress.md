# 2026-12-29: `uncompress` (lib/compress.js)

The first of the archive commands left in
[../todo/new-ops.md](../todo/new-ops.md), Tier 2. How it works:
[../ref/formats.md](../ref/formats.md), "Unix compress".

- **`uncompress`** decompresses .Z files, with codes of 9 to 16 bits, with or
  without block mode. The panel says "Unix compress, codes up to 16 bits, looks
  like TAR, size not stored, no checksum". It names the output from what's inside, and
  runs in a Web Worker.
- **Archives:** `.tar.Z` and `.taz` open in `untar`, and `.cpio.Z` in `uncpio`, by
  name or by content.
- **`file`** says `Unix compress data (.Z), codes up to 16 bits`, or `tar archive,
  compressed with compress`.
- **What can't be told:** the format has no size, checksum or end mark. A code
  that can't be right is refused, and so is a file cut off inside a code. Other
  damage goes unnoticed, and the panel says there's no checksum.

Tests: `compress` is rarely installed, so `run_tests.py` has a small compressor of its own
(`compress_z`). gzip reads each of its files back, and so does 7-Zip when it's
installed, before the browser gets them. Widths of 9, 10, 12 and 16 bits, no block
mode, clears in awkward places, long runs, random data, an empty file, archives,
and damaged files. All tests pass: 1917 passed, 0 failed, 1 skipped (no `lzip` tool).

Not done: writing .Z (gzip is better in every way). No file made by a real
`compress` was at hand to try.
