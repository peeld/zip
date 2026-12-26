// Op: decompress a .lz4 file (the frame format, or the legacy one `lz4 -l`
// and the Linux kernel use). The frame headers may give the size without
// decompressing; the first bytes are decompressed to name the output from
// what it looks like.
import { fmtBytes } from '../../core/ui.js';
import { transformOp } from '../../core/transform.js';
import { readStart } from '../../core/streams.js';
import { unlz4, lz4Info, unlz4Name } from '../../lib/lz4.js';
import { sniffType } from '../../lib/magic.js';
import { offload } from '../../lib/offload.js';

async function inspect(file) {
  const i = await lz4Info(file);
  const parts = [i.legacy ? 'lz4 (legacy format)' : 'lz4'];
  if (i.frames > 1) parts.push(`${i.frames} frames`);
  if (!i.legacy) parts.push(i.checksum ? 'checksum' : 'no checksum');
  // Decompressing the start rejects a broken or unsupported file before anything is saved.
  const { bytes } = await readStart(unlz4(file), 512);
  const type = sniffType(bytes);
  if (type) parts.push(`looks like ${type.ext.toUpperCase()}`);
  parts.push(i.size == null ? 'size not stored' : `${fmtBytes(i.size)} uncompressed`);
  return { type, size: i.size, text: parts.join(', ') };
}

export const mount = transformOp({
  verb: 'Decompress',
  inspect,
  outName: (file, info) => unlz4Name(file.name, info.type),
  // In a worker (lib/offload.js), so a big file doesn't freeze the page.
  transform: ({ file, onBytes }) => offload('unlz4', file, null, { onBytes }),
});
