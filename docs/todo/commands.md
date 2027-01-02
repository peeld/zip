# Command line: next steps

How the shell works now: [../ref/command-line.md](../ref/command-line.md).

In rough priority order:

- [ ] Pasting ([../done/2027-01-01-clipboard.md](../done/2027-01-01-clipboard.md)). Left:
  - Text on several lines, or any text pasted outside a field, as a file: `pasted-1.txt`, or `.svg`. The
    existing sniffing offers `unhex` and `uudecode`; base64, `data:` URLs and checksum lists need spotting.
  - A `[paste]` button (`navigator.clipboard.read()`), for phones. The browser may ask first.
  - `[copy]` for TIFF, TGA, QOI, PPM and ICO, through `lib/image.js`.
- [ ] More options ([../done/2026-11-21-more-options.md](../done/2026-11-21-more-options.md),
  [../done/2026-11-21-hex-range-check.md](../done/2026-11-21-hex-range-check.md),
  [../done/2026-11-21-tar-format.md](../done/2026-11-21-tar-format.md)):
  `tar` / `cpio` compressors past gzip, once there are writers.
- Done: settings and history kept across visits, and `reset`
  ([../done/2026-11-21-remember-settings.md](../done/2026-11-21-remember-settings.md)).
  Left: a `history` command to list them; sync between open tabs (the
  `storage` event) if two tabs fighting over settings turns out to matter.
- Done: options in `#<id>` links
  ([../done/2026-11-21-option-links.md](../done/2026-11-21-option-links.md)).
- Done: Tab completes `help <arg>` (commands and groups) and `reset <cmd>`.
- [ ] `help <cmd>`: an optional `usage` string per op for longer text, and a
  `man` alias.
- Done: aliases per op, with preset words (`sha256sum` = `hash sha256`, `xxd`,
  `base32`, `topng`, …: [../ref/command-line.md](../ref/command-line.md), "Commands").
- [ ] **Say where dropped files went** when routing switches op (e.g. a
  muted `3 files -> zip` line), if users find the switch surprising.
- [ ] Optional: `theme` command (green/amber/paper), saved in localStorage.
