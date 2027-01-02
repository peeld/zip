// Op: a video file played and summed up (lib/video.js): codec, size, frame
// rate, length, and its sound and subtitle tracks. Only headers are read, and
// the browser plays the file from where it is, so its size doesn't matter.
import { el, task } from '../../core/ui.js';
import { player } from '../../core/player.js';
import { videoInfo, videoText, trackTexts } from '../../lib/video.js';

export function mount(root) {
  const t = task();
  const about = el('div', { className: 'muted' });
  const play = player();
  let opened = 0; // bumps per file, so a slow read of an older one is ignored

  root.append(t.el, about, play.el);
  t.status('no file yet: drop one, or click a file on the list');

  async function open(file) {
    const id = ++opened;
    play.stop();
    about.replaceChildren();
    t.status(`${file.name}: reading its header…`);
    let info;
    try {
      info = await videoInfo(file);
    } catch (e) {
      if (id === opened) t.status(`${file.name}: ${e.message}`, true);
      return;
    }
    if (id !== opened) return;
    t.status(`${file.name}: ${videoText(info)}`);
    const sound = info.tracks.some((x) => x.kind === 'sound');
    const lines = [
      ...trackTexts(info),
      ...(info.video && !sound ? ['No sound.'] : []),
      ...(!info.video && sound ? ['It has no picture: audio plays and converts sound.'] : []),
      ...(info.video && info.seconds == null ? ["The file doesn't say how long it is: a live recording often doesn't."] : []),
      ...(info.chapters ? ['It has chapters.'] : []),
      ...(info.notes.length ? [`Note: ${info.notes.join('; ')}.`] : []),
    ];
    about.append(...lines.map((line) => el('div', {}, line)));
    await play.watch(file, info.mime, info.video?.codec ?? null);
  }

  return { addFiles: ([f]) => open(f.file) };
}
