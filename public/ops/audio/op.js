// Op: a sound file played, summed up (lib/audio.js) and written in another
// format, with channels picked, merged or split. The samples are read and
// written in a worker (lib/pcm.js); what only the browser can decode is decoded
// on the page first (core/decode-audio.js).
//
// The panel lists the channels with how loud each is. That means reading the
// whole file, so the header's summary and the player come first and the levels
// fill in when they're ready.
import { transformOp } from '../../core/transform.js';
import { el, button, row, table } from '../../core/ui.js';
import { player } from '../../core/player.js';
import { openSound } from '../../core/sound.js';
import { OUTPUTS, audioPlan, audioText, channelNames, channelNotes, dB, keptChannels, output, tagsText } from '../../lib/audio.js';

let last = null; // the last file opened, as an option's change looks at the file again

async function inspect(file, { choice }) {
  if (last?.file !== file) last = { file, sound: await openSound(file) };
  const { sound } = last;
  const { info } = sound;
  const lost = info.picture ? ['the cover picture is left out'] : [];
  // What the options will make of it is said in the panel, wrong ones too: throwing here would take the panel away.
  return {
    sound,
    file,
    to: choice,
    text: [audioText(info), tagsText(info), [...info.notes, ...lost].join('; ')].filter(Boolean).join('. '),
  };
}

function soundPanel() {
  const play = player();
  const rows = table([{ label: 'Channel' }, { label: 'Peak', num: true }, { label: 'Average', num: true }, { label: 'What it holds' }]);
  rows.el.classList.add('channels');
  const says = el('span', { className: 'muted' });
  const mode = el('select', {}, ...[['keep', 'as they are'], ['mono', 'merge to mono'], ['split', 'split, a file each']].map(([value, text]) => el('option', { value }, text)));
  const all = button('all', () => pick('all'), { link: true });
  const active = button('only with sound', () => pick('active'), { link: true });
  const root = el('div', { hidden: true }, play.el, rows.el, row(el('label', {}, 'Channels ', mode), 'Keep', all, active, says));
  let shown = null;  // the file on show
  let sound = null, to = 'wav', set = {};
  let keep = 'all';
  let levels = null;
  let boxes = [];

  const now = () => ({ ...set, to, keep, channels: mode.value });

  function draw(error = '') {
    const names = channelNames(sound.info);
    const notes = levels && channelNotes(levels);
    let on = [];
    let failed = !!error;
    try {
      on = keptChannels(keep, names.length, levels);
    } catch { /* said below */ }
    boxes = names.map((name, i) => {
      const box = el('input', { type: 'checkbox', checked: on.includes(i), onchange: ticked });
      box.setAttribute('aria-label', `keep ${name}`);
      return box;
    });
    rows.setRows(names.map((name, i) => {
      const c = levels?.channels[i];
      const wait = error ? '-' : '…';
      return [el('label', {}, boxes[i], ` ${i + 1} ${name}`), c ? dB(c.peak) : wait, c ? dB(c.rms) : wait, notes ? notes[i] : ''];
    }));
    if (!error) {
      try {
        const twins = levels?.channels.length === 2 && levels.channels[1].same === 0;
        says.textContent = keep === 'active' && !levels ? 'listening to each channel…'
          : audioPlan(sound.info, now(), levels).text + (twins && keep === 'all' && mode.value === 'keep' ? ' Both channels are the same: one is enough.' : '');
      } catch (e) {
        error = e.message;
        failed = true;
      }
    }
    if (failed) says.textContent = error;
    says.classList.toggle('error', failed);
  }

  function pick(word) { keep = word; draw(); }
  function ticked() {
    const on = boxes.flatMap((b, i) => (b.checked ? [i + 1] : []));
    keep = on.length === boxes.length ? 'all' : on.join() || ',';
    draw();
  }
  mode.onchange = () => draw();

  return {
    el: root,
    show(info, options) {
      const fresh = shown !== info.file;
      ({ sound, to } = info);
      set = options;
      mode.value = options.channels || 'keep';
      keep = options.keep || 'all';
      root.hidden = false;
      if (!fresh) return draw();
      shown = info.file;
      levels = null;
      play.load(shown, () => info.sound.playable());
      draw();
      info.sound.listen().then((found) => {
        if (shown !== info.file) return;
        levels = found;
        draw();
      }, (e) => { if (shown === info.file) draw(e.message); });
    },
    hide() {
      shown = null;
      play.stop();
      root.hidden = true;
    },
    options: () => (shown ? { keep: keep === 'all' ? '' : keep, channels: mode.value } : {}),
  };
}

export const mount = transformOp({
  verb: 'Convert',
  choice: { option: 'to', label: 'As', options: OUTPUTS.map((o) => [o.id, o.label]) },
  inspect,
  panel: soundPanel,
  outName: (file, _, choice) => `${file.name.replace(/\.[^.]+$/, '')}.${output(choice).ext}`,
  async transform({ info, onBytes, choice, options, name }) {
    const { files } = await info.sound.make({ ...options, to: choice }, onBytes);
    return files.map((f) => ({ name: name.replace(/(\.[^.]*)?$/, (ext) => f.suffix + ext), stream: f.stream }));
  },
  save: (choice) => ({ mime: output(choice).mime }),
});
