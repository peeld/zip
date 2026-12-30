# New commands: archive and encoding formats

Built so far: `gzip` / `gunzip`, `base64` / `unbase64`, `tar` / `untar`,
`ar` / `unar`, `cpio` / `uncpio`, `uuencode` / `uudecode`, `hex` / `unhex`,
`hash`, `encode` / `decode` (base32, base32hex, ascii85, quoted-printable,
URL), `brotli` / `unbrotli` (native), `unxz` (.xz, .lzma; also .tar.xz /
.cpio.xz in untar / uncpio) and `unzstd` (.zst; also .tar.zst / .cpio.zst
and a .deb's `data.tar.zst`), `bunzip2` (.bz2; also .tar.bz2 / .cpio.bz2),
`zlib` / `unzlib` (.zz, git objects), `lz4` / `unlz4` (.lz4 frames and the kernel's legacy format; also .tar.lz4 /
.cpio.lz4 and an lz4 initramfs), `unlzip` (.lz; also .tar.lz / .cpio.lz), `un7z` (.7z: LZMA, LZMA2, Deflate, Deflate64, BZip2, Copy, zstd, with BCJ x86 /
Delta). unzip also reads Deflate64 / bzip2 / LZMA / zstd / xz entries and encrypted
zips (ZipCrypto, WinZip AES), and uncpio reads a whole initramfs and .rpm packages. Tier 1 is done. `uniso` (.iso: ISO 9660, Joliet, Rock Ridge, zisofs) is done, and `unsquashfs` (squashfs 4, every compressor, AppImages). Tier 2 left:
unrar (stored only). How the built ones behave, and the decisions they settled:
[../ref/formats.md](../ref/formats.md).

The site has no build step and stays light. Small third-party libraries are
allowed if they pass the rules in
[../ref/adding-an-op.md](../ref/adding-an-op.md) ("Third-party libraries"),
and WebAssembly loads through `core/wasm.js` (see
[../ref/formats.md](../ref/formats.md), "WebAssembly"). So the
list is ordered by how much weight each format adds:

1. **Tier 1:** pure JS that we write ourselves, plus native browser APIs
   (`CompressionStream`, `crypto.subtle`, `TextDecoder`). Small, and it can be
   tested the same way as zip.
2. **Tier 2:** pure JS, but a real decompressor (hundreds to ~1000 lines).
   Usually decode-only. Check first for a small vendorable library before
   writing or porting one ourselves.
3. **Tier 3:** needs WebAssembly or a large third-party library, or the
   format's license gets in the way.

New archive readers use `core/archive.js` `archiveOp` (the unzip/untar UI)
and add their content type to the registry `sniff` list (see
[../ref/command-line.md](../ref/command-line.md), routing).

## Follow-ups on built ops

- [ ] uniso: UDF (DVD / Blu-ray images, Windows install ISOs are UDF with a
  stub ISO 9660 tree). A UDF reader is medium-large (partitions, file
  entries, allocation descriptors, metadata partition in 2.50+).
- [ ] uniso: list the El Torito boot image as `[BOOT]/…` like 7-Zip.
- [ ] uniso: multi-session images (a later session's descriptors replace
  the first's); HFS on Mac hybrids.

- [ ] gzip / gunzip: check Chrome and Safari by hand (only Firefox is tested).
- [ ] base64: base64url output, a `data:` URL output (`-w` is done).
- [ ] tar: test a real >8 GB file, and bsdtar reading our output. GNU tar,
  Python's tarfile and 7-Zip check all three `--format`s now.
- [ ] untar: hard links could be extracted as copies of their target (plain
  .tar only: random access). Symlinks can't be made with the File System
  Access API.
- [ ] untar: sparse (`S`) and pax sparse entries are listed as other and skipped.
- [ ] uuencode: `-m` (write `begin-base64`), and a mode other than 644
  (the `[name]` is done). uudecode ignores the mode (browsers can't set it).
- [ ] uudecode: xxencode (`+-0-9A-Za-z` alphabet) and yEnc are not read.
- [ ] unhex: C array input (`0x48, 0x65`) (hex has xxd's flags now).
- [ ] hash: BLAKE2b / BLAKE3 / SHA-3 (pure JS, ~150-300 lines each);
  BLAKE2 lines in a list are skipped for now. SHA-224 / SHA-512/256 are
  cheap (other IVs on the existing code).
- [ ] hash: hashing runs on the main thread (SHA-512 ~65 MB/s). Move it to a
  Web Worker (a `lib/tasks.js` task that returns the digest instead of a
  stream) if the UI stutters.
- [ ] hash: a dropped checksum list only routes to `hash` while it's
  running (otherwise it goes to `zip`). Routing by name (`SHA256SUMS`) would
  need `accept` to match whole names, not only extensions.
- [ ] unar: offer "open with untar" for a .deb's `data.tar.gz` /
  `control.tar.gz` instead of save-then-drop (same question as gunzip below).
- [ ] ar: put `debian-binary`, `control.tar.*`, `data.tar.*` first when
  they're all in the list, so a repacked .deb is valid whatever the list order.
- [ ] ar: a BSD (`#1/N`) output option for macOS `ld`, if anyone asks (llvm
  tools read GNU names).
- [ ] encode / decode: Z85 (ZeroMQ) and btoa-style ascii85 output; `-w`
  for base32. (Aliases `base32`, `base32hex`, `ascii85` exist for encode;
  decode guesses the format from each file, so it has none.)
- [ ] decode: only goes by name (`.b32`, `.qp`, …) or while running. Could
  sniff by content, but `detectEncoding` is a guess (qp vs ascii85 vs text),
  so it would need to be careful not to grab ordinary text files from `zip`.
- [ ] uncpio: hard links could be extracted as copies (plain .cpio only),
  same as the untar item. newc+crc checksums aren't checked.
- [ ] unbrotli / brotli: check Chrome and Safari for native `'brotli'`
  streams (only Firefox 153 was checked). `.tar.br` isn't opened by untar
  (no magic number to sniff; would go by name).
- [ ] unxz: the other BCJ filters (ARM64 and RISC-V first: kernels and
  packages for those use them; ARM, ARM-Thumb, PowerPC, IA-64, SPARC are
  small too). Each is ~50 lines like `x86Filter`.
- [ ] unxz: speed (~15 MB/s output). The decoder keeps its range-coder state
  in `this.*`; local variables in the hot loop should help a lot. It runs in
  a Web Worker now, so it's only slow, not blocking.
- [ ] uncpio: an initramfs with more than one compressed part (the kernel
  allows several end to end). Needs the decoders to report where their input
  ended. (An lz4 part, the kernel's legacy format, is read now.)
- [ ] uncpio: rpm signatures / digests aren't checked (SHA-256 of the header
  and payload is cheap with `crypto.subtle`); rpm v6 packages are untested.
- [ ] unzip: PPMd (98, shared with the un7z item) entries. (Deflate64 is
  done: `lib/inflate.js`.)
- [ ] bunzip2: speed (~17 MB/s in Firefox). Most time is the inverse-BWT
  walk and the symbol loop. It runs in a Web Worker now.
- [ ] bunzip2: randomised blocks (bzip2 0.9.0 / 0.9.5, before 2000) are
  refused. Supporting them needs bzip2's 512-entry `BZ2_rNums` table.
- [ ] unzstd: speed (~35 MB/s in Firefox). Most time is the sequence loop;
  the literal / match copies are byte loops below 16 / 32 bytes. It runs in
  a Web Worker now.
- [ ] un7z: AES (`-p`): AES-256-CBC with a SHA-256 key from the password
  (2^19 rounds; `crypto.subtle` has both). The password field is there now:
  set the reader's `encrypted` and `archiveOp` shows it and passes
  `{ password }` to open / peek (as unzip does). Encrypted names (`-mhe`) need it
  before the listing, so a step before `open` returns.
- [ ] un7z: BCJ2 (7-Zip's default for .exe / .dll with -mx>=5; four input
  streams, so the folder graph needs more than a chain), the ARM64 / ARM /
  PPC / SPARC / IA-64 / RISC-V filters (shared with the unxz item), PPMd
  (PPMd7 / variant H, ~800 lines). (Deflate64 is done.)
- [ ] un7z: split archives (.7z.001, .002, …): drop all the parts and
  read them as one Blob (`new Blob(parts)`).
- [ ] un7z: CTime / ATime and Windows attributes (hidden, read-only) are
  read past, not shown.
- [ ] unzstd: dictionaries (`zstd -D`). Rare in files; would need a way to
  give the dictionary (drop two files?).
- [ ] lz4: levels 10-12 only search further; lz4hc's optimal parser
  would make them smaller (~1-2%). Linked-block output (`lz4 -BD`), block
  checksums (`-BX`) and other block sizes (`-B4` … `-B6`) aren't written.
- [ ] unlz4: speed (~50 MB/s in Firefox, ~165 in Node). Frames with
  dictionaries (`-D`) are refused, as unzstd does.
- [ ] un7z: lz4 is a codec of the 7-Zip-zstd fork (check its id and
  whether it stores plain lz4 frames; then `unlz4`'s reader would fit).
  Rare outside that fork.
- [ ] zip: write encrypted zips (`zip -e`). AES-256 (AE-2) is the safe one,
  and `lib/zipcrypt.js` has AES-CTR and HMAC already; Windows Explorer only
  opens ZipCrypto, which is weak. Needs a password field in the pack panel
  (not an option: options go into the URL and history).
- [ ] unzip: ZipCrypto passwords with non-ASCII characters from Windows,
  which encodes them in the OEM code page (CP437 / CP850), not UTF-8. Could
  try those bytes when the UTF-8 ones fail the check byte.
- [ ] unzip: encrypted xz / zstd entries are decrypted whole into a Blob
  before decoding (those decoders take a Blob). Let `unxz` / `unzstd` take a
  source, like `inflateChunks`.
- [ ] unzlib: a git object could also be saved without its `blob <size>\0`
  header (what `git cat-file -p` shows), or a tree object listed.
- [ ] unsquashfs: squashfs 3 (big-endian, old firmware) and xattrs aren't read; "Extract all" decodes on the page (xz images are slow there: ~15 MB/s). A `.lzo` (lzop) op could reuse `lib/lzo.js`.
- [ ] unlzip: lzip's own recovery tricks (`lziprecover`) aren't done; a damaged member is an error.
- [ ] zlib: no level option (`CompressionStream` has none).
- [ ] unbase64: skip PEM `-----BEGIN …` / `-----END …` lines instead of
  rejecting them.

## Tier 1: easy, pure JS / native

Done: all of it (zlib last).

## Tier 2: pure JS, a real decoder

| Command | Format | Work | Notes |
|---|---|---|---|
| `unrar` (stored only) | .rar v4/v5, store method | small–med | Parse headers to **list** any RAR and extract *stored* (uncompressed) entries. A useful stepping stone, but most real RARs are compressed. |
| `unlzop` | .lzo (lzop) | small | The container (header, per-block sizes, Adler-32 / CRC-32 checks) around `lib/lzo.js`, which squashfs already uses. Some old kernels and initramfs. |
| `unxar` | .xar, macOS .pkg | small–med | A zlib-compressed XML table of contents, then gzip / bzip2 / plain files: all the decoders exist. A .pkg's `Payload` is a gzip'd cpio (`uncpio`) or pbzx (xz chunks). |
| `uncab` | .cab (Windows) | med | MSZIP is deflate per block (native); LZX (~600 lines) is the bigger part; Quantum is rare. |
| `unlha` | .lzh / .lha | med | lh5 / lh6 / lh7 (~300 lines). Old (DOS, Amiga, Japanese) archives. |

Done: `uncompress` ([../done/2026-12-29-uncompress.md](../done/2026-12-29-uncompress.md)).

`file` already names lzop, xar and CAB, so those are the gaps it shows most often.

### Plan: unlzop

Not started. `uncompress` is the pattern to copy: one lib, one op, and the same
places to add it to.

- **`lib/lzop.js`** (new): `unlzop(blob, { onBytes })` gives a stream, like
  `lib/lz4.js`. It reads the container and calls `lzo1xDecode(src, max)` in
  `lib/lzo.js` for each block. The checksums exist: `adler32` in `lib/zlib.js`,
  `crc32Update` / `crc32Final` in `lib/crc32.js`.
- **The container** (from memory: check it against lzop's source before relying on
  it). All numbers are big-endian. The magic is `89 4C 5A 4F 00 0D 0A 1A 0A`. Then
  the header: versions, method, level, flags, mode, time, the file's name and a
  checksum of the header. Then blocks: the unpacked size (0 ends the file), the
  packed size, the checksums the flags ask for, and the data. A block whose two
  sizes are equal is stored.
- **To decide:** several files in one .lzo (`lzop` can pack them so); filters and
  extra header fields, to read or to refuse, saying why.
- **Wiring:** `lib/tasks.js` (the worker task), `lib/magic.js` (type `lzo`, and
  `tar.lzo` / `cpio.lzo` in `sniffFile`), `lib/decompress.js` (so `untar` and
  `uncpio` read them), `ops/registry.js`, `ops/unlzop/op.js`. `lib/fileinfo.js`
  already says "lzop compressed data" and could say more.
- **Tests:** neither `lzop` nor a Python `lzo` module is on the development
  machine. Either install `lzop`, or hand-build files: stored blocks are easy, and
  `mksquashfs -comp lzo` (used by the unsquashfs tests) makes real LZO blocks to
  wrap.

## Tier 3: WebAssembly / licensing

- **RAR extraction (compressed):** RAR 2.9/4 and RAR5 decompression is large
  and complex. Realistic route: a wasm build of `unrar` or libarchive. The
  unRAR license allows extraction code but forbids using it to make a RAR
  *compressor*. **Creating RAR files: not doing it.** It's proprietary, and
  the only way is the paid `rar` tool.
- **libarchive.wasm behind `open`:** one ~1 MB wasm that reads
  rar, 7z (all codecs), cab, iso/udf, lha, xar, … `open` exists now (it
  hands a file to the command that reads it), so libarchive could be the
  reader it falls back to, in place of the Tier 2 decoders not yet written. The CSP allows wasm now
  (`core/wasm.js`). Still needs a library license check (libarchive is BSD; its bundled
  unrar code is under the unRAR license).
- **Compressors:** xz, bzip2, 7z, zstd *encoding* all realistically
  mean wasm. Low value compared with gzip/zip/brotli, which are native.

## Open questions

- gunzip of a `.tar.gz` gives a `.tar` to save (only when gunzip is running:
  drops go to untar). Should it also offer "open with untar"?
- `unar` was kept (consistent `un<format>` naming) although it's also the
  name of The Unarchiver's do-everything CLI. `open` exists now
  and hands .a / .deb files to it; `unar` stays the ar reader.
- ~~One `open` command?~~ Done
  ([../done/2026-12-26-file-and-open.md](../done/2026-12-26-file-and-open.md)):
  `open` hands a file to the command that reads it. The `un*` commands stay
  as they are, not aliases: each keeps its own panel, and a decompressor
  still gives a `.tar.gz` as a `.tar` when it's the running command.
- Tier 3 path: hand-written Tier 2 decoders (small, no CSP change) vs one
  libarchive.wasm (huge coverage, ~1 MB). If RAR support
  matters, it's libarchive, and then most of Tier 2 isn't worth writing
  except gunzip/untar. (unxz is now written by hand; ~800 lines with the
  container.)
