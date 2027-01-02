# 2027-01-01: split files, `.7z.001` and so on (app.js, core/files.js)

Drop `backup.7z.001`, `backup.7z.002`, … and `un7z` opens the whole archive. Before, the first part said "cut off", and
several went to `zip`. How it works: [../ref/command-line.md](../ref/command-line.md), "Split files".

- **The shell joins the parts**, not `un7z`: such a split is only the file cut into pieces. So a `.zip.001` or a
  `.tar.gz.001` works too, and no command needed new code.
- **Parts can come in any order**, together or one at a time. A gap is named: "backup.7z is split, and not all of it
  is here: add .002 too."
- **`hash`, `zip` and the other commands that take any file** still get the parts as they are.
- **The file chooser** offers `.001` to `.099` while `un7z` runs, and takes several files.

Tests: area `files` has the rules for what a set is. Area `shell` drops parts on the real page: with one missing, all of them,
one at a time with `un7z` running, `open` with one part's name, `hash`, and two GIFs that only look like parts.
Areas run: files, 7z, shell, url, lazy, csp, zip. The full suite wasn't run.

By hand in Node: a .7z and a .zip split by 7-Zip 21.07, and an encrypted .7z with parts of two sizes by p7zip 16.02. The
.7z's files were all decoded; for the other two, only the list was read.

Not done: parts given as URLs are joined as they arrive, but there's no test for that. RAR's and zip's own ways to split
(`.part01.rar`, `.z01`) aren't read. Chrome and Safari are untested.
