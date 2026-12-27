# 2026-12-26: unsquashfs (lib/squashfs.js, lib/lzo.js)

The second format `file` named that no command read. How it works:
[../ref/formats.md](../ref/formats.md), "squashfs".

- **`unsquashfs`** opens squashfs 4 images (`.sqfs`, `.squashfs`, `.sfs`,
  `.snap`, by content too) with the archive UI: list, view, save one,
  extract all. Every compressor mksquashfs has: gzip, xz, lzma, lzo, lz4,
  zstd. Symlinks and device / fifo / socket nodes are listed; holes in
  sparse files come out as zeros. The status line says the compressor,
  block size and date.
- **AppImages** (type 2) open as the image inside them: `sniffFile` says
  `appimage` for an ELF with `AI` 2 at byte 8, and the image starts after
  the ELF's section headers.
- **`lib/lzo.js`:** LZO1X decompression, one block at a time, for lzo
  images (snaps used it). `lib/lz4.js` exports `unlz4Block` for lz4 images.
- **`file`** describes squashfs images and AppImages (`AppImage (type 2),
  64-bit LSB pie executable, x86-64, …; holds a squashfs filesystem,
  version 4, zstd-compressed, 613 inodes`).
- **Tests:** mksquashfs (CI installs squashfs-tools now) packs one tree
  eleven ways; every file is compared, and the listing too. 1578 pass with
  lzip and mksquashfs installed.
