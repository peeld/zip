# 2026-12-26: encrypted zips in unzip (lib/zipcrypt.js)

The "zip: encryption" row of Tier 2 in [../todo/new-ops.md](../todo/new-ops.md),
reading only. How it works: [../ref/formats.md](../ref/formats.md), zip,
"Encryption".

- **`lib/zipcrypt.js`** (~250 lines, ours): ZipCrypto, AES encryption from
  FIPS-197 (T-tables; CTR mode only needs the encrypt direction), WinZip's
  little-endian CTR, streaming HMAC-SHA1 and PBKDF2 on `lib/hash.js`'s SHA-1.
  `crypto.subtle` does the PBKDF2 when it's there. Its AES-CTR can't be
  used, because its counter is big-endian.
- **zip:** `readZip` gives encrypted entries `encryption` ('ZipCrypto',
  'AES-256', … or 'strong'), with the real method from the AES extra field.
  `openEntry` / `peekEntry` / `entryBlob` take `{ password }` and check it
  before any data is read. Decryption and decompression run together in the
  `zip` worker task. `entryBlob` no longer goes through `Response`, which in
  Firefox hid the stream's error behind an AbortError.
- **UI:** `archiveOp` shows a password field when the reader says some
  entries are `encrypted`. A view, save or extract that needs the password
  focuses the field, and Enter there tries it again. "Extract all" tries the
  password on one file before it writes anything.
- **Speed (Node):** ZipCrypto ~110 MB/s, AES-CTR ~75 MB/s, HMAC-SHA1
  ~160 MB/s.
- **Not done:** writing encrypted zips, Windows code-page passwords,
  streaming xz / zstd entries under encryption (follow-ups in the todo).
- **Tests:** Info-ZIP `zip -P`, 7-Zip ZipCrypto and AES-128 / 192 / 256 over
  deflate, store, Deflate64, bzip2, LZMA and xz, AE-1, a bad CRC, a tampered
  MAC, hand-built ZipCrypto (zstd, mixed, UTF-8 password), strong
  encryption, test vectors, the unzip panel. 1431 pass.
