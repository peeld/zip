# 2027-01-01: zip: encrypted zips (lib/zip.js, lib/zipcrypt.js, core/pack.js)

`zip photos -e`, or the Encrypt box, makes a zip whose files are encrypted with AES-256. `unzip` here, 7-Zip and WinZip open that kind.

- **The password** is typed twice into the panel: a mistyped one would lock the files for good. Nothing is made until both agree.
  It isn't an option, so it never goes into the URL, the settings or the history. `-e` itself isn't remembered.
- **Format:** WinZip's AE-2, a fresh salt per file, no CRC. See [../ref/formats.md](../ref/formats.md), "Encryption".
- **Not ZipCrypto**, though Windows' own zip folders and Info-ZIP's `unzip` only open that: it can be broken without the password.
- The panel says what isn't hidden (file names and sizes), and warns when the password isn't ASCII.
- Encryption runs in a worker, as a second pass, so progress counts each file twice.
- `packOp` has a `password` setting, so another pack op could use it.

Tests: area `zip` writes two zips (deflate, and stored with a password that isn't ASCII) that our reader and 7-Zip both open, and that 7-Zip refuses
with a wrong password. Also: a salt per file, empty and too long passwords, the two fields, Enter, and that the password isn't in `getOptions()`.
Areas run: zip, shell, viewer, lazy, csp, url, tar, ar, cpio, 7z, rar, images. The full suite wasn't run.

Not done: WinZip and programs on Windows weren't tried, and neither was a file over 4 GB. Chrome and Safari are untested. File names can't be hidden.
