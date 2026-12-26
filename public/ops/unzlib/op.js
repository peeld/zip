// Op: decompress zlib data (.zz, a git loose object). The 2-byte header is read
// when the file arrives, and the start decompressed, to name the output and
// say what's inside.
import { fmtBytes } from '../../core/ui.js';
import { transformOp } from '../../core/transform.js';
import { readStart } from '../../core/streams.js';
import { unzlib, zlibInfo, gitObject } from '../../lib/zlib.js';
import { sniffType, decodedName } from '../../lib/magic.js';

async function inspect(file) {
  const info = zlibInfo(new Uint8Array(await file.slice(0, 2).arrayBuffer()));
  const { bytes, done } = await readStart(unzlib(file), 512);
  const git = gitObject(bytes);
  const type = git ? null : sniffType(bytes);
  const parts = [`zlib, ${fmtBytes(info.window)} window, level ${info.level}`];
  if (git) parts.push(`a git ${git.type} object (${fmtBytes(git.size)})`);
  if (type) parts.push(`looks like ${type.ext.toUpperCase()}`);
  if (done) parts.push(`${fmtBytes(bytes.length)} uncompressed`);
  return { type, text: parts.join(', ') };
}

export const mount = transformOp({
  verb: 'Decompress',
  inspect,
  outName: (file, info) => decodedName(file.name, ['zz', 'zlib'], info.type),
  transform: ({ file, onBytes }) => unzlib(file, { onBytes }),
});
