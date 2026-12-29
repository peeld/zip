# 2026-12-28: `open` / `file` offer `frames`; `convert -f` takes a layer

The end of step 4 of phase 7 in [../todo/images.md](../todo/images.md).

```
> open
poster.psd: Photoshop image, 48 × 32, 5 layers -> frames
or: convert (to another format)

> open
dance.gif: GIF image, 64 × 48, with alpha, animated -> convert
or: frames (its frames as separate images)
```

- **Routing.** A layered file (OpenRaster, Photoshop) opens in `frames`: its
  layers are the likely reason to open one. An animation, a multi-page TIFF
  or an ICO with several sizes still opens in `convert`. Either way a line
  offers the other command, and `file` lists both under "opens with". A
  flattened PSD and a Krita file (its layers aren't read) go to `convert`
  alone. Drops with nothing running are as before: an image goes to `zip`.
- **How.** `describeFile` (`lib/fileinfo.js`) also gives `several`: 'layers',
  'frames', 'pages', 'sizes' or null. An op's registry `input.several` says
  whether it comes first or is only offered, and `openersFor`
  (`core/files.js`) puts the two in order. A layered file whose merged image
  can't be read still counts as layers.
- **`convert -f <layer>`**: a number (1 is the bottom layer; the merged image
  isn't counted), `last` (the top one), `merged`, or a name: the path
  (`Shapes/Ink`) or its last part, in any case. A name two layers share is
  refused with their numbers. `pickLayer` in `lib/frames.js`. The layer is
  alone at its place on the canvas, as `frames` gives it, and the line says
  what isn't applied: "only layer 2 of 5 (Shapes/Ink ✓) is kept; its 75%
  opacity, multiply blending, mask not applied".
- **A file with no merged image** (a PSD saved without "Maximize
  compatibility", an old OpenRaster file) is still refused without `-f`, but
  the message now says `-f` picks a layer, and that works.

Tests: `openersFor` for each kind, `several` for twelve fixtures, `pickLayer`
(numbers, names, a shared name, past the end), and `convert -f` on
`layers.psd`, `nocompat-layers.psd` and `stack.ora`, each PNG compared with
the layer placed by Pillow (`verify_convert_layers`). In the shell: `open`
with a GIF and a PSD, the offered command, and `file`'s two buttons.
All tests pass: 0 failed, 1 skipped (no `lzip` tool).

Not done: `-f` ranges (they wait for animated output), Krita layers, layer
masks. A TIFF whose first page can't be decoded isn't offered `frames`. Only
Firefox has run it.
