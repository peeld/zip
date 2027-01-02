// codepage.js: the old code pages zips use for file names and passwords.
//
// TextDecoder doesn't know the DOS ones, and nothing in the browser encodes to
// anything but UTF-8. Loaded by zip.js when a name or password needs it.

// Characters 128 to 255. Below that, both are ASCII.
const CP437 =
  'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐'
  + '└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0';
const CP850 =
  'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜø£Ø×ƒáíóúñÑªº¿®¬½¼¡«»░▒▓│┤ÁÂÀ©╣║╗╝¢¥┐'
  + '└┴┬├─┼ãÃ╚╔╩╦╠═╬¤ðÐÊËÈıÍÎÏ┘┌█▄¦Ì▀ÓßÔÒõÕµþÞÚÛÙýÝ¯´\u00ad±‗¾¶§÷¸°¨·¹³²■\u00a0';
const CP1252 = new TextDecoder('windows-1252').decode(Uint8Array.from({ length: 128 }, (_, i) => i + 128));

const PAGES = [CP437, CP850, CP1252];

// Line-drawing and block characters, ¢, ¥, and control characters: in a file name, a sign of the wrong page.
const ODD = /[\u2500-\u259f¢¥\x80-\x9f]/g;
const decode = (b, page) => Array.from(b, (c) => (c < 128 ? String.fromCharCode(c) : page[c - 128])).join('');

/**
 * Decode one archive's names together: bytes that aren't UTF-8, with nothing to say what they are.
 * The zip format says CP437 (US DOS), but Western European Windows writes CP850,
 * and some programs Windows-1252. 437 and 850 agree on é and ü, but
 * byte B5 is ╡ in one and Á in the other, and a file name means the letter.
 * So: the page with the fewest odd characters, and CP437 if it's a draw.
 * @param {Uint8Array[]} names
 * @returns {string[]}
 */
export function decodeDosNames(names) {
  let best = null, fewest = Infinity;
  for (const page of PAGES) {
    const out = names.map((b) => decode(b, page));
    const odd = out.reduce((n, s) => n + (s.match(ODD)?.length ?? 0), 0);
    if (odd < fewest) { best = out; fewest = odd; }
  }
  return best;
}

/**
 * The other ways a program on Windows may have turned a password into bytes:
 * CP437, CP850, Windows-1252. The ones that can't write it are left out, and
 * so are repeats. ASCII gives none: it's the same in all of them, and in UTF-8.
 * @param {string} s
 * @returns {Uint8Array[]}
 */
export function passwordBytes(s) {
  if (/^[\x00-\x7f]*$/.test(s)) return [];
  const out = new Map();
  for (const page of PAGES) {
    const b = Array.from(s, (ch) => (ch < '\x80' ? ch.charCodeAt(0) : page.includes(ch) ? page.indexOf(ch) + 128 : -1));
    if (!b.includes(-1)) out.set(b.join(), Uint8Array.from(b));
  }
  return [...out.values()];
}
