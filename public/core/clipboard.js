// The clipboard, both ways: what a paste brings (app.js), and copying a file
// an op has made (the [copy] link in core/products.js).
import { filesFromDrop } from './files.js';
import { isUrl } from './net.js';

// ---------------------------------------------------------------- pasting

// Browsers call every copied picture (a screenshot, "Copy image") image.png. A real
// file of that name keeps its own date, where a copied picture's is the time of the paste.
const isPicture = (f) => (!f.name || /^image\.\w+$/i.test(f.name)) && f.type.startsWith('image/') && Date.now() - f.lastModified < 60_000;
const ADDRESS = /^[a-z][a-z0-9+.-]*:\S*$/i;
let count = 0; // pasted pictures so far, for their names

/**
 * The files on a paste's clipboard (a DataTransfer): null if there are none to
 * take, else a promise of { files: { path, file }[], note }. `note` says what a
 * picture copied from a web page has lost. Call it in the event handler itself:
 * the clipboard can't be read later. `inField`: the focus is in a text field, where a
 * picture that comes with text is left alone (Word and Excel copy a picture of the
 * text too), unless the text is only the picture's address.
 */
export function pastedFiles(dt, inField = false) {
  const files = [...dt.files];
  if (!files.length) return null;
  const text = dt.getData('text/plain').trim();
  if (inField && text && !ADDRESS.test(text) && files.every(isPicture)) return null;
  // A folder is only readable as an entry; as a file it's an empty one.
  if ([...dt.items].some((i) => i.webkitGetAsEntry?.()?.isDirectory)) return filesFromDrop(dt).then((all) => ({ files: all, note: '' }));
  // The HTML beside the picture is only searched, never shown.
  const fromPage = /<img\b/i.test(dt.getData('text/html'));
  let note = '';
  const named = files.map((file) => {
    if (!isPicture(file)) return { path: file.name, file };
    const ext = /\.(\w+)$/.exec(file.name)?.[1].toLowerCase() || file.type.slice(6).replace(/\W.*/, '');
    const name = `pasted-${++count}.${ext}`;
    if (fromPage) note = `${name}: a copied image is a new ${ext.toUpperCase()} made by the browser, without the original's metadata or animation. To keep those, save the image and drop the file.`;
    return { path: name, file: new File([file], name, { type: file.type, lastModified: file.lastModified }) };
  });
  return Promise.resolve({ files: named, note });
}

/** The URLs in pasted text, if it's nothing but URLs (on one line or several), else null. */
export function pastedUrls(dt) {
  const words = dt.getData('text/plain').trim().split(/\s+/);
  return words.every(isUrl) ? words : null;
}

// ---------------------------------------------------------------- copying

const MAX_TEXT = 16 * 1024 * 1024;
// Pictures every browser can draw: they go on the clipboard as PNG, the one image type it takes.
const DRAWN = /^image\/(a?png|jpeg|webp|gif|bmp)$/;
const MOVING = /^image\/(apng|webp|gif)$/;
// For a file made without a content type (what unbase64 decoded, say).
const BY_NAME = [[/\.png$/i, 'image/png'], [/\.jpe?g$/i, 'image/jpeg'], [/\.(gif|webp|bmp)$/i, 'image/$1'], [/\.(txt|csv|json|xml|html?|svg|md|css|js|log)$/i, 'text/plain']];

function typeOf(name, blob) {
  if (blob.type && blob.type !== 'application/octet-stream') return blob.type;
  for (const [ext, type] of BY_NAME) {
    const m = ext.exec(name);
    if (m) return type.replace('$1', m[1]?.toLowerCase());
  }
  return '';
}

/** Whether copyBlob can put this file on the clipboard. (No clipboard on a plain http: page.) */
export function canCopy(name, blob) {
  if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') return false;
  const type = typeOf(name, blob);
  return DRAWN.test(type) || (type.startsWith('text/') && blob.size <= MAX_TEXT);
}

async function asPng(blob) {
  let bitmap;
  try {
    bitmap = await createImageBitmap(blob);
  } catch {
    throw new Error("the browser couldn't decode this image");
  }
  try {
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error(`can't make a ${bitmap.width} × ${bitmap.height} canvas (out of memory?)`);
    ctx.drawImage(bitmap, 0, 0);
    return await canvas.convertToBlob({ type: 'image/png' });
  } finally {
    bitmap.close();
  }
}

async function asText(blob) {
  const { decodeText } = await import('./viewer.js'); // not at the top: the shell loads this file, and needs no viewer yet
  const text = decodeText(new Uint8Array(await blob.arrayBuffer()));
  if (text === null) throw new Error("it isn't text");
  return new Blob([text], { type: 'text/plain' });
}

/** Put a file on the clipboard. Resolves to what was copied, in words. Call it from a click. */
export async function copyBlob(name, blob) {
  const type = typeOf(name, blob);
  const image = DRAWN.test(type);
  const data = type === 'image/png' ? Promise.resolve(blob.type === type ? blob : blob.slice(0, blob.size, type)) : image ? asPng(blob) : asText(blob);
  // The item gets a promise: Safari only allows a write that starts in the click itself.
  const write = navigator.clipboard.write([new ClipboardItem({ [image ? 'image/png' : 'text/plain']: data })]);
  await Promise.all([data, write]); // if the data fails, its error comes first, and says why
  return !image ? 'copied as text' : type === 'image/png' ? 'copied' : MOVING.test(type) ? 'copied as a PNG (only the first frame, if it moves)' : 'copied as a PNG';
}
