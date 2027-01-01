# 2026-12-31: `pdf` paints the page white

`pdf letter` made a Letter page, but only the image was drawn on it. The rest was
bare, which some programs show as clear, or crop off, so the page looked as
small as its image.

- **What.** With a paper size or a margin, the whole page is painted white, then the
  image goes on top. `pdf letter` with a 400 × 300 image is a 792 × 612 point page, white above and
  below the image. At `fit` with no margin the image is the whole page, so nothing is painted.
- **How.** `pdfPlan` marks those pages `white`; `writePdf` in `lib/pdf.js` draws a
  rectangle first.

Tests: the painted rectangle is the size of the page on A4, both ways up, and absent at
`fit`. By hand, `pdf letter` in the whole app: Ghostscript drew the area around the image
clear before, and white now. All tests pass: 2272 passed, 0 failed, 2 skipped.
