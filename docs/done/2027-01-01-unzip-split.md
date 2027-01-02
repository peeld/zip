# 2027-01-01: unzip: split zips, .z01 and so on (lib/zip.js, core/files.js)

Drop `pics.z01`, `pics.z02`, … and `pics.zip` (what `zip -s` and WinZip make) and `unzip` opens them as one archive, `pics.zip`. Before, only
the `.zip` opened, and it failed with "Corrupt central directory" or a bad header. How it works: [../ref/formats.md](../ref/formats.md),
"Split zips", and [../ref/command-line.md](../ref/command-line.md), "Split files".

- **The shell joins them**, as it does `.7z.001` and RAR sets: in any order, together or one at a time.
- **Every missing part is named**, the last ones too, because the `.zip` says how many there are: "pics.zip is split, and not all of it is here: add .z02 too."
- **The `.zip` alone** says "this is the last of the 4 parts of a split zip: add the others too (.z01 to .z03)".
- **Parts of any size**, ZIP64 and encrypted sets work, and every method `unzip` reads. Checksums are still checked.
- **`file`** and the list of commands say "Zip archive, 8 files, in 8 parts".
- While `unzip` runs, the file chooser offers `.z01` to `.z99`, and `.001` to `.099` for a zip that 7-Zip cut up.

Tests: area `zip` has three sets made by Info-ZIP's `zip -s 64k` (plain, ZIP64, encrypted), and one by hand with uneven parts, a central
directory that crosses between two, and part numbers in the ZIP64 field; 7-Zip finds no fault with it. Area `files` has the names, area `shell`
drops parts on the real page. The `shell` stage had grown to its limit of 30 seconds, nearly all short waits, so it has 60 now.
Areas run: zip, files, shell, rar, 7z, csp, url, lazy, viewer, images. The full suite wasn't run.

By hand in Node: 1,500 damaged copies of a set gave an error or the right bytes each time.

Not done: a split zip whose parts were joined with `cat` isn't read, because where each part started is lost; the message says so. `zip` doesn't write split
archives. No set made by WinZip was at hand. Chrome and Safari are untested.
