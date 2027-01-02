// The decode (and image conversion) jobs lib/offload.js can run in a Web Worker (or on the page when
// a worker can't start). Shared by both sides, so a worker only ever runs one
// of these: it never takes a module URL or code from a message. No DOM.
//
// Each task is (blob, args, onBytes) => Promise<ReadableStream>. `blob` and
// `args` must survive structured cloning (Blobs, plain objects, typed arrays).

export const TASKS = {
  /** A .xz or legacy .lzma file. */
  unxz: async (blob, _, onBytes) => (await import('./xz.js')).unxz(blob, { onBytes }),
  /** A .zst file. */
  unzstd: async (blob, _, onBytes) => (await import('./zstd.js')).unzstd(blob, { onBytes }),
  /** A .bz2 file. */
  bunzip2: async (blob, _, onBytes) => (await import('./bzip2.js')).bunzip2(blob, { onBytes }),
  /** A .lz4 file. */
  unlz4: async (blob, _, onBytes) => (await import('./lz4.js')).unlz4(blob, { onBytes }),
  /** A .Z (Unix compress) file. */
  uncompress: async (blob, _, onBytes) => (await import('./compress.js')).uncompress(blob, { onBytes }),
  /** A .lzo (lzop) file. */
  unlzop: async (blob, _, onBytes) => (await import('./lzop.js')).unlzop(blob, { onBytes }),
  /** pbzx data (the cpio in a macOS .pkg or .xip). */
  unpbzx: async (blob, _, onBytes) => (await import('./pbzx.js')).unpbzx(blob, { onBytes }),
  /** A .lz (lzip) file. */
  unlzip: async (blob, _, onBytes) => (await import('./lzip.js')).unlzip(blob, { onBytes }),
  /** A file compressed to .lz4; args { level, legacy } for lib/lz4.js lz4. */
  lz4: async (blob, args, onBytes) => (await import('./lz4.js')).lz4(blob, { ...args, onBytes }),
  /** A zip entry's compressed bytes; args { method, size, name } from the entry. */
  zip: async (blob, entry) => (await import('./zip.js')).decodeEntryData(blob, entry),
  /** A new zip entry's data, encrypted; args { key, macKey } from lib/zipcrypt.js newAesKeys. */
  zipseal: async (blob, { key, macKey }) => blob.stream().pipeThrough((await import('./zipcrypt.js')).aesSealStream(key, macKey)),
  /** One file in a squashfs image; `blob` is the image, args the entry's `data` from readSquashfs. */
  squashfs: async (blob, data) => (await import('./squashfs.js')).squashfsFile(blob, data),
  /** One file in a xar archive; `blob` is the archive, args the entry's `data` from readXar. */
  xar: async (blob, data) => (await import('./xar.js')).xarFile(blob, data),
  /** One cab folder's whole output; `blob` is the .cab, args the folder from readCab. */
  cab: async (blob, folder) => (await import('./cab.js')).cabFolder(blob, folder),
  /** One file in an LHA archive; `blob` is its packed bytes, args the entry's `data` from readLha. */
  lha: async (blob, data) => (await import('./lha.js')).lhaData(blob, data),
  /** Files in a RAR archive, one after another; `blob` is the archive, args { version, files, from, window } for lib/rar.js rarData. */
  rar: async (blob, job) => (await import('./rar.js')).rarData(blob, job),
  /** One 7z folder's whole output; `blob` is the .7z, args the folder from read7z. */
  '7z': async (blob, folder) => (await import('./7z.js')).folderStream(blob, folder),
  /**
   * An image converted to another format; args { type, quality, crop, … } for lib/image.js convertImage, and
   * `frame` (from 1, or 'last'): that frame of an animated GIF / APNG / WebP, combined, or that
   * page of a TIFF / image of an ICO / layer of an ORA or PSD (lib/frames.js);
   * or `animate` ({ speed, loop, frames }): every frame, as an animation (lib/animate.js).
   */
  image: async (blob, { frame, ...args } = {}, onBytes) => {
    if (args.animate) return (await (await import('./animate.js')).convertAnimation(blob, args, onBytes)).stream();
    const src = frame ? await (await import('./frames.js')).framePng(blob, frame) : blob;
    const out = await (await import('./image.js')).convertImage(src, args);
    onBytes(blob.size); // decoding has no progress to report: all at once
    return out.stream();
  },
  /** Images as one animation; args { files, canvas, type, delay, loop, … } for lib/animate.js animateImages (`blob`: all of them, for progress). */
  animate: async (blob, { files, ...args }, onBytes) => (await (await import('./animate.js')).animateImages(files, args, onBytes)).stream(),
  /** One page of a contact sheet; args { what: { files, picked, labels }, how: { plan, page, … } } for lib/sheet.js drawSheet. Progress is in tiles; `blob` isn't used. */
  sheet: async (blob, { what, how }, onTile) => (await (await import('./sheet.js')).drawSheet(what, how, onTile)).stream(),
  /** Images as a PDF; args { pages, plan, quality } for lib/pdf.js writePdf. Progress is in pages; `blob` isn't used. */
  pdf: async (blob, { pages, ...how }, onPage) => (await (await import('./pdf.js')).writePdf(pages, how, onPage)).stream(),
  /** PDFs made of the pages of others; args { files, parts, turn } for lib/pdfpages.js writePages. Progress is in pages; `blob` isn't used. */
  pdfpages: async (blob, args, onPage) => (await (await import('./pdfpages.js')).writePages(args, onPage)).stream(),
  /** An image in a PDF, as a file; `blob` is the PDF, args the entry's `job` from lib/pdfimages.js listPdfImages. */
  pdfimage: async (blob, job) => (await (await import('./pdfimages.js')).pdfImage(blob, job)).stream(),
  /** Sound written as WAV, AIFF, FLAC or MP3; args the job for lib/pcm.js convertAudio. */
  audio: async (blob, job, onBytes) => (await (await import('./pcm.js')).convertAudio(blob, job, onBytes)).stream(),
  /** How loud each channel is, as JSON; args the `src` from lib/audio.js audioInfo. */
  levels: async (blob, src, onBytes) => new Blob([JSON.stringify(await (await import('./pcm.js')).audioLevels(blob, src, onBytes))]).stream(),
  /** A small PNG of an image, for a contact sheet tile; args { size, maxPixels } for lib/image.js thumbnail. */
  thumb: async (blob, args, onBytes) => {
    const out = await (await import('./image.js')).thumbnail(blob, args || {});
    onBytes(blob.size);
    return out.stream();
  },
};
