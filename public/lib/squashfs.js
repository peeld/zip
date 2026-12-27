// squashfs filesystem images (version 4: snaps, AppImages' payload, router
// firmware, live CD root filesystems), decode only. No DOM.
//
// Layout (all little-endian): a 96-byte superblock; compressor options
// (ignored: every compressor's stream says what it needs); the file data
// (blocks of block_size, then fragment blocks holding the tails of files);
// then the inode table and the directory table, both made of metadata
// blocks (a 2-byte header: bit 15 = stored, low 15 bits = the size on disk;
// up to 8 KB each when unpacked); then the lookup tables: fragments,
// export, ids, xattrs. An inode reference is (metadata block start from the
// table's start) << 16 | (offset inside the unpacked block).
//
// Blocks are compressed with the image's one compressor: gzip (zlib
// streams, native), xz (whole .xz streams, lib/xz.js), lzma (legacy .lzma,
// lib/lzma.js), lz4 (raw blocks, lib/lz4.js), zstd (frames, lib/zstd.js) or
// lzo (lib/lzo.js). A data block's size word has bit 24 set when it's stored;
// size 0 is a hole (zeros). Read with Blob.slice, so listing only reads the
// metadata. Not read: xattrs, uid / gid names, squashfs 1-3 (big-endian or
// before 2009).

import { blobReader, toStream } from './source.js';

const SB_SIZE = 96;
const META = 8192;
const MAGIC = 0x73717368; // "hsqs"
const NONE = 0xffffffff;
const MAX_ENTRIES = 2_000_000;
const MAX_DEPTH = 256;
const COMPRESSORS = { 1: 'gzip', 2: 'lzma', 3: 'lzo', 4: 'xz', 5: 'lz4', 6: 'zstd' };
const SPECIAL = { 4: 'block device', 5: 'char device', 6: 'fifo', 7: 'socket' };

const cutOff = () => new Error('squashfs image is cut off');
const corrupt = (what) => new Error(`corrupt squashfs image: ${what}`);
const le16 = (b, p) => b[p] | (b[p + 1] << 8);
const le32 = (b, p) => (b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24)) >>> 0;
const le64 = (b, p) => le32(b, p + 4) * 2 ** 32 + le32(b, p);
const utf8 = new TextDecoder();

/**
 * Where the squashfs image starts in a type 2 AppImage (an ELF with "AI" 2 at
 * byte 8, the image right after the ELF's section headers, as the AppImage
 * runtime's --appimage-offset finds it), or 0 if the file isn't one.
 */
export async function appImageOffset(blob) {
  const b = await bytes(blob, 0, Math.min(blob.size, 64));
  if (!isAppImage(b)) return 0;
  const wide = b[4] === 2;
  const at = wide ? le64(b, 40) + le16(b, 58) * le16(b, 60) : le32(b, 32) + le16(b, 46) * le16(b, 48);
  if (at + 4 > blob.size || !isSquashfs(await bytes(blob, at, at + 4))) throw new Error('an AppImage, but no squashfs image after its program');
  return at;
}

/** Does this start a type 2 AppImage (a little-endian ELF, "AI" 2 at byte 8)? */
export const isAppImage = (b) => b.length >= 64 && b[0] === 0x7f && b[1] === 0x45 && b[2] === 0x4c && b[3] === 0x46 && b[5] === 1
  && b[8] === 0x41 && b[9] === 0x49 && b[10] === 2;

/** Do these bytes start a squashfs image (any version: readSquashfs says which it can read)? */
export const isSquashfs = (b) => b.length >= 4 && (le32(b, 0) === MAGIC || le32(b, 0) === 0x68737173);

async function bytes(blob, start, end) {
  if (end > blob.size) throw cutOff();
  return new Uint8Array(await blob.slice(start, end).arrayBuffer());
}

async function collect(stream) {
  const parts = [];
  let n = 0;
  const reader = stream.getReader();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    parts.push(value);
    n += value.length;
  }
  const out = new Uint8Array(n);
  let p = 0;
  for (const c of parts) { out.set(c, p); p += c.length; }
  return out;
}

/** Unpack one compressed block (metadata or data) of at most `max` bytes. */
export async function unpackBlock(compressor, src, max) {
  let out;
  switch (compressor) {
    case 'gzip':
      out = await collect(new Blob([src]).stream().pipeThrough(new DecompressionStream('deflate')));
      break;
    case 'xz':
      out = await collect((await import('./xz.js')).unxz(new Blob([src])));
      break;
    case 'lzma': {
      const { lzmaAlone } = await import('./lzma.js');
      const parts = [];
      for await (const c of lzmaAlone(blobReader(new Blob([src]), cutOff), { cutOff })) parts.push(c);
      out = await collect(new Blob(parts).stream());
      break;
    }
    case 'zstd':
      out = await collect((await import('./zstd.js')).unzstd(new Blob([src])));
      break;
    case 'lz4':
      out = (await import('./lz4.js')).unlz4Block(src, max);
      break;
    case 'lzo':
      out = (await import('./lzo.js')).lzo1xDecode(src, max);
      break;
    default:
      throw new Error(`unknown squashfs compressor: ${compressor}`);
  }
  if (out.length > max) throw corrupt('a block unpacks too big');
  return out;
}

/**
 * Metadata blocks, read and unpacked on demand (cached by their position).
 * cursor(start, offset) reads on from offset bytes into the block at start,
 * across block boundaries.
 */
function metadata(blob, compressor) {
  const cache = new Map(); // position -> Promise<{ data, next }>
  const block = (at) => {
    if (!cache.has(at)) {
      cache.set(at, (async () => {
        const h = await bytes(blob, at, at + 2);
        const word = le16(h, 0);
        const size = word & 0x7fff;
        if (!size) throw corrupt('empty metadata block');
        const raw = await bytes(blob, at + 2, at + 2 + size);
        const data = word & 0x8000 ? raw : await unpackBlock(compressor, raw, META);
        return { data, next: at + 2 + size };
      })());
    }
    return cache.get(at);
  };
  return {
    cursor(start, offset) {
      let at = start, off = offset;
      return {
        async take(n) {
          const out = new Uint8Array(n);
          let got = 0;
          while (got < n) {
            const { data, next } = await block(at);
            if (off > data.length) throw corrupt('reference past the end of a metadata block');
            const k = Math.min(n - got, data.length - off);
            out.set(data.subarray(off, off + k), got);
            got += k;
            off += k;
            if (off === data.length && got < n) { at = next; off = 0; }
          }
          return out;
        },
      };
    },
  };
}

/** The superblock: { inodes, blockSize, fragments, compressor, flags, root, bytesUsed, tables… }. Throws if it can't be read. */
function superblock(b, size) {
  if (b.length < SB_SIZE) throw cutOff();
  const magic = le32(b, 0);
  if (magic === 0x68737173) throw new Error('big-endian squashfs (version 3 or older, before 2009): not supported');
  if (magic !== MAGIC) throw new Error('not a squashfs image');
  const major = le16(b, 28), minor = le16(b, 30);
  if (major !== 4) throw new Error(`squashfs version ${major}.${minor}: only version 4 (2009 on) is supported`);
  const sb = {
    inodes: le32(b, 4),
    mtime: le32(b, 8),
    blockSize: le32(b, 12),
    fragments: le32(b, 16),
    compressor: COMPRESSORS[le16(b, 20)],
    blockLog: le16(b, 22),
    flags: le16(b, 24),
    ids: le16(b, 26),
    root: le64(b, 32),
    bytesUsed: le64(b, 40),
    idTable: le64(b, 48),
    xattrTable: le64(b, 56),
    inodeTable: le64(b, 64),
    dirTable: le64(b, 72),
    fragmentTable: le64(b, 80),
    exportTable: le64(b, 88),
  };
  if (!sb.compressor) throw new Error(`unknown squashfs compressor (id ${le16(b, 20)})`);
  if (sb.blockSize < 4096 || sb.blockSize > 1 << 20 || 2 ** sb.blockLog !== sb.blockSize) throw corrupt('block size');
  if (sb.bytesUsed > size) throw cutOff();
  if (sb.inodeTable >= sb.dirTable || sb.dirTable > sb.bytesUsed) throw corrupt('table positions');
  return sb;
}

/** The fragment table's entries, read as needed: index -> { start, word }. */
function fragmentTable(blob, sb, meta) {
  const blocks = new Map();
  let pointers = null;
  return async (i) => {
    if (i >= sb.fragments) throw corrupt('fragment index');
    if (!pointers) pointers = await bytes(blob, sb.fragmentTable, sb.fragmentTable + 8 * Math.ceil(sb.fragments / 512));
    const k = Math.floor(i / 512);
    if (!blocks.has(k)) blocks.set(k, meta.cursor(le64(pointers, 8 * k), 0).take(16 * Math.min(512, sb.fragments - 512 * k)));
    const e = await blocks.get(k);
    const p = 16 * (i % 512);
    return { start: le64(e, p), word: le32(e, p + 8) };
  };
}

/**
 * Read an inode at a reference: { type (1-7, ext types folded in), mode,
 * mtime, number, and per type: dir { start, offset, size }, file { start,
 * size, blocks (size words), frag (index or null), fragOffset }, symlink
 * { target }, special { device } }.
 */
async function readInode(meta, sb, ref) {
  const c = meta.cursor(sb.inodeTable + Math.floor(ref / 65536), ref % 65536);
  const h = await c.take(16);
  const raw = le16(h, 0);
  const inode = { type: raw > 7 ? raw - 7 : raw, mode: le16(h, 2), mtime: le32(h, 8), number: le32(h, 12) };
  if (raw < 1 || raw > 14) throw corrupt(`inode type ${raw}`);
  const fileBlocks = async (size, frag) => {
    const n = frag === NONE ? Math.ceil(size / sb.blockSize) : Math.floor(size / sb.blockSize);
    if (n > 2 ** 26) throw corrupt('file size');
    const b = n ? await c.take(4 * n) : new Uint8Array(0);
    return Array.from({ length: n }, (_, i) => le32(b, 4 * i));
  };
  if (raw === 1) {
    const d = await c.take(16);
    Object.assign(inode, { start: le32(d, 0), size: le16(d, 8), offset: le16(d, 10) });
  } else if (raw === 8) {
    const d = await c.take(24);
    Object.assign(inode, { size: le32(d, 4), start: le32(d, 8), offset: le16(d, 18) });
  } else if (raw === 2) {
    const d = await c.take(16);
    const frag = le32(d, 4), size = le32(d, 12);
    Object.assign(inode, { start: le32(d, 0), size, frag: frag === NONE ? null : frag, fragOffset: le32(d, 8), blocks: await fileBlocks(size, frag) });
  } else if (raw === 9) {
    const d = await c.take(40);
    const size = le64(d, 8), frag = le32(d, 28);
    Object.assign(inode, { start: le64(d, 0), size, frag: frag === NONE ? null : frag, fragOffset: le32(d, 32), blocks: await fileBlocks(size, frag) });
  } else if (raw === 3 || raw === 10) {
    const d = await c.take(8);
    const n = le32(d, 4);
    if (n > 65536) throw corrupt('symlink target length');
    inode.target = utf8.decode(await c.take(n));
  } else if (raw === 4 || raw === 5 || raw === 11 || raw === 12) {
    const d = await c.take(8);
    inode.device = le32(d, 4);
  }
  return inode;
}

/** The entries of a directory listing: [{ name, ref }]. `size` is the inode's (3 more than the listing). */
async function readDir(meta, sb, dir) {
  const out = [];
  let left = dir.size - 3;
  if (left <= 0) return out;
  const c = meta.cursor(sb.dirTable + dir.start, dir.offset);
  while (left > 0) {
    const h = await c.take(12);
    const count = le32(h, 0) + 1, start = le32(h, 4);
    if (count > 256) throw corrupt('directory header');
    left -= 12;
    for (let i = 0; i < count; i++) {
      const e = await c.take(8);
      const nameSize = le16(e, 6) + 1;
      const name = utf8.decode(await c.take(nameSize));
      left -= 8 + nameSize;
      if (!name || name === '.' || name === '..' || name.includes('/')) throw corrupt(`file name '${name}'`);
      out.push({ name, ref: start * 65536 + le16(e, 0) });
    }
  }
  if (left !== 0) throw corrupt('directory listing size');
  return out;
}

/**
 * List a squashfs image: { compressor, blockSize, mtime, entries, flags }.
 * Entries: { name (path), dir, size, mtime (Date), mode, link (symlink
 * target), special ('char device', …), data (files: what openSquashfsEntry
 * needs: { compressor, blockSize, start, size, blocks, frag }) }.
 * Throws if it isn't a version 4 image or its metadata is damaged.
 */
export async function readSquashfs(blob) {
  const sb = superblock(await bytes(blob, 0, Math.min(blob.size, SB_SIZE)), blob.size);
  const meta = metadata(blob, sb.compressor);
  const fragment = fragmentTable(blob, sb, meta);
  const entries = [];
  const seenDirs = new Set();
  async function walk(dirInode, prefix, depth) {
    if (depth > MAX_DEPTH) throw corrupt('folders nested too deep');
    if (seenDirs.has(dirInode.number)) throw corrupt('a folder inside itself');
    seenDirs.add(dirInode.number);
    for (const { name, ref } of await readDir(meta, sb, dirInode)) {
      if (entries.length >= MAX_ENTRIES) throw corrupt('too many files');
      const inode = await readInode(meta, sb, ref);
      const path = prefix + name;
      const entry = { name: path, dir: inode.type === 1, size: 0, mtime: new Date(inode.mtime * 1000), mode: inode.mode & 0o7777 };
      if (inode.type === 2) {
        entry.size = inode.size;
        const frag = inode.frag === null ? null : { ...(await fragment(inode.frag)), offset: inode.fragOffset };
        entry.data = { compressor: sb.compressor, blockSize: sb.blockSize, start: inode.start, size: inode.size, blocks: inode.blocks, frag };
      } else if (inode.type === 3) {
        entry.link = inode.target;
      } else if (SPECIAL[inode.type]) {
        entry.special = SPECIAL[inode.type];
      }
      entries.push(entry);
      if (inode.type === 1) await walk(inode, `${path}/`, depth + 1);
    }
  }
  const root = await readInode(meta, sb, sb.root);
  if (root.type !== 1) throw corrupt('the root is not a folder');
  await walk(root, '', 0);
  return { compressor: sb.compressor, blockSize: sb.blockSize, mtime: sb.mtime ? new Date(sb.mtime * 1000) : null, entries, flags: sb.flags };
}

/**
 * One file's data as a stream, from its entry's `data` (a plain object, so it
 * can go to a Web Worker). `cache` (optional, a Map) keeps the last fragment
 * block unpacked, for reading many small files in a row.
 */
export function squashfsFile(blob, data, cache = new Map()) {
  const { compressor, blockSize, blocks, frag } = data;
  async function* all() {
    let pos = data.start, left = data.size;
    for (const word of blocks) {
      const n = Math.min(left, blockSize);
      const size = word & 0xffffff;
      if (!size) {
        yield new Uint8Array(n); // a hole
      } else {
        const raw = await bytes(blob, pos, pos + size);
        const out = word & 0x1000000 ? raw : await unpackBlock(compressor, raw, blockSize);
        if (out.length !== n) throw corrupt('a data block has the wrong size');
        pos += size;
        yield out;
      }
      left -= n;
    }
    if (left > 0) {
      if (!frag) throw corrupt('file is longer than its blocks');
      let block = cache.get(frag.start);
      if (!block) {
        const size = frag.word & 0xffffff;
        const raw = await bytes(blob, frag.start, frag.start + size);
        block = frag.word & 0x1000000 ? raw : await unpackBlock(compressor, raw, blockSize);
        cache.clear();
        cache.set(frag.start, block);
      }
      if (frag.offset + left > block.length) throw corrupt('fragment');
      yield block.slice(frag.offset, frag.offset + left);
    }
  }
  return toStream(all());
}
