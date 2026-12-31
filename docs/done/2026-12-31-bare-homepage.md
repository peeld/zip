# A bare home page

The page drew all its rules before anything had happened. Now it starts as a
clean terminal, and rules appear with what they divide.

## What
- Start: one line (`drop files here or [choose files] [choose folder]`),
  the CMD banner, "files are processed in your browser, never uploaded.", a
  `help` link and the prompt. One column, no rules. The banner is in the terminal's column, so
  the split with output runs the full height of the window.
- When the page opens, that first line is in a bordered frame in the middle of the
  window, under "View, Extract, Compress files. All work done in the browser, not uploaded". `[x]`, a click outside or Escape closes it and shows the line at the top;
  so does running a command or opening a file.
- Output (`help`, a command, an error) opens on the right with a rule between,
  or under the prompt below 1100px. The file list, viewer and network frames
  bring their own rule.
- `clear` takes the banner away too, as part of the screen, down to one line
  and the prompt. The file list, a fetch still going and the up / down history stay.
- The site is now cmd.zip.media (zip.media is a site of its own that lists it):
  the title, canonical link, social tags and structured data say so. The
  localStorage key is still `zipmedia`, and FLAC files we write still name
  `zip.media` as the maker.
- `help` starts with how to use it, and long lines wrap under their own column.
- `info` (what this is), `thanks` (credits) and `eula` (short terms) are new built-ins.

## How
`screen()` in `app.js` toggles `body.open`; `style.css` draws the columns
and the divider only then. `clearScreen()` does `clear`. The link
says "choose files", not "upload", because nothing is uploaded. The text of `info`,
`thanks` and `eula` is in `core/about.js`.

## Tests
`shellTests` checks which rules are drawn at the start, with `help` wide and
narrow, and after `clear`, and the ways to close the opening frame. `urlTests` checks what `cls` closes and keeps.

## Not done
- Old `zip.media/#convert?to=webp` links need forwarding by the new zip.media page.
- No lawyer has read the `eula`.
