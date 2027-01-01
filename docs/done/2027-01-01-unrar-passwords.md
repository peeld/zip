# 2027-01-01: passwords in `unrar` (lib/rarcrypt.js)

Encrypted RAR archives, versions 4 and 5, open with their password. They were only listed before.
How it works: [../ref/formats.md](../ref/formats.md), "RAR".

- **The password** is typed in the panel, as for `unzip`. It's never an option, so it stays out of the URL and the history.
- **An encrypted list of files** (`rar -hp`) asks for the password first: `l.rar: the list of files is encrypted: it needs the password`.
  `core/archive.js` does this for any reader whose `open(file, { password })` throws an error with `password` set.
- **A wrong password** is known at once in version 5. Version 4 keeps nothing to tell by, so there it's found when a
  checksum fails: "wrong password, or the archive is corrupt".
- **`lib/rarcrypt.js`** (our own) has the keys and AES-CBC decryption. Files are decrypted in the same Web Worker job that
  unpacks them. It works without `crypto.subtle` too (a page on plain http).
- **`file`** says `RAR archive, version 5, 2 files, stored + normal, encrypted`.

Tests: area `rar` has RAR's own four encrypted samples, and eight archives made by hand (with `openssl`), which
`unrar` 6.11 opens too: solid, several pieces long, BLAKE2, no password check, letters past ASCII,
an 88-letter password, and encrypted lists. Each is also tried with no password and a wrong one.
Areas run: rar, zip, files, shell, lazy, csp, 7z, lha, tar. The full suite wasn't run.

By hand in Node: 241 damaged copies gave an error or the right bytes. Working out a key takes about 0.1 s in version 4.
AES runs at 40 to 55 MB/s.

Not done:
- RAR 2's and 1.5's own encryption, listed with the reason.
- "Extract all" with a wrong version 4 password stops at the first encrypted file, and leaves that one empty.
- No large encrypted archive made by RAR itself has been tried: the samples are tiny. Chrome and Safari are untested.
