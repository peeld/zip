RAR archives made by RARLAB's own programs, to check `lib/rar.js` and
`lib/unrar.js` with: we have no packer, and won't write one. What `unrar` 6.11 makes of
their files is in `test/run_tests.py`, `RAR_FILES`.

- From libarchive's tests (`libarchive/test/test_read_format_rar*`, BSD licence, © Tim Kientzle,
  Andres Mejia, Grzegorz Antoniak and others): `solid5`, `blake2`, `arm`, `win5`, `set.part01` to `set.part04`, `set4.part1` to `set4.part3`,
  `best4`, `blocks4`, `win4`, `locked4`.
- From rarfile's tests (`test/files`, ISC licence, © Marko Kreen): `solid4`, `unicode4`, `copies5`,
  `hlink5`, `symlink5`, `locked5`, `lockedlist5`, `lockedlist4`, `rar2`.
