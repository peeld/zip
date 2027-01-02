// Still pictures of a video: the browser decodes it in a <video>, which is
// drawn on a canvas. Seeking lands on the frame shown at that time.
//
//   const s = await stills(blob, 'video/mp4');
//   const png = await s.at(1.5, { mime: 'image/png' });  s.seconds;  s.close();
import { el } from './ui.js';

const WAIT = 30000;

/** Wait for `event` on a <video>, or throw why it won't come. */
function next(video, event) {
  return new Promise((resolve, reject) => {
    const done = (then, value) => {
      clearTimeout(timer);
      video.removeEventListener(event, ok);
      video.removeEventListener('error', bad);
      then(value);
    };
    const ok = () => done(resolve);
    const bad = () => done(reject, new Error("this browser can't decode the picture there: it has no decoder for it, or the file is damaged"));
    const timer = setTimeout(() => done(reject, new Error('the browser took too long to find that frame')), WAIT);
    video.addEventListener(event, ok);
    video.addEventListener('error', bad);
  });
}

/** What a <video> shows now, as an image Blob. */
export async function drawFrame(video, { mime = 'image/png', quality = 90 } = {}) {
  const canvas = el('canvas', { width: video.videoWidth, height: video.videoHeight });
  const ctx = canvas.getContext('2d');
  if (!ctx || !canvas.width) throw new Error('there is no picture to save');
  ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise((resolve) => { canvas.toBlob(resolve, mime, quality / 100); });
  canvas.width = canvas.height = 0; // let go of the pixels now
  if (!blob) throw new Error("the browser couldn't write the image: the picture may be too big");
  if (blob.type !== mime) throw new Error(`this browser can't write ${mime.slice(6).toUpperCase()}: pick another format`);
  return blob;
}

/** Open a video to take stills from, out of sight. */
export async function stills(blob, mime) {
  const url = URL.createObjectURL(blob.slice(0, blob.size, mime));
  const video = el('video', { muted: true, playsInline: true, preload: 'auto' });
  const close = () => {
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(url);
  };
  const seek = async (t) => {
    if (Math.abs(video.currentTime - t) < 1e-4) return;
    const there = next(video, 'seeked');
    video.currentTime = t;
    await there;
  };
  try {
    const ready = next(video, 'loadeddata');
    video.src = url;
    await ready;
    if (!video.videoWidth) throw new Error('this browser has no decoder for the picture');
    // A live recording doesn't say how long it is: going far past the end finds out.
    if (!Number.isFinite(video.duration)) await seek(1e7);
    const seconds = Number.isFinite(video.duration) ? video.duration : video.currentTime;
    return {
      seconds,
      close,
      async at(t, as) {
        await seek(t);
        return drawFrame(video, as);
      },
    };
  } catch (e) {
    close();
    throw e;
  }
}
