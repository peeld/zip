// The text of `info`, `thanks` and `eula`. Each takes the shell's cmdLink (a command as a button)
// and returns the paragraphs: strings, or lists of strings and nodes.
// When a library is added under vendor/, or a decoder is written from someone's work, credit it in `thanks`.

import { el } from './ui.js';

const a = (href, text = href.replace(/^https:\/\//, '')) => el('a', { href, target: '_blank', rel: 'noopener', textContent: text });
const h = (text) => el('strong', { textContent: text });

const info = (cmd) => [
  h('cmd.zip.media'),
  'File tools behind a command prompt: open and make archives, compress, encode, check hashes, and convert images and sound.',
  h('your files stay with you'),
  'The work is done by your own browser, in this tab. Files are never uploaded, and the page is blocked from making network connections.',
  'The one exception is a URL you type yourself. It is fetched in a small network frame that you can see, and that frame can do nothing else.',
  ['Your options and command history are kept in this browser for next time. ', cmd('reset'), ' forgets them.'],
  h('who'),
  ['Made by ', a('https://peeldev.com', 'Peel Software Development'), '. It is one of the apps at ', a('https://zip.media'), ', along with ', a('https://3d.zip.media'), ', a 3D viewer.'],
  ['Found a bug, or want a feature? ', a('https://github.com/peeld/zip/issues', 'Log an issue'), '.'],
  ['See also: ', cmd('help'), ', ', cmd('thanks'), ', ', cmd('eula')],
];

const thanks = () => [
  'Most of the code here is our own, but it stands on a lot of other people\'s work. Thank you to:',
  h('code we use'),
  ['LAME 3.100, which writes the MP3 files. By the LAME project, ', a('https://lame.sourceforge.io'), ', under the ', a('vendor/lame/COPYING.LGPL-2', 'LGPL'), '.'],
  ['wasm-media-encoders, which builds LAME for the browser. By arseneyr, ', a('https://github.com/arseneyr/wasm-media-encoders'), ', under the ', a('vendor/lame/LICENSE.wrapper', 'MIT licence'), '.'],
  h('code we learned from'),
  'bzip2, lz4, lzop, xar, libarchive, libmspack and the open source pbzx tools. Their sources explained formats that have no full written spec, or let us check our reading of one.',
  h('tools we test with'),
  'Python, Pillow, 7-Zip, libarchive, Firefox, and the original command-line tools: zip, tar, gzip, xz, zstd, bzip2, lzip, squashfs-tools and more.',
  h('help writing it'),
  'Claude, by Anthropic.',
  'And everyone who wrote down a file format so that others could read it.',
];

const eula = (cmd) => [
  h('the short version'),
  'Free to use, at your own risk. Keep a copy of your files. Be nice.',
  h('the slightly longer version'),
  '1. Using it. You may use this site for free, for personal or commercial work. By using it you accept these terms. If you don\'t, please don\'t use it.',
  '2. Your files. They stay yours, and you are responsible for them. Keep the originals, and check the results before you rely on them or delete anything.',
  '3. No warranty. The site is provided "as is" and "as available", without warranties of any kind, express or implied, including merchantability, fitness for a particular purpose and non-infringement. It may have bugs, change or go away.',
  '4. Liability. As far as the law allows, Peel Software Development LLC is not liable for any loss or damage from using the site, or from not being able to use it. That includes lost or damaged files, lost profits and indirect losses.',
  '5. Be nice. Don\'t use it to break the law, to get into files you have no right to open, or to harm anyone.',
  ['6. Other people\'s work. Third-party parts have their own licences: see ', cmd('thanks'), '.'],
  '7. Your rights. Nothing here takes away rights the law gives you that can\'t be waived.',
  '8. Changes. These terms may change. The version shown here is the one that applies.',
];

export const ABOUT = { info, thanks, eula };

/** One of them, as a node for the output area. */
export function about(id, cmdLink) {
  return el('div', { className: 'about' }, ...ABOUT[id](cmdLink).map((p) => (p instanceof Node ? el('p', { className: 'about-head' }, p) : el('p', {}, ...[p].flat()))));
}
