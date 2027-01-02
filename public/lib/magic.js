// Guess a file type from its first bytes (magic numbers). No DOM.
// Used to name decoded output, and by the shell to route a dropped file by
// its content (sniffFile + the registry's `input.sniff`).

const ascii = (s) => Array.from(s, (c) => c.charCodeAt(0));

const EBML = [0x1a, 0x45, 0xdf, 0xa3];

// [ext, mime, offset, bytes]
const TYPES = [
  ['png', 'image/png', 0, [0x89, ...ascii('PNG\r\n\x1a\n')]],
  ['jpg', 'image/jpeg', 0, [0xff, 0xd8, 0xff]],
  ['gif', 'image/gif', 0, ascii('GIF8')],
  ['webp', 'image/webp', 8, ascii('WEBP')],
  ['bmp', 'image/bmp', 0, ascii('BM')], // checked further below: "BM" alone is too common
  ['avif', 'image/avif', 4, ascii('ftypavif')],
  ['avif', 'image/avif', 4, ascii('ftypavis')], // an AVIF sequence
  ['qoi', 'image/qoi', 0, ascii('qoif')],
  ['psd', 'image/vnd.adobe.photoshop', 0, ascii('8BPS')], // and .psb (version 2)
  ['icns', 'image/icns', 0, ascii('icns')], // macOS icons
  ['dds', 'image/vnd-ms.dds', 0, [...ascii('DDS '), 124, 0, 0, 0]], // game textures; 124 is the header's size
  ['exr', 'image/x-exr', 0, [0x76, 0x2f, 0x31, 0x01]], // OpenEXR
  ['tif', 'image/tiff', 0, ascii('II*\0')], // and camera raws: .cr2, .dng, …
  ['tif', 'image/tiff', 0, ascii('MM\0*')],
  ['tif', 'image/tiff', 0, ascii('II+\0')], // BigTIFF
  ['tif', 'image/tiff', 0, ascii('MM\0+')],
  ['pdf', 'application/pdf', 0, ascii('%PDF-')],
  ['zip', 'application/zip', 0, ascii('PK\x03\x04')],
  ['zip', 'application/zip', 0, ascii('PK\x05\x06')], // empty zip
  ['zip', 'application/zip', 0, ascii('PK\x07\x08PK\x03\x04')], // the first part of a split zip
  ['zip', 'application/zip', 0, ascii('PK00PK\x03\x04')], // one that was to be split, but fitted in one part
  ['gz', 'application/gzip', 0, [0x1f, 0x8b, 8]],
  ...'123456789'.split('').map((d) => ['bz2', 'application/x-bzip2', 0, ascii(`BZh${d}`)]), // and the block size digit
  ['xz', 'application/x-xz', 0, [0xfd, ...ascii('7zXZ'), 0]],
  ['7z', 'application/x-7z-compressed', 0, [...ascii('7z'), 0xbc, 0xaf, 0x27, 0x1c]],
  ['rar', 'application/vnd.rar', 0, ascii('Rar!\x1a\x07')],
  ['zst', 'application/zstd', 0, [0x28, 0xb5, 0x2f, 0xfd]],
  ['zst', 'application/zstd', 0, [0x50, 0x2a, 0x4d, 0x18]], // a skippable frame first (pzstd)
  ['lz4', 'application/x-lz4', 0, [0x04, 0x22, 0x4d, 0x18]],
  ['lz4', 'application/x-lz4', 0, [0x02, 0x21, 0x4c, 0x18]], // the legacy format (lz4 -l, the kernel's)
  ['lz', 'application/x-lzip', 0, [...ascii('LZIP'), 1]], // version 1 (lzip 1.4 and later)
  ['lzo', 'application/x-lzop', 0, [0x89, ...ascii('LZO\0\r\n\x1a\n')]], // lzop's
  ['Z', 'application/x-compress', 0, [0x1f, 0x9d]], // Unix compress; checked further below: 9 to 16 bits
  ['pbzx', 'application/x-pbzx', 0, ascii('pbzx')], // Apple's, around the cpio in a .pkg or .xip
  ['xar', 'application/x-xar', 0, ascii('xar!')], // and macOS .pkg, .xip
  ['cab', 'application/vnd.ms-cab-compressed', 0, ascii('MSCF\0\0\0\0')], // and .msu
  ...['-lh', '-lz', '-pm'].map((m) => ['lzh', 'application/x-lzh-compressed', 2, ascii(m)]), // LHA, LArc, PMarc; checked further below
  ['squashfs', 'application/vnd.squashfs', 0, ascii('hsqs')],
  ['squashfs', 'application/vnd.squashfs', 0, ascii('sqsh')], // big-endian (version 3 or older): unsquashfs says so
  ['appimage', 'application/vnd.appimage', 0, [0x7f, ...ascii('ELF')]], // checked further below: "AI" 2 at byte 8
  ['tar', 'application/x-tar', 257, ascii('ustar')],
  ['rpm', 'application/x-rpm', 0, [0xed, 0xab, 0xee, 0xdb]],
  ['deb', 'application/vnd.debian.binary-package', 0, ascii('!<arch>\ndebian-binary')],
  ['a', 'application/x-archive', 0, ascii('!<arch>\n')],
  ['cpio', 'application/x-cpio', 0, ascii('070701')], // newc
  ['cpio', 'application/x-cpio', 0, ascii('070702')], // newc + checksum
  ['cpio', 'application/x-cpio', 0, ascii('070707')], // odc
  ['wasm', 'application/wasm', 0, ascii('\0asm')],
  ['mp3', 'audio/mpeg', 0, ascii('ID3')],
  ['ogg', 'audio/ogg', 0, ascii('OggS')],
  ['flac', 'audio/flac', 0, ascii('fLaC')],
  ['wav', 'audio/wav', 8, ascii('WAVE')],
  ['aiff', 'audio/aiff', 8, ascii('AIFF')],
  ['aiff', 'audio/aiff', 8, ascii('AIFC')],
  ['au', 'audio/basic', 0, ascii('.snd')],
  ['cr3', 'image/x-canon-cr3', 4, ascii('ftypcrx ')], // Canon raw
  ...['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis'].map((m) => ['heic', 'image/heic', 4, ascii(`ftyp${m}`)]),
  ...['mif1', 'msf1'].map((m) => ['heif', 'image/heif', 4, ascii(`ftyp${m}`)]),
  ['mov', 'video/quicktime', 4, ascii('ftypqt  ')],
  ...['M4A ', 'M4B '].map((m) => ['m4a', 'audio/mp4', 4, ascii(`ftyp${m}`)]), // some .m4a files only say mp4
  ['mp4', 'video/mp4', 4, ascii('ftyp')], // and .m4v, .3gp
  ['webm', 'video/webm', 0, EBML], // checked further below: it says "webm"
  ['mkv', 'video/x-matroska', 0, EBML], // Matroska, and .mka
];

// A BMP: "BM", reserved zeros, then a known DIB header size.
const BMP_HEADERS = [12, 16, 40, 52, 56, 64, 108, 124];
const isBmp = (b) => b.length >= 18 && b[6] === 0 && b[7] === 0 && b[8] === 0 && b[9] === 0
  && b[16] === 0 && b[17] === 0 && BMP_HEADERS.includes(b[14] | (b[15] << 8));

/**
 * The media type a zip stores first, uncompressed, as an entry named
 * "mimetype" (ODF, EPUB, OpenRaster, Krita), from its first bytes `b` (about
 * 140 are enough); '' if it has none.
 */
export function zipMimetype(b) {
  const u16 = (i) => b[i] | (b[i + 1] << 8);
  if (b.length < 38 || u16(8) !== 0 || u16(26) !== 8 || String.fromCharCode(...b.subarray(30, 38)) !== 'mimetype') return '';
  const at = 38 + u16(28);
  const n = Math.min((b[18] | (b[19] << 8) | (b[20] << 16)) >>> 0, 100);
  return String.fromCharCode(...b.subarray(at, at + n)).trim();
}

// Zips that are images: each holds its flattened picture as mergedimage.png (lib/image.js).
const ZIP_IMAGES = { 'image/openraster': 'ora', 'application/x-krita': 'kra' };

/** 'ora' (OpenRaster) or 'kra' (Krita) for the first bytes of a zip that is one, else null. */
export const zipImageType = (b) => ZIP_IMAGES[zipMimetype(b)] || null;

/** { ext, mime } for bytes that start with a known magic number, else null. Give it at least 262 bytes for tar. */
export function sniffType(b) {
  for (const [ext, mime, at, sig] of TYPES) {
    if (b.length >= at + sig.length && sig.every((x, i) => b[at + i] === x)) {
      if (ext === 'webp' || ext === 'wav') { // RIFF container
        if (!ascii('RIFF').every((x, i) => b[i] === x)) continue;
      }
      if (ext === 'aiff' && !ascii('FORM').every((x, i) => b[i] === x)) continue;
      if (ext === 'bmp' && !isBmp(b)) continue;
      if (ext === 'webm' && !String.fromCharCode(...b.subarray(0, 64)).includes('webm')) continue;
      if (ext === 'Z' && !((b[2] & 0x1f) >= 9 && (b[2] & 0x1f) <= 16)) continue;
      // The first file's method ("-lh5-") and header level are all there is to go by (lib/lha.js isLha).
      if (ext === 'lzh' && !(b.length >= 21 && b[0] && /[\da-z]/.test(String.fromCharCode(b[5])) && b[6] === 0x2d && b[20] <= 3)) continue;
      if (ext === 'appimage' && !(b.length >= 11 && b[8] === 0x41 && b[9] === 0x49 && b[10] === 2)) continue;
      return { ext, mime };
    }
  }
  return null;
}

const MIME_EXT = {
  'text/plain': 'txt', 'text/html': 'html', 'text/css': 'css', 'text/csv': 'csv',
  'text/javascript': 'js', 'application/json': 'json', 'application/xml': 'xml', 'text/xml': 'xml',
  'image/svg+xml': 'svg', 'image/jpeg': 'jpg', 'image/x-icon': 'ico', 'image/vnd.microsoft.icon': 'ico',
  'application/octet-stream': 'bin', 'application/x-gzip': 'gz', 'audio/mpeg': 'mp3',
};

/** File extension for a mime type: a small table, then the subtype if it looks like one ("image/png" -> "png"). */
export function extForMime(mime) {
  const m = (mime || '').toLowerCase();
  if (MIME_EXT[m]) return MIME_EXT[m];
  const fromTable = TYPES.find(([, t]) => t === m);
  if (fromTable) return fromTable[0];
  const sub = /^[a-z]+\/([a-z0-9]{2,5})$/.exec(m);
  return sub ? sub[1] : null;
}

/** Does it start like a Windows or DOS program ("MZ") or a Linux one (ELF)? 4 bytes are enough. */
export const isProgram = (b) => (b[0] === 0x4d && b[1] === 0x5a) || (b[0] === 0x7f && b[1] === 0x45 && b[2] === 0x4c && b[3] === 0x46);

const HEAD = 512;
const ISO_ID = 16 * 2048 + 1;
const UU = /^begin(-base64)? [0-7]{3,4} [^\r\n]/; // a uuencoded file's first line
// A hex dump's first line: xxd (`00000000: 4865 …`) or hexdump -C / the viewer (`00000000  48 65 …`).
const HEX = /^[0-9a-fA-F]{8}(: [0-9a-fA-F]{2}|  [0-9a-fA-F]{2} )/;
// An SVG document: optional BOM, XML declaration, comments and doctype, then <svg.
const SVG = /^\uFEFF?\s*(<\?xml[^>]*\?>\s*)?(<!--[\s\S]*?-->\s*|<!DOCTYPE[^>]*>\s*)*<svg[\s>]/i;

/** Whether bytes (the first 4 KB is plenty) start an SVG document. */
export function isSvg(b) {
  return SVG.test(new TextDecoder().decode(b.subarray(0, 4096)));
}

/**
 * Content type of a file for routing: sniffType's ext ('zip', 'gz', 'png', …),
 * 'ora' / 'kra' for an OpenRaster / Krita image (a zip that says so first),
 * 'iso' for an ISO 9660 or UDF image (read at byte 32769), 'uu' for text that starts with a uuencode `begin` line, 'hex' for an
 * xxd or hexdump -C dump, 'svg' for an SVG document (and 'svgz' gzipped), 'zlib' for zlib
 * data that inflates (a git object, a .zz),
 * 'tar.gz' / 'cpio.gz' (likewise .xz, .zst, .bz2, .lz4, .lz, .lzo, .Z, .pbzx) for a compressed file whose content
 * starts with a tar / cpio header, or null. A program with an archive in it (a self-extracting .exe)
 * has the archive's type: lib/sfx.js.
 * Reads the first 512 bytes (and, when compressed, decompresses the first 512 bytes inside).
 */
export async function sniffFile(file) {
  const head = new Uint8Array(await file.slice(0, HEAD).arrayBuffer());
  const t = sniffType(head);
  if (!t) {
    // ISO 9660: "CD001" in the first volume descriptor (or "BEA01", UDF alone), at sector 16 (the
    // start is a zeroed system area, or a boot sector on a hybrid image).
    // Before the .lzma check, which a block of zeros could pass.
    const vd = new Uint8Array(await file.slice(ISO_ID, ISO_ID + 5).arrayBuffer());
    if (['CD001', 'BEA01'].includes(String.fromCharCode(...vd))) return 'iso';
    // A program: a self-extracting one goes by the archive in it.
    if (isProgram(head)) {
      const inside = await (await import('./sfx.js')).archiveInside(file);
      if (inside) return inside.type;
    }
    // Legacy .lzma has no magic number. Cheap pre-check (a small props byte, a
    // dictionary size that's a multiple of 256, the range coder's leading zero),
    // then lib/lzma.js's stricter one.
    if (head.length >= 14 && head[0] < 225 && head[1] === 0 && head[13] === 0
      && (await import('./lzma.js')).isLzmaAlone(head)) return 'lzma';
    if (await isZlibFile(file, head)) return 'zlib';
    if (isSvg(head)) return 'svg';
    const text = String.fromCharCode.apply(null, head);
    return UU.test(text) ? 'uu' : HEX.test(text) ? 'hex' : null;
  }
  if (t.ext === 'zip') return zipImageType(head) || 'zip';
  if (!['gz', 'xz', 'zst', 'bz2', 'lz4', 'lz', 'lzo', 'Z', 'pbzx'].includes(t.ext)) return t.ext;
  // Look inside: a .tar.gz / .cpio.xz opens as an archive.
  const inner = new Uint8Array(HEAD);
  let n = 0;
  const reader = (t.ext === 'gz'
    ? file.slice(0, 1 << 16).stream().pipeThrough(new DecompressionStream('gzip'))
    : t.ext === 'xz' ? (await import('./xz.js')).unxz(file)
      : t.ext === 'zst' ? (await import('./zstd.js')).unzstd(file)
        : t.ext === 'lz4' ? (await import('./lz4.js')).unlz4(file)
          : t.ext === 'lz' ? (await import('./lzip.js')).unlzip(file)
            : t.ext === 'lzo' ? (await import('./lzop.js')).unlzop(file)
              : t.ext === 'Z' ? (await import('./compress.js')).uncompress(file)
                : t.ext === 'pbzx' ? (await import('./pbzx.js')).unpbzx(file)
                  : (await import('./bzip2.js')).bunzip2(file)).getReader();
  try {
    while (n < HEAD) {
      const { value, done } = await reader.read();
      if (done) break;
      const take = Math.min(value.length, HEAD - n);
      inner.set(value.subarray(0, take), n);
      n += take;
    }
  } catch {
    // Cut off at 64 KB, or not really gzip: go by what came out before the error.
  } finally {
    reader.cancel().catch(() => {});
  }
  const innerExt = sniffType(inner.subarray(0, n))?.ext;
  if (t.ext === 'gz' && !innerExt && isSvg(inner.subarray(0, n))) return 'svgz';
  return innerExt === 'tar' || innerExt === 'cpio' ? `${innerExt}.${t.ext}` : t.ext;
}

/**
 * zlib (git objects, .zz) has only a 2-byte header, which about 1 file in
 * 1000 passes by chance. So it must also inflate: to its end with the right
 * Adler-32 (a small file), or for 4 KB of output from the first 64 KB.
 */
async function isZlibFile(file, head) {
  const { isZlib } = await import('./zlib.js');
  if (!isZlib(head) || head[1] & 0x20) return false; // no preset dictionaries
  const whole = file.size <= 1 << 16;
  const reader = file.slice(0, 1 << 16).stream().pipeThrough(new DecompressionStream('deflate')).getReader();
  let n = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return whole;
      n += value.length;
      if (n >= 4096 && !whole) return true;
    }
  } catch {
    return false;
  } finally {
    reader.cancel().catch(() => {});
  }
}

/**
 * Suggested name for a decoder's output. `exts` are the encoded extensions
 * (['b64', 'base64']); `type` ({ ext }) is what the decoded bytes look like, if known.
 *   photo.png.b64 -> photo.png    image.txt (a PNG) -> image.png    x.b64 -> x.bin
 */
export function decodedName(fileName, exts, type) {
  const ext = type?.ext ? `.${type.ext}` : '.bin';
  const m = new RegExp(`^(.+?)\\.(${exts.join('|')})$`, 'i').exec(fileName);
  if (m) return /\.[^./]+$/.test(m[1]) ? m[1] : m[1] + ext;
  const base = fileName.replace(/\.[^./]+$/, '') || fileName;
  const name = base + ext;
  return name === fileName ? name + '.out' : name;
}
