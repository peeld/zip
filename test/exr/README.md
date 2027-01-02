OpenEXR images in PIZ and DWA compression, to check `lib/piz.js` and `lib/dwa.js` with:
`exr_file` in `test/run_tests.py` can't write those, so OpenEXR's own library (3.4.3) did.
What's in each, and what it should look like, is in `piz_files` and `dwa_files` there.

To make them again, write each one uncompressed with `exr_file(parts)`, then
save it as PIZ with `topiz.cpp` (or `-dwaa`, `-dwab`). Build that with OpenEXR 3 and Imath:

    g++ -std=c++17 topiz.cpp -o topiz $(pkg-config --cflags --libs OpenEXR)
    ./topiz plain/piz.exr piz.exr
    ./topiz -dwaa plain/dwaa.exr dwaa.exr

- `piz`: 16-bit RGBA. `piz-tiles`: 64 × 40 tiles, 16 and 32-bit channels together.
- `piz-chroma`: brightness, and colour for every second pixel each way.
- `piz-wide`: over 16384 different values in a block, which uses the other wavelet.
- `piz-parts`: two parts, one of whole numbers and one all 0.

- `dwaa`: 16-bit RGB in rows (Huffman), and a Z. The tests also make an old version 1 file of it.
- `dwaa-tiles`: 32-bit RGBA in tiles (Deflate), and whole numbers.
- `dwab`: brightness and alpha, over more than one block of 256 rows. `dwab-chroma`: as `piz-chroma`.

The library stores a block as it is when PIZ wouldn't make it smaller, so keep
the pictures smooth: the last block of `piz`, `piz-chroma` and `piz-wide` is stored that way.
