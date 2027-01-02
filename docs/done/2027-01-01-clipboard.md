# 2027-01-01: pasting files, and copying what's made

Paste a screenshot, crop it, copy it back: nothing needs saving on the way.

- **Pasting** (`core/clipboard.js`, `app.js`): a picture, or files copied in the
  file manager, arrive like dropped ones. Pictures are named `pasted-1.png` and so on.
  URLs go to the prompt, and are fetched on Enter.
- **Copying** (`core/clipboard.js`, `core/products.js`): a `[copy]` link on made
  files that are text or a picture. Pictures go as PNG. A line under the list says how it went.
- The rules are in [../ref/command-line.md](../ref/command-line.md), "The clipboard".
- No change to the CSP. Pasting needs no permission, and copying only needs the click.

## Tests
- Area `clipboard` (`clipboardTests` in `test/zip-test.js`). Firefox's `ClipboardEvent` constructor takes no
  `clipboardData`, so the tests put it on a plain event; `navigator.clipboard.write` is a stand-in.
- By hand, once, in headless Firefox 162 with real clicks and keys: `convert gif`, `[copy]`,
  then Ctrl+V at the prompt and on the page.

## Not done
- Pasted text as a file, and a `[paste]` button: done since, in [2027-01-01-paste-text.md](2027-01-01-paste-text.md).
- Not tried: Chrome, Safari, and files or folders copied in a real file manager.
