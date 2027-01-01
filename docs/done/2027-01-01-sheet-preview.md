# 2027-01-01: `sheet` shows a preview

`sheet` shows the contact sheet under its panel before [ Create sheet ] is
clicked, and draws it again when the files or an option change.

- **What it shows.** The sheet itself, drawn by the same `drawSheet`, so the
  columns, labels, background and "can't read" boxes are the real ones. JPEG
  and WebP quality isn't shown: the preview is a PNG.
- **Big sheets.** At most 100 tiles and about 4000 pixels down, and no wider than 1200
  pixels (`previewPlan` in `lib/sheet.js`). It then says "preview: the first 96 of
  300 tiles". A long preview scrolls.
- **Changing an option is quick.** Images are decoded once, to small copies
  (the `thumb` task, two at a time) kept for as long as the file is. Larger
  tiles may need sharper copies. `drawSheet` gets the real `sizes`, as images
  are never made bigger and a copy is smaller than its image. In Firefox, 24
  generated 12-megapixel JPEGs took 1.3 s, and 0.3 s after an option changed.
  Frames, pages and layers are read from the file each time.
- **When it's drawn** (`core/pack.js`, `preview`): 0.25 s after the last change, one
  at a time, and only while the panel can be seen. The shell sends the file
  list to panels that are off the page too. Any pack op can have one.

Tests, in the `images` area: the cut-down plan; nothing drawn off the page; the
preview's pixels against the PNG that's made; an option change; frames; none
when there's nothing to make. The full suite wasn't run.

Not done: previews for `animate` and `pdf`.
