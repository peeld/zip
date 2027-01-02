# 2027-01-01: uncab: the cabs of a set (lib/cab.js, app.js)

Drop `setup1.cab`, `setup2.cab` and `setup3.cab` and `uncab` opens them as one archive. Before, each was opened alone, and a file that's
partly in another cab couldn't be extracted. How it works: [../ref/formats.md](../ref/formats.md), "cab", and
[../ref/command-line.md](../ref/command-line.md), "Split files".

- **The shell joins them**, as it does RAR sets and split zips: in any order, together or one at a time.
- **By their headers, not their names.** Cabs can be called anything, but each says which comes next. They can be in folders of their own, as on
  disks: `DISK1/setup1.cab`, `DISK2/setup2.cab`.
- **Some of a set still opens**, unlike a RAR set with a gap, as a cab can be read alone. The status line says what to add:
  "parts 1 to 2 of a set (setup3.cab after it: add it too)". Two that don't follow on from each other are refused, with the name of the next one needed.
- **`file`** and the list of commands say "Microsoft Cabinet archive (.cab), 26 files, MSZIP, in 3 parts".

Tests: area `cab` has three sets built by hand (MSZIP, LZX, and one that mixes MSZIP and stored), with files in three cabs and blocks cut in two. 7-Zip
agrees on all of them, and cabextract on the one it can read. Also sets with a part missing, damaged, out of order or from another set.
Area `shell` drops cabs on the real page. Areas run: cab, rar, sfx, 7z, lha, files, lazy, csp, zip, shell, url. The full suite wasn't run.

By hand in Node: a real set of three, each in its own folder (26 files, MSZIP): the same bytes as cabextract. And 2,400
damaged copies of the test sets: always an error or the right bytes, and no hang. They turned up an older bug in `lib/offload.js`: closing a decoder
that had read ahead into an error left an unhandled rejection in the console. Fixed.

Not done: a set that starts inside a self-extracting .exe, the cab inside an .msi, Quantum. Chrome and Safari are untested.
