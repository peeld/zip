# Adding an operation (op)

See also: [command-line.md](command-line.md) (how the shell runs ops and
routes files) and [formats.md](formats.md) (format libraries, shared decisions).

Each tool on the site is an **op**: one command, one folder. The user types
the op's id at the prompt to run it. An op's code is downloaded only the
first time its command runs, so adding ops doesn't slow down the first page load.

## Layout

```
public/
  index.html, app.js, style.css   shell: drop zone + command prompt + lazy loader (no op code)
  core/                           shared helpers every op can use
    ui.js                         el, button, row, table, task (text progress/status), textBar, fmtBytes, isAbort
    files.js                      chooseFiles, filesFromDrop, acceptsFiles, pickOp, openerFor, openersFor, opsFor, splitSet, prepareSave, download,
                                  pickDirectory, writeToDirectory, makeDirs, safePath
    viewer.js                     viewer (text / hex / image panel), decodeText, hexDump
    options.js                    registry options: tokenize, parseArgs, formatArgs, optionHelp, completeArg, optionsForm (the popup)
    streams.js                    countBytes, readStart, streamToBlob
    transform.js                  transformOp: the whole UI for a one-file-in, one-file-out op
    archive.js                    archiveOp: the whole UI for opening an archive (list/view/save/extract all)
    grid.js                       grid: the contact sheet archiveOp shows for images (lazy thumbnails), isImageName, cutMiddle
    pack.js                       packOp: the whole UI for packing files into one archive
    stills.js                     stills, drawFrame (frames of a video as images)
    products.js                   products: the "made" list on the right (name = download link, [view] [x], [clear])
  lib/                            format/processing libraries shared by several ops
    zip.js                        createZip, readZip, openEntry, peekEntry, entryBlob
    zipcrypt.js                   ZipCrypto and WinZip AES decryption for zip.js (AES-CTR, HMAC-SHA1, PBKDF2)
    codepage.js                   decodeNames, NAME_PAGES, passwordBytes: the old code pages, for zip.js
    gzip.js                       gzip, gunzip, parseHeader, gunzipName, isGzip
    xz.js                         unxz, xzInfo, lzmaInfo, unxzName, isXz, crc64 (.xz and legacy .lzma, decode only)
    lzma.js                       LzmaDecoder, lzma2Chunks, lzmaAlone, lzmaRaw, isLzmaAlone (the LZMA core, for xz and 7z)
    zstd.js                       unzstd, zstdInfo, unzstdName, isZstd, xxh64 (.zst, decode only)
    lz4.js                        lz4, unlz4, lz4Info, unlz4Name, isLz4, xxh32, lz4Block, unlz4Block (.lz4 frames and the legacy format, both directions)
    squashfs.js                   readSquashfs, squashfsFile, unpackBlock, appImageOffset, isSquashfs, isAppImage (squashfs 4, decode only)
    xar.js                        readXar, xarFile, isXar (.xar, macOS .pkg and .xip, decode only)
    cab.js                        readCab, openCabEntry, cabWalk, cabFolder, cabSet, cabParts, isCab (.cab, decode only)
    lzx.js                        LzxDecoder (LZX as cabs use it)
    lha.js                        readLha, openLhaEntry, lhaData, isLha (.lzh / .lha, decode only)
    rar.js                        readRar, openRarEntry, rarWalk, rarData, rarVersion (.rar 4 and 5, decode only)
    unrar.js                      Unrar: RAR's decompression (2.9 and 5), for rar.js
    rarcrypt.js                   keys and AES-CBC decryption for encrypted RAR archives (the decryption for .7z too)
    ppmd.js                       Ppmd (with RAR's range coder), ppmdChunks (a 7z stream): PPMd variant H, decode only
    blake2sp.js                   blake2sp (RAR 5's other checksum)
    lzo.js                        lzo1xDecode (one LZO1X block, for squashfs and lzop)
    lzip.js                       unlzip, lzipInfo, unlzipName, isLzip, lzipDictSize (.lz, decode only, on lzma.js)
    lzop.js                       unlzop, lzopInfo, unlzopName (.lzo, decode only, on lzo.js)
    compress.js                   uncompress, uncompressName, compressBits (.Z, Unix compress, decode only)
    pbzx.js                       unpbzx (the xz chunks around the cpio in a macOS .pkg or .xip, decode only)
    bzip2.js                      bunzip2, bunzip2Chunks, bunzip2Name, isBzip2 (.bz2, decode only)
    7z.js                         read7z, open7zEntry, sevenZipWalk, is7z (.7z, decode only)
    7zcrypt.js                    the key for an encrypted .7z (the decryption is in rarcrypt.js)
    bcj2.js                       bcj2Chunks (the BCJ2 x86 filter in a .7z: four streams in, one out)
    filters.js                    deltaFilter, BRANCH_FILTERS (BCJ, for each processor): decode filters shared by xz and 7z
    iso.js                        readDisc, readIso, openIsoEntry, isIso (ISO 9660, and which part of a disc image to read)
    pdfread.js                    openPdf, Lexer, unfilter, unlock (a PDF's objects, streams, pages and encryption)
    pdfimages.js                  listPdfImages, pdfImage (the images in a PDF)
    pdfpages.js                   pagePlan, pdfInfo, writePages, unpackPdfs (PDFs made of the pages of others)
    udf.js                        readUdf, openUdfEntry, hasUdf (UDF: DVD, Blu-ray, Windows install ISOs)
    brotli.js                     brotli, unbrotli, canBrotli, canUnbrotli (the browser's native codec)
    zlib.js                       zlib, unzlib, zlibInfo, isZlib, adler32, gitObject (native, with lib/inflate.js when that fails)
    decompress.js                 compression, decompress (gzip / xz / zstd / bzip2 / lz4 / lzip / lzop / compress / pbzx around a tar or cpio; loads xz.js / zstd.js / bzip2.js / lz4.js / lzip.js / lzop.js / compress.js / pbzx.js on demand)
    base64.js                     base64Encode, base64Decode, parseDataUrl, unbase64Name
    uu.js                         uuEncode, readUu, openUuEntry
    hex.js                        hexEncode, hexDecode, hexFormat, unhexSize
    textenc.js                    base32/ascii85/qp/url encoders and decoders, ENCODINGS, detectEncoding, decodedTextName
    tar.js                        readTar, openTarEntry, tarWalk, createTar, tarName
    ar.js                         readAr, openArEntry, createAr, arNames, arName
    cpio.js                       readCpio, openCpioEntry, cpioWalk, createCpio, cpioName, cpioFormat, isCpio
    source.js                     blobReader, streamReader, toStream (byte sources for the tar/cpio parsers)
    dostime.js                    fromDos, dosDate, unixDate, fileTime (the dates in zip, cab, LHA and RAR files)
    crc32.js                      CRC_INIT, crc32Update, crc32Final (slicing-by-8)
    hash.js                       ALGOS, hasher, hashStream, formatSums, parseSums, sumsFileAlgo, parseExpected
    magic.js                      sniffType (magic numbers -> { ext, mime }), extForMime, sniffFile (routing), decodedName, isSvg
    fileinfo.js                   describeFile: what a file is, in words, like file(1) (the `file` and `open` commands)
    image.js                      convertImage, imageInfo, imageNotes, canWrite, OUTPUTS (the browser's codecs; ICO writer), svgSize, sizedSvg, svgText, colourRgb
    imagefmt.js                   READERS (QOI, PNM, TGA), WRITERS (GIF, BMP, TGA, QOI, PPM), gifColours, gifData, medianCut: RGBA pixels, no canvas
    tiff.js                       readTiff, tiffInfo, writeTiff, isTiff (TIFF / BigTIFF; loaded by image.js only for a TIFF)
    ccitt.js                      ccitt (fax G3 / G4 / RLE decoding, for tiff.js)
    psd.js                        readPsd, psdInfo (a Photoshop file's merged image; loaded by image.js only for one)
    exr.js                        readExr, exrInfo (OpenEXR layers, parts and channels; loaded only for one)
    piz.js                        unpiz (one of OpenEXR's compressions; loaded only for a file that uses it)
    b44.js                        unb44 (two of OpenEXR's compressions; loaded only for a file that uses it)
    dwa.js                        undwa (two of OpenEXR's compressions; loaded only for a file that uses it)
    half.js                       halfTable, toHalf (16-bit floats, for the OpenEXR files above)
    animate.js                    convertAnimation, animationPlan (every frame of an animation, as an APNG, WebP or GIF), animateImages, imagesPlan (separate images as one)
    sheet.js                      sheetPlan, previewPlan, drawSheet (images or frames as labelled tiles on one image)
    pdf.js                        imagePages, pdfPlan, writePdf (images as a PDF, a page each), jpegParts, PAPERS
    crop.js                       parseRatio, parseArea, areaText, fitRatio, moveBox, resizeBox (the crop box's arithmetic)
    frames.js                     readFrames, frameLabel, framePngs, duration, loopText (the frames of a GIF / APNG / WebP, combined on a canvas)
    audio.js                      audioInfo, audioText, tagsText (what a sound file is), audioPlan, keptChannels, channelNotes, OUTPUTS
    pcm.js                        audioLevels, convertAudio (samples read, mixed, resampled, written as WAV / AIFF / FLAC / MP3)
    boxes.js                      boxes, inside, topBoxes, readMoov (the boxes of an MP4, for audio.js and video.js)
    video.js                      videoInfo, videoText, videoDetails, trackTexts (what a video file is), parseTime, clockText, stillName, stillTimes
    mp4.js                        openMp4, editMp4 (an MP4 cut, or without its sound or metadata, or its sound as an .m4a; nothing re-encoded)
    mkv.js                        readMkv (WebM / Matroska headers, for video.js; loaded only for one)
    flac.js                       decodeFlac, flacEncoder
    mp3.js                        mp3Encoder (LAME, public/vendor/lame/)
  vendor/<name>/                  third-party libraries, unmodified, with LICENSE + VERSION (lame)
  ops/
    registry.js                   GROUPS (help headings) and OPS (id = command name, group, title, description, input)
    open/ file/ unzip/ untar/ unar/ uncpio/ un7z/ uniso/ unpdf/ unsquashfs/ unxar/ uncab/ unlha/ unrar/ zip/ tar/ ar/ cpio/ gunzip/ gzip/ unxz/ unzstd/ bunzip2/ unlz4/ unlzip/ unlzop/ uncompress/ unbrotli/ brotli/ unzlib/ zlib/ lz4/ unbase64/ base64/ uudecode/ uuencode/ unhex/ hex/ decode/ encode/ hash/ convert/ crop/ frames/ animate/ sheet/ pdf/ pdfpages/ video/ audio/   one op.js each
```

Rules:
- `core/` holds UI and file-I/O building blocks. It must not import from `lib/` or `ops/`.
- `lib/` holds processing code with no DOM (zip, image codecs, …). It can be used by several ops.
- `ops/<id>/` holds only that op's UI and workflow. Code in one op's folder
  isn't imported by another op. Move anything shared to `core/` or `lib/`.

## Steps

1. Create `public/ops/<id>/op.js` (use lowercase letters, digits or `-` for the id).
   The page has one drop zone at the top. Files reach the op through the
   `addFiles` function that `mount` returns:

   ```js
   import { button, row, task, isAbort } from '../../core/ui.js';
   import { prepareSave } from '../../core/files.js';

   export function mount(root) {
     const t = task();
     let input = null;
     const go = button('Convert', run, { primary: true, disabled: true });

     root.append(row(go), t.el);
     t.status('no file yet');

     async function run() {
       let out;
       try { out = await prepareSave('result.txt'); }   // ask for the save location first
       catch (e) { if (isAbort(e)) return; return t.fail(e); }
       try {
         t.status('Working…');
         const result = new Blob([(await input.text()).toUpperCase()]);
         await out.write(result);
         t.status(`Saved ${out.name}`);
       } catch (e) { t.fail(e); }
     }

     // files: [{ path, file }], already filtered by the registry `input`.
     return { addFiles([f]) { input = f.file; go.disabled = false; t.status(f.path); } };
   }
   ```

   **One file in, one file out?** (compress, decode, convert) Don't write the
   UI: `core/transform.js` has it (file info, output name, progress, and the
   result listed under "made": the name downloads it, [view] [x]). The whole op is then:

   ```js
   import { transformOp } from '../../core/transform.js';
   import { gzip } from '../../lib/gzip.js';

   export const mount = transformOp({
     verb: 'Compress',
     outName: (file) => `${file.name}.gz`,
     transform: ({ file, stream }) => gzip(stream(), { name: file.name }),
     save: { description: 'Gzip file', mime: 'application/gzip', ext: '.gz' },
   });
   ```

   `transform` returns a ReadableStream. `stream()` is the input, already
   counted for the progress bar. An op that reads the file another way
   (`Blob.slice`, like gunzip) calls `onBytes(n)` itself. `inspect(file)` can
   read the header when the file arrives, return `{ text, size }` to show,
   and throw to reject the file. See `ops/gunzip/op.js`.

   **A select in the panel?** `transformOp({ choice: { label,
   options: [[value, text], …], option } })` adds one; its value reaches
   `transform`, `outName` and `inspect` as `choice`, and inspect can set it
   when a file arrives. `option` names the registry option it is, so the
   prompt sets it. See `ops/decode/op.js`. Other registry options reach
   `transform` as `options` (`ops/hex/op.js`).

   **Controls of its own?** `panel: () => ({ el, show(info, options), hide(), options() })`
   puts them between the file's description and the name. `show` runs after each
   `inspect`; `options()` gives the registry options they set, so the popup
   and `transform` see them. See `ops/crop/op.js`.

   **Several files out?** `transform` can return `[{ name, stream }]` instead (or
   a promise of it): they're made one after another. See `ops/audio/op.js`.

   **Opening an archive?** `core/archive.js` `archiveOp({ noun, open })` is
   the whole unzip/untar UI (list, view, save one, extract all, all as a zip). `open(file)`
   returns a reader: `{ entries, open(entry) → stream, peek?, each?, note? }`
   (see the comment at the top of the file, and `ops/untar/op.js`). An entry's `mtime` and `mode`, if it has them, go into that zip. An entry
   with `link` or `special` set (`'fifo'`, `'char device'`) is listed but not
   saved or extracted. A reader with `encrypted` (a count) gets a password
   field, and `open` / `peek` get `{ password }` (`ops/unzip/op.js`).
   `sizeLabel` changes the word after the total size (`uudecode`: 'decoded').
   When some entries are images (by name), the listing gets List / Grid
   buttons and a contact sheet of thumbnails (`core/grid.js`), with no work in
   the op. A reader where reading one entry means reading everything before it
   (a compressed tar, a solid 7z) sets `sequential: true`, so the thumbnails
   are made in one `each()` pass instead of one `open()` each.
   A reader whose entries are made when they're read (`frames`: a PNG per
   frame) gives `size: null`; the viewer then makes the entry whole, and
   "Extract all" counts entries for its progress. `columns` (`[{ label, num }]`)
   with `cells` on each entry replaces the Size column, `summary` replaces
   "N files, X uncompressed", and an entry's `label` is its tile's label in
   the contact sheet. Registry options reach `open(file, options)`, and a
   change opens the file again (`frames --raw`). See `ops/frames/op.js`.

   **Packing files into one archive?** `core/pack.js` `packOp` is the whole
   zip/tar/ar UI (name box, an optional checkbox, create, the "made" list). It
   packs every file in the list on the left: an op whose API has
   `setFiles(files)` is sent the whole list by the shell whenever it changes,
   instead of `addFiles`. The name box is the registry option `name` and the
   checkbox the bool option `option.name` (`tar backup --no-gzip`). Any other
   options (`tar -H ustar`) have no field in the panel: they reach `make` as
   `options`, and `note(options)` can add a word to the "Created" line. See `ops/tar/op.js`.
   `password` adds a checkbox for a bool option and, while it's on, two password fields; `make` gets `{ password }`
   (`ops/zip/op.js`). A password is never an option: those go into the URL and the history.
   `field` adds a text box for a text option. Files that are encrypted already: `inspect` returns `locked`, and gets `{ password }` from a field
   that's shown for it (`ops/pdfpages/op.js`).
   `choice` adds a select for a format, `inspect(files)` looks at the list when
   it changes, and `describe(found, options)` says what will be made, or the
   `error` that stops it. `make` can return several files, `[{ name, data }]`.
   `preview(found, options, { onProgress, stale })` returns `{ blob, text }`, an image of
   what will be made, shown under the panel and drawn again on a change.
   See `ops/animate/op.js` and `ops/sheet/op.js`.

   **Results go on the right.** An op that makes files lists them with
   `core/products.js` (`made.add(name, blob, { mime })`) rather than saving
   straight away; the user downloads it by clicking its name. Source files stay on the left.

2. Add the op to `public/ops/registry.js`. The `id` is the command the user
   types, so keep it short (`resize`, not `resize-image`). `group` must be a
   key of `GROUPS` (add one if needed; `GROUPS` order is the heading order in
   `help`). Within a group, list order is `help` order.

   ```js
   { id: 'upper', group: 'text', title: 'Uppercase text', description: 'Convert a text file to upper case.',
     input: { accept: '.txt,text/plain' } },
   ```

   `description` is shown in `help` and as the `# comment` line above the op.
   `title` is a longer name ("Uppercase text"), shown by `help <cmd>`. The
   registry test requires `title`, `description` and a known `group`.

   `input` (`{ accept, sniff, running, multiple, folders, split }`, `accept` in `<input accept>`
   syntax) says which files the op takes. `sniff` lists content types from
   `lib/magic.js` `sniffFile` (`['zip']`); a recognised type beats the name. `except` lists extensions
   it never takes (`video`: an .m4a that says it's an MP4). `running` lists
   more types it takes only while it's the running command (`unzip`: an
   OpenRaster / Krita image, which otherwise goes to `convert`). Leave it out if the op takes no
   files. An op that takes any files but works on images says how many it needs
   (`images: 2`; `orSeveral: true` if one with several pictures will do), so it isn't
   offered for a text file. Files dropped while no op runs get a list of the ops that can take them
   (`opsFor`). Otherwise they go to the running op if it accepts them, or else to
   the first op in the registry that does. So list specific ops (`.zip` only)
   before catch-alls (`zip` takes anything). An op listed after a catch-all
   (`gzip`, `input: {}`) only gets files while it's the running command. `pickOp` tests in
   `test/zip-test.js` pin down the current routing.

3. Put the op in an area in `test/areas.json` and run
   `python3 test/run_tests.py <op id>`. It mounts that area's ops and fails if
   any of them throws. A full run (no arguments) mounts every op.

## The op contract

- `mount(root, ctx)` is called once, the first time the command runs, with an
  empty element. `ctx.open(path, id)` opens it in the op `id`; `ctx.open(path)` runs `open <path>` for a file on the list
  (the `file` op's "opens with" buttons); `ctx.list(files)` adds files it made to the list (`video`'s stills); `ctx.options` / `ctx.openOptions`
  are below. Build the UI inside it. If the op has `input`, return
  `{ addFiles(files) }`. It can be called many times (the user drops more
  files) and must be ready as soon as `mount` returns.
- Settings (a format, a quality, a size) go in the registry as `options`,
  not as hand-made controls: the shell then parses them as flags, shows
  them in the options popup and lists them in `help`. The op gets
  `mount(root, { options, openOptions })` and should return
  `setOptions(values)` and `getOptions()`; `transformOp` does all of this
  (map its select to an option with `choice.option`). The shell keeps
  settings for the next visit; mark an option that belongs to one file or
  one run (a name, an offset, a hash) `remember: false`. If the command
  has a well-known name elsewhere (`xxd`, `sha256sum`), add it to the
  registry `aliases`, with the words it stands for. See
  [command-line.md](command-line.md), "Options".
- Don't add a drop zone or "choose file" button inside the op: the page's
  drop zone at the top does that.
- The panel is detached, not destroyed, when the user runs another command,
  so the op's state (selected files, results) is still there when they run it again.
- The shell shows the registry `description` above the op as a `# comment`
  line, so the op doesn't need its own heading.
- Use the `core/ui.js` helpers (`button`, `table`, `task`) so the op picks up
  the terminal look (`[ buttons ]`, text progress bar) automatically.
- Keep heavy imports (large libraries, `.wasm`) inside `op.js`, or load them
  with `await import()` when the user clicks "run". That way they're only
  downloaded when needed.
- If an op needs its own styles, prefer classes already in `style.css`.
  Otherwise add a `<link rel="stylesheet">` from `mount()`, pointing at
  `new URL('./op.css', import.meta.url)`.
- Network access is blocked by the page's CSP (`connect-src 'none'`). Ops must
  work purely locally. A URL typed at the prompt reaches an op as an ordinary
  `{ path, file }` (the shell fetches it in the network frame, see
  [command-line.md](command-line.md), "URLs"), so an op needs nothing to take one. Any data or `.wasm` an op needs must ship as files under
  `public/` and be loaded with `import`.
  - **WebAssembly:** `fetch('./x.wasm')` is blocked too. Convert it with
    `python3 tools/wasm2js.py x.wasm` (writes `x.wasm.js`, the bytes as
    base64) and load it with
    `loadWasm(new URL('./x.wasm.js', import.meta.url), imports)` from
    `core/wasm.js`, inside `run` so it's only downloaded when used. Commit the
    `.wasm` source or a note on how it was built next to the `.wasm.js`. See
    [formats.md](formats.md), "WebAssembly".
- Slow JS decoders: add them to `lib/tasks.js` and call
  `offload(task, blob, args)` from `lib/offload.js`, so they run in a Web
  Worker. Native streams (`DecompressionStream`) don't need it. See
  [formats.md](formats.md), "Web Workers".
- Large files: work on streams (`Blob.stream()`, `TransformStream`) and pass
  `out.write()` a ReadableStream, so nothing has to fit in memory. Avoid
  `new Response(stream).blob()`: Firefox replaces the stream's error with a
  bare AbortError. Use `streamToBlob` from `core/streams.js`.

## Third-party libraries

The rule is "keep it light", not "write everything ourselves". A library is
fine when it's light, powerful and brings little baggage. Prefer, in order:
a native browser API, then a small library, then our own code. Writing our own
is still right when it's only a few hundred lines and the format is simple
(tar, ar, cpio, base64).

A library is OK when:
- **It's small for what it does.** Rough guide: tens of KB minified for a
  codec. Anything around 1 MB (a big `.wasm`) needs a clear payoff, such as
  one library replacing many formats.
- **It has no dependencies of its own**, or very few, and none that pull in
  a framework or Node polyfills (`Buffer`, `fs`, `process`).
- **It ships as an ES module** (or a single file that's easy to wrap as one)
  and runs in the browser as-is. No bundler, no build step.
- **It works locally.** No CDN, no network calls, no telemetry. It must run
  under the page's CSP.
- **Its license is permissive** (MIT, BSD, Apache-2.0, zlib, ISC) or
  otherwise compatible. Check what it bundles too (libarchive's unrar code is
  under the unRAR license).
- **It's maintained, or finished.** A small, stable codec that hasn't
  changed in years is fine.

How to add one:
- Copy the file(s) into `public/vendor/<name>/`, unmodified where possible,
  with its `LICENSE` and a `VERSION` (or a note in the file header) saying
  the version and where it came from.
- Wrap it in `lib/<format>.js` so ops keep the same stream interface
  (ReadableStream of Uint8Array) and don't import the vendor code directly.
- Load it only when needed: import it from the op's `op.js` or
  `await import()` it on "run", never from `app.js` or `core/`.
- Note the library and why it was picked in [formats.md](formats.md), and credit
  it, with its licence, in `thanks` (`core/about.js`).

## Saving: why `prepareSave` comes first

Chrome's save dialog (`showSaveFilePicker`) only opens directly from a click.
After a long job the click no longer counts and the dialog is refused. So:
call `prepareSave()` (or `pickDirectory()`) first, do the work, then call
`out.write(blob)`. In Firefox/Safari, `prepareSave` falls back to a normal
download.
