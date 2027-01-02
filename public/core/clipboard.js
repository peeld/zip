// The clipboard, both ways: what a paste brings (app.js), and copying a file
// an op has made (the [copy] link in core/products.js).
import { filesFromDrop } from './files.js';
import { isUrl } from './net.js';
import { textKind, oneHash } from '../lib/textkind.js';

// ---------------------------------------------------------------- pasting

// Browsers call every copied picture (a screenshot, "Copy image") image.png. A real
// file of that name keeps its own date, where a copied picture's is the time of the paste.
const isPicture = (f) => (!f.name || /^image\.\w+$/i.test(f.name)) && f.type.startsWith('image/') && Date.now() - f.lastModified < 60_000;
const ADDRESS = /^[a-z][a-z0-9+.-]*:\S*$/i;
let count = 0; // pasted pictures and texts so far, for their names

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
  return Promise.resolve(named(files, dt.getData('text/html')));
}

/** Name the pictures among `files`. `html`: what came beside them, which is only searched, never shown. */
function named(files, html) {
  const fromPage = /<img\b/i.test(html);
  let note = '';
  const list = files.map((file) => {
    if (!isPicture(file)) return { path: file.name, file };
    const ext = /\.(\w+)$/.exec(file.name)?.[1].toLowerCase() || file.type.slice(6).replace(/\W.*/, '');
    const name = `pasted-${++count}.${ext}`;
    if (fromPage) note = `${name}: a copied image is a new ${ext.toUpperCase()} made by the browser, without the original's metadata or animation. To keep those, save the image and drop the file.`;
    return { path: name, file: new File([file], name, { type: file.type, lastModified: file.lastModified }) };
  });
  return { files: list, note };
}

const LONG = 1000; // characters: no command line is this long

/**
 * What to do with pasted text: { line } for the prompt (URLs, on one line or several, or a
 * hash to check files against: `whole`, it replaces what's there), { files, note } for text that is a file now, or null to leave
 * it to the field it's pasted in. `typed`: what's at the prompt, if the paste is there; null
 * if it's outside any field. At the prompt one line is taken only if it can't be part of a command.
 */
export function pastedText(text, typed = null) {
  const t = text.trim();
  if (!t) return null;
  const words = t.split(/\s+/);
  if (words.every(isUrl)) return { line: words.join(' ') };
  const free = !typed?.trim(); // nothing typed that the text could belong to
  const hash = oneHash(t);
  if (hash) return free ? { line: `hash --check ${hash}`, whole: true } : null;
  const kind = textKind(t);
  if (!(typed === null || /[\r\n]/.test(t) || t.length > LONG || /^data:[^,\s]*;base64,/i.test(t) || (free && kind))) return null;
  const name = `pasted-${++count}.${kind || 'txt'}`;
  let note = '';
  if (kind === 'svg') {
    // The text is saved as UTF-8 now, whatever its declaration said.
    text = t.replace(/^(\uFEFF?<\?xml[^>]*?)\s+encoding\s*=\s*("[^"]*"|'[^']*')/i, '$1');
    // Inside a web page an <svg> needs no namespace; in a file of its own nothing shows it without one.
    const tag = /<svg(?=[\s>])[^>]*/i.exec(text.replace(/<!--[\s\S]*?-->/g, (c) => ' '.repeat(c.length)));
    if (!/\sxmlns\s*=/.test(tag[0])) {
      text = `${text.slice(0, tag.index + 4)} xmlns="http://www.w3.org/2000/svg"${text.slice(tag.index + 4)}`;
      note = `${name}: added the xmlns that an SVG file needs (inside a web page it can be left out).`;
    }
  } else if (kind) text = `${t}\n`; // what reads it expects it to start on the first line
  const file = new File([text], name, { type: kind === 'svg' ? 'image/svg+xml' : 'text/plain' });
  return { files: [{ path: name, file }], note };
}

/** Whether the page can ask for the clipboard (the [paste] buttons). Not on a plain http: page, or in an older browser. */
export const canRead = () => !!navigator.clipboard?.read;

/**
 * The clipboard, for the [paste] buttons: pictures as { files, note }, else pastedText's
 * answer. Call it from a click: the browser may ask the user first. Throws an
 * Error that says why if there's nothing to take.
 */
export async function readClipboard() {
  let items;
  try {
    items = await navigator.clipboard.read();
  } catch (e) {
    throw new Error(e.name === 'NotAllowedError' ? "the browser didn't allow reading the clipboard." : `can't read the clipboard: ${e.message}`);
  }
  const get = async (type) => {
    const item = items.find((i) => i.types.includes(type));
    return item ? (await item.getType(type)).text() : '';
  };
  const pictures = [];
  for (const item of items) {
    // One picture may come in several types. SVG comes as text too, which is the better copy.
    const type = item.types.find((t) => t === 'image/png') || item.types.find((t) => t.startsWith('image/') && t !== 'image/svg+xml');
    if (type) pictures.push(new File([await item.getType(type)], '', { type }));
  }
  if (pictures.length) return named(pictures, await get('text/html'));
  const found = pastedText(await get('text/plain') || await get('image/svg+xml'));
  if (!found) throw new Error('no picture or text on the clipboard. Files copied in the file manager only come with the paste key (Ctrl+V, ⌘V).');
  return found;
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
