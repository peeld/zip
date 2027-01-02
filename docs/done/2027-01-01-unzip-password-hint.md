# 2027-01-01: unzip: a hint about -O for a wrong password (lib/zip.js)

`Пароль`, set on a Russian Windows, was "wrong password" until `-O cp866` was given, and nothing said so. Now the error does:

- No page chosen: `0.txt: wrong password. If it was set on Windows in another language, pick its code page with -O (-O cp866 for Russian, say)`.
- A page chosen: `0.txt: wrong password. If it was set on Windows in a code page other than koi8-r, pick that one with -O`.

Only for a password that isn't ASCII: an ASCII one is the same bytes in every page, so `-O` can't help.
"CRC mismatch: a wrong password, or the archive is corrupt" gets the hint too: the wrong bytes pass ZipCrypto's check for 1 file in 256.
`un7z` and `unrar` don't need it: their formats say how a password is written.

Tests: area `zip` checks both messages, that an ASCII password gets no hint, and the hint in the panel's viewer.
Only area `zip` was run, not the full suite.

Not done: a wrong password that passes the check byte can also fail while decompressing. That error doesn't mention the password, so it has no hint either.
