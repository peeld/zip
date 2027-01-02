# 2027-01-01: unzip: choose the code page of file names (ops/unzip/op.js)

A zip made on a Russian or Japanese Windows listed its names as garbage. `unzip -O cp866` (or `--names cp866`, or the options popup)
now reads them as `Привет.txt`. `-O` is the letter Info-ZIP's `unzip` uses.

- **Pages:** `auto` (the guess, as before), CP437, CP850, Windows-1252, CP852, Windows-1250, CP866, Windows-1251, KOI8-R, Shift-JIS,
  GBK, Big5, EUC-KR. Other names work too: `sjis`, `cp932`, `ibm866`, `windows-1251`, `gb2312`, …
  CP852 is a table of ours; `TextDecoder` has the rest of the new ones.
- **What it changes:** names without the UTF-8 flag, even if they happen to be valid UTF-8. Flagged names and Info-ZIP's Unicode field stay as they are.
- **Passwords:** one that isn't ASCII is tried in the chosen page too, and in its partner: CP866 with Windows-1251, CP852 with Windows-1250.
  Programs on one Windows use either. So `-O cp866` opens a zip locked with `Пароль` in Windows-1251.
  Nothing in the browser encodes to these pages, so `passwordBytes` decodes every byte pair once and looks the character up.
- **The status line** says which page was used, and that it was a guess. It also says when the chosen page had nothing to do.
- **Not remembered** for the next visit: it would garble the next zip. Changing it opens the zip again.

Tests: area `zip` has zips made by hand, for names in each page and for passwords in most, and checks the option in the panel.
The encoder was also compared with Python's, in Node. In Shift-JIS a few hundred characters have two codes, and we write the one Windows does, not Python's.
Areas run: zip, files, shell, lazy, csp, url, viewer. The full suite wasn't run.

Not done: Greek, Turkish, Hebrew, Arabic and Thai pages. The hint about `-O` for a wrong password came later:
[2027-01-01-unzip-password-hint.md](2027-01-01-unzip-password-hint.md). AES passwords in a code page use the same code but have no test. Nothing was tried on a zip made by a real Windows. Chrome and Safari are untested.
