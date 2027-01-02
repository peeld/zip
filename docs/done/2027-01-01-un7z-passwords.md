# 2027-01-01: passwords in `un7z` (lib/7zcrypt.js)

Encrypted .7z archives open with their password. They were only listed before, or not even that with encrypted names.
How it works: [../ref/formats.md](../ref/formats.md), "7z".

- **The password** is typed in the panel, as for `unzip` and `unrar`. It's never an option, so it stays out of the URL and the history.
- **An encrypted list of files** (`7z -mhe`) asks for the password first.
- **A wrong password** isn't marked as such in the format. So the password is tried on a small file's checksum before
  anything is shown or written: "wrong password, or the archive is corrupt". With a wrong one, "Extract all" stops before it writes.
- **`lib/7zcrypt.js`** (our own) makes the key. The decryption is `lib/rarcrypt.js`'s, in the folder's worker.
- zstd behind encryption works too: it's decrypted whole into a Blob first, as in `unzip`.
- `open7zEntry` is async now, and it and `sevenZipWalk` take `{ password }`.

**A hang fixed on the way** (`lib/lzma.js`): LZMA data whose last match ran past the stated size never finished, and
could freeze the page. It says "corrupt LZMA data" now. Damaged .7z files could do this before, encrypted or not.

Tests: area `7z` has archives by 7-Zip (LZMA2, stored, encrypted names) and by hand, each with no password,
a wrong one and the right one, and the panel. Areas run: 7z, rar, zip, xz, lzip, files, shell, lazy, csp. The full suite wasn't run.

By hand in Node: 22 archives made by 7-Zip 21.07 and p7zip 16.02 with a non-ASCII password (each method, solid or not,
`-mhe`) gave the right bytes. About 640 damaged copies gave an error or the right bytes.

Not done:
- With only big files (past 4 MB into their folder) there's nothing small to try the password on. A wrong one is then found
  when decoding fails. For a stored file that's at its end, so `view` can show nonsense.
- An encrypted symbolic link shows `?` as its target, unless the password was typed before the archive was opened.
- BCJ2 and PPMd aren't read, encrypted or not. Chrome and Safari are untested.
