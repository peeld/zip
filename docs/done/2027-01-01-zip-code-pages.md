# 2027-01-01: unzip: old file names and Windows passwords (lib/codepage.js)

A zip without the UTF-8 flag showed `caf�.txt`. Now it's `café.txt`. And a password like `Ñandú`, set by a program
on Windows, opens the zip: before, it was "wrong password". How it works: [../ref/formats.md](../ref/formats.md), "Names" and "Encryption".

- **Names** are taken from Info-ZIP's Unicode field, or as UTF-8 if they're valid. Else they're CP437, CP850 or Windows-1252,
  whichever gives the fewest odd characters (`╡gata.txt` is `Ágata.txt` in CP850).
- **Passwords** are tried in UTF-8, then in the same three pages.
- **ZipCrypto's check is one byte**, so the wrong bytes pass for 1 file in 256. In a test zip of 1000 files, 5 failed that way.
  When two ways pass, the archive's other files decide.

Tests: area `zip` has zips made by hand for each page, for names and for passwords.
Areas run: zip, files, shell, images, viewer, lazy, csp, url. The full suite wasn't run.

Not done: names in Shift-JIS, Cyrillic (CP866) and others come out garbled: guessing would break some Western names, so it
needs an option. Non-ASCII AES passwords in a code page use the same loop but have no test. Nothing was tried on a zip
made by a real Windows. Chrome and Safari are untested.
