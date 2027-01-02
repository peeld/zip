// codepage.js: the old code pages zips use for file names and passwords.
//
// TextDecoder doesn't know most of the DOS ones, and nothing in the browser encodes to
// anything but UTF-8. Loaded by zip.js when a name or password needs it.

// Characters 128 to 255. Below that, all are ASCII.
const CP437 =
  'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐'
  + '└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0';
const CP850 =
  'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜø£Ø×ƒáíóúñÑªº¿®¬½¼¡«»░▒▓│┤ÁÂÀ©╣║╗╝¢¥┐'
  + '└┴┬├─┼ãÃ╚╔╩╦╠═╬¤ðÐÊËÈıÍÎÏ┘┌█▄¦Ì▀ÓßÔÒõÕµþÞÚÛÙýÝ¯´\u00ad±‗¾¶§÷¸°¨·¹³²■\u00a0';
const CP852 =
  'ÇüéâäůćçłëŐőîŹÄĆÉĹĺôöĽľŚśÖÜŤťŁ×čáíóúĄąŽžĘę¬źČş«»░▒▓│┤ÁÂĚŞ╣║╗╝Żż┐'
  + '└┴┬├─┼Ăă╚╔╩╦╠═╬¤đĐĎËďŇÍÎě┘┌█▄ŢŮ▀ÓßÔŃńňŠšŔÚŕŰýÝţ´\u00ad˝˛ˇ˘§÷¸°¨˙űŘř■\u00a0';
const CP1252 = new TextDecoder('windows-1252').decode(Uint8Array.from({ length: 128 }, (_, i) => i + 128));

// The ones tried without being asked.
const PAGES = [CP437, CP850, CP1252];

/**
 * The pages `unzip --names` offers (the same ids as in ops/registry.js): a table of ours, or TextDecoder's name for it.
 * `also` is the other page of the same Windows: DOS and Windows programs there write a password differently.
 * @type {Record<string, { label: string, table?: string, encoding?: string, also?: string }>}
 */
export const NAME_PAGES = {
  cp437: { label: 'CP437', table: CP437 },
  cp850: { label: 'CP850', table: CP850 },
  cp1252: { label: 'Windows-1252', table: CP1252 },
  cp852: { label: 'CP852', table: CP852, also: 'cp1250' },
  cp1250: { label: 'Windows-1250', encoding: 'windows-1250', also: 'cp852' },
  cp866: { label: 'CP866', encoding: 'ibm866', also: 'cp1251' },
  cp1251: { label: 'Windows-1251', encoding: 'windows-1251', also: 'cp866' },
  'koi8-r': { label: 'KOI8-R', encoding: 'koi8-r' },
  'shift-jis': { label: 'Shift-JIS', encoding: 'shift_jis' },
  gbk: { label: 'GBK', encoding: 'gb18030' }, // a superset of GBK and GB2312
  big5: { label: 'Big5', encoding: 'big5' },
  'euc-kr': { label: 'EUC-KR', encoding: 'euc-kr' },
};

// Line-drawing and block characters, ¢, ¥, and control characters: in a file name, a sign of the wrong page.
const ODD = /[\u2500-\u259f¢¥\x80-\x9f]/g;
const decode = (b, page) => Array.from(b, (c) => (c < 128 ? String.fromCharCode(c) : page[c - 128])).join('');

const labelOf = (table) => Object.values(NAME_PAGES).find((p) => p.table === table).label;

/**
 * Decode one archive's names together: bytes that aren't UTF-8, with nothing to say what they are.
 * The zip format says CP437 (US DOS), but Western European Windows writes CP850,
 * and some programs Windows-1252. 437 and 850 agree on é and ü, but
 * byte B5 is ╡ in one and Á in the other, and a file name means the letter.
 * So: the page with the fewest odd characters, and CP437 if it's a draw.
 * @param {Uint8Array[]} names
 * @param {string} [page]  a key of NAME_PAGES, when the user chose one: nothing is guessed then
 * @returns {{ names: string[], label: string }}  the names, and the page's name
 */
export function decodeNames(names, page) {
  if (page) {
    const p = NAME_PAGES[page];
    if (!p) throw new Error(`unknown code page ${page}`);
    const text = p.encoding && new TextDecoder(p.encoding);
    return { names: names.map((b) => (text ? text.decode(b) : decode(b, p.table))), label: p.label };
  }
  let best = null, fewest = Infinity;
  for (const table of PAGES) {
    const out = names.map((b) => decode(b, table));
    const odd = out.reduce((n, s) => n + (s.match(ODD)?.length ?? 0), 0);
    if (odd < fewest) { best = { names: out, label: labelOf(table) }; fewest = odd; }
  }
  return best;
}

const DOUBLE_BYTE = new Set(['shift_jis', 'gb18030', 'big5', 'euc-kr']);
const encoders = new Map(); // a page's table or encoding -> Map(character -> its bytes)

/** TextDecoder only decodes, so to write a character, decode every byte and pair of bytes once and look it up. */
function encoderOf({ table, encoding }) {
  const key = table ?? encoding;
  if (encoders.has(key)) return encoders.get(key);
  const map = new Map();
  const add = (ch, b) => { if (!map.has(ch)) map.set(ch, b); };
  const high = Array.from({ length: 128 }, (_, i) => i + 128);
  if (table) high.forEach((c, i) => add(table[i], [c]));
  else {
    const text = new TextDecoder(encoding);
    const codes = high.map((c) => [c]);
    if (DOUBLE_BYTE.has(encoding)) {
      for (const lead of high) {
        // Characters with two codes: Windows doesn't write Shift-JIS's ED and EE rows, or Big5's A2CC and A2CE.
        if (encoding === 'shift_jis' && (lead === 0xed || lead === 0xee)) continue;
        for (let trail = 0x40; trail < 0xff; trail++) {
          if (encoding === 'big5' && lead === 0xa2 && (trail === 0xcc || trail === 0xce)) continue;
          codes.push([lead, trail]);
        }
      }
    }
    // All at once, a line each. A line that isn't one character was no code.
    const lines = text.decode(Uint8Array.from(codes.flatMap((b) => [...b, 10]))).split('\n');
    codes.forEach((b, i) => { if ([...lines[i]].length === 1 && lines[i] !== '\ufffd') add(lines[i], b); });
  }
  encoders.set(key, map);
  return map;
}

/**
 * The other ways a program on Windows may have turned a password into bytes:
 * the chosen page and its `also`, then CP437, CP850, Windows-1252. The ones that can't
 * write it are left out, and so are repeats. ASCII gives none: it's the same in all of them, and in UTF-8.
 * @param {string} s
 * @param {string} [page]  a key of NAME_PAGES, when the user chose one
 * @returns {Uint8Array[]}
 */
export function passwordBytes(s, page) {
  if (/^[\x00-\x7f]*$/.test(s)) return [];
  const chosen = NAME_PAGES[page];
  const pages = [chosen, NAME_PAGES[chosen?.also], ...PAGES.map((table) => ({ table }))].filter(Boolean);
  const out = new Map();
  for (const p of pages) {
    const codes = encoderOf(p);
    const b = Array.from(s, (ch) => (ch < '\x80' ? [ch.charCodeAt(0)] : codes.get(ch)));
    if (!b.includes(undefined)) out.set(b.flat().join(), Uint8Array.from(b.flat()));
  }
  return [...out.values()];
}
