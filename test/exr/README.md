OpenEXR images in PIZ compression, to check `lib/piz.js` with: `exr_file` in
`test/run_tests.py` can't write PIZ, so OpenEXR's own library (3.4.3) did.
What's in each, and what it should look like, is in `piz_files` there.

To make them again, write each one uncompressed with `exr_file(parts)`, then
save it as PIZ with `topiz.cpp`. Build that with OpenEXR 3 and Imath:

    g++ -std=c++17 topiz.cpp -o topiz $(pkg-config --cflags --libs OpenEXR)
    ./topiz plain/piz.exr piz.exr

- `piz`: 16-bit RGBA. `piz-tiles`: 64 × 40 tiles, 16 and 32-bit channels together.
- `piz-chroma`: brightness, and colour for every second pixel each way.
- `piz-wide`: over 16384 different values in a block, which uses the other wavelet.
- `piz-parts`: two parts, one of whole numbers and one all 0.

The library stores a block as it is when PIZ wouldn't make it smaller, so keep
the pictures smooth: the last block of `piz`, `piz-chroma` and `piz-wide` is stored that way.
