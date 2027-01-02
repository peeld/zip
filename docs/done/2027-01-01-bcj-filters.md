# 2027-01-01: the BCJ filters for every processor (lib/filters.js)

`unxz` and `un7z` read files packed with the filters for ARM, ARM-Thumb, ARM64, PowerPC, SPARC, IA-64 and RISC-V. Only
x86's was read before, and the others were refused by name. Kernels and packages for those processors use them.
Squashfs images with them open too, as they go through `unxz`.
How they work: [../ref/formats.md](../ref/formats.md), "xz".

- **`lib/filters.js`** has a port of each from xz's `simple/*.c` (0BSD), in `BRANCH_FILTERS`, by xz's id. `lib/xz.js` and
  `lib/7z.js` both look them up there. x86's shares the code that holds back an unfinished instruction.
- **A start** (where the program is taken to begin) is read in both formats. One that isn't a multiple of the filter's
  alignment is refused as corrupt.
- **An unknown filter** in an .xz is still refused, by number. In a .7z, Brotli and LZ4 are what's left to refuse by name.

Tests: areas `xz` and `7z` have made-up code for each processor (`branch_code` in `run_tests.py`). Python's liblzma packs five
of them; it's too old for ARM64 and RISC-V, so those are two small files made by xz 5.8.5, in `test/xz/`. Areas run: 7z, xz,
squashfs, cpio, zip, tar, files, shell, lazy, csp, xar. The full suite wasn't run.

By hand in Node: 24 files of made-up code (400 KB to 1.5 MB, odd sizes), packed by xz 5.8.5 with four different starts and by
7-Zip 26.07, all came back right (120 archives), and so did a squashfs image by `mksquashfs -Xbcj arm`. Each filter gives
the same bytes when its input comes in random pieces. They run at 180 to 1,000 MB/s, far faster than LZMA itself.

Not done: real programs for these processors haven't been tried, only made-up code. Chrome and Safari are untested.
