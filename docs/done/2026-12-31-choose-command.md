# A list of commands for a dropped file

A file dropped before any command was chosen went straight to a command the
page picked: an image went to `zip`. Now the page asks.

## What
- Files that come while no command is running (a drop, the chooser, a URL, a click on a
  name in the list) bring up the commands that can take them, in the output
  area, laid out like `help`. What opens the file is first: `backup.dat` holding a
  .tar.gz shows `untar` under "opens it:", then `gunzip`, `zip`, `hash` and so on.
- Only commands that work on those files are there. A text file has no
  `convert`, a still image no `frames`, two files no `gzip`.
- The command clicked, or typed, gets the files.
- With a command running, or `open`, nothing changed.

## How
`chooseOp` / `runWaiting` in `app.js`, `opsFor` in `core/files.js`, and
`input.images` / `input.orSeveral` in the registry for `animate`, `sheet` and
`pdf`. See [../ref/command-line.md](../ref/command-line.md), "Choosing a command for dropped files".

## Tests
`opsFor` on a text file, an archive, images and mixed lists; `shellTests` drops
files, picks, types, removes and clears; `urlTests` picks `unzip` for a fetched zip.

## Not done
- Several files are judged by name only (as for routing), so images with the wrong
  extension don't bring up `pdf`. It still works when typed.
- An OpenRaster / Krita image is a zip too, but `unzip` isn't listed for it. Typed, it gets the file.
