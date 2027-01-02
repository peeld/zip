# 2027-01-01: self-extracting .exe files (lib/sfx.js)

Drop a self-extracting `setup.exe` and it opens in the command that reads the archive in it: `unzip`, `un7z`, `unrar`, `unlha` or `uncab`.
Before, no command took it. The program is never run, only searched. How it works: [../ref/formats.md](../ref/formats.md), "Archives in programs".

- **Windows, DOS and Linux programs**, with the archive after the program, or a cab inside it (Microsoft's IExpress).
- **`file`** and the list of commands say "PE32 executable (GUI), x86 (i386), for Windows; holds a RAR archive, version 4, 3 files, stored + normal".
  The command's status line says "Inside a program, which isn't run".
- **A RAR set can start with one:** `a.part1.exe`, `a.part2.rar`, …
- **`unzip` reads a zip with anything in front of it**, whether its offsets count that or not (`cat program a.zip`, or after `zip -A`).
- An ordinary program stays one: `file` says what it is, and the commands for any file (`hash`, `zip`) take it. They take a self-extracting one too.
- The file chooser offers `.exe` while one of the five commands runs.

Tests: a new area, `sfx`: each kind of archive behind a made-up program that's full of false signatures, one made by 7-Zip itself, headers that lie,
files cut off, and a file of nothing but signatures. Area `shell` drops a RAR set that starts with an `.exe`. Areas run: sfx, zip, 7z, xar, rar, cab, lha,
squashfs, files, shell, lazy, csp, url, viewer, iso. The full suite wasn't run.

By hand in Node: 7,673 programs and libraries on this machine, and no false find (the slowest took 0.13 s). Two self-extracting files made by RAR (4 and 5), from
libarchive's tests, give the same bytes as `unrar`. 1,500 damaged copies of one gave no exception.

Not done: installers with a format of their own (NSIS, Inno Setup, InstallShield), an .msi, macOS programs, shell scripts with an archive at the end (makeself), and
older RAR sets that start with `a.exe` and go on in `a.r00`. No real self-extracting file by WinZip, IExpress or LHA was at hand. Chrome and Safari are untested.
