# Files for the `xz` and `7z` tests

Made by xz 5.8.5, as the liblzma in many systems is older than these filters (ARM64 came in 5.4, RISC-V in 5.6).
The content is made-up code from `branch_code(kind, 4003)` in `run_tests.py`.

- `arm64.xz`: `xz --arm64=start=4096 --lzma2=preset=6`
- `riscv.xz`: `xz --riscv=start=4096 --lzma2=preset=6`

`run_tests.py` also takes the LZMA2 data out of them for `branches.7z`.
