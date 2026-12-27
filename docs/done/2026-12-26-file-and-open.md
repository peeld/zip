# 2026-12-26: file and open (lib/fileinfo.js)

Two commands under a new first `help` group, "any file" (`general`). How
the shell handles them: [../ref/command-line.md](../ref/command-line.md),
"Routing dropped files".

- **`file`** says what each file on the list is, like file(1), and which
  command opens it. It works on the whole list (`setFiles`, as `hash` does),
  so it takes files only while it's running. The "opens with" column is a
  button that runs `open <path>` (`ctx.open`, now passed to every op's
  `mount`).
- **`lib/fileinfo.js`** `describeFile(file, type?)` starts from `sniffFile`,
  then reads the header (the first 4 KB, plus what a format needs from
  elsewhere: a zip's central directory, an ISO's volume descriptor, an rpm's
  headers, the start of a zlib stream). For the formats ops read it adds
  details: the gzip name and time, tar flavour, cpio format, 7z / RAR
  version, rpm name-version-release, ISO volume label, a git object, image
  size / alpha / animation / EXIF / GPS (`imageInfo`), what a zip is (docx /
  xlsx / pptx, ODF, EPUB, jar, apk, wheel) and whether it's encrypted.
  Formats no op reads are named from their own magic numbers there, not in
  `magic.js`: ELF (PIE or not, static or dynamic, machine), PE (DLL, GUI /
  console / EFI, .NET), Mach-O and universal binaries, Java classes, dex,
  SQLite, fonts, PSD, MIDI, Matroska / WebM, AVI, WAVE / FLAC details, Ogg
  codecs, MP4 / QuickTime / HEIC brands, OLE2 (old Office, .msi), CAB,
  lzip, .Z, lzop, squashfs, xar, JPEG XL / 2000, PEM, PGP, age, OpenSSH
  keys, RTF, PostScript, .lnk, BitTorrent. Anything else is text (ASCII,
  UTF-8, UTF-16 with a BOM; CRLF line endings; a script's interpreter;
  HTML, XML, RSS / Atom, JSON when it parses, checksum lists, mail, diffs)
  or `data`. A header that doesn't parse gives the format's plain name.
  It never throws for a file it can read.
  - Why not in `magic.js`: a new `sniffFile` type changes routing (an op
    with `sniff` stops taking a file by name once its type is known) and
    the names decoders give their output.
- **`open`** takes one file while it's running and keeps none: the shell
  (`app.js` `openWith`) hands it to `core/files.js` `openerFor`, the first
  op in the registry that reads it by content or name, leaving out the
  ops that take any file. Unlike `pickOp` that includes `convert`, so an
  image opens there. The screen shows `> open`, a line from
  `describeFile` (`backup.dat: tar archive, gzip-compressed -> untar`),
  then the reader's panel. A file nothing reads stays in open's panel,
  which says what it is. `open <name>` (a positional, not remembered)
  opens a file on the list by path, or by name when only one file has it;
  Tab completes the names.
- **The `un*` commands stay.** The open question in
  [../todo/new-ops.md](../todo/new-ops.md) was whether they should become
  aliases of one `open`. They don't: each keeps its own panel, and a
  decompressor that's running still gives a `.tar.gz` back as a `.tar`.
- **Tests:** `openerFor` and `pickOp` routing for both, `describeFile` on
  fixtures and hand-made headers (ELF, PE, SQLite, PNG, wasm, a Java class,
  PDF, docx, ODT, text kinds, a cut-off zip), both panels, and the shell: a
  drop while `open` runs (a `DataTransfer` drop event in the page), `open
  <name>` (found, not found, nothing reads it), Tab completion, `file`'s
  table and its button. 1495 pass.
