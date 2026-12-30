// Op: decompress a .lzo file made by lzop. The block headers give the size
// without decompressing; the first bytes are decompressed to name the output
// from what it looks like.
import { fmtBytes } from '../../core/ui.js';
import { transformOp } from '../../core/transform.js';
import { readStart } from '../../core/streams.js';
import { unlzop, lzopInfo, unlzopName } from '../../lib/lzop.js';
import { sniffType } from '../../lib/magic.js';
import { offload } from '../../lib/offload.js';

async function inspect(file) {
  const i = await lzopInfo(file);
  const [first] = i.parts;
  const parts = [`lzop, ${first.method}`];
  if (i.parts.length > 1) parts.push(`${i.parts.length} files, joined into one`);
  else {
    if (first.name) parts.push(`name ${first.name}`);
    if (first.mtime && !isNaN(first.mtime)) parts.push(first.mtime.toISOString().slice(0, 19).replace('T', ' '));
  }
  parts.push(i.checksum ? 'checksum' : 'no checksum');
  // Decompressing the start rejects a broken file before anything is saved.
  const { bytes } = await readStart(unlzop(file), 512);
  const type = sniffType(bytes);
  if (type) parts.push(`looks like ${type.ext.toUpperCase()}`);
  parts.push(`${fmtBytes(i.size)} uncompressed`);
  if (i.trailing) parts.push(`${fmtBytes(i.trailing)} after the end, ignored`);
  return { type, size: i.size, text: parts.join(', ') };
}

export const mount = transformOp({
  verb: 'Decompress',
  inspect,
  outName: (file, info) => unlzopName(file.name, info.type),
  // In a worker (lib/offload.js), so a big file doesn't freeze the page.
  transform: ({ file, onBytes }) => offload('unlzop', file, null, { onBytes }),
});
