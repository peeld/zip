// Op: decompress a .lz (lzip) file. The member trailers give the size
// without decompressing; the first bytes are decompressed to name the output
// from what it looks like.
import { fmtBytes } from '../../core/ui.js';
import { transformOp } from '../../core/transform.js';
import { readStart } from '../../core/streams.js';
import { unlzip, lzipInfo, unlzipName } from '../../lib/lzip.js';
import { sniffType } from '../../lib/magic.js';
import { offload } from '../../lib/offload.js';

async function inspect(file) {
  const i = await lzipInfo(file);
  const parts = [`lzip, ${fmtBytes(i.dictSize)} dictionary`];
  if (i.members > 1) parts.push(`${i.members} members`);
  // Decompressing the start rejects a broken or unsupported file before anything is saved.
  const { bytes } = await readStart(unlzip(file), 512);
  const type = sniffType(bytes);
  if (type) parts.push(`looks like ${type.ext.toUpperCase()}`);
  parts.push(i.size == null ? 'size unknown (data after the last member)' : `${fmtBytes(i.size)} uncompressed`);
  return { type, size: i.size, text: parts.join(', ') };
}

export const mount = transformOp({
  verb: 'Decompress',
  inspect,
  outName: (file, info) => unlzipName(file.name, info.type),
  // In a worker (lib/offload.js), so a big file doesn't freeze the page.
  transform: ({ file, onBytes }) => offload('unlzip', file, null, { onBytes }),
});
