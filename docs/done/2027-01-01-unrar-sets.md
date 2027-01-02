# 2027-01-01: unrar: sets of parts (lib/rar.js, core/files.js)

Drop `pics.part1.rar`, `pics.part2.rar`, … and `unrar` opens them as one archive, `pics.rar`. Before, each was opened alone, and a file
split between two said "partly in another part of the set". How it works: [../ref/formats.md](../ref/formats.md), "RAR", and
[../ref/command-line.md](../ref/command-line.md), "Split files".

- **Both ways to name them:** `a.part1.rar` (or `.part01.rar`), and the older `a.rar`, `a.r00`, `a.r01`, …
- **The shell joins them**, as it does `.7z.001`, so they can come in any order, together or one at a time. A gap is named:
  "pics.rar is split, and not all of it is here: add .part2.rar too." A missing last part is noticed by `unrar`: "the next part is missing: add it too".
- **Solid and encrypted sets** work, and those with an encrypted list of files. Each checksum is still checked.
- **`file`** and the list of commands say "RAR archive, version 4, 1 file, stored, in 3 parts".

Tests: area `rar` has two sets made by RAR (versions 4 and 5, one solid), and five built by hand, four of them encrypted; `unrar` 6.11
agrees on every file. Also sets with a part missing, damaged, out of order or from another set. Area `files` has the names, area `shell` drops
parts on the real page. Areas run: rar, files, shell, 7z, lazy, csp, url. The full suite wasn't run.

By hand in Node, against `unrar` 6.11: all nine sets in libarchive's and rarfile's tests (3 to 10 parts): the same bytes.
And 2,352 damaged copies of the test sets: always an error or the right bytes, and no hang.

Not done: an encrypted set made by RAR itself wasn't at hand. A self-extracting first part (`a.part1.exe`) isn't opened. Zip's own way to split
(`.z01`) isn't read. Chrome and Safari are untested.
