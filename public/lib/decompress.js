// Which compression wraps an archive, and a stream of the data inside it.
// Shared by the tar and cpio readers (.tar.gz, .tar.xz, .cpio.zst, …). No DOM.
// gzip is native (lib/gzip.js); the xz, zstd, bzip2, lz4, lzip, lzop, compress and pbzx decoders (lib/xz.js,
// lib/zstd.js, lib/bzip2.js, lib/lz4.js, lib/lzip.js, lib/lzop.js, lib/compress.js, lib/pbzx.js) are only downloaded when such a file is opened,
// and run in a Web Worker (lib/offload.js).

import { isGzip, gunzip } from './gzip.js';
import { offload } from './offload.js';

const XZ = [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00];
const ZSTD = [0x28, 0xb5, 0x2f, 0xfd];
const LZOP = [0x89, 0x4c, 0x5a, 0x4f, 0x00, 0x0d];

/** 'gzip', 'xz', 'zstd', 'bzip2', 'lz4', 'lzip', 'lzop', 'compress' (.Z), 'pbzx' (a macOS .pkg's Payload) or null, from the first bytes of a Blob. */
export async function compression(blob) {
  const b = new Uint8Array(await blob.slice(0, 6).arrayBuffer());
  if (isGzip(b)) return 'gzip';
  if (b.length === 6 && XZ.every((x, i) => b[i] === x)) return 'xz';
  // A zstd frame, or a skippable frame first (pzstd writes one).
  if (b.length >= 4 && (ZSTD.every((x, i) => b[i] === x)
    || ((b[0] & 0xf0) === 0x50 && b[1] === 0x2a && b[2] === 0x4d && b[3] === 0x18))) return 'zstd';
  // "BZh" and the block size digit.
  if (b.length >= 4 && b[0] === 0x42 && b[1] === 0x5a && b[2] === 0x68 && b[3] >= 0x31 && b[3] <= 0x39) return 'bzip2';
  // An lz4 frame, or the legacy format (lz4 -l: a kernel's initramfs).
  if (b.length >= 4 && (b[0] === 0x04 && b[1] === 0x22 && b[2] === 0x4d && b[3] === 0x18
    || b[0] === 0x02 && b[1] === 0x21 && b[2] === 0x4c && b[3] === 0x18)) return 'lz4';
  // "LZIP", version 1.
  if (b.length >= 5 && b[0] === 0x4c && b[1] === 0x5a && b[2] === 0x49 && b[3] === 0x50 && b[4] === 1) return 'lzip';
  // lzop: the first 6 bytes of its 9-byte magic number.
  if (b.length === 6 && LZOP.every((x, i) => b[i] === x)) return 'lzop';
  if (b.length >= 4 && b[0] === 0x70 && b[1] === 0x62 && b[2] === 0x7a && b[3] === 0x78) return 'pbzx';
  // Unix compress, with codes of 9 to 16 bits.
  if (b.length >= 3 && b[0] === 0x1f && b[1] === 0x9d && (b[2] & 0x1f) >= 9 && (b[2] & 0x1f) <= 16) return 'compress';
  return null;
}

/** The decompressed bytes of a Blob compressed with `kind` (from compression(); also 'lzma', a legacy .lzma, which unxz reads). */
export function decompress(blob, kind) {
  if (kind === 'gzip') return gunzip(blob);
  if (kind === 'xz' || kind === 'lzma') return offload('unxz', blob);
  if (kind === 'zstd') return offload('unzstd', blob);
  if (kind === 'bzip2') return offload('bunzip2', blob);
  if (kind === 'lz4') return offload('unlz4', blob);
  if (kind === 'lzip') return offload('unlzip', blob);
  if (kind === 'lzop') return offload('unlzop', blob);
  if (kind === 'compress') return offload('uncompress', blob);
  if (kind === 'pbzx') return offload('unpbzx', blob);
  throw new Error(`unknown compression: ${kind}`);
}
