// Op: compress one file to .zz (zlib) with the browser's native encoder.
import { transformOp } from '../../core/transform.js';
import { zlib } from '../../lib/zlib.js';

export const mount = transformOp({
  verb: 'Compress',
  outName: (file) => `${file.name}.zz`,
  transform: ({ stream }) => zlib(stream()),
  save: { description: 'zlib file', mime: 'application/zlib', ext: '.zz' },
});
