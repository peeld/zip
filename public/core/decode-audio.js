// Sound only the browser can decode (MP3, AAC, Ogg, …) turned into plain
// samples lib/pcm.js can read. On the page, not in lib/: workers have no
// OfflineAudioContext. The browser does the decoding off the main thread.
//
//   const { blob, src, channels, rate } = await decodeAudio(file, info);
//
// `blob` is each channel whole, one after another, as 32-bit floats: a Blob
// rather than arrays, so the browser may keep it on disk and a worker can read
// it without a copy.
import { fmtBytes } from './ui.js';

// The browser decodes a file whole, into memory: four bytes a sample. About 95
// minutes of CD-quality stereo.
export const MAX_DECODED = 2 ** 31;

const little = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

export async function decodeAudio(file, info) {
  const size = (info.seconds || 0) * info.rate * info.channels * 4;
  if (size > MAX_DECODED) {
    throw new Error(`too long: ${info.codec} is decoded whole by the browser, and this would take ${fmtBytes(size)} of memory (up to ${fmtBytes(MAX_DECODED)} works)`);
  }
  if (typeof OfflineAudioContext === 'undefined') throw new Error('this browser can\'t decode sound');
  let ctx;
  try {
    // decodeAudioData resamples to the context's rate: ask for the file's own.
    ctx = new OfflineAudioContext(1, 1, info.rate);
  } catch {
    ctx = new OfflineAudioContext(1, 1, 48000);
  }
  let buffer;
  try {
    buffer = await ctx.decodeAudioData(await file.arrayBuffer());
  } catch {
    throw new Error(`this browser can't decode it: the ${info.codec} sound is damaged, or it has no ${info.codec} decoder`);
  }
  const { numberOfChannels: channels, length: frames, sampleRate: rate } = buffer;
  const blob = new Blob(Array.from({ length: channels }, (_, c) => buffer.getChannelData(c)));
  return { blob, channels, rate, src: { kind: 'pcm', offset: 0, width: 4, little, float: true, planar: true, channels, frames } };
}
