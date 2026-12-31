// One sound file, ready to work on: its header (lib/audio.js), its samples
// whoever has to decode them, the levels of its channels, and files made from
// it. Each is worked out once, when it's first asked for. Used by the `audio`
// op and the viewer.
import { streamToBlob } from './streams.js';
import { decodeAudio } from './decode-audio.js';

export async function openSound(file) {
  const [{ audioInfo, audioPlan, channelNames }, { offload }] = await Promise.all([import('../lib/audio.js'), import('../lib/offload.js')]);
  const info = await audioInfo(file);
  let source = null, levels = null;

  /** { blob, src }: where lib/pcm.js reads the samples. Corrects `info` where the decoder knows better (HE-AAC's rate, mono said to be stereo). */
  const samples = () => (source ??= (async () => {
    if (info.src) return { blob: file, src: { ...info.src, bits: info.bits } };
    const d = await decodeAudio(file, info);
    Object.assign(info, { channels: d.channels, rate: d.rate, frames: d.src.frames, seconds: d.src.frames / d.rate, about: false });
    return d;
  })());

  /** What's in each channel: lib/pcm.js audioLevels, with `names`. */
  const listen = () => (levels ??= (async () => {
    const { blob, src } = await samples();
    const found = JSON.parse(await (await streamToBlob(offload('levels', blob, src))).text());
    return { ...found, names: channelNames(info) };
  })());

  return {
    info,
    samples,
    listen,
    /** The files `options` ask for: { plan, files: [{ suffix, stream }] }. onBytes counts up to `file.size` over them all. */
    async make(options, onBytes = () => {}) {
      const { blob, src } = await samples();
      const plan = audioPlan(info, options, options.keep === 'active' ? await listen() : null);
      const share = file.size / (blob.size * plan.files.length || 1);
      return {
        plan,
        files: plan.files.map((f) => ({
          suffix: f.suffix,
          stream: offload('audio', blob, { src, from: info.rate, to: plan.out.id, rate: plan.rate, bits: plan.bits, float: plan.float,
            dither: plan.dither, bitrate: plan.bitrate, tags: options.tags === false ? {} : info.tags, channels: f.channels, mix: f.mix, mask: f.mask },
          { onBytes: (n) => onBytes(n * share) }),
        })),
      };
    },
    /** A plain 16-bit WAV, for a browser that can't play the file itself: more than two channels are merged to one. */
    async playable() {
      await samples();
      const { files: [f] } = await this.make({ to: 'wav', bits: '16', channels: info.channels > 2 ? 'mono' : 'keep', rate: info.rate > 96000 ? '48000' : 'same', tags: false });
      return streamToBlob(f.stream, 'audio/wav');
    },
  };
}
