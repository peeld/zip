// Op: open a squashfs image (.sqfs, a .snap, the filesystem inside an
// AppImage), list its files, view, save one or extract everything
// (lib/squashfs.js). Saving one file decodes it in a Web Worker; "Extract
// all" goes through the files in order on the page, keeping the last
// fragment block, so small files sharing one aren't unpacked again each.
import { archiveOp } from '../../core/archive.js';
import { readSquashfs, squashfsFile, appImageOffset } from '../../lib/squashfs.js';
import { offload } from '../../lib/offload.js';

const BIG_TYPES = { gzip: 'gzip', xz: 'xz', lzma: 'lzma', lzo: 'LZO', lz4: 'LZ4', zstd: 'zstd' };

export const mount = archiveOp({
  noun: 'squashfs image',
  sizeLabel: 'in all',
  async open(file) {
    const at = await appImageOffset(file);
    const image = at ? file.slice(at) : file;
    const fs = await readSquashfs(image);
    const note = [
      at && `an AppImage: the image starts at byte ${at}`,
      `${BIG_TYPES[fs.compressor]}-compressed, ${fs.blockSize / 1024} KB blocks`,
      fs.mtime && `made ${fs.mtime.toISOString().slice(0, 10)}`,
    ].filter(Boolean).join(', ');
    return {
      entries: fs.entries,
      open: (entry) => offload('squashfs', image, entry.data, { size: entry.size }),
      async *each() {
        const cache = new Map();
        for (const entry of fs.entries) yield { entry, stream: entry.data ? squashfsFile(image, entry.data, cache) : null };
      },
      note,
    };
  },
});
