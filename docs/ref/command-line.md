# The command line (shell)

How the page works for the user, and where that lives in the code. Open work
is in [../todo/commands.md](../todo/commands.md).

## Page layout
The page starts bare: one line to drop or choose files, the CMD banner, a line
saying files stay in the browser, a `help` link, and the `>` prompt, in one
column with no rules. All of it is the terminal's column (`.side`), so with
output the split runs the full height of the window, with nothing across the top. Each command replaces the output area. The whole window
is a drop target.

When the page opens, the line to drop or choose files is a bordered frame in the
middle of the window instead (`#welcome`), under a line saying what the page does. Its `[x]`, a click outside it or Escape
closes it, and the line at the top shows. So does using the page: running a
command, opening a file, or the options popup. A link that runs a command
(`#convert`) never shows it. The line keeps its space while the frame is open,
so a click on `help` still lands on it.

Rules come with what they divide. `screen()` in `app.js` sets `body.open` when
there is output, which opens the output area and draws the rule beside it; the
file list, the viewer and the network frames bring their own rule.

`clear` empties the output, and closes the viewer and finished network frames.
The banner counts as part of the screen, so it goes too, until the next visit;
what's left is one line (`drop files here or [choose files]`) and the
prompt. The file list, a fetch still going, the settings and the up / down
history stay.

With output, at 1100px and wider the page has two equal columns: the drop zone, the uploaded
files, the file viewer and the prompt on the left (sticky), and the output
area on the right. On narrower screens they stack in that order.

With output the page is drawn like a technical diagram: 2px solid rules (`--line`, in
`--rule`) divide sections (left column, output) and sub-sections (file list,
file viewer; an op's title strip, its "made" list and viewer).
They run edge to edge and meet in T-junctions: the column divider is
`#out`'s left border, and `#out` stretches to the foot of the page. Spacing is
padding inside each cell, never a margin between cells, so rules touch; a
full-width rule inside a padded cell pulls back by `--pad`. Lines inside
content (table heads, input underlines, the file-list head) stay 1px dashed.

## The clipboard
`core/clipboard.js`; the `paste` handler is at the end of `app.js`. What a text is: `lib/textkind.js`.
- **Files and pictures** are taken wherever the focus is, and go the way dropped files do. The browser calls
  every copied picture `image.png`, so they're named `pasted-1.png`, `pasted-2.png`, …. A real file called
  `image.png` keeps its name: its date is older than the paste.
- **Word and Excel** put a picture of the text beside the text. In a text field the text wins.
- **A picture copied from a web page** (there's an `<img` in the clipboard's HTML, which is searched and never
  shown) gets a line under the prompt: it's a new PNG, without the original's metadata or animation.
- **URLs** go to the prompt, several lines of them joined into one. They're fetched on Enter: a paste alone never connects.
- **Text** pasted outside a field becomes a file, named by what it looks like, so that the right commands are offered:
  `pasted-1.b64` (base64, or a `data:` URL with base64), `.hex` (a dump, or plain hex), `.uu`, `.svg`, a checksum list as
  `.sha256`, `.md5`, … or `.sfv`, and anything else `.txt`. Base64 has to be padded, or mix capitals, small letters and
  digits, or it could be a word.
- **At the prompt** text becomes a file if it has several lines, is over 1000 characters, or is a base64 `data:` URL. One
  line that looks like one of the kinds above is taken only while the prompt is empty. Other text stays at the
  prompt, and text pasted in any other field stays there.
- **A single hash** (`ba7816bf…`, `sha256:…`, or with colons) goes to the prompt as `hash --check <hash>`. Eight digits
  (a CRC-32) could be anything, so they're only text.
- **An SVG without `xmlns`**, as copied out of a web page, gets one: nothing draws the file otherwise. A line under the
  prompt says so. Its `encoding="…"` is dropped, as the file is UTF-8 now.
- **`[paste]`**, beside `[choose files]`, is for phones, which have no paste key (`navigator.clipboard.read()`). The browser may ask
  first. It gets pictures and text only, not files copied in the file manager. It's hidden where the
  browser can't do it: an older one, or a page on plain `http:`.
- **`[copy]`** on a made file: text as text (up to 16 MB), PNG as it is, and JPEG, WebP, GIF, BMP and APNG as a PNG
  (the one image type browsers put on the clipboard). Other files don't have the link, nor does a browser
  with no `ClipboardItem`, or a page on plain `http:`.

## Uploaded files
Source files on the left, results on the right. Every file that is dropped
or chosen is listed inside the drop zone for the rest of the visit, even
after other commands run (`uploaded` in `app.js`; a file dropped twice is
listed once). Each row has:
- the name, a button: one click shows the first 64 KB in the text/hex viewer
  (`core/viewer.js`, loaded on first use) under the drop zone (an image opens
  as the image, Image mode) and hands the file to the running op (same
  routing as a drop). This is how a one-file op (gzip, base64, …) picks its
  input. The row stays marked (`.picked`, `aria-current`) until another is
  clicked.
- `[x]`: remove it from the list. `[clear]` removes them all.

Ops that take many files (zip, tar, ar, hash) always work on the whole list: their
API has `setFiles(files)`, which the shell calls whenever the list changes.
They don't list the files again on the right.

What an op makes (an archive, a compressed or decoded file) is listed under
"made" in its panel on the right (`core/products.js`): the file name is a
download link (a `blob:` URL, revoked when the product goes), `[copy]` (text and pictures), `[view]` (text/hex viewer), `[x]`, and `[clear]`. After `[clear]`,
the op's button (`Create zip`, `Compress`, …) makes it again. Making the same
name again replaces the older product. Products are Blobs in memory.

The list only holds `File` references. Nothing is copied or stored, and it's
gone on reload.

## Commands
- `public/ops/registry.js` lists the ops: `{ id, group, title, description, input, options, aliases }`.
  `aliases` are other names, each standing for the op plus some words:
  `sha256sum` / `md5sum` / … / `crc32` = `hash <algo>`, `xxd` = `hex`,
  `base32` / `base32hex` / `ascii85` = `encode <format>`, `topng` /
  `tojpg` / `towebp` / `togif` / `toico` = `convert <format>`, `unlzma` = `unxz`, `lunzip` = `unlzip`,
  `montage` = `sheet`, `img2pdf` / `topdf` = `pdf`, `pdfimages` = `unpdf`, `joinpdf` / `pdfunite` = `pdfpages`, `splitpdf` / `pdfseparate` = `pdfpages -s 1`, `towav` / `toflac` / `tomp3` = `audio <format>`, `trim` = `video`, `mute` = `video --no-sound`, `tom4a` = `video -m sound`.
  Words typed after an alias come after its own (`sha256sum md5` hashes
  both). The echo shows the line as typed; the popup, Tab completion and
  `help <alias>` (which shows the op, with an `also:` line) work the same
  as for the op. Editing the popup rewrites the line with the op's name.
  The `id` is the command name. `GROUPS` gives the `help` heading order;
  within a group, ops are listed in registry order.
- `open` and `file` are ops (group `general`, "any file", listed first by
  `help`), but the shell handles `open`'s files and `open <name>` itself
  (below, "Routing dropped files").
- Built-ins in `public/app.js`: `help` (aliases `?`, `ls`), `help <cmd>`
  (title, description, accepted files, options, what's set now, `#<id>` link), `help <group>`,
  `clear` (alias `cls`), and `reset` (forget the saved settings and
  history) / `reset <cmd>` (that op's options back to the defaults, in its
  panel too), and `info`, `thanks` and `eula` (their text is in
  `core/about.js`; `help` links them at the top, not under "shell"). Unknown commands print `command not found`.
- Tab completion (candidates on a hint line under the prompt) of the
  command, of `help <command or group>` and `reset <command with options>`
  (`argWords` in `app.js`), and of an op's flags and values (below); up/down
  history. The history (the last 100 lines) is kept for the next visit (below).
- The line is split into words by `tokenize` (`core/options.js`): quotes keep
  spaces, a backslash escapes. Words after the command are its options (below).

## Options
An op's settings are declared in the registry (`options`, schema in
`core/options.js`), so the shell can parse, show and complete them without
loading the op. The ops with options:

| op | options |
|---|---|
| `convert` | `[to]`, `-q <1-100>`, `-w` / `-h <px\|%>`, `-b <colour>`, `-c <2-256>`, `--no-dither`, `-f <n\|last\|2-4\|layer>`, `--speed <x>`, `--loop <n>` (0: forever) |
| `crop` | `[w:h]` (or `free`), `-a <WxH+X+Y>`, `-t <format>` (`same`: the file's own), `-q <1-100>`, `-b <colour>` |
| `frames` | `--raw` (each frame as stored, not combined) |
| `animate` | `[to]`, `-n <name>`, `-d <ms>` (each image), `--loop <n>` (0: forever), and `convert`'s `-q`, `-w`, `-h`, `-b`, `-c`, `--no-dither` |
| `sheet` | `[to]`, `-n <name>`, `-c <columns>`, `-w <px>` (a tile), `-b <colour>`, `--no-labels`, `-q <1-100>` |
| `pdf` | `[paper]` (`fit`, `a4`, `letter`, `a3`, `a5`, `legal`), `-n <name>`, `-m <mm>`, `-q <1-100>` (JPEGs where that's smaller) |
| `pdfpages` | `[pages]` (`1-3,7`, `9-6`, `5-`, `last`, `odd`, `even`), `-n <name>`, `-s <n>` (files of n pages), `-r 90\|180\|270` |
| `video` | `[to]` (`png`, `jpeg`, `webp`: a saved frame), `-t <time>` (`1:23.5`), `-e <seconds>` (a frame every so often), `-q <1-100>`; for a copy: `-m video\|sound`, `-f <time>`, `-u <time>`, `--no-sound`, `--no-metadata` |
| `audio` | `[to]` (`wav`, `flac`, `mp3`, `aiff`), `-c keep\|mono\|split`, `-k all\|active\|1,3-4` (channels), `-r <Hz>`, `-b 16\|24\|32\|float`, `-q <kb/s>` (MP3), `--no-tags` |
| `encode` / `decode` | `[format]` |
| `zip` | `[name]`, `--compress` / `-0` (store), `--encrypt` / `-e` (the password is typed into the panel) |
| `tar` | `[name]`, `-z` / `--no-gzip`, `-H` / `--format pax\|ustar\|gnu` |
| `cpio` | `[name]`, `-z` / `--no-gzip` |
| `ar` | `[name]` |
| `base64` | `-w <cols>` (0: one line) |
| `hex` | xxd's `-c <cols>`, `-g <bytes>`, `-u`, `-p`, `-s <offset>`, `-l <len>`, `-o <offset>` |
| `hash` | `[algos] …` (`hash md5 sha1`, or `-a md5,sha1`), `--check <hex>` (the Expected box) |
| `gzip` | `-n` (no name or time in the header) / `-N` |
| `lz4` | `-1` … `-12` (`--level`), `-l` / `--legacy` (the kernel's format) |
| `uuencode` | `[name]`: the name on the `begin` line |
| `open` | `[name]`: a file on the list (not kept) |

Types (`core/options.js`): choice, set (several of a list: bare words add
up, or a comma list after the flag; the popup shows checkboxes), int
(decimal or `0x` hex; min / max optional, so `hex -s -10`; with no default
it stays blank and the op picks: `hex -c`), size, bool
(`shortOff: '0'` makes `-0` mean `--no-compress`; `short` and `shortOff`
together give gzip's `-N` / `-n`), colour (`#rgb`, `#rrggbb`, the `#`
optional, or a CSS name; kept as `#rrggbb` or the lower-case name;
`transparent` is refused), text. An int with `digits: true` also takes
`-<n>` (`lz4 -9` is `--level 9`; written back as `-9`); only one option of
an op can have it, and in ops without one `-9` stays an unknown option. `what` names the value in help
(`--seek <offset>`).

- **Typed:** `convert webp -q 80 -w 50%`. One bare word for the positional
  option (case-insensitive, labels and aliases too: `jpg`), `-q 80`, `-q80`,
  `--quality 80`, `--quality=80`, `--flag` / `--no-flag`, bundled bool flags
  (`hex -up` = `-u -p`). An unknown option or
  a bad value prints an error and runs nothing; an op without options takes
  no words (`brotli x`), and `gzip -9` is an unknown option.
- **The popup:** typing a command with options and a space opens a box of
  its fields under the prompt (`#opts`), set to the op's current values plus
  what's typed. Typing flags sets the fields, and changing a field rewrites
  the prompt line, so the flags are always in view. The line lists every
  option that differs from its default, and any changed back to a default.
  Errors show in the box as you type, and a value that's wrong stays in its
  field as typed, outlined and `aria-invalid` (`parseArgs` returns the raw
  text of what failed as `bad`); a choice or checkbox can't hold a wrong
  value, so only the error shows for those. Text in a number field goes
  to the prompt as typed (`-q abc`, `-s 0x40`), not as a number. Enter (at the prompt or in a field)
  runs the line; Tab at the prompt completes a flag or value, or, with
  nothing to complete, moves into the popup; Escape closes it.
- **Sticky:** options set stay with the op (`settings` in `app.js`) until
  changed: `convert -q 70`, then `convert`, still has quality 70. Words
  only change what they name.
- **Kept for the next visit** (`core/store.js`, one localStorage key,
  `zipmedia`): each op's settings, saved on every run and when the page is
  hidden (so a change in a panel counts), as the flags that give them
  (`{ "convert": "webp -q 80" }`). They're read back with `parseArgs`, so a
  value that no longer parses is dropped rather than breaking the op.
  Options with `remember: false` in the registry are never saved: archive
  names, `uuencode [name]`, `hex -s / -l / -o`, `convert -w / -h`,
  `hash --check`, and `decode`'s format (guessed per file). Every
  read and write is in try/catch: with storage blocked, nothing is kept
  and nothing breaks. Nothing leaves the browser.
- **The op:** `mount(root, { options, openOptions })` gets the values and a
  function that opens the popup (transformOp shows it as `[options]`);
  `api.setOptions(values)` passes on what a later line typed while the op is
  loaded; `api.getOptions()` reports the op's own values (its select
  included), which the popup starts from. A transformOp maps its select to
  one option with `choice.option`.
- `help <cmd>` lists the options (`optionHelp`); Tab completes `--flags` and
  choice values (`completeArg`).

## Ops on screen
- An op's code loads the first time its command runs. The bare page loads no
  `op.js` (the test suite checks this).
- Running an op shows its panel with the registry `description` as a
  `# comment` line above it. A panel is detached, not destroyed, when another
  command runs, so its state (chosen files, results) survives.
- `#<id>` in the URL runs that op on load, and options can follow:
  `#convert?to=webp&q=80`. Keys are option names or short flags; a key with
  no value is a bool flag (`#hex?u`), `0` / `1` set a bool. `linkLine`
  (`app.js`) turns the hash into the line it means (`convert webp -q 80`)
  and runs it like a typed one: the line is echoed, saved in the history,
  and a bad key or value shows the error. Following such a link in the tab
  (`hashchange`) does the same. A link to an unknown command is ignored,
  and only ops can be linked (not `reset`).
- The hash follows the running op and its settings (`linkFor`, with
  `replaceState`, after a run and after a change in its panel), so the
  address can be copied to share them. It holds only options the shell
  remembers: no archive names, offsets or hashes, though a link may give
  those (`#hash?check=<sha256>` from a download page). `help <cmd>` shows the
  link. **Keep `#<id>` URLs and option names stable** so links keep working.

## URLs
A URL is a source, like a dropped file (`core/net.js`, `net/fetch.html`,
`fetchLine` / `fetchInto` / `openUrls` in `app.js`):
- **A line of URLs** (every word `http://` or `https://`, `isUrl`) fetches
  each one and opens it like a drop (`openFiles`: on the list, then `route`, or the list of commands if none is running).
  The line is echoed with a status line ("fetching from example.com: the
  network frame on the left shows it.", then "fetched." / "not fetched." and
  the error), and the running op's panel stays under it meanwhile, so a file
  it takes lands there in view.
- **`<cmd> <url> …`**: URL words are pulled out before `parseArgs`, so
  they're never options (`zip mine https://…` names the zip `mine`). The op
  runs, then each file goes on the list and to its `addFiles` (a `setFiles`
  op gets the list). In the popup the URL stays on the line, after the flags.
- **`open <url>`**: fetch it, then `openWith`, as for a file on the list.
  `open` takes one URL and no name with it.
- Only http(s). Not from a `#` link: a link can't make the page connect.
  The line goes into the history like any other (a signed URL too).

**The network frame.** The page has `connect-src 'none'` and keeps it, and
so do its workers. A URL is fetched by `net/fetch.html#<url>`, in an
`<iframe sandbox="allow-scripts">` (an opaque origin: it can't reach into the
page, nor the page into it; requests carry `Origin: null`) put at the top of
`#net`, between the drop zone and the viewer, at a readable size
(11rem, scrolled to its newest line). It's meant to be seen: a head line (`network ⇄ host`, then
`connecting …` / `downloading …` / `done · 342.9 KB · disconnected` /
`failed`, with `[x]` to stop it or put it away) and, inside, the log: a note
that this frame is the only part that can connect, `GET <url>`, redirects,
the status / type / size, a text progress bar, and how it ended. It makes one
GET with `credentials: 'omit'` and no referrer, reads the body without
showing or running it, and posts `{ state: 'done', file }` (a File named by
`Content-Disposition` if the server exposes it, else the URL's last part
after redirects, else the host; `lastModified` from `Last-Modified`). Its own
CSP: `default-src 'none'; script-src 'self'; style-src 'self'; connect-src
https: http:` (http only matters off https, as mixed content is blocked).
A classic script (`net/fetch.js`), since a module from an opaque origin would
need CORS from our own server. Finished frames stay until `[x]`.

Only servers that send `Access-Control-Allow-Origin` can be read (GitHub
raw and release files, most CDNs); anything else fails with a sentence saying
to download it and drop it instead. The browser can't tell that apart from an
unreachable server, so the message names both. The whole file is in memory,
as a product is.

## Choosing a command for dropped files
When files come (a drop, the chooser, a URL, a click on a name) and no command
is running, `chooseOp` in `app.js` lists the commands that can take them in the
output area, laid out like `help`: the one that opens the file first ("opens
it:"), then the rest by group. Above them is what the file is
(`backup.dat: tar archive, gzip-compressed`), or `3 files`.

`opsFor` in `core/files.js` says which ones. It starts from `acceptsFiles`, so
several files never show a one-file command (`gzip`, `convert`). It also leaves out:
- `frames`, unless the file has several pictures in it (`input.several`);
- `animate`, `sheet` and `pdf`, unless there are enough images (`input.images`;
  `input.orSeveral`: one with several pictures will do). SVG doesn't count: they refuse it;
- `brotli` / `unbrotli` in a browser without them, and `open`, which would only pick one of the others.

The files wait (`waiting` in `app.js`) until a command runs, clicked in the
list or typed, and it gets them if it takes them (`runWaiting`). Looking at
`help` in between is fine; `clear` forgets them. Files that come one after another wait
together; clicking a name narrows it to that file; `[x]` takes one out.

## Routing dropped files
This is for files that come while a command is running.
`pickOp` in `core/files.js`: the running op gets the files if its `input`
accepts them; otherwise the first op in the registry that does. So specific
ops (`.zip`, `.tar`, `.a`/`.deb`, `.gz`, `.b64`, `.uu`, `.hex`, `.b32`/`.a85`/`.qp`/`.urlenc`) are listed before the catch-all `zip`, and
single-file encoders (`gzip`, `base64`, `uuencode`, `hex`, `encode`, `input: {}`) come after it: they only
get files while they're the running command. So does `convert`, which takes
one image (by content: png, jpg, gif, webp, bmp, avif, qoi, svg, svgz; by name otherwise,
.ico, .tga, .pbm / .pgm / .ppm / .pnm / .pam and .svg / .svgz included): a dropped image still goes to `zip` unless `convert` is running. `frames` (GIF / PNG / WebP) is the same. `pickOp` tests in
`test/zip-test.js` pin this down.

**`open`** (`app.js` `openWith`, `core/files.js` `openerFor`) takes one file
while it's running, like the encoders, but keeps none: the shell hands it on
to the first op in the registry that reads it, by content or by name,
leaving out the ops that take any file (zip, gzip, hash, …). Unlike `pickOp`
that counts `convert`, so an image opens there. The screen shows `> open`,
a line saying what the file is (`backup.dat: tar archive, gzip-compressed
-> untar`, from `lib/fileinfo.js`), then that op's panel, which is the
running op from then on. A file no op reads stays in open's panel, which
says what it is. A file with several pictures in it has two ops that read it
(`openersFor`): `describeFile`'s `several` ('layers', 'frames', 'pages',
'sizes') is looked up in the registry's `input.several`, where `frames` says
'first' for layers and 'also' for the rest. The first is run; a line under
the description has a button for the other (`openInto`). `open <name>` does the same for a file on the list, by
path, or by name when only one file has it; Tab completes the names. The
`file` op's "opens with" column runs `open <path>` (`ctx.open` in mount), and
its second button, if any, `ctx.open(path, id)`.

Routing by content: when exactly one file is dropped, the shell runs
`lib/magic.js` `sniffFile` on it (magic.js is imported on the first drop, not
with the page) and passes the type to `pickOp`. An op whose `input.sniff`
lists types (`unzip`: zip; `untar`: tar, tar.gz, tar.xz, tar.zst, tar.bz2, tar.lz4, tar.lz, tar.lzo, tar.Z; `unar`: a, deb; `uncpio`: cpio, cpio.gz, cpio.xz, cpio.zst, cpio.bz2, cpio.lz4, cpio.lz, cpio.lzo, cpio.Z, cpio.pbzx, rpm; `un7z`: 7z; `uniso`: iso; `unpdf`: pdf; `unsquashfs`: squashfs, appimage; `unxar`: xar; `uncab`: cab; `unlha`: lzh; `unrar`: rar;
`gunzip`: gz, tar.gz, cpio.gz; `unxz`: xz, tar.xz, cpio.xz, lzma; `unzstd`: zst, tar.zst, cpio.zst; `bunzip2`: bz2, tar.bz2, cpio.bz2; `unlz4`: lz4, tar.lz4, cpio.lz4; `unlzip`: lz, tar.lz, cpio.lz; `unlzop`: lzo, tar.lzo, cpio.lzo; `uncompress`: Z, tar.Z, cpio.Z; `unzlib`: zlib; `uudecode`: uu; `unhex`: hex) goes by
the content when it's recognised, and by the name (`accept`) only when it
isn't. So `backup.dat` holding a tar.gz opens in untar, a `.tar.gz` that's
really plain gzip opens in gunzip, and a `.docx` (a zip) opens in unzip.
**Split files** (`a.7z.001`, `a.7z.002`, …) are joined before an op is picked: `joinSplit` in `app.js`, with
`splitSet` in `core/files.js`. The op gets one `File` made of the parts (nothing is copied), called `a.7z`, and needs
no code of its own.
- A RAR set is joined too, as `a.rar`: `a.part1.rar`, `a.part2.rar`, … or the older `a.rar`, `a.r00`, …, `a.r99`, `a.s00`. Each part
  is a RAR archive with headers of its own, which `lib/rar.js` knows about (formats.md, "RAR"). `joinSplit` checks that
  the first and last part really are RAR: other programs use names like `.r00` too.
- A zip set is joined as `a.zip`: `a.z01`, `a.z02`, … and `a.zip`, the last. The `.zip` says how many parts there are, so every missing one
  is named. Places in it are counted from the start of a part, so the `File` has the parts' sizes as `partSizes` (formats.md, "Split zips").
  A whole `.zip` beside a stray `.z01` is left alone.
- The first part of a RAR set can be a self-extracting `a.part1.exe`.
- The cabs of a set can have any names (`setup1.cab`, `DISK2.CAB`), so `splitSet` can't see them. `joinCabs` in `app.js` asks `cabSet`
  (`lib/cab.js`), which reads the headers: of the files that came, and of every `.cab` on the list. The cabs can be in different folders
  (`DISK1/setup1.cab`, `DISK2/setup2.cab`). The `File` is called after the first, and has `partSizes`.
  Those at hand open even if the set has more, as a cab can be read without the others. The status line names the ones to add.
- The other parts come from the list, so they can arrive one at a time, in any order, and any part's name opens the whole.
- A gap in the numbers is named ("add .002 too"). A missing last part can't be seen, except in a zip set: the reader says the file is cut off.
- Ops that take any file (hash, zip) get the parts as they are. So does every op when nothing reads the whole, or
  when the second part has the same type as the whole: `scan.tif.001` and `scan.tif.002` are then two images.
- `input.split` only makes the file chooser offer the parts while that op runs: `numbers` is .001 to .099, `rar` is .r00 to .r99, `zip` is .z01 to .z99 and .001 to .099.

A program with an archive in it (a self-extracting `.exe`) goes by the archive's type (formats.md, "Archives in programs"). Any other program has none.

Folders and several files aren't sniffed. brotli has no magic number, so a
`.br` goes to `unbrotli` by name only. Legacy `.lzma` has none either:
`sniffFile` does a quick check of the header and only then loads
`lib/lzma.js` for the stricter `isLzmaAlone`. zlib's header is only 2 bytes
(about 1 file in 1000 passes it by chance), so a zlib file must also inflate
natively: to its end with a good Adler-32 when it's 64 KB or less, or to 4 KB of
output. That routes a git loose object (no extension) to `unzlib`.

## Help text
`help`'s columns are made with spaces and wrap with a hanging indent, so a long
description carries on under itself: `hung` / `hang` in `app.js` set `--hang`,
`.help` in `style.css` uses it.

## Look
Always dark (phosphor green), system monospace font, no web fonts.
`core/ui.js` gives the terminal look: `[ buttons ]` and a text progress bar
(`[#####.....]  50%`, `role="progressbar"` with `aria-valuenow`).
