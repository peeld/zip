// Every operation ("op"). The id is the command the user types to run it, and
// the order here is the order `help` lists them in.
//
// This file is the only op-related code loaded at startup. An op's own code
// (ops/<id>/op.js and everything it imports) is downloaded the first time its
// command is run.
//
// `input` says which files the op takes from the drop zone at the top of the
// page ({ accept, sniff, running, multiple, folders }; accept uses <input accept> syntax).
// `sniff` lists content types (lib/magic.js sniffFile: 'zip', 'gz', 'tar.gz', …)
// the op takes: a dropped file whose content is recognised goes by that, and
// `accept` (the file name) is the fallback when it isn't. `running` (optional)
// lists more content types the op takes only while it's the one running.
// `split` (optional): the file chooser offers numbered parts (`a.7z.001`) too, and takes several
// files. The shell joins the parts, for any op (app.js joinSplit).
// `programs` (optional): it opens self-extracting .exe files too. They go by content only, but the file chooser offers them.
// `several` (optional): for a file with several pictures in it (lib/fileinfo.js
// `several`: 'layers', 'frames', …), whether `open` runs this op ('first') or
// only offers it next to the one that reads the file ('also').
// `images` (optional): an op that takes any files but needs this many images
// among them (`orSeveral`: or one with several pictures in it). The shell's list
// of ops for a dropped file (core/files.js opsFor) leaves it out otherwise.
// Files dropped while no op runs get that list. Otherwise they
// go to the running op if it takes them, otherwise to the first
// op in this list that does, so put specific ops (unzip: .zip only) before
// catch-alls (zip: anything).
//
// `options` (optional) are the op's settings, typed as flags after the command
// (`convert webp -q 80`) or set in the popup under the prompt: see
// core/options.js for the schema. The op gets them in mount(root, { options })
// and through api.setOptions(values), and reports its own with api.getOptions().
// Choice values here must match the op's own list (a test checks).
// `aliases` (optional): other names for the command, each with the words it
// stands for: { sha256sum: 'sha256' } makes `sha256sum x` mean `hash sha256 x`.
// They complete with Tab and are listed in `help <cmd>`; a test checks
// they don't clash with each other, a command or a built-in.
// The shell keeps an op's settings for the next visit (core/store.js), except
// options with `remember: false`: ones that belong to one file or one run.
//
// To add an op: create ops/<id>/op.js exporting mount(root), then add a line here.
// See docs/ref/adding-an-op.md.

// The text formats encode / decode offer (lib/textenc.js ENCODINGS).
const TEXT_FORMATS = [['base32', 'base32'], ['base32hex', 'base32hex'], ['ascii85', 'ascii85'], ['qp', 'quoted-printable'],
  ['url', 'URL (%20)'], ['form', 'form (+ for space)']];
const textFormat = (help, remember = true) => ({ name: 'format', positional: true, type: 'choice', values: TEXT_FORMATS, default: 'base32',
  aliases: { b32: 'base32', a85: 'ascii85', 'quoted-printable': 'qp', urlenc: 'url' }, help, ...(remember ? {} : { remember: false }) });

// The code pages of old file names in a zip (lib/codepage.js NAME_PAGES).
const NAME_PAGES = [['auto', 'guess (Western European)'], ['cp437', 'CP437 (DOS, US)'], ['cp850', 'CP850 (DOS, Western European)'], ['cp1252', 'Windows-1252 (Western European)'],
  ['cp852', 'CP852 (DOS, Central European)'], ['cp1250', 'Windows-1250 (Central European)'],
  ['cp866', 'CP866 (DOS, Cyrillic)'], ['cp1251', 'Windows-1251 (Cyrillic)'], ['koi8-r', 'KOI8-R (Russian)'],
  ['shift-jis', 'Shift-JIS (Japanese)'], ['gbk', 'GBK (Simplified Chinese)'], ['big5', 'Big5 (Traditional Chinese)'], ['euc-kr', 'EUC-KR (Korean)']];

// The pack ops' archive name: `zip photos` makes photos.zip.
const archiveName = { name: 'name', positional: true, type: 'text', placeholder: 'archive', remember: false, help: "the archive's name (the extension is added)" };
const gzipOption = (on, ext) => ({ name: 'gzip', short: 'z', type: 'bool', default: on, help: `gzip it (${ext})` });

// How a picture is written: convert and animate.
const PICTURE = [
  { name: 'quality', short: 'q', type: 'int', min: 1, max: 100, default: 90, help: 'JPEG / WebP quality' },
  { name: 'width', short: 'w', type: 'size', remember: false, help: 'resize: pixels or %' },
  { name: 'height', short: 'h', type: 'size', remember: false, help: 'resize: pixels or % (with width: fit inside both)' },
  { name: 'background', short: 'b', type: 'colour', placeholder: 'white', help: 'fill transparency with this colour (JPEG / BMP / PPM: white if not set)' },
  { name: 'colours', short: 'c', type: 'int', min: 2, max: 256, default: 256, help: 'GIF: the most colours in the palette' },
  { name: 'dither', type: 'bool', default: true, help: 'GIF: dither when colours are reduced (--no-dither: nearest colour)' },
];

// `group` is the heading the op is listed under in `help` (GROUPS gives the
// heading order); `help <group>` lists just that group.
export const GROUPS = { general: 'any file', archive: 'archives', compress: 'compression', encode: 'encoding', image: 'images', audio: 'sound and video', check: 'checksums' };

export const OPS = [
  { id: 'unzip', group: 'archive', title: 'Open a zip', description: 'View the files in a zip archive and extract them.',
    // An OpenRaster / Krita image is a zip too: convert reads it, unzip only while running.
    input: { programs: true, accept: '.zip,application/zip', sniff: ['zip'], running: ['ora', 'kra'], split: 'zip' },
    // -O as in Info-ZIP's unzip. Not remembered: it would garble the next zip's names.
    options: [{ name: 'names', short: 'O', type: 'choice', values: NAME_PAGES, default: 'auto', remember: false,
      aliases: { ibm437: 'cp437', ibm850: 'cp850', ibm852: 'cp852', ibm866: 'cp866', 'windows-1250': 'cp1250', 'windows-1251': 'cp1251', 'windows-1252': 'cp1252',
        sjis: 'shift-jis', shift_jis: 'shift-jis', cp932: 'shift-jis', cp936: 'gbk', gb2312: 'gbk', gb18030: 'gbk', cp950: 'big5', cp949: 'euc-kr' },
      help: "the code page of old file names, when they come out garbled (a password that isn't ASCII is tried in it too)" }] },
  // untar / uncpio before gunzip / unxz / unzstd / bunzip2 / unlz4 / unlzip / unlzop / uncompress, so a .tar.gz / .cpio.xz opens as an archive.
  // The decompressors still take one while they're the running command.
  { id: 'untar', group: 'archive', title: 'Open a tar', description: 'View the files in a .tar, .tar.gz, .tar.xz, .tar.zst, .tar.bz2, .tar.lz4, .tar.lz, .tar.lzo or .tar.Z and extract them.',
    input: { accept: '.tar,.tgz,.tar.gz,.txz,.tar.xz,.tzst,.tar.zst,.tbz,.tbz2,.tb2,.tar.bz2,.tlz4,.tar.lz4,.tar.lz,.tar.lzo,.tzo,.taz,.tar.z,application/x-tar', sniff: ['tar', 'tar.gz', 'tar.xz', 'tar.zst', 'tar.bz2', 'tar.lz4', 'tar.lz', 'tar.lzo', 'tar.Z'] } },
  { id: 'unar', group: 'archive', title: 'Open an ar archive', description: 'View the files in an ar archive (.a library, .deb package) and extract them.',
    input: { accept: '.a,.ar,.deb,application/x-archive,application/vnd.debian.binary-package', sniff: ['a', 'deb'] } },
  { id: 'uncpio', group: 'archive', title: 'Open a cpio archive', description: 'View the files in a .cpio, .cpio.gz, .cpio.xz, .cpio.zst, .cpio.bz2, .cpio.lz4, .cpio.lz, .cpio.lzo or .cpio.Z (initramfs), an .rpm package or the Payload of a macOS .pkg and extract them.',
    input: { accept: '.cpio,.cpio.gz,.cpgz,.cpio.xz,.cpio.zst,.cpio.bz2,.cpio.lz4,.cpio.lz,.cpio.lzo,.cpio.z,.rpm,application/x-cpio,application/x-rpm', sniff: ['cpio', 'cpio.gz', 'cpio.xz', 'cpio.zst', 'cpio.bz2', 'cpio.lz4', 'cpio.lz', 'cpio.lzo', 'cpio.Z', 'cpio.pbzx', 'rpm'] } },
  { id: 'un7z', group: 'archive', title: 'Open a 7z archive', description: 'View the files in a .7z archive and extract them.',
    input: { programs: true, accept: '.7z,application/x-7z-compressed', sniff: ['7z'], split: 'numbers' } },
  { id: 'uniso', group: 'archive', title: 'Open an ISO image', description: 'View the files in a CD, DVD or Blu-ray image (.iso: ISO 9660, Joliet, Rock Ridge, UDF) and extract them.',
    input: { accept: '.iso,.udf,application/x-iso9660-image', sniff: ['iso'] } },
  // `pdf` is the one that makes them.
  { id: 'unpdf', group: 'image', title: 'Take the images out of a PDF', description: 'List the images in a PDF, page by page, and save them: JPEGs as they are, the others as PNG.', aliases: { pdfimages: '' },
    input: { accept: '.pdf,application/pdf', sniff: ['pdf'] } },
  { id: 'unsquashfs', group: 'archive', title: 'Open a squashfs image', description: 'View the files in a squashfs image (.sqfs, a .snap, the inside of an AppImage) and extract them.',
    input: { accept: '.sqfs,.squashfs,.sfs,.snap,.appimage,application/vnd.squashfs,application/vnd.appimage', sniff: ['squashfs', 'appimage'] } },
  // By name too, but a FreeBSD or Arch .pkg is a tar, and goes to untar by content.
  { id: 'unxar', group: 'archive', title: 'Open a xar archive', description: 'View the files in a .xar archive or a macOS .pkg installer or .xip and extract them.',
    input: { accept: '.xar,.pkg,.mpkg,.xip,.safariextz,application/x-xar', sniff: ['xar'] } },
  { id: 'uncab', group: 'archive', title: 'Open a cab file', description: 'View the files in a Windows cabinet (.cab, .msu) and extract them.',
    input: { programs: true, accept: '.cab,.msu,application/vnd.ms-cab-compressed', sniff: ['cab'] } },
  { id: 'unlha', group: 'archive', title: 'Open an LHA archive', description: 'View the files in a .lzh or .lha archive and extract them.',
    input: { programs: true, accept: '.lzh,.lha,application/x-lzh-compressed', sniff: ['lzh'] } },
  // .cbr: a comic book, which is a RAR of pictures. Some are really zips, and go to unzip by content.
  { id: 'unrar', group: 'archive', title: 'Open a RAR archive', description: 'View the files in a .rar (or .cbr) archive and extract them.',
    input: { programs: true, accept: '.rar,.cbr,application/vnd.rar,application/x-rar-compressed', sniff: ['rar'], split: 'rar' } },
  { id: 'gunzip', group: 'compress', title: 'Decompress a gzip file', description: 'Decompress a .gz file.',
    input: { accept: '.gz,.tgz,application/gzip,application/x-gzip', sniff: ['gz', 'tar.gz', 'cpio.gz', 'svgz'] } },
  { id: 'unxz', group: 'compress', title: 'Decompress an xz file', description: 'Decompress a .xz or .lzma file.', aliases: { unlzma: '' },
    input: { accept: '.xz,.lzma,.txz,.tlz,application/x-xz', sniff: ['xz', 'tar.xz', 'cpio.xz', 'lzma'] } },
  { id: 'unzstd', group: 'compress', title: 'Decompress a zstd file', description: 'Decompress a .zst (Zstandard) file.',
    input: { accept: '.zst,.zstd,.tzst,application/zstd', sniff: ['zst', 'tar.zst', 'cpio.zst'] } },
  { id: 'bunzip2', group: 'compress', title: 'Decompress a bzip2 file', description: 'Decompress a .bz2 file.',
    input: { accept: '.bz2,.bzip2,.tbz,.tbz2,.tb2,application/x-bzip2', sniff: ['bz2', 'tar.bz2', 'cpio.bz2'] } },
  { id: 'unlz4', group: 'compress', title: 'Decompress an lz4 file', description: 'Decompress a .lz4 file.', aliases: { lz4cat: '' },
    input: { accept: '.lz4,.tlz4,application/x-lz4', sniff: ['lz4', 'tar.lz4', 'cpio.lz4'] } },
  // .tlz stays with unxz (tar.lzma, its older meaning): a .tlz that's lzip goes by content (tar.lz -> untar).
  { id: 'unlzip', group: 'compress', title: 'Decompress an lzip file', description: 'Decompress a .lz (lzip) file.', aliases: { lunzip: '' },
    input: { accept: '.lz,application/x-lzip', sniff: ['lz', 'tar.lz', 'cpio.lz'] } },
  { id: 'unlzop', group: 'compress', title: 'Decompress an lzop file', description: 'Decompress a .lzo (lzop) file.',
    input: { accept: '.lzo,.lzop,.tzo,application/x-lzop', sniff: ['lzo', 'tar.lzo', 'cpio.lzo'] } },
  { id: 'uncompress', group: 'compress', title: 'Decompress a Unix compress file', description: 'Decompress a .Z (Unix compress) file.',
    input: { accept: '.z,.taz,application/x-compress', sniff: ['Z', 'tar.Z', 'cpio.Z'] } },
  // brotli has no magic number: by name only. Needs the browser's native decoder (lib/brotli.js).
  { id: 'unbrotli', group: 'compress', title: 'Decompress a brotli file', description: 'Decompress a .br file.',
    input: { accept: '.br' } },
  // zlib's header is 2 bytes: sniffed only when it also inflates (lib/magic.js). Git's loose objects are zlib.
  { id: 'unzlib', group: 'compress', title: 'Decompress zlib data', description: 'Decompress a .zz file or other zlib data (a git object).',
    input: { accept: '.zz,.zlib', sniff: ['zlib'] } },
  { id: 'unbase64', group: 'encode', title: 'Decode base64', description: 'Decode base64 text or a data: URL to a file.',
    input: { accept: '.b64,.base64' } },
  { id: 'uudecode', group: 'encode', title: 'Decode uuencoded files', description: 'Decode the uuencoded files in a text file.',
    input: { accept: '.uu,.uue', sniff: ['uu'] } },
  { id: 'unhex', group: 'encode', title: 'Decode a hex dump', description: 'Turn an xxd, hexdump -C or plain hex dump back into a file.',
    input: { accept: '.hex,.xxd', sniff: ['hex'] } },
  { id: 'decode', group: 'encode', title: 'Decode text', description: 'Decode base32, ascii85, quoted-printable or URL-encoded text to a file.',
    input: { accept: '.b32,.base32,.a85,.ascii85,.qp,.urlenc' },
    options: [textFormat('guessed from each file; set it to change', false)] },
  { id: 'zip', group: 'archive', title: 'Create a zip', description: 'Pack files and folders into a zip archive.',
    input: { multiple: true, folders: true },
    options: [archiveName, { name: 'compress', shortOff: '0', type: 'bool', default: true, help: 'deflate the files (-0: store them as they are)' },
      // -e as in Info-ZIP's zip. The password is typed into the panel: options go into the URL and the history.
      { name: 'encrypt', short: 'e', type: 'bool', default: false, remember: false, help: 'AES-256, with a password you type into the panel' }] },
  // These take any files, but only while they're the running command: zip
  // comes first for drops.
  { id: 'tar', group: 'archive', title: 'Create a tar', description: 'Pack files and folders into a .tar or .tar.gz.',
    input: { multiple: true, folders: true }, options: [archiveName, gzipOption(true, '.tar.gz'),
      // lib/tar.js TAR_FORMATS; -H is GNU tar's and bsdtar's short flag.
      { name: 'format', short: 'H', type: 'choice', values: [['pax', 'pax'], ['ustar', 'ustar'], ['gnu', 'GNU']], aliases: { posix: 'pax' }, default: 'pax',
        help: 'pax: any name or size; ustar: no extensions (refuses long names, 8 GB files); gnu: GNU tar\'s own' }] },
  { id: 'ar', group: 'archive', title: 'Create an ar archive', description: 'Pack files into an ar archive (.a). ar has no folders: only file names are kept.',
    input: { multiple: true, folders: true }, options: [archiveName] },
  { id: 'cpio', group: 'archive', title: 'Create a cpio archive', description: 'Pack files and folders into a .cpio or .cpio.gz (newc format, as initramfs uses).',
    input: { multiple: true, folders: true }, options: [archiveName, gzipOption(false, '.cpio.gz')] },
  { id: 'gzip', group: 'compress', title: 'Compress with gzip', description: 'Compress one file to .gz.',
    input: {}, options: [{ name: 'name', short: 'N', shortOff: 'n', type: 'bool', default: true,
      help: "store the file's name and time in the header (-n: leave them out)" }] },
  { id: 'brotli', group: 'compress', title: 'Compress with brotli', description: 'Compress one file to .br.',
    input: {} },
  { id: 'zlib', group: 'compress', title: 'Compress with zlib', description: 'Compress one file to .zz (zlib: Deflate with a 2-byte header and an Adler-32).',
    input: {} },
  { id: 'lz4', group: 'compress', title: 'Compress with lz4', description: 'Compress one file to .lz4.',
    input: {}, options: [
      // lz4's own flags: -1 … -12, -l.
      { name: 'level', digits: true, type: 'int', min: 1, max: 12, default: 1, help: '1: fastest; 9: lz4 -9; up to 12: smaller, slower' },
      { name: 'legacy', short: 'l', type: 'bool', default: false, help: 'the old format the Linux kernel reads (lz4 -l: no checksums)' },
    ] },
  { id: 'base64', group: 'encode', title: 'Encode as base64', description: 'Encode one file as base64 text.',
    input: {}, options: [{ name: 'wrap', short: 'w', type: 'int', min: 0, max: 1000000, default: 76, help: 'characters a line (0: one line)' }] },
  { id: 'uuencode', group: 'encode', title: 'uuencode a file', description: 'Encode one file as uuencoded text.',
    input: {}, options: [{ name: 'name', positional: true, type: 'text', placeholder: 'the file\'s', remember: false, help: "the name on the begin line (uuencode file name)" }] },
  // The flags are xxd's, and the output is what xxd writes with them.
  { id: 'hex', group: 'encode', title: 'Hex dump a file', description: 'Write a hex dump of one file (xxd format).', aliases: { xxd: '' },
    input: {},
    options: [
      { name: 'cols', short: 'c', type: 'int', min: 1, max: 256, placeholder: '16', help: 'bytes a line (16; plain: 30)' },
      { name: 'group', short: 'g', type: 'int', min: 0, max: 256, default: 2, help: 'bytes a group (0: no gaps)' },
      { name: 'upper', short: 'u', type: 'bool', default: false, help: 'upper-case hex digits' },
      { name: 'plain', short: 'p', type: 'bool', default: false, help: 'hex digits only: no offsets or text (xxd -p)' },
      { name: 'seek', short: 's', type: 'int', what: 'offset', placeholder: '0', remember: false, help: 'start at this byte (negative: from the end)' },
      { name: 'len', short: 'l', type: 'int', min: 0, what: 'bytes', placeholder: 'all', remember: false, help: 'stop after this many bytes' },
      { name: 'offset', short: 'o', type: 'int', min: 0, what: 'n', placeholder: '0', remember: false, help: 'add this to the offsets shown' },
    ] },
  { id: 'encode', group: 'encode', title: 'Encode as text', description: 'Encode one file as base32, ascii85, quoted-printable or URL-encoded text.',
    input: {}, options: [textFormat('the text format')], aliases: { base32: 'base32', base32hex: 'base32hex', ascii85: 'ascii85' } },
  // Takes images, but only while it's the running command: a dropped image still goes to zip.
  { id: 'convert', group: 'image', title: 'Convert an image', description: 'Convert an image (SVG, TIFF, ICNS, DDS, OpenEXR, Photoshop, OpenRaster, Krita too) to PNG, JPEG, WebP, GIF, ICO, BMP, TIFF, TGA, QOI or PPM, or an animation to APNG, WebP or GIF.',
    input: { accept: '.png,.apng,.jpg,.jpeg,.jfif,.jpe,.gif,.webp,.bmp,.dib,.ico,.cur,.icns,.avif,.qoi,.dds,.exr,.tga,.icb,.vda,.vst,.pbm,.pgm,.ppm,.pnm,.pam,.svg,.svgz,.tif,.tiff,.cr2,.cr3,.ora,.kra,.psd,.psb,'
      + 'image/png,image/jpeg,image/gif,image/webp,image/bmp,image/x-icon,image/vnd.microsoft.icon,image/icns,image/avif,image/qoi,image/x-tga,image/vnd-ms.dds,image/x-exr,'
      + 'image/x-portable-bitmap,image/x-portable-graymap,image/x-portable-pixmap,image/x-portable-anymap,image/svg+xml,image/tiff,'
      + 'image/openraster,application/x-krita,image/vnd.adobe.photoshop',
      sniff: ['png', 'jpg', 'gif', 'webp', 'bmp', 'avif', 'qoi', 'tif', 'svg', 'svgz', 'ora', 'kra', 'psd', 'icns', 'dds', 'exr', 'cr3'] },
    options: [
      { name: 'to', positional: true, type: 'choice', default: 'png', help: 'the format to write',
        values: [['png', 'PNG'], ['apng', 'APNG'], ['jpeg', 'JPEG'], ['webp', 'WebP'], ['gif', 'GIF'], ['ico', 'ICO'], ['bmp', 'BMP'], ['tiff', 'TIFF'], ['tga', 'TGA'], ['qoi', 'QOI'], ['ppm', 'PPM']],
        aliases: { jpg: 'jpeg', jpe: 'jpeg', jfif: 'jpeg', pnm: 'ppm', tif: 'tiff' } },
      ...PICTURE,
      { name: 'frame', short: 'f', type: 'text', what: 'n|last|2-4|layer', remember: false, help: 'the frame of an animation, page of a TIFF, image of an ICO / ICNS / DDS or layer of an OpenRaster / Photoshop file to keep (1 is the first, or the bottom layer; a layer by name too); 2-4: those frames (APNG / WebP / GIF)' },
      { name: 'speed', type: 'text', what: 'x', placeholder: '1', remember: false, help: 'APNG / WebP / GIF: play faster (2) or slower (0.5)' },
      { name: 'loop', type: 'int', min: 0, max: 65535, placeholder: 'as it is', remember: false, help: 'APNG / WebP / GIF: how many times it plays (0: forever)' },
    ],
    aliases: { topng: 'png', tojpg: 'jpeg', towebp: 'webp', toapng: 'apng', togif: 'gif', toico: 'ico', totiff: 'tiff' } },
  // Takes images only while it's the running command, like convert; an SVG just to say it can't.
  { id: 'crop', group: 'image', title: 'Crop an image', description: 'Cut an image, or every frame of an animation, down to a box you drag on its preview.',
    input: { accept: '.png,.apng,.jpg,.jpeg,.jfif,.jpe,.gif,.webp,.bmp,.dib,.ico,.cur,.icns,.avif,.qoi,.dds,.exr,.tga,.icb,.vda,.vst,.pbm,.pgm,.ppm,.pnm,.pam,.tif,.tiff,.cr2,.cr3,.ora,.kra,.psd,.psb',
      sniff: ['png', 'jpg', 'gif', 'webp', 'bmp', 'avif', 'qoi', 'tif', 'ora', 'kra', 'psd', 'icns', 'dds', 'exr', 'cr3'], running: ['svg', 'svgz'] },
    options: [
      { name: 'ratio', positional: true, type: 'text', what: 'w:h', placeholder: 'free', remember: false, help: 'the shape the box keeps: 16:9, 1:1, … (free: any shape)' },
      { name: 'area', short: 'a', type: 'text', what: 'WxH+X+Y', placeholder: '800x600+10+20', remember: false, help: 'the box in pixels: width x height + left + top (800x600: in the middle)' },
      { name: 'to', short: 't', type: 'choice', default: 'same', help: "the format to write (same: the file's own, or PNG if there's no writer for it)",
        values: [['same', 'the same format'], ['png', 'PNG'], ['apng', 'APNG'], ['jpeg', 'JPEG'], ['webp', 'WebP'], ['gif', 'GIF'], ['bmp', 'BMP'], ['tiff', 'TIFF'], ['tga', 'TGA'], ['qoi', 'QOI'], ['ppm', 'PPM']],
        aliases: { jpg: 'jpeg', tif: 'tiff', pnm: 'ppm' } },
      { name: 'quality', short: 'q', type: 'int', min: 1, max: 100, default: 90, help: 'JPEG / WebP quality' },
      { name: 'background', short: 'b', type: 'colour', placeholder: 'white', help: 'fill transparency with this colour (JPEG / BMP / PPM: white if not set)' },
    ] },
  // Like convert, takes images only while it's the running command.
  { id: 'frames', group: 'image', title: 'Frames, pages and layers of an image', description: 'List the frames of an animated GIF, APNG or WebP, the pages of a TIFF, the previews in a Canon raw, the sizes in an ICO or ICNS, the faces of a DDS cube map or the layers of an OpenEXR, OpenRaster or Photoshop file, and save them as PNGs.',
    input: { accept: '.gif,.png,.apng,.webp,.tif,.tiff,.cr2,.cr3,.ico,.cur,.icns,.dds,.exr,.ora,.psd,.psb,image/gif,image/png,image/apng,image/webp,image/tiff,image/x-icon,image/vnd.microsoft.icon,image/icns,image/vnd-ms.dds,image/x-exr,image/openraster,image/vnd.adobe.photoshop',
      sniff: ['gif', 'png', 'webp', 'tif', 'ora', 'psd', 'icns', 'dds', 'exr', 'cr3'],
      several: { layers: 'first', frames: 'also', pages: 'also', sizes: 'also' } },
    aliases: { pages: '', layers: '' },
    options: [{ name: 'raw', type: 'bool', default: false, help: "each frame as stored (its own rectangle), not combined with the ones before; each layer its own size" }] },
  // Takes any files, only while running, and leaves out what isn't an image: a folder with something else in it still works.
  { id: 'animate', group: 'image', title: 'Make an animation from images', description: 'Pack images into one animated GIF, WebP or APNG, in name order.',
    input: { multiple: true, folders: true, images: 2 },
    options: [
      { name: 'to', positional: true, type: 'choice', default: 'gif', help: 'the format to write', values: [['gif', 'GIF'], ['webp', 'WebP'], ['apng', 'APNG']] },
      { name: 'name', short: 'n', type: 'text', placeholder: 'animation', remember: false, help: "the file's name (the extension is added)" },
      { name: 'delay', short: 'd', type: 'int', min: 20, max: 600000, default: 100, help: 'how long each image shows, in ms' },
      { name: 'loop', type: 'int', min: 0, max: 65535, default: 0, help: 'how many times it plays (0: forever)' },
      ...PICTURE,
    ] },
  // Takes files as animate does.
  { id: 'sheet', group: 'image', title: 'Make a contact sheet', description: 'Put images, or the frames, pages or layers of one, on a single image as labelled tiles.',
    input: { multiple: true, folders: true, images: 2, orSeveral: true },
    options: [
      { name: 'to', positional: true, type: 'choice', default: 'png', help: 'the format to write', values: [['png', 'PNG'], ['jpeg', 'JPEG'], ['webp', 'WebP']], aliases: { jpg: 'jpeg' } },
      { name: 'name', short: 'n', type: 'text', placeholder: 'sheet', remember: false, help: "the file's name (the extension is added)" },
      { name: 'columns', short: 'c', type: 'int', min: 1, max: 1000, placeholder: 'to fit', remember: false, help: 'tiles across (left out: about 3:2 in all)' },
      { name: 'width', short: 'w', type: 'int', min: 16, max: 4096, placeholder: '160', help: "a tile's width in pixels (left out: 160, or less for small images); images are never made bigger" },
      { name: 'background', short: 'b', type: 'colour', placeholder: 'white', help: 'the colour behind the tiles' },
      { name: 'labels', type: 'bool', default: true, help: 'the name under each tile' },
      { name: 'quality', short: 'q', type: 'int', min: 1, max: 100, default: 90, help: 'JPEG / WebP quality' },
    ],
    aliases: { montage: '' } },
  // Takes files as animate does.
  { id: 'pdf', group: 'image', title: 'Make a PDF from images', description: 'Put images in one PDF, a page each, in name order.',
    input: { multiple: true, folders: true, images: 1 },
    options: [
      { name: 'paper', positional: true, type: 'choice', default: 'fit', help: 'the page size (fit: as big as its image)',
        values: [['fit', 'Image size'], ['a4', 'A4'], ['letter', 'Letter'], ['a3', 'A3'], ['a5', 'A5'], ['legal', 'Legal']] },
      { name: 'name', short: 'n', type: 'text', placeholder: 'images', remember: false, help: "the file's name (.pdf is added)" },
      { name: 'margin', short: 'm', type: 'int', min: 0, max: 200, default: 0, help: 'space around the image, in mm' },
      { name: 'quality', short: 'q', type: 'int', min: 1, max: 100, placeholder: 'lossless', remember: false, help: "make a smaller file: images as JPEGs of this quality, where that's smaller (transparent ones stay lossless)" },
    ],
    aliases: { img2pdf: '', topdf: '' } },
  // After the catch-alls: PDFs dropped while another command runs still go where they did.
  { id: 'pdfpages', group: 'image', title: 'Join, split and reorder PDFs', description: 'Join PDFs, or take out, reorder, turn or split their pages, with nothing recompressed.',
    input: { accept: '.pdf,application/pdf', sniff: ['pdf'], multiple: true },
    options: [
      { name: 'pages', positional: true, type: 'text', placeholder: 'all', remember: false, help: 'the pages to keep, in this order: 1-3,7 or 9-6 or 5- or last, odd, even (several files: numbered on from one to the next, in name order)' },
      { name: 'name', short: 'n', type: 'text', placeholder: 'pages', remember: false, help: "the file's name (.pdf is added)" },
      { name: 'split', short: 's', type: 'int', min: 1, max: 100000, placeholder: 'one file', remember: false, help: 'make several files, of this many pages each' },
      { name: 'rotate', short: 'r', type: 'choice', default: '0', remember: false, help: 'turn the pages, clockwise', values: [['0', 'as they are'], ['90', '90°'], ['180', '180°'], ['270', '270°']], aliases: { right: '90', left: '270', '-90': '270' } },
    ],
    aliases: { joinpdf: '', pdfunite: '', pdfseparate: '-s 1', splitpdf: '-s 1' } },
  // Before audio, which takes an .mp4 too: `open` runs the first. `except`: an .m4a that only says it's an MP4.
  { id: 'video', group: 'audio', title: 'Play and inspect video', description: 'Play a video file (MP4, QuickTime, WebM, Matroska) and see its codec, size, frame rate and length, and its sound and subtitle tracks. Save the frame on show, or one every few seconds, as an image. Cut an MP4 or QuickTime file shorter, leave out its sound or metadata, or save only its sound, with nothing re-encoded.',
    input: { accept: '.mp4,.m4v,.mov,.qt,.3gp,.3g2,.webm,.mkv,video/*', except: '.m4a,.m4b', sniff: ['mp4', 'mov', 'webm', 'mkv'] },
    options: [
      { name: 'to', positional: true, type: 'choice', default: 'png', help: 'the format of a saved frame', values: [['png', 'PNG'], ['jpeg', 'JPEG'], ['webp', 'WebP']], aliases: { jpg: 'jpeg' } },
      { name: 'at', short: 't', type: 'text', what: 'time', placeholder: '1:23.5', remember: false, help: 'the frame to show and save, by its time' },
      { name: 'every', short: 'e', type: 'text', what: 'seconds', placeholder: 'off', remember: false, help: 'save a frame every so many seconds, from the first' },
      { name: 'quality', short: 'q', type: 'int', min: 1, max: 100, default: 90, help: 'JPEG / WebP quality' },
      { name: 'make', short: 'm', type: 'choice', default: 'video', remember: false, help: 'what to copy: the video, or only its sound, as an .m4a', values: [['video', 'the video'], ['sound', 'only its sound (.m4a)']], aliases: { audio: 'sound' } },
      { name: 'from', short: 'f', type: 'text', what: 'time', placeholder: 'the start', remember: false, help: 'cut the copy: where it starts (the keyframe at or before that)' },
      { name: 'until', short: 'u', type: 'text', what: 'time', placeholder: 'the end', remember: false, help: 'cut the copy: where it ends' },
      { name: 'sound', type: 'bool', default: true, remember: false, help: 'keep the sound in the copy (--no-sound: leave it out)' },
      { name: 'metadata', type: 'bool', default: true, remember: false, help: 'keep the place, date, camera, title, … in the copy (--no-metadata: leave them out)' },
    ],
    aliases: { trim: '', mute: '--no-sound', tom4a: '-m sound' } },
  // Like convert, takes sound only while it's the running command: a dropped song still goes to zip.
  { id: 'audio', group: 'audio', title: 'Play, inspect and convert sound', description: 'Play a sound file, see what each channel holds, and write it as WAV, FLAC, MP3 or AIFF: merged to mono, split into channels, or without the empty ones.',
    input: { accept: '.wav,.wave,.bwf,.rf64,.aif,.aiff,.aifc,.au,.snd,.flac,.mp3,.mp2,.aac,.m4a,.m4b,.mp4,.m4v,.mov,.ogg,.oga,.opus,audio/*',
      sniff: ['wav', 'aiff', 'au', 'flac', 'mp3', 'ogg', 'm4a', 'mp4', 'mov'] },
    options: [
      { name: 'to', positional: true, type: 'choice', default: 'wav', help: 'the format to write', values: [['wav', 'WAV'], ['flac', 'FLAC'], ['mp3', 'MP3'], ['aiff', 'AIFF']], aliases: { aif: 'aiff', wave: 'wav' } },
      { name: 'channels', short: 'c', type: 'choice', default: 'keep', remember: false, help: 'keep: as they are; mono: merged into one; split: a mono file for each',
        values: [['keep', 'as they are'], ['mono', 'merge to mono'], ['split', 'split, a file each']], aliases: { merge: 'mono' } },
      { name: 'keep', short: 'k', type: 'text', what: 'all|active|1,3', placeholder: 'all', remember: false, help: "the channels to keep, by number; active: leave out the ones that never reach -60 dB" },
      { name: 'rate', short: 'r', type: 'choice', default: 'same', remember: false, help: 'samples a second, in Hz',
        values: [['same', "the file's own"], ...[8000, 11025, 16000, 22050, 24000, 32000, 44100, 48000, 88200, 96000, 192000].map((r) => [String(r), `${r} Hz`])], aliases: { '44.1k': '44100', '48k': '48000', '96k': '96000' } },
      { name: 'bits', short: 'b', type: 'choice', default: 'same', remember: false, help: "WAV / FLAC / AIFF: bits a sample (same: the file's own, 16 from a lossy one); float: 32-bit float, WAV only",
        values: [['same', "the file's own"], ['16', '16-bit'], ['24', '24-bit'], ['32', '32-bit'], ['float', '32-bit float']] },
      { name: 'bitrate', short: 'q', type: 'choice', default: '192', help: 'MP3: kb/s', values: ['64', '96', '128', '160', '192', '224', '256', '320'].map((k) => [k, `${k} kb/s`]) },
      { name: 'tags', type: 'bool', default: true, help: 'keep the title, artist, album, … (--no-tags: leave them out)' },
    ],
    aliases: { towav: 'wav', toflac: 'flac', tomp3: 'mp3' } },
  // Takes any files while running. A checksum list dropped with them
  // (SHA256SUMS, *.md5, *.sfv, …) is read as the list to check against.
  { id: 'hash', group: 'check', title: 'Checksums', description: 'Hash files (SHA-256, MD5, …) and check them against a hash or a SHA256SUMS list.',
    input: { multiple: true, folders: true },
    // `hash md5 sha1`, or -a md5,sha1. The values are lib/hash.js ALGOS.
    options: [{ name: 'algos', short: 'a', positional: true, type: 'set', default: ['sha256'], label: 'hashes', help: 'the hashes to compute',
      values: [['crc32', 'CRC-32'], ['md5', 'MD5'], ['sha1', 'SHA-1'], ['sha256', 'SHA-256'], ['sha384', 'SHA-384'], ['sha512', 'SHA-512']],
      aliases: { crc: 'crc32', sfv: 'crc32', sha: 'sha1' } },
    { name: 'check', type: 'text', what: 'hex', placeholder: 'a hash', remember: false, help: 'the hash to check each file against (its length picks the algorithm)' }],
    aliases: { md5sum: 'md5', sha1sum: 'sha1', sha256sum: 'sha256', sha384sum: 'sha384', sha512sum: 'sha512', crc32: 'crc32' } },
  // open and file take any file, but only while running (they're after zip).
  // open doesn't keep a file: the shell hands it on to the op that reads it
  // (core/files.js openerFor), and the panel only shows a file nothing reads.
  { id: 'open', group: 'general', title: 'Open any file', description: 'Open a file in the command that reads it (an archive, compressed or encoded file, an image).',
    input: {},
    options: [{ name: 'name', positional: true, type: 'text', what: 'file', placeholder: 'drop or click one', remember: false,
      help: 'a file on the list on the left, by name or path' }] },
  { id: 'file', group: 'general', title: 'Identify files', description: 'Say what each file on the list is, from its content, and which command opens it.',
    input: { multiple: true, folders: true } },
];
