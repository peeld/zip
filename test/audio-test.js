// Browser side of the sound tests (test/run_tests.py): lib/audio.js, lib/pcm.js, lib/flac.js, lib/mp3.js,
// the `audio` op and the player. On a page of its own, so it runs alongside zip-test.js.
import { audioInfo, audioPlan, audioText, keptChannels, tagsText } from '../public/lib/audio.js';
import { audioLevels, convertAudio } from '../public/lib/pcm.js';
import { describeFile } from '../public/lib/fileinfo.js';
import { sniffFile } from '../public/lib/magic.js';
import { pickOp, openerFor } from '../public/core/files.js';
import { viewer } from '../public/core/viewer.js';
import { streamToBlob } from '../public/core/streams.js';
import { openSound } from '../public/core/sound.js';
import { offloadStats, setOffloadThreshold } from '../public/lib/offload.js';
import { OPS } from '../public/ops/registry.js';
import { mount } from '../public/ops/audio/op.js';

const log = [];
let failed = 0;
function check(ok, message) {
  if (!ok) failed++;
  log.push(`${ok ? 'PASS' : 'FAIL'} ${message}`);
}
const post = (path, body) => fetch(path, { method: 'POST', body });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (test, ms = 10000) => { for (let t = 0; t < ms && !test(); t += 50) await sleep(50); return test(); };
const get = async (path, name = path.split('/').pop()) => new File([await (await fetch(path)).blob()], name);
const ref = (name) => get(`/test/audio/${name}`);
const made = (name) => get(`/fixtures/audio/${name}`);
const message = async (f) => { try { await f(); return ''; } catch (e) { return e.message; } };
const decode = async (blob, rate) => new OfflineAudioContext(1, 1, rate).decodeAudioData(await blob.arrayBuffer());
const convert = async (file, options) => {
  const s = await openSound(file);
  const { plan, files } = await s.make(options);
  return { plan, blobs: await Promise.all(files.map(async (f) => streamToBlob(f.stream))) };
};
const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
const TAGGED = 'Title: Tést · Artist: Someone · Album: Alb · Date: 2024 · Genre: Jazz · Track: 3';

async function headers() {
  const want = {
    'ref.flac': 'FLAC, stereo, 44100 Hz, 16-bit, 0.50 s', 'ref24.flac': 'FLAC, stereo, 48000 Hz, 24-bit, 0.20 s', 'six.flac': 'FLAC, 6 channels, 48000 Hz, 16-bit, 0.20 s',
    'ref.mp3': 'MP3, stereo, 44100 Hz, 0.5', 'ref.m4a': 'MP4 / M4A (AAC), stereo, 44100 Hz, 0.5', 'ref.aac': 'AAC, stereo, 44100 Hz, about 0.5',
    'ref.ogg': 'Ogg (Vorbis), stereo, 44100 Hz, 0.50 s', 'ref.opus': 'Ogg (Opus), stereo, 48000 Hz, 0.5', 'ulaw.wav': 'WAVE (µ-law), mono, 8000 Hz, 8-bit, 0.50 s', 'alaw.wav': 'WAVE (A-law), mono, 8000 Hz, 8-bit, 0.50 s',
  };
  for (const [name, text] of Object.entries(want)) {
    const info = await audioInfo(await ref(name));
    check(audioText(info).startsWith(text), `audioInfo ${name}: ${audioText(info)}`);
    if (/^ref\.(flac|mp3|m4a|ogg|opus)$/.test(name)) check(tagsText(info) === TAGGED, `audioInfo ${name}: tags (${tagsText(info)})`);
  }
  for (const [name, text] of Object.entries({ 'quad.wav': 'WAVE (PCM), 4 channels, 44100 Hz, 16-bit, 1.00 s', 's24.aiff': 'AIFF (PCM), stereo, 44100 Hz, 24-bit, 0.50 s',
    'loud.wav': 'WAVE (float), mono, 48000 Hz, 32-bit, 0.50 s', 'rf64.wav': 'WAVE (PCM), mono, 8000 Hz, 16-bit, 0.50 s', 'pipe.wav': 'WAVE (PCM), mono, 8000 Hz, 16-bit, 0.50 s', 'u8.au': 'Sun / NeXT .au (PCM), mono, 8000 Hz, 8-bit, 0.50 s' })) {
    const info = await audioInfo(await made(name));
    check(audioText(info).startsWith(text), `audioInfo ${name}: ${audioText(info)}`);
  }
  const short = await audioInfo(await made('short.wav'));
  check(short.notes.join() === 'cut short: the end is missing' && short.frames === 1000, `audioInfo short.wav: what's there is read (${short.notes}, ${short.frames})`);
  check((await message(async () => audioInfo(await made('video.mp4')))) === 'an MP4 with no sound track', 'audioInfo: an MP4 with no sound says so');
  check((await message(async () => audioInfo(new File(['hello, not sound'], 'x.mp3')))).startsWith('not an audio file'), 'audioInfo: text called .mp3 is refused');
  check(await sniffFile(await made('s24.aiff')) === 'aiff' && await sniffFile(await made('u8.au')) === 'au', 'sniffFile: aiff and au');
  const noTag = await describeFile(await ref('ref.aac'));
  check(noTag.text.startsWith('AAC, stereo'), `describeFile: AAC with no tag, by its frames (${noTag.text})`);
}

async function samples() {
  // Decoded here, checked against ffmpeg's MD5s by run_tests.py.
  for (const name of ['ref.flac', 'ref24.flac', 'six.flac', 'ulaw.wav', 'alaw.wav']) {
    const { plan, blobs: [wav] } = await convert(await ref(name), { to: 'wav' });
    check(plan.lossless, `${name} to WAV is lossless (${plan.text})`);
    await post(`/upload/audio-${name}.wav`, wav);
  }
  // Our FLAC, read by the browser's decoder and by ours.
  for (const [name, get1] of [['ref.flac', ref], ['ref24.flac', ref], ['quad.wav', made], ['noise.wav', made]]) {
    const file = await get1(name);
    const info = await audioInfo(file);
    const { blobs: [wav] } = await convert(file, { to: 'wav' });
    const { blobs: [flac] } = await convert(file, { to: 'flac' });
    const [a, b] = [await decode(wav, info.rate), await decode(flac, info.rate)];
    let off = 0;
    for (let c = 0; c < a.numberOfChannels; c++) {
      const [x, y] = [a.getChannelData(c), b.getChannelData(c)];
      // Firefox scales a 16-bit WAV's positive samples by 32767 and its negative ones by 32768, but a FLAC's
      // all by 32768: compare the whole numbers they came from.
      const whole = info.bits === 24 ? (v) => Math.round(v * 2 ** 23) : (v) => Math.round(v * 32768);
      const wavWhole = info.bits === 16 ? (v) => Math.round(v * (v > 0 ? 32767 : 32768)) : whole;
      for (let i = 0; i < x.length; i++) off = Math.max(off, Math.abs(wavWhole(x[i]) - whole(y[i])));
    }
    const equal = a.length === b.length && off === 0;
    check(equal && a.length === info.frames, `${name}: the browser reads our FLAC as the same samples as our WAV (${a.length} × ${a.numberOfChannels}, ${flac.size} of ${wav.size} bytes, off by ${off})`);
    const { blobs: [again] } = await convert(new File([flac], 'x.flac'), { to: 'wav' });
    const [x, y] = [new Uint8Array(await wav.arrayBuffer()), new Uint8Array(await again.arrayBuffer())];
    check(same(x.subarray(-1000), y.subarray(-1000)) && x.length === y.length && same(x, y), `${name}: WAV to FLAC to WAV gives back the same file`);
    await post(`/upload/audio-${name}.flac`, flac);
  }
  const bytes = new Uint8Array(await (await ref('ref.flac')).arrayBuffer());
  bytes[bytes.length - 3000] ^= 4;
  check((await message(() => convert(new File([bytes], 'x.flac'), { to: 'wav' }))).startsWith('damaged FLAC data'), 'a damaged FLAC is caught by its checksums');
  check((await message(async () => convert(new File([(await ref('ref.flac')).slice(0, 40000)], 'x.flac'), { to: 'wav' }))).startsWith('damaged FLAC data'), 'a FLAC cut short is caught');

  const s24 = await made('s24.aiff');
  await post('/upload/audio-s24.wav', (await convert(s24, { to: 'wav' })).blobs[0]);
  await post('/upload/audio-s24.aiff', (await convert(await made('s24.aiff'), { to: 'aiff' })).blobs[0]);
  await post('/upload/audio-tags.wav', (await convert(await ref('ref.flac'), { to: 'wav' })).blobs[0]);
  await post('/upload/audio-untagged.wav', (await convert(await ref('ref.flac'), { to: 'wav', tags: false })).blobs[0]);
  await post('/upload/audio-loud.wav', (await convert(await made('loud.wav'), { to: 'wav', bits: '16' })).blobs[0]);

  // Another rate: a 1 kHz tone stays one, as loud, with nothing else added.
  for (const rate of ['22050', '48000', '96000']) {
    const { blobs: [wav] } = await convert(await made('tone.wav'), { to: 'wav', rate, bits: 'float' });
    const got = await decode(wav, +rate);
    const x = got.getChannelData(0);
    let worst = 0;
    for (let i = 2000; i < x.length - 2000; i++) worst = Math.max(worst, Math.abs(x[i] - 0.5 * Math.sin(2 * Math.PI * 1000 * i / rate)));
    check(got.length === +rate / 2 && worst < 1e-4, `44100 to ${rate} Hz: a tone is off by ${worst.toExponential(1)} at most, ${got.length} samples`);
  }
  // 15 kHz can't exist at 22050 Hz: it has to go, not fold back as another tone.
  const { blobs: [high] } = await convert(await made('high.wav'), { to: 'wav', rate: '22050', bits: 'float' });
  const left = (await decode(high, 22050)).getChannelData(0).slice(500, -500).reduce((m, v) => Math.max(m, Math.abs(v)), 0);
  check(left < 1e-3, `22050 Hz: a 15 kHz tone is filtered out, not folded back (${left.toExponential(1)})`);
}

async function mp3() {
  const { plan, blobs: [out] } = await convert(await ref('ref.flac'), { to: 'mp3', bitrate: '192' });
  const file = new File([out], 'x.mp3');
  const info = await audioInfo(file);
  check(info.codec === 'MP3' && info.rate === 44100 && info.channels === 2 && tagsText(info) === TAGGED, `MP3: ${plan.text} -> ${audioText(info)}; ${tagsText(info)}`);
  const a = (await decode(await ref('ref.flac'), 44100)).getChannelData(0), b = (await decode(out, 44100)).getChannelData(0);
  let best = 0;
  for (let lag = 0; lag < 2500; lag++) {
    let ab = 0, aa = 0, bb = 0;
    for (let i = 4000; i < 9000; i++) { ab += a[i] * b[i + lag]; aa += a[i] ** 2; bb += b[i + lag] ** 2; }
    best = Math.max(best, ab / Math.sqrt(aa * bb));
  }
  check(best > 0.98, `MP3: the browser plays back what went in (correlation ${best.toFixed(4)})`);
  const { plan: p2 } = await convert(await made('hires.wav'), { to: 'mp3' });
  check(p2.rate === 48000 && p2.text.includes("48000 Hz, MP3's nearest (from 96000)"), `MP3: a rate it doesn't have (${p2.text})`);
  for (const name of ['ref.mp3', 'ref.ogg', 'ref.opus', 'ref.m4a', 'ref.aac']) {
    const why = await message(async () => {
      const { plan: p, blobs: [wav] } = await convert(await ref(name), { to: 'wav' });
      const w = await audioInfo(new File([wav], 'x.wav'));
      check(Math.abs(w.seconds - 0.5) < 0.08 && w.channels === 2 && !p.lossless && w.bits === 16, `${name} to WAV, decoded by the browser (${audioText(w)})`);
    });
    if (why && /^this browser can't decode it/.test(why) && /m4a|aac/.test(name)) log.push(`SKIP ${name}: ${why}`);
    else if (why) check(false, `${name}: ${why}`);
  }
}

async function plans() {
  const quad = await audioInfo(await made('quad.wav'));
  const levels = await audioLevels(await made('quad.wav'), { ...quad.src, bits: 16 });
  const [a, b, c, d] = levels.channels;
  check(Math.abs(a.peak - 0.5) < 1e-3 && Math.abs(a.rms - 0.5 / Math.SQRT2) < 1e-3 && b.peak === 0 && c.same === 0 && d.inverse === 0 && b.same === null,
    `audioLevels: a tone, an empty channel, a copy, an upside-down copy (${JSON.stringify(levels.channels)})`);
  check(keptChannels('active', 4, levels).join() === '0,2,3' && keptChannels('1,3-4', 4).join() === '0,2,3' && keptChannels('', 4).length === 4, 'keptChannels: active, a list, all');
  const errors = [
    [{ to: 'mp3' }, 'MP3 holds 2 channels at most, this would have 4: merge them to mono, split them, or untick some'],
    [{ keep: '5' }, '-k 5: this file has channels 1 to 4'], [{ keep: 'left' }, '-k left: give channel numbers (1,3 or 1-4), all or active'],
    [{ to: 'flac', bits: 'float' }, 'FLAC is written with whole numbers only: float needs WAV'], [{ to: 'flac', bits: '32' }, 'FLAC is written with 24 bits at most'],
  ];
  for (const [o, want] of errors) check(await message(() => audioPlan(quad, o)) === want, `audioPlan ${JSON.stringify(o)}: ${want}`);
  check(audioPlan(quad, { to: 'mp3', channels: 'split' }).files.map((f) => f.suffix).join() === '-left,-right,-back-left,-back-right', 'audioPlan: split files are named by speaker');
  const deep = await audioInfo(await made('s32.wav'));
  check(!audioPlan(deep, { bits: 'float' }).lossless && audioPlan(deep, {}).lossless && !audioPlan(deep, { to: 'flac' }).lossless, "audioPlan: 32-bit isn't said to be lossless as float or 24-bit");
  const wav = { path: 'a.wav', file: await made('quad.wav') };
  check(pickOp(OPS, [wav], null, ['wav']).id === 'zip' && pickOp(OPS, [wav], 'audio', ['wav']).id === 'audio' && openerFor(OPS, [wav], ['wav'])?.id === 'audio', 'a dropped sound goes to zip, unless audio is running; open runs audio');
}

async function opTests() {
  const root = document.createElement('div');
  document.body.append(root);
  const api = mount(root, { options: { to: 'wav', tags: true } });
  const cells = () => [...root.querySelectorAll('tbody tr')].map((r) => [...r.children].map((c) => c.textContent.trim()).join('|'));
  const go = [...root.querySelectorAll('button')].find((b) => b.textContent === 'Convert');
  const says = () => root.querySelector('.row .muted').textContent;
  const [mode] = [...root.querySelectorAll('select')];
  const as = [...root.querySelectorAll('select')][1];
  const link = (text) => [...root.querySelectorAll('button')].find((b) => b.textContent === text);
  const run = async () => { api.products.clear(); go.click(); await until(() => !go.disabled); return api.products.items; };
  await api.addFiles([{ path: 'quad.wav', file: await made('quad.wav') }]);
  await until(() => !root.textContent.includes('…'));
  check(cells().join(' / ') === '1 Left|−6.0 dB|−9.0 dB| / 2 Right|-|-|empty / 3 Back left|−6.0 dB|−9.0 dB|the same as Left / 4 Back right|−6.0 dB|−9.0 dB|Left upside down: they cancel out in mono',
    `audio op: what each channel holds (${cells().join(' / ')})`);
  link('only with sound').click();
  check(says() === 'As WAV: 3 channels, 16-bit, lossless, 1 channel left out.' && api.getOptions().keep === 'active', `audio op: only with sound (${says()})`);
  let items = await run();
  check(items.map((p) => p.name).join() === 'quad.wav' && (await audioInfo(new File([items[0].blob], 'x'))).channels === 3, `audio op: the empty channel is gone (${items.map((p) => p.name)})`);
  await post('/upload/audio-three.wav', items[0].blob);

  as.value = 'mp3';
  as.onchange();
  await until(() => says().includes('MP3'));
  check(says().startsWith('MP3 holds 2 channels at most') && root.querySelector('.player').offsetParent, `audio op: too many channels for MP3 is said, and the panel stays (${says()})`);
  mode.value = 'split';
  mode.onchange();
  check(says() === 'As MP3: 3 mono files, 192 kb/s, 1 channel left out.', `audio op: split (${says()})`);
  items = await run();
  check(items.map((p) => p.name).join() === 'quad-left.mp3,quad-back-left.mp3,quad-back-right.mp3', `audio op: a file a channel (${items.map((p) => p.name)})`);

  as.value = 'wav';
  as.onchange();
  await until(() => says().startsWith('As WAV'));
  mode.value = 'mono';
  mode.onchange();
  [...root.querySelectorAll('input[type=checkbox]')].forEach((b, i) => { b.checked = i < 2; if (i === 3) b.onchange(); });
  check(api.getOptions().keep === '1,2' && says() === 'As WAV: 2 channels merged to mono, 16-bit, 2 channels left out.', `audio op: ticked channels, merged (${api.getOptions().keep}: ${says()})`);
  items = await run();
  await post('/upload/audio-mono.wav', items[0].blob);
  [...root.querySelectorAll('input[type=checkbox]')].forEach((b, i) => { b.checked = false; if (i === 3) b.onchange(); });
  check(says() === 'no channel is ticked' && root.querySelector('table').offsetParent, `audio op: nothing ticked (${says()})`);

  // An AIFF: Firefox can't play one, so the player gets a WAV.
  link('all').click();
  await api.addFiles([{ path: 's24.aiff', file: await made('s24.aiff') }]);
  const audio = root.querySelector('audio');
  await until(() => audio.readyState >= 1);
  check(Math.abs(audio.duration - 0.5) < 0.01 && !audio.hidden && audio.paused, `audio op: an AIFF plays, by way of a WAV, when asked (${audio.duration} s)`);
  root.remove();

  const v = viewer();
  document.body.append(v.el);
  const song = await ref('ref.flac');
  await v.show('ref.flac', new Uint8Array(await song.slice(0, 1000).arrayBuffer()), song.size, { blob: song });
  await until(() => v.sound.audio.readyState >= 1);
  check(!v.sound.el.hidden && Math.abs(v.sound.audio.duration - 0.5) < 0.01 && v.el.textContent.includes('FLAC, stereo'), `viewer: a sound file gets a player (${v.sound.audio.duration} s)`);
  await v.show('a.txt', new TextEncoder().encode('hello'), 5, { blob: new Blob(['hello']) });
  check(v.sound.el.hidden && !v.sound.audio.src, 'viewer: the next file, not a sound, has none');
  v.el.remove();
}

/** The real page, under its own CSP: worker, wasm and player all have to be allowed. */
async function pageTests() {
  const f = document.createElement('iframe');
  f.style.cssText = 'width: 1200px; height: 800px';
  const loaded = new Promise((r) => { f.onload = r; });
  f.src = '/public/index.html';
  document.body.append(f);
  await loaded;
  const d = f.contentDocument;
  const blocked = [];
  d.addEventListener('securitypolicyviolation', (e) => blocked.push(`${e.violatedDirective} ${e.blockedURI}`));
  await until(() => d.getElementById('opts'));
  const cmd = d.getElementById('cmd');
  cmd.value = `audio mp3 ${location.origin}/cors/audio/long.wav`;
  cmd.dispatchEvent(new f.contentWindow.Event('input'));
  d.getElementById('prompt').requestSubmit();
  await until(() => d.querySelector('#op-audio tbody tr') && !d.querySelector('#op-audio').textContent.includes('…'));
  const root = d.querySelector('#op-audio');
  const audio = root?.querySelector('audio');
  await until(() => audio?.readyState >= 1);
  check(audio?.src.startsWith('blob:') && Math.abs(audio.duration - 5) < 0.01, `page: the player works under the page's CSP (${audio?.duration} s)`);
  const go = [...root.querySelectorAll('button')].find((b) => b.textContent === 'Convert');
  go.click();
  await until(() => root.querySelector('a[download]'), 20000);
  check(root.querySelector('a[download]')?.download === 'long.mp3', `page: LAME runs under the page's CSP (${root.textContent.slice(0, 200)})`);
  check(!blocked.length, `page: nothing was blocked (${blocked})`);
  f.remove();
}

setOffloadThreshold(0);
const stage = (fn) => () => Promise.race([fn(), sleep(60000).then(() => { throw new Error(`${fn.name} timed out`); })])
  .catch((e) => { failed++; log.push(`FAIL ${fn.name}: ${e && e.stack || e}`); });
[headers, samples, mp3, plans, opTests, pageTests].reduce((p, fn) => p.then(stage(fn)), Promise.resolve())
  .then(() => check(offloadStats.jobs > 10 && !offloadStats.broken(), `audio ran in workers (${offloadStats.jobs} jobs, ${offloadStats.workers} workers)`))
  .finally(() => post('/result-audio', JSON.stringify({ failed, log })));
