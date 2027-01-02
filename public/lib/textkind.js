// What a piece of text is, going by its looks: base64, hex, uuencoded, SVG, a
// list of checksums or a single one. Pasted text has no file name, so this
// gives it the extension that the ops go by. No DOM, and no imports: the page
// loads this file with the shell, as a paste has to be answered at once.

/** A uuencoded file's first line. */
export const UU = /^begin(-base64)? [0-7]{3,4} [^\r\n]/;
/** A hex dump's first line: xxd (`00000000: 4865 …`) or hexdump -C / the viewer (`00000000  48 65 …`). */
export const HEX = /^[0-9a-fA-F]{8}(: [0-9a-fA-F]{2}|  [0-9a-fA-F]{2} )/;
/** An SVG document: optional BOM, XML declaration, comments and doctype, then <svg. */
export const SVG = /^\uFEFF?\s*(<\?xml[^>]*\?>\s*)?(<!--[\s\S]*?-->\s*|<!DOCTYPE[^>]*>\s*)*<svg[\s>]/i;

const BY_LENGTH = { 32: 'md5', 40: 'sha1', 64: 'sha256', 96: 'sha384', 128: 'sha512' };
const TAGGED = /^\\?(MD5|SHA1|SHA(?:2-)?(?:256|384|512)) ?\(.*\) ?= ?([0-9a-f]+)$/i;
const SFV = /^.*\S\.\w+\s+([0-9a-f]{8})$/i;

/** The algorithm of one line of a checksum list ('crc32', 'md5', …), or null. */
function sumLine(line) {
  const tagged = TAGGED.exec(line);
  if (tagged) return BY_LENGTH[tagged[2].length] || null;
  const m = /^\\?([0-9a-f]{32,128}) [ *]./i.exec(line);
  if (m) return BY_LENGTH[m[1].length] || null;
  return SFV.test(line) ? 'crc32' : null;
}

/** A checksum list's algorithm (its first line's) if every line is one, or a comment. */
function sumList(text) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim() && !/^\s*[;#]/.test(l));
  const kinds = [];
  for (const l of lines) {
    const k = sumLine(l);
    if (!k) return null;
    kinds.push(k);
  }
  // `report.pdf 20240101` is a date: among CRC-32s some have a letter.
  if (kinds.every((k) => k === 'crc32') && !lines.some((l) => /[a-f]/i.test(SFV.exec(l)[1]))) return null;
  return kinds[0] || null;
}

/** Plain hex: pairs of digits. Letters alone could be words ("added"), and digits alone are just numbers. */
function isHex(text) {
  if (!/^[0-9a-f\s]+$/i.test(text) || !/[a-f]/i.test(text) || !/\d/.test(text)) return false;
  const runs = text.split(/\s+/);
  return runs.every((r) => r.length % 2 === 0) && text.replace(/\s/g, '').length >= 8;
}

/**
 * Base64, and not words: one run of it that is padded, or mixes capitals, small
 * letters and digits; or lines of one length (the last may be shorter), as encoders wrap it.
 */
function isBase64(text) {
  if (/^data:[^,\s]*;base64,/i.test(text)) return true;
  const lines = text.split('\n').map((l) => l.trim());
  const all = lines.join('');
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(all)) return false;
  const padded = all.endsWith('=');
  if (padded ? all.length % 4 || all.length < 8 : all.length % 4 === 1 || all.length < 16) return false;
  if (lines.length > 1) {
    const n = lines[0].length;
    if (n < 32 || lines.at(-1).length > n || lines.slice(0, -1).some((l) => l.length !== n)) return false;
  }
  return padded || (/[a-z]/.test(all) && /[A-Z]/.test(all) && /\d/.test(all));
}

/** The extension that says what `text` is: 'svg', 'uu', 'hex', 'b64', a checksum list's 'sha256' (…) or 'sfv'; null if it's only text. */
export function textKind(text) {
  const t = text.trim();
  if (!t) return null;
  if (SVG.test(t)) return 'svg';
  if (new RegExp(UU.source, 'm').test(t)) return 'uu'; // a mail may have words before it
  if (HEX.test(t)) return 'hex';
  const sum = sumList(t);
  if (sum) return sum === 'crc32' ? 'sfv' : sum;
  return isHex(t) ? 'hex' : isBase64(t) ? 'b64' : null;
}

/** A single hash, as hex digits: `ba7816bf…`, `sha256:ba7816bf…` or `BA:78:16:BF:…`. Else null. No CRC-32: 8 digits could be anything. */
export function oneHash(text) {
  const m = /^(?:(md5|sha-?(?:1|256|384|512))[:=]\s*)?([0-9a-f]+|[0-9a-f]{2}(?::[0-9a-f]{2})+)$/i.exec(text.trim());
  if (!m) return null;
  const hex = m[2].replace(/:/g, '').toLowerCase(), algo = BY_LENGTH[hex.length];
  return algo && (!m[1] || m[1].toLowerCase().replace('-', '') === algo) ? hex : null;
}
