// What a file is, in words, like file(1): "gzip compressed data, was
// "notes.txt"", "PNG image, 640 × 480", "ELF 64-bit executable, x86-64". No DOM.
//
// Starts from lib/magic.js sniffFile (the type the shell routes by), then
// reads the header for details. Formats no op reads (executables, fonts,
// databases, video, …) are named from their own magic numbers here, not in
// magic.js: a new sniffFile type would change how files are routed and
// how decoded output is named.
//
// Only the start of a file is read (HEAD bytes), plus what a format needs
// from elsewhere: a zip's central directory, an ISO's volume descriptor, an
// rpm's headers, the start of a compressed stream.

import { sniffFile, sniffType, zipMimetype, isProgram } from './magic.js';

const HEAD = 4096;

const ascii = (s) => Array.from(s, (c) => c.charCodeAt(0));
const latin1 = (b) => String.fromCharCode.apply(null, b);
const le16 = (b, p) => b[p] | (b[p + 1] << 8);
const le32 = (b, p) => (b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24)) >>> 0;
const be16 = (b, p) => (b[p] << 8) | b[p + 1];
const be32 = (b, p) => ((b[p] << 24) | (b[p + 1] << 16) | (b[p + 2] << 8) | b[p + 3]) >>> 0;
const at = (b, p, sig) => b.length >= p + sig.length && sig.every((x, i) => b[p + i] === x);
const starts = (b, s) => at(b, 0, ascii(s));
const quoted = (s) => `"${s}"`;
const date = (d) => d.toISOString().slice(0, 19).replace('T', ' ');

/**
 * Describe a file: { type (sniffFile's: 'zip', 'tar.gz', … or null), text,
 * several (what a file with several pictures in it has that lib/frames.js can
 * list: 'frames', 'pages', 'sizes' or 'layers'; else null) }.
 * `type` may be given if it's known already (the shell sniffs every single drop).
 * Never throws for a readable file: a header that can't be parsed gives a plainer text.
 */
export async function describeFile(file, type) {
  if (type === undefined) type = await sniffFile(file).catch(() => null);
  if (!file.size) return { type, text: 'empty', several: null };
  const b = new Uint8Array(await file.slice(0, HEAD).arrayBuffer());
  let text = null;
  const found = { several: null }; // set by image()
  try {
    text = await (type && type !== 'appimage' && isProgram(b) ? program(file, b) : type ? byType(file, b, type, found) : bySignature(file, b, found));
  } catch {
    // A header that didn't parse: fall back to the plain name below.
  }
  return { type, text: text || (type ? NAMES[type.split('.')[0]] || `${type} data` : 'data'), several: found.several };
}

// ---------------------------------------------------------------- types sniffFile knows

const NAMES = {
  zip: 'Zip archive', gz: 'gzip compressed data', bz2: 'bzip2 compressed data', xz: 'xz compressed data',
  '7z': '7-Zip archive', rar: 'RAR archive', zst: 'Zstandard compressed data', lz4: 'LZ4 compressed data', lz: 'lzip compressed data', lzo: 'lzop compressed data', Z: 'Unix compress data (.Z)', pbzx: 'pbzx compressed data (xz chunks, from a macOS package)', xar: 'xar archive', cab: 'Microsoft Cabinet archive (.cab)', lzh: 'LHA archive (.lzh)',
  tar: 'tar archive', rpm: 'RPM package', deb: 'Debian package', a: 'ar archive', cpio: 'cpio archive',
  wasm: 'WebAssembly module', mp3: 'MP3 audio', ogg: 'Ogg data', flac: 'FLAC audio', wav: 'WAVE audio', aiff: 'AIFF audio', au: 'Sun / NeXT .au audio',
  mp4: 'ISO media (MP4)', m4a: 'MPEG-4 audio', mov: 'QuickTime video', webm: 'WebM video', mkv: 'Matroska video (.mkv)', heic: 'HEIC image', heif: 'HEIF image', pdf: 'PDF document', iso: 'ISO 9660 CD / DVD image', lzma: 'LZMA compressed data (.lzma)',
  zlib: 'zlib compressed data', squashfs: 'squashfs filesystem', appimage: 'AppImage', uu: 'uuencoded text', hex: 'hex dump', svg: 'SVG image', svgz: 'SVG image, gzip-compressed',
  ora: 'OpenRaster image', kra: 'Krita image', psd: 'Photoshop image', exr: 'OpenEXR image', cr3: 'Canon raw image (CR3)',
};
const COMPRESSED = { gz: 'gzip', xz: 'xz', zst: 'zstd', bz2: 'bzip2', lz4: 'lz4', lz: 'lzip', lzo: 'lzop', pbzx: 'pbzx' };
const IMAGES = new Set(['png', 'jpg', 'gif', 'webp', 'bmp', 'avif', 'qoi', 'tif', 'svg', 'svgz', 'ora', 'kra', 'psd', 'icns', 'dds', 'exr', 'cr3']);

async function byType(file, b, type, found) {
  const [inner, outer] = type.split('.');
  if (outer) return `${await byType(file, null, inner, found)}, ${outer === 'Z' ? 'compressed with compress' : `${COMPRESSED[outer]}-compressed`}`;
  if (IMAGES.has(type)) return image(file, found);
  switch (type) {
    case 'zip': return zip(file, b);
    case 'gz': return gzip(b);
    case 'bz2': return `bzip2 compressed data, block size ${b[3] - 48}00k`;
    case 'lz4': return le32(b, 0) === 0x184c2102 ? 'LZ4 compressed data (legacy format)' : null;
    case 'xz': case 'zst': return null;
    case 'lz': {
      const { lzipInfo } = await import('./lzip.js');
      const i = await lzipInfo(file);
      return `lzip compressed data${i.members > 1 ? `, ${i.members} members` : ''}${i.size != null ? `, ${i.size} bytes uncompressed` : ''}`;
    }
    case 'lzo': {
      const { lzopInfo } = await import('./lzop.js');
      const i = await lzopInfo(file);
      const [first] = i.parts;
      return `lzop compressed data, ${first.method}${i.parts.length > 1 ? `, ${i.parts.length} files` : first.name ? `, was ${quoted(first.name)}` : ''}, ${i.size} bytes uncompressed`;
    }
    case 'Z': return `Unix compress data (.Z), codes up to ${b[2] & 0x1f} bits`;
    case '7z': return `7-Zip archive, version ${b[6]}.${b[7]}`;
    case 'rar': {
      const kind = `RAR archive, version ${b[6] === 1 ? 5 : 4}`;
      const { readRar, rarParts } = await import('./rar.js');
      let a;
      try { a = await readRar(file); } catch (e) { return `${kind} (${e.message})`; }
      const n = a.entries.filter((e) => !e.dir).length;
      return [kind, `${n} file${n === 1 ? '' : 's'}`, a.methods.join(' + '), a.solid && 'solid', a.encrypted && (a.encrypted === n ? 'encrypted' : `${a.encrypted} encrypted`), rarParts(a)].filter(Boolean).join(', ');
    }
    case 'tar': return !b ? 'tar archive' : latin1(b.subarray(257, 265)) === 'ustar  \0' ? 'tar archive (GNU)' : 'tar archive (POSIX)';
    case 'cpio': return b ? `cpio archive (${(await import('./cpio.js')).cpioFormat(b)})` : 'cpio archive';
    case 'rpm': return rpm(file);
    case 'deb': return 'Debian binary package';
    case 'cab': {
      const { readCab, cabParts } = await import('./cab.js');
      const c = await readCab(file);
      return [`${NAMES.cab}, ${c.entries.length} file${c.entries.length === 1 ? '' : 's'}`, c.methods.join(' + '), cabParts(c)].filter(Boolean).join(', ');
    }
    case 'lzh': {
      const a = await (await import('./lha.js')).readLha(file);
      const n = a.entries.filter((e) => !e.dir).length;
      return [`${NAMES.lzh}, ${n} file${n === 1 ? '' : 's'}`, a.methods.join(' + ')].filter(Boolean).join(', ');
    }
    case 'xar': return xar(file);
    case 'squashfs': return squashfs(b);
    case 'appimage': {
      const { appImageOffset } = await import('./squashfs.js');
      const at = await appImageOffset(file);
      const sq = new Uint8Array(await file.slice(at, at + 96).arrayBuffer());
      return `AppImage (type 2), ${elf(b).replace(/^ELF /, '')}; holds a ${squashfs(sq)}`;
    }
    case 'a': return arDescribe(b);
    case 'iso': return iso(file);
    case 'zlib': return zlibDescribe(file, b);
    case 'pdf': return pdf(file, b);
    case 'wasm': return `WebAssembly module, version ${le32(b, 4)}`;
    case 'ogg': return ogg(b);
    case 'wav': return riff(b);
    case 'm4a': case 'heic': case 'heif': return isoMedia(b);
    case 'mp4': case 'mov': return video(file, isoMedia(b));
    case 'webm': case 'mkv': return video(file, NAMES[type]);
    case 'mp3': return 'MP3 audio (ID3 tag)';
    case 'flac': return flac(b);
    case 'aiff': case 'au': {
      const { audioInfo, audioText } = await import('./audio.js');
      return audioText(await audioInfo(file));
    }
    case 'uu': {
      const m = /^begin(-base64)? \S+ ([^\r\n]*)/.exec(latin1(b.subarray(0, 512)));
      return `uuencoded text${m[1] ? ' (base64)' : ''}, file ${quoted(m[2])}`;
    }
    case 'hex': return /^[0-9a-f]{8}: /i.test(latin1(b.subarray(0, 12))) ? 'hex dump (xxd)' : 'hex dump (hexdump -C)';
    default: return null;
  }
}

/** A program with an archive in it: a self-extracting .exe. */
async function program(file, b) {
  const { type, file: archive } = await (await import('./sfx.js')).archiveInside(file);
  // Not describeFile: a zip comes with its program, and would end up here again.
  const text = await byType(archive, new Uint8Array(await archive.slice(0, HEAD).arrayBuffer()), type, {}).catch(() => null) || NAMES[type];
  return `${await bySignature(file, b, {})}; holds a${/^LHA/.test(text) ? 'n' : ''} ${text}`;
}

// lib/frames.js reads these; an animated AVIF or SVG it doesn't, nor Krita's layers.
const ANIMATIONS = ['gif', 'png', 'webp'];

async function image(file, found) {
  const { imageInfo, sniffImage } = await import('./image.js');
  let i;
  try {
    i = await imageInfo(file);
  } catch (e) {
    // No merged image that can be read: the layers may still be.
    if (['ora', 'psd'].includes(await sniffImage(file, new Uint8Array(await file.slice(0, HEAD).arrayBuffer())))) found.several = 'layers';
    throw e;
  }
  if (['ora', 'psd'].includes(i.format) && i.layers !== 0) found.several = 'layers';
  else if (i.animated && ANIMATIONS.includes(i.format)) found.several = 'frames';
  else if (i.pages > 1) found.several = 'pages';
  else if (i.sizes > 1) found.several = 'sizes';
  else if (i.images > 1) found.several = 'frames';
  const parts = [`${i.label} image`];
  if (i.width) parts[0] += `, ${i.width} × ${i.height}`;
  if (i.gzipped) parts.push('gzip-compressed');
  if (i.vector) parts.push('vector');
  if (i.colour) parts.push(i.colour);
  if (i.depth && i.depth !== 8 && !i.vector) parts.push(`${i.depth}-bit`);
  if (i.alpha) parts.push('with alpha');
  if (i.animated) parts.push('animated');
  if (i.pages > 1) parts.push(`${i.pages} pages`);
  if (i.sizes > 1) parts.push(`${i.sizes} sizes`);
  if (i.format === 'dds') parts.push(i.compression.replace(/, \d+-bit$/, ''));
  if (i.format === 'exr') parts.push(i.stored.replace(/, \d+-bit/, ''));
  if (i.images > 1) parts.push(i.kind === 'layers' ? `${i.images} layers` : `${i.kind} of ${i.images} images`);
  if (i.layers != null) parts.push(`${i.layers} layer${i.layers === 1 ? '' : 's'}`);
  if (i.raw && !/raw/.test(i.label)) parts.push('camera raw');
  if (i.script) parts.push('has scripts');
  if (i.meta?.length) parts.push(i.meta.join(', '));
  return parts.join(', ');
}

/** What a zip is from its entries: an Office document, an EPUB, a jar, … */
async function zip(file, b) {
  // ODF and EPUB store their media type first, uncompressed, as "mimetype".
  let kind = 'Zip archive';
  const mime = zipMimetype(b);
  if (mime === 'application/epub+zip') kind = 'EPUB document';
  else if (mime.startsWith('application/vnd.oasis.opendocument.')) kind = `OpenDocument ${mime.slice(35).split('-')[0]}`;
  const { readZip } = await import('./zip.js');
  let entries;
  try {
    entries = await readZip(file);
  } catch (e) {
    if (/split zip/.test(e.message)) return `${kind} (${e.message})`;
    return le32(b, 0) === 0x08074b50 ? 'the first part of a split Zip archive' : `${kind}, damaged or cut off (no central directory)`;
  }
  const names = new Set(entries.map((e) => e.name));
  const has = (re) => entries.some((e) => re.test(e.name));
  if (mime) {
    // named above
  } else if (names.has('[Content_Types].xml')) {
    kind = has(/^word\//) ? 'Microsoft Word document (.docx)' : has(/^xl\//) ? 'Microsoft Excel spreadsheet (.xlsx)'
      : has(/^ppt\//) ? 'Microsoft PowerPoint presentation (.pptx)' : has(/^visio\//) ? 'Microsoft Visio drawing (.vsdx)' : 'Office Open XML document';
  } else if (names.has('AndroidManifest.xml')) kind = 'Android package (.apk)';
  else if (names.has('META-INF/MANIFEST.MF') || has(/\.class$/)) kind = 'Java archive (.jar)';
  else if (has(/^[^/]+\.dist-info\/WHEEL$/)) kind = 'Python wheel';
  else if (names.has('manifest.json') && has(/\.js$/) && /\.(xpi|crx)$/i.test(file.name)) kind = 'browser extension';
  const files = entries.filter((e) => !e.dir).length;
  const parts = [`${kind}, ${files} file${files === 1 ? '' : 's'}`];
  const enc = [...new Set(entries.filter((e) => e.encrypted).map((e) => e.encryption))];
  if (enc.length) parts.push(`encrypted (${enc.join(', ')})`);
  if (file.partSizes) parts.push(`in ${file.partSizes.length} parts`);
  return parts.join(', ');
}

async function gzip(b) {
  const { parseHeader } = await import('./gzip.js');
  const h = parseHeader(b);
  const parts = ['gzip compressed data'];
  if (h.name) parts.push(`was ${quoted(h.name)}`);
  if (h.mtime) parts.push(`last modified ${date(h.mtime)} UTC`);
  if (h.comment) parts.push(`comment ${quoted(h.comment)}`);
  return parts.join(', ');
}

async function rpm(file) {
  const { readRpm, rpmLabel } = await import('./rpm.js');
  const r = await readRpm(file);
  const label = rpmLabel(r);
  return `RPM ${r.source ? 'source ' : ''}package${label ? ` ${label}` : ''}${r.payloadCompressor ? `, ${r.payloadCompressor}-compressed` : ''}`;
}

async function xar(file) {
  const { readXar } = await import('./xar.js');
  const x = await readXar(file);
  const files = x.entries.filter((e) => e.kind === 'file').length;
  return [x.pkg ? 'macOS installer package (xar archive)' : x.xip ? 'macOS .xip (xar archive)' : 'xar archive',
    `${files} file${files === 1 ? '' : 's'}`, x.signed && 'signed'].filter(Boolean).join(', ');
}

function arDescribe(b) {
  const first = latin1(b.subarray(8, 24)).trim();
  return first === '/' || first === '__.SYMDEF' || first.startsWith('__.SYMDEF') || first.startsWith('/SYM64/')
    ? 'ar archive (static library, with a symbol table)' : 'ar archive';
}

async function pdf(file, b) {
  const version = /^%PDF-(\d\.\d)/.exec(latin1(b.subarray(0, 8)))?.[1] || '?';
  if (file.size > 64 << 20) return `PDF document, version ${version}`; // the whole file is read to find its pages
  try {
    const doc = await (await import('./pdfread.js')).openPdf(file);
    const n = await doc.count();
    return [`PDF document, version ${doc.version}`, n != null && `${n} page${n === 1 ? '' : 's'}`, doc.encrypted && 'encrypted, but opens without a password'].filter(Boolean).join(', ');
  } catch (e) {
    return `PDF document, version ${version}${e.password ? ', encrypted' : ` (${e.message})`}`;
  }
}

async function iso(file) {
  const { hasUdf, readUdf } = await import('./udf.js');
  let udf = '';
  if (await hasUdf(file)) {
    udf = 'UDF disc image';
    try {
      const d = await readUdf(file, { list: false });
      udf = `UDF ${d.revision} disc image${d.volume ? `, volume ${quoted(d.volume)}` : ''}`;
    } catch (e) { udf += ` (${e.message})`; }
  }
  const pvd = new Uint8Array(await file.slice(16 * 2048, 16 * 2048 + 2048).arrayBuffer());
  if (latin1(pvd.subarray(1, 6)) !== 'CD001') return udf || 'disc image of an unknown kind';
  const label = latin1(pvd.subarray(40, 72)).trim();
  return `ISO 9660 CD / DVD image${label ? `, volume ${quoted(label)}` : ''}${udf ? `; also a ${udf}` : ''}`;
}

async function zlibDescribe(file, b) {
  const { unzlib, zlibInfo, gitObject } = await import('./zlib.js');
  const { level } = zlibInfo(b);
  const reader = unzlib(file).getReader();
  let start = new Uint8Array(0);
  try {
    const { value } = await reader.read();
    if (value) start = value;
  } catch {
    // Not enough of it inflates: describe the header only.
  } finally {
    reader.cancel().catch(() => {});
  }
  const git = gitObject(start);
  if (git) return `git ${git.type} object (${git.size} bytes), zlib-compressed`;
  const inner = sniffType(start);
  return `zlib compressed data, level ${level}${inner ? `, holds ${inner.ext.toUpperCase()}` : ''}`;
}

function ogg(b) {
  const id = latin1(b.subarray(28, 36));
  const codec = id.startsWith('\x01vorbis') ? 'Vorbis audio' : id.startsWith('OpusHead') ? 'Opus audio'
    : id.startsWith('\x80theora') ? 'Theora video' : id.startsWith('\x7fFLAC') ? 'FLAC audio' : id.startsWith('Speex') ? 'Speex audio' : null;
  return codec ? `Ogg ${codec}` : 'Ogg data';
}

function flac(b) {
  // STREAMINFO: sample rate (20 bits), channels (3), bits a sample (5), at byte 18.
  if (b.length < 26 || (b[4] & 0x7f) !== 0) return 'FLAC audio';
  const rate = (b[18] << 12) | (b[19] << 4) | (b[20] >> 4);
  const channels = ((b[20] >> 1) & 7) + 1, bits = (((b[20] & 1) << 4) | (b[21] >> 4)) + 1;
  return `FLAC audio, ${channels === 1 ? 'mono' : channels === 2 ? 'stereo' : `${channels} channels`}, ${rate} Hz, ${bits}-bit`;
}

/** RIFF: WAVE (with its fmt chunk), AVI, WebP is an image. */
function riff(b) {
  const form = latin1(b.subarray(8, 12));
  if (form === 'AVI ') return 'AVI video';
  if (form !== 'WAVE') return `RIFF data (${form.trim()})`;
  if (latin1(b.subarray(12, 16)) !== 'fmt ') return 'WAVE audio';
  const codec = { 1: 'PCM', 3: 'float', 6: 'A-law', 7: 'µ-law', 0x55: 'MP3', 0xfffe: 'PCM' }[le16(b, 20)] || `format ${le16(b, 20)}`;
  const ch = le16(b, 22);
  return `WAVE audio, ${codec}, ${ch === 1 ? 'mono' : ch === 2 ? 'stereo' : `${ch} channels`}, ${le32(b, 24)} Hz, ${le16(b, 34)}-bit`;
}

/** `name`, with the codec, size and length, if its index can be read. */
async function video(file, name) {
  const { videoInfo, videoDetails } = await import('./video.js');
  const info = await videoInfo(file).catch(() => null);
  return [info && !info.video && info.tracks.length ? name.replace('video', 'audio') : name, info && videoDetails(info)].filter(Boolean).join(', ');
}

/** ISO base media (ftyp): MP4, QuickTime, M4A, HEIF, 3GP, by the major brand. */
function isoMedia(b) {
  const brand = latin1(b.subarray(8, 12));
  if (['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis'].includes(brand)) return 'HEIC image';
  if (['mif1', 'msf1'].includes(brand)) return 'HEIF image';
  if (brand === 'qt  ') return 'QuickTime video';
  if (brand === 'M4A ' || brand === 'M4B ') return `MPEG-4 audio (${brand === 'M4B ' ? 'audiobook' : 'AAC'})`;
  if (brand.startsWith('3g')) return '3GPP video';
  return `MP4 video (${brand.trim()})`;
}

// ---------------------------------------------------------------- formats only this file knows

const ELF_MACHINE = { 2: 'SPARC', 3: 'x86 (i386)', 8: 'MIPS', 20: 'PowerPC', 21: 'PowerPC 64', 22: 's390', 40: 'ARM', 43: 'SPARC V9',
  50: 'IA-64', 62: 'x86-64', 183: 'ARM64 (aarch64)', 243: 'RISC-V', 247: 'eBPF', 258: 'LoongArch' };
const PE_MACHINE = { 0x14c: 'x86 (i386)', 0x8664: 'x86-64', 0x1c0: 'ARM', 0x1c4: 'ARM (Thumb-2)', 0xaa64: 'ARM64', 0x200: 'IA-64', 0x5064: 'RISC-V 64' };
const MACHO_CPU = { 7: 'x86 (i386)', 0x01000007: 'x86-64', 12: 'ARM', 0x0100000c: 'ARM64', 18: 'PowerPC', 0x01000012: 'PowerPC 64' };

/** Formats with a magic number that sniffFile doesn't route by. */
const SIGNATURES = [
  [[0x7f, ...ascii('ELF')], elf],
  [ascii('MZ'), pe],
  [[0xfe, 0xed, 0xfa, 0xce], macho], [[0xfe, 0xed, 0xfa, 0xcf], macho], [[0xce, 0xfa, 0xed, 0xfe], macho], [[0xcf, 0xfa, 0xed, 0xfe], macho],
  [[0xca, 0xfe, 0xba, 0xbe], cafebabe],
  [ascii('SQLite format 3\0'), (b) => `SQLite 3 database, page size ${be16(b, 16) === 1 ? 65536 : be16(b, 16)}`],
  [ascii('wOFF'), () => 'WOFF font'], [ascii('wOF2'), () => 'WOFF2 font'], [ascii('OTTO'), () => 'OpenType font (CFF)'],
  [[0, 1, 0, 0, 0], () => 'TrueType font'], [ascii('true'), () => 'TrueType font (Mac)'], [ascii('ttcf'), () => 'TrueType font collection'],
  [ascii('MThd'), (b) => `MIDI music, format ${be16(b, 8)}, ${be16(b, 10)} track${be16(b, 10) === 1 ? '' : 's'}`],
  [ascii('RIFF'), riff],
  [[0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1], () => 'Microsoft compound document (old Office .doc / .xls / .ppt, .msi)'],
  [ascii('LZIP'), (b) => `lzip compressed data, version ${b[4]}`], // version 0; magic.js has version 1
  [[0x1f, 0x9d], (b) => `Unix compress data (.Z), damaged: ${b[2] & 0x1f}-bit codes`], // magic.js has 9 to 16
  [ascii('dex\n'), (b) => `Android Dalvik executable (dex), version ${latin1(b.subarray(4, 7))}`],
  [ascii('{\\rtf'), () => 'Rich Text Format document'],
  [ascii('%!PS'), () => 'PostScript document'],
  [[0x4c, 0, 0, 0, 1, 0x14, 2, 0], () => 'Windows shortcut (.lnk)'],
  [ascii('BLENDER'), () => 'Blender 3D scene'],
  [[0x00, 0x00, 0x00, 0x0c, ...ascii('JXL ')], () => 'JPEG XL image'], [[0xff, 0x0a], () => 'JPEG XL image'],
  [[0x00, 0x00, 0x00, 0x0c, ...ascii('jP  ')], () => 'JPEG 2000 image'],
  [ascii('age-encryption.org/v1\n'), () => 'age encrypted file'],
  [ascii('-----BEGIN PGP MESSAGE-----'), () => 'PGP encrypted message (ASCII armour)'],
  [ascii('-----BEGIN PGP SIGNATURE-----'), () => 'PGP signature (ASCII armour)'],
  [ascii('-----BEGIN PGP PUBLIC KEY BLOCK-----'), () => 'PGP public key (ASCII armour)'],
  [ascii('-----BEGIN PGP PRIVATE KEY BLOCK-----'), () => 'PGP private key (ASCII armour)'],
  [ascii('-----BEGIN OPENSSH PRIVATE KEY-----'), () => 'OpenSSH private key'],
  [ascii('-----BEGIN '), pem],
  [ascii('d8:announce'), () => 'BitTorrent file'],
];

function elf(b) {
  if (b.length < 20) return 'ELF file';
  const bits = b[4] === 2 ? '64-bit' : '32-bit';
  const le = b[5] !== 2;
  const u16 = (p) => (le ? le16(b, p) : be16(b, p));
  const u32 = (p) => (le ? le32(b, p) : be32(b, p));
  const type = u16(16);
  // A program header of type PT_INTERP: dynamically linked; a shared object with one is a PIE executable.
  const wide = b[4] === 2;
  const phoff = wide ? u32(32) + u32(36) * 2 ** 32 : u32(28);
  const phsize = u16(wide ? 54 : 42), phnum = u16(wide ? 56 : 44);
  let interp = false;
  for (let i = 0; i < phnum && phoff + (i + 1) * phsize <= b.length; i++) if (u32(phoff + i * phsize) === 3) interp = true;
  const kind = type === 3 && interp ? 'pie executable'
    : { 1: 'relocatable object', 2: 'executable', 3: 'shared object', 4: 'core dump' }[type] || 'file';
  const machine = ELF_MACHINE[u16(18)] || `machine ${u16(18)}`;
  return `ELF ${bits} ${le ? 'LSB' : 'MSB'} ${kind}, ${machine}${interp ? ', dynamically linked' : type === 2 ? ', statically linked' : ''}`;
}

async function pe(b, file) {
  const off = le32(b, 0x3c);
  if (off < 0x40 || off > 1 << 20) return 'DOS executable (MZ)';
  const h = off + 64 <= b.length ? b.subarray(off) : new Uint8Array(await file.slice(off, off + 256).arrayBuffer());
  if (!starts(h, 'PE\0\0')) return 'DOS executable (MZ)';
  const machine = PE_MACHINE[le16(h, 4)] || `machine 0x${le16(h, 4).toString(16)}`;
  const dll = le16(h, 22) & 0x2000;
  const opt = le16(h, 24);
  const plus = opt === 0x20b ? 'PE32+' : 'PE32';
  const sub = { 1: 'native', 2: 'GUI', 3: 'console', 10: 'EFI application', 11: 'EFI boot driver', 12: 'EFI runtime driver' }[le16(h, 92)];
  // A .NET assembly has a CLR runtime header: data directory 14.
  const dirs = opt === 0x20b ? 24 + 112 : 24 + 96;
  const clr = h.length >= dirs + 15 * 8 && le32(h, dirs + 14 * 8) !== 0;
  return `${plus} ${dll ? 'DLL' : 'executable'}${sub ? ` (${sub})` : ''}, ${machine}${clr ? ', .NET' : ''}, for Windows`;
}

function macho(b) {
  const le = b[0] === 0xce || b[0] === 0xcf;
  const u32 = (p) => (le ? le32(b, p) : be32(b, p));
  const bits = (b[0] === 0xcf || b[3] === 0xcf) ? '64-bit' : '32-bit';
  const kind = { 1: 'object', 2: 'executable', 6: 'dynamic library', 8: 'bundle', 4: 'core dump' }[u32(12)] || 'file';
  return `Mach-O ${bits} ${kind}, ${MACHO_CPU[u32(4)] || `cpu ${u32(4)}`}, for macOS / iOS`;
}

/** CAFEBABE is both a Java class and a Mach-O universal binary: a class's version is 45 or more, a fat binary's arch count small. */
function cafebabe(b) {
  const n = be32(b, 4);
  if (n > 0 && n < 20) {
    const cpus = Array.from({ length: n }, (_, i) => MACHO_CPU[be32(b, 8 + 20 * i)] || 'other').join(', ');
    return `Mach-O universal binary (${cpus})`;
  }
  const major = be16(b, 6);
  return `Java class file, version ${major}${major >= 49 ? ` (Java ${major - 44})` : ''}`;
}

function squashfs(b) {
  const le = b[0] === 0x68;
  const u16 = (p) => (le ? le16(b, p) : be16(b, p));
  const u32 = (p) => (le ? le32(b, p) : be32(b, p));
  const major = u16(28);
  if (major !== 4) return `squashfs filesystem, version ${major}`;
  const comp = { 1: 'gzip', 2: 'lzma', 3: 'lzo', 4: 'xz', 5: 'lz4', 6: 'zstd' }[u16(20)] || 'unknown';
  return `squashfs filesystem, version 4, ${comp}-compressed, ${u32(4)} inodes`;
}

function pem(b) {
  const label = /^-----BEGIN ([A-Z0-9 ]+)-----/.exec(latin1(b.subarray(0, 80)))?.[1];
  return label ? `PEM ${label.toLowerCase()}` : null;
}

async function bySignature(file, b, found) {
  for (const [sig, describe] of SIGNATURES) {
    if (at(b, 0, sig)) {
      const t = await describe(b, file);
      if (t) return t;
    }
  }
  if (at(b, 4, ascii('ftyp'))) return isoMedia(b);
  // An MP3 or AAC with no tag in front: only its frames, two in a row, say so.
  if (b[0] === 0xff && ((b[1] & 0xe6) === 0xe2 || (b[1] & 0xf6) === 0xf0)) {
    const { audioInfo, audioText } = await import('./audio.js');
    const info = await audioInfo(file).catch(() => null);
    if (info) return audioText(info);
  }
  if (at(b, 0, [0, 0, 1, 0]) || at(b, 0, [0, 0, 2, 0]) || /\.(tga|icb|vda|vst)$/i.test(file.name)) {
    // ICO / CUR, PNM and TGA have no real magic number: image.js checks them more carefully.
    const { sniffImage } = await import('./image.js');
    if (await sniffImage(file, b)) return image(file, found);
  }
  if (/^P[1-7]\s/.test(latin1(b.subarray(0, 3)))) {
    const { sniffImage } = await import('./image.js');
    if (await sniffImage(file, b)) return image(file, found);
  }
  return text(file, b);
}

// ---------------------------------------------------------------- text

const JSON_MAX = 1 << 20;

/** Text in UTF-8 (ASCII), UTF-16 with a BOM, or null for binary data. */
async function text(file, b) {
  if (at(b, 0, [0xff, 0xfe]) || at(b, 0, [0xfe, 0xff])) {
    const s = new TextDecoder(b[0] === 0xff ? 'utf-16le' : 'utf-16be').decode(b.subarray(2, b.length & ~1));
    return isText(s) ? `Unicode text, UTF-16 (${b[0] === 0xff ? 'little' : 'big'}-endian), with BOM` : null;
  }
  const bom = at(b, 0, [0xef, 0xbb, 0xbf]);
  let s;
  try {
    // stream: a character cut off at the end of the head isn't an error.
    s = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(b.subarray(bom ? 3 : 0), { stream: true });
  } catch {
    return null;
  }
  if (!isText(s)) return null;
  const charset = bom ? 'UTF-8 text, with BOM' : /[^\x00-\x7f]/.test(s) ? 'UTF-8 text' : 'ASCII text';
  const kind = await textKind(file, s);
  const crlf = /\r\n/.test(s) ? ', with CRLF line endings' : /\r(?!\n)/.test(s) && !/\n/.test(s) ? ', with CR line endings' : '';
  return `${kind ? `${kind}, ` : ''}${charset}${crlf}`;
}

/** Mostly printable: no NULs, few control characters other than tab, newlines, form feed, escape. */
function isText(s) {
  if (s.includes('\0')) return false;
  const control = s.match(/[\x01-\x08\x0e-\x1a\x1c-\x1f\x7f]/g)?.length || 0;
  return control <= s.length / 100;
}

async function textKind(file, s) {
  const shebang = /^#!\s*(\S+)(?:[ \t]+(\S+))?/.exec(s);
  if (shebang) {
    const prog = (shebang[1].endsWith('/env') && shebang[2] ? shebang[2] : shebang[1]).split('/').pop();
    return `${prog} script`;
  }
  const t = s.trimStart();
  if (/^<!doctype html|^<html[\s>]/i.test(t)) return 'HTML document';
  if (/^<\?xml\s/.test(t)) return /<rss[\s>]/.test(t) ? 'RSS feed (XML)' : /<feed[\s>]/.test(t) ? 'Atom feed (XML)' : 'XML document';
  if (/^-----BEGIN /.test(t)) return pem(new TextEncoder().encode(t));
  if (/^(ssh-(rsa|ed25519|dss)|ecdsa-sha2-\S+|sk-\S+@openssh\.com) AAAA/.test(t)) return 'OpenSSH public key';
  if (/^[{[]/.test(t) && file.size <= JSON_MAX) {
    try {
      JSON.parse(await file.text());
      return 'JSON data';
    } catch {
      // not JSON after all
    }
  }
  if (/^(SHA(1|224|256|384|512)|MD5) \(.+\) = [0-9a-f]+$|^[0-9a-f]{32,128} [ *]\S/m.test(t.split('\n')[0])) return 'checksum list';
  if (/^From \S+ +\w{3} \w{3} /.test(t)) return 'mbox mail folder';
  if (/^(Received|Return-Path|From|Message-ID|MIME-Version|Delivered-To): /im.test(t.slice(0, 200)) && /^Subject: /im.test(t)) return 'email message';
  if (/^diff --git |^--- \S.*\n\+\+\+ \S/m.test(t)) return 'diff / patch';
  return null;
}
