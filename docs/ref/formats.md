# Format notes and design decisions

Long-term notes on how each format library behaves, and the decisions shared
by all ops. How to write an op: [adding-an-op.md](adding-an-op.md). Planned
formats: [../todo/new-ops.md](../todo/new-ops.md).

## Shared decisions
- **Encode and decode are two commands** (`gzip` / `gunzip`, `base64` /
  `unbase64`, `tar` / `untar`, `ar` / `unar`, `cpio` / `uncpio`, `brotli` / `unbrotli`, `lz4` / `unlz4`, `uuencode` / `uudecode`, `hex` / `unhex`, `encode` / `decode`): one word per direction is easier to find in `help` than a `-d` flag.
  Decode-only formats (`unxz`, `unzstd`, `bunzip2`) have no encoder command. Decoders
  accept specific extensions (and content types, `input.sniff`) and go
  *before* `zip` in the registry; encoders take any file and go after it
  (see [command-line.md](command-line.md), routing). Settings are registry
  `options` (command-line.md, "Options"), shown in the panel as a checkbox
  (tar: gzip on/off) or a select (`transformOp` `choice`; encode/decode: the format).
- **Libraries are streams, with no DOM.** `lib/<format>.js` works on
  ReadableStreams of Uint8Array (`TransformStream`), so multi-GB files never
  have to fit in memory and ops can chain them (`tar` with gzip is
  `gzip(createTar(items))`).
- **Ops share UIs by shape**: archive readers use `core/archive.js`
  `archiveOp` (list / view / save / extract all / all as a zip), packers use `core/pack.js`
  `packOp` (name + an optional checkbox; the files are the list on the left), one-file-in,
  one-file-out ops use `core/transform.js` `transformOp(...)`. Both collect
  their output into a Blob and list it under "made" (`core/products.js`) with
  a download link and [view] [x], so it can be looked at before saving and made again after
  [clear]. The cost: the whole output is in memory until it's cleared.
- **Untrusted content** from a file is only ever shown with `textContent`.
  Never show HTML, SVG or PDF from a file as a live document (`innerHTML`,
  inline `<svg>`, `<iframe>`, `<object>`, `<embed>`, a new tab). Such a
  document could run script with the app's privileges and read the other
  dropped files, leak them by navigating (`connect-src 'none'` doesn't block
  a link or `location = …`), or draw a fake copy of the app's UI.
  - **Exception: images through `<img>`.** Raster images, and SVG, may be
    decoded by loading a `blob:` URL into an `<img>` (or with
    `createImageBitmap`), to convert them or show a preview. Browsers run SVG
    in an `<img>` in secure image mode: no script, no outside loads, no links
    or interaction, so it never becomes a live document. The CSP already
    allows `img-src blob:`. What's left is the browser's decoder itself (as for
    PNG / JPEG) and a deliberately heavy SVG hanging the tab. SVG can only be
    rasterised on the page, not in a worker, so cap its output size.
  - **Sound and video through `<audio>` and `<video>`** (`core/player.js`), also only from a `blob:` URL
    (`media-src blob:`). They have no script or links either; what's left is the browser's decoder.
  - HTML and PDF have no such mode: they stay text / hex only.
- **Native browser APIs where they exist** (`CompressionStream`), then a
  light third-party library if one fits (rules: [adding-an-op.md](adding-an-op.md),
  "Third-party libraries"), our own small JS otherwise (hashes: `crypto.subtle` can't stream, see hash below). WebAssembly is allowed
  for codecs that are too big to write by hand: see "WebAssembly" below.

## WebAssembly (`core/wasm.js`, `tools/wasm2js.py`)
- **CSP:** `script-src 'self' 'wasm-unsafe-eval'`. That keyword lets the page
  compile wasm and nothing else: JS `eval` / `new Function` stay blocked, and
  `script-src 'self'` means only our own files can supply the bytes. Wasm can
  only call the functions our JS passes in. Set in both `index.html` (`<meta>`,
  the only one GitHub Pages has) and `.htaccess`. Keep them the same.
- **Loading:** `connect-src 'none'` stays, so the page still can't send data
  anywhere, and `fetch`/`instantiateStreaming` are blocked. Each `.wasm`
  ships as `x.wasm.js` (made by `tools/wasm2js.py`), whose default export is
  the bytes as base64. `compileWasm(url)` imports it, decodes it
  (`Uint8Array.fromBase64` where it exists) and compiles it once per page;
  `loadWasm(url, imports)` instantiates it.
  - Cost: base64 is a third bigger. GitHub Pages gzips `.js`, which wins most
    of that back. Decoding plus compiling is a few ms per MB. The browser can't cache
    the compiled code the way `instantiateStreaming` can.
  - Rejected: `connect-src 'self'` (normal `.wasm` files, but it weakens the
    "sends nothing" rule, even if only to our own origin), and importing
    `.wasm` as an ES module (not supported widely enough yet).
- **URLs** (`net/fetch.html`, see [command-line.md](command-line.md), "URLs"):
  the only network access is a sandboxed frame with its own CSP
  (`connect-src https: http:`) that the page shows, in view, while it GETs a
  URL typed at the prompt, and that hands back a File by `postMessage`. The
  page and its workers keep `connect-src 'none'`. Rejected: `connect-src
  https:` on the page (every op and worker could connect), and a hidden frame
  (a connection should be seen). `.htaccess` gives `fetch.html` its own
  header (`frame-ancestors 'self'`).
- **Web Workers** (`lib/offload.js`, `lib/worker.js`, `lib/tasks.js`): a
  worker started from a URL takes its CSP from its own HTTP response, not from
  the page's `<meta>`. On GitHub Pages that response has no CSP, so such a
  worker would be unrestricted (it could `fetch` anywhere). So workers start
  from a `blob:` URL whose only line imports `lib/worker.js`: a `blob:` worker
  inherits the page's policy, `connect-src 'none'` included.
  - **CSP:** `worker-src 'self' blob:`. `blob:` lets the page start the
    worker. `'self'` is needed because Firefox (159) checks the static
    `import`s inside a module worker against `worker-src`, not `script-src`;
    with `worker-src blob:` alone the worker's imports fail. `'self'` also
    allows a worker from one of our own URLs (which would get no CSP on Pages),
    so we never start one that way.
  - **What runs there:** only the jobs in `lib/tasks.js` (unxz, unzstd,
    bunzip2, unlz4, unlzip, unlzop, uncompress, lz4 compression, a zip entry for methods 12/14/93/95, a 7z folder,
    one squashfs file, one xar file, a cab folder, a file in an LHA archive, a RAR file or solid run of them, pbzx, an image conversion, a thumbnail). A message names
    a task; it never carries a module URL or code. `offload(task, blob, args)`
    returns a ReadableStream. The Blob is sent (cheap: no copy), chunks come
    back transferred, and the worker decodes one chunk ahead of the reader.
    Progress (`onBytes`) is posted back. Cancelling a stream terminates its
    worker (the quickest way to stop it decoding). A finished worker is kept for
    the next job (up to 2).
  - **On the page instead:** inputs under 128 KB (starting a worker isn't
    free: a non-solid 7z has one folder per file), peeks (`sniffFile`, the
    ops' `inspect`), headers (`folderBytes`), code already in a worker, and
    every job once a worker has failed to start (an older browser, a stricter
    CSP).
  - Measured in headless Firefox while decoding the 3 MB `text.xz`: the longest
    gap between timer ticks is ~5 ms in a worker and ~100 ms on the page.
- **Tested:** `run_tests.py` serves `/csp-check.html` with `index.html`'s own
  `<meta>` CSP and runs `test/wasm-csp.js` in it. A hand-written `add.wasm` goes
  through `tools/wasm2js.py` and `core/wasm.js`. Under the same policy, fetch
  and eval must stay blocked, and wasm must be blocked once `'wasm-unsafe-eval'`
  is removed. On the same page, `offload` decodes an .xz in a worker, and
  `test/worker-probe.js` (started the same way) shows a worker can import our
  modules but can't fetch or eval. With `worker-src` removed (`?noworker`) it
  decodes on the page instead. The rest of the suite runs with
  `setOffloadThreshold(0)`, so every JS decode there goes through a worker.
- Browsers: Chrome 97+, Firefox 102+, Safari 16+ support `'wasm-unsafe-eval'`.

## zip (`lib/zip.js`)
Own reader/writer on native `CompressionStream('deflate-raw')`. Store and
deflate, ZIP64 read and write, CRC checks. Limits are listed in the README.
The viewer's `peekEntry` stops decompressing after the first bytes, so it
doesn't check the CRC.
- Reading also takes Deflate64 (method 9, `lib/inflate.js`), bzip2 (12,
  `bunzip2`), LZMA (14), zstd (93, `unzstd`) and xz (95, `unxz`) entries, each decoder imported only when
  such an entry is opened. They're what 7-Zip (`-mm=BZip2 / LZMA / XZ`),
  WinZip and Python's zipfile write. LZMA entries are a 4-byte header
  (version, properties size), the 5 properties, then raw LZMA1 (`lzmaRaw`);
  flag bit 1 means an end marker follows the data, but the size from the
  central directory ends it either way. The CRC check covers them all.
- **Permissions** (`mode`) are read when the entry was made on Unix or macOS (the "made by" byte), for "All as a zip". A symbolic link
  is still listed as a file with its target as the text.
- Other methods fail by number, and by name when it's a known one:
  `unsupported compression method 98 (PPMd)` (also implode, WavPack).
- Tests: Python's zipfile (bzip2, LZMA with the end marker), 7-Zip (xz,
  bzip2, LZMA without it; empty and incompressible files are stored), and
  zips built by hand for xz and zstd (`hand_zip` in `test/run_tests.py`).
  A corrupt bzip2 entry and a PPMd one. 7-Zip's `-mm=Deflate64` too.

### Split zips
- `a.z01`, `a.z02`, …, and `a.zip` last. They come as one Blob, the parts end to end (`joinSplit`), with their sizes as
  `blob.partSizes`: a zip gives each place as a part number and an offset from that part's start, and nothing in it says how
  long the parts are. `readZip` turns both into an offset in the Blob (`partOffsets`), so the rest of the code sees an ordinary zip.
- The end record's "number of this disk" is the last part's, from 0. `zipParts(blob)` reads it, so the shell can name every missing part.
- ZIP64: the part number is the last thing in the extra field, 4 bytes, and only there when the plain one is 65535.
- The first part starts with `PK 07 08`, then the first local header. A zip that was to be split but fitted in one part
  may start that way too, or with `PK00`. `sniffFile` knows both.
- In a zip with one part, part numbers are ignored, as they always were: some tools write nonsense there.
- `a.zip.001`, … (7-Zip) is another thing: an ordinary zip cut into pieces, with no part numbers.

### Names (`lib/codepage.js`)
In this order:
- The Unicode path field (0x7075, Info-ZIP), if its CRC matches the plain name.
- UTF-8, if flag bit 11 is set, or if the bytes are valid UTF-8 (many tools don't set the flag).
- CP437, CP850 or Windows-1252: nothing in the file says which. The archive's names are decoded
  together in each, and the page with the fewest odd characters (lines and blocks, ¢, ¥, controls) wins.
  A draw goes to CP437, which the zip format names. So `CAMIÓN` from a CP850 Windows is still
  `CAMIαN` when no other name in the archive settles it: byte E0 is a letter in both.
- `unzip --names` (`-O`) picks the page instead (`NAME_PAGES`; `readZip(blob, { names })`). It's used for every name without
  the flag, valid UTF-8 or not; the flag and the Unicode path field still win. `entry.codePage` says which page a name was read in.
- Shift-JIS isn't guessed, as `unlha` does: bytes like `83 74` are `ât` in `château` and `フ` in Shift-JIS.
- `TextDecoder` has no CP437, CP850 or CP852, so the tables are ours. The module is loaded only when a name or a password needs it.
- Tests: zips by hand in each page (Python's zipfile reads the CP437 one the same way), UTF-8 without the flag,
  and 0x7075 fields: a good one, one with a wrong CRC, and one cut off.
- **Writing from another archive** (`core/archive.js` `makeZip`): `createZip` takes an async iterable too, so only one file is held unpacked
  at a time. An item can have `lastModified` and `mode`, and a name ending in `/` is a folder. Every file is made readable and writable by its owner.

### Encryption (`lib/zipcrypt.js`)
Both kinds people meet are read: traditional PKWARE ("ZipCrypto": `zip
-e`, Windows' compressed folders, 7-Zip's default for .zip) and WinZip AES
(AE-1 and AE-2, 128 / 192 / 256-bit: WinZip, 7-Zip `-mem=AES256`). Any
compression method works under either one.
- **Writing** (`createZip(items, { password })`, `zip -e`): AE-2 with AES-256 only, as ZipCrypto is weak. Each entry
  has its own random salt, so no key stream is used twice. The CRC field is 0: a CRC would say something about a small
  file's contents. The data is compressed first, then encrypted in a worker (the `zipseal` task, `aesSealStream`), with the
  MAC over the encrypted bytes. The password goes in as UTF-8, up to 99 bytes (7-Zip's limit). Names, sizes and dates aren't hidden:
  the format has no common way to do that.
- **The password** is typed into a field in the unzip panel
  (`archiveOp`'s `encrypted`), not passed as an option. Options go into
  the URL, the saved settings and the history, and a password must not.
  It stays in that field only.
- **Non-ASCII passwords** are tried as UTF-8 (Info-ZIP on Linux / macOS, 7-Zip),
  then as CP437, CP850 and Windows-1252, for zips made on Windows. ZipCrypto's
  check is one byte, so the wrong one passes for 1 file in 256. When two
  pass, `bestFit` tries both on up to 8 other files of the archive.
  With no other file to ask, UTF-8 goes first.
  A page chosen with `-O` is tried right after UTF-8, then its partner (`also` in `NAME_PAGES`: CP866 and Windows-1251, CP852 and Windows-1250).
  When none fits, the "wrong password" error says to pick a page with `-O` (`pageHint`). An ASCII password gets no such hint: it's the same in every page.
  `encoderOf` makes the reverse table from `TextDecoder`. Where a character has two codes it gives the one Windows writes.
- **Checked before any data:** `openEntry` throws an error with
  `password: 'needed'` or `'wrong'`, which the panel answers by focusing the
  field (and Enter there retries). ZipCrypto has one check byte (the CRC's
  high byte, or with a data descriptor the DOS time's; both are accepted
  then), so 1 wrong password in 256 gets past it and fails later as a CRC
  mismatch, reported as "a wrong password, or the archive is corrupt".
  AES has a 2-byte verifier from PBKDF2.
- **ZipCrypto:** three keys updated with CRC-32 steps (`CRC_TABLE` from
  `lib/crc32.js`); a 12-byte header comes before the data. ~110 MB/s in Node.
- **AES:** the 0x9901 extra field gives the strength and the real method
  (the header says 99). PBKDF2-HMAC-SHA1, 1000 rounds, gives the AES key,
  the HMAC key and the verifier. It uses `crypto.subtle` when the page has
  one, and our own (`pbkdf2Sha1`, on `lib/hash.js`'s SHA-1) when it doesn't
  (plain http to a LAN address). AES-CTR is ours (T-tables, ~75 MB/s in Node):
  WinZip's counter is a little-endian number in the block's first 8 bytes
  (Gladman's `fileenc.c`), WebCrypto's a big-endian one at its end, so
  they differ from the second block on. The last 10 bytes are an HMAC-SHA1
  of the encrypted data, checked when the stream ends. AE-2 stores no CRC
  (0), so the MAC is the only check; AE-1 has both.
- **Off the page:** an encrypted entry of any method goes through the `zip`
  worker task with its keys (`crypt`), and is decrypted and decompressed
  there. Decrypted data is a stream, which every decoder reads as it comes
  (`streamReader`): xz and zstd through `xzChunks` and `zstdChunks`, which
  `unxz` and `unzstd` are built on. They read on to the end of the stream,
  past their own last byte, so the MAC is always checked.
- Not read: PKWARE strong encryption (flag bit 6, or an encrypted central
  directory), which is named in the error.
- Tests: Info-ZIP `zip -P`; 7-Zip ZipCrypto (deflate, Deflate64, xz) and AES
  (128 deflate, 192 bzip2, 256 deflate / store / LZMA / xz); AE-1 made from an AE-2
  zip (`ae1_from_ae2`), one with a bad CRC; a flipped byte in a stored AE-2
  entry (the MAC fails); by hand (`zipcrypto_encrypt`, which Python's zipfile
  reads back): ZipCrypto over zstd and store next to a plain entry, a
  non-ASCII password (UTF-8, and each code page; CP850's has 1000 files, and 5 of them fail without `bestFit`), strong encryption. FIPS-197 and RFC 6070 vectors, and
  `crypto.subtle`'s PBKDF2 against ours.

## Deflate64 (`lib/inflate.js`)

Our own inflater, for what `DecompressionStream('deflate-raw')` can't do:
Deflate64 ("enhanced deflate": zip method 9, which Windows Explorer writes
for big zips, and 7z's `040109`). It is Deflate with a 64 KB window,
distance codes 30 and 31 (32769 and 49153, 14 extra bits) and length code
285 as 3 + 16 extra bits (instead of 258). Plain Deflate is the same code
with `deflate64: false`; nothing uses that but the tests (native is faster).

- Codes up to 10 bits long take one table lookup; longer ones are decoded
  bit by bit. Code sets are checked as zlib checks them: over-subscribed or
  incomplete sets are refused, except a single code of length 1.
- Output goes into a 64 KB window plus a 256 KB chunk; a full chunk is
  yielded and the last 64 KB moved to the front. Matches longer than their
  distance are a byte loop, others `copyWithin`.
- A cut-off stream says "deflate data is cut off": past the end the reader
  gives zeros, and an error after that point counts as the cut. The hot loop
  saves its bit state before it throws so this works mid-block.
- In a zip it runs in a Web Worker (the `zip` task); in a 7z, in the 7z
  folder's worker. Speed: ~50 MB/s of output in headless Firefox (3 MB of
  text in ~60 ms), 100-1000 MB/s in Node.
- Tested: zlib's raw Deflate at levels 0 / 1 / 9 and `Z_FIXED`, the
  browser's own `deflate-raw`, and 7-Zip's Deflate64 (text, 50 KB blocks
  repeated for the far distances, 3 MB of zeros for the long lengths), zips
  and a .7z. Fuzzed in Node: 2100 bit-flipped or cut zlib streams gave
  zlib's outcome every time (decoded the same, refused, or cut off).

## gzip (`lib/gzip.js`)
- `gzip()` uses native `CompressionStream('gzip')` but swaps its 10-byte
  header for one with FNAME and MTIME, like `gzip -N`. The name is stored
  only if it fits Latin-1, as the spec requires. Without them (the op's
  `-n`) the header has neither, as `gzip -n` writes.
- `parseHeader` reads names as UTF-8 first (many tools write it), then Latin-1.
- `gunzip()` handles **multi-member files** (`cat a.gz b.gz`, bgzip) itself.
  Firefox's `DecompressionStream` errors on anything after the first member
  and doesn't say where it ended. So: try the whole file as one member; on
  failure, try each later `1f 8b 08` as the end of the member. The CRC/length
  check rejects a wrong guess, and output already passed on is skipped on the
  retry. Trailing zero padding is ignored, like `gzip -d`. 129 members of
  64 KB take ~80 ms in Firefox.
- The trailer's size is mod 2^32, so gunzip only shows it below 4 GB.
- Output name: the stored name (path parts removed), else `.gz` stripped,
  `.tgz` -> `.tar`, else `.out` added.

## zlib (`lib/zlib.js`)
RFC 1950: a 2-byte header (CM 8, window size, FLEVEL, FDICT, a check
mod 31), raw Deflate, a big-endian Adler-32. `.zz` (pigz -z, zlib-flate),
git's loose objects (`blob <size>\0…`, which `unzlib` names), PDF streams.
- `zlib` is `CompressionStream('deflate')` (the browser's level: no option).
- `unzlib` runs `DecompressionStream('deflate')` first. It refuses bytes
  after the stream, which a PDF stream cut out with its line end has, and
  its errors say nothing useful. When it fails, `lib/inflate.js` runs from
  the start instead, passing on only the output after what was already sent
  (inflate always gives the same bytes). It finds where the Deflate data
  ends (`onPos`), checks the Adler-32 there, and ignores the rest, as Python
  and zlib-flate do. Otherwise it says what's wrong: cut off, a bad block,
  the checksum.
- A preset dictionary (FDICT) is named and refused: nothing to get it from.
- `zlibInfo` gives the window and FLEVEL's word (fastest, fast, default,
  maximum: what the compressor says, not a setting to reuse).
- Routing by content needs more than the header (see
  [command-line.md](command-line.md), routing).
- Tests: Python's zlib at levels 1 / 3 / 6 / 9, a 512-byte window, empty,
  trailing bytes, pigz -z, a git object from Python and one `git hash-object
  -w` wrote; cut off, a flipped byte, a wrong Adler-32, FDICT, a fake header.
  What `zlib` writes is checked by Python (`verify_zlib`).

## brotli (`lib/brotli.js`)
- Native only: `CompressionStream` / `DecompressionStream('brotli')`. Firefox
  153 has both (checked 2026-11-08; the format name is `'brotli'`, `'br'` is
  rejected). Not checked in Chrome or Safari. Where it's missing, both ops
  reject the file with "this browser can't (de)compress brotli". A JS
  decoder fallback would mean the 120 KB brotli dictionary: not worth it while
  browsers are adding the native one.
- No quality setting: the browser's default is used.
- brotli has no header or magic number, so `unbrotli` goes by the `.br` name
  and decompresses the first 512 bytes when a file arrives: a non-brotli file
  is rejected then, and the output is named from what it looks like
  (`picture.br` holding a PNG -> `picture.png`).
- The native decoder does report cut-off input and trailing junk.
  `unbrotli()` replaces its bare TypeError / AbortError with "corrupt or
  cut-off brotli data".

## xz / lzma (`lib/xz.js`, `lib/lzma.js`)
- Our own decoder, decode only. `lib/lzma.js` is the LZMA core
  (`LzmaDecoder`: range decoder, LZMA state, dictionary), written from the
  format as xz-embedded and the LZMA SDK describe it: `lzma2Chunks` for LZMA2
  (xz blocks, later 7z) and `lzmaAlone` for legacy `.lzma`. `lib/xz.js` is the
  container. Written rather than vendored: the core is ~550 lines, it can be
  tested like the other formats, and 7z will reuse it. (Existing JS ports
  weren't surveyed.)
- **Container:** several streams end to end with stream padding, any number
  of blocks, block-header sizes checked against the data, the index compared
  with the blocks, the footer's backward size and flags checked. Junk after the
  last stream is an error (like `xz -d`).
- **Checks:** none, CRC32 (`lib/crc32.js`), CRC64 (`crc64()`, eight tables, with
  two 32-bit halves) and SHA-256 (`lib/hash.js`), all verified. An unknown
  check id is skipped (its size comes from the spec's table).
- **Filters:** LZMA2 plus delta and BCJ, in `lib/filters.js`, shared with 7z. BCJ filters turn the
  addresses in branches from absolute back to relative. They're ports of xz's `simple/*.c`, one for each processor
  (`BRANCH_FILTERS`, by xz's id): x86, PowerPC, IA-64, ARM, ARM-Thumb, SPARC, ARM64 and RISC-V.
  - Each has an alignment (2, 4 or 16 bytes), and a start that isn't a multiple of it is refused, as in xz.
  - `branchFilter` holds back an instruction that isn't all there yet. Whatever is left at the end goes out as it is.
  - Not every branch is changed. ARM64's ADRP is left alone past 512 MB, and RISC-V's JAL unless it's a call.
  - RISC-V is the odd one: an AUIPC and the instruction after it are changed together, and the packer marks the pair by
    writing x2 as the register. Code that already looked like that is swapped the other way, so nothing is lost.
- **Memory:** the dictionary is the filter's size (8 MB for `xz -6`, 64 MB
  for `-9`), capped at the block's uncompressed size when the block header
  stores it. LZMA2 output goes out in chunks of up to 2 MB.
- **Info without decompressing:** `xzInfo(blob)` reads the footers and indexes
  from the end (`Blob.slice`): streams, blocks, uncompressed size, check. A
  cut-off .xz has no footer, so `unxz`'s inspect rejects it at once.
- **Legacy .lzma:** 13-byte header (props, dictionary size, size or -1).
  Unknown size needs the end marker; a stored size stops there. There's no
  magic number: `isLzmaAlone` accepts a props byte < 225, a 2^n or 3·2^n
  dictionary, a plausible size and the range coder's leading zero byte.
- **Speed** (headless Firefox, 30 MB files): about 70 MB/s of output for text, 45 for programs.
  `decode` keeps its state in local variables and writes out the reading of a bit in each place: with methods and
  `this.x` it was half as fast. CRC64 takes 8 bytes at a time. A 1 GB image takes about 20 seconds;
  it runs in a Web Worker (see "Web Workers" above), so the page stays usable.
- `.tar.xz` and `.cpio.xz` go through `lib/decompress.js`: `compression(blob)`
  says `'gzip'` / `'xz'` / `'zstd'` / null and `decompress(blob, kind)` gives the
  stream. `readTar` / `readCpio` return that kind as `compressed` (it was a
  boolean; `true` still means gzip). `xz.js` is imported only when an xz is
  actually opened. A .deb's `data.tar.xz` (dpkg-deb's default) now opens in
  untar.
- Output name: `.xz` / `.lzma` stripped, `.txz` / `.tlz` -> `.tar`, a name
  with no other extension gets one from the content.
- Tests: Python's `lzma` (liblzma) and the `xz` tool make the fixtures:
  presets 0 / 6 / 9e, stored chunks, every check type, odd lc/lp/pb, the BCJ
  and delta filters (ARM64 and RISC-V from files in `test/xz/`), two streams with padding, 5 blocks, `.lzma` with and
  without a size, `.tar.xz`, `.cpio.xz`, `dpkg-deb -Zxz`. Damaged copies:
  a flipped byte, cut off, a wrong CRC64, junk after the end, an unknown filter, an ARM filter with a bad start.

## zstd (`lib/zstd.js`)
- Our own decoder, decode only, written from RFC 8878 (~700 lines with the
  checksum). Not vendored: Firefox 153 has no native `'zstd'`
  `DecompressionStream`, and the JS ports found are either Node-flavoured or
  wasm; this one tests like the other formats.
- **Frames:** several end to end (`cat a.zst b.zst`), skippable frames
  skipped (pzstd starts with one; `compression()` and `sniffType` know its
  magic), junk after the last frame is an error (like `zstd -d`). Frames
  that need a dictionary are refused by id. The window is the frame's
  (8 MB for `-19`, 128 MB for `--long=27`); over 1 GB is refused (zstd
  itself stops at 128 MB without `--memory`). The output buffer grows as
  needed up to the window plus up to 16 MB, then the window is moved down.
- **Blocks:** raw, RLE and compressed. Literals raw / RLE / Huffman (1 or 4
  streams, the tree reused by "treeless" blocks). Sequences with predefined,
  RLE, FSE and repeat tables, and the three repeat offsets.
- **Checks:** the XXH64 content checksum (`xxh64()`, 64-bit maths on two
  32-bit halves; ~300 MB/s in Node) and the frame's content size, both
  verified. Bitstreams must end exactly where they should. Fuzzed with bit
  flips against `zstd -d` 1.4.8: never a different output, and in a few
  cases where zstd accepts a damaged Huffman stream we report it corrupt.
- **Info without decompressing:** `zstdInfo(blob)` walks the frame and
  block headers (one small `Blob.slice` per 128 KB block): frames, content
  size (null if any frame lacks it, as with `zstd` reading a pipe),
  checksum, window.
- **Speed:** ~35 MB/s of output in headless Firefox (text, with checksum),
  ~70 MB/s in Node; the sequence loop has its bit reader written out inline,
  which doubled it.
- `.tar.zst` / `.cpio.zst` go through `lib/decompress.js` (`'zstd'`), so
  untar and uncpio open them, and a .deb's `data.tar.zst` (Ubuntu's default)
  opens in untar. `zstd.js` is imported only when a zstd is opened.
- Output name: `.zst` / `.zstd` stripped, `.tzst` -> `.tar`, a name with no
  other extension gets one from the content.
- Tests: the `zstd` tool makes the fixtures (skipped without it): levels
  --fast=5, 1, 3, 19, --ultra -22, --long=27, --no-check, a 128 KB window,
  a pipe (no size), raw blocks, empty, two frames, skippable frames, 15
  short frames (XXH64 tails), `.tar.zst`, `.cpio.zst`, `dpkg-deb -Zzstd`.
  Damaged copies: a flipped byte, cut off, a wrong checksum, junk after the
  end; a dictionary frame and a 2 GB window by hand.

## lz4 (`lib/lz4.js`)
- Our own, both directions (~520 lines with XXH32), written from lz4's
  `lz4_Frame_format.md` and `lz4_Block_format.md`. No browser has a native
  lz4 stream, and the block format is simple enough that a library would
  buy little.
- **Reading:** several frames end to end, skippable frames, linked blocks
  (the 64 KB before each block is kept in front of the output buffer) or
  independent ones, stored blocks, all the checksums (header byte, block,
  content: XXH32, `xxh32()`), the content size checked. Frames that need a
  dictionary are refused. The **legacy format** (`lz4 -l`: magic
  `02 21 4C 18`, 8 MB blocks with no checksums and no end mark) is read
  too: it is what the Linux kernel takes, so an initramfs whose second
  part is lz4 now opens in uncpio. A legacy frame ends at the end of the
  data or at a word too big to be a block size, which is the next frame's
  magic (lz4's own rule). Zero padding after the last frame is ignored (a
  kernel's initramfs is padded); other junk is an error, as with zstd.
- **Writing** (`lz4`): one frame of independent 4 MB blocks with the
  content size and checksum (`lz4 --content-size`; a block that doesn't
  shrink is stored), or the legacy format with `-l`. `-1` (the default) is
  LZ4's fast greedy parse: one hash probe a position and a step that grows
  through data that doesn't match. `-2` … `-12` search a hash chain for the
  longest match, 2^(level-1) candidates, as lz4hc's levels do; lz4's
  levels 10-12 use an optimal parser, which isn't done, so ours only search
  further there. Sizes against lz4 1.9.4 on 600 KB of JS: level 9 within
  2.5% of lz4hc's.
- **Speed** (headless Firefox, 3 MB of text): compress ~85 MB/s at `-1`,
  ~20 MB/s at `-9`; decompress ~50 MB/s (Node is ~3x faster). Both run in a
  Web Worker. Matches are compared 4 bytes at a time, which took `-1` from
  ~50 to ~73 MB/s in Node.
- **Info without decompressing:** `lz4Info(blob)` walks the frame and block
  headers: frames, legacy, content size (null if any frame lacks it, or
  legacy), checksum, linked, the largest block size.
- `.tar.lz4` / `.cpio.lz4` go through `lib/decompress.js` (`'lz4'`), so
  untar and uncpio open them. `.tlz4` -> `.tar`; a name with no other
  extension gets one from the content.
- Tests: Python's `lz4` module (liblz4 1.9.4; skipped without it) makes the
  fixtures: 64 KB linked (its default), 256 KB / 1 MB / 4 MB blocks,
  block checksums, levels 9 and 12, stored blocks, empty, two frames,
  skippable frames, 12 short frames (XXH32 tails), legacy with two blocks,
  legacy followed by a frame, legacy with zero padding, `.tar.lz4`,
  `.cpio.lz4`, an initramfs. Damaged copies: a flipped byte, cut off, wrong
  content / header / block checksums, junk; a dictionary frame by hand (with
  `xxh32` in `run_tests.py` for its header byte). Ours is decompressed by the
  Python module (and the legacy one block by block), every level round trips
  through sizes around the 12-byte end rules.

## lzip (`lib/lzip.js`)
- Our own, decode only (~120 lines), on `lib/lzma.js`: an lzip member is
  a 6-byte header (`LZIP`, version 1, a coded dictionary size: 2^n less
  0-7 sixteenths of it, 4 KB to 512 MB), LZMA1 with lc 3 / lp 0 / pb 2
  that always ends with an end marker, and a 20-byte trailer (CRC-32 of the
  data, data size, member size). `lzmaRaw` reads ahead of the data's end,
  so it now tells the caller (`onEnd(used)`) how many bytes the LZMA data
  took, and the trailer is read from there. All three trailer fields are
  checked.
- Several members end to end (`lzip -b`, `cat a.lz b.lz`). Bytes after the
  last member that don't start another one are ignored, as lzip does.
  Version 0 (lzip before 1.4, a 12-byte trailer) is refused by name; its
  magic isn't routed (sniffType wants version 1), and `file` names it.
- A cut-off file shows up as corrupt LZMA (the decoder reads zeros past the
  end), so an LZMA error once the input has run out is reported as "cut off".
- **Info without decompressing:** `lzipInfo(blob)` walks the trailers back
  from the end, as `lzip -l` does: members, size, the largest dictionary.
  With trailing data the walk fails and the size is unknown.
- `.tar.lz` / `.cpio.lz` go through `lib/decompress.js` (`'lzip'`).
  `.tlz` stays unxz's by name (tar.lzma, its older meaning); a `.tlz` that is
  lzip goes by content. `.tlz` -> `.tar` either way.
- Speed: the LZMA decoder's (see xz, above). Runs in a Web Worker.
- Tests: members built by hand with Python's `lzma` (raw LZMA1, which
  writes the same bytes as lzip 1.23 and always an end marker): 1 MB and
  4 KB dictionaries, random data, empty, a picture, three members (one
  empty), trailing data, `.tar.lz`, `.cpio.lz`. With the `lzip` tool
  installed (CI), `lzip -t` checks those, and it makes `-9`, `-0`, `-b`
  (three members) and random fixtures. Damaged copies: a flipped byte, cut
  off, a wrong CRC, a wrong member size, version 0.

## lzop (`lib/lzop.js`)
- Our own, decode only (~170 lines), on `lib/lzo.js`. There's no spec: written from
  lzop 1.04's source (`lzop.c`, `p_lzo.c`). Numbers are big-endian.
- **Header:** a 9-byte magic number, then versions, method, level, flags, the
  filter if there is one, mode, time, name, and a checksum of all that (Adler-32, or
  CRC-32 if a flag says so). Before lzop 0.94 (header version `0x0940`) there's no
  "needs version", level or high half of the time.
- **Blocks:** size, packed size, checksums, data; a size of 0 ends the part. A
  stored block (the two sizes are equal) leaves out the checksum of its packed
  data, whatever the flags say. lzop writes 256 KB blocks; we take up to 64 MB, the format's limit.
- **Filters** (`--filter=1` to `16`, for sound samples and the like): each byte less the one N before it,
  within a block. The data's checksum is of the unfiltered bytes.
- **An extra header field** is skipped, as lzop does. No version writes one.
- **Several files in one** (`lzop a b -o x.lzo`) are joined, as `lzop -dc` does, and
  the panel says so. What follows the last part is ignored, also as lzop does; the
  panel says how much. A missing end mark is "cut off".
- **Info without decompressing:** `lzopInfo(blob)` walks the block headers for the size.
- The kernel's lzo initramfs is this format, so `uncpio` reads one.
- Runs in a Web Worker: ~70 MB/s in Node.
- `.tar.lzo` / `.tzo` / `.cpio.lzo` go through `lib/decompress.js` (`'lzop'`).
- Tests: `lzop_file` in `run_tests.py` around `liblzo2`'s blocks, a small file from the real
  lzop, and lzop's own check and files when it's installed.

## Unix compress (`lib/compress.js`)
- Our own, decode only (~130 lines). A .Z file is `1f 9d`, a byte with the most
  bits a code can have (9 to 16) and the block mode flag (0x80), then LZW codes,
  LSB-first, from 9 bits. Not TIFF's LZW (MSB-first, one code early) or GIF's
  (no padding).
- **Padding:** codes come in groups of 8. When the width changes or code 256
  clears the table, the rest of the group is skipped. Groups are counted from
  the last change of width, not from the start of the file.
- **After a clear** the next code still adds a string, in place 256, which nothing
  can use. So real strings start at 257 as they do at first.
- **`-b 9`:** `compress` goes to 10-bit codes once the table is full, though
  the header says 9, and gzip follows it. So do we. 7-Zip stays at 9 bits and
  can't read such a file.
- **No size, checksum or end mark.** What's left after the last code is less than
  a byte, so 8 bits or more means "cut off". A code past the table is "corrupt".
- Strings are written backwards into the output, using a stored length for each
  code. Runs in a Web Worker: 1.2 MB in ~50 ms in Firefox.
- `.tar.Z` / `.taz` / `.cpio.Z` go through `lib/decompress.js` (`'compress'`).
- Tests: `compress_z` in `run_tests.py`, checked with `gzip -d` and 7-Zip.

## bzip2 (`lib/bzip2.js`)
- Our own decoder, decode only (~400 lines). There's no spec: written from
  the format with bzip2 1.0.8's `decompress.c` / `huffman.c` as the
  reference, and it makes the same checks (code lengths 1-20, 2-6 tables,
  selectors past 18002 read and ignored, runs capped at 2M, origPtr, a
  block ending in 4 equal bytes with no count). Huffman tables are built
  the way `BZ2_hbCreateDecodeTables` builds them, plus a 10-bit lookup
  table for the short codes.
- **Bits:** blocks aren't byte-aligned, so one MSB-first bit reader runs over
  a whole stream. It reads 1 MB at a time and refills between 50-symbol
  groups. Past the end of the data it reads zeros; any error raised once the
  bits used go past the end is reported as "cut off" (zeros look like long
  RUNA runs first).
- **Checks:** each block's CRC and the stream's combined CRC, CRC-32
  MSB-first (poly `0x04c11db7`, not the reflected zip one, so not
  `lib/crc32.js`). Output of a block is passed on before its CRC is checked
  (as unzstd does with its checksum).
- **Streams:** several end to end (pbzip2, `cat a.bz2 b.bz2`), with
  different block sizes. Zero padding after the last is ignored; other junk
  is an error (`bzip2 -d` warns and goes on; we follow gzip's rule).
- **Randomised blocks** (bzip2 0.9.0 / 0.9.5 set the bit for very
  repetitive input; 1.0 never writes it) are refused by name rather than
  carrying the 512-entry table.
- Memory: a 4-byte-per-symbol array of the block size (3.6 MB for `-9`),
  kept across blocks. Output comes out in 256 KB chunks, so a block of runs
  (up to ~46 MB) never sits in memory at once.
- **Speed:** ~17 MB/s of output in headless Firefox, ~27 MB/s in Node
  (bzip2 itself: ~55 MB/s). Most time is the inverse-BWT walk (random
  reads over the block) and the symbol loop.
- Fuzzed with single bit flips against `bzip2 -d` 1.0.8 (~1400 cases): the
  output never differs, and the only file bzip2 accepts that we refuse is
  one whose flip set the randomised bit.
- `.tar.bz2` / `.cpio.bz2` go through `lib/decompress.js` (`'bzip2'`), and
  un7z decodes the BZip2 method (`040202`) with `bunzip2Chunks`.
  `bzip2.js` is imported only when a bzip2 is opened.
- Output name: `.bz2` / `.bzip2` / `.bz` stripped, `.tbz` / `.tbz2` / `.tb2`
  -> `.tar`, a name with no other extension gets one from the content.
- Tests: the `bzip2` tool makes the fixtures (skipped without it): -9 and
  -1 (32 blocks), random data, empty, one byte, runs of every length to 300
  plus a 1 MB zero run, a PNG, two streams, zero padding, `.tar.bz2`,
  `.cpio.bz2`, and in 7z (libarchive and 7-Zip). Damaged copies: a flipped
  byte, cut off, block CRC, stream CRC, junk after the end, the randomised
  bit.

## 7z (`lib/7z.js`, `lib/7zcrypt.js`, `lib/bcj2.js`, `lib/ppmd.js`, `lib/filters.js`)
- Our own reader, from 7-Zip's `7zFormat.txt`, on `lib/lzma.js`. The
  32-byte start header gives the place of the header at the end; listing
  reads only that. The header is usually itself compressed (an "encoded
  header": a small folder, decoded first). Start header, header and file
  CRC32s are all checked.
- **Folders:** one compressed stream each, holding one file or many (a solid
  archive: 7-Zip's default). Reading one file decodes its folder from the
  start up to it, like a .tar.gz; `sevenZipWalk` decodes each folder once
  for "extract all". Coders are simple ones (one in, one out) in a chain, or a tree when there's a BCJ2:
  LZMA (`lzmaRaw`, the size comes from the folder), LZMA2, PPMd (`ppmdChunks`), Deflate (native
  `deflate-raw`), Deflate64 (`inflateChunks`), BZip2 (`bunzip2Chunks`), Copy, zstd (the 7-Zip-zstd fork), behind the BCJ
  and Delta filters (`lib/filters.js`, shared with xz). ARM64 and RISC-V can have a start in their properties.
- **Refused by name** (the archive still lists; the status line says which
  method): Brotli and LZ4, from forks of 7-Zip.
- **PPMd** is variant H, the same model as RAR's, in `lib/ppmd.js`. Only the range coder differs: `Ppmd7z`
  has no `low`, and for a choice of two it rounds another way. Mixing them up gives wrong bytes, not an error.
  - The coder's properties are the order (2 to 64) and the memory. The memory must be exactly what the packer
    had: when it's full, both sides start the model again at the same byte.
  - 2 GB or more is refused: offsets into the memory go through `>>`, which is signed.
  - `symbol` can't wait for input, so `ppmdChunks` keeps 1 KB ready, more than one byte of output can use.
- **BCJ2** (`lib/bcj2.js`) has four inputs, each with its own coders behind it: the code
  without its branch addresses, the CALL addresses, the JMP and Jcc addresses, and a
  range-coded bit for each of those opcodes that says if its address was taken out.
  - Addresses are stored absolute and big-endian. They're made relative to the next
    instruction, counted from the start of the folder, not of the file.
  - The bit's probability depends on the byte before an E8; E9 has one, and all Jcc share one.
  - Input is read only as it's needed, so the four decoders keep in step.
  - A folder's header is refused unless each input has exactly one source, so a damaged one can't make a loop.
- **Encryption** is one more coder, AES-256-CBC, next to the packed data. Its
  properties hold the number of rounds, a salt (7-Zip writes none) and an IV.
  - The key (`lib/7zcrypt.js`) is one SHA-256 over the salt, the UTF-16 password
    and a counter, 2^19 times over: about 0.1 s. Over 2^24 is refused, as 7-Zip
    does; 63 means no hashing. Keys are kept for each salt and password.
  - `decrypted` in `lib/rarcrypt.js` does the rest, in the folder's worker. The
    data is filled up to 16 bytes, so the coder's output is cut at its stored size.
  - **Nothing says if a password is right.** So `prove` decodes a small file (in the
    first 4 MB of its folder) and checks its CRC before anything is shown or written. It tries
    up to three folders, so one damaged file doesn't make the right password look wrong. With
    no file to try, an error later says "wrong password, or the archive is corrupt".
  - With `-mhe` the header is encrypted too: `read7z` throws an error with
    `password` set, and the panel asks before the list. Opening it is the proof.
- **Entries:** names are UTF-16; `\` becomes `/` (Windows-made archives).
  Empty-stream entries are folders unless marked as empty files; anti items
  (deletion markers) are left out. A symlink (p7zip / libarchive store the
  Unix mode in the attributes' high 16 bits) has its target as data: it's
  read at listing when it's within the first 4 MB of its folder, otherwise
  it shows as `?`. Links aren't extracted, like tar's.
- Split archives (.7z.001, …) are the file cut into pieces. The shell joins them: see
  [command-line.md](command-line.md), "Split files".
- Not read: external / additional streams, ctime / atime.
- Tests: libarchive through `ctypes` (LZMA, LZMA2, Deflate, store, BZip2), a hand-built archive (`hand7z` in `run_tests.py`: BCJ +
  LZMA2 and Delta + LZMA1 from liblzma's raw encoder, three folders, an
  empty file), damaged copies (data, header CRC, cut off), AES and Brotli
  coders, every BCJ filter (`branches.7z`), a short PPMd stream that 7-Zip packed (and damaged ones), and an empty archive. With the 7-Zip command line installed (CI:
  p7zip-full) also its defaults, -mx=9, non-solid with a plain header,
  LZMA, BCJ, Delta, Deflate, Copy, BZip2, PPMd and AES (data, and names with -mhe).
  By hand (`lock7z`, with `openssl`): a salt and an IV, no hashing, zstd, an encrypted
  list with and without a CRC, a file too small to test the password on, a damaged one.
- `lzmaRaw` stops with an error when a match runs past the stated size. Until
  2027-01-01 it looped for ever on such a (damaged) file.
- **Permissions** (`mode`) come from the top half of the attributes, when bit 0x8000 says it's a Unix mode.

## base64 (`lib/base64.js`)
- Encoder: standard alphabet, 76-column lines plus a final newline, byte for
  byte the same as GNU `base64` (`wrap: 0` = `base64 -w0`, no newline).
- Decoder: standard and URL-safe alphabets, whitespace ignored, padding
  optional, concatenated padded inputs accepted, a leading
  `data:…;base64,` prefix skipped (even split across chunks; a data: URL
  that isn't base64 is an error). Errors give the byte offset:
  `not base64: unexpected '<' at byte 0`. PEM `-----BEGIN` lines are rejected.
- `Uint8Array.prototype.toBase64` / `fromBase64` are deliberately not used:
  one table-based code path means the tests cover every browser.
- unbase64 decodes the first 64 KB when a file arrives, to reject non-base64
  before saving. Output name: `.b64`/`.base64` stripped; otherwise the
  extension comes from the decoded bytes or the data: URL's mime type.
- Decoder output names (unbase64, unhex) all use `lib/magic.js`
  `decodedName(fileName, exts, type)`.

## uu (`lib/uu.js`)
- `uuEncode(stream, { name, mode })`: `begin 644 name`, 45-byte lines,
  "`" for zero, a "`" line, `end`. Byte for byte the same as GNU sharutils
  `uuencode` (tested against Python's `binascii.b2a_uu(backtick=True)`).
  A name with a line break is an error (the op replaces CR/LF with `_`).
  The op's `[name]` option sets it (`uuencode file name`); the output file is
  still `<file>.uu`.
- The decoder is an **archive reader**, because one input (an email, a news
  post) can hold several `begin … end` blocks with other text around them.
  `readUu(file)` scans the whole input once and lists
  `{ name, size, mode, base64, start, end }`; `openUuEntry(file, entry)`
  decodes the byte range `start..end` through `Blob.slice`. The `uudecode`
  op is `archiveOp` with `sizeLabel: 'decoded'`.
- Lenient like GNU `uudecode`: "`" or space for zero, CRLF, trailing spaces
  stripped (missing characters count as zero), extra characters after a
  line's data ignored, the `end` line may be missing after the zero-length
  line. `begin-base64` blocks (`uuencode -m`, ended by `====`) are decoded
  with `lib/base64.js`. Names are UTF-8 if valid, else Latin-1. The mode is
  read but not applied.
- Errors give the line: `not uuencoded: unexpected 'h' on line 2`,
  `x.bin: cut off (no 'end' line)`, `not uuencoded: no 'begin' line`.
- Routing: `sniffFile` returns `uu` for a file whose first line is a
  `begin[-base64] <octal> name` line. An email with headers first isn't
  sniffed; it goes by name (`.uu`, `.uue`) or by running `uudecode`.

## hex (`lib/hex.js`)
- `hexEncode`: the `xxd` format, byte for byte (tested against the
  real `xxd`): 8-digit offset (more above 4 GB, like `%08lx`), 16 bytes a
  line in 2-byte groups, two spaces, the text column (`.` for non-printable).
  `{ cols, group, upper, plain }` are xxd's `-c` (1–256), `-g` (0 or more
  than cols: one group), `-u` (hex digits only; the offset stays lower case)
  and `-p` (30 bytes a line by default). The text column starts where xxd.c
  puts it: `2 + ((2g + 1) × cols − 1) / g` after the `: `. `offset` is the
  first line's offset: the op's `-s` (a slice of the file; negative counts
  from the end, as xxd does on a file) and `-o` (added to what's shown) set
  it, and `-l` ends the slice (`hexRange` in `ops/hex/op.js`). Numbers are
  decimal or `0x` hex; xxd's leading-zero octal isn't copied.
- `hexDecode` (like `xxd -r`) picks the format from the first non-blank line
  (`hexFormat`):
  - **xxd**: `offset:` then hex groups, any `-c` / `-g`, upper or lower case.
    Two spaces end the hex area (the text column is ignored). A forward jump
    in the offset is filled with zeros, as `xxd -r` does, up to 1 GB;
    an offset going backwards is an error (xxd would seek back).
  - **hexdump**: `hexdump -C`, and the site viewer's Hex mode (same layout).
    Two-digit tokens up to the `|` text column. `*` lines are expanded from
    the next offset; the final offset-only line is checked against the size.
  - **plain** (`xxd -p`, or any hex digits): whitespace ignored, but each
    run between whitespace must have an even number of digits, so `od -x`
    or plain `hexdump` (7-digit offsets, byte-swapped words) is rejected
    instead of silently misread. No `0x` prefixes or commas.
  - Intel HEX (lines starting `:`) gets its own error: it's firmware, not a dump.
- Errors give the line: `not hex: unexpected 'x' on line 2`,
  `not hex: odd number of digits (7) on line 1`.
- unhex decodes the start when a file arrives (rejects non-hex before
  saving) and names the format. Output name: `.hex`/`.xxd` stripped, else
  the extension of the decoded content. The size shown is an estimate from
  the format's line length.
- Routing: `sniffFile` returns `hex` for a first line like xxd
  (`00000000: 48…`) or hexdump -C (`00000000  48 …`). Plain hex isn't
  sniffed (too easy to mistake for text); it goes by name or by running `unhex`.

## Text encodings (`lib/textenc.js`)
- One `encode` and one `decode` command with a **Format** select
  (`transformOp` `choice`), instead of eight commands. base64, hex and
  uuencode keep their own commands. `ENCODINGS` is the list: base32,
  base32hex, ascii85, quoted-printable, URL (`%20`), form (`+` for space).
- Encoders match the usual tools byte for byte (tested): base32 / base32hex
  like GNU `basenc` (76 columns, final newline); ascii85 like Python's
  `a85encode(wrapcol=76, adobe=True)` (`<~ ~>`, `z` for four zero bytes, the
  delimiters count toward the 76) plus a final newline; URL like
  `quote(safe='')` / `quote_plus` (only `A-Z a-z 0-9 - . _ ~` kept, no newline).
- Quoted-printable is our own (Python's `b2a_qp` isn't a spec to copy): `\n`
  stays a hard line break, everything else not printable (`\r` too), `=`,
  and a space/tab before a line break become `=XX`, so any binary file
  round-trips exactly. Lines are at most 76 with the soft-break `=`, an
  escape is never split, and if the input has no final newline the output
  ends with `=\n` (decodes to nothing). Tested by Python's `a2b_qp` and `quopri`.
- Decoders are lenient: base32 takes lower case, whitespace, missing or
  concatenated padding; ascii85 takes or skips `<~ ~>`, reads `z` and `y`
  (btoa: four spaces), rejects groups over 2^32 and anything after `~>`;
  qp keeps a `=` that isn't an escape (like Python), `=` + spaces + line
  break (LF or CRLF) is a soft break, trailing whitespace is kept; URL keeps
  a bad `%`, `+` is a space only in form, and line breaks at the very end
  are dropped (an editor's final newline). Errors give the byte offset.
- `detectEncoding` guesses from the first 4 KB when a file arrives and sets
  the select (the user can change it, and the file is checked again):
  `<~` -> ascii85; only `A-Z2-7=` -> base32; only `0-9A-V=` -> base32hex;
  every `=` an escape or soft break -> qp; only URL characters and every
  `%` an escape -> url (form if there's a `+`); 40+ characters of the
  ascii85 range with no spaces and some punctuation -> ascii85. Plain text
  is none of them ("format not recognised: pick one"). Not used for routing:
  `decode` gets files by name (`.b32 .base32 .a85 .ascii85 .qp .urlenc`) or
  while it's running.
- Output names: encode adds the format's extension; decode strips it, else
  uses the decoded content's type (`lib/magic.js` `decodedName`).

## tar (`lib/tar.js`)
- Reads ustar, pax (`x`, global `g`: path, linkpath, size, mtime), GNU long
  names (`L`/`K`) and base-256 numbers. Every header's checksum is checked
  (unsigned or signed sum). Stops at the first zero block; a missing
  end-of-archive is tolerated, data cut off is an error.
- Only regular files (and unknown types, as Python's tarfile does) have data
  blocks. Symlinks / hard links are listed with their target, not extracted.
  Folder names are given without the trailing `/`.
- Plain .tar: random access through `Blob.slice`, read ahead in 64 KB
  windows so 70,000 small entries don't each cost a slice. .tar.gz: a
  stream only, so `readTar` decompresses it once to list it,
  `openTarEntry` decompresses up to the entry, and `tarWalk` reads every
  entry in one pass (the archive UI's `each()`, for "Extract all").
- `createTar`: parent folder entries first, mode 644/755, uid/gid 0, mtime
  from the File. Padded to 10 KB records like GNU tar. `tar` gzips the
  stream with `lib/gzip.js` when its box is ticked (default). Three formats
  (`tar -H` / `--format`, `TAR_FORMATS`):
  - `pax` (default): ustar headers, plus a pax header when the name doesn't
    split into ustar prefix 155 + name 100, isn't ASCII, or the size is 8 GB
    or more. The pax header is named `././@PaxHeader`, as Python's tarfile
    names it: 7-Zip before 22.00 applies only that name, and lists GNU tar's
    `PaxHeaders/<name>` as a file instead (checked with 7-Zip 21.07).
  - `ustar`: no extra headers. UTF-8 names go in the name fields as they are
    (as GNU tar does). A name that doesn't split, or a file of 8 GB or more,
    is refused before anything is written, naming the first one.
  - `gnu`: GNU tar's default: `ustar  \0` magic, no prefix field, a
    `././@LongLink` (`L`) entry before a name over 100 bytes, base-256 sizes
    from 8 GB.
  - Tests check all three with Python's tarfile, GNU `tar -t` and `7zz l`.

## ar (`lib/ar.js`)
- Reads every common name style: GNU/SysV (`name/`, a `//` long-name table
  referenced as `/123`, `/` and `/SYM64/` symbol tables), BSD/macOS (`#1/N`:
  the name is the first N bytes of the data, NUL-padded; `__.SYMDEF…`
  tables), and plain space-padded names (old BSD, dpkg's .deb members).
  `readAr` returns `{ entries, symbols, flavor }`. Symbol tables and other
  `/…` members (Windows `/<ECSYMBOLS>/`) are skipped, not listed. Thin
  archives (`!<thin>\n`) are rejected: their members are other files.
- Random access with `Blob.slice`; headers are read ahead in 64 KB windows.
  A stray newline or padding after the last member is tolerated.
- `createAr`: GNU style, like `ar rc`. ar has no folders, so only the last
  part of each path is stored (`arNames`); two files with the same name are
  an error rather than a silently shadowed member. Names over 15 bytes go in
  the `//` table. uid/gid 0, mode 100644, the file's mtime. No symbol table
  (the linker wants one for object files: run `ranlib` on the result).
  Size limit 10 GB per member (the header's 10 decimal digits).
- .deb: an ar of `debian-binary`, `control.tar.*`, `data.tar.*`. dpkg reads
  GNU-style names (tested with `dpkg-deb`), so `ar` can repack one if the
  files are listed in that order. unar opens any .deb; untar opens its
  `data.tar.gz`, `data.tar.xz` or `data.tar.zst`.
- Error messages: `not an ar archive`, `corrupt ar header at byte N`,
  `ar archive is cut off`, `bad long name reference at byte N`.

## cpio (`lib/cpio.js`)
- Reads newc (`070701`, hex fields, header+name and data padded to 4),
  newc+crc (`070702`, read the same way; the checksum isn't checked), odc
  (`070707`, octal, no padding) and old binary (16-bit words, either byte
  order, padded to 2). `readCpio(blob, { start })` returns `{ entries,
  compressed, parts, formats, trailing, trailingType, error }`. Names lose a
  leading `./` or `/`; the `.` entry is dropped.
- Ends at `TRAILER!!!`. Zero padding after it is skipped and another cpio
  straight after it is read too, so an initramfs that is several archives end
  to end (CPU microcode first) lists them all.
- **Initramfs:** compressed data after an uncompressed cpio (gzip, xz,
  legacy lzma, zstd, bzip2, lz4 or lzop, sniffed by magic number) is the real initramfs
  after the microcode. It's read as a second **part**: `parts` is `[{ start,
  compressed, first, count }]`, and each entry has `part`. `openCpioEntry`
  and `cpioWalk` take `{ parts }` (the older `{ compressed }` still works for
  one part). Inside a compressed part, only another cpio can follow: the
  decoders don't say where their input ended, so a third compressed part
  (the kernel allows several) is not found. Data that isn't read is counted
  in `trailing` (`trailingType` is gone: an lz4 part, the kernel's legacy
  format, is now read like the others). If a second part breaks partway
  (cut off, corrupt), its entries so far are kept and `error` says why
  (`the gzip-compressed part at byte 5120: cpio archive is cut off`), and
  the walks stop after the listed entries, so "Extract all" still works.
  Compressed data that isn't a cpio stays `trailing`, as before.
- Inode numbers restart in each archive, so hard-link groups are keyed by
  part and archive number too.
- Hard links: newc (GNU cpio, the kernel) stores the data once, in the last
  entry of the group; the others have size 0 and are listed as links to it
  (kind `link`), like tar's hard links. odc stores the data every time, so
  each is a plain file. Symlinks: the target is the entry's data, read into
  `link`. Devices, FIFOs and sockets get `special` (`'fifo'`, …): listed,
  not extracted. `core/archive.js` handles `special` for every archive op;
  untar sets it for tar devices and FIFOs too.
- Plain .cpio: random access (`Blob.slice`). .cpio.gz: a stream, read like a
  .tar.gz (`openCpioEntry` decompresses up to the entry, `cpioWalk` is the
  one pass for "Extract all"). Both use `lib/source.js`, shared with tar.
- `createCpio`: newc like `find . | cpio -o -H newc`, parent folders first,
  mode 644/755, uid/gid 0, the file's mtime, inode numbers counted from 1,
  padded to 512 bytes. 4 GB per file (8 hex digits). `cpio` gzips it with
  the checkbox (off by default), which is the form `initramfs` takes.
- Routing: `cpio` (sniffed from the ASCII magics only: two bytes of binary
  magic would catch random files), `cpio.gz` (and .xz, …) and `rpm` all open
  in `uncpio`.
- Error messages: `not a cpio archive`, `corrupt cpio header at byte N`,
  `cpio archive is cut off`, and `rpm's stripped cpio (used for files over
  4 GB) isn't read` for the `07070X` magic.

## rpm (`lib/rpm.js`)
- `uncpio` opens .rpm packages: `readRpm` reads the 96-byte lead, the
  signature header (padded to 8 bytes) and the main header, and gives the
  payload's offset, which goes to `readCpio(blob, { start })`. The payload is
  a newc cpio, compressed or not; its compression is sniffed from its magic
  number, not taken from the header's `PAYLOADCOMPRESSOR` (that's only
  reported). The status line shows `rpm name-version-release.arch`.
- Only a few string tags of the main header are read (name, version,
  release, epoch, arch, payload format and compressor). Signatures and
  digests are not checked. The file list in the header isn't used: the
  cpio has the names, modes and times.
- Refused: delta rpms (`drpm` payload), lead versions before 3, other
  payload formats. Packages with files over 4 GB use rpm's stripped cpio
  (`07070X`, metadata only in the header): refused by name.
- Tests: rpms built by hand (`make_rpm_fixtures`: no rpmbuild needed) with
  xz, zstd, gzip and plain payloads. 7-Zip and libarchive read them too.

## hash (`lib/hash.js`, `lib/crc32.js`)
- Pure-JS streaming CRC-32, MD5, SHA-1, SHA-256, SHA-384, SHA-512. All
  ticked algorithms are fed from one read of the file (`hashStream(stream,
  ids, { signal })` -> `{ id: hex }`), so a multi-GB file never has to fit in
  memory. `crypto.subtle.digest` isn't used: it needs the whole file in
  memory and has no MD5 / CRC-32.
- SHA-2 constants are computed at load with exact BigInt square / cube
  roots of the primes (no hand-typed tables). SHA-384/512 run on 32-bit
  hi/lo halves.
- CRC-32 is slicing-by-8 (`lib/crc32.js`, shared with zip).
- Speed in Firefox (MB/s): CRC-32 ~670, MD5 ~300, SHA-1 ~210, SHA-256 ~160,
  SHA-384/512 ~65. A 4 GB file is ~25 s of SHA-256. Ticking several boxes
  adds up (one pass, but each hash does its own work).
- Lists: `formatSums(rows, ids)` writes `sha256sum` lines for one algorithm
  (SFV `name HEX` for CRC-32) and tagged `SHA256 (name) = hex` lines for
  several (read by `sha256sum -c` per algorithm, `cksum -c` in coreutils 9+,
  `shasum -c`). Names with `\` or a line break get coreutils' leading-`\`
  escapes. `parseSums(text, hint)` reads all three styles; the algorithm of
  an untagged line comes from its hash length (the file's extension breaks
  no ties: lengths are unique). BLAKE2 and other unknown lines are counted
  as skipped. `b2sums` is not taken as a list (its 128-digit lines would look
  like SHA-512).
- The op treats a dropped file as a checksum list when `sumsFileAlgo(name)`
  matches (`*.sha256`, `SHA256SUMS`, `CHECKSUMS`, `*.sfv`, …), it's at most
  16 MB, and at least one line parses. Otherwise it's hashed like any file.

## Images (`lib/image.js`)
- **The browser's codecs, no library.** `convertImage(blob, { type })`:
  `createImageBitmap` (with `imageOrientation: 'from-image'`, so EXIF
  rotation is applied), an `OffscreenCanvas` the same size, then
  `convertToBlob`. Both work in a worker, so it runs as the `image` task in
  `lib/tasks.js`. JPEG, BMP and PPM get white behind the image first
  (`alpha: false` context), or the `background` colour (`convert -b`), which
  flattens any output: on the canvas with a `fillRect` first, for our own
  writers through `flatRows` (and for ICO, the padding square too). A CSS
  colour name is turned into RGB by a 1×1 canvas (`colourRgb`; it works in a
  worker). Plan and later phases (TIFF, crop, animated GIF):
  [../todo/images.md](../todo/images.md).
- **`convertToBlob` never fails for a type it can't write:** it returns a PNG.
  `canWrite(mime)` encodes a 1×1 canvas once per type and compares the
  result's type, and `convertImage` checks the real result too. Firefox 159
  writes PNG, JPEG, WebP and BMP, not GIF or AVIF (GIF is ours, below).
- **BMP is ours** (24-bit, bottom-up, BITMAPINFOHEADER): Chrome's canvas
  doesn't write BMP, and ours is the same everywhere.
- **Our own formats (`lib/imagefmt.js`)** work on RGBA pixels, with no
  canvas or DOM. `WRITERS[id](rows, width, height, bg)`: BMP, TGA (32-bit
  BGRA, uncompressed, top-left origin, TGA 2.0 footer), QOI (the reference
  encoder's choices byte for byte; the header says 4 channels only if a
  pixel isn't opaque), PPM (P6, 8-bit) and GIF (below). `rows(top, n)` is called 256 rows
  at a time, so a canvas is read back in strips rather than all at once.
  BMP and PPM flatten alpha onto `bg` themselves. `READERS[id](bytes,
  check)`: QOI, PNM (P1-P6, ASCII and binary, any maxval up to 65535,
  comments; P7 PAM with 1-4 channels) and TGA (types 1-3 and their RLE
  forms 9-11; 8/15/16/24/32-bit, colour maps, any origin). They return the
  pixels; `convertImage` writes them straight out with one of ours (exact,
  transparent pixels' colours included) or turns them into an ImageBitmap
  for the browser's encoders. A cut-off file decodes as far as it goes.
- **GIF is ours** (GIF89a, one frame, a global palette; animations: "Writing
  an animated GIF" below, from the same `gifColours` and `gifData`): `rows` is read
  twice. First pass: the exact colours (up to `colours`, 256 unless `-c`
  says fewer; transparent counted as one) and a 5-bit-a-channel histogram.
  That many or fewer: that palette, every pixel exact. More: `medianCut` on
  the histogram (split the most crowded box along its longest side at the
  median; after half the colours, the most crowded × largest box; each
  colour the mean of its pixels), then serpentine Floyd-Steinberg
  dithering, or with `--no-dither` (`dither: false`) each pixel's nearest
  colour alone. The nearest colour is weighted 2:4:3 for R:G:B and cached
  by 6 bits a channel. Alpha under 128 is the
  transparent index (a graphic control extension), anything else solid in
  its own colour; `-b` flattens first, as for the others. LZW: variable
  codes from `minSize + 1` bits, widened when the next code reaches `1 <<
  size`, a clear code when the table holds 4096; the dictionary is an
  open-addressed hash of `prefix << 8 | index`. The data goes out in
  255-byte sub-blocks as it fills. At most 65535 pixels a side.
- **ICO is put together in `lib/image.js`:** a PNG per size (16, 32, 48,
  256, up to the image's longer side; a smaller image gives one icon its own
  size), centred on a transparent square when it isn't one. PNG entries are
  what every browser and Windows since Vista read. `scaled(src, w, h)`
  shrinks by halves before the last step, since one big `drawImage` step
  skips pixels (a 1-pixel checkerboard comes out grey, as it should, not
  black or white); it's there for resize too.
- **Sniffing:** QOI has a magic number (`qoif`, in `sniffType`). ICO, PNM
  and TGA don't, so `sniffImage` in `lib/image.js` checks them: PNM by its
  `P1`-`P7` header, TGA by a plausible header plus the TGA 2.0 footer
  (`TRUEVISION-XFILE.`) or a `.tga` name. TGA alpha: a 32-bit TGA (or one
  with 16-bit pixels and an alpha bit in the descriptor) has alpha unless
  every alpha byte is 0, which some writers leave. With no colour map its
  three header fields mean nothing, and some writers leave junk there: ignored.
- **TIFF is ours (`lib/tiff.js`, `lib/ccitt.js`)**, loaded only when a
  TIFF turns up (Firefox and Chrome don't decode TIFF; Safari does, but ours
  is used everywhere so the result is the same). `readTiff(bytes, check, page)`
  reads the first image (IFD0) of a TIFF or BigTIFF, or the page asked for
  (`frames`, `convert -f`), either byte order:
  strips or tiles, chunky or planar, 1-32 bits a sample (unsigned, signed;
  32 / 64-bit float, clamped to 0-1), WhiteIsZero / BlackIsZero grey, RGB,
  palette (16-bit entries `>> 8`), CMYK (naive `(255 - c)(255 - k)`), YCbCr
  inside JPEG only, alpha from ExtraSamples (premultiplied undone; an
  unspecified extra sample after grey or RGB counts as alpha), FillOrder 2,
  and the Orientation tag (applied, like EXIF orientation). Compression:
  none, LZW (MSB-first with early change; old-style pre-6.0 LZW refused),
  Deflate (8 and 32946, native `DecompressionStream('deflate')`), PackBits,
  JPEG (7: each strip or tile, with JPEGTables spliced in front, through
  `createImageBitmap`, so the browser does YCbCr), LZMA (libtiff writes .xz
  streams: `lib/xz.js`), zstd (`lib/zstd.js`), and CCITT RLE / G3 (1D, 2D,
  EOLs with or without fill bits) / G4 in `lib/ccitt.js` (bits are 1 for a
  black run, then Photometric says which is white, as libtiff does).
  Predictors 2 (8 / 16 / 32-bit) and 3 (floating point: byte planes, most
  significant first). Refused with the reason, before decoding (`imageInfo`
  throws it, so the op rejects the file): JPEG 2000, WebP, JPEG XL, LERC,
  old-style JPEG (6) kept as tables and strips, CIELab / LogLuv / camera CFA data, mixed sample sizes.
  A cut-off strip decodes as far as it goes; a missing one is black.
  `tiffInfo(blob)` reads the IFDs with `Blob.slice` (libtiff writes them
  after the image data, so the first 1 MB isn't enough): size after
  orientation, alpha, depth, pages (IFDs chained, counted to 1000), EXIF /
  GPS / XMP / IPTC / Photoshop / text tags / ICC. A camera raw (DNGVersion
  or SubIFDs, or a Canon .cr2: `CR` at byte 8) is read as its IFD0 preview and `imageNotes` says so. ICC
  profiles aren't applied: the note says colours aren't converted.
  `writeTiff(rows, w, h)`: 8-bit RGB (RGBA with unassociated alpha if any
  pixel isn't opaque), little-endian, LZW with predictor 2 in 256-row
  strips, the IFD at the end. The LZW encoder follows libtiff: widen when the
  next code passes `2^width - 1`, clear at 4094, and count the decoder's
  extra entry before the end code. ~0.6 s each way for 12 megapixels in Node.
- **Old-style JPEG (6) that is one whole JPEG file** is read, by `wholeJpeg`
  in `lib/tiff.js`: from tag 513 (JPEGInterchangeFormat), or the only strip,
  it walks the markers and needs a size and image data before the end. The
  JPEG's header gives the size, channels and depth, as the TIFF's tags may be
  missing. A .cr2 has four IFDs: the full-size preview (a strip), the 160 × 120
  thumbnail (513 / 514 and nothing else), a small uncompressed 16-bit RGB
  image, and the sensor's data (lossless JPEG, SOF3: refused, and its size is
  from the tags, since the JPEG's is two samples wide). EXIF blocks are cut out
  before `createImageBitmap`, which would turn the image itself.
- **cr3 (`lib/cr3.js`)**, loaded only for one (`ftypcrx ` in `sniffType`, before
  mp4). Boxes, as in an MP4. `cr3Images(blob)` lists, largest first:
  - the full-size JPEG: the `trak` in `moov` whose `stsd` entry is `CRAW` without a
    `CMP1` box (those with one are raw data). Size in `stsz`, place in `co64`.
    The entry's width and height are 32 bytes in. A `CTMD` track is the camera's settings.
  - `PRVW`, 8 bytes into the top-level `uuid` box `eaf42b5e…`: width and height
    at 6, length at 12, the JPEG at 16.
  - `THMB`, in the `uuid` box `85c0b687…` in `moov`: width and height at 4, length at 8, the JPEG at 16.

  Beside `THMB`, `CMT1` to `CMT4` are small TIFFs: IFD0 (with the Orientation, for every
  image), EXIF, Canon's own, GPS. `load()` gives a JPEG with that orientation as its
  only EXIF, for the browser to turn. Raw images are listed with an `error`.
- **icns (`lib/icns.js`)**, loaded only for one (`icns` in `sniffType`). The
  file is `icns`, its length, then chunks of type, length (counting those 8
  bytes) and data. The type gives the size; `IMAGES` lists them.
  `icnsImages(blob)` reads only headers, and each image has `data` (a PNG as it
  is) or `decode()`, as `lib/frames.js` wants them:
  - `ic07`-`ic14`, `icp4`-`icp6`, `icsb` / `icsB`, `sb24` / `SB24`: PNG, or JPEG
    2000 (listed as an error). `ic04` / `ic05` are `ARGB` and four packed channels.
    `icp4` / `icp5` may be packed RGB. `ic05` and `ic10`-`ic14` are @2x sizes.
  - `is32`, `il32`, `ih32`, `it32` (16, 32, 48, 128): red, green and blue one
    after another, packed: a byte under 128 means that many + 1 bytes follow,
    any other means the next byte (it - 125) times. `it32` starts with four zero
    bytes. Alpha is 8 bits a pixel in `s8mk`, `l8mk`, `h8mk`, `t8mk`; without
    one, the 1-bit mask. Pillow reads one whose length is exactly w × h × 3 as unpacked;
    a real one that long was packed.
  - `ICN#`, `ics#`, `ich#`, `icm#`: 1 bit a pixel (1 is black), then a 1-bit
    mask. `icl4` / `icl8` and the like: indexes into the Mac's system palettes,
    using that mask.
  `largest` is what `convert` takes: the biggest that can be read, then the most bits.
- **DDS (`lib/dds.js`)**, loaded only for one (`DDS ` and the header size 124
  in `sniffType`). 128 bytes of header, 20 more when its letters are `DX10`
  (a DXGI_FORMAT number, cube flag, array size, alpha mode), then the pixels,
  top row first, rows not padded.
  - The order: each array layer, each cube face (+X, -X, +Y, -Y, +Z, -Z), each
    of its mip levels. A volume instead keeps all its slices together, level
    by level. `ddsInfo` lists images at full size only, and stops at the end of the file, so a
    header can't make it list billions.
  - BC1: two 5-6-5 colours and 2 bits a pixel; the first not above the second
    means three colours and clear. BC2 adds 4-bit alpha, BC3 a BC4 block for
    alpha. BC4 is one channel (two ends, 3 bits a pixel), BC5 two of them.
  - BC6H and BC7: the lowest bits pick a mode, which says how many sets the
    pixels are in (`TWO`, `THREE`), the bits of the ends and of the numbers.
    The first pixel of each set has a number one bit short (`SHORT_TWO`,
    `SHORT_THREE`). BC6H's fields are scattered: `BC6` gives them in stored order.
    Its result is half floats.
  - Floats are linear light: sRGB, clipped to 0-1, not the alpha. One channel
    is shown as grey; with two, blue is 0 (half way in a signed format, whose -1 to 1
    is shown as 0 to 255). DXT2, DXT4 and alpha mode 2 are premultiplied: undone. Alpha mode 3: opaque.
  - Don't check BC6H or signed BC5 against Pillow: it's wrong in places. WebGL is right.
- **OpenEXR (`lib/exr.js`)**, loaded only for one (`76 2F 31 01`). Little-endian.
  A version number with flags (0x200 tiles, 0x800 deep, 0x1000 several parts),
  a header of named attributes a part, then a table of 64-bit block offsets a part, then the blocks.
  - A block is a few rows (1, 16 for ZIP and PXR24 or 32 for PIZ, B44 and DWAA, or 256 for DWAB) or a tile, and starts with its
    place (and its part, when there are several) and its size. In it, row by row, each channel's
    numbers for that row, channels in name order. An offset of 0 is a block that was never written.
  - RLE and ZIP: the bytes are split into even ones then odd ones, then each is
    kept as the difference from the last, + 128; then packed. A block that
    wouldn't get smaller is stored as it is, which only its size says.
  - PXR24 is Deflate too, without the split into even and odd bytes. Each channel's row is kept as the
    differences between its numbers (from 0, wrapping round): all their top bytes, then the next ones
    down. A 32-bit float loses its lowest byte, so 3 are kept; 16-bit floats and whole numbers are exact.
  - PIZ (`lib/piz.js`) sees only 16-bit numbers (a 32-bit one is two), one channel after another. A block is:
    a bitmap of the values used (its first and last byte's places, then those bytes), a length, and Huffman data.
    - The values are numbered from 0 in order (0 always counts), and each channel goes through a 2D Haar wavelet.
      With 2^14 values or fewer the sums are plain signed ones; with more they wrap round at 16 bits.
    - Huffman: a 20-byte header (first and last symbol, the table's size, the number of bits, 0), the code lengths
      in 6 bits each (59 to 63 are runs of unused symbols), then the codes, top bit first. The last symbol means
      "repeat the last number", with an 8-bit count. Codes are up to 58 bits, and the longest have the lowest values.
    - To check a change, save files as PIZ with OpenEXR's library: `test/exr/topiz.cpp`.
  - B44 (`lib/b44.js`) packs only 16-bit floats, and is lossy; other numbers are as they are. One channel comes
    after another, each in 4 × 4s (past the right and bottom edges, the last pixel again).
    - A 4 × 4 is 14 bytes: the first number, a 6-bit shift, and 15 6-bit steps (- 32, times 2^shift): down the left
      column, then across. The numbers are the float's bits, changed so that a bigger one is a bigger float.
    - B44A is the same, but 16 equal pixels take 3 bytes: a shift of 13 or more says so. Either is read in both.
    - A channel the header calls perceptually linear (`pLinear`) is kept as e^(v / 8). No other compression minds that flag.
    - A block the size of an uncompressed one is taken for one, as OpenEXR does.
  - DWAA and DWAB (`lib/dwa.js`) differ only in the rows in a block. A block starts with 11 64-bit numbers (version, and the
    packed and unpacked sizes of its four pieces), then, from version 2, rules. A rule is the last part of a channel's name, a pixel type, and how
    it's kept; the last one that fits counts. Versions 0 and 1 have a fixed list (`OLD_RULES`), in any case.
    - The pieces: plain (Deflate, for a Z or whole numbers), AC, DC and run lengths (RLE, then Deflate: alpha, lowest bytes first).
      All but AC and DC are exact.
    - Lossy channels (R, G, B, Y, RY, BY) are 8 × 8s through a cosine transform. DC is each square's first number: all of one
      channel's, then the next's, packed as ZIP is. AC is the other 63, zigzag, with 0xFFnn for nn zeros (0xFF00: to the end):
      Huffman as in PIZ for rows, Deflate for tiles, and the header says which. They're plain 16-bit floats: nothing to scale.
    - R, G and B of one layer go together as brightness and two colours, their squares' AC taking turns.
    - What comes out isn't linear light: up to 1 it's to the power 1 / 2.2, above that a logarithm. Perceptually linear channels
      that are alone are left as they are.
    - OpenEXR works in 32-bit floats, and its results depend on the processor: about 1 number in 500 is a few 16-bit steps from ours.
  - Smaller copies (mipmaps, ripmaps) come after the full-size tiles in the table, so they're never reached.
  - `dataWindow` is the stored area, `displayWindow` the frame; either can be the larger.
  - Channels: the layer is the name up to the last dot. `pictures` groups them.
    Y with RY and BY is brightness and chroma: R = (RY + 1) × Y, B = (BY + 1) × Y.
  - Colours are multiplied by the alpha, in linear light: divided before they're made sRGB.
  - Before making room for a block, its size is checked against the most Deflate can unpack (1032 times); PIZ stays under 460,
    and DWA can keep 64 pixels as one number first (its own numbers are checked against the channels before it makes room).
    For PXR24 that's the size before the floats' lowest bytes are put back: a flat block of them can shrink 1376 times.
- **Photoshop (.psd, .psb) is ours (`lib/psd.js`)**, loaded only for one.
  `sniffType` knows `8BPS` (version 1 PSD, 2 PSB). `psdInfo(blob)` reads the
  header, the image resources (1057 version info: `hasRealMergedData`; 1039
  ICC, 1058 / 1059 EXIF, 1060 XMP, 1028 IPTC, 1047 indexed transparency)
  and counts layers from the layer records (or, in 16 / 32-bit files, the
  `Lr16` / `Lr32` block after the global mask; at most 16 MB read), leaving
  out groups and their end markers (`lsct` 1 / 2 / 3). `readPsd(blob, check)`
  reads only the image data section at the end: planar, raw or PackBits (row
  byte counts are 2 bytes in a PSD, 4 in a PSB), only the channels it needs.
  Modes: bitmap (1 is black), grey / duotone, indexed (planar palette),
  RGB, CMYK (stored inverted, so a colour is its value × K / 255), Lab (D50,
  Bradford to sRGB); 16-bit `/ 257`; 32-bit floats are linear light, made
  sRGB. A negative layer count means the first extra channel is the merged
  transparency; Photoshop stores the colours laid over white there, so that's
  undone (as psd-tools does). `imageInfo` gives `colour` for non-RGB modes and
  `layers`; `imageNotes` says the layers aren't kept, CMYK is rough, and so on.
  Refused before decoding (`hasRealMergedData` 0, multichannel, ZIP
  compression 2 / 3, depths a mode doesn't have).
- **Photoshop layers** (`psdLayers`, for `frames`). `layerBlock` finds the
  layer info (its own, or the `Lr16` / `Lr32` block), `layerRecords` reads
  every record: bounds (signed: a layer may start left of or above the
  canvas), channels (id 0.. colour, -1 transparency, -2 / -3 masks; lengths
  8 bytes in a PSB), blend key, opacity, clipping, flags (bit 1 set is
  hidden), mask data, the Pascal name (`luni` gives the UTF-16 one), and the
  extra info keys: `lsct` / `lsdk` (1 / 2 a group, 3 its end marker),
  `TySh` text, `SoLd` / `PlLd` smart object, adjustment and fill keys. The
  channel data follows the records, layer by layer, in record order: each
  channel is 2 bytes of compression then raw, PackBits (a row count table
  first, 2 or 4 bytes a row), zlib (`DecompressionStream('deflate')`), or
  zlib with prediction (row differences; 16-bit as 16-bit samples; 32-bit
  with the row's bytes in four planes first). Records are stored bottom
  first and a group's record comes after its contents, so groups are found
  walking top first. A layer's pixels go through the same `toRgba` as the
  merged image, but its transparency isn't matted. Masks are noted, not
  applied. `frames` shows the merged image even when it's not real
  (with the reason, as an entry it can't read) and the layers either way.
- **OpenRaster (.ora) and Krita (.kra)** are zips of layers that also hold
  the flattened picture as `mergedimage.png` (required since OpenRaster
  0.0.5; Krita writes one too). `sniffFile` and `sniffImage` know them by
  their first entry, `mimetype`, stored (`image/openraster`,
  `application/x-krita`: `zipMimetype` / `zipImageType` in `lib/magic.js`).
  `layeredParts` (`lib/image.js`) reads the zip's directory with
  `lib/zip.js` (in the worker too); `load` decodes the merged PNG and
  `imageInfo` takes its size, alpha and depth from its header, plus `layers`:
  the `<layer>` elements in `stack.xml` / `maindoc.xml`, not counting Krita
  group layers. `imageNotes` says only the merged image is kept. No merged
  image: refused with the reason, since combining layers (blend modes, Krita's
  tiled layer format) isn't done, though `convert -f` takes one layer
  (`pickLayer`, `lib/frames.js`). They route to `convert` (`open` sends a
  layered OpenRaster file to `frames`); a
  running `unzip` still takes one (the registry's `input.running`), to list
  its layers as files.
- **`imageInfo(blob)`** reads the first 1 MB, without decoding: format,
  displayed size (JPEG: after EXIF orientation), whether it can hold alpha,
  animation (APNG `acTL`, a second GIF image, the WebP VP8X flag, AVIF
  `avis`), bit depth, and metadata (EXIF with or without GPS, XMP, ICC, IPTC,
  PNG text, comments). `imageNotes(info, type)` turns that into what the op
  says will be lost. Only JPEG orientation is promised: browsers differ on
  EXIF in PNG / WebP. ICO has no real magic number, so `isIco` is here, not
  in `sniffType`. AVIF's header is found by scanning the `meta` box
  (`ispe`, `auxiliary:alpha`): untested, no AVIF fixture (Pillow 9 can't write it).
- **Size limit:** 32767 a side and 16384² pixels (Chrome's canvas). Checked
  from the header in `inspect` and again after decoding.
- **Damaged input:** Firefox's decoder gives back whatever it could decode
  of a cut-off or corrupt image (as `<img>` would show it) instead of an
  error; only a file with no usable header fails.
- **SVG (and .svgz) to raster:** drawn on the page, never in the worker
  (no `<img>` there; Chrome's `createImageBitmap` rejects an SVG Blob).
  `imageInfo` reads the size from the root `<svg>` tag (`svgSize`): width and
  height in any absolute CSS unit (96 px to the inch), else the `viewBox`
  size, a width or height alone taking the other side from the viewBox ratio,
  else 300 × 150 as browsers do. `sizedSvg` then rewrites only the root tag to
  the output size (adding a `viewBox` of its own size if it had none), so
  it's drawn sharp at that size rather than scaled from a small raster;
  Firefox also draws an SVG with no size of its own as nothing. The op
  (`drawSvg` in `ops/convert/op.js`) loads that through `<img>` from a
  `blob:` URL, `img.decode()`, `drawImage` onto an `OffscreenCanvas`, and
  hands the PNG to the `image` task like any other file (format, quality,
  background). Limits: 32 MB of markup after gunzip, 64 megapixels drawn.
  `imageNotes` says when its scripts won't run, when it links to other files
  (an `<img>` loads none), and SMIL / CSS animation (first frame). `sniffFile`
  calls it `svg` (`svgz` when gzipped: gunzip still takes those by default).
  Not tried yet: Chrome (it may refuse to read back an SVG with
  `<foreignObject>`; the op says so if the canvas throws a SecurityError).
- **Preview (`core/viewer.js` Image mode):** `previewType(firstBytes, name)`
  says whether the viewer's first bytes are an image it can show: SVG (by
  its start: optional XML declaration, comments, doctype, then `<svg`),
  whatever `sniffImage` finds (a TGA by name only, since only the start is
  read). Callers pass `{ blob }` (the file, or an async function that reads
  a whole archive entry), which is only read when it's an image. The image
  is shown through `<img>` from a `blob:` URL typed with the right mime
  (SVG needs `image/svg+xml`); TGA / QOI / PNM go through `convertImage` to
  PNG first (the `image` task). Not previewed: over 64 MB (SVG: 8 MB, since
  it's rasterised on the page) or over 100 megapixels by the header. A file
  that won't decode is shown as text / hex with a note. While an image loads
  the panel says "opening the image…" and shows no bytes, so hex doesn't flash
  up first; Text or Hex clicked meanwhile wins. Images up to 48 px are
  shown at 8rem, pixelated; transparency gets a checkerboard. Each show bumps
  a counter, so a slow load never lands on a later file.

## Frames of animations (`lib/frames.js`)
- **Split, then let the browser decode.** `readFrames(blob)` reads the
  whole file once and makes, per frame, a one-frame file the browser's own
  decoder takes: no LZW, deflate or VP8 code here. Each is a Blob of a few
  new header bytes and slices of the original file, so nothing big is
  copied.
  - GIF: the header (always `GIF89a`, which a graphic control extension
    needs) with the logical screen set to the frame's size, the global
    palette, the frame's graphic control extension (only the transparency
    flag kept), its image descriptor moved to 0,0, then the local palette and
    LZW data as they are, and the trailer. Interlaced frames keep their flag.
    The loop count comes from `NETSCAPE2.0` (or `ANIMEXTS1.0`); without one
    the GIF plays once. A 0 × 0 screen takes the frames' extent.
  - APNG: per `fcTL`, the signature, IHDR with the frame's size, every chunk
    before the first IDAT (PLTE, tRNS, gAMA, iCCP, …), the frame's data and
    IEND. The first frame's data is the IDAT itself when an `fcTL` comes before
    it; when none does, that image is only for viewers that don't animate,
    and isn't listed (with a note). `fdAT` becomes IDAT: the sequence number
    taken off and the CRC recomputed (`lib/crc32.js`). A delay denominator of
    0 means 100. A first frame disposed to "previous" is disposed to the
    background, as the spec says. A PNG without `acTL` is one frame.
  - WebP: per `ANMF`, a RIFF WEBP of its `VP8L`, or of its `VP8` behind a
    `VP8X` (alpha flag, the frame's size) and the `ALPH` when there is one.
    Offsets are stored halved; blend bit 1 means don't blend, dispose bit 0
    means clear to the background. The `ANIM` background colour is ignored
    (browsers and libwebp's own decoder ignore it).
  - TIFF pages (`format: 'tif'`, `kind: 'pages'`): `tiffPages` in
    `lib/tiff.js` walks the IFD chain (up to `MAX_FRAMES`) and gives each
    page's size (after its Orientation), compression, colour, depth,
    NewSubfileType (bit 0 thumbnail, bit 2 mask), PageName, and why it
    won't decode. The browser can't decode TIFF, so a page has `decode()`
    in place of `data`: `readTiff(bytes, check, page)`, from the whole file,
    read once when the first page is asked for. SubIFDs aren't followed.
  - ICO / CUR (`format: 'ico'`, `kind: 'icons'`): a PNG entry is the PNG as
    it is (its own IHDR gives the size and bits; the directory's byte sizes
    stop at 256). A BMP entry (a DIB, height doubled for the AND mask) is
    put in an ICO of its own: the 6-byte header, one directory entry
    (planes 1 and the DIB's bits, since a CUR keeps its hotspot there), the
    DIB. A palette shorter than 2^bits (`biClrUsed`) is padded to full size:
    see "Browser gotchas".
  - DDS (`format: 'dds'`, `kind: 'images'`): `lib/dds.js` (above). Each has a
    `name` (`px`, `layer-02`, `slice-01`); `group` is 'cube map', 'array', 'volume' or ''.
  - OpenEXR (`format: 'exr'`, `kind: 'images'`): `lib/exr.js` (above). `name` is the part's and the layer's;
    the first is the likeliest to be the whole picture, the others are as stored, and ones that can't be read are last.
  - CR3 (`format: 'cr3'`, `kind: 'pages'`): `lib/cr3.js` (above).
  - ICNS (`format: 'icns'`, `kind: 'icons'`): `lib/icns.js` (above). `scale` 2
    marks an @2x image, which the op names `16x16@2x.png`.
  - OpenRaster layers (`kind: 'layers'`): `oraStack(xml)` finds `<stack>` and
    `<layer>` by pattern (no DOMParser in a worker), unescapes attributes, and
    gives each layer its path (groups as folders, names made safe), offset,
    opacity, `composite-op` (`svg:` dropped, `src-over` is "normal") and
    hidden (its own or a group's `visibility`). Listed bottom first, after
    `mergedimage.png`; each layer's size is from its PNG's IHDR (a peek), its
    data read from the zip when it's drawn. A missing file is an error entry.
    Krita is refused: its layers are in its own tiled format.
  - Photoshop layers (`format: 'psd'`): `psdLayers` in `lib/psd.js` (see
    "Photoshop layers"); each layer has `decode()`.
  - Layers are drawn alone at their offset on a clear canvas the image's size
    (`placed`); `raw` gives the layer's own rectangle. Opacity, mode and
    hidden are listed, never applied: the merged image is the combined one.
  - Pages and icons are never combined: `framePngs` gives each as stored
    (`raw` is forced), and `all()` leaves out one with an `error` (can't be
    decoded, or too big). The `frames` op lists those as `special`, with the
    reason in the Note column.
- **Combining** (`framePngs`): one `OffscreenCanvas` the size of the
  animation. Per frame: save the frame's rectangle (`getImageData`) if it's
  disposed to "previous", clear it if it blends by replacing ("source"),
  `drawImage` the decoded frame at its offset (that's "over"), make the PNG,
  then dispose: clear the rectangle, or put the saved one back. The
  rectangle is clipped to the canvas. Background disposal clears to
  transparent, as browsers do. `png(i)` takes calls one at a time on one
  shared canvas and goes forward from the last frame asked for (back means
  from the start); `all()` has a canvas of its own, so the contact sheet's
  pass doesn't disturb a frame being viewed. `raw` gives each frame as
  stored, its own rectangle, with no canvas kept.
- **Where:** on the page, not in a worker. The decoding is the browser's and
  async. The canvas work is a few `drawImage` and `getImageData` calls per
  frame. A job per frame in a worker would have to draw every frame before
  it again. `convert -f` is the exception: one frame, one job, so the image
  task (`lib/tasks.js`, `frame` in its args) calls `framePng(blob, n)` in
  the worker and converts the PNG it gives. For a layered file `n` counts the
  layers, from the bottom, without the merged image. `convert`'s `inspect` reads the
  frame count on the page (`readFrames`), to say "only frame 3 of 5 is
  kept" and to refuse `-f 9` before anything is drawn.
- **Writing an APNG** (`lib/animate.js`, `convert apng`): `frameCanvases`
  gives each combined frame, and only the rectangle that differs from the
  frame before is stored, with blend "source" and dispose "none"; 1 × 1 if
  nothing changed, so the frame and its delay stay. The first frame is the
  IDAT image and has to be the whole canvas. `fcTL` and `fdAT` share one
  sequence count. A delay is 16 bits over 16 bits: thousandths of a second,
  or coarser past 65 s. `num_plays` counts plays (0: forever), where a GIF's
  loop count is the repeats after the first (`playCount`).
- **Writing an animated WebP** (`convert webp`): the same rectangles, grown to
  start on even pixels (offsets are stored halved), each encoded by the
  browser. `ANMF` holds its `VP8L`, or `ALPH` and `VP8`, with the "don't
  blend" flag. `VP8X` always says there may be alpha. Later frames are
  compared source to source, so an area that doesn't change isn't encoded
  twice. At most 16383 pixels a side.
- **Writing an animated GIF** (`convert gif`): two passes over the frames.
  `look` counts the colours of what changed (not of whole frames, or a still
  background would take the palette). If they fit in one palette with a
  transparent colour, it's the global one and every frame uses it. If not, a
  frame whose changed pixels fit in a local palette gets that, exact, and any
  other uses the reduced global palette (left out of the file if unused).
  Unchanged pixels in the rectangle are the transparent index; if that index is
  the one colour too many, they're written as they are.
  Transparent can't undo a pixel, so each frame waits for the next: if that one
  has clear pixels where this one doesn't, this one's rectangle grows to cover
  them and it's disposed to the background (2, else 1), and the next is compared
  with the screen after that. Frames are compared with alpha already on or off,
  source to source, so dithering doesn't shimmer where nothing changed.
  Delays are hundredths of a second (`gifDelays` carries the rounding over).
  The loop count is the repeats, so plays − 1, and no `NETSCAPE2.0` for one play.
  Pillow keeps an RGB canvas, with no holes later on, if the first frame has no
  transparent colour, so it gets one when any frame has clear pixels.
- **Separate images as one animation** (`animateImages`, for `animate`): each
  file is decoded as `convert` would (`loadBitmap` in `lib/image.js`), drawn in
  the middle of a canvas that holds the largest width and height, and goes
  through the same `encode` as an animation's frames. The files go to the worker
  in the task's args; its blob is all of them joined, only for the progress.
- **A crop** (`crop`: { x, y, width, height } in `convertImage` and
  `convertAnimation`) is taken before resizing, from the upright image (after EXIF
  rotation). From our own readers it's a copy of the pixels; from the browser's, a
  `createImageBitmap` of the part. An animation is combined whole and each frame
  cut afterwards, as a frame's stored rectangle may lie partly outside.
- **A contact sheet** (`lib/sheet.js`, `sheet`): `sheetPlan` works from sizes
  alone, on the page, so the panel can say what comes out; `drawSheet` draws one
  page of it in the worker (task `sheet`), one picture decoded at a time. A page
  stays within 16383 pixels a side (WebP's limit) and 64 megapixels. The canvas
  is opaque. Frames come from `framePngs(anim).all()`, once per page.
  The preview is `previewPlan`'s first rows, drawn from small copies of the images
  with their real `sizes`, and a `scale` when the sheet is wide.
- **A PDF of images** (`lib/pdf.js`, `pdf`; writing only): PDF 1.4, plain
  numbered objects and a classic `xref` table, whose entries must be exactly 20
  bytes. A page is three objects: the page, its content (`q … cm /Im Do Q`) and the image.
  - **JPEG** (`/DCTDecode`): baseline, extended and progressive at 8 bits go in
    as they are. `jpegParts` keeps only what a decoder needs: EXIF (the
    location), XMP, comments and anything after the image go. It's decoded once
    anyway, so a broken one fails here. PDF ignores EXIF orientation, so the
    `cm` matrix turns the image (`TURNS`), and readers ignore an ICC profile inside
    the JPEG, so it's lifted out as `/ICCBased`, once per different profile.
    Adobe's CMYK is stored inverted: `/Decode [1 0 …]`.
  - **Anything else** (`/FlateDecode`): 1-bit when it's only black and white,
    8-bit grey, or RGB, with PNG's row filters (`/Predictor 15`) or without,
    whichever is smaller. Transparency is a second, grey image (`/SMask`).
  - **Size:** 1/72 inch units, from JFIF's density, PNG's `pHYs` or a TIFF's
    resolution (x and y apart: a fax's differ). 72 or less means "don't
    know", and that counts as 96. A page is 14400 units at most (Acrobat's limit).
  - **White:** on paper, or with a margin, the whole page is painted white before the
    image (`1 g 0 0 W H re f`). A page is bare otherwise, which some programs show
    as clear, or crop to what's drawn. A page that is just its image isn't
    painted, so a transparent image stays clear there.
- **Memory:** the file is read whole once, to find the frames. After that,
  one canvas, the saved rectangle, and the PNG being handed on. At most
  `MAX_FRAMES` (10 000) frames; the canvas within `tooBig` (lib/image.js).
- **The viewer's stepper** (`core/viewer.js`, `stepper`). The `<img>` plays
  the file itself. Pause can't ask the `<img>` which frame it's on, so
  `frameAt(anim, ms)` works it out from the time since it started: delays as
  browsers play them (`playedDelay`: 0 or 10 ms is 100 ms, in Firefox and
  Chrome, for every format), and after the last of a finite loop the last
  frame stays. It's an estimate: a busy page plays late. The paused frame is
  `framePngs(anim).png(i)` in place of the file. Frames already drawn are
  kept, up to 64 MB of PNGs, so stepping back doesn't redraw from the first
  frame. Play gives the `<img>` a new blob: URL of the same file, which
  starts the animation again; the browser can't resume part way. A GIF is
  read whole to find out if it's animated; an APNG (`acTL`) or WebP (the
  `VP8X` flag) says so in its first bytes, so a still one isn't read.
- **Tests:** Pillow writes each animation from full frames (a pattern, a
  patch moving over it, one frame with a transparent hole). It stores each
  frame as the rectangle that changed, so offsets, local palettes, every
  disposal and blend, and alpha all come up. The PNGs the browser draws are
  compared with Pillow's own combined frames (`ImageSequence`): exact for GIF,
  APNG and lossless WebP, within 3 for lossy WebP. TIFF pages and ICO
  images (`make_page_fixtures`: a 5-page TIFF with a named thumbnail and a
  JPEG 2000 page added by hand, ICOs with PNG, 32-bit and 8-bit BMP entries,
  a CUR) are compared with Pillow's reading of each page, and of each entry
  as an ICO of its own: alpha exact, colour within 5 where alpha is over 50.
  Layers (`layer_fixtures`: `stack.ora`, and PSDs built by hand with every
  layer compression, PSB 16-bit and 32-bit float) are compared the same way,
  placed on the canvas by Pillow and as stored.

## Video (`lib/video.js`, `lib/mkv.js`, `lib/boxes.js`)
`videoInfo(file)` reads headers only; `videoText(info)` and `trackTexts(info)` put it in words. The browser does the playing (`core/player.js` `watch`).

- **MP4 / QuickTime.** `moov` is the index, at the start or the end. The size is from the sample description, turned by `tkhd`'s
  matrix, and widened by `pasp`. The frame rate is the frames over the time they take (`stts`); it "varies" when over 1 in 100
  lasts a tenth longer or shorter than the average, which lets rounding to milliseconds through (33, 33, 34).
- **Fragmented** files (`mvex`) have an empty index and their frames' times in each `moof`: all are read, up to 20,000.
- **Bits and HDR** come from the codec's own header (`avcC`, `hvcC`, `av1C`, `vpcC`) and `colr`: transfer 16 (PQ) or 18 (HLG) is HDR.
- **AAC channels** come from the header inside `esds`. The sample description often says 2 whatever there are.
- **WebM / Matroska.** EBML: an id, a length, then data. Only Info and Tracks are read. A live recording gives its parts no
  length, and often no duration. **Stills** (`core/stills.js`): a second `<video>`, out of sight, is sought to each time and drawn on a canvas.
  Seeking far past the end finds the length of a recording that doesn't give it. A track with no language is meant to be English, by the spec; we leave it unsaid.

- **Changing an MP4** (`lib/mp4.js`). A track's samples are listed as runs (how long each lasts, when it's shown) and chunks (where they are),
  and kept that way: an hour of PCM is millions of samples. A cut slices the runs, and a new edit list says what to skip
  and how long to wait. An uncut file keeps its own edit list and the boxes that describe samples by number (`sdtp`, `sbgp`); a cut one loses those.
  `stco` becomes `co64` near 4 GB. QuickTime's plain sound says 1 byte a sample, so its size comes from the description.

## Sound (`lib/audio.js`, `lib/pcm.js`, `lib/flac.js`, `lib/mp3.js`)
`audioInfo(file)` reads headers only. `core/sound.js` `openSound(file)` puts the rest together for the op and the viewer.
- **Who decodes.** WAV (RF64 too), AIFF / AIFF-C, AU: ours, PCM of 8 to 32 bits, float, µ-law, A-law. FLAC:
  ours, all of it, every frame's CRC checked. Anything else (ADPCM in a WAV, MP3, AAC, ALAC, Ogg): the
  browser's `decodeAudioData`, on the page, as a worker has no `OfflineAudioContext`. It resamples to its
  context's rate, so the context is made at the file's. Its output becomes one Blob, a channel after
  another (`src.planar`), so a worker reads it like any PCM.
- **Samples** are Float64Array blocks from -1 to 1. A double holds a 32-bit whole number exactly; a 32-bit float
  only 24 bits, so 32-bit PCM written as float isn't called lossless.
- **Lengths.** MP3: the Xing / Info / VBRI frame count, else a guess from the bitrate ("about"). Ogg: the last page's
  position. A WAV whose sizes were never filled in (0 or 0xffffffff) runs to the end of the file.
- **Speakers** are named from the WAVE mask or the usual layout; not for an AIFF or AU with over two channels, whose orders differ.
- **Rate changes**: windowed sinc, 64 zero crossings, Kaiser (beta 9), cut at 95% of the lower rate's half.
- **Dither** (triangular) is added when samples fall between the output's steps; the seed is fixed, so the same input gives the same file.
- **FLAC writing**: blocks of 4096, fixed or 8th order linear predictors, up to 64 Rice partitions: about `flac -5`'s size.
- **MP3 writing**: LAME 3.100, from `wasm-media-encoders` 0.7.0 (`public/vendor/lame/VERSION`), picked over lamejs (a hand
  port of LAME to JS, slower) and ffmpeg.wasm (30 MB). Its wrapper takes the channels, rate, bitrate, VBR quality and
  output rate as five 32-bit values. Rates it doesn't have are changed by us first.
- **Tags** go out as LIST INFO (WAV), Vorbis comments (FLAC) or ID3v2.3 in UTF-16 (MP3, and AIFF's `ID3 ` chunk).

## squashfs (`lib/squashfs.js`, `lib/lzo.js`)
- Our own, decode only (~350 lines, and ~110 for LZO1X), written from the
  squashfs 4 layout (squashfs-tools' `squashfs_fs.h`). A superblock, data
  and fragment blocks, then the inode and directory tables as metadata
  blocks (2-byte header, up to 8 KB unpacked, cached by position and read
  through a cursor that crosses block ends), then the fragment / export /
  id / xattr lookup tables. Inode references are (block start from the
  table) << 16 | offset. Basic and extended inodes of every type are read;
  extended folders' indexes are skipped (the listing is read in full).
- Compressors, one per image: gzip (a zlib stream: native), xz (a whole
  .xz stream per block: `unxz`, so every BCJ filter works), lzma (legacy .lzma with its 13-byte header:
  `lzmaAlone`), lz4 (raw blocks: `unlz4Block`, exported from lib/lz4.js
  for this), zstd (frames: `unzstd`), lzo (LZO1X: `lib/lzo.js`, after the
  Linux kernel's `lzo1x_decompress_safe`, every bound checked, the end
  marker required at the end of the input). Compressor options are
  ignored: each stream carries what it needs.
- A data block's size word: bit 24 set = stored, 0 = a hole (zeros). A
  file's tail is in a fragment block (shared by many small files);
  `squashfsFile(blob, data, cache)` keeps the last one unpacked. Each
  entry's `data` is a plain object, so one file goes to a Web Worker
  (`lib/tasks.js` `squashfs`) while listing stays on the page.
- Safety: at most 2 million entries and 256 levels; a folder met twice,
  names with `/`, `.` or `..`, wrong listing sizes and blocks that unpack
  to the wrong size are refused as corrupt.
- **AppImages:** a type 2 AppImage is an ELF with `AI` 2 at byte 8 and the
  image right after the section headers (`e_shoff + e_shentsize *
  e_shnum`, as the runtime's `--appimage-offset`); `sniffFile` says
  `appimage` (sniffType checks the marker), and unsquashfs opens a slice
  from there.
- Not read: squashfs 1-3 (big-endian `sqsh`, or 3.x little-endian: refused
  by version), xattrs, uid / gid (the id table).
- Speed: listing 613 entries and reading every file of a 3.5 MB image takes
  ~100 ms in Firefox for each compressor (4 KB blocks: ~280 ms).
- Tests (mksquashfs 4.5; skipped without it): one tree (1 MB of random
  data, text, a UTF-8 name, 600 files in a folder: several directory
  headers and an extended folder inode, a sparse file, a symlink, a hard
  link, empty files and folders) packed with each compressor, stored
  metadata and data, no fragments with 4 KB blocks, xz + x86 BCJ, 1 MB zstd
  blocks, device / fifo / socket nodes; every file compared. An AppImage
  made from `true` and the gzip image. Damaged: cut off, version 3,
  big-endian, an unknown compressor. LZO alone: a literal run and the end
  marker, data after it, cut off.

## xar (`lib/xar.js`)
- Our own, decode only, checked against Apple's xar source and libarchive's reader. A
  big-endian header, the table of contents (XML in zlib), then the heap: the files'
  data at offsets counted from the heap's start. Any file can be read without the others.
- **`application/x-gzip` is really zlib.** Both are taken. xz and lzma both go to
  `unxz`, which tells them apart. Another encoding is refused by name when the file is read.
- **Checksums:** the table of contents' own is in the heap, and covers its packed bytes. We
  go by the `<checksum>` element, which names the algorithm, not the header's number. A file's `extracted-checksum` (MD5,
  SHA-1, SHA-256, SHA-512; some package builders call it `unarchived-checksum`) is checked as it's read; the `archived-checksum` isn't needed then.
- **XML:** workers have no `DOMParser`, so there's a parser of ~50 lines. It knows only
  XML's five entities and refuses a DOCTYPE, so nothing can grow by entity expansion.
  Limits: 128 MB unpacked, folders 256 deep.
- **Names:** `enctype="base64"` for what XML can't hold. Paths come from `<file>` elements
  inside each other. `core/files.js` `safePath` cleans them when they're extracted.
- **Hard links:** `<type link="original">` has the data and is an ordinary file;
  the others give its `id`, and are listed as links to it. An empty file has no `<data>`.
- **Cut off:** the table of contents is at the front, so a download that stopped still lists
  everything. The status line says how many files' data is missing.
- **What it is:** `Distribution` or `PackageInfo` at the top makes it an installer
  package, `Content` with `Metadata` a .xip. The status line says to open the payload with `uncpio`.
- **Routing:** `xar` by content. `.pkg` is taken by name too, but a FreeBSD or Arch
  .pkg is a compressed tar, and goes to `untar` by content.
- Tests: three files the real xar wrote (from libarchive's tests), the rest from `xar_file` in
  `run_tests.py`. 7-Zip reads back those with zlib, bzip2 and stored files. Ten real .pkg
  files were also tried by hand (see [../done/2026-12-30-unxar.md](../done/2026-12-30-unxar.md)).

## cab (`lib/cab.js`, `lib/lzx.js`)
- Our own, decode only, after Microsoft's MS-CAB, checked against libmspack. A
  header, the folders, the files, then blocks of up to 32 KB unpacked. A "folder" is one compressed
  stream holding many files end to end, not a directory (names have `\` in them for that).
  It's decoded once for "Extract all" (`cabWalk`), and up to the file for one (`openCabEntry`), in a worker.
- **MSZIP:** `CK`, then Deflate data that can refer to the 32 KB before the block. The browser's
  `DecompressionStream` takes no such history, so it goes in front of the block as a stored
  Deflate block, and its output is dropped. `lib/inflate.js` does this as fast as
  the native one (~80 MB/s in Node), as the blocks are small.
- **LZX:** 32 KB frames, one a block, each starting on a new 16-bit word; Huffman tables sent as
  differences from the last ones; the last three offsets; a window of 32 KB to 2 MB. CALL
  targets (E8) are made relative again on the way out. ~60 MB/s in Node. WIM and CHM use variants, which aren't read.
- **Checksums:** XORed 32-bit words; 0 means none. 7-Zip counts a block's reserved bytes
  and cabextract doesn't, which only matters when they aren't zero. Either is accepted.
- **Sets:** folder numbers `FFFD` to `FFFF` say a file starts or goes on in another cab, and with it the folder. `readCab` takes several cabs
  end to end, with their sizes as `blob.partSizes`, and joins such folders: each has `pieces`, one for each cab it's in.
  - A cut file is listed in every cab it's in, with the same name, size and place. Folders are only joined if one matches.
  - A block can be cut too. Its first part has an unpacked size of 0, and the next cab's first block has the rest and the size. Each part has its own checksum.
  - A file that's partly in a cab that isn't there is listed with `special`, and so is anything else in a folder that started there.
  - `cabSet` finds a set's cabs: the same id, the next number, and a name that matches (the next cab's, or the one before's). The id alone
    isn't enough, as it's often 0. The name of the cab before can be that of one further back, when a file is in three or more.
  - cabextract drops a file that starts in a folder from the cab before. 7-Zip and we read it.
- **Names** are Windows-1252 unless the file's UTF-8 flag (`0x80`) is set.
- A worker transfers each chunk to the page, so a decoder must copy any output it needs again.
- Tests: `cab_file` and `LzxPacker` (a small LZX compressor) in `run_tests.py`, read back by 7-Zip and
  cabextract. 234 real cabs were also tried by hand (see [../done/2026-12-30-uncab.md](../done/2026-12-30-uncab.md)).
- **Dates** are DOS ones (`lib/dostime.js`): two seconds apart, and read as local time, as nothing says which zone they were written in.

## LHA (`lib/lha.js`)
- Our own, decode only, checked against lhasa and 7-Zip (there's no one spec). Each file is a header
  and its own packed data, so any one can be read alone, in a worker when it's big. A zero byte ends the archive, or just the end of the file.
- **Headers** come in four levels: 0 (a name, an 8-bit sum), 1 (0 and then extended headers, which the
  packed size counts), 2 (extended headers only), 3 (2 with 32-bit sizes). The extended ones we use: name,
  folder (`0xff` between its parts), Unix mode, 64-bit sizes, and the header's own CRC.
- **lh4 to lh7** are one method with windows of 4, 8, 32 and 64 KB: blocks of up to 64K codes, each
  block with its own Huffman codes. A code with one symbol takes no bits. **lh1** is LZHUF: one Huffman tree that
  changes after every code, its counts halved when they reach 32768. 70 to 140 MB/s in Node.
- **The window starts full of spaces**, and a match may reach back into them. LHA and lhasa do this;
  7-Zip 21 calls it an error, so those fixtures are checked by lhasa only. Nor does 7-Zip open level 3.
- **Names:** UTF-8 if valid, else Shift-JIS, else Windows-1252. An Amiga's (system `A`) skip Shift-JIS, which
  Latin letters often pass as. `\` becomes `/` after decoding: it can be half of a Shift-JIS character.
- **Oddities:** LHA for OS-9/68K leaves 2 bytes out of a level 2 header's size. LHARK (level 1, system a space) calls a
  method of its own lh7. Old Amiga archives store an empty folder as a file named `folder/`. Unix keeps a symbolic link as a folder named `link|target`.
- A damaged header stops the list there; the files before it can still be read.
- Tests: `lha_entry` and `LhaPacker` (a small compressor for lh1 and lh4 to lh7) in `run_tests.py`. lhasa's own sample
  archives were tried by hand (see [../done/2026-12-31-unlha.md](../done/2026-12-31-unlha.md)).
- **Dates:** DOS's (local) at levels 0 and 1, Unix's (UTC) at 2 and 3. Unix LHA's own field at level 0, and the extended headers
  0x41 (Windows FILETIMEs: made, changed, read) and 0x54 (Unix), go over them. Permissions come from 0x50, or the level 0 field.

## RAR (`lib/rar.js`, `lib/unrar.js`, `lib/rarcrypt.js`, `lib/ppmd.js`)
- Our own, decode only. Headers are from RARLAB's technote (version 5) and the usual descriptions (4);
  the compression was checked against libarchive's readers and `unrar`. No packer, not even in the tests: the
  format is RARLAB's own, and unRAR's licence forbids using its source to make one.
- **Blocks:** a header with its CRC, then maybe data. Version 5's numbers are mostly vint (7 bits a byte);
  4's have fixed sizes. Service blocks (comments, recovery records, the quick open list) are skipped.
- **Chains:** in a solid archive a file's matches reach into the files before it. `readRar` puts each run of them in
  `a.chains`; stored files stand alone. One worker job (`rar`) decodes a chain and gives out the files from a
  given one on, so "Extract all" goes through it once (`rarWalk`). When one file of a chain can't be read, neither can those after it.
- **Version 5** (`file5`): blocks of a known size, with Huffman codes of up to 15 bits. **2.9** (`file3`): one run of bits, with new codes or
  PPMd anywhere in it. After a file that ends in PPMd, the next one always starts with a new header (`unicode4.rar`).
- **Filters** undo what the packer did to help compression: delta, x86 calls (E8, E8E9), ARM; in 2.9 also Itanium, RGB and audio.
  They change what comes out but not the window, so output waits in the window until a filter's whole block is there. 2.9 sends
  each as a program for a virtual machine, known here by its length and CRC; any other is refused, as in `unrar` 5 and later.
- **The window** is a ring, no larger than the chain's output needs, and 1 GB at most.
- **Names:** UTF-8 in 5. In 4, UTF-8, or a plain name and a coded UTF-16 one (`wideName`), or with nothing to say which: UTF-8 if valid, else Latin.
- **Encryption** (`lib/rarcrypt.js`) is AES-CBC over each file's packed data, filled up to 16 bytes. An encrypted list has each header
  encrypted on its own, with an IV (5) or a salt (4) before it. Keys are kept for each salt, as they're slow on purpose.
  - 5: AES-256. The key is PBKDF2 with HMAC-SHA-256 (2^15 rounds, usually); 16 rounds more give the key for the checksums, and 32 more the
    password check, which has a check of its own. With flag 2 a file's CRC or BLAKE2 is stored as an HMAC of itself.
  - 4: AES-128. The key and the IV come from 262,144 rounds of SHA-1 over the UTF-16 password, the salt and a counter. RAR's SHA-1
    had a bug that is now part of the format, for passwords of 29 letters or more (`rar4Keys`). There's no password check.
  - An error that a password would fix has `password` set ('needed' or 'wrong'). Errors lose it on the way out of a worker,
    so keys are checked on the page first, and `doubted` puts it back where only a checksum can tell.
- **Sets** (`a.part1.rar`, …) come as one Blob, the parts end to end (`joinSplit`). `readRar` reads one after another: each has its mark, headers,
  key for an encrypted list, and end block. Version 5 pads a part to its full size with zeros after that. Before RAR 3 there's no end block,
  so the next part's mark is looked for where a header would be.
  - A file cut by the end of a part has a header in each. `piece` puts them together: `file.pieces` are the places of its packed data. Only
    the last header's checksum is of the whole file; the others are of the data in that part. The cipher runs on from part to part.
  - Version 5 numbers its parts, so a wrong one is noticed. In 4 only the checksums tell.
- **The same file twice** (`rar -oi`) is a header that names the first, and is extracted from that one's data. Hard and symbolic links are only listed.
- 40 to 170 MB/s in Node.
- Tests: `test/rar/` has archives made by RAR (see its README), and the MD5s `unrar` gives for them are in `RAR_FILES`. No
  sample has every filter, so `RarBits` in `run_tests.py` writes data with no matches and one filter; the CRC is of what `unrar` made
  of it. Encrypted sets are built by hand too (`make_rar_set_fixtures`), and checked with `unrar`. RAR's own programs aren't there either: `crc_forged` makes some with the same length and CRC.
- **Dates:** version 4 has DOS's (local). Its extra field with the odd second and fractions isn't read, as a zip couldn't hold them.
  Version 5 has Unix time in the header, or an extra field (type 3): Unix's or Windows' FILETIME, by its flags. Permissions are only kept from archives made on Unix.
- p7zip 16.02 leaves version 5's Unix dates blank, and shows summer dates an hour out in winter. Check with `unrar lt`, or with `TZ=UTC`.

## pbzx (`lib/pbzx.js`)
- What Apple wraps the cpio in a .pkg's `Payload` or a .xip's `Content` with. No spec: the
  layout is from the open source pbzx tools. `pbzx`, the chunk size (16 MB), then
  chunks: size, packed size, and an .xz file, or the data as it is when the sizes are equal.
- It ends with the file, or after a chunk smaller than the chunk size. The usual tools go
  by a flag bit instead, which is the same thing: bit 24 is 16 MB, a full chunk.
- `uncpio` reads it through `lib/decompress.js` (`'pbzx'`), and `sniffFile` says
  `cpio.pbzx`. No command decompresses pbzx that holds something else; `file` names it.
- Tests: `pbzx_file` in `run_tests.py`, around Python's lzma.

## ISO 9660 (`lib/iso.js`)
- Our own reader (ECMA-119, Joliet, SUSP / RRIP 1.12). Volume descriptors
  from sector 16: the primary, a Joliet supplementary one (escape `%/@`,
  `%/C`, `%/E`), El Torito's boot record, and UDF's recognition sequence
  (`NSR02` / `NSR03`) are noted. Random access with `Blob.slice`: listing
  reads only the directories (each read whole; over 64 MB is corrupt).
- **Names**, best first: Rock Ridge (an `SP` entry in the root's `.`
  record) for POSIX names, modes, symlinks (`SL`), mtimes (`TF`, short or
  long form), devices / FIFOs (listed, not extracted), `CE` continuation
  areas, and `CL` / `RE`: folders deeper than 8 levels, which genisoimage
  moves to `rr_moved`, are listed where they belong, and an empty `rr_moved`
  is dropped (as Linux and 7-Zip show it). Then Joliet (UCS-2, cut to 64 or
  103 characters by the writer). Then plain ISO 9660: upper case, `;1` and a
  trailing `.` dropped. 7-Zip prefers Joliet, so it shows a long Rock Ridge
  name cut short where we don't; `isoinfo -f` lists `rr_moved` as it is.
- **Records:** padding to the next block (a 0 length byte); multi-extent
  files (flag 0x80, how files over 4 GB are stored) join into one entry;
  data starts after an extended attribute record (`xar` blocks); associated
  files (Mac resource forks) are skipped; a folder seen twice (a loop) is
  walked once. Interleaved files are listed as `interleaved (not read)`.
- **zisofs** (Rock Ridge `ZF`, algorithm `pz`, from `mkisofs -z` on a
  `mkzftree` tree): the size is the real one, and reading inflates each
  block (zlib, native `DecompressionStream('deflate')`); an empty block is
  zeros.
- UDF is read by `lib/udf.js` (next section). Not read: the El Torito boot image
  (7-Zip shows it as `[BOOT]`), HFS on Mac hybrids, path tables (the
  directory tree has the same data), multi-session images (the first
  session's descriptors are read).
- Routing: `sniffFile` reads 5 bytes at 32769 for `CD001` when the first
  512 bytes match nothing (checked before .lzma, which a block of zeros
  could pass).
- Tests: genisoimage (Rock Ridge + Joliet with symlinks, a FIFO, a 150-byte
  name and a folder 10 deep; Joliet only; plain; El Torito + UDF),
  mkzftree (zisofs), and `hand_iso` in `run_tests.py` (a file in three
  extents, an extended attribute record, an interleaved file, a folder
  loop); cut-off images. CI installs genisoimage and zisofs-tools.

## UDF (`lib/udf.js`)
- Our own reader (ECMA-167, OSTA UDF 1.02 to 2.60). `readDisc` in `lib/iso.js` picks between the two when an image has
  both: UDF, unless the ISO 9660 part has Rock Ridge and holds as much data. Counting files doesn't work: genisoimage's UDF has links as empty files.
- **Finding it:** `NSR02` / `NSR03` from byte 32768 (after any `CD001` descriptors), then an anchor at block 256, or near the end, for blocks of
  2048, 512, 4096 and 1024 bytes. The anchor has two copies of the volume descriptors; the second is read when the first is damaged. Of descriptors
  written again, the highest number counts. Every descriptor's checksum and CRC are checked.
- **Partitions** each have a function that turns a block number into places in the image. *Virtual*: a table in the file whose entry is the
  last block of the disc (1.50 has a signature after the table, 2.00 a header before it). *Sparable*: a table of packets that were moved.
  *Metadata*: folders and entries are in a file, with a mirror that's used when the first is damaged.
- **Files:** extents (short, long, or the data inside the entry), continued in another block when there are many. Extents never written are
  zeros, whatever is in the image there. Files of 2 GB and more are several extents, joined with `Blob.slice`, so nothing is copied.
- **Names** are Latin-1 or UTF-16. Deleted ones are skipped, and so is `Non-Allocatable Space`, a CD-RW's list of bad spots. Times have a zone.
- Listing reads an entry per file, through 64 KB windows, as entries are usually next to each other.
- Not read: strategy 4096 (chained entries; refused), named streams, extended attributes.
- 7-Zip 21.07 reads only plain partitions and version 1.02 style entries, and refuses an image with links. `mkudffs` (udftools) makes empty images of each kind.
- Tests: `hand_udf` in `run_tests.py`.

## Reading PDFs (`lib/pdfread.js`, `lib/pdfimages.js`)
- **The parser** (`openPdf`) is our own, for structure only: objects, tables, filters, encryption, pages. pdf.js would be about 1 MB, and draws pages, which
  nothing here needs. The whole file is read, as objects can be anywhere in it.
- **The table of objects:** the old form, streams (1.5), both at once, and chains of updates, the newest first. If any of it can't be read, or an object
  isn't where it says, the file is searched for `12 0 obj`. A damaged table stream counts too: what comes out of one can be wrong, not just short.
- **Streams:** a wrong `/Length` is put right by looking for `endstream`. Deflate goes through the browser first. If that fails (junk after the data, no
  proper end, damage), `salvage` in `lib/inflate.js` gets every byte that's there, and says if any is missing. Only then do the contents count as damaged. LZW is PDF's, which widens its codes one early. The predictors are PNG's and TIFF's.
- **Encryption** (the standard handler): RC4 from 40 to 128 bits, AES-128, AES-256 (revisions 5 and 6). The empty password is tried first. Strings are encrypted too,
  which matters for a palette. `openPdf` throws an error with `password` set, as the archive readers do.
- **Finding images** means reading each page's contents: resources are often shared by every page, so they don't say what's on which. Only if the contents are
  damaged does everything in the resources count. Inline images don't say how long they are: an uncompressed one goes by its size, others end at an `EI` with page contents after it.
- **Colours:** anything with one channel of up to 8 bits becomes a palette PNG, spot colours included. Spot colours run the PDF's function (all four types; the
  PostScript one is a small interpreter with a fixed list of words). CMYK is the plain sum, as for Photoshop files.
- **A stencil** (`ImageMask`) is saved black where it paints. `pdfimages` writes some the other way round.
- **JBIG2** is stored without a file header, with shared segments apart: they're put back together as a `.jb2`.
- An image is described as plain data (`job`: where its bytes are, filters, colours), which goes to a worker (`pdfimage` in `lib/tasks.js`) with the PDF as a Blob.
- Tests: `make_unpdf_fixtures`, `hand_pdf` and `PdfLock` in `run_tests.py`.

## Copying PDF pages (`lib/pdfpages.js`)
- **What's copied** is each kept page and every object it leads to, with new numbers. Streams keep their bytes and filters; only encryption is undone.
  What a page takes from the page tree (size, crop, turn, resources) is written on the page. The copy never follows a reference back to the tree, the catalog, the tagging or a page that's left out.
- **Written as PDF 1.5:** the small objects packed in streams of 100, and the table a stream. Plain objects would make a packed file's copy much bigger.
- **Places:** links and bookmarks by name are made plain places (page and view), as two files can use the same name. A link to a page that's left out goes;
  so does a bookmark, unless one below it stays.
- **Forms:** only the fields on kept pages. The form's own defaults (`DA`, `Q`) go on each field, and a name another file has used gets `-2`:
  fields with the same name would share a value. A signature's value is dropped, as it signed the whole old file.
- **Layers:** the catalog says which are hidden, so without that they'd all show. A file with every layer off but some (`BaseState /OFF`) gets a list of those that are off.
- **Shared resources:** some programs give every page the fonts and images of the whole file, so a one-page piece would be as big as all of it. When pages are left
  out, the page's contents are read for the names they use, and the rest goes. Not if that can't be certain: damaged contents, an inline image, or an old form or Type 3 font without resources of its own.
- All the files of a split come from one worker job, in one Blob with their sizes in front (`unpackPdfs`), so the PDF is parsed once.
- Tests: `make_pdfpages_fixtures` and `verify_pdfpages` in `run_tests.py`.

## File types (`lib/magic.js`)
`sniffType(bytes)` -> `{ ext, mime }` from magic numbers (png, jpg, gif,
webp, bmp (`BM` and a known DIB header size), avif (`ftypavif` / `ftypavis`, before mp4), tif (`II*\0`, `MM\0*` and BigTIFF's `+`; a .cr2 or .dng too), cr3 (`ftypcrx `, before mp4), icns, dds, exr, pdf, zip, gz, bz2 (`BZh` and a digit), xz, 7z, rar, zst, lz4 (the frame and legacy magics), lz (lzip version 1), lzo (lzop), Z (Unix compress, 9 to 16 bits), pbzx, xar, cab, lzh (an LHA method such as `-lh5-` at byte 2, and a header level up to 3), squashfs (`hsqs`, and big-endian `sqsh`), appimage (an ELF with `AI` 2 at byte 8), tar, rpm, deb, a (ar), cpio, wasm, mp3,
ogg, flac, wav, aiff, au, heic and heif (by brand), mov (`ftypqt  `), m4a (`ftypM4A ` / `ftypM4B `), mp4 (any other `ftyp`, some .m4a files too), webm and mkv (EBML, and whether it says `webm`)); give it 262+ bytes for tar. `extForMime(mime)` maps a mime type to an
extension. `sniffFile(file)` is the routing type: sniffType's ext,
`tar.gz` / `cpio.gz` (or `.xz`, `.zst`, `.bz2`, `.lz4`, `.lz`, `.lzo`, `.Z`, `.pbzx`) for a gzip (or xz, zstd, bzip2, lz4, lzip, lzop, compress, pbzx) whose first decompressed
bytes are a tar / cpio header, `lzma` for a legacy .lzma header (see xz above), `uu`
for text starting with a uuencode `begin` line, `iso` for an ISO 9660 or UDF
image (`CD001` or `BEA01` at byte 32769), `zlib` for zlib data that inflates, `svg` /
`svgz`, `psd` (sniffType: `8BPS`), `ora` / `kra` for a zip that's an OpenRaster / Krita image (its
`mimetype` entry), or `hex` for an xxd / hexdump -C dump. Used by
unbase64 for naming and by the shell for routing.

## Archives in programs (`lib/sfx.js`)
`archiveInside(file)` -> `{ type, offset, file }` or null: the archive in a self-extracting program. `sniffFile` gives such
a file the archive's type, so it's routed like the archive. `core/archive.js` does the cutting: an op with `program: 'rar'` gets
the archive alone as its file. `programs: true` in the registry only makes the file chooser offer `.exe`.
- Only a file that starts with `MZ` or an ELF header is searched. The 1 MB after the program's end comes first (a PE's last section, an ELF's
  section headers, a DOS program's count of pages), then the first 8 MB of the file: IExpress has its cab in the resources.
- The first signature with a good header after it wins. An unpacker has signatures in its own code too, so each is checked: 7z and RAR by their
  header's CRC (and a 7z must be all there), a cab by its version, sizes and zero fields, LHA by reading its list. It gives up after 500.
- A zip is checked by its end record, and isn't cut out: `readZip` finds how much is in front (`bytesBefore`) from where the directory
  really ends. So any zip with something before it opens, and one whose offsets already count the program too (`zip -A`).

## Describing files (`lib/fileinfo.js`)
`describeFile(file, type?)` -> `{ type, text, several }`: what a file is in words,
like file(1), for `file` and the line `open` prints. `several` says a file has
'layers', 'frames', 'pages' or 'sizes' that `lib/frames.js` can list. It starts from
`sniffFile`, then reads the first 4 KB (plus what a format needs from
elsewhere: a zip's central directory, an ISO's volume descriptor, an rpm's
headers, an lzip's trailers, an lzop's block headers, an AppImage's squashfs superblock) for details.
Formats no op reads (ELF / PE / Mach-O, Java classes, fonts, SQLite, PSD,
MIDI, video containers, OLE2, PEM / PGP / SSH keys, …)
are named from their own magic numbers there, not in `magic.js`: a new
`sniffFile` type changes routing (an op with `sniff` stops taking a file by
name once its type is known) and the names decoders give their output.
Text is ASCII / UTF-8 / UTF-16 with a BOM, with its kind (a script's
interpreter, HTML, XML, JSON that parses, a checksum list, mail, a diff)
and CRLF line endings; anything else is `data`. A header that doesn't
parse gives the format's plain name; it never throws for a readable file.
How `file` and `open` use it:
[../done/2026-12-26-file-and-open.md](../done/2026-12-26-file-and-open.md).

## Browser gotchas
- Firefox's `createImageBitmap(blob)` won't decode a WebP Blob made of parts
  whose first is the 4 bytes `RIFF` ("The image could not be decoded"). The
  same bytes in one piece decode, and so does the multi-part Blob through
  `<img>`. It looks as if the format is sniffed from the first part alone.
  `lib/frames.js` `joined` puts neighbouring byte arrays into one part.
- Firefox's ICO decoder reads a BMP entry's palette as 2^bits colours
  whatever `biClrUsed` says, so an 8-bit icon with a 226-colour palette
  (Pillow writes those) decodes with its pixels shifted. The same DIB as a
  BMP file decodes fine. `lib/frames.js` pads the palette to 256 and sets
  `biClrUsed` to 0. Without `-f`, `convert` hands the whole ICO to the
  browser, so it would show the same fault if the image the browser picks
  is one of those (not seen or tested).
- Firefox's `decodeAudioData` divides a 16-bit WAV's positive samples by 32767
  and its negative ones by 32768, but a FLAC's all by 32768. The same sound in both differs by up to one step.
- Firefox's `new Response(stream).blob()` turns a stream error into a bare
  AbortError. Use `streamToBlob` from `core/streams.js`.
- `Object.assign(obj, { get x() {} })` copies the getter's value once, not
  the getter.
- Chrome's save dialog needs the click's user activation, which expires
  during long jobs: call `prepareSave()` before the work.
