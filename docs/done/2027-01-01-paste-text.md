# 2027-01-01: pasting text as a file, and a [paste] button

Copy some base64 out of a mail, paste it, and `unbase64` is offered: no file to make first.

- **What it is** (`lib/textkind.js`): base64, hex, uuencoded, SVG, a checksum list, or only text. The answer is a file
  extension (`pasted-1.b64`), which is what the commands already go by. A paste has to be answered
  at once, so this loads with the page; it has no imports. `lib/magic.js` takes its uuencode, hex and SVG patterns from it.
- **Where it goes** (`core/clipboard.js` `pastedText`, `app.js` `takePaste`): text becomes a file; a single hash goes to the prompt as
  `hash --check …`. What's taken at the prompt itself is narrower, so that commands can still be pasted.
- **`[paste]`** (`readClipboard`): in the line at the top and in the opening frame.
- The rules are in [../ref/command-line.md](../ref/command-line.md), "The clipboard".

## Tests
Area `clipboard`. `navigator.clipboard.read` is a stand-in. The layout was looked at in headless Firefox, 360 and 700 px wide.

## Not done
- base32, ascii85, quoted-printable and URL encoding aren't recognised: capitals alone could be base32. They're `.txt`, which `decode` doesn't take (it goes by `.b32`, `.qp`, …).
- PEM (`-----BEGIN CERTIFICATE-----`) is `.txt`: `unbase64` doesn't read the lines around it.
- Not tried: the real `[paste]` button's permission prompt, in any browser or on a phone.
