# 2027-01-01: dates from .rar, .lzh and .cab files (lib/dostime.js)

"All as a zip" gave every file from these the archive's own date, as our readers skipped theirs. Now each entry has its `mtime`,
and a .rar or .lzh made on Unix its permissions (`mode`), so a script still runs once it's out of the zip.

- DOS dates (.cab, RAR 4, old .lzh) have no time zone: they're read as local time, as other programs do.
- A date that's missing, zero or cut short is no date: the file gets the archive's.
- The details are in [../ref/formats.md](../ref/formats.md), under each format.

Tests: each way to write a date, by hand (`rar-dates5.rar`, `dates.lzh`), and archives by RAR itself. Areas run: rar, lha, cab, sfx, zip. The full suite wasn't.

By hand: compared with 7-Zip on the test files and 470 entries of real .rar files. One real one differs, by the odd second RAR 4 keeps apart.
`unrar lt` was asked where 7-Zip had no date or was an hour out, and agreed with ours on those looked at.

Not done: dates in the listing; the odd second in RAR 4; a symbolic link in a .zip, which is listed as a file with its target as the text.

## Permissions in .zip and .7z

Added after: both formats keep a Unix mode in the top half of a file's attributes. A .zip says which system made each entry, and a .7z
has a flag for it, so what Windows programs leave there isn't taken for one. Tests: `modes.zip` and `modes.7z`, by hand. Areas run: 7z, zip, sfx, tar, rar.
