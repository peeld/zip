// Op: compress one file to .lz4. Registry options: the level (-1 … -12) and
// -l for the legacy format the Linux kernel reads. In a worker: our encoder
// is JS, so a big file would freeze the page.
import { transformOp } from '../../core/transform.js';
import { offload } from '../../lib/offload.js';

export const mount = transformOp({
  verb: 'Compress',
  outName: (file) => `${file.name}.lz4`,
  transform: ({ file, options, onBytes }) =>
    offload('lz4', file, { level: options.level ?? 1, legacy: !!options.legacy }, { onBytes }),
  save: { description: 'LZ4 file', mime: 'application/x-lz4', ext: '.lz4' },
});
