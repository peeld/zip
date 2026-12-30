// Op: decompress a .Z (Unix compress) file. The format stores neither the size
// nor a checksum; the start is decompressed to name the output from what it
// looks like.
import { transformOp } from '../../core/transform.js';
import { readStart } from '../../core/streams.js';
import { uncompress, uncompressName, compressBits } from '../../lib/compress.js';
import { sniffType } from '../../lib/magic.js';
import { offload } from '../../lib/offload.js';

async function inspect(file) {
  // Decompressing the start rejects a broken or unsupported file before anything is saved.
  const { bytes } = await readStart(uncompress(file), 512);
  const parts = [`Unix compress, codes up to ${compressBits(new Uint8Array(await file.slice(0, 3).arrayBuffer()))} bits`];
  const type = sniffType(bytes);
  if (type) parts.push(`looks like ${type.ext.toUpperCase()}`);
  parts.push('size not stored', "no checksum (damage can't always be noticed)");
  return { type, size: null, text: parts.join(', ') };
}

export const mount = transformOp({
  verb: 'Decompress',
  inspect,
  outName: (file, info) => uncompressName(file.name, info.type),
  // In a worker (lib/offload.js), so a big file doesn't freeze the page.
  transform: ({ file, onBytes }) => offload('uncompress', file, null, { onBytes }),
});
