# 2026-11-23: technical-drawing rules; file names view and use

- **Rules.** `style.css`: 2px solid lines (`--line`, colour `--rule`
  #34503a) between sections and sub-sections, edge to edge, meeting in
  T-junctions like a drawing. The header (`<header class="head">`: banner
  and motd) is ruled off across the page. On wide screens `#out`'s left
  border is the column divider; `body` is a flex column and `.layout` fills
  it, so the divider runs to the foot of the page. The left column is three
  cells, each closed by a rule: drop zone, file viewer (when open), and
  `.console` (prompt, options popup, hint). On the right, an op's `.desc`
  closes its title strip, and the "made" list (`.products`) and the viewer
  each have a rule above.
- Spacing moved from margins between blocks to padding inside cells, so the
  rules touch. Rules inside a padded cell span it with
  `margin-inline: -var(--pad)`. `body` lost its padding and its 100ch cap.
- The drop zone's dashed box is gone (it is a cell now); dragging over it
  tints the cell and draws a dashed outline inside it.
- The options popup lost its side borders: rules above and below, across the
  left column.
- Lines inside content (table heads, input underlines, the file-list head)
  stay 1px dashed, so structure and content read apart.
- **File list.** `[view]` and `[use]` are gone. The file's name is a button
  (`pick` in `app.js`): one click opens it in the viewer and hands it to the
  running op. The row is marked `.picked` / `aria-current` until another is
  clicked; it's toggled in place so keyboard focus stays on the name.
