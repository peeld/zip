// 7zcrypt.js: the key for an encrypted .7z (lib/7z.js loads this for one). No DOM.
//
//   const { rounds, salt, iv } = aesProps(coder.props);
//   const key = await sevenZipKey(password, salt, rounds);   // for decrypted() in lib/rarcrypt.js
//
// How it all fits together: docs/ref/formats.md, "7z".
import { hasher } from './hash.js';

/** 7-Zip writes 19 and refuses more than 24. */
const MAX_ROUNDS = 24;
/** Not a count: the key is the salt and the password as they are. */
const NO_HASH = 0x3f;

/** An AES coder's properties: { rounds (a power of two), salt, iv }, or null if they make no sense. */
export function aesProps(b) {
  if (!b.length) return null;
  const rounds = b[0] & 0x3f, iv = new Uint8Array(16);
  if (!(b[0] & 0xc0)) return { rounds, salt: new Uint8Array(0), iv };
  if (b.length < 2) return null;
  const salt = (b[0] >> 7) + (b[1] >> 4), ivs = ((b[0] >> 6) & 1) + (b[1] & 15);
  if (b.length < 2 + salt + ivs) return null;
  iv.set(b.subarray(2 + salt, 2 + salt + ivs)); // the rest stays 0
  return { rounds, salt: b.slice(2, 2 + salt), iv };
}

/** The AES-256 key: SHA-256 over the salt, the UTF-16 password and a counter, 2^rounds times over. */
export async function sevenZipKey(password, salt, rounds) {
  const unit = new Uint8Array(salt.length + password.length * 2 + 8);
  unit.set(salt);
  for (let i = 0; i < password.length; i++) {
    const c = password.charCodeAt(i), at = salt.length + 2 * i;
    unit[at] = c;
    unit[at + 1] = c >> 8;
  }
  if (rounds === NO_HASH) {
    const key = new Uint8Array(32);
    key.set(unit.subarray(0, Math.min(32, unit.length - 8)));
    return key;
  }
  if (rounds > MAX_ROUNDS) throw new Error(`this 7z asks for 2^${rounds} rounds of hashing to make its key: 2^${MAX_ROUNDS} is the most 7-Zip allows`);
  // Many rounds to a piece, as a call for each is slow: only the counters change from piece to piece.
  const total = 2 ** rounds, per = Math.min(total, 4096);
  const piece = new Uint8Array(unit.length * per), counters = new DataView(piece.buffer);
  for (let i = 0; i < per; i++) piece.set(unit, i * unit.length);
  const h = hasher('sha256');
  for (let n = 0; n < total; n += per) {
    for (let i = 0; i < per; i++) counters.setUint32((i + 1) * unit.length - 8, n + i, true);
    h.update(piece);
    if (n % (per * 32) === 0) await new Promise((r) => setTimeout(r)); // let the page breathe
  }
  return h.digest();
}
