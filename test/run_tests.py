#!/usr/bin/env python3
"""Run the lib/, core/ and op tests in headless Firefox.

    python3 test/run_tests.py                 everything
    python3 test/run_tests.py viewer          one area (test/areas.json), or several
    python3 test/run_tests.py crop archives   a command's area, or a group of them
    python3 test/run_tests.py --list          the areas

Generates fixture zips with Info-ZIP `zip` and Python's zipfile, serves the repo
on localhost, loads test/zip-test.html in headless Firefox, then verifies the
zips the browser wrote with zipfile and `unzip -t`.
"""
import base64
import binascii
import bz2
import collections
import ctypes
import ctypes.util
import concurrent.futures
import functools
import gzip
import hashlib
import heapq
import hmac
import http.server
import io
import itertools
import os
import json
import lzma
import math
import quopri
import random
import re
import shutil
import struct
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import zipfile
import zlib
from urllib.parse import quote, quote_plus, unquote
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TIMEOUT = 480  # seconds, for all the browser tests: a CI runner has half the cores of a desktop, and needs over 180

SOURCES = {
    "hello.txt": b"hello world\n" * 1000,
    "empty.txt": b"",
    "random.bin": random.Random(1).randbytes(300_000),
    "photo.jpg": random.Random(2).randbytes(50_000),
    "dir/sub/nested.csv": b"a,b,c\n1,2,3\n" * 5000,
    "unicodé 名前.txt": "héllo wörld ✓\n".encode() * 100,
    # Byte 1000 falls inside the 3-byte "✓", to test the viewer's text cut-off.
    "split.txt": b"a" * 999 + "✓".encode() * 10,
}


def make_fixtures(work: Path) -> dict:
    src = work / "src"
    for name, data in SOURCES.items():
        p = src / name
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(data)
    names = list(SOURCES)
    zips = []

    subprocess.run(["zip", "-qr", str(work / "infozip.zip"), "."], cwd=src, check=True)
    zips.append({"file": "infozip.zip", "count": len(names), "check": names})

    # The same permissions as modes.7z, and one from macOS.
    with zipfile.ZipFile(work / "modes.zip", "w") as z:
        for name, system, attributes in (("run.sh", 3, 0o100755 << 16), ("own.txt", 3, 0o100600 << 16), ("windows.txt", 0, 0o100755 << 16 | 0x20),
                                         ("none.txt", 3, 0), ("mac.sh", 19, 0o100755 << 16)):
            i = zipfile.ZipInfo(name, (2024, 5, 6, 12, 30, 10))
            i.create_system = system
            z.writestr(i, b"hi\n")
            i.external_attr = attributes  # after writestr, which fills in a 0; it goes in the directory on close
    with zipfile.ZipFile(work / "python.zip", "w", zipfile.ZIP_DEFLATED) as z:
        for n in names:
            z.write(src / n, n)
    zips.append({"file": "python.zip", "count": len(names), "check": names})

    with zipfile.ZipFile(work / "python-zip64.zip", "w", zipfile.ZIP_DEFLATED) as z:
        for n in names:
            with z.open(n, "w", force_zip64=True) as f:
                f.write(SOURCES[n])
    zips.append({"file": "python-zip64.zip", "count": len(names), "check": names})

    with zipfile.ZipFile(work / "python-many.zip", "w", zipfile.ZIP_STORED) as z:
        for i in range(70000):
            z.writestr(f"m/{i}.txt", f"entry {i}\n")
        for n in names[:2]:
            z.write(src / n, n)
    zips.append({"file": "python-many.zip", "count": 70002, "check": names[:2]})

    zips += make_method_zips(work, src, names)
    crypt_zips = make_crypt_zips(work, src, names)
    split_zips = make_split_zips(work, src, names)
    name_zips, codepage_zips = make_name_zips(work), make_codepage_crypt_zips(work)

    # Flip a byte inside the compressed data of the only entry.
    with zipfile.ZipFile(work / "corrupt.zip", "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("hello.txt", SOURCES["hello.txt"])
    raw = bytearray((work / "corrupt.zip").read_bytes())
    raw[30 + len("hello.txt") + 5] ^= 0xFF
    (work / "corrupt.zip").write_bytes(raw)

    # gzip fixtures. GzipFile stores the file name (FNAME) and mtime in the header.
    with open(work / "named.txt.gz", "wb") as raw, gzip.GzipFile("hello.txt", "wb", fileobj=raw, mtime=1715000000) as g:
        g.write(SOURCES["hello.txt"])
    (work / "plain.gz").write_bytes(gzip.compress(SOURCES["random.bin"], mtime=0))  # no name in header
    (work / "multi.gz").write_bytes(gzip.compress(b"part one\n") + gzip.compress(b"part two\n"))
    # Like bgzip: many ~64 KB members (8 MB of text in all).
    rng = random.Random(3)
    words = [bytes(rng.choice(b"abcdefghij") for _ in range(rng.randint(2, 9))) for _ in range(500)]
    text = b" ".join(rng.choice(words) for _ in range(1_400_000))[:8 << 20]
    (work / "bgzf-like.txt").write_bytes(text)
    (work / "bgzf-like.gz").write_bytes(b"".join(gzip.compress(text[i:i + 65280]) for i in range(0, len(text), 65280)))
    bad = bytearray(gzip.compress(SOURCES["hello.txt"]))
    bad[-6] ^= 0xFF  # CRC in the trailer
    (work / "badcrc.gz").write_bytes(bad)

    # base64 fixtures. encodebytes wraps at 76 columns with a final newline, like GNU base64.
    rnd = SOURCES["random.bin"]
    (work / "random.b64").write_bytes(base64.encodebytes(rnd))
    (work / "random.w0.b64").write_bytes(base64.b64encode(rnd))
    (work / "random-url.txt").write_bytes(base64.urlsafe_b64encode(rnd[:1000]).rstrip(b"="))
    png = b"\x89PNG\r\n\x1a\n" + random.Random(4).randbytes(5000)
    (work / "png.bin").write_bytes(png)
    (work / "pixel.txt").write_bytes(b"  data:image/png;base64," + base64.b64encode(png) + b"\n")
    (work / "concat.b64").write_bytes(base64.encodebytes(b"ab") + base64.encodebytes(b"cde") + base64.encodebytes(b"f"))
    (work / "not.b64").write_bytes(b"<html>hello</html>")
    make_uu_fixtures(work, png)
    make_hex_fixtures(work)
    make_textenc_fixtures(work)

    tars = make_tar_fixtures(work, src)
    hashes = make_hash_fixtures(work, src)
    ars = make_ar_fixtures(work, src)
    cpios = make_cpio_fixtures(work, src)
    make_wasm(work)
    has_brotli = make_brotli_fixtures(work, png)
    zlibs = make_zlib_fixtures(work, text, png)
    # Each of these writes files of its own, so they run side by side: the slowest first.
    with concurrent.futures.ProcessPoolExecutor(4) as pool:
        lhas = pool.submit(make_lha_fixtures, work)
        xzs = pool.submit(make_xz_fixtures, work, src, text, png)
        rars = pool.submit(make_rar_fixtures, work)
        cabs = pool.submit(make_cab_fixtures, work, src)
        inflates = pool.submit(make_inflate_fixtures, work, text)
        zstds = pool.submit(make_zstd_fixtures, work, src, text, png)
        sevenzips = pool.submit(make_7z_fixtures, work, src)
        compresses = pool.submit(make_compress_fixtures, work, src, text, png)
        lz4s = pool.submit(make_lz4_fixtures, work, src, text, png)
        lzips = pool.submit(make_lzip_fixtures, work, src, text, png)
        lzops = pool.submit(make_lzop_fixtures, work, src, text, png)
        xars = pool.submit(make_xar_fixtures, work, src)
        bzip2s = pool.submit(make_bzip2_fixtures, work, src, text, png)
        isos = pool.submit(make_iso_fixtures, work, src)
        udfs = pool.submit(make_udf_fixtures, work, src)
        sqfs = pool.submit(make_squashfs_fixtures, work)
        images = pool.submit(make_image_fixtures, work)
        unpdfs = pool.submit(make_unpdf_fixtures, work)
        pool.submit(make_pdfpages_fixtures, work).result()
    lhas, xzs, cabs, inflates, zstds, sevenzips, compresses, lz4s, \
        lzips, lzops, xars, bzip2s, isos, udfs, sqfs, images, unpdfs, rars = (f.result() for f in (
            lhas, xzs, cabs, inflates, zstds, sevenzips, compresses, lz4s,
            lzips, lzops, xars, bzip2s, isos, udfs, sqfs, images, unpdfs, rars))
    sfx = make_sfx_fixtures(work)
    (work / "manifest.json").write_text(json.dumps({"zips": zips, "tars": tars, "ars": ars, "cpios": cpios, "sources": names,
                                                    "long": LONG, "hashes": hashes, "brotli": has_brotli, "xzs": xzs,
                                                    "zstds": zstds, "lz4s": lz4s, "bzip2s": bzip2s, "inflates": inflates, "sevenzips": sevenzips, "lzips": lzips, "lzops": lzops, "xars": xars, "cabs": cabs, "lhas": lhas, "rars": rars, "compresses": compresses, "squashfs": sqfs,
                                                    "images": images, "isos": isos, "udfs": udfs, "unpdf": unpdfs, "cryptZips": crypt_zips, "splitZips": split_zips, "nameZips": name_zips, "codepageZips": codepage_zips, "sfx": sfx, "zlibs": zlibs}))
    return {"zips": zips}


def hand_zip(path: Path, items: list):
    """A zip built by hand, for methods Python's zipfile can't write. items: [(name, data, method, packed bytes[, extra field])].
    A name given as bytes is written as it is, without the UTF-8 flag."""
    out, cd = bytearray(), bytearray()
    for name, data, method, packed, *extra in items:
        flags = 0x800 if isinstance(name, str) else 0
        n, crc, x = name.encode() if flags else name, zlib.crc32(data), b"".join(extra)
        cd += struct.pack("<IHHHHHHIIIHHHHHII", 0x02014B50, 63, 63, flags, method, 0, 0x21, crc, len(packed), len(data),
                          len(n), len(x), 0, 0, 0, 0, len(out)) + n + x
        out += struct.pack("<IHHHHHIIIHH", 0x04034B50, 63, flags, method, 0, 0x21, crc, len(packed), len(data), len(n), 0) + n + packed
    path.write_bytes(bytes(out + cd + struct.pack("<IHHHHIIH", 0x06054B50, 0, 0, len(items), len(items), len(cd), len(out), 0)))


def make_method_zips(work: Path, src: Path, names: list) -> list:
    """Zips with bzip2 (12), LZMA (14), xz (95) and zstd (93) entries: Python's zipfile, the 7-Zip command line, and by hand."""
    zips = []
    for method, label in ((zipfile.ZIP_BZIP2, "bzip2"), (zipfile.ZIP_LZMA, "lzma")):  # Python's LZMA has the end marker (flag bit 1)
        with zipfile.ZipFile(work / f"python-{label}.zip", "w", method) as z:
            for n in names:
                z.write(src / n, n)
        zips.append({"file": f"python-{label}.zip", "count": len(names), "check": names})
    if find_7z():
        for m in ("XZ", "BZip2", "LZMA", "Deflate64"):
            out = work / f"cli-{m.lower()}.zip"
            # p7zip (CI's 7z) may not write every method into a zip: skip the ones it refuses.
            if subprocess.run([find_7z(), "a", "-tzip", f"-mm={m}", str(out), "."], cwd=src, capture_output=True).returncode == 0:
                zips.append({"file": out.name, "count": len(names), "check": names})
    hand_zip(work / "hand-xz.zip", [(n, d, 95, lzma.compress(d)) for n, d in SOURCES.items()])
    zips.append({"file": "hand-xz.zip", "count": len(names), "check": names})
    if shutil.which("zstd"):
        zst = lambda d: subprocess.run(["zstd", "-q", "-c"], input=d, capture_output=True, check=True).stdout
        hand_zip(work / "hand-zstd.zip", [(n, d, 93, zst(d)) for n, d in SOURCES.items()])
        zips.append({"file": "hand-zstd.zip", "count": len(names), "check": names})
    # Unsupported (PPMd), and a bzip2 entry with a flipped byte.
    hand_zip(work / "ppmd.zip", [("a.txt", b"abc", 98, b"\x07\x00junk")])
    bad = bytearray(bz2.compress(SOURCES["hello.txt"]))
    bad[len(bad) // 2] ^= 0x55
    hand_zip(work / "corrupt-bzip2.zip", [("hello.txt", SOURCES["hello.txt"], 12, bytes(bad))])
    return zips


def make_split_zips(work: Path, src: Path, names: list) -> list:
    """Split zips (a.z01, a.z02, …, a.zip): Info-ZIP's `zip -s`, plain, ZIP64 and encrypted, and one by hand with parts of
    uneven sizes, a central directory that crosses from one part to the next, and part numbers in the ZIP64 field.
    Each: { name, parts (files, in order), check, password }."""
    tree = work / "split-src"
    shutil.copytree(src, tree)
    (work / "big.bin").write_bytes(random.Random(7).randbytes(150_000))
    shutil.copy(work / "big.bin", tree)
    out = []
    for name, args in (("split", []), ("split64", ["-fz"]), ("splitenc", ["-P", "secret"])):
        subprocess.run(["zip", "-qr", "-s", "64k", *args, str(work / f"{name}.zip"), "."], cwd=tree, check=True)
        parts = sorted(p.name for p in work.glob(f"{name}.z[0-9]*")) + [f"{name}.zip"]
        assert len(parts) > 2
        out.append({"name": name, "parts": parts, "check": [*names, "big.bin"], "password": "secret" if args[:1] == ["-P"] else None})
    subprocess.run(["zip", "-qr", "-s", "50m", str(work / "unsplit.zip"), "."], cwd=src, check=True)

    parts, cd = [bytearray(b"PK\x07\x08")], []
    for i, n in enumerate(names):
        data, raw = SOURCES[n], n.encode()
        crc = zlib.crc32(data)
        cd.append(struct.pack("<IHHHHHHIIIHHHHHII", 0x02014B50, 45, 45, 0x800, 0, 0, 0x21, crc, len(data), len(data),
                              len(raw), 16, 0, 0xFFFF, 0, 0, 0xFFFFFFFF) + raw + struct.pack("<HHQI", 1, 12, len(parts[-1]), len(parts) - 1))
        parts[-1] += struct.pack("<IHHHHHIIIHH", 0x04034B50, 45, 0x800, 0, 0, 0x21, crc, len(data), len(data), len(raw), 0) + raw
        cut = len(data) * (i % 3) // 3  # the data of most files crosses into the next part
        parts[-1] += data[:cut]
        if i % 3:
            parts.append(bytearray())
        parts[-1] += data[cut:]
    cd_disk, cd_at = len(parts) - 1, len(parts[-1])
    parts[-1] += b"".join(cd[:2])
    parts.append(bytearray(b"".join(cd[2:]) + struct.pack("<IHHHHIIH", 0x06054B50, len(parts), cd_disk, len(cd) - 2, len(cd), len(b"".join(cd)), cd_at, 0)))
    files = [f"splithand.z{i + 1:02}" for i in range(len(parts) - 1)] + ["splithand.zip"]
    for f, p in zip(files, parts):
        (work / f).write_bytes(p)
    out.append({"name": "splithand", "parts": files, "check": names, "password": None})
    return out


def make_name_zips(work: Path) -> list:
    """Names without the UTF-8 flag: [{file, names}]. The names are what the reader should give."""
    def unicode_path(raw: bytes, name: str, crc=None) -> bytes:
        body = struct.pack("<BI", 1, zlib.crc32(raw) if crc is None else crc) + name.encode()
        return struct.pack("<HH", 0x7075, len(body)) + body
    zips = []

    def add(file, names, items):
        hand_zip(work / file, [(raw, b"x\n", 0, b"x\n", *extra) for raw, *extra in items])
        zips.append({"file": file, "names": names})
    for cp, names in (("cp437", ["Ñandú/", "Ñandú/café.txt", "Größe ½.txt", "plain.txt"]),
                      ("cp850", ["CAFÉ.txt", "Ágata.txt", "Søren.txt", "São João/", "Ýmir.txt"]),
                      ("cp1252", ["Ágata.txt", "Ärger.txt", "über.txt"])):
        add(f"names-{cp}.zip", names, [(n.encode(cp),) for n in names])
    add("names-utf8-noflag.zip", ["café ✓.txt", "名前.txt"], [("café ✓.txt".encode(),), ("名前.txt".encode(),)])
    # Info-ZIP's Unicode path field, one whose CRC is wrong (the entry was renamed), and one that is cut off.
    add("names-7075.zip", ["名前.txt", "b.txt", "c.txt"], [
        (b"#U540d.txt", unicode_path(b"#U540d.txt", "名前.txt")),
        (b"b.txt", unicode_path(b"b.txt", "old ✓.txt", crc=1)),
        (b"c.txt", unicode_path(b"c.txt", "✓✓✓")[:-4])])
    # Pages that are only read when chosen (--names). The Shift-JIS one has a backslash byte (表) and the last name is flagged as UTF-8.
    for page, cp, names in (("cp852", "cp852", ["Łódź.txt", "Příliš/", "žluťoučký.txt"]), ("cp1250", "cp1250", ["Łódź.txt", "žluťoučký.txt"]),
                            ("cp866", "cp866", ["Привет/", "Привет/мир.txt"]), ("cp1251", "cp1251", ["Привет.txt"]), ("koi8-r", "koi8-r", ["Привет.txt"]),
                            ("shift-jis", "cp932", ["表示/", "表示/フォルダ.txt"]), ("gbk", "gbk", ["中文.txt"]), ("big5", "big5", ["中文.txt"]),
                            ("euc-kr", "cp949", ["한국어.txt"])):
        add(f"names-{page}.zip", [*names, "é.txt"], [*((n.encode(cp),) for n in names), ("é.txt",)])
        zips[-1]["page"] = page
    with zipfile.ZipFile(work / "names-cp437.zip") as z:  # Python reads them as CP437 too
        assert z.namelist() == zips[0]["names"], z.namelist()
    return zips


def make_codepage_crypt_zips(work: Path) -> list:
    """ZipCrypto zips with a password in an old code page. CP850's has 1000 files: the UTF-8 bytes pass a few files' check byte by chance."""
    zips = []
    # With a page: only opens when that one, or its DOS / Windows partner, is chosen.
    for cp, password, count, page in (("cp437", "Ñandú", 1, None), ("cp850", "Ángel", 1000, None), ("cp1252", "Ñandú", 1, None),
                                      ("cp866", "Пароль", 20, "cp866"), ("cp1251", "Пароль", 20, "cp866"), ("cp852", "žluť", 20, "cp1250"),
                                      ("koi8-r", "Пароль", 20, "koi8-r"), ("cp932", "表示パスワード", 20, "shift-jis"), ("gbk", "密码", 20, "gbk"),
                                      ("big5", "密碼十", 20, "big5"), ("cp949", "비밀번호", 20, "euc-kr")):
        raw, items = password.encode(cp), []
        for i in range(count):
            data = b"file %d\n" % i
            items.append((f"{i}.txt", data, 0, zipcrypto_encrypt(raw, data, zlib.crc32(data) >> 24, i), 1))
        hand_crypt_zip(work / f"hand-zc-{cp}.zip", items)
        zips.append({"file": f"hand-zc-{cp}.zip", "password": password, "count": len(items), "page": page})
    return zips


def zipcrypto_encrypt(password: bytes, data: bytes, check: int, seed: int) -> bytes:
    """Traditional PKWARE encryption (APPNOTE 6.1): a 12-byte header (11 random bytes, then `check`), then the data."""
    k = [0x12345678, 0x23456789, 0x34567890]
    step = lambda crc, c: zlib.crc32(bytes([c]), crc ^ 0xFFFFFFFF) ^ 0xFFFFFFFF  # one raw CRC-32 step, no pre/post inversion

    def update(c):
        k[0] = step(k[0], c)
        k[1] = ((k[1] + (k[0] & 0xFF)) * 134775813 + 1) & 0xFFFFFFFF
        k[2] = step(k[2], k[1] >> 24)
    for c in password:
        update(c)
    out = bytearray()
    for c in random.Random(seed).randbytes(11) + bytes([check]) + data:
        t = (k[2] | 2) & 0xFFFF
        out.append(c ^ (((t * (t ^ 1)) >> 8) & 0xFF))
        update(c)
    return bytes(out)


def hand_crypt_zip(path: Path, items: list):
    """Like hand_zip, with flags: items [(name, data, method, packed bytes, flags)]. ZipCrypto entries come packed already."""
    out, cd = bytearray(), bytearray()
    for name, data, method, packed, flags in items:
        n, crc = name.encode(), zlib.crc32(data)
        cd += struct.pack("<IHHHHHHIIIHHHHHII", 0x02014B50, 63, 63, 0x800 | flags, method, 0, 0x21, crc, len(packed), len(data),
                          len(n), 0, 0, 0, 0, 0, len(out)) + n
        out += struct.pack("<IHHHHHIIIHH", 0x04034B50, 63, 0x800 | flags, method, 0, 0x21, crc, len(packed), len(data), len(n), 0) + n + packed
    path.write_bytes(bytes(out + cd + struct.pack("<IHHHHIIH", 0x06054B50, 0, 0, len(items), len(items), len(cd), len(out), 0)))


def ae1_from_ae2(raw: bytes, crcs: dict, bad_crc=False) -> bytes:
    """An AE-2 zip (no CRCs) made AE-1: the 0x9901 extras say version 1 and the real CRCs go in (wrong ones with bad_crc)."""
    z = bytearray(raw)
    def patch(at, name_at, nl, xl, crc_at):
        name = bytes(z[name_at:name_at + nl]).decode()
        x = name_at + nl
        while x < name_at + nl + xl:
            if struct.unpack_from("<H", z, x)[0] == 0x9901:
                struct.pack_into("<H", z, x + 4, 1)
            x += 4 + struct.unpack_from("<H", z, x + 2)[0]
        if name in crcs:  # not the folders
            struct.pack_into("<I", z, crc_at, crcs[name] ^ (1 if bad_crc else 0))
    p = 0
    while struct.unpack_from("<I", z, p)[0] == 0x04034B50:
        flags, = struct.unpack_from("<H", z, p + 6)
        cs, _, nl, xl = struct.unpack_from("<IIHH", z, p + 18)
        patch(p, p + 30, nl, xl, p + 14)
        p += 30 + nl + xl + cs
        if flags & 8:
            p += 16 if struct.unpack_from("<I", z, p)[0] == 0x08074B50 else 12
    while struct.unpack_from("<I", z, p)[0] == 0x02014B50:
        nl, xl, cl = struct.unpack_from("<HHH", z, p + 28)
        patch(p, p + 46, nl, xl, p + 16)
        p += 46 + nl + xl + cl
    return bytes(z)


def make_crypt_zips(work: Path, src: Path, names: list) -> list:
    """Encrypted zips (password "secret"): Info-ZIP's zip -P, the 7-Zip command line (ZipCrypto and AES-128 / 192 / 256,
    several methods), AE-1 made from an AE-2 zip, and by hand (zstd, a mixed zip, strong encryption, a corrupt AES entry).
    Each: { file, check: names to extract, encryption, method (of hello.txt), plain: names not encrypted }."""
    out = []
    subprocess.run(["zip", "-qr", "-P", "secret", str(work / "infozip-zc.zip"), "."], cwd=src, check=True)
    out.append({"file": "infozip-zc.zip", "check": names, "encryption": "ZipCrypto", "method": 8})
    tool = find_7z()
    if tool:
        for name, args, enc, method in (("cli-zc.zip", ["-mem=ZipCrypto"], "ZipCrypto", 8),
                                        ("cli-aes128.zip", ["-mem=AES128"], "AES-128", 8),
                                        ("cli-aes192.zip", ["-mem=AES192", "-mm=BZip2"], "AES-192", 12),
                                        ("cli-aes256.zip", ["-mem=AES256"], "AES-256", 8),
                                        ("cli-aes256-store.zip", ["-mem=AES256", "-mx=0"], "AES-256", 0),
                                        ("cli-aes256-lzma.zip", ["-mem=AES256", "-mm=LZMA"], "AES-256", 14),
                                        ("cli-aes256-xz.zip", ["-mem=AES256", "-mm=XZ"], "AES-256", 95),
                                        ("cli-zc-deflate64.zip", ["-mem=ZipCrypto", "-mm=Deflate64"], "ZipCrypto", 9),
                                        ("cli-zc-xz.zip", ["-mem=ZipCrypto", "-mm=XZ"], "ZipCrypto", 95)):
            r = subprocess.run([tool, "a", "-tzip", "-psecret", *args, "-bd", "-y", str(work / name), "."], cwd=src, capture_output=True)
            if r.returncode == 0:  # p7zip may refuse a method in a zip
                out.append({"file": name, "check": names, "encryption": enc, "method": method})
        if (work / "cli-aes256.zip").exists():
            crcs = {n: zlib.crc32(d) for n, d in SOURCES.items()}
            raw = (work / "cli-aes256.zip").read_bytes()
            (work / "ae1.zip").write_bytes(ae1_from_ae2(raw, crcs))
            out.append({"file": "ae1.zip", "check": names, "encryption": "AES-256", "method": 8})
            (work / "ae1-badcrc.zip").write_bytes(ae1_from_ae2(raw, crcs, bad_crc=True))
        if (work / "cli-aes256-store.zip").exists():
            # Stored AE-2: no CRC, so only the MAC can catch a flipped byte.
            z = bytearray((work / "cli-aes256-store.zip").read_bytes())
            at = z.index(b"hello.txt") - 30  # its local header (they come before the central directory)
            assert struct.unpack_from("<I", z, at)[0] == 0x04034B50
            nl, xl = struct.unpack_from("<HH", z, at + 26)
            z[at + 30 + nl + xl + 18 + 500] ^= 0x20  # past the salt and the verifier
            (work / "aes-tampered.zip").write_bytes(bytes(z))
    # By hand: ZipCrypto over zstd (93) and stored, next to a plain entry; check bytes from the CRC.
    hello, csv = SOURCES["hello.txt"], SOURCES["dir/sub/nested.csv"]
    items = [("plain.txt", b"not secret\n", 0, b"not secret\n", 0),
             ("hello.txt", hello, 0, zipcrypto_encrypt(b"secret", hello, zlib.crc32(hello) >> 24, 1), 1)]
    if shutil.which("zstd"):
        packed = subprocess.run(["zstd", "-q", "-c"], input=csv, capture_output=True, check=True).stdout
        items.append(("dir/sub/nested.csv", csv, 93, zipcrypto_encrypt(b"secret", packed, zlib.crc32(csv) >> 24, 2), 1))
    hand_crypt_zip(work / "hand-zc.zip", items)
    out.append({"file": "hand-zc.zip", "check": [i[0] for i in items], "encryption": "ZipCrypto", "method": 0, "plain": ["plain.txt"]})
    # A non-ASCII password (UTF-8), and PKWARE strong encryption (flag bit 6), which isn't read.
    hand_crypt_zip(work / "hand-zc-utf8.zip", [("hello.txt", hello, 0, zipcrypto_encrypt("sécret ✓".encode(), hello, zlib.crc32(hello) >> 24, 3), 1)])
    hand_crypt_zip(work / "strong.zip", [("a.txt", b"abc", 0, b"\0" * 40, 0x41)])
    return out


def uu_block(name: str, data: bytes, backtick=True, mode="644") -> bytes:
    """A uuencoded file the way GNU sharutils writes it ("`" for zero when backtick is set)."""
    lines = [binascii.b2a_uu(data[i:i + 45], backtick=backtick) for i in range(0, len(data), 45)]
    end = b"`\n" if backtick else b" \n"
    return f"begin {mode} {name}\n".encode() + b"".join(lines) + end + b"end\n"


def make_uu_fixtures(work: Path, png: bytes):
    rnd = SOURCES["random.bin"]
    (work / "random.uu").write_bytes(uu_block("random.bin", rnd))
    (work / "empty.uu").write_bytes(uu_block("empty.txt", b""))
    # Space for zero, CRLF line ends, trailing spaces stripped (as some mailers do).
    spaces = uu_block("unicodé 名前.txt", SOURCES["unicodé 名前.txt"], backtick=False)
    (work / "spaces.uue").write_bytes(b"\r\n".join(l.rstrip(b" ") for l in spaces.split(b"\n")))
    # An email with two files and text around them; the second is `uuencode -m` (base64).
    (work / "mail.txt").write_bytes(
        b"From: someone\nSubject: files\n\nHere you go:\n\n" + uu_block("dir/hello.txt", SOURCES["hello.txt"])
        + b"\nand the picture:\n" + b"begin-base64 600 pixel.png\n" + base64.encodebytes(png) + b"====\n-- \nbye\n")
    (work / "cut.uu").write_bytes(uu_block("random.bin", rnd)[:2000])
    (work / "bad.uu").write_bytes(b"begin 644 x.html\nM<html>{hello}</html>" + b"a" * 40 + b"\n`\nend\n")


def make_hex_fixtures(work: Path):
    """Dumps written by the real xxd, hexdump and od (unhex reads the first two, rejects od)."""
    def tool(args, data: bytes) -> bytes:
        return subprocess.run(args, input=data, capture_output=True, check=True).stdout

    rnd = SOURCES["random.bin"]
    (work / "random.xxd").write_bytes(tool(["xxd"], rnd))
    (work / "random.p.hex").write_bytes(tool(["xxd", "-p"], rnd[:10000]))
    (work / "hello.xxd").write_bytes(tool(["xxd", "-u", "-c", "8", "-g", "1"], SOURCES["unicodé 名前.txt"]))
    # The hex op's options are xxd's flags: its dumps must match these byte for byte.
    for flags in (["-c", "7", "-g", "3"], ["-u", "-g", "0"], ["-g", "20"], ["-c", "256", "-g", "1"], ["-c", "1", "-g", "1"],
                  ["-u", "-c", "12", "-g", "4"], ["-p", "-c", "8"], ["-p", "-u"]):
        (work / f"random{''.join(flags)}.xxd").write_bytes(tool(["xxd", *flags], rnd[:5000]))
    # -s / -l / -o: xxd reads a file for these (it can't seek back on a pipe for -s -n).
    (work / "random5000.bin").write_bytes(rnd[:5000])
    for flags in (["-s", "20", "-l", "100"], ["-s", "-50"], ["-s", "100", "-o", "4096", "-c", "8"], ["-s", "0x10", "-l", "0x20", "-p"],
                  ["-l", "0"], ["-s", "9999"], ["-o", "0x1fffffff0", "-l", "64"]):
        (work / f"random{''.join(flags)}.xxd").write_bytes(
            subprocess.run(["xxd", *flags, "random5000.bin"], cwd=work, capture_output=True, check=True).stdout)
    # Runs of repeated 16-byte lines, which hexdump -C collapses into '*'.
    rep = b"\0" * 100 + rnd[:5000] + b"\0" * 64 + b"abc"
    (work / "rep.bin").write_bytes(rep)
    (work / "rep.hexdump").write_bytes(tool(["hexdump", "-C"], rep))
    (work / "hello.od").write_bytes(tool(["od", "-x"], SOURCES["hello.txt"][:100]))
    (work / "intel.hex").write_bytes(b":10010000214601360121470136007EFE09D2190140\n:00000001FF\n")


QP_TEXT = ("Caf\u00e9 = 3 \u20ac, tabs\tand trailing spaces   \n"
           + "a long line " * 20 + "\r\n=41 is not an escape here\n.\nFrom the start\n\t\n"
           + "x" * 75 + "=\n" + "y" * 74 + " \nno newline at the end ").encode()


def make_textenc_fixtures(work: Path):
    """base32/base32hex from GNU basenc, ascii85/qp/url from Python (lib/textenc.js)."""
    def tool(args, data: bytes) -> bytes:
        return subprocess.run(args, input=data, capture_output=True, check=True).stdout

    rnd = SOURCES["random.bin"]
    (work / "random.b32").write_bytes(tool(["basenc", "--base32"], rnd))
    (work / "random.b32hex").write_bytes(tool(["basenc", "--base32hex"], rnd))
    (work / "short.w0.b32").write_bytes(tool(["base32", "-w", "0"], rnd[:1003]))
    zeros = b"\0" * 8 + rnd[:5000] + b"\0" * 6
    (work / "zeros.bin").write_bytes(zeros)
    (work / "zeros.a85").write_bytes(base64.a85encode(zeros, wrapcol=76, adobe=True) + b"\n")
    (work / "random.a85").write_bytes(base64.a85encode(rnd, wrapcol=76, adobe=True) + b"\n")
    (work / "plain.a85").write_bytes(base64.a85encode(rnd[:1001]))  # no <~ ~>, one line
    (work / "random.qp").write_bytes(binascii.b2a_qp(rnd, istext=False))
    (work / "qp-src.txt").write_bytes(QP_TEXT)
    py_qp = binascii.b2a_qp(QP_TEXT)
    (work / "text.qp").write_bytes(py_qp)
    (work / "text.qp.out").write_bytes(binascii.a2b_qp(py_qp))
    (work / "random.urlenc").write_bytes(quote(rnd, safe="").encode())
    (work / "form.urlenc").write_bytes(quote_plus(QP_TEXT, safe="").encode() + b"\n")


def verify_textenc(work: Path, results: list):
    """The browser's quoted-printable output, decoded by Python."""
    def check(ok, msg):
        results.append(f"{'PASS' if ok else 'FAIL'} {msg}")

    for name, want in (("written.qp", SOURCES["random.bin"]), ("written-text.qp", QP_TEXT)):
        p = work / name
        if not p.exists():
            check(False, f"{name} was not uploaded")
            continue
        data = p.read_bytes()
        check(binascii.a2b_qp(data) == want and quopri.decodestring(data) == want, f"{name}: binascii.a2b_qp and quopri decode it")
        longest = max(len(line) for line in data.split(b"\n"))
        check(longest <= 76 and all(32 <= c < 127 or c in (9, 10) for c in data), f"{name}: lines <= 76 ({longest}), printable ASCII")


HASH_ALGOS = ["md5", "sha1", "sha256", "sha384", "sha512"]


def all_hashes(data: bytes) -> dict:
    h = {a: hashlib.new(a, data).hexdigest() for a in HASH_ALGOS}
    h["crc32"] = f"{zlib.crc32(data):08x}"
    return h


def make_hash_fixtures(work: Path, src: Path) -> dict:
    """Reference hashes from hashlib/zlib, and checksum lists written by the real coreutils tools."""
    rnd = SOURCES["random.bin"]
    # Every length up to 300 crosses the 55/56/64 and 111/112/128 padding edges.
    prefixes = [all_hashes(rnd[:n]) for n in range(301)]
    files = {n: all_hashes(d) for n, d in SOURCES.items()}
    names = sorted(SOURCES)

    def tool(args, cwd=src) -> bytes:
        return subprocess.run(args, cwd=cwd, capture_output=True, check=True).stdout

    (work / "SHA256SUMS").write_bytes(tool(["sha256sum", *names]))
    (work / "tag.md5").write_bytes(tool(["md5sum", "--tag", *names]))
    (work / "star.sha1").write_bytes(tool(["sha1sum", "-b", "hello.txt", "empty.txt"]))
    odd = work / "odd"
    odd.mkdir()
    (odd / "back\\slash.txt").write_bytes(b"x")
    (odd / "new\nline.txt").write_bytes(b"y")
    (work / "odd.sha256").write_bytes(tool(["sha256sum", "back\\slash.txt", "new\nline.txt"], cwd=odd))
    (work / "odd.tag").write_bytes(tool(["sha512sum", "--tag", "back\\slash.txt"], cwd=odd))
    crc = lambda n: f"{zlib.crc32(SOURCES[n]):08X}"
    (work / "check.sfv").write_bytes(f"; made by hand\r\nhello.txt {crc('hello.txt')}\r\ndir/sub/nested.csv {crc('dir/sub/nested.csv')}\r\n".encode())
    return {"prefixes": prefixes, "files": files, "x": all_hashes(b"x"), "y": all_hashes(b"y")}


def verify_sums(work: Path, results: list):
    """Check the checksum lists the browser wrote with sha256sum -c / md5sum -c."""
    tagged = work / "written.CHECKSUMS"
    if tagged.exists():
        # Mixed tagged lists: split by tag, since coreutils < 9 has no `cksum -c`.
        lines = tagged.read_text().splitlines(keepends=True)
        for tag in ("SHA256", "SHA512"):
            (work / f"written.CHECKSUMS.{tag}").write_text("".join(l for l in lines if l.startswith(tag + " (")))
    for name, cmd in [("written.SHA256SUMS", "sha256sum"), ("written.MD5SUMS", "md5sum"),
                      ("written.CHECKSUMS.SHA256", "sha256sum"), ("written.CHECKSUMS.SHA512", "sha512sum")]:
        p = work / name
        if not p.exists():
            results.append(f"FAIL {name} was not uploaded")
            continue
        r = subprocess.run([cmd, "--strict", "-c", str(p)], cwd=work / "src", capture_output=True, text=True)
        ok_lines = r.stdout.count(": OK")
        results.append(f"{'PASS' if r.returncode == 0 and ok_lines == len(SOURCES) else 'FAIL'} {name}: {cmd} -c ({ok_lines} OK{', ' + r.stderr.strip() if r.stderr.strip() else ''})")
    p = work / "written.odd.sha256"
    if p.exists():
        r = subprocess.run(["sha256sum", "--strict", "-c", str(p)], cwd=work / "odd", capture_output=True, text=True)
        results.append(f"{'PASS' if r.returncode == 0 and r.stdout.count(': OK') == 2 else 'FAIL'} written.odd.sha256: escaped names pass sha256sum -c ({r.stdout.strip()!r} {r.stderr.strip()})")
    else:
        results.append("FAIL written.odd.sha256 was not uploaded")


# Over 100 bytes with no '/' that splits it into ustar's 155 + 100: needs a GNU 'L' or pax header.
LONG = "deep/" + "d" * 120 + "/" + "f" * 110 + ".txt"
TAR_MTIME = 1715000000


BUNDLE = [
    ("empty", tarfile.DIRTYPE, 0o750, b""),
    ("bin/run.sh", tarfile.REGTYPE, 0o755, b"#!/bin/sh\n" * 50),
    ("twice.txt", tarfile.REGTYPE, 0o644, b"the first one\n"),
    ("../up.txt", tarfile.REGTYPE, 0o000, b"up\n"),
    ("link", tarfile.SYMTYPE, 0o777, b""),
    ("pipe", tarfile.FIFOTYPE, 0o644, b""),
    ("twice.txt", tarfile.REGTYPE, 0o640, b"the last one\n"),
]


def make_tar_fixtures(work: Path, src: Path) -> list:
    """Tars in each format Python writes (+ GNU tar if present), with a dir, a symlink and a long name."""
    def add_all(t: tarfile.TarFile, long=True):
        d = tarfile.TarInfo("dir")
        d.type, d.mode, d.mtime = tarfile.DIRTYPE, 0o755, TAR_MTIME
        t.addfile(d)
        for n, data in SOURCES.items():
            i = tarfile.TarInfo(n)
            i.size, i.mtime = len(data), TAR_MTIME
            t.addfile(i, io.BytesIO(data))
        l = tarfile.TarInfo("link-to-hello")
        l.type, l.linkname = tarfile.SYMTYPE, "hello.txt"
        t.addfile(l)
        if long:
            i = tarfile.TarInfo(LONG)
            i.size = 5
            t.addfile(i, io.BytesIO(b"long\n"))

    names = list(SOURCES)
    tars = []
    for fmt, label, long in ((tarfile.USTAR_FORMAT, "ustar", False), (tarfile.GNU_FORMAT, "gnu", True),
                             (tarfile.PAX_FORMAT, "pax", True)):
        with tarfile.open(work / f"{label}.tar", "w", format=fmt, encoding="utf-8") as t:
            add_all(t, long)
        tars.append({"file": f"{label}.tar", "count": len(names) + long, "check": names, "long": long})
    with tarfile.open(work / "pax.tar.gz", "w:gz", format=tarfile.PAX_FORMAT) as t:
        add_all(t)
    tars.append({"file": "pax.tar.gz", "count": len(names) + 1, "check": names, "long": True})
    if shutil.which("tar"):
        subprocess.run(["tar", "-czf", str(work / "gnutar.tgz"), "."], cwd=src, check=True)
        tars.append({"file": "gnutar.tgz", "count": len(names), "check": names, "prefix": "./"})

    # For "All as a zip": what it must keep (an empty folder, dates, permissions), tidy (a path that goes up) or leave out
    # (a link, a FIFO, the first of two files with one name).
    with tarfile.open(work / "bundle.tar.gz", "w:gz") as t:
        for name, kind, mode, data in BUNDLE:
            i = tarfile.TarInfo(name)
            i.type, i.mode, i.mtime, i.size = kind, mode, TAR_MTIME, len(data)
            i.linkname = "run.sh" if kind == tarfile.SYMTYPE else ""
            t.addfile(i, io.BytesIO(data))

    # Flip a byte in the second header: its checksum no longer matches.
    raw = bytearray((work / "ustar.tar").read_bytes())
    raw[512 + 10] ^= 0xFF
    (work / "corrupt.tar").write_bytes(raw)
    return tars


def verify_tar(work: Path, results: list):
    """Check the tars the browser wrote with Python's tarfile and GNU `tar -t`."""
    full = dict(SOURCES)
    full[LONG] = b"long\n"
    all_dirs = ["deep", "deep/" + "d" * 120, "dir", "dir/sub"]
    for name, want, want_dirs in (("written.tar", full, all_dirs), ("written.tar.gz", full, all_dirs),
                                  ("written.gnu.tar", full, all_dirs), ("written.ustar.tar", dict(SOURCES), ["dir", "dir/sub"])):
        def check(ok, msg):
            results.append(f"{'PASS' if ok else 'FAIL'} {name}: {msg}")
        p = work / name
        if not p.exists():
            check(False, "was not uploaded")
            continue
        with tarfile.open(p) as t:
            files = {m.name: m for m in t.getmembers() if m.isfile()}
            check(sorted(files) == sorted(want), f"names ({len(files)} files)")
            for n, data in want.items():
                if n in files:
                    check(t.extractfile(files[n]).read() == data, f"content {n[:40]}")
            dirs = sorted(m.name for m in t.getmembers() if m.isdir())
            check(dirs == want_dirs, f"folder entries {[d[:12] for d in dirs]}")
            check(files["hello.txt"].mtime == TAR_MTIME and files["hello.txt"].mode == 0o644, "mtime and mode")
        raw = p.read_bytes()
        if name == "written.gnu.tar":
            check(raw[257:265] == b"ustar  \0" and b"././@LongLink" in raw and b"@PaxHeader" not in raw, "GNU magic, ././@LongLink, no pax headers")
        elif name == "written.ustar.tar":
            check(raw[257:265] == b"ustar\x0000" and b"@PaxHeader" not in raw and b"@LongLink" not in raw
                  and "unicodé 名前.txt".encode() in raw, "plain ustar: no extra headers, the UTF-8 name as is")
        check(p.stat().st_size % 10240 == 0 or name.endswith(".gz"), "padded to 10 KB records")
        if shutil.which("tar"):
            r = subprocess.run(["tar", "-tf", str(p)], capture_output=True, text=True)
            check(r.returncode == 0 and sorted(r.stdout.splitlines()) == sorted([*want, *(d + "/" for d in want_dirs)]),
                  f"tar -t {r.stderr.strip()}")
        seven = find_7z()
        if seven and not name.endswith(".gz"):
            r = subprocess.run([seven, "l", "-slt", str(p)], capture_output=True, text=True)
            paths = [l[7:] for l in r.stdout.splitlines() if l.startswith("Path = ")][1:]  # the first is the archive
            check(r.returncode == 0 and sorted(paths) == sorted([*want, *want_dirs]), f"7-Zip lists every name ({len(paths)})")


def verify_bundle(work: Path, results: list):
    """The zip that untar's "All as a zip" made of bundle.tar.gz, by Python's zipfile and `unzip`."""
    def check(ok, msg):
        results.append(f"{'PASS' if ok else 'FAIL'} bundle.zip: {msg}")
    p = work / "bundle.zip"
    if not p.exists():
        return check(False, "was not uploaded")
    want = {"empty/": (0o40750, b""), "bin/run.sh": (0o100755, BUNDLE[1][3]), "up.txt": (0o100644, b"up\n"), "twice.txt": (0o100640, b"the last one\n")}
    with zipfile.ZipFile(p) as z:
        check(z.testzip() is None and sorted(z.namelist()) == sorted(want), f"names {z.namelist()}")
        modes = {i.filename: i.external_attr >> 16 for i in z.infolist()}
        check(modes == {n: m for n, (m, _) in want.items()}, f"modes { {n: oct(m) for n, m in modes.items()} }")
        check(all(z.read(n) == data for n, (_, data) in want.items() if n in modes), "contents")
        date = datetime.fromtimestamp(TAR_MTIME).timetuple()[:6]
        check(all(i.date_time == date for i in z.infolist()), f"dates {sorted({i.date_time for i in z.infolist()})}")
        check(z.getinfo("empty/").is_dir() and z.getinfo("empty/").external_attr & 0x10, "the folder is marked as one")
    out = work / "bundle.out"
    r = subprocess.run(["unzip", "-q", str(p), "-d", str(out)], capture_output=True, text=True)
    check(r.returncode == 0 and (out / "empty").is_dir() and os.access(out / "bin/run.sh", os.X_OK), f"unzip makes the folder, and a script that runs {r.stderr.strip()}")


def ar_member(field: str, data: bytes, mtime=TAR_MTIME) -> bytes:
    """One ar member: the 60-byte header (name field as given) and the data, padded to even."""
    h = f"{field:<16}{mtime:<12}{0:<6}{0:<6}{'100644':<8}{len(data):<10}`\n".encode()
    assert len(h) == 60, field
    return h + data + b"\n" * (len(data) & 1)


def make_ar_fixtures(work: Path, src: Path) -> list:
    """ar archives from GNU ar, a BSD/macOS-style one built by hand, and a .deb from dpkg-deb."""
    by_base = {n.split("/")[-1]: n for n in SOURCES}
    ars = []
    if shutil.which("ar"):
        subprocess.run(["ar", "rc", str(work / "gnu.a"), *SOURCES], cwd=src, check=True)
        ars.append({"file": "gnu.a", "count": len(SOURCES), "flavor": "gnu", "symbols": False, "check": by_base})
        # A GNU symbol table ("/") first, as `ar rcs` writes for object files.
        raw = (work / "gnu.a").read_bytes()
        (work / "gnu-sym.a").write_bytes(raw[:8] + ar_member("/", b"\0\0\0\0", 0) + raw[8:])
        ars.append({"file": "gnu-sym.a", "count": len(SOURCES), "flavor": "gnu", "symbols": True, "check": by_base})
        cut = bytearray(raw)
        cut[8 + 58] = ord("x")  # the first header's "`\n"
        (work / "corrupt.a").write_bytes(cut)
        (work / "cut.a").write_bytes(raw[:5000])
    # BSD / macOS: "#1/N" with the name (NUL-padded to 8) at the start of the data,
    # a "__.SYMDEF SORTED" table, and plain space-padded names when they fit.
    bsd = [b"!<arch>\n"]
    def bsd_member(name: str, data: bytes):
        b = name.encode()
        if len(b) <= 16 and " " not in name:
            return ar_member(name, data)
        b += b"\0" * (-len(b) % 8)
        return ar_member(f"#1/{len(b)}", b + data)
    bsd.append(bsd_member("__.SYMDEF SORTED", b"\0" * 8))
    for base, n in by_base.items():
        bsd.append(bsd_member(base, SOURCES[n]))
    (work / "bsd.a").write_bytes(b"".join(bsd))
    ars.append({"file": "bsd.a", "count": len(SOURCES), "flavor": "bsd", "symbols": True, "check": by_base})
    (work / "thin.a").write_bytes(b"!<thin>\n" + ar_member("hello.txt/", b""))

    if shutil.which("dpkg-deb"):
        pkg = work / "pkg"
        (pkg / "DEBIAN").mkdir(parents=True)
        (pkg / "DEBIAN" / "control").write_text(
            "Package: zm-test\nVersion: 1.0\nArchitecture: all\nMaintainer: test <t@example.com>\nDescription: test\n")
        doc = pkg / "usr" / "share" / "doc" / "zm-test"
        doc.mkdir(parents=True)
        (doc / "hello.txt").write_bytes(SOURCES["hello.txt"])
        subprocess.run(["dpkg-deb", "-Zgzip", "--root-owner-group", "--build", str(pkg), str(work / "pkg.deb")],
                       check=True, capture_output=True)
        ars.append({"file": "pkg.deb", "count": 3, "deb": True, "check": {}})
        # The usual kind: data.tar.xz (dpkg-deb's default on Debian/Ubuntu). Read by untar via lib/xz.js.
        subprocess.run(["dpkg-deb", "-Zxz", "--root-owner-group", "--build", str(pkg), str(work / "pkg-xz.deb")],
                       check=True, capture_output=True)
        # data.tar.zst (Ubuntu's default since 21.10), if this dpkg-deb can write it.
        if "zstd" in subprocess.run(["dpkg-deb", "--help"], capture_output=True, text=True).stdout:
            subprocess.run(["dpkg-deb", "-Zzstd", "--root-owner-group", "--build", str(pkg), str(work / "pkg-zstd.deb")],
                           check=True, capture_output=True)
    return ars


def verify_ar(work: Path, results: list):
    """Check the ar / .deb the browser wrote with GNU ar and dpkg-deb."""
    def check(ok, msg):
        results.append(f"{'PASS' if ok else 'FAIL'} {msg}")

    p = work / "written.a"
    if not p.exists():
        check(False, "written.a was not uploaded")
    elif shutil.which("ar"):
        r = subprocess.run(["ar", "t", str(p)], capture_output=True)
        want = [n.split("/")[-1] for n in SOURCES]
        got = r.stdout.decode().splitlines()
        check(r.returncode == 0 and got == want, f"written.a: ar t lists the names in order ({got})")
        good = sum(subprocess.run(["ar", "p", str(p), n.split("/")[-1]], capture_output=True).stdout == d
                   for n, d in SOURCES.items())
        check(good == len(SOURCES), f"written.a: ar p gives each file's content ({good}/{len(SOURCES)})")
    p = work / "written.deb"
    if shutil.which("dpkg-deb"):
        if not p.exists():
            return check(False, "written.deb was not uploaded")
        r = subprocess.run(["dpkg-deb", "-c", str(p)], capture_output=True, text=True)
        i = subprocess.run(["dpkg-deb", "-f", str(p), "Package"], capture_output=True, text=True)
        check(r.returncode == 0 and "zm-test/hello.txt" in r.stdout and i.stdout.strip() == "zm-test",
              f"written.deb: dpkg-deb reads it {r.stderr.strip()} {i.stderr.strip()}")


def make_cpio_fixtures(work: Path, src: Path) -> list:
    """cpios from GNU cpio in each format, one with links and a FIFO, gzipped, end to end, damaged."""
    if not shutil.which("cpio"):
        return []
    def cpio(fmt: str, cwd: Path) -> bytes:
        files = subprocess.run(["find", "."], cwd=cwd, capture_output=True, check=True).stdout
        return subprocess.run(["cpio", "-o", "-H", fmt, "--quiet"], cwd=cwd, input=files,
                              capture_output=True, check=True).stdout
    names = list(SOURCES)
    cpios = []
    for fmt, label in (("newc", "newc"), ("crc", "crc"), ("odc", "odc"), ("bin", "bin-le")):
        (work / f"{fmt}.cpio").write_bytes(cpio(fmt, src))
        cpios.append({"file": f"{fmt}.cpio", "files": len(names), "check": names, "formats": [label]})
    newc = (work / "newc.cpio").read_bytes()
    (work / "newc.cpio.gz").write_bytes(gzip.compress(newc))
    cpios.append({"file": "newc.cpio.gz", "files": len(names), "check": names, "formats": ["newc"]})

    # Hard link (data stored once in newc), symlink and FIFO.
    links = work / "cpio-links"
    links.mkdir()
    (links / "hello.txt").write_bytes(SOURCES["hello.txt"])
    (links / "hard.txt").hardlink_to(links / "hello.txt")
    (links / "soft").symlink_to("hello.txt")
    os.mkfifo(links / "fifo")
    for fmt in ("newc", "odc"):
        (work / f"links-{fmt}.cpio").write_bytes(cpio(fmt, links))
        cpios.append({"file": f"links-{fmt}.cpio", "links": True, "formats": [fmt],
                      "files": 1 if fmt == "newc" else 2, "check": []})

    # An initramfs-style image: two archives end to end, then gzip data that isn't read.
    (work / "concat.cpio").write_bytes((work / "links-newc.cpio").read_bytes() + (work / "odc.cpio").read_bytes())
    cpios.append({"file": "concat.cpio", "files": 1 + len(names), "check": names, "formats": ["newc", "odc"]})
    tail = gzip.compress(b"x" * 1000)
    (work / "trailing.cpio").write_bytes(newc + tail)
    cpios.append({"file": "trailing.cpio", "files": len(names), "check": names[:1], "formats": ["newc"], "trailing": len(tail)})

    cpios += make_initramfs_fixtures(work, cpio, newc, names)
    cpios += make_rpm_fixtures(work, newc, names)

    bad = bytearray(newc)
    bad[10] = ord("z")  # inside the first header's inode field
    (work / "corrupt.cpio").write_bytes(bad)
    (work / "cut.cpio").write_bytes(newc[:5000])
    return cpios


def make_initramfs_fixtures(work: Path, cpio, newc: bytes, names: list) -> list:
    """Initramfs images as dracut / mkinitramfs make them: an uncompressed cpio of CPU microcode, then the
    real one compressed (each compressor the kernel takes: lz4 in its legacy format). Plus a compressed part
    that's cut off inside."""
    early = work / "early"
    (early / "kernel/x86/microcode").mkdir(parents=True)
    (early / "kernel/x86/microcode/GenuineIntel.bin").write_bytes(random.Random(5).randbytes(4000))
    micro = cpio("newc", early)
    assert len(micro) % 512 == 0
    parts = {"gzip": gzip.compress(newc), "xz": lzma.compress(newc), "lzma": lzma.compress(newc, format=lzma.FORMAT_ALONE),
             "bzip2": bz2.compress(newc), "lzop": lzop_file(newc)}
    if shutil.which("zstd"):
        parts["zstd"] = subprocess.run(["zstd", "-q", "-c"], input=newc, capture_output=True, check=True).stdout
    try:
        import lz4  # noqa: F401
        parts["lz4"] = lz4_legacy(newc)
    except ImportError:
        pass
    out = []
    for kind, data in parts.items():
        (work / f"initrd-{kind}.img").write_bytes(micro + data)
        out.append({"file": f"initrd-{kind}.img", "files": 1 + len(names), "check": names, "formats": ["newc"],
                    "parts": [None, kind], "second": len(micro)})
    (work / "initrd-cut.img").write_bytes(micro + gzip.compress(newc[: len(newc) - 2000]))
    out.append({"file": "initrd-cut.img", "files": None, "check": [], "formats": ["newc"],
                "parts": [None, "gzip"], "second": len(micro), "error": "cpio archive is cut off"})
    return out


def rpm_header(tags: list) -> bytes:
    """An rpm header: [(tag, type, value)] with type 4 (int32), 6 (string) or 7 (binary)."""
    index, store = b"", bytearray()
    for tag, typ, val in tags:
        if typ == 4:
            store += b"\0" * (-len(store) % 4)
        index += struct.pack(">IIII", tag, typ, len(store), len(val) if typ == 7 else 1)
        store += val.to_bytes(4, "big") if typ == 4 else val.encode() + b"\0" if typ == 6 else val
    return b"\x8e\xad\xe8\x01\0\0\0\0" + struct.pack(">II", len(tags), len(store)) + index + bytes(store)


def make_rpm_fixtures(work: Path, newc: bytes, names: list) -> list:
    """.rpm packages built by hand (no rpmbuild needed): lead, signature header (padded to 8), main header, payload."""
    def rpm(name: str, compressor, payload: bytes, source=False):
        lead = b"\xed\xab\xee\xdb\x03\x00" + struct.pack(">HH", 1 if source else 0, 1) + name.encode().ljust(66, b"\0")
        lead += struct.pack(">HH", 1, 5) + b"\0" * 16
        tags = [(1000, 6, "hello"), (1001, 6, "1.0"), (1002, 6, "1.fc41"), (1022, 6, "x86_64"), (1124, 6, "cpio")]
        if compressor:
            tags.append((1125, 6, compressor))
        main = rpm_header(tags)
        # SIZE (1000) is the main header + payload; 269 is a SHA-1 (hex), 1004 an MD5 (binary). Neither is checked.
        sig = rpm_header([(1000, 4, len(main) + len(payload)), (269, 6, "3f" * 20), (1004, 7, b"\x01\x02\x03")])
        sig += b"\0" * (-len(sig) % 8)
        return lead + sig + main + payload
    pkgs = {"xz": lzma.compress(newc), "gzip": gzip.compress(newc), None: newc}
    if shutil.which("zstd"):
        pkgs["zstd"] = subprocess.run(["zstd", "-q", "-c", "-19"], input=newc, capture_output=True, check=True).stdout
    out = []
    for kind, payload in pkgs.items():
        name = f"hello-{kind or 'plain'}.rpm"
        data = rpm("hello-1.0-1.fc41", kind, payload)
        (work / name).write_bytes(data)
        out.append({"file": name, "files": len(names), "check": names, "formats": ["newc"], "rpm": "hello-1.0-1.fc41.x86_64",
                    "parts": [kind]})
    return out


def verify_cpio(work: Path, results: list):
    """Check the cpios the browser wrote with GNU cpio (list, then extract and compare)."""
    def check(ok, msg):
        results.append(f"{'PASS' if ok else 'FAIL'} {msg}")
    if not shutil.which("cpio"):
        return
    for name in ("written.cpio", "written.cpio.gz"):
        p = work / name
        if not p.exists():
            check(False, f"{name} was not uploaded")
            continue
        data = p.read_bytes()
        if name.endswith(".gz"):
            data = gzip.decompress(data)
        check(len(data) % 512 == 0, f"{name}: padded to 512 bytes ({len(data)})")
        out = work / f"{name}.out"
        out.mkdir()
        r = subprocess.run(["cpio", "-idm", "--quiet"], cwd=out, input=data, capture_output=True)
        good = sum((out / n).is_file() and (out / n).read_bytes() == d for n, d in SOURCES.items())
        check(r.returncode == 0 and good == len(SOURCES),
              f"{name}: cpio -id extracts every file ({good}/{len(SOURCES)}) {r.stderr.decode().strip()}")
        t = subprocess.run(["cpio", "-it", "--quiet"], input=data, capture_output=True)
        listed = t.stdout.decode().splitlines()
        check("dir" in listed and "dir/sub" in listed and listed.index("dir") < listed.index("dir/sub/nested.csv"),
              f"{name}: parent folders come first")
        mt = (out / "hello.txt").stat().st_mtime if (out / "hello.txt").exists() else 0
        check(int(mt) == 1715000000, f"{name}: mtime kept ({int(mt)})")


def verify_sealed(path: Path, password: str, method: str, results: list):
    """An AES-256 zip from createZip, read by 7-Zip."""
    def check(ok, msg):
        results.append(f"{'PASS' if ok else 'FAIL'} {path.name}: {msg}")

    tool = find_7z()
    if not path.exists() or not tool:
        results.append(f"SKIP {path.name}: needs the 7-Zip command line" if path.exists() else f"FAIL {path.name} was not uploaded")
        return
    run = lambda *a: subprocess.run([tool, *a], capture_output=True, text=True)
    out = path.with_suffix(".out")
    r = run("x", f"-p{password}", "-y", f"-o{out}", str(path))
    same = [n for n, d in SOURCES.items() if (out / n).is_file() and (out / n).read_bytes() == d]
    check(r.returncode == 0 and len(same) == len(SOURCES), f"7-Zip extracts {len(same)}/{len(SOURCES)} files ({r.stderr.strip()[:200]})")
    r = run("t", "-pwrong", "-y", str(path))
    check(r.returncode != 0, "7-Zip refuses a wrong password")
    r = run("l", "-slt", str(path))
    methods = set(re.findall(r"^Method = (.+)$", r.stdout, re.M))
    check(any(f"AES-256 {method}" in m for m in methods) and all("AES-256" in m for m in methods), f"7-Zip's methods ({', '.join(sorted(methods))})")


def verify_written(path: Path, label: str, results: list):
    def check(ok, msg):
        results.append(f"{'PASS' if ok else 'FAIL'} {label}: {msg}")

    r = subprocess.run(["unzip", "-tq", str(path)], capture_output=True, text=True)
    check(r.returncode == 0, f"unzip -t ({r.stdout.strip() or r.stderr.strip()})")
    with zipfile.ZipFile(path) as z:
        check(z.testzip() is None, "zipfile CRC check")
        if label != "many.zip":
            check(sorted(z.namelist()) == sorted(SOURCES), "names")
            for n, data in SOURCES.items():
                check(z.read(n) == data, f"content {n}")
            info = z.getinfo("hello.txt")
            want = datetime.fromtimestamp(datetime(2024, 5, 6, 12, 30, 10, tzinfo=timezone.utc).timestamp())
            check(info.date_time == want.timetuple()[:6], f"timestamp {info.date_time}")
            if label == "written.zip":
                check(z.getinfo("hello.txt").compress_type == zipfile.ZIP_DEFLATED, "text deflated")
                check(z.getinfo("photo.jpg").compress_type == zipfile.ZIP_STORED, "jpg stored")
                check(z.getinfo("random.bin").compress_type == zipfile.ZIP_STORED, "incompressible fell back to stored")
            else:
                check(all(i.compress_type == zipfile.ZIP_STORED for i in z.infolist()), "all stored")
        else:
            check(len(z.namelist()) == 70000, f"{len(z.namelist())} entries")
            check(z.read("m/69999.txt") == b"entry 69999\n", "last entry")


def verify_gzip(work: Path, results: list):
    """Check the .gz the browser wrote with Python's gzip module and `gzip -t`."""
    def check(ok, msg):
        results.append(f"{'PASS' if ok else 'FAIL'} written.gz: {msg}")

    p = work / "written.gz"
    if not p.exists():
        return check(False, "was not uploaded")
    raw = p.read_bytes()
    check(gzip.decompress(raw) == SOURCES["unicodé 名前.txt"] * 50, "python gzip decompresses it")
    check(raw[3] & 8 and raw[10:raw.index(0, 10)] == "unicodé.txt".encode("latin-1"), "FNAME header field")
    check(int.from_bytes(raw[4:8], "little") == 1715000000, "MTIME header field")
    if shutil.which("gzip"):
        r = subprocess.run(["gzip", "-t", str(p)], capture_output=True, text=True)
        check(r.returncode == 0, f"gzip -t {r.stderr.strip()}")


def branch_code(kind: str, n: int) -> bytes:
    """Made-up code for a processor: about half of it is the branches its BCJ filter changes, the rest random."""
    r, out = random.Random(10), bytearray()
    le, be = (lambda v: v.to_bytes(4, "little")), (lambda v: v.to_bytes(4, "big"))
    while len(out) < n:
        v, hit = r.getrandbits(32), r.random() < 0.5
        if kind == "ia64":  # 16 bytes: what kinds of instruction (5 bits), then three of 41 bits
            x = r.choice([0x10, 0x12, 0x13, 0x16, 0x17, 0x18, 0x1C])
            for slot in range(3):
                x |= ((r.getrandbits(41) & ~(0xF << 37) & ~(7 << 9)) | 5 << 37) << (5 + 41 * slot)
            out += x.to_bytes(16, "little") if hit else r.randbytes(16)
        elif not hit:
            out += r.randbytes(2 if kind in ("armthumb", "riscv") and v & 1 else 4)
        elif kind == "arm":
            out += le(v & 0xFFFFFF | 0xEB000000)
        elif kind == "armthumb":
            out += bytes([v & 255, 0xF0 | v >> 8 & 7, v >> 16 & 255, 0xF8 | v >> 24 & 7])
        elif kind == "powerpc":
            out += be(v & 0x3FFFFFC | 0x48000001)
        elif kind == "sparc":
            out += be(r.choice([0x40000000, 0x7FC00000]) | v & 0x3FFFFF)
        elif kind == "arm64":  # BL; ADRP, near or too far to be changed
            out += le(r.choice([0x94000000 | v & 0x3FFFFFF, 0x90000000 | v & 0x601FFFFF | r.choice([0, 0xE00000, v & 0xE00000])]))
        elif kind == "riscv":  # JAL; AUIPC and its pair; what looks like the packer's own form of a pair
            reg, k = r.randrange(32), r.random()
            out += (le(0xEF | r.choice([1, 5]) << 7 | v & 0xFFFFF000) if k < 0.3
                    else le(0x17 | reg << 7 | v & 0xFFFFF000) + le(r.getrandbits(32) & ~0xF8003 | 3 | reg << 15) if k < 0.7
                    else le(0x3117 | v & 0xFFFFC000) + r.randbytes(4))
    return bytes(out[:n])


def make_xz_fixtures(work: Path, src: Path, text: bytes, png: bytes) -> list:
    """.xz / .lzma from Python's lzma (liblzma) and, if installed, the xz and tar tools.
    Each entry: { file, want (fixture with the expected output), size (from the index; null for .lzma) }."""
    xzs = []
    def add(name, data: bytes, want: str, raw: bytes, xz=True):
        (work / name).write_bytes(data)
        if not (work / want).exists():
            (work / want).write_bytes(raw)
        xzs.append({"file": name, "want": want, "size": len(raw) if xz else None})
    big = text[:3 << 20]  # 3 MB: more than one 2 MB LZMA2 chunk
    add("text.xz", lzma.compress(big), "text.txt", big)
    add("text-e.xz", lzma.compress(big, preset=9 | lzma.PRESET_EXTREME), "text.txt", big)
    add("text-0.xz", lzma.compress(big, preset=0), "text.txt", big)
    add("random.bin.xz", lzma.compress(SOURCES["random.bin"]), "src/random.bin", SOURCES["random.bin"])  # stored chunks
    add("empty.xz", lzma.compress(b""), "src/empty.txt", b"")
    small = big[:100_000]
    for check, label in ((lzma.CHECK_NONE, "none"), (lzma.CHECK_CRC32, "crc32"), (lzma.CHECK_SHA256, "sha256")):
        add(f"check-{label}.xz", lzma.compress(small, check=check), "small.txt", small)
    # lc/lp/pb other than the defaults, so the literal and position contexts are exercised.
    add("lclppb.xz", lzma.compress(big[:500_000], filters=[{"id": lzma.FILTER_LZMA2, "lc": 1, "lp": 3, "pb": 4}]),
        "half-mb.txt", big[:500_000])
    # A binary-ish file (x86 code), through the x86 BCJ filter; and the delta filter on 4-byte samples.
    code = bytes(random.Random(8).choices([0xe8, 0xe9, 0x00, 0xff, 0x48, 0x89, 0x8b, 0xc3], k=200_000))
    add("code.x86.xz", lzma.compress(code, filters=[{"id": lzma.FILTER_X86}, {"id": lzma.FILTER_LZMA2}]), "code.bin", code)
    samples = b"".join(int(1000 + 800 * __import__("math").sin(i / 50)).to_bytes(4, "little") for i in range(50_000))
    add("samples.delta.xz", lzma.compress(samples, filters=[{"id": lzma.FILTER_DELTA, "dist": 4}, {"id": lzma.FILTER_LZMA2}]),
        "samples.bin", samples)
    # The other processors' BCJ filters. An odd size, and not one that ends with an instruction.
    for kind, fid in (("powerpc", lzma.FILTER_POWERPC), ("ia64", lzma.FILTER_IA64), ("arm", lzma.FILTER_ARM),
                      ("armthumb", lzma.FILTER_ARMTHUMB), ("sparc", lzma.FILTER_SPARC)):
        data = branch_code(kind, 200_003)
        add(f"code.{kind}.xz", lzma.compress(data, filters=[{"id": fid, "start_offset": 4096}, {"id": lzma.FILTER_LZMA2}]), f"code-{kind}.bin", data)
    for kind in ("arm64", "riscv"):  # Python's liblzma may be too old for these: see test/xz/README.md
        add(f"code.{kind}.xz", (ROOT / "test" / "xz" / f"{kind}.xz").read_bytes(), f"code-{kind}.bin", branch_code(kind, 4003))
    # Two streams with stream padding between them and after (like `cat a.xz b.xz` plus padding).
    add("multi.xz", lzma.compress(b"part one\n") + b"\0" * 8 + lzma.compress(b"part two\n") + b"\0" * 4,
        "multi.txt", b"part one\npart two\n")
    # A 4 KB window goes round all the time; the repeats are long enough for copyWithin, some with the distance shorter than the length.
    wrap = b"".join(big[i:i + 700] * 3 + b"ab" * (i % 90) + bytes(i % 300) for i in range(0, 200_000, 700))
    add("wrap.xz", lzma.compress(wrap, filters=[{"id": lzma.FILTER_LZMA2, "dict_size": 4096}]), "wrap.bin", wrap)
    add("picture.xz", lzma.compress(png), "png.bin", png)
    # Legacy .lzma: size unknown + end marker (what xz --format=lzma writes), and the same with the size filled in.
    add("text.lzma", lzma.compress(big, format=lzma.FORMAT_ALONE), "text.txt", big, xz=False)
    known = bytearray(lzma.compress(small, format=lzma.FORMAT_ALONE))
    known[5:13] = len(small).to_bytes(8, "little")
    add("known.lzma", bytes(known), "small.txt", small, xz=False)
    if shutil.which("xz"):
        def xz(args, data: bytes) -> bytes:
            return subprocess.run(["xz", "-c", *args], input=data, capture_output=True, check=True).stdout
        add("blocks.xz", xz(["-T1", "--block-size=700KiB"], big), "text.txt", big)  # 5 blocks, sizes in the headers
        add("cli-sha256.xz", xz(["--check=sha256", "-6"], big), "text.txt", big)
        add("cli.lzma", xz(["--format=lzma"], small), "small.txt", small, xz=False)
    # Archives inside xz, for untar / uncpio.
    tar_xz = io.BytesIO()
    with tarfile.open(fileobj=tar_xz, mode="w:xz") as t:
        for n in SOURCES:
            t.add(src / n, n)
    (work / "python.tar.xz").write_bytes(tar_xz.getvalue())
    if (work / "newc.cpio").exists():
        (work / "newc.cpio.xz").write_bytes(lzma.compress((work / "newc.cpio").read_bytes()))
    # Damaged: a flipped byte in the data, cut off, a wrong check, junk after the end, an unsupported filter.
    good = lzma.compress(small)
    bad = bytearray(good)
    bad[len(bad) // 2] ^= 0x55
    (work / "corrupt.xz").write_bytes(bad)
    (work / "cut.xz").write_bytes(good[: len(good) // 2])
    badcheck = bytearray(good)
    index_size = (int.from_bytes(good[-8:-4], "little") + 1) * 4  # the footer's backward size
    badcheck[-(12 + index_size + 8)] ^= 1  # first byte of the block's CRC64, just before the index
    (work / "badcheck.xz").write_bytes(badcheck)
    (work / "junk.xz").write_bytes(good + b"junk")
    # An ARM filter with its id changed to one that isn't any filter, and with a start that isn't a multiple of 4.
    armed = bytearray(lzma.compress(small, filters=[{"id": lzma.FILTER_ARM, "start_offset": 4096}, {"id": lzma.FILTER_LZMA2}]))
    end = 12 + armed[12] * 4  # of the block header (its size is its first byte), where its CRC32 is
    assert armed[14:20] == b"\x07\x04\x00\x10\x00\x00"
    for name, at, value in (("unknown-filter.xz", 14, 0x0C), ("odd-start.xz", 16, 2)):
        b = bytearray(armed)
        b[at] = value
        b[end:end + 4] = zlib.crc32(b[12:end]).to_bytes(4, "little")
        (work / name).write_bytes(b)
    return xzs


def lz4_legacy(data: bytes, hc=False) -> bytes:
    """The legacy lz4 format (lz4 -l, what the kernel reads): the magic, then 8 MB blocks, each its compressed size and bytes."""
    import lz4.block
    out = bytearray(b"\x02\x21\x4c\x18")
    for i in range(0, len(data), 8 << 20):
        c = lz4.block.compress(data[i:i + (8 << 20)], store_size=False, mode="high_compression" if hc else "default")
        out += len(c).to_bytes(4, "little") + c
    return bytes(out)


def lz4_unlegacy(data: bytes) -> bytes:
    """Decode the legacy lz4 format (for checking what the browser wrote)."""
    import lz4.block
    assert data[:4] == b"\x02\x21\x4c\x18", "not the legacy lz4 magic"
    out, p = bytearray(), 4
    while p < len(data):
        n = int.from_bytes(data[p:p + 4], "little")
        out += lz4.block.decompress(data[p + 4:p + 4 + n], uncompressed_size=8 << 20)
        p += 4 + n
    return bytes(out)


def make_lz4_fixtures(work: Path, src: Path, text: bytes, png: bytes) -> list:
    """.lz4 files from the Python lz4 module (pip install lz4; none without it: the lz4 tests are then skipped).
    Each entry: { file, want (fixture with the expected output), size (content size from the headers, or null) }."""
    try:
        import lz4.frame as F
    except ImportError:
        return []
    lz4s = []
    def add(name, data: bytes, want: str, raw: bytes, size=True):
        (work / name).write_bytes(data)
        if not (work / want).exists():
            (work / want).write_bytes(raw)
        lz4s.append({"file": name, "want": want, "size": len(raw) if size else None})
    part = text[:3 << 20]
    # Python's defaults: 64 KB linked blocks, the content size, no checksum.
    add("text.lz4", F.compress(text), "bgzf-like.txt", text)
    add("text-4mb.lz4", F.compress(part, block_size=F.BLOCKSIZE_MAX4MB, block_linked=False, content_checksum=True), "lz4-text.txt", part)
    add("text-1mb.lz4", F.compress(part, block_size=F.BLOCKSIZE_MAX1MB, content_checksum=True, block_checksum=True), "lz4-text.txt", part)
    add("text-256k.lz4", F.compress(part, block_size=F.BLOCKSIZE_MAX256KB, store_size=False, content_checksum=True), "lz4-text.txt", part, size=False)
    add("text-hc.lz4", F.compress(part, compression_level=12, content_checksum=True), "lz4-text.txt", part)
    add("text-9.lz4", F.compress(part, compression_level=9, block_linked=False), "lz4-text.txt", part)
    add("random.bin.lz4", F.compress(SOURCES["random.bin"], content_checksum=True), "src/random.bin", SOURCES["random.bin"])  # stored blocks
    add("empty.lz4", F.compress(b"", content_checksum=True), "src/empty.txt", b"", size=False)  # LZ4F stores no size 0
    small = text[:100_000]
    add("small.lz4", F.compress(small, content_checksum=True), "lz4-small.txt", small)
    add("picture.lz4", F.compress(png, store_size=False), "png.bin", png, size=False)
    add("multi.lz4", F.compress(b"part one\n") + F.compress(b"part two\n"), "lz4-multi.txt", b"part one\npart two\n")
    skippable = lambda n, data: (0x184D2A50 + n).to_bytes(4, "little") + len(data).to_bytes(4, "little") + data
    add("skip.lz4", F.compress(small) + skippable(3, b"skip me") + skippable(15, b""), "lz4-small.txt", small)
    # Frames of every length near XXH32's 16-byte stripes (its tail paths), each with a checksum.
    lengths = [1, 3, 4, 5, 15, 16, 17, 31, 32, 33, 100, 1000]
    add("sizes.lz4", b"".join(F.compress(text[:n], content_checksum=True) for n in lengths), "lz4-sizes.txt", b"".join(text[:n] for n in lengths))
    # The legacy format: two 8 MB blocks; then a frame after one (the kernel takes them end to end); then zero padding.
    big = text + text[:100_000]
    add("legacy.lz4", lz4_legacy(big, hc=True), "lz4-big.txt", big, size=False)
    add("legacy-cat.lz4", lz4_legacy(b"part one\n") + F.compress(b"part two\n"), "lz4-multi.txt", b"part one\npart two\n", size=False)
    add("legacy-pad.lz4", lz4_legacy(small) + bytes(1000), "lz4-small.txt", small, size=False)
    # Archives inside lz4, for untar / uncpio.
    tar = io.BytesIO()
    with tarfile.open(fileobj=tar, mode="w") as t:
        for n in SOURCES:
            t.add(src / n, n)
    (work / "python.tar.lz4").write_bytes(F.compress(tar.getvalue()))
    if (work / "newc.cpio").exists():
        (work / "newc.cpio.lz4").write_bytes(lz4_legacy((work / "newc.cpio").read_bytes()))
    # Damaged: a flipped byte, cut off, a wrong checksum, a wrong header checksum, a wrong block checksum,
    # junk after the end; and unsupported: a dictionary (FLG bit 0, id 7).
    good = F.compress(small, content_checksum=True)
    bad = bytearray(good)
    bad[len(bad) // 2] ^= 0x55
    (work / "corrupt.lz4").write_bytes(bad)
    (work / "cut.lz4").write_bytes(good[: len(good) // 2])
    badcheck = bytearray(good)
    badcheck[-1] ^= 1
    (work / "badcheck.lz4").write_bytes(badcheck)
    badhc = bytearray(good)
    badhc[4 + 2 + 8] ^= 1  # FLG, BD, the 8-byte size, then HC
    (work / "badhc.lz4").write_bytes(badhc)
    blk = bytearray(F.compress(small, block_checksum=True))
    blk[4 + 2 + 8 + 1 + 4 + 10] ^= 1  # inside the first block's data
    (work / "badblock.lz4").write_bytes(blk)
    (work / "junk.lz4").write_bytes(good + b"junk")
    desc = bytes([0x40 | 0x20 | 0x01, 0x40]) + (7).to_bytes(4, "little")
    (work / "dict.lz4").write_bytes(b"\x04\x22\x4d\x18" + desc + bytes([(xxh32(desc) >> 8) & 0xFF]) + bytes(4))
    return lz4s


def lzip_member(data: bytes, dict_size=1 << 20, preset=6) -> bytes:
    """One lzip member, built by hand: "LZIP", version 1, the coded dictionary size (a power of 2 here),
    raw LZMA1 (lc 3, lp 0, pb 2, with an end marker, which liblzma's raw encoder always writes), then the
    CRC-32 of the data, its size and the member's size. lzip 1.23 writes the same LZMA bytes."""
    import lzma
    assert dict_size & (dict_size - 1) == 0
    lz = lzma.compress(data, format=lzma.FORMAT_RAW,
                       filters=[{"id": lzma.FILTER_LZMA1, "preset": preset, "lc": 3, "lp": 0, "pb": 2, "dict_size": dict_size}])
    head = b"LZIP\x01" + bytes([dict_size.bit_length() - 1])
    return head + lz + struct.pack("<IQQ", zlib.crc32(data), len(data), 6 + len(lz) + 20)


def compress_z(data: bytes, bits=16, block=True, clear_at=()) -> bytes:
    """A Unix compress (.Z) file, written by hand the way compress(1) does: LSB-first LZW codes from 9 up to
    `bits` wide, padded to a multiple of 8 codes when the width changes or the table is cleared. `block`: the
    header's block mode, where code 256 clears the table (done before the bytes at `clear_at`)."""
    out = bytearray([0x1F, 0x9D, bits | (0x80 if block else 0)])
    first, top = (257 if block else 256), 1 << bits
    acc = count = 0          # bits of the current group
    width, codes = 9, 0      # codes written at this width
    table, free = {}, first

    def put(code):
        nonlocal acc, count, codes
        acc |= code << count
        count += width
        codes += 1
        while count >= 8:
            out.append(acc & 255)
            acc >>= 8
            count -= 8

    def pad():
        nonlocal codes
        while codes % 8:
            put(0)
        codes = 0

    clears = set(clear_at)
    cur = -1
    for i, c in enumerate(data):
        if cur < 0:
            cur = c
            continue
        nxt = table.get((cur, c))
        if nxt is not None and i not in clears:
            cur = nxt
            continue
        put(cur)
        # The reader adds its string one code later, so the width grows once `free` was past this width's last
        # code before this one. That takes a 9-bit file to 10 bits: compress and gzip agree on it, 7-Zip doesn't.
        wider = free >= 1 << width and (width < bits or width == bits == 9)
        if free < top:
            table[cur, c] = free
            free += 1
        if i in clears:
            if wider:
                pad()
                width += 1
            put(256)
            pad()
            table, free, width = {}, first, 9
        elif wider:
            pad()
            width += 1
        cur = c
    if cur >= 0:
        put(cur)
    if count:
        out.append(acc & 255)
    return bytes(out)


def make_compress_fixtures(work: Path, src: Path, text: bytes, png: bytes) -> list:
    """.Z files, all from compress_z (few systems still have compress). gzip must read each one back, and 7-Zip where it's
    installed. Each entry: { file, want (fixture with the expected output), bits }."""
    files = []
    seven = shutil.which("7z")
    def add(name, want: str, raw: bytes, **how):
        data = compress_z(raw, **how)
        (work / name).write_bytes(data)
        if not (work / want).exists():
            (work / want).write_bytes(raw)
        assert (work / want).read_bytes() == raw, want
        if shutil.which("gzip"):
            assert subprocess.run(["gzip", "-dc"], input=data, check=True, capture_output=True).stdout == raw, f"gzip -d: {name}"
        if seven and how.get("bits") != 9:
            assert subprocess.run([seven, "x", "-so", "-tZ", str(work / name)], check=True, capture_output=True).stdout == raw, f"7z: {name}"
        files.append({"file": name, "want": want, "bits": how.get("bits", 16)})
    part = text[:300_000]
    add("text.Z", "compress-text.txt", part)
    add("text-12.Z", "compress-text.txt", part, bits=12)
    add("text-10.Z", "compress-text.txt", part, bits=10)
    add("text-9.Z", "compress-small.txt", part[:20_000], bits=9)
    add("noblock.Z", "compress-text.txt", part, block=False)  # compress 2.0: no clear code
    add("clears.Z", "compress-text.txt", part, clear_at=(5, 300, 301, *range(5000, 5300, 17), 100_000, 250_000))
    add("random.bin.Z", "src/random.bin", SOURCES["random.bin"])
    add("zeros.Z", "compress-zeros.bin", bytes(3_000_000))  # strings of up to 2 KB, each one the code being added
    add("empty.Z", "src/empty.txt", b"")
    add("one.Z", "compress-one.txt", b"a")
    add("picture.Z", "png.bin", png)
    add("big.Z", "compress-big.bin", (SOURCES["random.bin"] * 5)[:1_200_000])  # more than one read of the input
    tar = io.BytesIO()
    with tarfile.open(fileobj=tar, mode="w") as t:
        for n in SOURCES:
            t.add(src / n, n)
    (work / "python.tar.Z").write_bytes(compress_z(tar.getvalue()))
    if (work / "newc.cpio").exists():
        (work / "newc.cpio.Z").write_bytes(compress_z((work / "newc.cpio").read_bytes()))
    # Damaged: cut inside a code, a code that isn't in the table yet, codes of 17 bits.
    good = compress_z(part)
    (work / "cut.Z").write_bytes(good[:100_000] if len(good) > 100_000 else good[:-1])
    (work / "corrupt.Z").write_bytes(good[:3] + b"\x61\xfe\xff" + good[6:])
    (work / "bits17.Z").write_bytes(b"\x1f\x9d\x91" + good[3:])
    return files


def lzo_library():
    """The LZO library (liblzo2, which squashfs-tools and others bring in) through ctypes, or None."""
    name = ctypes.util.find_library("lzo2")
    return ctypes.CDLL(name) if name else None


def lzo_block(data: bytes, best=False) -> bytes:
    """One LZO1X block from liblzo2 (LZO1X-1, or LZO1X-999 for `best`); without the library, the data as it is,
    which lzop_file then stores."""
    lib = lzo_library()
    if not lib:
        return data
    out = ctypes.create_string_buffer(len(data) + len(data) // 16 + 67)
    size = ctypes.c_size_t(len(out))
    work = ctypes.create_string_buffer(1 << 20)  # more than either needs
    fn = lib.lzo1x_999_compress if best else lib.lzo1x_1_compress
    assert fn(data, ctypes.c_size_t(len(data)), out, ctypes.byref(size), work) == 0
    return out.raw[: size.value]


LZOP_MAGIC = b"\x89LZO\0\r\n\x1a\n"


def lzop_file(data: bytes, name=b"", best=False, sums=0x1, filt=0, header_crc=False, extra=None, old=False, block=256 << 10,
              flags=0, method=None, needs=0x940) -> bytes:
    """One lzop part, by hand as lzop 1.04 writes it. `sums`: the flags for each block's checksums (Adler-32 of the data 1
    and packed data 2, CRC-32 100 and 200 hex); `old`: a header from before lzop 0.94, which has fewer fields."""
    flags |= sums | (0x800 if filt else 0) | (0x1000 if header_crc else 0) | (0x40 if extra is not None else 0) | 0x03000000
    check = zlib.crc32 if header_crc else zlib.adler32
    method = method or (3 if best else 1)
    head = struct.pack(">HHB", 0x930, 0x1000, method) if old else struct.pack(">HHHBB", 0x1040, 0x20A0, needs, method, 9 if best else 5)
    head += struct.pack(">I", flags) + (struct.pack(">I", filt) if filt else b"")
    head += struct.pack(">II", 0o100644, 1715000000) + (b"" if old else bytes(4)) + bytes([len(name)]) + name
    out = LZOP_MAGIC + head + struct.pack(">I", check(head))
    if extra is not None:
        e = struct.pack(">I", len(extra)) + extra
        out += e + struct.pack(">I", check(e))
    for i in range(0, len(data), block):
        raw = data[i:i + block]
        less = bytes((c - (raw[k - filt] if k >= filt else 0)) & 255 for k, c in enumerate(raw)) if filt else raw
        packed = lzo_block(less, best)
        if len(packed) >= len(raw):
            packed = less
        out += struct.pack(">II", len(raw), len(packed))
        for flag, fn, of in ((0x1, zlib.adler32, raw), (0x100, zlib.crc32, raw), (0x2, zlib.adler32, packed), (0x200, zlib.crc32, packed)):
            if sums & flag and (flag in (0x1, 0x100) or len(packed) < len(raw)):
                out += struct.pack(">I", fn(of))
        out += packed
    return out + bytes(4)


# A file lzop 1.04 itself wrote (`lzop -9 hello.txt`), so there's a real one whatever is installed.
REAL_LZOP = ("iUxaTwANChoKEEAgoAlAAwkDAAABAACBtGY40sAAAAAACWhlbGxvLnR4dHjZCHoAAAAyAAAAGdLtEgoiaGVsbG8gZnJvbSBsem9wLCA+QQAKEQAA"
             "AAAAAA==")


def make_lzop_fixtures(work: Path, src: Path, text: bytes, png: bytes) -> list:
    """.lzo files: a real one, others built by hand around liblzo2's blocks (stored ones without it), and more from lzop
    when it's installed, which then checks the hand-built ones too. Each entry: { file, want, parts, checksum, trailing }."""
    files = []
    lzop = shutil.which("lzop")
    def add(name, want: str, raw: bytes, data: bytes, parts=1, checksum=True, trailing=0):
        (work / name).write_bytes(data)
        if not (work / want).exists():
            (work / want).write_bytes(raw)
        assert (work / want).read_bytes() == raw, want
        if lzop:
            # Exit status 2 is a warning: several files, or bytes after the end.
            r = subprocess.run([lzop, "-dcq"], input=data, capture_output=True)
            assert r.returncode in (0, 2) and r.stdout == raw, f"lzop -dc: {name}: {r.stderr}"
        files.append({"file": name, "want": want, "parts": parts, "checksum": checksum, "trailing": trailing})
    part, small = text[:1_000_000], text[:20_000]
    add("real.lzo", "lzop-real.txt", b"hello from lzop, " * 2 + b"hello from lzop\n", base64.b64decode(REAL_LZOP))
    add("text.lzo", "lzop-text.txt", part, lzop_file(part, b"notes.txt"))
    add("text-999.lzo", "lzop-text.txt", part, lzop_file(part, best=True, sums=0x3))
    add("crc.lzo", "lzop-text.txt", part, lzop_file(part, sums=0x300, header_crc=True, needs=0x1001))
    add("allsums.lzo", "lzop-text.txt", part, lzop_file(part, sums=0x303))
    add("nosum.lzo", "lzop-text.txt", part, lzop_file(part, sums=0), checksum=False)
    add("filter1.lzo", "lzop-small.txt", small, lzop_file(small, filt=1, needs=0x950))
    add("filter16.lzo", "lzop-small.txt", small, lzop_file(small, filt=16, needs=0x950, block=5000))
    add("old.lzo", "lzop-small.txt", small, lzop_file(small, old=True))
    add("extra.lzo", "lzop-small.txt", small, lzop_file(small, extra=b"some extra field"))
    add("random.bin.lzo", "src/random.bin", SOURCES["random.bin"], lzop_file(SOURCES["random.bin"], sums=0x3))  # stored blocks
    add("zeros.lzo", "lzop-zeros.bin", bytes(1_000_000), lzop_file(bytes(1_000_000)))
    add("empty.lzo", "src/empty.txt", b"", lzop_file(b""))
    add("picture.lzo", "png.bin", png, lzop_file(png))
    add("multi.lzo", "lzop-multi.txt", b"part one\npart two\n",
        lzop_file(b"part one\n", b"one.txt", flags=0x400) + lzop_file(b"", b"none.txt", flags=0x400) + lzop_file(b"part two\n", b"two.txt", flags=0x400), parts=3)
    add("padded.lzo", "lzop-small.txt", small, lzop_file(small) + bytes(1000), trailing=1000)
    add("trailing.lzo", "lzop-small.txt", small, lzop_file(small) + b"not lzop", trailing=8)
    if lzop:
        for opts in (["-1"], ["-9"], ["-F"], ["--crc32", "-CC"], ["--filter=3"]):
            data = subprocess.run([lzop, "-c", *opts], input=part, check=True, capture_output=True).stdout
            add(f"tool{''.join(opts)}.lzo", "lzop-text.txt", part, data, checksum="-F" not in opts)
    tar = io.BytesIO()
    with tarfile.open(fileobj=tar, mode="w") as t:
        for n in SOURCES:
            t.add(src / n, n)
    (work / "python.tar.lzo").write_bytes(lzop_file(tar.getvalue()))
    if (work / "newc.cpio").exists():
        (work / "newc.cpio.lzo").write_bytes(lzop_file((work / "newc.cpio").read_bytes()))
    # Damaged, or asking for something lzop doesn't have.
    rnd = SOURCES["random.bin"][:1000]
    good = lzop_file(rnd)  # one stored block, so a flipped byte is the checksum's to find
    def flip(b, at): return b[:at] + bytes([b[at] ^ 0xFF]) + b[at + 1:]
    (work / "badsum.lzo").write_bytes(flip(good, len(good) - 10))
    (work / "badcrc.lzo").write_bytes(flip(lzop_file(rnd, sums=0x100), len(good) - 10))
    (work / "badhead.lzo").write_bytes(flip(good, 26))
    (work / "cut.lzo").write_bytes(good[:500])
    (work / "noend.lzo").write_bytes(good[:-4])
    size_at = len(good) - 4 - len(rnd) - 12
    (work / "badsize.lzo").write_bytes(good[:size_at] + struct.pack(">I", 65 << 20) + good[size_at + 4:])
    (work / "method.lzo").write_bytes(lzop_file(rnd, method=7))
    (work / "newer.lzo").write_bytes(lzop_file(rnd, needs=0x2010))
    (work / "flags.lzo").write_bytes(lzop_file(rnd, flags=0x4000))
    return files


# Files the real xar tool wrote (2009 and 2018), from libarchive's test_read_format_xar.c: a hard link to a file, a file in
# a folder, and two files. Other fixtures are built by hand, so there are real ones whatever is installed.
REAL_XARS = {
  "real-link.xar": (
    "eGFyIQAcAAEAAAAAAAABxgAAAAAAAARwAAAAAXjaxFTJbtswFLznKwjdVa62RYNW0EvRe9NLbzQXiYg2SFTg5OtLUlIMp3FvRQEBGg6Ho6f3Bh"
    "SPl7YBL2acXN+dMvwFZcB0qteuq07Zz6dveZE9lg/iIsfyAQjfq/ACQo1G+nAi9641JUGI55jkiDxheqToSLmAt5J0qDbqeZpbMPnXxpyyqZY4"
    "iztA9NZOxpdIwBUldnJv0VzABKIF3DzSyrrGAKdPGVlt1J1y2K9wcqsDiDZBzA8oRzjKEDrGBwdZe5XJez8XZPIqq8Z+Hko1GwEXuLBOlxghHM"
    "iAEjVPZlx0CS3cu2zeZG2vTYn2jIViIkykfx0MaFz3HGaUlbUcdVwIGPlF0clQ0HUjLVPLYpdu27V1XUsvEwKiMV3l65JQAVe48Os4yO1k1tHg"
    "/XU0gdtys81XDkPjVAoBvOTVmxsyuErlqGr3YnT+MRM/vn8N1dmCUk2sVphTxqk8s4JLLQm1hT1wbPfEKrrnRZjDR6OtlosfpfJ3v7DTB3ZWZ3"
    "Xgmlp+tkza4M2KokCG7ch+x6xBiocc/+m0NA++d++fxO5z2X+MXT+6ynWy+Uv6LP4kd0EVLw0B0xXyGwAA//8DAIgySXtnv8YBKfIcQAU8SSWf"
    "q3yOxaV54HjaykjNycnPgBNcAAAAAP//AwA39wZH"),
  "real-dir.xar": (
    "eGFyIQAcAAEAAAAAAAABuwAAAAAAAAOKAAAAAXjafFPJbtswFLznKwTdVS6iFhq0gl6K3JNeeqO52ES1QaICO19fkqIcu1kAARo+zhsNn4bs8d"
    "y1yauaZjP0+xT9gGmiejFI0x/36e+XX1mdPjYP7Myn5iFhdhDulTAxKW5dR2ZNpxoMIc0QziB+QWhX4F1RMXBPCU0nJf7OS5fM9tKqfTqfOEr9"
    "TsIGrWdlG8hARKE6mzcvzkAAXgJsGmGlTasSI53tKGMvo2qkmZSww3RhIKzDTs+7sIMYCDAUr/147U+Y5JavMGGt6o/21OCcgQjjRrSI791ufl"
    "H57tcXt2lup+bj2BoRRgPO2fHNjCnYuHwSJ/OqZPb/qJ6ffroz6jrPJdZSIJoTmvMDqSmXHOe61hVFusRa5CWtGfggdHVzthMX9stPFLIiB3EQ"
    "FZW5pgdNuHbipK5rqEiBy4JoBQWlDHxUijME70Nk4vN8kPqP+5VbMByvCxjRCmYQeR6EO/8gx+tuePwbHr/hHadhGRuxKAZWGMtGNghCFwKP1t"
    "oyq2llBhSLV+JyJXaDVA0sCXGWPFyrIWI+SDdpi3HTd2EDnrSGOCLX4a8TA+Fy/QMAAP//AwCNsQZ2pnrDuxM9ReIrO9CIx1h7vTCdAUR42spI"
    "zcnJz4ATXAAAAAD//wMAN/cGRw=="),
  "real-two.xar": (
    "eGFyIQAcAAEAAAAAAAACMQAAAAAAAAaqAAAAAXjazJXLjpswFIb3eQrEnuILvhA5zK5PMN10Z+xDgoZLBCTNzNPXNjBpNNNR2kqjigW/j3+f42"
    "M+ZPVwaZvoDMNY990uxl9QHEFnelt3+1387fFrIuOHYqMueig2kZp6416RMgPoya1IprqFgiAsE0QSwh9xvsVoS/PvKr31hFUHME/jqY3G6bmB"
    "XTweNI79TKT6qhphKpBKFxWiY/3is6s0CJ8iXXOEUVU3ENV2F5MljdWTDipSDXT76RBWL3KOL/mz21JLLUyutVxsPYl1w/p4bGoTukovyf6lPs"
    "bpYtWDOdRnsMn7TWaSllhwTgmjAnMoBakg57k0mJQMM4yk1SLTKn2TaN3LZRq0mX5bgcucuiI6k0C4cA/XOUI0d+mJKC3nbiC0wSp9m2k+vPT1"
    "9Hwx8gsVjAshCEfZ0q7Spln7NgbGsTiNMGy3w49ksx/609HJJNn00yFEnXR9zca50rpemXcAQnKLmQdoBSdS7Qe29mrTH9j01bavbYERcgR4FU"
    "J+/4XuJnhSadBz9NV4Wo1tb6FAPMtcYS9n7OBcG+h6V5pRd47rMEzWnffliOXCwzgPw8z0fITCM6zSIEOw026bleMwiMC8t9zyjv+Yd/LJvDuY"
    "MZQ8Z477jEnA0iDMQAtpCDW8ksJ9JWb/nndgGabW0kzTinJrRCUBqHW/gYEy07zSosTE/hPv9NN4R/fxju7jHf0nvOP8Xt7xO7w7l79uVBoun5"
    "8AAAD//wMA5b7tzCoQc56EEy4n4Y1v+J6u0AqPKsr3eNrLz0stKc8vyShKTeUCACFMBL942kvLLy1KyyxLLc6s4AIAIPoExQ=="),
}


def xar_file(files: list, toc_sum="sha1", header=28, version=1, alg=None, extra="", heap_extra=b"", toc=None, toc_size=None) -> bytes:
    """A xar by hand. files: [{ name, type, data, enc ('gzip' (zlib), 'realgzip', 'bzip2', 'xz', 'lzma', None), sum, xml, kids, … }]."""
    hashes = {"sha1": hashlib.sha1, "md5": hashlib.md5, "sha256": hashlib.sha256, "sha512": hashlib.sha512}
    heap = bytearray(hashes[toc_sum]().digest_size if toc_sum else 0)
    ids = iter(range(1, 10 ** 6))
    pack = {None: lambda d: d, "gzip": zlib.compress, "realgzip": gzip.compress, "bzip2": bz2.compress, "xz": lzma.compress,
            "lzma": lambda d: lzma.compress(d, format=lzma.FORMAT_ALONE), "odd": lambda d: d}
    style = {None: "octet-stream", "realgzip": "x-gzip"}
    def element(f):
        out = f'<file id="{next(ids)}">'
        if f.get("data") is not None:
            data, enc = f["data"], f.get("enc")
            packed = f.get("packed", pack[enc](data))
            kind = f.get("sum", "sha1")
            out += (f'<data><length>{len(packed)}</length><offset>{f.get("offset", len(heap))}</offset><size>{f.get("size", len(data))}</size>'
                    f'<encoding style="application/{style.get(enc, f"x-{enc}")}"/>')
            if kind:
                hx = hashes.get(kind, hashlib.sha1)
                out += (f'<{f.get("sumtag", "extracted")}-checksum style="{kind}">{hx(data).hexdigest()}</{f.get("sumtag", "extracted")}-checksum>'
                        f'<archived-checksum style="{kind}">{hx(packed).hexdigest()}</archived-checksum>')
            out += "</data>"
            heap.extend(packed)
        name = f.get("rawname") or f"<name>{f['name']}</name>"
        out += f.get("type_xml") or f"<type>{f.get('type', 'file')}</type>"
        out += f'<mode>0644</mode><mtime>2024-05-06T12:53:20Z</mtime>{f.get("xml", "")}{name}'
        return out + "".join(element(k) for k in f.get("kids", [])) + "</file>"
    body = "".join(element(f) for f in files)
    if toc is None:
        check = f'<checksum style="{toc_sum}"><offset>0</offset><size>{len(heap[:hashes[toc_sum]().digest_size])}</size></checksum>' if toc_sum else ""
        toc = f'<?xml version="1.0" encoding="UTF-8"?>\n<xar>\n <toc>\n  <creation-time>2024-05-06T12:53:20</creation-time>{check}{extra}{body}</toc>\n</xar>\n'
    raw = toc.encode()
    z = zlib.compress(raw)
    if toc_sum:
        d = hashes[toc_sum](z).digest()
        heap[:len(d)] = d
    alg = {None: 0, "sha1": 1, "md5": 2, "sha256": 3, "sha512": 4}[toc_sum] if alg is None else alg
    return (struct.pack(">4sHHQQI", b"xar!", header, version, len(z), len(raw) if toc_size is None else toc_size, alg).ljust(header, b"\0")
            + z + bytes(heap) + heap_extra)


def pbzx_file(data: bytes, chunk=1 << 24, stored=()) -> bytes:
    """pbzx by hand: chunks of xz, or stored as they are for the chunk numbers in `stored`."""
    out = b"pbzx" + struct.pack(">Q", chunk)
    for i, at in enumerate(range(0, len(data), chunk)):
        part = data[at:at + chunk]
        packed = part if i in stored else lzma.compress(part)
        out += struct.pack(">QQ", len(part), len(packed)) + packed
    return out


def make_xar_fixtures(work: Path, src: Path) -> list:
    """.xar files: real ones, and ones built by xar_file, read back by 7-Zip when it's installed (it knows gzip, bzip2 and stored).
    Each entry: { file, files: { name: fixture with its content }, others: { name: link target or special }, checksum }."""
    out = []
    def flip(b, at): return b[:at] + bytes([b[at] ^ 0xFF]) + b[at + 1:]
    def add(name, data, files, others=None, checksum="sha1", tool=False):
        (work / name).write_bytes(data)
        out.append({"file": name, "files": files, "others": others or {}, "checksum": checksum})
        if tool and find_7z():
            for n, want in files.items():
                r = subprocess.run([find_7z(), "e", "-so", str(work / name), n], capture_output=True)
                assert r.returncode == 0 and r.stdout == (work / want).read_bytes(), f"7-Zip: {name}: {n}: {r.stderr}"
    (work / "xar-real.txt").write_bytes(b"hellohellohello\n")
    (work / "xar-one.txt").write_bytes(b"onetwothree\n")
    (work / "xar-two.txt").write_bytes(b"fourfivesix\n")
    real = {n: base64.b64decode(d) for n, d in REAL_XARS.items()}
    add("real-link.xar", real["real-link.xar"], {"f1": "xar-real.txt"}, {"hardlink": "f1"})
    add("real-dir.xar", real["real-dir.xar"], {"dir1/f1": "xar-real.txt"})
    add("real-two.xar", real["real-two.xar"], {"f1": "xar-one.txt", "f2": "xar-two.txt"})

    # Every source file, in folders, each with another compression and checksum.
    tree, folders, encs, want = [], {}, ["gzip", None, "bzip2"], {}
    def put(n, enc, kind):
        level, path = tree, ""
        *dirs, base = n.split("/")
        for d in dirs:
            path += d + "/"
            if path not in folders:
                folders[path] = {"name": d, "type": "directory", "kids": []}
                level.append(folders[path])
            level = folders[path]["kids"]
        level.append({"name": base, "data": SOURCES[n], "enc": enc, "sum": kind})
        want[n] = f"src/{n}"
    for i, n in enumerate(SOURCES):
        put(n, encs[i % 3], "sha1")
    add("sha1.xar", xar_file(tree), want, tool=True)
    add("sha256.xar", xar_file(tree, toc_sum="sha256"), want, checksum="sha256", tool=True)
    add("sha512.xar", xar_file(tree, toc_sum="sha512"), want, checksum="sha512")
    add("nosum.xar", xar_file(tree, toc_sum=None), want, checksum=None)
    add("header64.xar", xar_file(tree, toc_sum="sha256", header=64), want, checksum="sha256")
    hello, rnd = SOURCES["hello.txt"], SOURCES["random.bin"]
    add("encodings.xar", xar_file([
        {"name": "a.xz.txt", "data": hello, "enc": "xz", "sum": "sha256"}, {"name": "a.lzma.txt", "data": hello, "enc": "lzma", "sum": "md5"},
        {"name": "a.gz.txt", "data": hello, "enc": "realgzip", "sum": "sha512"}, {"name": "nosum.txt", "data": hello, "enc": "gzip", "sum": None},
        {"name": "oddsum.txt", "data": hello, "enc": "gzip", "sum": "whirlpool"}, {"name": "random.bin", "data": rnd, "enc": "gzip"},
        {"name": "empty.txt", "data": b"", "enc": "gzip"}, {"name": "nodata.txt"}], toc_sum="md5"),
        {"a.xz.txt": "src/hello.txt", "a.lzma.txt": "src/hello.txt", "a.gz.txt": "src/hello.txt", "nosum.txt": "src/hello.txt",
         "oddsum.txt": "src/hello.txt", "random.bin": "src/random.bin", "empty.txt": "src/empty.txt", "nodata.txt": "src/empty.txt"}, checksum="md5")
    b64name = base64.b64encode("tab\there ✓".encode()).decode()
    add("names.xar", xar_file([
        {"name": "a &amp; b &lt;1&gt; &#x2713;&#10003;", "data": hello}, {"name": "<![CDATA[c & d]]>", "data": hello},
        {"rawname": f'<name enctype="base64">{b64name}</name>', "data": hello},
        {"name": "sym", "type": "symlink", "xml": '<link type="file">a/b</link>'}, {"name": "fifo", "type": "fifo"},
        {"name": "null", "type": "character special", "xml": "<device><major>1</major><minor>3</minor></device>"},
        {"name": "dir", "type": "directory", "xml": '<!-- <file> --><ea id="0"><name>com.apple.x</name><length>1</length><offset>0</offset><size>1</size></ea>'},
    ]), {"a & b <1> ✓✓": "src/hello.txt", "c & d": "src/hello.txt", "tab\there ✓": "src/hello.txt"},
        {"sym": "a/b", "fifo": "fifo", "null": "char device"})

    # A flat package, as pkgbuild + productbuild lay one out: the payload is a cpio in pbzx, the scripts a cpio.gz.
    pays = {}
    if (work / "newc.cpio").exists():
        cpio = (work / "newc.cpio").read_bytes()
        pays = {"payload.pbzx": pbzx_file(cpio), "chunks.pbzx": pbzx_file(cpio, chunk=100_000, stored=(1,)),
                "exact.pbzx": pbzx_file(cpio, chunk=len(cpio))}  # the only chunk is a full one
    else:
        pays = {"payload.pbzx": pbzx_file(b"no cpio here")}
    for n, d in pays.items():
        (work / n).write_bytes(d)
    payload = pays["payload.pbzx"]
    (work / "cut.pbzx").write_bytes(payload[:-10])
    (work / "cutchunk.pbzx").write_bytes(payload + b"\0")
    (work / "size.pbzx").write_bytes(payload[:12] + struct.pack(">Q", struct.unpack(">Q", payload[12:20])[0] + 1) + payload[20:])
    (work / "kind.pbzx").write_bytes(b"pbzx" + struct.pack(">QQQ", 1 << 24, 1000, 8) + b"bvx2\0\0\0\0")
    dist = b"<installer-gui-script/>\n"
    (work / "xar-dist.txt").write_bytes(dist)
    def package(payload_name): return xar_file([
        {"name": "Distribution", "data": dist, "enc": "gzip"},
        {"name": "hello.pkg", "type": "directory", "kids": [{"name": "PackageInfo", "data": b"<pkg-info/>\n", "enc": "gzip"},
                                                            {"name": payload_name, "data": payload}]},
    ], extra='<signature style="RSA"><offset>20</offset><size>256</size></signature>')
    pkg = package("Payload")
    (work / "xar-info.txt").write_bytes(b"<pkg-info/>\n")
    add("hello.pkg", pkg, {"Distribution": "xar-dist.txt", "hello.pkg/PackageInfo": "xar-info.txt", "hello.pkg/Payload": "payload.pbzx"})
    # 7-Zip goes straight on into a file called Payload, so it checks the same package with another name there.
    add("body.pkg", package("Body"), {"Distribution": "xar-dist.txt", "hello.pkg/PackageInfo": "xar-info.txt", "hello.pkg/Body": "payload.pbzx"}, tool=True)
    (work / "cut.pkg").write_bytes(pkg[:-100])

    # Damaged, or asking for something we don't have. One file, stored, so a flipped byte is the checksum's to find.
    one = [{"name": "a.bin", "data": rnd[:1000]}]
    good = xar_file(one)
    toc_len, = struct.unpack(">Q", good[8:16])
    (work / "badsum.xar").write_bytes(flip(good, len(good) - 10))
    (work / "badsum2.xar").write_bytes(flip(xar_file([dict(one[0], sumtag="unarchived")]), -10 % len(xar_file([dict(one[0], sumtag="unarchived")]))))  # some tools' name for it
    (work / "badtocsum.xar").write_bytes(flip(good, 28 + toc_len))
    (work / "badtoc.xar").write_bytes(flip(good, 28 + toc_len // 2))
    (work / "cuttoc.xar").write_bytes(good[:200])
    (work / "version.xar").write_bytes(xar_file(one, version=2))
    (work / "hugetoc.xar").write_bytes(xar_file(one, toc_size=1 << 40))
    (work / "smalltoc.xar").write_bytes(xar_file(one, toc_size=100))
    (work / "short.xar").write_bytes(xar_file([dict(one[0], size=1001)]))
    (work / "long.xar").write_bytes(xar_file([dict(one[0], size=999)]))
    (work / "odd.xar").write_bytes(xar_file([dict(one[0], enc="odd")]))
    (work / "offset.xar").write_bytes(xar_file([dict(one[0], offset=-5)]))
    (work / "xml.xar").write_bytes(xar_file([], toc="<xar><toc></xar>"))
    (work / "doctype.xar").write_bytes(xar_file([], toc='<!DOCTYPE xar [<!ENTITY a "aaaa">]><xar><toc>&a;</toc></xar>'))
    deep = []
    for _ in range(300):
        deep = [{"name": "d", "type": "directory", "kids": deep}]
    (work / "deep.xar").write_bytes(xar_file(deep))
    return out


class LzxPacker:
    """A small LZX compressor (hash-table matches, no lazy ones), for the cab fixtures. blocks: [(type, size)], types 1 verbatim,
    2 aligned, 3 uncompressed, repeated until the data ends. x86: make CALL targets absolute first, as makecab does."""
    SLOTS = {15: 30, 16: 32, 17: 34, 18: 36, 19: 38, 20: 42, 21: 50}

    def __init__(self, window: int, blocks: list, x86=False):
        self.window, self.blocks, self.x86 = window, blocks, x86
        self.extra = [0 if i < 4 else min(17, (i >> 1) - 1) for i in range(50)]
        self.base = [sum(1 << e for e in self.extra[:i]) for i in range(50)]

    @staticmethod
    def lengths(freq: dict, n: int, limit: int) -> list:
        """Huffman code lengths of at most `limit` bits. The code is always complete: with one symbol, a second gets a code too."""
        freq = {s: f for s, f in freq.items() if f}
        if not freq:
            return [0] * n
        if len(freq) == 1:
            freq[0 if 0 not in freq else 1] = 1
        while True:
            heap = [(f, s, (s,)) for s, f in freq.items()]
            heapq.heapify(heap)
            lens = dict.fromkeys(freq, 0)
            while len(heap) > 1:
                a, b = heapq.heappop(heap), heapq.heappop(heap)
                for s in a[2] + b[2]:
                    lens[s] += 1
                heapq.heappush(heap, (a[0] + b[0], a[1], a[2] + b[2]))
            if max(lens.values()) <= limit:
                return [lens.get(s, 0) for s in range(n)]
            freq = {s: (f + 1) // 2 for s, f in freq.items()}

    @staticmethod
    def codes(lens: list) -> list:
        out, code = [0] * len(lens), 0
        for length in range(1, 17):
            code <<= 1
            for s, n in enumerate(lens):
                if n == length:
                    out[s] = code
                    code += 1
        return out

    def put(self, value, n):
        self.acc = (self.acc << n) | value
        self.n += n
        while self.n >= 16:
            self.n -= 16
            self.out += struct.pack("<H", (self.acc >> self.n) & 0xFFFF)
            self.acc &= (1 << self.n) - 1

    def align(self, always=False):
        if self.n or always:
            self.put(0, 16 - self.n)

    def put_lengths(self, old: list, new: list):
        """Differences from the old lengths, with the run codes: 17 and 18 for zeros, 19 for a length 4 or 5 times over."""
        syms, i = [], 0
        while i < len(new):
            run = 1
            while i + run < len(new) and new[i + run] == new[i]:
                run += 1
            if new[i] == 0 and run >= 20:
                run = min(run, 51); syms.append((18, run - 20, 5, None))
            elif new[i] == 0 and run >= 4:
                run = min(run, 19); syms.append((17, run - 4, 4, None))
            elif run >= 4:
                run = min(run, 5); syms.append((19, run - 4, 1, (old[i] - new[i]) % 17))
            else:
                run = 1; syms.append(((old[i] - new[i]) % 17, 0, 0, None))
            i += run
        freq = collections.Counter(s[0] for s in syms) + collections.Counter(s[3] for s in syms if s[3] is not None)
        lens = self.lengths(freq, 20, 15)
        codes = self.codes(lens)
        for n in lens:
            self.put(n, 4)
        for s, extra, bits, then in syms:
            self.put(codes[s], lens[s])
            self.put(extra, bits)
            if then is not None:
                self.put(codes[then], lens[then])

    def pack(self, data: bytes) -> list:
        """[(packed, size)] for each 32 KB frame."""
        frame = 1 << 15
        size = len(data)
        self.acc = self.n = 0
        self.out = bytearray()
        self.put(1 if self.x86 else 0, 1)
        if self.x86:
            self.put(size >> 16, 16); self.put(size & 0xFFFF, 16)
            buf = bytearray(data)
            for f in range(0, size, frame):
                i, end = f, min(size, f + frame) - 10
                while i < end:
                    if buf[i] != 0xE8:
                        i += 1; continue
                    rel, = struct.unpack_from("<i", buf, i + 1)
                    if -i <= rel < size - i:
                        struct.pack_into("<i", buf, i + 1, rel + i)
                    elif size - i <= rel < size:
                        struct.pack_into("<i", buf, i + 1, rel - size)
                    i += 5
            data = bytes(buf)
        frames, seen, recent = [], {}, [1, 1, 1]
        main, length = [0] * (256 + 8 * self.SLOTS[self.window]), [0] * 249
        odd = False
        def end_frame(at):
            nonlocal frames
            self.align()
            frames.append((bytes(self.out), at - frame * len(frames)))
            self.out.clear()
        at, kinds = 0, itertools.cycle(self.blocks)
        while at < size:
            kind, n = next(kinds)
            stop = min(size, at + n)
            if odd:
                self.out += b"\0"
            odd = False
            self.put(kind, 3); self.put(stop - at, 24)
            if kind == 3:
                self.align(always=self.n == 0)
                self.out += struct.pack("<III", *recent)
                odd = (stop - at) % 2 == 1
                while at < stop:
                    e = min(stop, (at // frame + 1) * frame)
                    self.out += data[at:e]
                    at = e
                    if at == stop and odd and (at % frame == 0 or at == size):
                        self.out += b"\0"; odd = False
                    if at % frame == 0 or at == size:
                        end_frame(at)
                continue
            # Tokens first (to count them), then the codes, then the tokens packed.
            tokens, i = [], at
            while i < stop:
                limit = min(stop, (i // frame + 1) * frame, i + 257) - i
                best, off = 0, 0
                for o in ([*recent, i - seen.get(data[i:i + 3], i)] if limit >= 3 else recent):
                    if not 0 < o <= min(i, (1 << self.window) - 3):
                        continue
                    k = 0
                    while k < limit and data[i + k] == data[i + k - o]:
                        k += 1
                    if k > best:
                        best, off = k, o
                if best < 2 or (best == 2 and off not in recent):
                    best = 1
                    tokens.append((i, data[i], None, None))
                else:
                    if off == recent[0]: slot, low = 0, 0
                    elif off == recent[1]: slot, low = 1, 0; recent[0], recent[1] = recent[1], recent[0]
                    elif off == recent[2]: slot, low = 2, 0; recent[0], recent[2] = recent[2], recent[0]
                    else:
                        slot = next(s for s in range(49, 2, -1) if self.base[s] <= off + 2)
                        low = off + 2 - self.base[slot]
                        recent = [off, recent[0], recent[1]]
                    tokens.append((i, 256 + slot * 8 + min(best - 2, 7), best - 9 if best >= 9 else None, (slot, low)))
                for j in range(i, i + best):
                    seen[data[j:j + 3]] = j
                i += best
            use_low = lambda t: kind == 2 and t[3] and self.extra[t[3][0]] >= 3
            if kind == 2:
                a_lens = self.lengths(collections.Counter([t[3][1] & 7 for t in tokens if use_low(t)] or [0]), 8, 7)
                a_codes = self.codes(a_lens)
                for x in a_lens:
                    self.put(x, 3)
            new = self.lengths(collections.Counter(t[1] for t in tokens), len(main), 16)
            self.put_lengths(main[:256], new[:256]); self.put_lengths(main[256:], new[256:])
            main, m_codes = new, self.codes(new)
            new = self.lengths(collections.Counter(t[2] for t in tokens if t[2] is not None), 249, 16)
            self.put_lengths(length, new)
            length, l_codes = new, self.codes(new)
            for k, t in enumerate(tokens):
                _, sym, more, offset = t
                self.put(m_codes[sym], main[sym])
                if more is not None:
                    self.put(l_codes[more], length[more])
                if offset:
                    extra = self.extra[offset[0]]
                    if use_low(t):
                        self.put(offset[1] >> 3, extra - 3); self.put(a_codes[offset[1] & 7], a_lens[offset[1] & 7])
                    else:
                        self.put(offset[1], extra)
                e = tokens[k + 1][0] if k + 1 < len(tokens) else stop
                if e % frame == 0 or e == size:
                    end_frame(e)
            at = stop
        return frames


def mszip_blocks(data: bytes, level=9) -> list:
    out = []
    for i in range(0, len(data), 1 << 15):
        z = zlib.compressobj(level, zlib.DEFLATED, -15, zdict=data[max(0, i - (1 << 15)):i]) if i else zlib.compressobj(level, zlib.DEFLATED, -15)
        part = data[i:i + (1 << 15)]
        out.append((b"CK" + z.compress(part) + z.flush(), len(part)))
    return out


def cab_checksum(b: bytes, s=0) -> int:
    n = len(b) // 4 * 4
    for w, in struct.iter_unpack("<I", b[:n]):
        s ^= w
    return s ^ int.from_bytes(b[n:], "big")


def cab_file(folders: list, reserve=None, prev=None, next=None, part=0, sums=True, fill=b"\0") -> bytes:
    """A cab by hand. folders: [(type word, [(packed, size)], [(name bytes, size, offset, attributes, folder number or None)])].
    reserve: (header, folder, block) bytes of reserved space; `fill`: what's in the blocks'."""
    flags = (1 if prev else 0) | (2 if next else 0) | (4 if reserve else 0)
    head = b""
    if reserve:
        head += struct.pack("<HBB", *reserve) + b"\xAA" * reserve[0]
    for name in (prev, next):
        if name:
            head += name.encode() + b"\0Disk 1\0"
    rh, rf, rd = reserve or (0, 0, 0)
    names = b"".join(struct.pack("<IIHHHH", size, off, i if num is None else num, 0x58A6, 0x66A0, attr) + name + b"\0"
                     for i, (_, _, files) in enumerate(folders) for name, size, off, attr, num in files)
    files_at = 36 + len(head) + len(folders) * (8 + rf)
    body, table, at = b"", b"", files_at + len(names)
    for kind, blocks, _ in folders:
        table += struct.pack("<IHH", at + len(body), len(blocks), kind) + b"\xBB" * rf
        for packed, size in blocks:
            tail = struct.pack("<HH", len(packed), size) + fill * rd
            body += struct.pack("<I", cab_checksum(tail, cab_checksum(packed)) if sums else 0) + tail + packed
    total = at + len(body)
    return (struct.pack("<4sIIIIIBBHHHHH", b"MSCF", 0, total, 0, files_at, 0, 3, 1, len(folders), sum(len(f[2]) for f in folders), flags, 7, part)
            + head + table + names + body)


def cab_set(folders: list, names: list, limits: list, reserve=None) -> list:
    """`folders` (as cab_file takes them) over several cabs called `names`: each is cut inside a block once it has as many bytes
    of data as its number in `limits` (the last takes the rest). A cut block has size 0 in the first cab, and its size in the next."""
    cabs, room = [[]], limits[0]  # a cab: [(folder number, type, blocks, start and end of its output)]
    for k, (kind, blocks, _) in enumerate(folders):
        mine, at, start = [], 0, 0
        for packed, size in blocks:
            while len(cabs) < len(names) and len(packed) > room > 0:
                cabs[-1].append((k, kind, mine + [(packed[:room], 0)], start, at + size))
                packed, mine, start = packed[room:], [], at
                cabs.append([])
                room = limits[len(cabs) - 1] if len(cabs) < len(names) else 0
            mine.append((packed, size))
            room -= len(packed)
            at += size
        cabs[-1].append((k, kind, mine, start, at + 1))
    assert len(cabs) == len(names)
    def has(i, k, f):
        return 0 <= i < len(cabs) and any(n == k and (f[2] < end and f[2] + f[1] > start or start <= f[2] < end and not f[1]) for n, _, _, start, end in cabs[i])
    out = []
    for i, cab in enumerate(cabs):
        made = []
        for k, kind, blocks, *_ in cab:
            number = {(0, 0): None, (1, 0): 0xFFFD, (0, 1): 0xFFFE, (1, 1): 0xFFFF}
            made.append((kind, blocks, [(*f[:4], number[has(i - 1, k, f), has(i + 1, k, f)]) for f in folders[k][2] if has(i, k, f)]))
        out.append(cab_file(made, reserve=reserve, prev=names[i - 1] if i else None, next=names[i + 1] if i + 1 < len(names) else None, part=i))
    return out


def make_cab_fixtures(work: Path, src: Path) -> dict:
    """.cab files by hand: stored, MSZIP and LZX (every window, every kind of block), read back by 7-Zip and cabextract when they're
    installed. Returns { files, sets }, each of files: { file, files: { name: fixture with its content }, methods }."""
    out = []
    text = (work / "bgzf-like.txt").read_bytes()[:150_000] if (work / "bgzf-like.txt").exists() else SOURCES["hello.txt"] * 10
    rng = random.Random(6)
    # x86-like: calls to the same few places from everywhere, some of them out of range, between random bytes.
    code = bytearray()
    while len(code) < 100_000:
        target = rng.choice([500, 20_000, 70_000, 99_000, 10 ** 8])
        code += rng.randbytes(rng.randint(3, 12)) + b"\xE8" + struct.pack("<i", target - len(code) if rng.random() < 0.9 else rng.randint(-2 ** 31, 2 ** 31 - 1))
    data = {**SOURCES, "text.txt": text, "code.bin": bytes(code)}
    for n in ("text.txt", "code.bin"):
        (work / f"cab-{n}").write_bytes(data[n])
    where = {n: f"src/{n}" for n in SOURCES} | {n: f"cab-{n}" for n in ("text.txt", "code.bin")}
    pack = {"stored": lambda d: (0, [(d[i:i + (1 << 15)], len(d[i:i + (1 << 15)])) for i in range(0, len(d), 1 << 15)]),
            "MSZIP": lambda d: (1, mszip_blocks(d))}
    def lzx(window, blocks, x86=False): return lambda d: (3 | window << 8, LzxPacker(window, blocks, x86).pack(d))
    def folder(names, how):
        files, raw = [], b""
        for n in names:
            utf = not n.isascii()
            files.append((n.replace("/", "\\").encode(), len(data[n]), len(raw), 0x20 | (0x80 if utf else 0), None))
            raw += data[n]
        return (*how(raw), files)
    def add(name, folders, methods, tools=(find_7z(), shutil.which("cabextract")), **kw):
        b = cab_file([folder(n, how) for n, how in folders], **kw)
        (work / name).write_bytes(b)
        files = {n: where[n] for names, _ in folders for n in names}
        out.append({"file": name, "files": files, "methods": methods})
        for tool in tools:
            if not tool:
                continue
            with tempfile.TemporaryDirectory(dir=work) as tmp:
                cmd = [tool, "-q", "-d", tmp, str(work / name)] if "cabextract" in tool else [tool, "x", "-tcab", f"-o{tmp}", str(work / name)]
                r = subprocess.run(cmd, capture_output=True)
                assert r.returncode == 0, f"{tool}: {name}: {r.stdout[-300:]} {r.stderr[-300:]}"
                for n, f in files.items():
                    if n.isascii():  # how a tool names the others depends on the locale
                        assert (Path(tmp) / n).read_bytes() == (work / f).read_bytes(), f"{tool}: {name}: {n}"
    every = list(data)
    add("stored.cab", [(every, pack["stored"])], "stored")
    add("mszip.cab", [(every, pack["MSZIP"])], "MSZIP")
    add("reserve.cab", [(["hello.txt", "empty.txt"], pack["MSZIP"]), (["random.bin"], pack["stored"])], "MSZIP,stored", reserve=(20, 4, 3))
    # Whether a block's checksum covers its reserved bytes is only a question when they aren't zero: 7-Zip says yes, cabextract no.
    add("reserve-fill.cab", [(["hello.txt"], pack["MSZIP"])], "MSZIP", tools=(find_7z(),), reserve=(0, 0, 3), fill=b"\xCC")
    add("nosum.cab", [(["hello.txt"], pack["MSZIP"])], "MSZIP", sums=False)
    mixed = [(1, 40_000), (2, 50_001), (3, 20_001), (3, 40_000), (2, 32_768), (3, 7), (1, 9000)]
    add("lzx.cab", [(every, lzx(16, mixed))], "LZX")
    add("lzx-x86.cab", [(["code.bin", "text.txt"], lzx(17, [(2, 1 << 20)], x86=True))], "LZX")
    # A small window that wraps round, and the largest.
    add("lzx-15.cab", [(["text.txt", "code.bin"], lzx(15, [(1, 70_000), (3, 32_769), (2, 60_000)]))], "LZX")
    add("lzx-21.cab", [(["text.txt", "random.bin", "hello.txt"], lzx(21, [(2, 100_000), (1, 33_000)]))], "LZX")

    # Sets, read back from their first cab. Each entry: { parts, files, methods }.
    def add_set(name, folders, methods, limits, tools=(find_7z(),), **kw):
        names = [f"{name}{i + 1}.cab" for i in range(len(limits) + 1)]
        for n, b in zip(names, cab_set([folder(n, how) for n, how in folders], names, limits, **kw)):
            (work / n).write_bytes(b)
        files = {n: where[n] for group, _ in folders for n in group}
        for tool in filter(None, tools):
            with tempfile.TemporaryDirectory(dir=work) as tmp:
                first = str(work / names[0])
                r = subprocess.run([tool, "-q", "-d", tmp, first] if "cabextract" in tool else [tool, "x", "-tcab", f"-o{tmp}", first], capture_output=True)
                assert r.returncode == 0, f"{tool}: {name}: {r.stdout[-300:]} {r.stderr[-300:]}"
                for n, f in files.items():
                    if n.isascii():
                        assert (Path(tmp) / n).read_bytes() == (work / f).read_bytes(), f"{tool}: {name}: {n}"
        sets.append({"parts": names, "files": files, "methods": methods})
    # cabextract drops a file that starts in a folder from the cab before, so it only checks the set without one.
    sets = []
    # One folder over every cab; code.bin is in three of them. Then folders of each method, and a block in three cabs.
    add_set("set-mszip", [(every, pack["MSZIP"])], "MSZIP", [5000, 20_000, 30_000])
    add_set("set-lzx", [(["text.txt", "code.bin", "hello.txt"], lzx(16, mixed))], "LZX", [9000, 40_000])
    add_set("set-mixed", [(["hello.txt", "text.txt"], pack["MSZIP"]), (["code.bin"], pack["stored"]), (["random.bin"], pack["stored"]), (["empty.txt", "dir/sub/nested.csv"], pack["MSZIP"])],
            "MSZIP,stored", [3000, 40_000, 1000, 30_000], tools=(find_7z(), shutil.which("cabextract")), reserve=(20, 4, 3))

    # Damaged, part of a set, or packed in a way we don't read.
    hello = SOURCES["hello.txt"]
    one = lambda how, **kw: cab_file([folder(["hello.txt"], how)], **kw)
    def flip(b, at): return b[:at] + bytes([b[at] ^ 0xFF]) + b[at + 1:]
    good = one(pack["MSZIP"])
    (work / "badsum.cab").write_bytes(flip(good, len(good) - 5))
    (work / "cut.cab").write_bytes(good[:-20])
    (work / "cuthead.cab").write_bytes(good[:50])
    (work / "badzip.cab").write_bytes(flip(one(pack["MSZIP"], sums=False), good.index(b"CK")))
    (work / "size.cab").write_bytes(cab_file([(1, [(mszip_blocks(hello)[0][0], 11_000)], [(b"hello.txt", 11_000, 0, 32, None)])]))
    (work / "badlzx.cab").write_bytes(cab_file([(3 | 16 << 8, [(b"\xff" * 40, 12_000)], [(b"hello.txt", 12_000, 0, 32, None)])]))
    (work / "quantum.cab").write_bytes(cab_file([(2 | 16 << 8, [(b"junk", 12_000)], [(b"hello.txt", 12_000, 0, 32, None)])]))
    (work / "version.cab").write_bytes(good[:25] + b"\x02" + good[26:])
    (work / "folder.cab").write_bytes(cab_file([(0, [(b"abc", 3)], [(b"a.txt", 3, 0, 32, 5)])]))
    # The middle one of a set: a file from the cab before, two of its own, and one that goes on in the next.
    (work / "part.cab").write_bytes(cab_file([
        (0, [(b"tail" + b"mine", 8)], [(b"before.txt", 100, 0, 32, 0xFFFD), (b"after-it.txt", 4, 96, 32, None)]),
        (0, [(b"whole.", 6)], [(b"whole.txt", 6, 0, 32, None)]),
        (0, [(b"first" + b"half", 9), (b"mor", 0)], [(b"first.txt", 5, 0, 32, None), (b"goes-on.txt", 500, 5, 32, 0xFFFE)]),
    ], prev="ONE.CAB", next="THREE.CAB", part=1))
    return {"files": out, "sets": sets}


class LhaPacker:
    """A small LHA compressor (hash-table matches, no lazy ones), for the fixtures: lh1, and lh4 to lh7."""
    WINDOW = {"lh1": 12, "lh4": 12, "lh5": 13, "lh6": 15, "lh7": 16}

    def __init__(self, method: str, blocks=(16384,)):
        self.method, self.blocks, self.codes_used = method, blocks, 0  # blocks: how many codes in each, repeated

    def put(self, value, n):
        self.acc = (self.acc << n) | value
        self.n += n
        while self.n >= 8:
            self.n -= 8
            self.out.append(self.acc >> self.n)
            self.acc &= (1 << self.n) - 1

    def tokens(self, data: bytes) -> list:
        """(byte, None) or (256 + length - 3, distance - 1). The window before the start is all spaces, and can be matched."""
        window = 1 << self.WINDOW[self.method]
        longest = 60 if self.method == "lh1" else 256
        data = b" " * window + data
        seen, out, i = {b"   ": window - 3}, [], window
        while i < len(data):
            at, k = seen.get(data[i:i + 3]), 0
            if at is not None and i - at <= window:
                while k < longest and i + k < len(data) and data[i + k] == data[at + k]:
                    k += 1
            out.append((data[i], None) if k < 3 else (253 + k, i - at - 1))
            for j in range(i, i + max(k, 1) if k >= 3 else i + 1):
                seen[data[j:j + 3]] = j
            i = j + 1
        return out

    def pack(self, data: bytes) -> bytes:
        self.acc = self.n = 0
        self.out = bytearray()
        tokens = self.tokens(data)
        self.codes_used = len(tokens)
        if self.method == "lh1":
            self.adaptive(tokens)
        else:
            at = 0
            for n in itertools.cycle(self.blocks):
                if at >= len(tokens):
                    break
                self.block(tokens[at:at + n])
                at += n
        if self.n:
            self.put(0, 8 - self.n)
        return bytes(self.out)

    def code(self, freq, n) -> tuple:
        """(lengths, codes), or (None, the symbol) when there's only one: it takes no bits."""
        used = [s for s, f in freq.items() if f]
        if len(used) < 2:
            return None, used[0] if used else 0
        lens = LzxPacker.lengths(freq, n, 16)
        return lens, LzxPacker.codes(lens)

    def put_short(self, lens, only, bits, gap):
        if lens is None:
            self.put(0, bits); self.put(only, bits)
            return
        n = max(i for i, x in enumerate(lens) if x) + 1
        self.put(n, bits)
        i = 0
        while i < n:
            k = lens[i]
            i += 1
            self.put(*((k, 3) if k <= 6 else ((1 << (k - 3)) - 2, k - 3)))
            if i == gap:
                while i < 6 and lens[i] == 0:
                    i += 1
                self.put(i - 3, 2)

    def block(self, tokens: list):
        self.put(len(tokens), 16)
        lens, codes = self.code(collections.Counter(t[0] for t in tokens), 510)
        if lens is None:
            self.put_short(None, 0, 5, 3); self.put(0, 9); self.put(codes, 9)
        else:
            n = max(i for i, x in enumerate(lens) if x) + 1
            syms, i = [], 0
            while i < n:
                if lens[i]:
                    syms.append((lens[i] + 2, 0, 0)); i += 1
                    continue
                run = next(k for k in range(i, n) if lens[k]) - i
                i += run
                if run <= 2: syms += [(0, 0, 0)] * run
                elif run <= 18: syms.append((1, run - 3, 4))
                elif run == 19: syms += [(0, 0, 0), (1, 15, 4)]
                else: syms.append((2, run - 20, 9))
            t_lens, t_codes = self.code(collections.Counter(s[0] for s in syms), 19)
            self.put_short(t_lens, t_codes, 5, 3)
            self.put(n, 9)
            for s, extra, bits in syms:
                if t_lens:
                    self.put(t_codes[s], t_lens[s])
                self.put(extra, bits)
        count_bits = 4 if self.method in ("lh4", "lh5") else 5
        p_lens, p_codes = self.code(collections.Counter(t[1].bit_length() for t in tokens if t[1] is not None), 17)
        self.put_short(p_lens, p_codes, count_bits, -1)
        for s, d in tokens:
            if lens:
                self.put(codes[s], lens[s])
            if d is not None:
                k = d.bit_length()
                if p_lens:
                    self.put(p_codes[k], p_lens[k])
                if k > 1:
                    self.put(d - (1 << (k - 1)), k - 1)

    def adaptive(self, tokens: list):
        """LZHUF's tree, the slow and plain way: nodes [count, parent, children or symbol] in order of their counts."""
        leaves = 314
        nodes = [[1, None, s] for s in range(leaves)]
        leaf = list(nodes)
        def join(a, b):
            n = [a[0] + b[0], None, (a, b)]
            a[1] = b[1] = n
            return n
        i = 0
        while len(nodes) < leaves * 2 - 1:
            nodes.append(join(nodes[i], nodes[i + 1]))
            i += 2
        where = {id(n): i for i, n in enumerate(nodes)}
        top = LzxPacker.codes(lens := [n for n, k in zip(range(3, 9), (1, 3, 8, 12, 24, 16)) for _ in range(k)])
        for s, d in tokens:
            n, bits = leaf[s], []
            while n[1]:
                bits.append(int(n[1][2][1] is n))
                n = n[1]
            for b in reversed(bits):
                self.put(b, 1)
            if d is not None:
                self.put(top[d >> 6], lens[d >> 6]); self.put(d & 63, 6)
            if nodes[-1][0] == 0x8000:
                nodes = [x for x in nodes if not isinstance(x[2], tuple)]
                for x in nodes:
                    x[0] = (x[0] + 1) // 2
                i = 0
                while len(nodes) < leaves * 2 - 1:
                    x = join(nodes[i], nodes[i + 1])
                    i += 2
                    at = len(nodes)
                    while nodes[at - 1][0] > x[0]:
                        at -= 1
                    nodes.insert(at, x)
                nodes[-1][1] = None
                where = {id(x): i for i, x in enumerate(nodes)}
            n = leaf[s]
            while n:
                i = to = where[id(n)]
                while to + 1 < len(nodes) and nodes[to + 1][0] == n[0]:
                    to += 1
                n[0] += 1
                if to != i:
                    o = nodes[to]
                    nodes[i], nodes[to] = o, n
                    where[id(o)], where[id(n)] = i, to
                    pn, po = n[1], o[1]
                    swap = lambda p: tuple(o if c is n else n if c is o else c for c in p[2])
                    new = swap(pn), swap(po)
                    pn[2], po[2] = new
                    n[1], o[1] = po, pn
                n = n[1]


def crc16_arc(b: bytes) -> int:
    c = 0
    for x in b:
        c ^= x
        for _ in range(8):
            c = (c >> 1) ^ 0xA001 if c & 1 else c >> 1
    return c


def lha_entry(level: int, method: str, name: bytes, data: bytes, packed: bytes, folder=None, system=b"U", mode=None, exts=(), size=None, crc=None) -> bytes:
    """One file of an LHA archive: its header, at any level, and its packed data. folder: bytes with 0xff between its parts.
    exts: more extended headers, as (type, data)."""
    size = len(data) if size is None else size
    crc = crc16_arc(data) if crc is None else crc
    base = lambda n: b"-" + method.encode() + b"-" + struct.pack("<II", n, size)
    dos_time = struct.pack("<I", (2024 - 1980) << 25 | 5 << 21 | 6 << 16)
    if level == 0:
        extra = system + b"\0" + struct.pack("<IHHH", 1715000000, mode or 0o100644, 1000, 1000) if system == b"U" else b""
        h = base(len(packed)) + dos_time + bytes([0x20, 0, len(name)]) + name + struct.pack("<H", crc) + extra
        return bytes([len(h), sum(h) & 255]) + h + packed
    wide = 4 if level == 3 else 2
    size_of = lambda n: n.to_bytes(wide, "little")
    parts = ([(1, name)] if level > 1 else []) + ([(2, folder)] if folder else []) + ([(0x50, struct.pack("<H", mode))] if mode else []) + list(exts)
    if level > 1:
        parts.insert(0, (0, b"\0\0"))
    # Each extended header ends with the size of the next one.
    sizes = [1 + len(d) + wide for _, d in parts] + [0]
    ext = b"".join(bytes([t]) + d + size_of(n) for (t, d), n in zip(parts, sizes[1:]))
    if level == 1:
        h = base(len(packed) + len(ext)) + dos_time + bytes([0x20, 1, len(name)]) + name + struct.pack("<H", crc) + system + size_of(sizes[0])
        return bytes([len(h), sum(h) & 255]) + h + ext + packed
    rest = base(len(packed)) + struct.pack("<I", 1715000000) + bytes([0x20, level]) + struct.pack("<H", crc) + system
    if level == 2:
        total = 2 + len(rest) + 2 + len(ext)
        pad = b"\0" if total % 256 == 0 else b""  # a first byte of zero would mean the end
        h = struct.pack("<H", total + len(pad)) + rest + size_of(sizes[0]) + ext + pad
    else:
        h = struct.pack("<H", 4) + rest + struct.pack("<I", 2 + len(rest) + 8 + len(ext)) + size_of(sizes[0]) + ext
    at = 2 + len(rest) + (4 if level == 3 else 0) + wide + 1
    return h[:at] + struct.pack("<H", crc16_arc(h)) + h[at + 2:] + packed


def make_lha_fixtures(work: Path) -> list:
    """.lzh files by hand, every method we read and every header level, read back by 7-Zip and lhasa when they're installed.
    Each entry: { file, files: { name: fixture with its content }, methods }."""
    out = []
    text = (work / "bgzf-like.txt").read_bytes()[:200_000]
    # Spaces first: a match into the window from before the start. One byte over and over: codes of a single symbol.
    data = {**SOURCES, "text.txt": text, "spaces.txt": b" " * 700 + b"after the spaces\n", "same.bin": b"\0" * 5000}
    for n in ("text.txt", "spaces.txt", "same.bin"):
        (work / f"lha-{n}").write_bytes(data[n])
    where = {n: f"src/{n}" for n in SOURCES} | {n: f"lha-{n}" for n in ("text.txt", "spaces.txt", "same.bin")}
    plain = tuple(n for n in data if n != "spaces.txt")

    def add(name, level, method, blocks=(16384,), names=plain, tools=(find_7z(), shutil.which("lhasa"))):
        b = b""
        for n in names:
            packer = LhaPacker(method, blocks) if method in LhaPacker.WINDOW else None
            packed = packer.pack(data[n]) if packer else data[n]
            if method == "lh1" and n == "text.txt":
                assert packer.codes_used > 33_000, "lh1: too few codes for the tree's counts to be halved"
            folder, _, base = n.rpartition("/")
            if level:
                b += lha_entry(level, method, base.encode(), data[n], packed, folder=folder.replace("/", "\xff").encode("latin-1") + b"\xff" if folder else None)
            else:
                b += lha_entry(0, method, n.replace("/", "\\").encode(), data[n], packed, system=b"")
        (work / name).write_bytes(b + b"\0")
        out.append({"file": name, "files": {n: where[n] for n in names}, "methods": method})
        for tool in tools:
            if not tool:
                continue
            with tempfile.TemporaryDirectory(dir=work) as tmp:
                cmd = [tool, f"xq2w={tmp}", str(work / name)] if "lhasa" in tool else [tool, "x", "-tlzh", f"-o{tmp}", str(work / name)]
                r = subprocess.run(cmd, capture_output=True)
                if method == "lh1" and "lhasa" not in tool and b"Unsupported Method" in r.stdout + r.stderr:
                    continue
                assert r.returncode == 0, f"{tool}: {name}: {r.stdout[-300:]} {r.stderr[-300:]}"
                for n in names:
                    if n.isascii() and data[n]:  # how a tool names the others depends on the locale
                        assert (Path(tmp) / n).read_bytes() == data[n], f"{tool}: {name}: {n}"

    add("lh0.lzh", 0, "lh0")
    add("lh1.lzh", 1, "lh1")
    add("lh4.lzh", 0, "lh4")
    add("lh5.lzh", 2, "lh5", (16384, 1, 300, 65535))
    add("lh6.lzh", 2, "lh6", (65535,))
    add("lh7.lzh", 1, "lh7", (5000, 2))
    # 7-Zip doesn't open level 3.
    add("level3.lzh", 3, "lh6", names=("hello.txt", "dir/sub/nested.csv"), tools=(shutil.which("lhasa"),))
    # 7-Zip has nothing in the window before the start, and calls a match there an error.
    add("lh5-spaces.lzh", 0, "lh5", names=("spaces.txt",), tools=(shutil.which("lhasa"),))
    add("lh1-spaces.lzh", 0, "lh1", names=("spaces.txt",), tools=(shutil.which("lhasa"),))

    # Names and the rest of what a header can say. `want`, in zip-test.js, has what each should come out as.
    hi = b"hi\n"
    # Dates in extended headers, over the DOS one: Windows' three, Unix's, Windows' with nothing in them, and ones cut short.
    ticks = lambda s: struct.pack("<Q", (s + 11644473600) * 10 ** 7)
    (work / "dates.lzh").write_bytes(b"".join(lha_entry(1, "lh0", n, hi, hi, exts=e) for n, e in (
        (b"windows", [(0x41, ticks(1) + ticks(1600000001) + ticks(2))]), (b"unix", [(0x54, struct.pack("<I", 1600000003))]),
        (b"none", [(0x41, bytes(24)), (0x54, bytes(4))]), (b"short", [(0x41, b"abc"), (0x54, b"ab")]))) + b"\0")
    (work / "names.lzh").write_bytes(b"".join([
        lha_entry(0, "lh0", b"DIR\\DOS.TXT", hi, hi, system=b""),
        lha_entry(1, "lh0", "表.txt".encode("shift_jis"), hi, hi, folder="ソフト".encode("shift_jis") + b"\xff", system=b"M"),
        lha_entry(2, "lh0", "Größe".encode("latin-1"), hi, hi, system=b"A"),
        lha_entry(2, "lhd", b"", b"", b"", folder=b"empty\xff", mode=0o40755),
        lha_entry(0, "lh0", b"old-empty/", b"", b"", system=b""),
        lha_entry(2, "lhd", b"link|dir/target", b"", b"", mode=0o120777),
        lha_entry(2, "lh0", b"/abs.txt", hi, hi, size=0xFFFFFFFF, exts=[(0x42, struct.pack("<QQ", 3, 3))]),
        lha_entry(2, "lhx", b"new.bin", hi, hi),
        lha_entry(1, "lh7", b"lhark.bin", hi, hi, system=b" "),
        lha_entry(3, "lh0", b"last.txt", hi, hi),
    ]))  # no zero at the end: some have none

    # Damaged ones.
    hello = SOURCES["hello.txt"]
    packed = LhaPacker("lh5").pack(hello)
    good = lha_entry(2, "lh5", b"hello.txt", hello, packed)
    first = lha_entry(0, "lh0", b"a.txt", hi, hi)
    flip = lambda b, at: b[:at] + bytes([b[at] ^ 0xFF]) + b[at + 1:]
    (work / "badcrc.lzh").write_bytes(lha_entry(2, "lh5", b"hello.txt", hello, packed, crc=1) + b"\0")
    (work / "short.lzh").write_bytes(lha_entry(2, "lh5", b"hello.txt", hello, packed[:-20]) + b"\0")
    (work / "cut.lzh").write_bytes(first + good[:-10])
    (work / "cuthead.lzh").write_bytes(good[:30])
    (work / "badhead.lzh").write_bytes(flip(good, 34))  # in the name
    (work / "badhead0.lzh").write_bytes(flip(first, 24))
    (work / "second.lzh").write_bytes(first + flip(first, 24))
    (work / "stored.lzh").write_bytes(lha_entry(0, "lh0", b"a.txt", hi, hi, size=9) + b"\0")
    return out


def vint(n: int) -> bytes:
    out = bytearray()
    while n > 127:
        out.append(n & 127 | 128)
        n >>= 7
    return bytes(out + bytes([n]))


def rar5_block(kind: int, body: bytes, data=b"", extra=b"", flags=0) -> bytes:
    flags |= (1 if extra else 0) | (2 if data else 0)
    h = vint(kind) + vint(flags) + (vint(len(extra)) if extra else b"") + (vint(len(data)) if data else b"") + body + extra
    h = vint(len(h)) + h
    return struct.pack("<I", zlib.crc32(h)) + h + data


def rar5_file(name: str, packed: bytes, size=None, crc=None, method=0, kind=0, version=0, extra=(), flags=0, solid=False, time=None) -> bytes:
    """One file of a version 5 archive. extra: [(type, bytes)]."""
    body = vint(kind | 4 | (time is not None) << 1) + vint(len(packed) if size is None else size) + vint(0o100644)
    body += b"" if time is None else struct.pack("<I", time)
    body += struct.pack("<I", zlib.crc32(packed) if crc is None else crc)
    body += vint(version | solid << 6 | method << 7 | 5 << 10) + vint(1) + vint(len(name.encode())) + name.encode()
    return rar5_block(2, body, packed, b"".join(vint(len(vint(t) + b)) + vint(t) + b for t, b in extra), flags)


def rar5_main(flags=0, part=0) -> bytes:
    """The archive's own header; part: its number in a set, from 1."""
    return rar5_block(1, vint(flags | (part > 0) | (part > 1) << 1) + (vint(part - 1) if part > 1 else b""))


def rar5(*files: bytes, flags=0, end=True, part=0, more=False) -> bytes:
    return b"Rar!\x1a\x07\x01\x00" + rar5_main(flags, part) + b"".join(files) + (rar5_block(5, vint(more)) if end else b"")


def rar4_block(kind: int, flags: int, body: bytes, data=b"") -> bytes:
    h = struct.pack("<BHH", kind, flags, 7 + len(body)) + body
    return struct.pack("<H", zlib.crc32(h) & 0xFFFF) + h + data


def rar4_file(name: bytes, packed: bytes, size=None, crc=None, method=0, version=29, flags=0, system=2, mode=0x20, salt=b"") -> bytes:
    body = struct.pack("<IIBIIBBHI", len(packed), len(packed) if size is None else size, system,
                       zlib.crc32(packed) if crc is None else crc, 0x21 << 16, version, 0x30 + method, len(name), mode)
    return rar4_block(0x74, 0x8000 | flags, body + name + salt, packed)


def rar4(*files: bytes, flags=0, end=True, more=False) -> bytes:
    return b"Rar!\x1a\x07\x00" + rar4_block(0x73, flags, bytes(6)) + b"".join(files) + (rar4_block(0x7B, 0x4000 | more, b"") if end else b"")


def cut_up(data: bytes, *cuts: int) -> list:
    """(piece, is there one before, is there one after) for data cut at these places."""
    ends = [0, *cuts, len(data)]
    return [(data[a:b], i > 0, i < len(cuts)) for i, (a, b) in enumerate(zip(ends, ends[1:]))]


class RarBits:
    """RAR data with no matches in it: each byte as a 9-bit code, and the calls for filters. It's not a
    compressor (RAR's licence doesn't allow one): only a way to hand the reader each filter."""

    def __init__(self):
        self.acc = self.n = 0

    def put(self, value, n):
        self.acc = self.acc << n | value
        self.n += n

    def codes(self, symbols, total):
        """9 bits for each of the first `symbols`, none for the rest."""
        for s in range(20):  # the code for the lengths: 0, 9, 17 (repeat) and 19 (zeros), 2 bits each
            self.put(2 if s in (0, 9, 17, 19) else 0, 4)
        self.put(1, 2)
        for first, code in ((symbols - 1, 2), (total - symbols, 3)):
            while first:
                n = min(first, 138)
                if first - n and first - n < 11:
                    n -= 11
                self.put(code, 2)
                self.put(n - 11, 7)
                first -= n

    def bytes(self):
        pad = -self.n % 8
        return (self.acc << pad).to_bytes((self.n + pad) // 8, "big")


def rar5_filtered(data: bytes, kind: int, start: int, length: int, channels=1) -> bytes:
    """Version 5 data: `data`, with filter `kind` over part of it."""
    b = RarBits()
    b.codes(257, 430)
    for i in range(0, start):
        b.put(data[i], 9)
    b.put(256, 9)
    for v in (0, length):
        b.put(3, 2)
        for i in range(4):
            b.put(v >> 8 * i & 255, 8)
    b.put(kind, 3)
    if kind == 0:
        b.put(channels - 1, 5)
    for x in data[start:]:
        b.put(x, 9)
    bits = (b.n - 1) % 8
    body = b.bytes()
    size = len(body).to_bytes(3, "little")
    flags = 0x80 | 0x40 | 2 << 3 | bits
    return bytes([flags, 0x5A ^ flags ^ size[0] ^ size[1] ^ size[2]]) + size + body


def crc_forged(n: int, crc: int) -> bytes:
    """n bytes with this CRC-32, the first of which is the others XORed together. RAR 4's filters are programs, known by their
    length and CRC, so these stand in for RAR's own."""
    # CRC-32 is linear, and so is the XOR: 40 equations in the bits of the bytes 1 to 7 (and the first).
    base = bytes(n)
    rows = []
    for bit in range(64):
        b = bytearray(n)
        b[bit // 8] = 1 << bit % 8
        x = 0
        for v in b:
            x ^= v
        rows.append(((zlib.crc32(b) ^ zlib.crc32(base)) | x << 32, 1 << bit))
    want, take = crc ^ zlib.crc32(base), 0
    for col in range(40):
        pivot = next((r for r in rows if r[0] >> col & 1), None)
        if pivot is None:
            continue
        rows = [(r[0] ^ pivot[0], r[1] ^ pivot[1]) if r[0] >> col & 1 else r for r in rows if r is not pivot]
        if want >> col & 1:
            want ^= pivot[0]
            take ^= pivot[1]
    out = take.to_bytes(8, "little") + bytes(n - 8)
    assert zlib.crc32(out) == crc and not functools.reduce(int.__xor__, out)
    return out


def rar4_filtered(data: bytes, program: bytes, start: int, length: int, regs: dict) -> bytes:
    """Version 2.9 data: `data`, with a filter over part of it."""
    b = RarBits()
    b.put(0, 2)  # LZ, and no codes kept from before
    b.codes(258, 404)
    for x in data[:start]:
        b.put(x, 9)
    f = RarBits()  # the filter: where, how long, its registers, and the program
    number = lambda v: (f.put(3, 2), f.put(v, 32))
    number(0)
    number(length)
    if regs:
        f.put(sum(1 << i for i in regs), 7)
        for i in sorted(regs):
            number(regs[i])
    number(len(program))
    for x in program:
        f.put(x, 8)
    body = f.bytes()
    b.put(257, 9)
    b.put(0x20 | (0x10 if regs else 0) | 7, 8)
    b.put(len(body), 16)
    for x in body:
        b.put(x, 8)
    for x in data[start:]:
        b.put(x, 9)
    b.put(256, 9)
    b.put(1, 2)  # the file's end, and new codes next
    return b.bytes() + bytes(4)


def aes_cbc(key: bytes, iv: bytes, data: bytes) -> bytes:
    """Encrypted, with zeros added to fill the last block."""
    data += bytes(-len(data) % 16)
    return subprocess.run(["openssl", "enc", f"-aes-{len(key) * 8}-cbc", "-nopad", "-K", key.hex(), "-iv", iv.hex()], input=data, capture_output=True, check=True).stdout


def blake2sp(data: bytes) -> bytes:
    """What `rar -htb` keeps: eight BLAKE2s sums of every eighth 64 bytes, and a sum of those."""
    tree = dict(digest_size=32, fanout=8, depth=2, inner_size=32)
    root = hashlib.blake2s(node_depth=1, last_node=True, **tree)
    for k in range(8):
        part = b"".join(data[i:i + 64] for i in range(k * 64, len(data), 512))
        root.update(hashlib.blake2s(part, node_offset=k, last_node=k == 7, **tree).digest())
    return root.digest()


class Rar5Lock:
    """Version 5 encryption with one password and salt. Few rounds, as they only take time."""
    log2 = 5

    def __init__(self, password: str):
        self.salt, rounds = bytes(range(16)), 1 << self.log2
        self.key, self.mac_key, check = (hashlib.pbkdf2_hmac("sha256", password.encode(), self.salt, rounds + n) for n in (0, 16, 32))
        check = bytes(check[i] ^ check[i + 8] ^ check[i + 16] ^ check[i + 24] for i in range(8))
        self.check = check + hashlib.sha256(check).digest()[:4]

    def file(self, name: str, packed: bytes, raw: bytes, **more) -> bytes:
        return self.pieces(name, packed, raw, **more)[0]

    def pieces(self, name: str, packed: bytes, raw: bytes, *cuts: int, **more) -> list:
        """A file cut up over the parts of a set. The cipher runs on through them; all but the last have the sum of their own data."""
        iv = hashlib.md5(name.encode()).digest()
        return [self.piece(name, iv, data, data if after else raw, len(raw), flags=before << 3 | after << 4, **more)
                for data, before, after in cut_up(aes_cbc(self.key, iv, packed), *cuts)]

    def piece(self, name: str, iv: bytes, data: bytes, raw: bytes, size: int, *, check=True, mac=True, blake=False, **more) -> bytes:
        crc, extra = zlib.crc32(raw), []
        sign = lambda b: hmac.digest(self.mac_key, b, "sha256") if mac else b
        if mac:
            crc = functools.reduce(int.__xor__, struct.unpack("<8I", sign(struct.pack("<I", crc))))
        if blake:
            extra.append((2, b"\0" + sign(blake2sp(raw))))
        extra.append((1, b"\0" + vint(check | mac << 1) + bytes([self.log2]) + self.salt + iv + (self.check if check else b"")))
        return rar5_file(name, data, size, crc, extra=extra, **more)

    def whole(self, *blocks: tuple, check=True, part=0, more=False) -> bytes:
        """An archive with its headers encrypted too. blocks: (header, data)."""
        out = b"Rar!\x1a\x07\x01\x00" + rar5_block(4, b"\0" + vint(check) + bytes([self.log2]) + self.salt + (self.check if check else b""))
        for k, (header, data) in enumerate([(rar5_main(0, part), b""), *blocks, (rar5_block(5, vint(more)), b"")]):
            out += bytes([k]) * 16 + aes_cbc(self.key, bytes([k]) * 16, header) + data
        return out


def rar4_keys(password: str, salt: bytes) -> tuple:
    """Version 4's key and IV. Passwords up to 28 letters: for longer ones RAR's SHA-1 isn't SHA-1."""
    assert len(password) <= 28
    h, iv, seed = hashlib.sha1(), b"", password.encode("utf-16-le") + salt
    for i in range(1 << 18):
        h.update(seed + i.to_bytes(3, "little"))
        if not i & 0x3FFF:
            iv += h.digest()[-1:]
    return struct.pack("<4I", *struct.unpack(">4I", h.digest()[:16])), iv


# The key and IV for LONG_PASSWORD and the salt "saltsalt". lib/rarcrypt.js gave them, and unrar 6.11 opens what they lock (rar4-long.rar).
LONG_PASSWORD = "correct horse battery staple, and then some more words to go past a second block of SHA-1"
LONG_KEYS = ("4d0cad8a21529caa768d972c838f8bab", "cd96d369598c1f6fdece85a1deb35372")


def make_rar_dates(work: Path):
    """A version 5 archive with each way to date a file (unrar reads them the same), or none, and a field cut short."""
    ticks = lambda s: struct.pack("<Q", (s + 11644473600) * 10 ** 7)
    files = (("unix", [(3, vint(3) + struct.pack("<I", 1600000001))]), ("windows", [(3, vint(6) + ticks(1600000002) + ticks(5))]),
             ("read-only", [(3, vint(9) + struct.pack("<I", 7))]), ("short", [(3, vint(2) + b"abc")]), ("none", []))
    (work / "rar-dates5.rar").write_bytes(rar5(*(rar5_file(n, b"hi\n", extra=e) for n, e in files), rar5_file("header", b"hi\n", time=1600000003)))


def make_rar_crypt_fixtures(work: Path, wave: bytes) -> list:
    """Encrypted archives by hand, as RAR's own samples are few and tiny. Each: { file, password, files: { name: MD5 }, locked (the list
    too), sure (a wrong password is known at once) }. unrar, if it's here, must agree."""
    samples = {"stest1.txt": STEST, "stest2.txt": STEST}
    empty = hashlib.md5(b"").hexdigest()
    out = [{"file": "rar-locked5.rar", "password": "password", "files": samples, "sure": True},
           {"file": "rar-lockedlist5.rar", "password": "password", "files": samples, "locked": True, "sure": True},
           {"file": "rar-locked4.rar", "password": "12345678", "files": {"foo.txt": "c8cd41508d919af1e3b3d230470270c9", "bar.txt": "cf4b46718a922bb2c96ab3ee2ad1a186"}},
           {"file": "rar-lockedlist4.rar", "password": "password", "files": {"file1.txt": empty, "file2.txt": empty}, "locked": True}]
    if not shutil.which("openssl"):
        return out
    md5 = lambda b: hashlib.md5(b).hexdigest()

    def add(name, data, password, files, **more):
        (work / name).write_bytes(data)
        out.append({"file": name, "password": password, "files": {n: md5(b) for n, b in files.items()}, **more})

    big = bytes(range(256)) * 1200 + b"end"  # goes to the reader in several pieces
    packed5 = [rar5_filtered(w, 1, 7, 29_000) for w in (wave, wave[::-1])]
    k = Rar5Lock("sécret ✓")
    add("rar5-solid.rar", rar5(k.file("a.bin", packed5[0], wave, method=3), k.file("stored.bin", big, big), k.file("b.bin", packed5[1], wave[::-1], method=3, solid=True), flags=4),
        "sécret ✓", {"a.bin": wave, "stored.bin": big, "b.bin": wave[::-1]}, sure=True, solid=True)
    k = Rar5Lock("secret")
    add("rar5-blake.rar", rar5(k.file("mac.bin", wave, wave, blake=True), k.file("plain.bin", wave, wave, blake=True, mac=False), rar5_file("open.txt", b"hi\n")),
        "secret", {"mac.bin": wave, "plain.bin": wave, "open.txt": b"hi\n"}, sure=True)
    add("rar5-nocheck.rar", rar5(k.file("a.bin", packed5[0], wave, method=3, check=False)), "secret", {"a.bin": wave})
    sealed = [(b[:-n], b[-n:]) for b, n in ((k.file("a.bin", packed5[0], wave, method=3), len(packed5[0]) + -len(packed5[0]) % 16), (k.file("b.bin", big, big), len(big) + -len(big) % 16))]
    add("rar5-list.rar", k.whole(*sealed), "secret", {"a.bin": wave, "b.bin": big}, locked=True, sure=True)
    add("rar5-list-nocheck.rar", k.whole(*sealed, check=False), "secret", {"a.bin": wave, "b.bin": big}, locked=True)

    salt = b"saltsalt"
    plain4 = rar4_filtered(wave, crc_forged(53, 0xAD576887), 7, 29_000, {})

    def file4(keys, name, packed, raw, **more):
        return rar4_file(name, aes_cbc(*keys, packed), len(raw), zlib.crc32(raw), flags=0x404 | more.pop("flags", 0), salt=salt, **more)

    keys = rar4_keys("sécret ✓", salt)
    add("rar4-solid.rar", rar4(file4(keys, b"a.bin", plain4, wave, method=3), file4(keys, b"stored.bin", big, big), file4(keys, b"b.bin", plain4, wave, method=3, flags=0x10), flags=8),
        "sécret ✓", {"a.bin": wave, "stored.bin": big, "b.bin": wave}, solid=True)
    long = tuple(bytes.fromhex(x) for x in LONG_KEYS)
    add("rar4-long.rar", rar4(file4(long, b"a.bin", big, big)), LONG_PASSWORD, {"a.bin": big})
    keys = rar4_keys("secret", salt)
    blocks = [(rar4_block(0x73, 0x80, bytes(6)), None), (file4(keys, b"a.bin", big, big), len(big) + -len(big) % 16), (rar4_block(0x7B, 0x4000, b""), 0)]
    whole = b"Rar!\x1a\x07\x00"
    for b, n in blocks:
        whole += b if n is None else salt + aes_cbc(*keys, b[:len(b) - n]) + b[len(b) - n:]
    add("rar4-list.rar", whole, "secret", {"a.bin": big}, locked=True)

    unrar = shutil.which("unrar")
    for x in out if unrar else []:
        r = subprocess.run([unrar, "t", "-inul", f"-p{x['password']}", str(work / x["file"])], env={**os.environ, "LC_ALL": "C.UTF-8"})
        assert r.returncode == 0, f"unrar: {x['file']}: {r.returncode}"
    return out


def make_rar_set_fixtures(work: Path, wave: bytes) -> list:
    """Sets of parts: RAR's own, and encrypted ones by hand. Each: { parts: [file], version, methods, password, files: { name: MD5 } }.
    unrar, if it's here, must agree."""
    out = [{"parts": [f"rar-set.part0{i}.rar" for i in range(1, 5)], "version": 5, "methods": "best", "password": "",
            "files": {"cebula.txt": "6c752dc783e3baf373af4079a08a5b9b", **RAR_BINS, "elf-Linux-ARMv7-ls": "de9f91f9cd038989fec8abf25031b42b"}},
           {"parts": [f"rar-set4.part{i}.rar" for i in range(1, 4)], "version": 4, "methods": "stored", "password": "",
            "files": {"LibarchiveAddingTest.html": "78943e839b05c89a973845de122285a2"}}]

    def add(name, version, parts, files, password="", methods="stored + normal"):
        names = [f"{name}.part{i + 1}.rar" for i in range(len(parts))]
        for n, b in zip(names, parts):
            (work / n).write_bytes(b)
        out.append({"parts": names, "version": version, "methods": methods, "password": password, "files": {n: hashlib.md5(b).hexdigest() for n, b in files.items()}})

    big = bytes(range(256)) * 1200 + b"end"
    plain4 = rar4_filtered(wave, crc_forged(53, 0xAD576887), 7, 29_000, {})
    # No end blocks, as before RAR 3.
    p = [rar4_file(b"a.bin", data, len(wave), zlib.crc32(data if after else wave), method=3, flags=before | after << 1) for data, before, after in cut_up(plain4, 5000, 5001)]
    add("rar4-noend", 4, [rar4(b, *more, flags=0x111 if i == 0 else 0x11, end=False) for i, (b, *more) in enumerate([p[:1], p[1:2], [p[2], rar4_file(b"b.txt", b"hi\n")]])],
        {"a.bin": wave, "b.txt": b"hi\n"})

    if shutil.which("openssl"):
        files = {"a.bin": wave, "stored.bin": big}
        packed5 = rar5_filtered(wave, 1, 7, 29_000)
        k = Rar5Lock("secret")
        a, b = k.pieces("a.bin", packed5, wave, 4800, method=3, blake=True), k.pieces("stored.bin", big, big, 160, 100_000)
        add("rar5-lockedset", 5, [rar5(a[0], part=1, more=True) + bytes(100_000), rar5(a[1], b[0], part=2, more=True) + bytes(7), rar5(b[1], part=3, more=True), rar5(b[2], part=4)], files, "secret")
        seal = lambda b, n: (b[:-n], b[-n:])
        rest = lambda b, done: len(b) + -len(b) % 16 - done
        add("rar5-lockedlistset", 5, [k.whole(seal(a[0], 4800), part=1, more=True) + bytes(50), k.whole(seal(a[1], rest(packed5, 4800)), seal(b[0], 160), part=2, more=True),
                                      k.whole(seal(b[1], 100_000 - 160), part=3, more=True), k.whole(seal(b[2], rest(big, 100_000)), part=4)], files, "secret")

        salt = b"saltsalt"
        keys = rar4_keys("secret", salt)

        def pieces(name, packed, raw, *cuts, **more):
            return [rar4_file(name, data, len(raw), zlib.crc32(data if after else raw), flags=0x404 | before | after << 1, salt=salt, **more)
                    for data, before, after in cut_up(aes_cbc(*keys, packed), *cuts)]

        a, b = pieces(b"a.bin", plain4, wave, 4800, method=3), pieces(b"stored.bin", big, big, 160, 100_000)
        add("rar4-lockedset", 4, [rar4(a[0], flags=0x111, more=True), rar4(a[1], b[0], flags=0x11, more=True), rar4(b[1], flags=0x11, more=True), rar4(b[2], flags=0x11)], files, "secret")

        def whole(part, more, *blocks):
            out = b"Rar!\x1a\x07\x00" + rar4_block(0x73, 0x91 | (part == 1) << 8, bytes(6))
            for b, data in (*blocks, (rar4_block(0x7B, 0x4000 | more, b""), b"")):
                out += salt + aes_cbc(*keys, b) + data
            return out

        add("rar4-lockedlistset", 4, [whole(1, True, seal(a[0], 4800)), whole(2, True, seal(a[1], rest(plain4, 4800)), seal(b[0], 160)),
                                      whole(3, True, seal(b[1], 100_000 - 160)), whole(4, False, seal(b[2], rest(big, 100_000)))], files, "secret")

    unrar = shutil.which("unrar")
    for x in out if unrar else []:
        for name, want in x["files"].items():
            r = subprocess.run([unrar, "p", "-inul", f"-p{x['password'] or '-'}", str(work / x["parts"][0]), name], capture_output=True)
            assert r.returncode == 0 and hashlib.md5(r.stdout).hexdigest() == want, f"unrar: {x['parts'][0]}, {name}: {r.returncode}"
    return out


# What unrar 6.11 makes of the files in test/rar/: the MD5 of each.
STEST = "2c3dc8055c457947e5a16d46c969ea79"
RAR_BINS = {"test.bin": "2e01b70f6711145cfd2e52ed8b844060", "test1.bin": "b0ee823da852a3d713823eb5d04760bb",
            "test2.bin": "dbd7c92b813bf96e9a78e87f18e2b7b9", "test3.bin": "47e419033b015612ca7e745e6f901520",
            "test4.bin": "067610695188b994e2dec3b4543e62e6", "test5.bin": "b3e8652a5d66dc60fd78d720e21ec008",
            "test6.bin": "c7333a188fb1d2bf893bd5d7d7764879"}
RAR_FILES = {
    "solid5.rar": (5, "best", RAR_BINS),
    "blake2.rar": (5, "best", {"cebula.txt": "6c752dc783e3baf373af4079a08a5b9b"}),
    "arm.rar": (5, "best", {"elf-Linux-ARMv7-ls": "de9f91f9cd038989fec8abf25031b42b"}),
    "win5.rar": (5, "normal", RAR_BINS),
    "set.part01.rar": (5, "best", {"cebula.txt": "6c752dc783e3baf373af4079a08a5b9b", **RAR_BINS}),
    "copies5.rar": (5, "normal", {f"stest{i}.txt": STEST for i in range(1, 10)}),
    "symlink5.rar": (5, "stored", {"data.txt": "6137cde4893c59f76f005a8123d8e8e6"}),
    "solid4.rar": (4, "normal", {f"stest{i}.txt": STEST for i in (1, 2)}),
    "unicode4.rar": (4, "best", {"уииоотивл.txt": "b026324c6904b2a9cb4b88d6d61c81d1", "𝐀𝐁𝐁𝐂.txt": "b026324c6904b2a9cb4b88d6d61c81d1"}),
    "best4.rar": (4, "best", {"LibarchiveAddingTest.html": "78943e839b05c89a973845de122285a2", "testdir/test.txt": "f03f566a28784ddb31d216e6a5056e83",
                              "testdir/LibarchiveAddingTest.html": "78943e839b05c89a973845de122285a2"}),
    "blocks4.rar": (4, "normal", {"multi_lzss_blocks_test.txt": "10f7c5b39564a7cdf87fcade99578b17"}),  # 20 MB: more than the window
    "win4.rar": (4, "stored", {"testdir/test.txt": "22bdcca706d19e6d73da148dc2d65c31", "test.txt": "22bdcca706d19e6d73da148dc2d65c31",
                               "testshortcut.lnk": "6d5be1550717cd653aeda9e0773fbe64"}),
}


def make_rar_fixtures(work: Path) -> dict:
    """test/rar/*, one archive for each filter, headers by hand, and encrypted ones.
    Returns { files: { file: [version, methods, { name: MD5 (None: not known) }] }, locked: see make_rar_crypt_fixtures, sets: see make_rar_set_fixtures }."""
    for f in (ROOT / "test" / "rar").glob("*.rar"):
        shutil.copy(f, work / f"rar-{f.name}")
    out = {f"rar-{n}": x for n, x in RAR_FILES.items()}

    # Filters. `code` has calls and jumps to near and far addresses, and ARM branches; `slots`, Itanium's instructions of type 5.
    rnd = random.Random(8)
    code = bytearray(rnd.randbytes(30_000))
    for i in range(0, len(code) - 11, 24):
        code[i] = rnd.choice((0xE8, 0xE9))
        code[i + 1:i + 5] = struct.pack("<i", rnd.choice((rnd.randrange(1 << 24), -rnd.randrange(1, 40000), rnd.randrange(-2 ** 31, 2 ** 31))))
        code[i + 11] = 0xEB
    slots = bytearray(rnd.randbytes(30_000))
    for i in range(7, len(slots) - 16, 16):
        v = int.from_bytes(slots[i:i + 16], "little")
        for s in range(3):
            v = v & ~(15 << 42 + s * 41) | 5 << 42 + s * 41
        slots[i:i + 16] = v.to_bytes(16, "little")
    code, slots, wave = bytes(code), bytes(slots), bytes(128 + round(100 * math.sin(i / 9)) for i in range(30_000))
    # The last number is the CRC-32 of what unrar 6.11 makes of each. Ours is checked against it, as of any file.
    filters = [("5-delta", rar5_filtered(wave, 0, 7, 29_000, 3), 0x3746874D), ("5-e8", rar5_filtered(code, 1, 7, 29_000), 0x3F988AAD),
               ("5-e8e9", rar5_filtered(code, 2, 7, 29_000), 0xFF3B5455), ("5-arm", rar5_filtered(code, 3, 7, 29_000), 0x6FB78750)]
    for name, n, crc, data, regs, want in (
            ("e8", 53, 0xAD576887, code, {}, 0x3F988AAD), ("e8e9", 57, 0x3CD7E57E, code, {}, 0xFF3B5455), ("itanium", 120, 0x3769893F, slots, {}, 0x8A23A242),
            ("delta", 29, 0x0E06077D, wave, {0: 5}, 0x0F16CCEB), ("rgb", 149, 0x1C2C5DC8, wave, {0: 300, 1: 2}, 0x1CACEBE7),
            ("audio", 216, 0xBC85E701, wave, {0: 2}, 0x95B399BE)):
        filters.append((f"4-{name}", rar4_filtered(data, crc_forged(n, crc), 7, 29_000, regs), want))
    for name, packed, crc in filters:
        v5 = name[0] == "5"
        b = rar5(rar5_file("a.bin", packed, 30_000, crc, method=3)) if v5 else rar4(rar4_file(b"a.bin", packed, 30_000, crc, method=3))
        (work / f"rar{name}.rar").write_bytes(b)
        out[f"rar{name}.rar"] = (5 if v5 else 4, "normal", {"a.bin": None})

    # Names and the rest of what a header can say. `want`, in zip-test.js, has what each should come out as.
    hi = b"hi\n"
    link = lambda kind, to: [(5, vint(kind) + b"\0" + vint(len(to)) + to)]
    (work / "names5.rar").write_bytes(rar5(
        rar5_file("dir/Größe ソフト.txt", hi), rar5_file("empty", b"", kind=1), rar5_file("nothing.txt", b""),
        rar5_file("link", b"", extra=link(1, b"dir/to")), rar5_file("win", b"", extra=link(2, b"\\??\\C:\\x")), rar5_file("hard", b"", extra=link(4, b"nothing.txt")),
        rar5_file("copy.txt", b"", extra=link(5, "dir/Größe ソフト.txt".encode())), rar5_file("lost.txt", b"", extra=link(5, b"gone.txt")),
        rar5_file("old.txt", hi, extra=[(4, b"\0\2")]), rar5_file("locked.txt", bytes(16), extra=[(1, bytes(40))]), rar5_file("newlock.txt", bytes(16), extra=[(1, b"\1" + bytes(40))]),
        rar5_file("new.txt", hi, method=3, version=1), rar5_file("half.txt", hi, flags=0x10), rar5_file("odd.txt", hi, method=6),
        rar5_file("after.txt", hi, method=3, solid=True), rar5_file("/abs.txt", hi)))
    (work / "names4.rar").write_bytes(rar4(
        rar4_file(b"DIR\\DOS.TXT", hi), rar4_file("né.txt".encode("latin-1"), hi), rar4_file("né.txt".encode(), hi),
        # Coded: a high byte of 4, then `a`, 0x0431 two ways, and the end of the plain name.
        rar4_file(b"a??.txt\0" + bytes([4, 0b00011011, 0x61, 0x31, 0x31, 0x04, 0x02]), hi, flags=0x200),
        rar4_file(b"folder", b"", flags=0xE0), rar4_file(b"link", b"DIR/to", system=3, mode=0o120777),
        rar4_file(b"rar2.txt", hi, method=3, version=20), rar4_file(b"rar15.txt", hi, method=3, version=15), rar4_file(b"locked.txt", bytes(16), flags=4), rar4_file(b"oldlock.txt", bytes(16), flags=4, version=20),
        rar4_file(b"half.txt", hi, flags=1)))

    # Damaged ones.
    flip = lambda b, at: b[:at] + bytes([b[at] ^ 0xFF]) + b[at + 1:]
    a5, a4 = rar5_file("a.txt", hi), rar4_file(b"a.txt", hi)
    (work / "rar-badcrc.rar").write_bytes(rar5(rar5_file("a.txt", hi, crc=1)))
    (work / "rar-badhead5.rar").write_bytes(rar5(flip(a5, 20)))
    (work / "rar-badhead4.rar").write_bytes(rar4(flip(a4, 34)))
    (work / "rar-second5.rar").write_bytes(rar5(a5, flip(a5, 20)))
    (work / "rar-second4.rar").write_bytes(rar4(a4, flip(a4, 34)))
    (work / "rar-short.rar").write_bytes(rar5(rar5_file("a.bin", rar5_filtered(wave, 1, 7, 29_000)[:-1000], 30_000, 0, method=3)))
    (work / "rar-cut.rar").write_bytes(rar5(a5, a5, end=False)[:-2])
    (work / "rar-old.rar").write_bytes(b"RE~^" + bytes(20))

    unrar = shutil.which("unrar")
    if unrar:
        for name, (_, _, files) in out.items():
            # (The names depend on the locale, a set is missing its next part, and copies come out empty from `unrar p`.)
            if "set." in name or "copies" in name:
                continue
            r = subprocess.run([unrar, "p", "-inul", "-p-", str(work / name)], capture_output=True)
            assert r.returncode == 0, f"unrar: {name}: {r.returncode}"
            if len(files) == 1 and None not in files.values():
                assert hashlib.md5(r.stdout).hexdigest() in files.values(), f"unrar: {name}"
    make_rar_dates(work)
    return {"files": out, "locked": make_rar_crypt_fixtures(work, wave), "sets": make_rar_set_fixtures(work, wave)}


# What an unpacker has in its own code: the start of every kind of archive, with nothing real after it.
DECOYS = b"".join(s + b"\x55" * 40 for s in (b"7z\xbc\xaf\x27\x1c", b"Rar!\x1a\x07\x00", b"Rar!\x1a\x07\x01\x00", b"PK\x03\x04", b"MSCF" + bytes(4), b"\x20\x20-lh5-"))


def program(kind: str, inside=b"") -> bytes:
    """The start of a program that does nothing: 'pe', 'elf' or 'dos', full of decoys. `inside`: put in its last section."""
    code = bytes(64) + DECOYS
    code += bytes(-len(code) % 512)
    if kind == "dos":  # its size, in pages of 512 bytes and what's used of the last
        size = 64 + len(DECOYS)
        return (b"MZ" + struct.pack("<HH", size % 512, -(-size // 512))).ljust(64, b"\0") + DECOYS
    if kind == "elf":
        at = 64 + len(DECOYS)  # two section headers, at the end
        head = b"\x7fELF" + bytes([2, 1, 1]).ljust(12, b"\0") + struct.pack("<HHIQQQIHHHHHH", 2, 62, 1, 0, 0, at, 0, 64, 56, 0, 64, 2, 0)
        return head + DECOYS + bytes(128)
    inside += bytes(-len(inside) % 512)
    section = lambda name, size, at: struct.pack("<8sIIIIIIHHI", name, size, at, size, at, 0, 0, 0, 0, 0x40000040)
    optional = struct.pack("<H", 0x10B).ljust(68, b"\0") + struct.pack("<H", 2)  # PE32, with windows
    head = b"MZ".ljust(0x3C, b"\0") + struct.pack("<I", 64) + b"PE\0\0" + struct.pack("<HHIIIHH", 0x14C, 2, 0, 0, 0, 224, 0x102)
    head += optional.ljust(224, b"\0") + section(b".text", len(code), 512) + section(b".rsrc", len(inside), 512 + len(code))
    return head.ljust(512, b"\0") + code + inside


def make_sfx_fixtures(work: Path) -> list:
    """Self-extracting programs: each kind of archive after a program, or in one. The programs are made here and do nothing, but for
    7-Zip's own (`7z -sfx`), if it's installed. Each: { file, type, of (the fixture it holds), offset, text (what `file` says the program is) }."""
    out = []
    pe, elf, dos = "PE32 executable (GUI), x86 (i386), for Windows", "ELF 64-bit LSB executable, x86-64, statically linked", "DOS executable (MZ)"

    def add(name, type_, of, before, after=b"", text=pe):
        (work / name).write_bytes(before + (work / of).read_bytes() + after)
        out.append({"file": name, "type": type_, "of": of, "offset": len(before), "text": text})

    # An installer's settings come between 7-Zip's program and the archive; a signature comes last.
    add("sfx-7z.exe", "7z", "hand.7z", program("pe") + b";!@Install@!UTF-8!\nTitle=\"x\"\n;!@InstallEnd@!", bytes(3000))
    add("sfx-rar4.exe", "rar", "rar-win4.rar", program("pe"))
    add("sfx-rar5.exe", "rar", "rar-solid5.rar", program("pe"), b"\x30\x82" * 1000)
    add("sfx-list4.exe", "rar", "rar-lockedlist4.rar", program("pe"))
    add("sfx-elf", "rar", "rar-win5.rar", program("elf"), text=elf)
    add("sfx-lha.exe", "lzh", "lh5.lzh", program("dos"), text=dos)
    add("sfx-cab.exe", "cab", "mszip.cab", program("pe"))
    add("sfx-zip.exe", "zip", "python.zip", program("pe"))
    add("sfx-zip64.exe", "zip", "python-zip64.zip", program("pe"))
    # As IExpress does: the cab is in the program.
    cab = (work / "mszip.cab").read_bytes()
    whole = program("pe", cab)
    (work / "sfx-iexpress.exe").write_bytes(whole)
    out.append({"file": "sfx-iexpress.exe", "type": "cab", "of": "mszip.cab", "offset": whole.index(cab), "text": pe})
    # `zip -A` makes its places count from the program's start.
    shutil.copy(work / "sfx-zip.exe", work / "sfx-zip-a.exe")
    subprocess.run(["zip", "-qA", str(work / "sfx-zip-a.exe")], check=True)
    assert (work / "sfx-zip-a.exe").read_bytes() != (work / "sfx-zip.exe").read_bytes()
    out.append({"file": "sfx-zip-a.exe", "type": "zip", "of": "python.zip", "offset": len(program("pe")), "text": pe})
    (work / "sfx-none.exe").write_bytes(program("pe", DECOYS) + DECOYS)
    # Not a whole one: the 7z says it's longer than it is.
    (work / "sfx-cut.exe").write_bytes(program("pe") + (work / "hand.7z").read_bytes()[:-10])
    (work / "sfx-set.part1.exe").write_bytes(program("pe") + (work / "rar-set4.part1.rar").read_bytes())
    tool = find_7z()
    for x in out if tool else []:
        # Not the RAR ones: some builds can't read RAR (and unrar stops at the first "Rar!", a decoy). Nor the cab in a program's section, which 7-Zip only lists.
        if x["type"] != "rar" and x["file"] != "sfx-iexpress.exe":
            r = subprocess.run([tool, "t", str(work / x["file"])], capture_output=True)
            assert r.returncode in (0, 1), f"{tool}: {x['file']}: {r.stdout[-400:]}"
    for stub in Path("/usr/lib").glob("p7zip/7zCon.sfx"):
        (work / "sfx-real.exe").unlink(missing_ok=True)
        subprocess.run(["7z", "a", "-bd", f"-sfx{stub.name}", str(work / "sfx-real.exe"), "./src/hello.txt", "./src/random.bin"], cwd=work, check=True, capture_output=True)
        out.append({"file": "sfx-real.exe", "type": "7z", "of": None, "offset": stub.stat().st_size, "text": "ELF 64-bit LSB pie executable, x86-64, dynamically linked"})
    return out


def make_lzip_fixtures(work: Path, src: Path, text: bytes, png: bytes) -> list:
    """.lz files: built by hand with Python's lzma (always), and by the lzip tool when it's installed (checked
    with `lzip -t` too). Each entry: { file, want (fixture with the expected output), size, members }."""
    lzips = []
    def add(name, data: bytes, want: str, raw: bytes, members=1, size=True):
        (work / name).write_bytes(data)
        if not (work / want).exists():
            (work / want).write_bytes(raw)
        lzips.append({"file": name, "want": want, "size": len(raw) if size else None, "members": members if size else None})
    part = text[:2 << 20]
    add("text.lz", lzip_member(part), "lzip-text.txt", part)
    add("text-4k.lz", lzip_member(part[:300_000], dict_size=4096, preset=9), "lzip-small.txt", part[:300_000])  # the smallest window
    add("random.bin.lz", lzip_member(SOURCES["random.bin"]), "src/random.bin", SOURCES["random.bin"])
    add("empty.lz", lzip_member(b""), "src/empty.txt", b"")
    add("picture.lz", lzip_member(png), "png.bin", png)
    add("multi.lz", lzip_member(b"part one\n") + lzip_member(b"") + lzip_member(b"part two\n"), "lzip-multi.txt", b"part one\npart two\n", members=3)
    add("trailing.lz", lzip_member(part[:300_000]) + b"not a member", "lzip-small.txt", part[:300_000], size=False)
    tar = io.BytesIO()
    with tarfile.open(fileobj=tar, mode="w") as t:
        for n in SOURCES:
            t.add(src / n, n)
    (work / "python.tar.lz").write_bytes(lzip_member(tar.getvalue()))
    if (work / "newc.cpio").exists():
        (work / "newc.cpio.lz").write_bytes(lzip_member((work / "newc.cpio").read_bytes()))
    # Damaged: a flipped byte in the data, cut off, a wrong CRC, a wrong member size; and version 0.
    good = lzip_member(part[:300_000])
    bad = bytearray(good)
    bad[len(bad) // 2] ^= 0x55
    (work / "corrupt.lz").write_bytes(bad)
    (work / "cut.lz").write_bytes(good[: len(good) // 2])
    badcrc = bytearray(good)
    badcrc[-20] ^= 1
    (work / "badcrc.lz").write_bytes(badcrc)
    badsize = bytearray(good)
    badsize[-8] ^= 1
    (work / "badsize.lz").write_bytes(badsize)
    (work / "v0.lz").write_bytes(b"LZIP\x00" + good[5:])
    lzip = shutil.which("lzip")
    if lzip:
        for n in ["text.lz", "multi.lz", "empty.lz", "python.tar.lz"]:
            subprocess.run([lzip, "-t", str(work / n)], check=True, capture_output=True)  # our hand-built members are real lzip
        tool = lambda args, data: subprocess.run([lzip, "-c", *args], input=data, check=True, capture_output=True).stdout
        add("tool-9.lz", tool(["-9"], part), "lzip-text.txt", part)
        add("tool-0.lz", tool(["-0"], part), "lzip-text.txt", part)
        # -b limits a member's compressed size: random data makes 3 members of 100 KiB.
        add("tool-members.lz", tool(["-b", "100KiB"], SOURCES["random.bin"]), "src/random.bin", SOURCES["random.bin"], members=3)
        add("tool-random.lz", tool([], SOURCES["random.bin"]), "src/random.bin", SOURCES["random.bin"])
    return lzips


def xxh32(data: bytes, seed=0) -> int:
    """XXH32, for lz4 frame header checksums the lz4 module can't be asked to write."""
    P1, P2, P3, P4, P5, M = 0x9E3779B1, 0x85EBCA77, 0xC2B2AE3D, 0x27D4EB2F, 0x165667B1, 0xFFFFFFFF
    rotl = lambda x, r: ((x << r) | (x >> (32 - r))) & M
    rnd = lambda acc, lane: rotl((acc + lane * P2) & M, 13) * P1 & M
    n, p = len(data), 0
    if n >= 16:
        v = [(seed + P1 + P2) & M, (seed + P2) & M, seed, (seed - P1) & M]
        while p + 16 <= n:
            v = [rnd(v[i], int.from_bytes(data[p + 4 * i:p + 4 * i + 4], "little")) for i in range(4)]
            p += 16
        h = (rotl(v[0], 1) + rotl(v[1], 7) + rotl(v[2], 12) + rotl(v[3], 18)) & M
    else:
        h = (seed + P5) & M
    h = (h + n) & M
    while p + 4 <= n:
        h = rotl((h + int.from_bytes(data[p:p + 4], "little") * P3) & M, 17) * P4 & M
        p += 4
    for b in data[p:]:
        h = rotl((h + b * P5) & M, 11) * P1 & M
    h = (h ^ (h >> 15)) * P2 & M
    h = (h ^ (h >> 13)) * P3 & M
    return h ^ (h >> 16)


def make_zstd_fixtures(work: Path, src: Path, text: bytes, png: bytes) -> list:
    """.zst files from the zstd tool (none without it: the zstd tests are then skipped).
    Each entry: { file, want (fixture with the expected output), size (content size from the headers, or null) }."""
    if not shutil.which("zstd"):
        return []
    inp = work / "zstd-in.bin"
    def z(args, data: bytes, pipe=False) -> bytes:
        """zstd output. From a file the frame stores the content size; from a pipe it doesn't."""
        if pipe:
            return subprocess.run(["zstd", "-q", "-c", *args], input=data, capture_output=True, check=True).stdout
        inp.write_bytes(data)
        return subprocess.run(["zstd", "-q", "-c", *args, str(inp)], capture_output=True, check=True).stdout
    zstds = []
    def add(name, data: bytes, want: str, raw: bytes, size=True):
        (work / name).write_bytes(data)
        if not (work / want).exists():
            (work / want).write_bytes(raw)
        zstds.append({"file": name, "want": want, "size": len(raw) if size else None})
    part = text[:3 << 20]
    add("text.zst", z([], text), "bgzf-like.txt", text)  # level 3, 8 MB
    for name, args in (("text-1.zst", ["-1"]), ("text-19.zst", ["-19"]), ("text-22.zst", ["--ultra", "-22"]),
                       ("text-long.zst", ["--long=27"]), ("text-fast.zst", ["--fast=5"]), ("text-nocheck.zst", ["--no-check"]),
                       # A 128 KB window on 3 MB: the decoder keeps moving its window down.
                       ("text-wlog17.zst", ["--zstd=wlog=17"])):
        add(name, z(args, part), "zstd-text.txt", part)
    add("text-pipe.zst", z([], part, pipe=True), "zstd-text.txt", part, size=False)
    add("random.bin.zst", z([], SOURCES["random.bin"]), "src/random.bin", SOURCES["random.bin"])  # raw blocks
    add("empty.zst", z([], b""), "src/empty.txt", b"")
    small = text[:100_000]
    add("small.zst", z([], small), "zstd-small.txt", small)
    add("picture.zst", z([], png), "png.bin", png)
    # Two frames end to end (`cat a.zst b.zst`), and skippable frames around one (pzstd starts with one).
    add("multi.zst", z([], b"part one\n") + z([], b"part two\n"), "zstd-multi.txt", b"part one\npart two\n")
    skippable = lambda n, data: (0x184D2A50 + n).to_bytes(4, "little") + len(data).to_bytes(4, "little") + data
    add("skip.zst", skippable(0, b"pzstd!") + z([], small) + skippable(15, b""), "zstd-small.txt", small)
    # Frames of every length near the checksum's 32-byte stripes (XXH64's tail paths).
    lengths = [1, 3, 4, 7, 8, 9, 31, 32, 33, 40, 63, 64, 65, 100, 1000]
    add("sizes.zst", b"".join(z([], text[:n]) for n in lengths), "zstd-sizes.txt", b"".join(text[:n] for n in lengths))
    # Archives inside zstd, for untar / uncpio.
    tar = io.BytesIO()
    with tarfile.open(fileobj=tar, mode="w") as t:
        for n in SOURCES:
            t.add(src / n, n)
    (work / "python.tar.zst").write_bytes(z([], tar.getvalue()))
    if (work / "newc.cpio").exists():
        (work / "newc.cpio.zst").write_bytes(z([], (work / "newc.cpio").read_bytes()))
    # Damaged: a flipped byte, cut off, a wrong checksum, junk after the end; and unsupported:
    # a dictionary (id 7; one raw block "abc") and a 2 GB window.
    good = z(["-19"], small)
    bad = bytearray(good)
    bad[len(bad) // 2] ^= 0x55
    (work / "corrupt.zst").write_bytes(bad)
    (work / "cut.zst").write_bytes(good[: len(good) // 2])
    badcheck = bytearray(good)
    badcheck[-1] ^= 1
    (work / "badcheck.zst").write_bytes(badcheck)
    (work / "junk.zst").write_bytes(good + b"junk")
    magic = bytes.fromhex("28b52ffd")
    (work / "dict.zst").write_bytes(magic + bytes([0x21, 7, 3, 0x19, 0, 0]) + b"abc")
    (work / "bigwindow.zst").write_bytes(magic + bytes([0x00, 21 << 3, 0x19, 0, 0]) + b"abc")
    inp.unlink()
    return zstds


def n7(v: int) -> bytes:
    """A 7z variable-length number: i leading 1 bits in the first byte = i more bytes (little-endian)."""
    for i in range(9):
        if i == 8 or v < 1 << (7 * (i + 1)):
            first = (0xFF << (8 - i)) & 0xFF if i < 8 else 0xFF
            high = v >> (8 * i) if i < 8 else 0
            return bytes([first | high]) + v.to_bytes(8, "little")[:i]


def bits7(flags: list) -> bytes:
    """A 7z bit vector, highest bit first."""
    out = bytearray((len(flags) + 7) // 8)
    for i, f in enumerate(flags):
        if f:
            out[i // 8] |= 0x80 >> (i % 8)
    return bytes(out)


def hand7z(folders: list, empties=(), header_crc_ok=True, attribs=()) -> bytes:
    """A 7z built by hand, for coder chains libarchive can't write. folders: [{ coders: [(id, props)] (coder 0 is
    the outermost; coder i reads coder i+1's output), sizes: [each coder's output size], pack, files: [(name, data)] }].
    empties: names of empty files. attribs: each file's attributes. Header not compressed.
    For a folder that isn't a chain (BCJ2): a coder can be (id, props, how many inputs), and the folder has
    pairs: [(input, output)], packed: [the input each packed stream goes to] and packs in place of pack."""
    streams = [p for f in folders for p in f.get("packs", [f.get("pack")])]
    packs = b"".join(streams)
    h = bytearray([0x01, 0x04, 0x06]) + n7(0) + n7(len(streams)) + b"\x09" + b"".join(n7(len(p)) for p in streams) + b"\x00"
    h += b"\x07\x0b" + n7(len(folders)) + b"\x00"
    for f in folders:
        h += n7(len(f["coders"]))
        for cid, props, *ins in f["coders"]:
            h += bytes([len(cid) | (0x10 if ins else 0) | (0x20 if props else 0)]) + cid + (n7(ins[0]) + n7(1) if ins else b"")
            h += n7(len(props)) + props if props else b""
        # In a chain, coder i's input <- coder i+1's output.
        for i, o in f.get("pairs", [(i, i + 1) for i in range(len(f["coders"]) - 1)]):
            h += n7(i) + n7(o)
        h += b"".join(n7(i) for i in f.get("packed", []))
    h += b"\x0c" + b"".join(n7(x) for f in folders for x in f["sizes"])
    h += b"\x00\x08\x0d" + b"".join(n7(len(f["files"])) for f in folders)
    h += b"\x09" + b"".join(n7(len(d)) for f in folders for _, d in f["files"][:-1])
    h += b"\x0a\x01" + b"".join(zlib.crc32(d).to_bytes(4, "little") for f in folders for _, d in f["files"])
    h += b"\x00\x00"
    names = [n for f in folders for n, _ in f["files"]] + list(empties)
    h += b"\x05" + n7(len(names))
    if empties:
        flags = [False] * (len(names) - len(empties)) + [True] * len(empties)
        h += b"\x0e" + n7(len(bits7(flags))) + bits7(flags)
        h += b"\x0f" + n7(len(bits7([True] * len(empties)))) + bits7([True] * len(empties))
    utf16 = b"\x00" + b"".join(n.encode("utf-16-le") + b"\x00\x00" for n in names)
    h += b"\x11" + n7(len(utf16)) + utf16
    if attribs:
        h += b"\x15" + n7(2 + 4 * len(names)) + b"\x01\x00" + struct.pack(f"<{len(names)}I", *attribs)
    h += b"\x00\x00"
    tail = len(packs).to_bytes(8, "little") + len(h).to_bytes(8, "little") + (zlib.crc32(h) ^ (0 if header_crc_ok else 1)).to_bytes(4, "little")
    return b"7z\xbc\xaf\x27\x1c\x00\x04" + zlib.crc32(tail).to_bytes(4, "little") + tail + packs + bytes(h)


def bcj2_split(data: bytes) -> tuple:
    """The four BCJ2 streams of x86 code (main, call, jump, flags). Every third address is left where it is, so that both flags are used."""
    main, call, jump, flags = bytearray(), bytearray(), bytearray(), bytearray()
    probs = [1024] * 258
    low, rng, cache, held = 0, 0xFFFFFFFF, 0, 1  # LZMA's range encoder

    def shift():
        nonlocal low, cache, held
        if low < 0xFF000000 or low >> 32:
            carry = low >> 32
            flags.append((cache + carry) & 0xFF)
            flags.extend([(0xFF + carry) & 0xFF] * (held - 1))
            cache, held = (low >> 24) & 0xFF, 0
        held += 1
        low = (low << 8) & 0xFFFFFFFF

    prev = i = seen = 0
    while i < len(data):
        b = data[i]
        main.append(b)
        i += 1
        if not (b & 0xFE == 0xE8 or (prev == 0x0F and b & 0xF0 == 0x80)) or i == len(data):
            prev = b
            continue
        seen += 1
        p = prev if b == 0xE8 else 256 if b == 0xE9 else 257
        bound = (rng >> 11) * probs[p]
        if seen % 3 == 0 or i + 4 > len(data):
            rng = bound
            probs[p] += (2048 - probs[p]) >> 5
            prev = b
        else:
            low += bound
            rng -= bound
            probs[p] -= probs[p] >> 5
            to = (int.from_bytes(data[i:i + 4], "little") + i + 4) & 0xFFFFFFFF
            (call if b == 0xE8 else jump).extend(to.to_bytes(4, "big"))
            i += 4
            prev = data[i - 1]
        while rng < 1 << 24:
            rng <<= 8
            shift()
    for _ in range(5):
        shift()
    return bytes(main), bytes(call), bytes(jump), bytes(flags)


def key7z(password: str, salt: bytes, rounds: int) -> bytes:
    """The AES key for a .7z. rounds 63: no hashing, the salt and the password as they are."""
    pw = password.encode("utf-16-le")
    if rounds == 63:
        return (salt + pw)[:32].ljust(32, b"\0")
    return hashlib.sha256(b"".join(salt + pw + i.to_bytes(8, "little") for i in range(1 << rounds))).digest()


def lock7z(data: bytes, password: str, salt=b"", iv=b"", rounds=10) -> tuple:
    """(the AES coder for hand7z, the encrypted data)"""
    props = bytes([rounds | (0x80 if salt else 0) | (0x40 if iv else 0)])
    if salt or iv:
        props += bytes([(max(len(salt) - 1, 0) << 4) | max(len(iv) - 1, 0)]) + salt + iv
    return (b"\x06\xf1\x07\x01", props), aes_cbc(key7z(password, salt, rounds), iv.ljust(16, b"\0"), data)


def lock7z_list(data: bytes, password: str, crc=True) -> bytes:
    """A hand7z archive with its header encrypted too (7z -mhe), with or without a CRC of it."""
    at = 32 + int.from_bytes(data[12:20], "little")
    packs, head = data[32:at], data[at:]
    (cid, props), sealed = lock7z(head, password, iv=b"headers!")
    h = b"\x17\x06" + n7(len(packs)) + n7(1) + b"\x09" + n7(len(sealed)) + b"\x00\x07\x0b\x01\x00\x01"
    h += bytes([len(cid) | 0x20]) + cid + n7(len(props)) + props + b"\x0c" + n7(len(head))
    h += (b"\x0a\x01" + zlib.crc32(head).to_bytes(4, "little") if crc else b"") + b"\x00\x00"
    tail = (len(packs) + len(sealed)).to_bytes(8, "little") + len(h).to_bytes(8, "little") + zlib.crc32(h).to_bytes(4, "little")
    return data[:8] + zlib.crc32(tail).to_bytes(4, "little") + tail + packs + sealed + h


def libarchive_7z(path: Path, items: list, compression: str) -> bool:
    """Write a .7z with libarchive (through ctypes; it's often installed without bsdtar). items: [(name, bytes |
    None for a folder | ('link', target))]. False if libarchive isn't there."""
    import ctypes
    import ctypes.util
    try:
        la = ctypes.CDLL(ctypes.util.find_library("archive") or "libarchive.so.13")
    except OSError:
        return False
    vp, cp = ctypes.c_void_p, ctypes.c_char_p
    la.archive_write_new.restype = vp
    la.archive_entry_new.restype = vp
    la.archive_error_string.restype = cp
    for name, args in (("archive_write_set_format_7zip", [vp]), ("archive_write_set_options", [vp, cp]),
                       ("archive_write_open_filename", [vp, cp]), ("archive_write_header", [vp, vp]),
                       ("archive_write_data", [vp, cp, ctypes.c_size_t]), ("archive_write_close", [vp]),
                       ("archive_write_free", [vp]), ("archive_error_string", [vp]),
                       ("archive_entry_set_pathname_utf8", [vp, cp]), ("archive_entry_set_symlink_utf8", [vp, cp]),
                       ("archive_entry_set_size", [vp, ctypes.c_int64]), ("archive_entry_set_filetype", [vp, ctypes.c_uint]),
                       ("archive_entry_set_perm", [vp, ctypes.c_uint]), ("archive_entry_set_mtime", [vp, ctypes.c_int64, ctypes.c_long]),
                       ("archive_entry_free", [vp])):
        getattr(la, name).argtypes = args
    la.archive_write_data.restype = ctypes.c_ssize_t
    a = la.archive_write_new()
    try:
        if la.archive_write_set_format_7zip(a) or la.archive_write_set_options(a, f"compression={compression}".encode()):
            return False
        assert la.archive_write_open_filename(a, str(path).encode()) == 0, la.archive_error_string(a)
        for name, data in items:
            e = la.archive_entry_new()
            la.archive_entry_set_pathname_utf8(e, name.encode())
            la.archive_entry_set_mtime(e, 1715000000, 0)
            if data is None:
                la.archive_entry_set_filetype(e, 0o040000)
                la.archive_entry_set_perm(e, 0o755)
            elif isinstance(data, tuple):
                la.archive_entry_set_filetype(e, 0o120000)
                la.archive_entry_set_perm(e, 0o777)
                la.archive_entry_set_symlink_utf8(e, data[1].encode())
            else:
                la.archive_entry_set_filetype(e, 0o100000)
                la.archive_entry_set_perm(e, 0o644)
                la.archive_entry_set_size(e, len(data))
            assert la.archive_write_header(a, e) == 0, la.archive_error_string(a)
            if isinstance(data, bytes) and data:
                assert la.archive_write_data(a, data, len(data)) == len(data)
            la.archive_entry_free(e)
        assert la.archive_write_close(a) == 0, la.archive_error_string(a)
    finally:
        la.archive_write_free(a)
    return True


def find_7z():
    """The 7-Zip command line (7zz is 7-Zip's own Linux build; 7z / 7za are p7zip), or None."""
    return next((t for t in ("7zz", "7z", "7za") if shutil.which(t)), None)


def make_7z_fixtures(work: Path, src: Path) -> list:
    """.7z files from libarchive, from hand7z (coder chains), and from the 7-Zip command line if installed.
    Each entry: { file, files: { name: fixture with its content }, links: { name: target }, dirs: [names],
    problem (start of the message for an unsupported method, or null), password, locked (the list needs it too) }."""
    out = []
    names = list(SOURCES)
    files = {n: f"src/{n}" for n in names}
    # libarchive: a folder, a symlink, every file; one solid folder (store: one folder per file).
    items = [(n, SOURCES[n]) for n in names] + [("dir", None), ("link-to-hello", ("link", "hello.txt"))]
    for c, problem in (("lzma2", None), ("lzma1", None), ("deflate", None), ("store", None), ("bzip2", None)):
        if libarchive_7z(work / f"la-{c}.7z", items, c):
            # A symlink's target is its data: it can't be read when the method isn't supported (it lists as "?").
            links = {"link-to-hello": "?" if problem else "hello.txt"}
            out.append({"file": f"la-{c}.7z", "files": files, "links": links, "dirs": ["dir"], "problem": problem})
    # By hand: BCJ x86 + LZMA2, Delta + LZMA1 (raw streams from liblzma), two folders, an empty file.
    code = bytes(random.Random(8).choices([0xe8, 0xe9, 0x00, 0xff, 0x48, 0x89, 0x8b, 0xc3], k=200_000))
    (work / "code.bin").write_bytes(code)
    samples = b"".join(int(1000 + 800 * __import__("math").sin(i / 50)).to_bytes(4, "little") for i in range(50_000))
    (work / "samples.bin").write_bytes(samples)
    bcj = lzma.compress(code, format=lzma.FORMAT_RAW, filters=[{"id": lzma.FILTER_X86}, {"id": lzma.FILTER_LZMA2, "dict_size": 1 << 20}])
    lz1 = {"id": lzma.FILTER_LZMA1, "dict_size": 1 << 20, "lc": 3, "lp": 0, "pb": 2}
    delta = lzma.compress(samples, format=lzma.FORMAT_RAW, filters=[{"id": lzma.FILTER_DELTA, "dist": 4}, lz1])
    hello, nested = SOURCES["hello.txt"], SOURCES["dir/sub/nested.csv"]
    two = lzma.compress(hello + nested, format=lzma.FORMAT_RAW, filters=[lz1])
    lzma_props = bytes([93]) + (1 << 20).to_bytes(4, "little")  # lc 3, lp 0, pb 2; 1 MB dictionary
    folders = [
        {"coders": [(b"\x03\x03\x01\x03", b""), (b"\x21", bytes([16]))], "sizes": [len(code), len(code)], "pack": bcj,
         "files": [("bin/code.bin", code)]},
        {"coders": [(b"\x03", bytes([3])), (b"\x03\x01\x01", lzma_props)], "sizes": [len(samples), len(samples)], "pack": delta,
         "files": [("samples.bin", samples)]},
        {"coders": [(b"\x03\x01\x01", lzma_props)], "sizes": [len(hello) + len(nested)], "pack": two,
         "files": [("hello.txt", hello), ("dir/sub/nested.csv", nested)]},
    ]
    # Permissions: a script, a file only its owner reads, one from Windows (the top half means nothing), none.
    (work / "modes.7z").write_bytes(hand7z([{"coders": [(b"\x00", b"")], "sizes": [12], "pack": b"hi\n" * 4,
                                             "files": [(n, b"hi\n") for n in ("run.sh", "own.txt", "windows.txt", "none.txt")]}],
                                           attribs=[0o100755 << 16 | 0x8020, 0o100600 << 16 | 0x8020, 0o100755 << 16 | 0x20, 0]))
    (work / "hand.7z").write_bytes(hand7z(folders, empties=["empty.txt"]))
    out.append({"file": "hand.7z", "files": {"bin/code.bin": "code.bin", "samples.bin": "samples.bin", "hello.txt": "src/hello.txt",
                "dir/sub/nested.csv": "src/dir/sub/nested.csv", "empty.txt": "src/empty.txt"}, "links": {}, "dirs": [], "problem": None})
    # The other processors' BCJ filters, each a folder with a coder that reads what LZMA2 gives.
    branches, listed = [], {}
    lz2 = {"id": lzma.FILTER_LZMA2, "dict_size": 1 << 20}
    for cid, kind, fid in ((b"\x03\x03\x02\x05", "powerpc", lzma.FILTER_POWERPC), (b"\x03\x03\x04\x01", "ia64", lzma.FILTER_IA64),
                           (b"\x03\x03\x05\x01", "arm", lzma.FILTER_ARM), (b"\x03\x03\x07\x01", "armthumb", lzma.FILTER_ARMTHUMB),
                           (b"\x03\x03\x08\x05", "sparc", lzma.FILTER_SPARC), (b"\x0a", "arm64", None), (b"\x0b", "riscv", None)):
        data, props = branch_code(kind, 200_003 if fid else 4003), b""
        if fid:
            pack = lzma.compress(data, format=lzma.FORMAT_RAW, filters=[{"id": fid}, lz2])
        else:  # the LZMA2 data in the .xz, which starts its filter at 4096
            x = (ROOT / "test" / "xz" / f"{kind}.xz").read_bytes()
            pack, props = x[12 + (x[12] + 1) * 4:], (4096).to_bytes(4, "little")
            d = lzma.LZMADecompressor(format=lzma.FORMAT_RAW, filters=[{"id": lzma.FILTER_LZMA2, "dict_size": 8 << 20}])
            assert len(d.decompress(pack)) == len(data)
            pack = pack[:-len(d.unused_data)]
        (work / f"code-{kind}.bin").write_bytes(data)
        branches.append({"coders": [(cid, props), (b"\x21", bytes([22]))], "sizes": [len(data)] * 2, "pack": pack, "files": [(f"bin/{kind}", data)]})
        listed[f"bin/{kind}"] = f"code-{kind}.bin"
    (work / "branches.7z").write_bytes(hand7z(branches))
    out.append({"file": "branches.7z", "files": listed, "links": {}, "dirs": [], "problem": None})
    (work / "branch-start.7z").write_bytes(hand7z([dict(branches[-2], coders=[(b"\x0a", b"\x02\0\0\0"), branches[-2]["coders"][1]])]))
    # BCJ2: four packed streams (out of order here), the main one through LZMA. Two files, over 256 KB (lib/bcj2.js's batch).
    jumps = bytes(random.Random(9).choices([0xe8, 0xe9, 0x0f, 0x0f, 0x80, 0x8f, 0x00, 0xff, 0x48, 0x8b], k=400_000))
    (work / "jumps.bin").write_bytes(jumps)
    main, call, jump, flags = bcj2_split(jumps + hello)
    bcj2 = {"coders": [(b"\x03\x03\x01\x1b", b"", 4), (b"\x03\x01\x01", lzma_props)], "sizes": [len(jumps) + len(hello), len(main)],
            "pairs": [(0, 1)], "packed": [3, 4, 2, 1], "packs": [flags, lzma.compress(main, format=lzma.FORMAT_RAW, filters=[lz1]), jump, call],
            "files": [("bin/jumps.bin", jumps), ("hello.txt", hello)]}
    (work / "bcj2.7z").write_bytes(hand7z([bcj2]))
    out.append({"file": "bcj2.7z", "files": {"bin/jumps.bin": "jumps.bin", "hello.txt": "src/hello.txt"}, "links": {}, "dirs": [], "problem": None})
    (work / "bcj2-short.7z").write_bytes(hand7z([dict(bcj2, packs=[*bcj2["packs"][:3], call[:-4]])]))
    (work / "bcj2-twice.7z").write_bytes(hand7z([dict(bcj2, packed=[3, 4, 2, 2])]))  # one input has two streams, another has none
    # Damaged and unsupported, by hand.
    plain = [{"coders": [(b"\x00", b"")], "sizes": [len(hello)], "pack": hello, "files": [("hello.txt", hello)]}]
    good = hand7z(plain)
    (work / "badcrc.7z").write_bytes(good[:40] + bytes([good[40] ^ 1]) + good[41:])  # a byte of hello.txt's data
    (work / "badheader.7z").write_bytes(hand7z(plain, header_crc_ok=False))
    (work / "cut.7z").write_bytes(good[:-10])
    (work / "aes.7z").write_bytes(hand7z([dict(plain[0], coders=[(b"\x06\xf1\x07\x01", b"\x00")])]))
    # A match that runs past the size the header gives (this once never ended).
    runs = lzma.compress(b"a" * 1000, format=lzma.FORMAT_RAW, filters=[lz1])
    (work / "overrun.7z").write_bytes(hand7z([{"coders": [(b"\x03\x01\x01", lzma_props)], "sizes": [500], "pack": runs, "files": [("a", b"a" * 500)]}]))
    if shutil.which("openssl"):
        # Encrypted, by hand: a salt and an IV, two files in a folder; no hashing of the password, stored; zstd; and one file left open.
        pw = "s\u00e9cret \u2713"
        aes, sealed = lock7z(two, pw, salt=b"saltsalt", iv=b"12345678")
        locked = [{"coders": [folders[2]["coders"][0], aes], "sizes": [len(hello) + len(nested), len(two)], "pack": sealed, "files": folders[2]["files"]}]
        aes, sealed = lock7z(code, pw, iv=b"0123456789abcdef", rounds=63)
        locked.append({"coders": [(b"\x00", b""), aes], "sizes": [len(code), len(code)], "pack": sealed, "files": [("bin/code.bin", code)]})
        if shutil.which("zstd"):
            z = subprocess.run(["zstd", "-qc"], input=samples, capture_output=True, check=True).stdout
            aes, sealed = lock7z(z, pw)
            locked.append({"coders": [(b"\x04\xf7\x11\x01", b""), aes], "sizes": [len(samples), len(z)], "pack": sealed, "files": [("samples.bin", samples)]})
        listed = {"hello.txt": "src/hello.txt", "dir/sub/nested.csv": "src/dir/sub/nested.csv", "bin/code.bin": "code.bin", "open.txt": "src/hello.txt"}
        if shutil.which("zstd"):
            listed["samples.bin"] = "samples.bin"
        mixed = hand7z([*locked, dict(plain[0], files=[("open.txt", hello)])])
        for name, data, lock in (("aes-hand.7z", mixed, False), ("aes-list.7z", lock7z_list(mixed, pw), True), ("aes-list-nocrc.7z", lock7z_list(mixed, pw, crc=False), True)):
            (work / name).write_bytes(data)
            out.append({"file": name, "files": listed, "links": {}, "dirs": [], "problem": None, "password": pw, "locked": lock, "open": 1})
        # Too small to test a password on; one damaged file of two; too many rounds.
        aes, sealed = lock7z(b"hi", pw)
        (work / "aes-tiny.7z").write_bytes(hand7z([{"coders": [aes], "sizes": [2], "pack": sealed, "files": [("hi.txt", b"hi")]}]))
        aes, sealed = lock7z(hello, pw)
        one = {"coders": [aes], "sizes": [len(hello)], "pack": sealed, "files": [("bad.txt", hello)]}
        (work / "aes-damaged.7z").write_bytes(hand7z([dict(one, pack=bytes([sealed[0] ^ 1]) + sealed[1:]), dict(one, files=[("good.txt", hello)])]))
        (work / "aes-rounds.7z").write_bytes(hand7z([dict(one, coders=[(aes[0], bytes([30]))])]))
    (work / "brotli.7z").write_bytes(hand7z([dict(plain[0], coders=[(b"\x04\xf7\x11\x02", b"")])]))
    # PPMd, packed by 7-Zip 21.07 (order 6, 64 KB), so that it's tested without the tool too.
    shells = b"she sells sea shells by the sea shore; the shells she sells are sea shells, for sure. "
    packed = bytes.fromhex("0072f36e57a4cc571b9632bef495ebc551f79d8ec31c46b58f855c014d623fb80c8edd896dc8f05465675fe2")
    (work / "shells.txt").write_bytes(shells)
    ppmd = lambda memory=1 << 16, order=6: [(b"\x03\x04\x01", bytes([order]) + memory.to_bytes(4, "little"))]
    one = {"coders": ppmd(), "sizes": [len(shells)], "pack": packed, "files": [("shells.txt", shells)]}
    (work / "ppmd.7z").write_bytes(hand7z([one]))
    out.append({"file": "ppmd.7z", "files": {"shells.txt": "shells.txt"}, "links": {}, "dirs": [], "problem": None})
    (work / "ppmd-short.7z").write_bytes(hand7z([dict(one, pack=packed[:-8])]))
    (work / "ppmd-start.7z").write_bytes(hand7z([dict(one, pack=b"\x01" + packed[1:])]))  # the first byte is always 0
    (work / "ppmd-order.7z").write_bytes(hand7z([dict(one, coders=ppmd(order=1))]))
    (work / "ppmd-memory.7z").write_bytes(hand7z([dict(one, coders=ppmd(memory=3 << 30))]))
    (work / "empty.7z").write_bytes(b"7z\xbc\xaf\x27\x1c\x00\x04" + zlib.crc32(bytes(20)).to_bytes(4, "little") + bytes(20))
    # The 7-Zip command line (CI installs p7zip-full): its defaults and the methods and filters people use.
    tool = find_7z()
    if tool:
        def sz(name, *args, problem=None, password=None, locked=False):
            subprocess.run([tool, "a", "-t7z", "-bd", "-y", *args, str(work / name), "."], cwd=src, check=True, capture_output=True)
            out.append({"file": name, "files": files, "links": {}, "dirs": ["dir", "dir/sub"], "problem": problem, "password": password, "locked": locked})
        sz("cli.7z")  # LZMA2, solid, compressed header
        sz("cli-mx9.7z", "-mx=9")
        sz("cli-nonsolid.7z", "-ms=off", "-mhc=off")  # a folder per file, plain header
        sz("cli-lzma.7z", "-m0=LZMA")
        sz("cli-bcj.7z", "-m0=BCJ", "-m1=LZMA2")
        four = ("-m0=BCJ2", "-m1=LZMA", "-m2=LZMA:d=18", "-m3=LZMA:d=18", "-mb0:1", "-mb0s1:2", "-mb0s2:3")
        sz("cli-bcj2.7z", *four)
        sz("cli-bcj2-aes.7z", *four, "-psecret", password="secret")  # each of the four streams is encrypted
        sz("cli-delta.7z", "-m0=Delta:4", "-m1=LZMA")
        sz("cli-deflate.7z", "-m0=Deflate")
        sz("cli-copy.7z", "-m0=Copy")
        sz("cli-bzip2.7z", "-m0=BZip2")
        sz("cli-deflate64.7z", "-m0=Deflate64")
        sz("cli-ppmd.7z", "-m0=PPMd")
        sz("cli-ppmd-small.7z", "-m0=PPMd:o=32:mem=16")  # 64 KB: the model fills it and starts again, many times
        sz("cli-ppmd-aes.7z", "-m0=PPMd", "-psecret", password="secret")
        sz("cli-aes.7z", "-psecret", password="secret")
        sz("cli-aes-copy.7z", "-psecret", "-m0=Copy", "-ms=off", password="secret")
        sz("cli-aes-names.7z", "-psecret", "-mhe=on", password="secret", locked=True)
    return out


def hand_iso(files: list, loop=False, root=18) -> bytes:
    """A small ISO 9660 image built by hand, for what genisoimage won't write: files in several extents
    (flag 0x80), an extended attribute record before the data, an interleaved file, a folder loop.
    files: [(name, [extent bytes, ...], {"xar": blocks, "interleaved": bool})]. root: the root folder's block."""
    B = 2048
    b16 = lambda n: struct.pack("<H", n) + struct.pack(">H", n)
    b32 = lambda n: struct.pack("<I", n) + struct.pack(">I", n)

    def rec(name: bytes, extent: int, size: int, flags: int, xar=0, unit=0, gap=0) -> bytes:
        pad = b"" if len(name) % 2 else b"\0"
        return (bytes([33 + len(name) + len(pad), xar]) + b32(extent) + b32(size) + bytes([124, 5, 6, 7, 8, 9, 0])
                + bytes([flags, unit, gap]) + b16(1) + bytes([len(name)]) + name + pad)

    sub = root + 1
    nxt = root + (2 if loop else 1)
    records, data = [], {}
    for name, extents, opt in files:
        xar = opt.get("xar", 0)
        for i, chunk in enumerate(extents):
            last = i == len(extents) - 1
            n = -(-len(chunk) // B) + xar
            unit, gap = (1, 1) if opt.get("interleaved") else (0, 0)
            records.append(rec(name.encode() + b";1", nxt, len(chunk), 0 if last else 0x80, xar, unit, gap))
            data[nxt + xar] = chunk
            nxt += max(n, 1)
    def dirblock(me, parent, recs):
        out = rec(b"\0", me, B, 2) + rec(b"\1", parent, B, 2) + b"".join(recs)
        assert len(out) <= B
        return out.ljust(B, b"\0")
    extra = [rec(b"LOOP", sub, B, 2)] if loop else []
    img = bytearray(nxt * B)
    pvd = bytearray(B)
    pvd[0:7] = b"\x01CD001\x01"
    pvd[40:72] = b"HAND".ljust(32)
    pvd[80:88] = b32(nxt)
    pvd[120:124] = b16(1)
    pvd[124:128] = b16(1)
    pvd[128:132] = b16(B)
    pvd[156:190] = rec(b"\0", root, B, 2)
    pvd[881] = 1
    img[16 * B:17 * B] = pvd
    img[17 * B:17 * B + 7] = b"\xffCD001\x01"
    img[root * B:(root + 1) * B] = dirblock(root, root, records + extra)
    if loop:
        img[sub * B:(sub + 1) * B] = dirblock(sub, root, [rec(b"BACK", root, B, 2)])  # a folder that is the root again
    for at, chunk in data.items():
        img[at * B:at * B + len(chunk)] = chunk
    return bytes(img)


def make_squashfs_fixtures(work: Path) -> dict:
    """squashfs images of one tree (sqfs-tree/, also served, to compare with) made by mksquashfs (squashfs-tools;
    none without it): every compressor, stored metadata and data, no fragments with 4 KB blocks, xz with the x86
    BCJ filter, 1 MB zstd blocks, device / fifo / socket nodes from pseudo definitions, a type 2 AppImage (an ELF
    with "AI" 2 at byte 8 and an image after it), and damaged copies. Returns { images: [{ file, compressor,
    specials }], entries: ["path|kind|size|target"] } ({} without mksquashfs)."""
    tool = shutil.which("mksquashfs")
    if not tool:
        return {}
    tree = work / "sqfs-tree"
    (tree / "a/b/c").mkdir(parents=True)
    (tree / "empty-dir").mkdir()
    (tree / "many").mkdir()
    r = random.Random(23)
    (tree / "hello.txt").write_bytes(b"hello\n")
    (tree / "empty.txt").write_bytes(b"")
    (tree / "a/random.bin").write_bytes(r.randbytes(1_000_000))
    (tree / "a/b/text.txt").write_bytes(b"".join(b"line %d\n" % i for i in range(60_000)))
    (tree / "a/b/c/\u00fcn\u00efcode name.txt").write_bytes("h\u00e9llo w\u00f6rld\n".encode())
    for i in range(600):  # more than 256 entries (several directory headers) and a listing over 8 KB (an extended folder inode)
        (tree / f"many/file-{i:03}.txt").write_bytes(b"file %d\n" % i)
    with open(tree / "a/sparse.bin", "wb") as f:  # a hole of 15 blocks, then data
        f.truncate(2_000_000)
        f.seek(2_000_000)
        f.write(b"tail\n")
    os.symlink("../hello.txt", tree / "a/link")
    os.link(tree / "hello.txt", tree / "a/hard.txt")
    entries = []
    for p in sorted(tree.rglob("*")):
        rel = p.relative_to(tree).as_posix()
        if p.is_symlink():
            entries.append(f"{rel}|link|0|{os.readlink(p)}")
        elif p.is_dir():
            entries.append(f"{rel}|dir|0|")
        else:
            entries.append(f"{rel}|file|{p.stat().st_size}|")
    images = []
    def make(name, *args, compressor="gzip", specials=None):
        subprocess.run([tool, str(tree), str(work / name), "-quiet", "-noappend", "-all-root", "-mkfs-time", "1700000000",
                        "-all-time", "1700000000", *args], check=True, capture_output=True)
        images.append({"file": name, "compressor": compressor, "specials": specials or {}})
    for c in ["gzip", "xz", "lzma", "lzo", "lz4", "zstd"]:
        make(f"{c}.sqfs", "-comp", c, compressor=c)
    make("plain.sqfs", "-noI", "-noD", "-noF", "-noX")
    make("nofrag-4k.sqfs", "-no-fragments", "-b", "4096")
    make("bcj.sqfs", "-comp", "xz", "-Xbcj", "x86", compressor="xz")
    make("big-zstd.sqfs", "-comp", "zstd", "-b", "1M", "-Xcompression-level", "19", compressor="zstd")
    make("dev.sqfs", "-p", "dev d 755 root root", "-p", "dev/null c 666 root root 1 3", "-p", "dev/sda b 660 root root 8 0",
         "-p", "dev/fifo i 644 root root f", "-p", "dev/sock i 644 root root s",
         specials={"dev/null": "char device", "dev/sda": "block device", "dev/fifo": "fifo", "dev/sock": "socket"})
    gz = (work / "gzip.sqfs").read_bytes()
    elf = shutil.which("true")
    if elf:
        b = bytearray(Path(elf).read_bytes())
        if b[:4] == b"\x7fELF" and b[4] == 2:
            shoff, shentsize, shnum = struct.unpack_from("<Q", b, 40)[0], *struct.unpack_from("<HH", b, 58)
            b = b[: shoff + shentsize * shnum]  # anything after the section headers isn't the program's
            b[8:11] = b"AI\x02"
            (work / "tool.AppImage").write_bytes(bytes(b) + gz)
    (work / "cut.sqfs").write_bytes(gz[: len(gz) // 2])
    v3 = bytearray(gz)
    v3[28] = 3
    (work / "v3.sqfs").write_bytes(v3)
    (work / "be.sqfs").write_bytes(b"sqsh" + gz[4:])
    badcomp = bytearray(gz)
    badcomp[20] = 9
    (work / "badcomp.sqfs").write_bytes(badcomp)
    return {"images": images, "entries": entries, "appimage": (work / "tool.AppImage").exists()}


def hand_udf(kind: str, rev: int, block: int, files: dict, simple=False) -> tuple:
    """A UDF image built by hand (ECMA-167), for what genisoimage won't write. kind: "plain", "virtual" (CD-R: a table at
    the end), "sparable" (CD-RW: packets moved elsewhere) or "metadata" (Blu-ray: the folders in a file of their own).
    files: { "split", "holes", "many", "nested": bytes }. simple: only what 7-Zip reads (no links, FIFOs, loops,
    lists of extents that go on elsewhere, or older volume descriptors). Returns (image, what each file must read as)."""
    PART, PACKET, MOVED, SPARE = 300, 32, (32, 224), 2400
    meta_ref = 1 if kind in ("virtual", "metadata") else 0
    img = {}     # sector: bytes, for what isn't in the partition
    part = {}    # block of the partition: bytes
    meta = {}    # address of a folder or a file entry: bytes
    nxt = [10, 0]
    regid = lambda s, suffix=b"": b"\0" + s.ljust(23, b"\0") + suffix.ljust(8, b"\0")
    osta = regid(b"*OSTA UDF Compliant", struct.pack("<H", rev))

    def crc(b):
        c = 0
        for x in b:
            c ^= x << 8
            for _ in range(8):
                c = (c << 1) ^ 0x1021 if c & 0x8000 else c << 1
            c &= 0xffff
        return c

    def tagged(ident, body, loc):
        t = bytearray(struct.pack("<HHBBHHHI", ident, 3 if rev >= 0x200 else 2, 0, 0, 1, crc(body), len(body), loc))
        t[4] = sum(t) & 255
        return bytes(t) + body

    def cs0(s):
        return b"\x08" + s.encode("latin-1") if all(ord(c) < 256 for c in s) else b"\x10" + s.encode("utf-16-be")

    dstr = lambda s, n: cs0(s).ljust(n - 1, b"\0") + bytes([len(cs0(s))])
    stamp = struct.pack("<HhBBBBBBBB", 0x1000 | (-300 & 0xfff), 2024, 5, 6, 7, 8, 9, 0, 0, 0)  # 07:08:09, 5 hours behind UTC

    def put(data, gap=0):
        """Data in the partition, `gap` blocks after the last; its first block."""
        at = nxt[0] + gap
        for i in range(0, max(len(data), 1), block):
            part[at + i // block] = data[i:i + block]
        nxt[0] = at + -(-max(len(data), 1) // block)
        return at

    def new_meta():
        nxt[1] += 1
        return nxt[1] + 40 - 1 if kind in ("plain", "sparable") else nxt[1]

    if kind in ("plain", "sparable"):
        nxt[0] = 200  # the entries and folders are in blocks 40 to 199
    long_ad = lambda n, at, ref=0, state=0: struct.pack("<IIH6x", n | state << 30, at, ref)
    short_ad = lambda n, at, ref=0, state=0: struct.pack("<II", n | state << 30, at)

    def entry(at, ftype, size, ads, alloc, flags=0, perms=0x1084, extended=False):  # r--r--r--
        icb = struct.pack("<IHHHBB", 0, 4, 0, 1, 0, ftype) + bytes(6) + struct.pack("<H", alloc | flags)
        own = struct.pack("<IIIHBBI", 0, 0, perms, 1, 0, 0, 0)
        if extended:
            body = (icb + own + struct.pack("<QQQ", size, size, 0) + stamp * 4 + struct.pack("<II", 1, 0) + bytes(32)
                    + regid(b"*hand") + struct.pack("<QII", 0, 0, len(ads)) + ads)
            return tagged(266, body, at)
        body = (icb + own + struct.pack("<QQ", size, 0) + stamp * 3 + struct.pack("<I", 1) + bytes(16) + regid(b"*hand")
                + struct.pack("<QII", 0, 0, len(ads)) + ads)
        return tagged(261, body, at)

    def name(s, icb, what=0):
        raw = cs0(s) if s else b""
        body = struct.pack("<HBB", 1, what, len(raw)) + long_ad(block, icb, meta_ref) + struct.pack("<H", 0) + raw
        return tagged(257, body + bytes(-(16 + len(body)) % 4), 0)  # the padding is in the CRC: 7-Zip 23 checks that

    def split(data, sizes, gap):
        """Extents of data, each `gap` blocks after the last."""
        out, o = [], 0
        for n in sizes:
            out.append((n, put(data[o:o + n], gap)))
            o += n
        assert o == len(data)
        return out

    fsd, root = new_meta(), new_meta()
    at = {n: new_meta() for n in ["hello.txt", "split.bin", "holes.bin", "many.bin", "\u65e5\u672c.txt", "caf\u00e9.txt", "link", "pipe",
                                  "gone.txt", "empty", "sub", "sub/nested.csv"]}
    want = {"hello.txt": b"inside its entry\n", "split.bin": files["split"], "many.bin": files["many"], "sub/nested.csv": files["nested"],
            "\u65e5\u672c.txt": b"16-bit name\n", "caf\u00e9.txt": b"8-bit name\n", "empty": b""}
    for n in ("hello.txt", "\u65e5\u672c.txt", "caf\u00e9.txt"):
        meta[at[n]] = entry(at[n], 5, len(want[n]), want[n], 3, extended=rev >= 0x200)
    meta[at["empty"]] = entry(at["empty"], 5, 0, b"", 1)
    # Extents in one piece each, with gaps between them; short ones when the entry is in the same partition as the data.
    d, ad, alloc = files["split"], *((short_ad, 0) if meta_ref == 0 else (long_ad, 1))
    sizes = [3 * block, 40 * block, len(d) - 43 * block]
    meta[at["split.bin"]] = entry(at["split.bin"], 5, len(d), b"".join(ad(n, a) for n, a in split(d, sizes, 2)), alloc, perms=0x1ce7)
    # Data, a hole never allocated, one allocated but never written (full of junk), data.
    h = files["holes"]
    a = put(h[:block])
    junk = put(b"junk" * (block // 4))
    b = put(h[block:])
    want["holes.bin"] = h[:block] + bytes(70 * block) + bytes(block) + h[block:]
    meta[at["holes.bin"]] = entry(at["holes.bin"], 5, len(want["holes.bin"]), long_ad(block, a) + long_ad(70 * block, 0, 0, 2)
                                  + long_ad(block, junk, 0, 1) + long_ad(len(h) - block, b), 1)
    # So many extents that the list goes on in another block.
    m = files["many"]
    ads = [long_ad(n, x) for n, x in split(m, [block] * (len(m) // block) + [len(m) % block], 1)]
    rest = b"".join(ads[9:])
    more = new_meta()
    meta[more] = tagged(258, struct.pack("<II", 0, len(rest)) + rest, more)
    meta[at["many.bin"]] = entry(at["many.bin"], 5, len(m), b"".join(ads[:9]) + long_ad(block, more, meta_ref, 3), 1)
    link = b"\x03\0\0\0" + bytes([5, 4, 0, 0]) + cs0("sub") + bytes([5, 11, 0, 0]) + cs0("nested.csv")
    meta[at["link"]] = entry(at["link"], 12, len(link), link, 3)
    meta[at["pipe"]] = entry(at["pipe"], 9, 0, b"", 3)
    nested = split(files["nested"], [len(files["nested"])], 0)
    meta[at["sub/nested.csv"]] = entry(at["sub/nested.csv"], 5, len(files["nested"]), b"".join(long_ad(*x) for x in nested), 1)
    sub = name("", root, 10) + name("nested.csv", at["sub/nested.csv"]) + name("back", root, 2)  # a folder that is the root again
    meta[at["sub"]] = entry(at["sub"], 4, len(sub), sub, 3)
    if simple:
        sub = name("", root, 10) + name("nested.csv", at["sub/nested.csv"])
        meta[at["sub"]] = entry(at["sub"], 4, len(sub), sub, 3)
        for n in ("many.bin", "link", "pipe", "gone.txt"):
            del at[n]
    top = name("", root, 10) + b"".join(name(n, a, 2 if n == "sub" else 4 if n == "gone.txt" else 1 if n == "empty" else 0)
                                        for n, a in at.items() if "/" not in n)
    dirs = [new_meta() for _ in range(-(-len(top) // block))]
    for i, x in enumerate(dirs):
        meta[x] = top[i * block:(i + 1) * block]
    meta[root] = entry(root, 4, len(top), b"".join(ad(min(block, len(top) - i * block), x, meta_ref) if ad is short_ad
                                                   else long_ad(min(block, len(top) - i * block), x, meta_ref) for i, x in enumerate(dirs)), alloc)
    meta[fsd] = tagged(256, stamp + struct.pack("<HHIIII", 3, 3, 1, 1, 0, 0) + bytes(64) + dstr("HAND", 128) + bytes(64) + dstr("HAND", 32)
                       + bytes(64) + long_ad(block, root, meta_ref) + osta + bytes(64), fsd)

    one = struct.pack("<BBHH", 1, 6, 1, 0)
    two = lambda ident, rest=b"": (struct.pack("<BBH", 2, 64, 0) + regid(ident, struct.pack("<H", rev)) + struct.pack("<HH", 1, 0) + rest).ljust(64, b"\0")
    if kind == "plain":
        part.update(meta)
        maps = [one]
    elif kind == "sparable":
        part.update(meta)
        maps = [two(b"*UDF Sparable Partition", struct.pack("<HBBIII", PACKET, 2, 0, 56 + 24, SPARE, SPARE + 1))]
        table = b""
        for i, p in enumerate(MOVED):  # what's left where they were is junk
            to = SPARE + PACKET * (i + 1)
            assert any(p + k in part for k in range(PACKET))
            for k in range(PACKET):
                img[to + k] = part.get(p + k, b"")
                part[p + k] = b"\xee" * block
            table += struct.pack("<II", p, to)
        table += struct.pack("<II", 0xffffffff, SPARE + PACKET * 4)
        t = regid(b"*UDF Sparing Table") + struct.pack("<HHI", 3, 0, 1) + table
        img[SPARE] = b"\xee" * block  # the first copy is spoilt
        img[SPARE + 1] = tagged(0, t, SPARE + 1)
    elif kind == "metadata":
        # The metadata file, in two pieces, and its copy. The first one's entry is spoilt.
        n = max(meta) + 1
        flat = b"".join(meta.get(i, b"").ljust(block, b"\0") for i in range(n))
        first = 5 * block
        pieces = [(first, put(flat[:first], 3)), (len(flat) - first, put(flat[first:], 3))]
        main, mirror = put(b""), put(b"")
        part[main] = b"\xee" * block
        part[mirror] = entry(mirror, 251, len(flat), b"".join(short_ad(*x) for x in pieces), 0, extended=True)
        maps = [one, two(b"*UDF Metadata Partition", struct.pack("<IIIIHB", main, mirror, 0xffffffff, 32, 1, 0))]
    else:
        places = [put(meta[i], i % 3) if i in meta else 0xffffffff for i in range(max(meta) + 1)]
        table = b"".join(struct.pack("<I", x) for x in places)
        if rev < 0x200:
            table += regid(b"*UDF Virtual Alloc Tbl") + struct.pack("<I", 0xffffffff)
        else:
            table = struct.pack("<HH", 152, 0) + dstr("HAND", 128) + struct.pack("<IIIHHHH", 0xffffffff, 1, 1, rev, rev, rev, 0) + table
        where = put(table, 1)
        last = put(b"", 1)
        part[last] = entry(last, 248 if rev >= 0x200 else 0, len(table), short_ad(len(table), where), 0)
        maps = [one, two(b"*UDF Virtual Partition")]

    size = nxt[0]
    vds = [tagged(1, struct.pack("<II", 1, 0) + dstr("OTHER", 32) + bytes(440), 0),
           tagged(5, struct.pack("<IHH", 2, 1, 0) + regid(b"+NSR03") + bytes(128) + struct.pack("<III", 1, PART, size) + bytes(300), 0),
           tagged(6, struct.pack("<I", 3) + bytes(64) + dstr("HAND UDF", 128) + struct.pack("<I", block) + osta + long_ad(block, fsd, meta_ref)
                  + struct.pack("<II", sum(map(len, maps)), len(maps)) + bytes(168) + b"".join(maps), 0),
           tagged(6, struct.pack("<I", 2) + bytes(64) + dstr("OLD NAME", 128) + struct.pack("<I", block) + osta + bytes(16) + struct.pack("<II", 0, 0)
                  + bytes(168), 0),
           tagged(8, bytes(496), 0)]
    if simple:
        del vds[3]
    for start in (100, 120):  # the descriptors, and their copy
        for i, x in enumerate(vds):
            img[start + i] = x
    img[256] = tagged(2, struct.pack("<IIII", 16 * block, 100, 16 * block, 120) + bytes(480), 256)
    out = bytearray((max([PART + size - 1, *img]) + 1) * block)
    for i, n in enumerate([b"BEA01", b"NSR03" if rev >= 0x200 else b"NSR02", b"TEA01"]):
        out[32768 + i * 2048 + 1:32768 + i * 2048 + 7] = n + b"\1"
    for s, x in [*img.items(), *((PART + k, v) for k, v in part.items())]:
        assert len(x) <= block, (kind, s, len(x))
        out[s * block:s * block + len(x)] = x
    return bytes(out), want


def make_udf_fixtures(work: Path, src: Path) -> dict:
    """UDF images by hand, one for each kind of partition, and one with a stub ISO 9660 tree as Windows install discs have.
    7-Zip reads only plain partitions, and must agree on a simpler one of those."""
    r = random.Random(29)
    out = []
    for name, kind, rev, block in [("plain", "plain", 0x102, 2048), ("plain512", "plain", 0x201, 512), ("virtual150", "virtual", 0x150, 2048),
                                   ("virtual201", "virtual", 0x201, 2048), ("sparable", "sparable", 0x201, 2048), ("metadata", "metadata", 0x250, 2048)]:
        files = {"split": r.randbytes(60 * block + 123), "holes": r.randbytes(2 * block + 7), "many": r.randbytes(23 * block + 45),
                 "nested": (src / "dir/sub/nested.csv").read_bytes()}
        img, want = hand_udf(kind, rev, block, files)
        (work / f"udf-{name}.udf").write_bytes(img)
        wanted = {}
        for i, (n, data) in enumerate(want.items()):
            (work / f"udf-{name}-{i}.bin").write_bytes(data)
            wanted[n] = f"udf-{name}-{i}.bin"
        out.append({"file": f"udf-{name}.udf", "files": wanted, "revision": f"{rev >> 8}.{rev & 255:02x}", "block": block})
        tool = find_7z()
        if tool and name == "plain":
            (work / "udf-simple.udf").write_bytes(hand_udf(kind, rev, block, files, simple=True)[0])
            for n in ("hello.txt", "split.bin", "caf\u00e9.txt", "\u65e5\u672c.txt", "sub/nested.csv"):
                got = subprocess.run([tool, "e", "-so", str(work / "udf-simple.udf"), n], capture_output=True)
                assert got.stdout == want[n], f"7-Zip reads {n} in udf-simple.udf differently: {got.stderr[-300:]}"
    # Both: an ISO 9660 tree with just a README in front of the UDF one.
    both = bytearray((work / "udf-plain.udf").read_bytes())
    stub = hand_iso([("README.TXT", [b"This disc contains a UDF file system\n"], {})], root=30)
    assert len(stub) <= 100 * 2048
    for i, n in enumerate([b"BEA01", b"NSR02", b"TEA01"]):  # after the ISO 9660 descriptors
        at = (18 + i) * 2048
        both[at + 1:at + 7] = n + b"\1"
    both[16 * 2048:18 * 2048] = stub[16 * 2048:18 * 2048]
    both[30 * 2048:len(stub)] = stub[30 * 2048:]
    (work / "udf-stub.iso").write_bytes(both)
    return {"images": out}


def make_iso_fixtures(work: Path, src: Path) -> list:
    """ISO images: genisoimage (Rock Ridge + Joliet, Joliet only, plain, bootable with UDF), mkzftree (zisofs),
    and hand-built ones. Each: { file, names, files: { name: fixture }, links, specials, dirs, boot, udf, absent }."""
    out = []
    r = random.Random(11)
    big = [r.randbytes(4096), r.randbytes(6144), r.randbytes(100)]
    (work / "multi.bin").write_bytes(b"".join(big))
    (work / "xar.txt").write_bytes(b"after an extended attribute record\n")
    (work / "hand.iso").write_bytes(hand_iso([("BIG.BIN", big, {}), ("XAR.TXT", [(work / "xar.txt").read_bytes()], {"xar": 1}),
                                             ("INTER.BIN", [b"interleaved"], {"interleaved": True})], loop=True))
    out.append({"file": "hand.iso", "names": "iso9660", "files": {"BIG.BIN": "multi.bin", "XAR.TXT": "xar.txt"}, "links": {},
                "specials": {"INTER.BIN": "interleaved (not read)"}, "dirs": ["LOOP"], "boot": False, "udf": False, "absent": []})
    tool = shutil.which("genisoimage") or shutil.which("mkisofs")
    if not tool:
        return out
    tree = work / "isosrc"
    shutil.copytree(src, tree)
    deep = "a/b/c/d/e/f/g/h/i/j"
    (tree / deep).mkdir(parents=True)
    (tree / deep / "deep.txt").write_bytes(b"deep\n")
    long = "L" * 150 + ".txt"
    (tree / long).write_bytes(b"long\n")
    (tree / "link-to-hello").symlink_to("hello.txt")
    (tree / "dir/sub/up").symlink_to("../../hello.txt")
    os.mkfifo(tree / "fifo")
    (work / "long.txt").write_bytes(b"long\n")
    (work / "deep.txt").write_bytes(b"deep\n")
    files = {n: f"src/{n}" for n in SOURCES}
    mk = lambda name, *args, cwd=tree: subprocess.run([tool, "-quiet", "-input-charset", "utf-8", *args, "-o", str(work / name), "."],
                                                       cwd=cwd, check=True, capture_output=True)
    mk("rr.iso", "-R", "-J", "-joliet-long", "-V", "ZIPMEDIA")
    out.append({"file": "rr.iso", "names": "rockridge", "files": {**files, long: "long.txt", f"{deep}/deep.txt": "deep.txt"},
                "links": {"link-to-hello": "hello.txt", "dir/sub/up": "../../hello.txt"}, "specials": {"fifo": "fifo"},
                "dirs": ["dir", "dir/sub", deep], "boot": False, "udf": False, "absent": ["rr_moved"], "volume": "ZIPMEDIA"})
    mk("joliet.iso", "-J")  # no Rock Ridge: folders deeper than 8 levels are left out, names cut to 64 characters
    out.append({"file": "joliet.iso", "names": "joliet", "files": files, "links": {}, "specials": {}, "dirs": ["dir", "dir/sub"],
                "boot": False, "udf": False, "absent": [deep, "link-to-hello"]})
    mk("plain.iso")
    up = {"HELLO.TXT": "src/hello.txt", "EMPTY.TXT": "src/empty.txt", "RANDOM.BIN": "src/random.bin", "PHOTO.JPG": "src/photo.jpg",
          "DIR/SUB/NESTED.CSV": "src/dir/sub/nested.csv", "SPLIT.TXT": "src/split.txt"}
    out.append({"file": "plain.iso", "names": "iso9660", "files": up, "links": {}, "specials": {}, "dirs": ["DIR", "DIR/SUB"],
                "boot": False, "udf": False, "absent": ["hello.txt"]})
    (tree / "boot.img").write_bytes(r.randbytes(4096))
    mk("boot-udf.iso", "-R", "-J", "-udf", "-b", "boot.img", "-no-emul-boot")
    out.append({"file": "boot-udf.iso", "names": "rockridge", "files": {"hello.txt": "src/hello.txt"}, "links": {}, "specials": {},
                "dirs": [], "boot": True, "udf": True, "absent": []})
    if shutil.which("mkzftree"):
        z = work / "zsrc"
        z.mkdir()
        (z / "text.txt").write_bytes(b"hello zisofs\n" * 20000)
        (z / "zeros.bin").write_bytes(bytes(70000))
        shutil.copy(src / "random.bin", z / "random.bin")  # doesn't compress: stored as is
        for n in ("text.txt", "zeros.bin"):
            shutil.copy(z / n, work / f"z-{n}")
        subprocess.run(["mkzftree", str(z), str(work / "zz")], check=True)
        mk("zisofs.iso", "-R", "-z", cwd=work / "zz")
        out.append({"file": "zisofs.iso", "names": "rockridge", "files": {"text.txt": "z-text.txt", "zeros.bin": "z-zeros.bin",
                    "random.bin": "src/random.bin"}, "links": {}, "specials": {}, "dirs": [], "boot": False, "udf": False,
                    "absent": [], "zisofs": ["text.txt", "zeros.bin"]})
    return out


def deflate64_stream(work: Path, name: str, data: bytes, mx="9"):
    """Raw Deflate64 of `data` from the 7-Zip command line (a one-entry zip, -mm=Deflate64), or None without it."""
    tool = find_7z()
    if not tool:
        return None
    tmp = work / "d64tmp"
    shutil.rmtree(tmp, ignore_errors=True)
    tmp.mkdir()
    (tmp / name).write_bytes(data)
    subprocess.run([tool, "a", "-tzip", "-mm=Deflate64", f"-mx={mx}", "-bd", "-y", str(tmp / "a.zip"), name], cwd=tmp,
                   check=True, capture_output=True)
    z = (tmp / "a.zip").read_bytes()
    info = zipfile.ZipFile(tmp / "a.zip").infolist()[0]
    shutil.rmtree(tmp)
    if info.compress_type != 9:
        return None
    o = info.header_offset
    n, e = struct.unpack("<HH", z[o + 26:o + 30])
    return z[o + 30 + n + e:o + 30 + n + e + info.compress_size]


def make_inflate_fixtures(work: Path, text: bytes) -> list:
    """Raw Deflate from zlib (every block type) and raw Deflate64 from the 7-Zip command line (none without it),
    for lib/inflate.js. Each entry: { file, want (fixture with the expected output), deflate64 }."""
    out = []
    def add(name, data: bytes, want: str, raw: bytes, d64: bool):
        (work / name).write_bytes(data)
        if not (work / want).exists():
            (work / want).write_bytes(raw)
        out.append({"file": name, "want": want, "deflate64": d64})
    def raw_deflate(data, level=9, strategy=0):
        c = zlib.compressobj(level, zlib.DEFLATED, -15, 9, strategy)
        return c.compress(data) + c.flush()
    part = text[:3 << 20]
    rnd = SOURCES["random.bin"]
    for level in (0, 1, 9):
        add(f"text-{level}.deflate", raw_deflate(part, level), "lz4-text.txt", part, False)
    add("text-fixed.deflate", raw_deflate(part, 6, zlib.Z_FIXED), "lz4-text.txt", part, False)
    add("random.deflate", raw_deflate(rnd), "src/random.bin", rnd, False)
    add("empty.deflate", raw_deflate(b""), "src/empty.txt", b"", False)
    # Deflate64: text; 50 KB random blocks repeated (distances past 32 KB, codes 30 / 31); zeros (length code 285 + 16 bits).
    rng = random.Random(64)
    blk = rng.randbytes(50_000)
    far = b"".join(blk + rng.randbytes(1000) for _ in range(10))
    zeros = bytes(3_000_000)
    for name, data, want in (("text", part, "lz4-text.txt"), ("far", far, "d64-far.bin"), ("zeros", zeros, "d64-zeros.bin")):
        d = deflate64_stream(work, name, data)
        if d is not None:
            add(f"{name}.d64", d, want, data, True)
    d = deflate64_stream(work, "text", part, mx="1")
    if d is not None:
        add("text-1.d64", d, "lz4-text.txt", part, True)
    # Damaged: cut off, and a flipped byte.
    good = raw_deflate(part[:200_000])
    (work / "cut.deflate").write_bytes(good[:len(good) // 2])
    # A flipped byte that zlib refuses (not every flip is caught: the zip or 7z CRC catches the rest).
    for at in range(100, len(good)):
        bad = bytearray(good)
        bad[at] ^= 0x55
        try:
            zlib.decompress(bytes(bad), -15)
        except zlib.error as e:
            if "incomplete" not in str(e) and "truncated" not in str(e):
                break
    (work / "corrupt.deflate").write_bytes(bad)
    return out


def make_bzip2_fixtures(work: Path, src: Path, text: bytes, png: bytes) -> list:
    """.bz2 files from the bzip2 tool (none without it: the bzip2 tests are then skipped).
    Each entry: { file, want (fixture with the expected output) }."""
    if not shutil.which("bzip2"):
        return []
    def bz(data: bytes, *args) -> bytes:
        return subprocess.run(["bzip2", "-c", *args], input=data, capture_output=True, check=True).stdout
    bzip2s = []
    def add(name, data: bytes, want: str, raw: bytes):
        (work / name).write_bytes(data)
        if not (work / want).exists():
            (work / want).write_bytes(raw)
        bzip2s.append({"file": name, "want": want})
    part = text[:3 << 20]
    add("text.bz2", bz(part), "bzip2-text.txt", part)  # -9: 900 KB blocks
    add("text-1.bz2", bz(part, "-1"), "bzip2-text.txt", part)  # 100 KB blocks: 32 of them
    add("random.bin.bz2", bz(SOURCES["random.bin"]), "src/random.bin", SOURCES["random.bin"])
    add("empty.bz2", bz(b""), "src/empty.txt", b"")
    add("one.bz2", bz(b"x"), "bzip2-one.txt", b"x")
    add("picture.bz2", bz(png), "png.bin", png)
    # Runs of every length around the first run-length step's 4 (+ a count up to 255), and long
    # zero runs in the MTF output (RUNA / RUNB).
    runs = b"".join(bytes([65 + n % 26]) * n for n in range(1, 300)) + bytes(1_000_000) + b"end" + b"ab" * 50_000
    add("runs.bz2", bz(runs, "-1"), "bzip2-runs.bin", runs)
    # Two streams end to end (`cat a.bz2 b.bz2`, pbzip2), and zero padding after the end.
    small = text[:100_000]
    add("multi.bz2", bz(b"part one\n") + bz(b"part two\n", "-1"), "bzip2-multi.txt", b"part one\npart two\n")
    add("padded.bz2", bz(small) + bytes(512), "bzip2-small.txt", small)
    # Archives inside bzip2, for untar / uncpio.
    tar = io.BytesIO()
    with tarfile.open(fileobj=tar, mode="w") as t:
        for n in SOURCES:
            t.add(src / n, n)
    (work / "python.tar.bz2").write_bytes(bz(tar.getvalue()))
    if (work / "newc.cpio").exists():
        (work / "newc.cpio.bz2").write_bytes(bz((work / "newc.cpio").read_bytes()))
    # Damaged: a flipped byte, cut off, a wrong block CRC (bytes 10-13, after "BZh9" and the
    # block magic), a wrong stream CRC (the last 32 bits before the padding), junk after the end;
    # and a block with the "randomised" bit set (bit 112), which only bzip2 0.9.x wrote.
    good = bz(small)
    def damaged(name, at, mask):
        bad = bytearray(good)
        bad[at] ^= mask
        (work / name).write_bytes(bad)
    damaged("corrupt.bz2", len(good) // 2, 0x55)
    damaged("badcrc.bz2", 11, 0x01)
    damaged("badstreamcrc.bz2", len(good) - 2, 0x01)
    damaged("randomised.bz2", 14, 0x80)
    (work / "cut.bz2").write_bytes(good[: len(good) // 2])
    (work / "junk.bz2").write_bytes(good + b"junk")
    return bzip2s


def make_brotli_fixtures(work: Path, png: bytes) -> bool:
    """.br files from the Python brotli module (pip install brotli). Without it the brotli tests are skipped."""
    try:
        import brotli
    except ImportError:
        return False
    (work / "hello.txt.br").write_bytes(brotli.compress(SOURCES["hello.txt"]))
    (work / "random.bin.br").write_bytes(brotli.compress(SOURCES["random.bin"], quality=5))
    (work / "picture.br").write_bytes(brotli.compress(png))  # no inner extension: named from the content
    (work / "empty.br").write_bytes(brotli.compress(b""))
    whole = brotli.compress(SOURCES["hello.txt"] + SOURCES["random.bin"])
    (work / "cut.br").write_bytes(whole[:len(whole) // 2])
    (work / "not.br").write_bytes(b"hello, this is not brotli at all\n" * 4)
    return True


def make_zlib_fixtures(work: Path, text: bytes, png: bytes) -> list:
    """zlib streams from Python's zlib (each FLEVEL), pigz -z and git if installed, and broken ones.
    Each: { file, want (fixture with the expected output), level, git }."""
    out = []

    def add(name, data: bytes, want: str, raw: bytes, level, git=None):
        (work / name).write_bytes(data)
        if not (work / want).exists():
            (work / want).write_bytes(raw)
        out.append({"file": name, "want": want, "level": level, "git": git})
    hello, rnd = SOURCES["hello.txt"], SOURCES["random.bin"]
    add("hello.txt.zz", zlib.compress(hello), "src/hello.txt", hello, "default")
    add("random.bin.zz", zlib.compress(rnd, 1), "src/random.bin", rnd, "fastest")
    add("text3.zz", zlib.compress(text[:1 << 20], 3), "text1m.txt", text[:1 << 20], "fast")
    add("text9.zz", zlib.compress(text, 9), "bgzf-like.txt", text, "maximum")
    add("picture.zz", zlib.compress(png), "png.bin", png, "default")
    add("empty.zz", zlib.compress(b""), "empty.bin", b"", "default")
    # Bytes after the end (as a PDF stream cut out with its line end), and a small window (wbits 9).
    add("trailing.zz", zlib.compress(hello) + b"\r\nendstream", "src/hello.txt", hello, "default")
    c = zlib.compressobj(9, zlib.DEFLATED, 9)
    add("window.zz", c.compress(hello) + c.flush(), "src/hello.txt", hello, "maximum")
    if shutil.which("pigz"):
        z = subprocess.run(["pigz", "-z", "-c"], input=text[:1 << 20], capture_output=True, check=True).stdout
        add("pigz.zz", z, "text1m.txt", text[:1 << 20], None)
    # A git loose object, as git writes it ("blob <size>\0" then the file).
    obj = b"blob %d\0" % len(hello) + hello
    (work / "git-blob.bin").write_bytes(obj)
    name = hashlib.sha1(obj).hexdigest()  # what git names it (objects/<2>/<38>; the file here is the whole hash)
    add(name, zlib.compress(obj), "git-blob.bin", obj, "default", "blob")
    if shutil.which("git"):
        repo = work / "gitrepo"
        subprocess.run(["git", "init", "-q", str(repo)], check=True)
        (repo / "hello.txt").write_bytes(hello)
        h = subprocess.run(["git", "hash-object", "-w", "hello.txt"], cwd=repo, capture_output=True, check=True, text=True).stdout.strip()
        assert h == name, (h, name)
        add("git-real-object", (repo / ".git" / "objects" / h[:2] / h[2:]).read_bytes(), "git-blob.bin", obj, None, "blob")
    # Broken: cut off, a flipped byte, a wrong Adler-32, a preset dictionary, not zlib.
    z = bytearray(zlib.compress(rnd, 6))
    (work / "cut.zz").write_bytes(bytes(z[:-3000]))
    b = z[:]; b[len(b) // 2] ^= 0x10
    (work / "corrupt.zz").write_bytes(bytes(b))
    b = z[:]; b[-1] ^= 1
    (work / "badsum.zz").write_bytes(bytes(b))
    c = zlib.compressobj(zdict=b"hello world")
    (work / "dict.zz").write_bytes(c.compress(hello) + c.flush())
    # Passes the 2-byte header check but isn't zlib: must not be sniffed as zlib.
    (work / "fake.zz").write_bytes(b"x^" + random.Random(9).randbytes(5000))
    return out


def verify_zlib(work: Path, results: list):
    """Check the .zz the browser wrote with Python's zlib."""
    p = work / "written.zz"
    ok = p.exists() and zlib.decompress(p.read_bytes()) == SOURCES["unicodé 名前.txt"] * 50
    results.append(f"{'PASS' if ok else 'FAIL'} written.zz: python zlib decompresses it")


def verify_video(work: Path, results: list):
    """The copies lib/mp4.js made: ffmpeg reads each with no complaint, and its packets are the original's."""
    def check(ok, msg):
        results.append(f"{'PASS' if ok else 'FAIL'} {msg}")

    if not shutil.which("ffmpeg"):
        results.append("SKIP video: ffmpeg is not installed, to check the copies")
        return

    def packets(path, kind, copy=True):
        r = subprocess.run(["ffmpeg", "-v", "warning", "-i", path, "-map", f"0:{kind}:0", *(["-c", "copy"] if copy else []), "-f", "framemd5", "-"],
                           capture_output=True, text=True)
        rows = [line.split(",") for line in r.stdout.splitlines() if line and line[0] != "#"]
        return [row[5].strip() for row in rows], r.stderr.strip()

    for name, source, kinds in (("copy.mp4", "keys.mp4", "va"), ("clean.mp4", "keys.mp4", "va"), ("silent.mp4", "keys.mp4", "v"), ("cut.mp4", "keys.mp4", "va"),
                                ("sound.m4a", "turned.mov", "a"), ("sound-cut.m4a", "keys.mp4", "a"), ("whole.mp4", "fragmented.mp4", "va"), ("turned.mov", "turned.mov", "v")):
        path = work / f"video-{name}"
        if not path.exists():
            check(False, f"video: {name} was not uploaded")
            continue
        said = []
        for kind in kinds:
            got, err = packets(path, kind)
            want, _ = packets(ROOT / "test" / "video" / source, kind)
            _, err2 = packets(path, kind, copy=False)
            if not got or "|".join(got) not in "|".join(want):
                said.append(f"{kind}: not the original's packets")
            said += [e for e in (err, err2) if e]
        check(not said, f"video: ffmpeg reads {name}, and its packets are the original's {said or ''}")


def verify_brotli(work: Path, results: list):
    """Check the .br the browser wrote with the Python brotli module."""
    p = work / "written.br"
    try:
        import brotli
    except ImportError:
        return
    if not p.exists():
        return  # the browser has no native brotli encoder: zip-test.js logged a SKIP
    ok = brotli.decompress(p.read_bytes()) == SOURCES["unicodé 名前.txt"] * 50
    results.append(f"{'PASS' if ok else 'FAIL'} written.br: python brotli decompresses it")


def verify_lz4(work: Path, results: list):
    """Check the .lz4 files the browser wrote with the Python lz4 module (and our legacy reader on its block decoder)."""
    try:
        import lz4.frame
    except ImportError:
        return
    for name, want in (("written.lz4", "lz4-text.txt"), ("written-9.lz4", "lz4-text.txt"), ("written-random.lz4", "src/random.bin"),
                       ("written-legacy.lz4", "lz4-big.txt")):
        p = work / name
        if not p.exists():
            results.append(f"FAIL {name} was not uploaded")
            continue
        data = p.read_bytes()
        try:
            got = lz4_unlegacy(data) if "legacy" in name else lz4.frame.decompress(data)
            ok, why = got == (work / want).read_bytes(), "content differs"
        except Exception as e:  # noqa: BLE001
            ok, why = False, str(e)
        results.append(f"{'PASS' if ok else 'FAIL'} {name}: python lz4 decompresses it{'' if ok else f' ({why})'}")


# A hand-written module exporting add(i32, i32) -> i32, for the WebAssembly / CSP check.
ADD_WASM = bytes.fromhex(
    "0061736d01000000"            # magic, version 1
    "0107016002" "7f7f017f"       # type: (i32, i32) -> i32
    "03020100"                    # function 0 has type 0
    "070701036164640000"          # export "add" = function 0
    "0a09010700200020016a0b"      # code: local.get 0, local.get 1, i32.add
)


try:
    from PIL import Image, ImageChops, ImageCms, ImageColor, ImageOps, ImageSequence, ImageStat, PngImagePlugin, TiffImagePlugin
except ImportError:
    Image = None

# Quadrant colours of img/rotated.jpg (40 x 20 stored, EXIF orientation 6: shown 20 x 40).
QUADS = [(255, 0, 0), (0, 255, 0), (0, 0, 255), (255, 255, 255)]


def pattern(w: int, h: int):
    im = Image.new("RGB", (w, h))
    im.putdata([(x * 4 % 256, y * 5 % 256, (x + y) * 2 % 256) for y in range(h) for x in range(w)])
    return im


def png16(w: int, h: int, value) -> bytes:
    """A 16-bit grayscale PNG, by hand (Pillow 9 mangles I;16 data)."""
    def chunk(kind: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
    rows = b"".join(b"\0" + b"".join(struct.pack(">H", value(x, y)) for x in range(w)) for y in range(h))
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 16, 0, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(rows)) + chunk(b"IEND", b""))


def qoi_encode(w: int, h: int, px: list) -> bytes:
    """QOI (qoiformat.org) from RGBA tuples, as the reference encoder does it (an independent check on lib/imagefmt.js)."""
    out = bytearray(b"qoif" + struct.pack(">IIBB", w, h, 4, 0))
    index = [(0, 0, 0, 0)] * 64
    prev, run = (0, 0, 0, 255), 0
    for i, p in enumerate(px):
        if p == prev:
            run += 1
            if run == 62 or i == len(px) - 1:
                out.append(0xc0 | (run - 1))
                run = 0
            continue
        if run:
            out.append(0xc0 | (run - 1))
            run = 0
        r, g, b, a = p
        hh = (r * 3 + g * 5 + b * 7 + a * 11) % 64
        if index[hh] == p:
            out.append(hh)
        else:
            index[hh] = p
            if a == prev[3]:
                dr, dg, db = [((x - y + 128) & 255) - 128 for x, y in zip(p[:3], prev[:3])]
                if -2 <= dr <= 1 and -2 <= dg <= 1 and -2 <= db <= 1:
                    out.append(0x40 | (dr + 2) << 4 | (dg + 2) << 2 | (db + 2))
                elif -32 <= dg <= 31 and -8 <= dr - dg <= 7 and -8 <= db - dg <= 7:
                    out += bytes([0x80 | (dg + 32), (dr - dg + 8) << 4 | (db - dg + 8)])
                else:
                    out += bytes([0xfe, r, g, b])
            else:
                out += bytes([0xff, r, g, b, a])
        prev = p
    return bytes(out + b"\0" * 7 + b"\1")


def qoi_decode(data: bytes):
    """(width, height, channels, [RGBA tuples]) of a QOI file; raises ValueError if it's malformed."""
    if data[:4] != b"qoif" or data[-8:] != b"\0" * 7 + b"\1":
        raise ValueError("no QOI magic or end marker")
    w, h, channels, _ = struct.unpack(">IIBB", data[4:14])
    index = [(0, 0, 0, 0)] * 64
    r, g, b, a = 0, 0, 0, 255
    px, p, end = [], 14, len(data) - 8
    while len(px) < w * h:
        if p >= end:
            raise ValueError(f"ran out of data after {len(px)} pixels")
        b1 = data[p]
        p += 1
        if b1 == 0xfe:
            r, g, b = data[p:p + 3]
            p += 3
        elif b1 == 0xff:
            r, g, b, a = data[p:p + 4]
            p += 4
        elif b1 >> 6 == 0:
            r, g, b, a = index[b1]
        elif b1 >> 6 == 1:
            r, g, b = (r + (b1 >> 4 & 3) - 2) & 255, (g + (b1 >> 2 & 3) - 2) & 255, (b + (b1 & 3) - 2) & 255
        elif b1 >> 6 == 2:
            b2, dg = data[p], (b1 & 63) - 32
            p += 1
            r, g, b = (r + dg - 8 + (b2 >> 4)) & 255, (g + dg) & 255, (b + dg - 8 + (b2 & 15)) & 255
        else:
            px += [(r, g, b, a)] * ((b1 & 63) + 1)
            index[(r * 3 + g * 5 + b * 7 + a * 11) % 64] = (r, g, b, a)
            continue
        index[(r * 3 + g * 5 + b * 7 + a * 11) % 64] = (r, g, b, a)
        px.append((r, g, b, a))
    if p != end or len(px) != w * h:
        raise ValueError(f"{len(px)} pixels for {w} x {h}, {end - p} bytes left over")
    return w, h, channels, px


def alpha_pattern(w: int, h: int):
    """RGBA with every kind of pixel QOI has an op for: runs, small and larger steps, alpha changes, transparent colours."""
    im = Image.new("RGBA", (w, h))
    im.putdata([(x * 4 % 256, y * 5 % 256, 255 - x, 255 if x < w // 2 else (x * 9 + y) % 256)
                if y % 8 else (10, 20, 30, 255) for y in range(h) for x in range(w)])
    return im


def pnm(magic: str, w: int, h: int, maxval, samples, ascii_=False, comment=None) -> bytes:
    """A PNM by hand (Pillow 9 writes only P4 / P5 / P6 at 8 bits)."""
    head = f"{magic}\n" + (f"# {comment}\n" if comment else "") + f"{w} {h}\n" + (f"{maxval}\n" if maxval else "")
    if ascii_:
        return (head + "\n".join(" ".join(map(str, samples[i:i + 12])) for i in range(0, len(samples), 12)) + "\n").encode()
    return head.encode() + b"".join(struct.pack(">H" if maxval > 255 else "B", v) for v in samples)


def hand_tiff(path: Path, fields: dict, chunks: list, le=True, blocks=()):
    """A classic TIFF by hand: the chunks (strips or tiles), any other blocks, then the IFD. fields: {tag: (type, values)},
    values 'OFFSETS' / 'COUNTS' for the chunks' offsets and sizes, ('BLOCK', i) for where blocks[i] is.
    For layouts and tags Pillow won't write."""
    e = "<" if le else ">"
    body = bytearray(b"II*\0" if le else b"MM\0*") + bytes(4)
    offs, block_at = [], []
    for c in chunks:
        offs.append(len(body))
        body += c + (b"\0" if len(c) % 2 else b"")
    for b in blocks:
        block_at.append(len(body))
        body += b + (b"\0" if len(b) % 2 else b"")
    fields = {t: ((4, offs) if v == "OFFSETS" else (4, [len(c) for c in chunks]) if v == "COUNTS"
                  else (4, [block_at[v[1]]]) if isinstance(v, tuple) else (ty, v))
              for t, (ty, v) in fields.items()}
    at = len(body)
    extra_at = at + 2 + 12 * len(fields) + 4
    ifd, extra = bytearray(struct.pack(e + "H", len(fields))), bytearray()
    for tag in sorted(fields):
        typ, vals = fields[tag]
        data = vals if isinstance(vals, bytes) else b"".join(struct.pack(e + {3: "H", 4: "I"}[typ], v) for v in vals)
        if len(data) <= 4:
            ifd += struct.pack(e + "HHI", tag, typ, len(vals)) + data.ljust(4, b"\0")
        else:
            ifd += struct.pack(e + "HHII", tag, typ, len(vals), extra_at + len(extra))
            extra += data
    struct.pack_into(e + "I", body, 4, at)
    path.write_bytes(bytes(body + ifd + bytes(4) + extra))


def make_tiff_fixtures(d: Path, icc: bytes, exif):
    """img/tif-*.tif and img/fax-*.tif: TIFFs for lib/tiff.js, mostly from Pillow's libtiff."""
    p = pattern(64, 48)
    for name, c, info in (("raw", "raw", {}), ("lzw", "tiff_lzw", {317: 2}), ("deflate", "tiff_adobe_deflate", {}),
                          ("packbits", "packbits", {}), ("jpeg", "jpeg", {}), ("lzma", "lzma", {}), ("zstd", "zstd", {})):
        p.save(d / f"tif-{name}.tif", compression=c, tiffinfo=info)
    alpha_pattern(40, 24).save(d / "tif-rgba.tif", compression="tiff_lzw")
    g16 = Image.new("I;16", (40, 30))
    g16.putdata([(x * 1600 + y * 37) % 65536 for y in range(30) for x in range(40)])
    g16.save(d / "tif-g16.tif", compression="tiff_adobe_deflate", tiffinfo={317: 2})
    be = Image.new("I;16B", (40, 30))
    be.putdata([(x * 1600 + y * 37) % 65536 for y in range(30) for x in range(40)])
    be.save(d / "tif-be16.tif")
    p.quantize(16).save(d / "tif-palette.tif")
    p.convert("CMYK").save(d / "tif-cmyk.tif", compression="tiff_lzw")
    f = Image.new("F", (32, 16))
    f.putdata([x / 31 for y in range(16) for x in range(32)])
    f.save(d / "tif-float.tif", compression="tiff_adobe_deflate", tiffinfo={317: 3})
    p.save(d / "tif-big.tif", big_tiff=True)  # uncompressed: with libtiff compressing, Pillow ignores big_tiff
    p.save(d / "tif-orient6.tif", tiffinfo={274: 6})
    p.save(d / "tif-pages.tif", save_all=True, append_images=[p.convert("L"), p], tiffinfo={270: "three pages"}, icc_profile=icc)
    bw = Image.new("1", (203, 61))
    bw.putdata([255 if ((x - 100) ** 2 / 3 + (y - 30) ** 2 * 2 < 1500 + 400 * ((x // 17) % 3) or (x * 7 + y * 13) % 53 == 0) else 0
                for y in range(61) for x in range(203)])
    for name, c, info in (("g3", "group3", {}), ("g3-2d", "group3", {292: 1}), ("g4", "group4", {278: 10}), ("rle", "tiff_ccitt", {})):
        bw.save(d / f"fax-{name}.tif", compression=c, tiffinfo=info)
    # By hand: big-endian 16 x 16 tiles; planar RGB in strips; 4-bit WhiteIsZero; premultiplied alpha; JPEG 2000 (not read).
    q = pattern(50, 37)
    w, h = q.size
    px = q.load()
    base = {256: (3, [w]), 257: (3, [h]), 259: (3, [1])}
    rgb = {**base, 258: (3, [8, 8, 8]), 262: (3, [2]), 277: (3, [3])}
    tiles = [bytes(c for y in range(ty, ty + 16) for x in range(tx, tx + 16) for c in (px[x, y] if x < w and y < h else (0, 0, 0)))
             for ty in range(0, h, 16) for tx in range(0, w, 16)]
    hand_tiff(d / "tif-tiled.tif", {**rgb, 322: (3, [16]), 323: (3, [16]), 324: (4, "OFFSETS"), 325: (4, "COUNTS")}, tiles, le=False)
    planes = [bytes(px[x, y][k] for y in range(top, min(h, top + 10)) for x in range(w)) for k in range(3) for top in range(0, h, 10)]
    hand_tiff(d / "tif-planar.tif", {**rgb, 278: (3, [10]), 273: (4, "OFFSETS"), 279: (4, "COUNTS"), 284: (3, [2])}, planes)
    grey = q.convert("L").load()
    nib = [[grey[x, y] >> 4 for x in range(w)] + [0] for y in range(h)]
    hand_tiff(d / "tif-grey4.tif", {**base, 258: (3, [4]), 262: (3, [0]), 277: (3, [1]), 278: (3, [h]), 273: (4, "OFFSETS"), 279: (4, "COUNTS")},
              [b"".join(bytes((r[i] << 4) | r[i + 1] for i in range(0, w, 2)) for r in nib)])
    pre = bytes(c for i, rgb_ in enumerate(q.getdata()) for c in (*[v * (i % w * 5 % 256) // 255 for v in rgb_], i % w * 5 % 256))
    hand_tiff(d / "tif-assoc.tif", {**rgb, 258: (3, [8] * 4), 277: (3, [4]), 278: (3, [h]), 273: (4, "OFFSETS"), 279: (4, "COUNTS"),
                                    338: (3, [1])}, [pre])
    # EXIF and GPS IFDs (one inline entry each) and XMP: Pillow writes none of them in a TIFF.
    ifd1 = lambda tag, typ, n, value: struct.pack("<HHHI", 1, tag, typ, n) + value.ljust(4, b"\0") + bytes(4)
    hand_tiff(d / "tif-meta.tif", {**rgb, 278: (3, [h]), 273: (4, "OFFSETS"), 279: (4, "COUNTS"), 700: (1, b"<x:xmpmeta/>"),
                                   34665: (4, ("BLOCK", 0)), 34853: (4, ("BLOCK", 1))},
              [q.tobytes()], blocks=[ifd1(0x9000, 7, 4, b"0230"), ifd1(1, 2, 2, b"N")])
    hand_tiff(d / "tif-jp2.tif", {**rgb, 259: (3, [34712]), 278: (3, [h]), 273: (4, "OFFSETS"), 279: (4, "COUNTS")}, [bytes(100)])


def make_image_fixtures(work: Path) -> bool:
    """img/*: sources for the convert op, made with Pillow (the tests are skipped without it)."""
    if Image is None:
        return False
    d = work / "img"
    d.mkdir()
    (work / "img-out").mkdir()
    (work / "frames-out").mkdir()
    (work / "pages-out").mkdir()
    opaque = pattern(64, 48)
    opaque.save(d / "opaque.png")
    opaque.save(d / "opaque.bmp")
    opaque.save(d / "photo.webp", quality=90)
    alpha = Image.new("RGBA", (64, 48), (200, 50, 50, 255))
    alpha.paste((0, 0, 255, 0), (0, 0, 32, 48))
    text = PngImagePlugin.PngInfo()
    text.add_text("Comment", "made by run_tests.py")
    alpha.save(d / "alpha.png", pnginfo=text)
    rot = Image.new("RGB", (40, 20))
    for i, c in enumerate(QUADS):
        rot.paste(c, (i % 2 * 20, i // 2 * 10, i % 2 * 20 + 20, i // 2 * 10 + 10))
    exif = Image.Exif()
    exif[0x0112] = 6
    exif[0x8825] = {1: "N", 2: (51.0, 30.0, 0.0)}
    icc = ImageCms.ImageCmsProfile(ImageCms.createProfile("sRGB")).tobytes()
    rot.save(d / "rotated.jpg", quality=95, exif=exif, icc_profile=icc)
    red, blue = Image.new("RGB", (32, 32), (255, 0, 0)), Image.new("RGB", (32, 32), (0, 0, 255))
    red.save(d / "anim.gif", save_all=True, append_images=[blue], duration=100, loop=0)
    red.save(d / "anim.png", save_all=True, append_images=[blue], duration=100)
    red.save(d / "anim.webp", save_all=True, append_images=[blue], duration=100, lossless=True)
    (d / "deep.png").write_bytes(png16(32, 32, lambda x, y: (x * 32 + y) * 64))
    lossless = Image.new("RGBA", (48, 32), (10, 200, 30, 255))
    lossless.paste((0, 0, 0, 0), (0, 0, 24, 32))
    lossless.save(d / "lossless.webp", lossless=True)
    icon = Image.new("RGBA", (48, 48), (20, 40, 220, 255))
    icon.save(d / "icons.ico", sizes=[(16, 16), (32, 32), (48, 48)])
    # Formats read and written by lib/imagefmt.js.
    ap = alpha_pattern(40, 24)
    (d / "alpha.qoi").write_bytes(qoi_encode(40, 24, list(ap.getdata())))
    ap.save(d / "alpha.tga")                                   # 32-bit, bottom-up
    opaque.save(d / "rle.tga", compression="tga_rle")         # 24-bit RLE
    junk = bytearray((d / "rle.tga").read_bytes())             # no colour map, but its fields filled in
    junk[3:8] = bytes.fromhex("2902000018")
    (d / "junk.tga").write_bytes(junk)
    opaque.save(d / "top.tga", orientation=1)                  # top-down
    opaque.quantize(16).save(d / "palette.tga")                # colour-mapped
    opaque.save(d / "opaque.ppm")                              # P6
    grey = opaque.convert("L")
    grey.save(d / "grey.pgm")                                  # P5
    (d / "deep.pgm").write_bytes(pnm("P5", 32, 32, 65535, [(x * 32 + y) * 64 for y in range(32) for x in range(32)]))
    (d / "ascii.ppm").write_bytes(pnm("P3", 64, 48, 255, [c for p in opaque.getdata() for c in p], True, "made by run_tests.py"))
    bits = [(x // 4 + y // 4) % 2 for y in range(20) for x in range(30)]  # 1 = black
    (d / "ascii.pbm").write_bytes(pnm("P1", 30, 20, None, bits, True))
    (d / "packed.pbm").write_bytes(b"P4\n30 20\n" + b"".join(
        int("".join(map(str, bits[y * 30:y * 30 + 30])) + "00", 2).to_bytes(4, "big") for y in range(20)))
    (d / "alpha.pam").write_bytes(b"P7\nWIDTH 40\nHEIGHT 24\nDEPTH 4\nMAXVAL 255\nTUPLTYPE RGB_ALPHA\nENDHDR\n"
                                  + bytes(c for p in ap.getdata() for c in p))
    checker = Image.new("L", (300, 300))
    checker.putdata([255 * ((x + y) % 2) for y in range(300) for x in range(300)])
    checker.convert("RGB").save(d / "checker.png")
    make_tiff_fixtures(d, icc, exif)
    make_layered_fixtures(d)
    make_psd_fixtures(d)
    make_sheet_fixtures(work, d)
    make_frame_fixtures(d)
    make_page_fixtures(d)
    make_layer_fixtures(d)
    make_pdf_fixtures(d / "pdf")
    return True


def rc4(key: bytes, data: bytes) -> bytes:
    s, j, out = list(range(256)), 0, bytearray()
    for i in range(256):
        j = (j + s[i] + key[i % len(key)]) & 255
        s[i], s[j] = s[j], s[i]
    i = j = 0
    for c in data:
        i = (i + 1) & 255
        j = (j + s[i]) & 255
        s[i], s[j] = s[j], s[i]
        out.append(c ^ s[(s[i] + s[j]) & 255])
    return bytes(out)


class PdfLock:
    """A PDF's standard encryption, by the specification. kind: rc4-40, rc4-128, aes-128 or aes-256 (PDF 2.0)."""
    PAD = bytes.fromhex("28BF4E5E4E758A4164004E56FFFA01082E2E00B6D0683E802F0CA9FE6453697A")
    ID = bytes(range(16))

    def __init__(self, kind: str, user: str, owner: str):
        self.kind, P = kind, -44
        md5 = lambda b: hashlib.md5(b).digest()
        if kind == "aes-256":
            u, o, self.key = user.encode(), owner.encode(), bytes(range(32, 64))
            U = self.hash6(u, b"saltsalt", b"") + b"saltsalt" + b"keysalt!"
            O = self.hash6(o, b"SALTSALT", U) + b"SALTSALT" + b"KEYSALT!"
            UE = aes_cbc(self.hash6(u, b"keysalt!", b""), bytes(16), self.key)
            OE = aes_cbc(self.hash6(o, b"KEYSALT!", U), bytes(16), self.key)
            perms = aes_cbc(self.key, bytes(16), struct.pack("<i", P) + b"\xff" * 4 + b"Tadb1234")
            self.dict = (b"/Filter /Standard /V 5 /R 6 /Length 256 /P %d /U <%s> /O <%s> /UE <%s> /OE <%s> /Perms <%s> /StmF /StdCF /StrF /StdCF "
                         b"/CF << /StdCF << /CFM /AESV3 /AuthEvent /DocOpen /Length 32 >> >>" % (P, *(x.hex().encode() for x in (U, O, UE, OE, perms))))
            return
        pad = lambda s: (s.encode("latin-1") + self.PAD)[:32]
        R, n = {"rc4-40": (2, 5), "rc4-128": (3, 16), "aes-128": (4, 16)}[kind]
        rounds = range(20) if R > 2 else range(1)
        k = md5(pad(owner))
        for _ in range(50 if R > 2 else 0):
            k = md5(k)
        O = pad(user)
        for i in rounds:
            O = rc4(bytes(c ^ i for c in k[:n]), O)
        k = md5(pad(user) + O + struct.pack("<i", P) + self.ID)
        for _ in range(50 if R > 2 else 0):
            k = md5(k[:n])
        self.key = k[:n]
        U = self.PAD if R == 2 else md5(self.PAD + self.ID)
        for i in rounds:
            U = rc4(bytes(c ^ i for c in self.key), U)
        self.dict = b"/Filter /Standard /V %d /R %d /Length %d /P %d /O <%s> /U <%s>" % ({2: 1, 3: 2, 4: 4}[R], R, n * 8, P, O.hex().encode(), U.ljust(32, b"\0").hex().encode())
        if R == 4:
            self.dict += b" /StmF /StdCF /StrF /StdCF /CF << /StdCF << /CFM /AESV2 /Length 16 >> >>"

    @staticmethod
    def hash6(password, salt, user):
        k = hashlib.sha256(password + salt + user).digest()
        i = 0
        while True:
            e = aes_cbc(k[:16], k[16:32], (password + k + user) * 64)
            k = [hashlib.sha256, hashlib.sha384, hashlib.sha512][sum(e[:16]) % 3](e).digest()
            i += 1
            if i >= 64 and e[-1] <= i - 32:
                return k[:32]

    def seal(self, data: bytes, num: int) -> bytes:
        aes = self.kind.startswith("aes")
        key = self.key
        if self.kind != "aes-256":
            key = hashlib.md5(key + struct.pack("<I", num)[:3] + b"\0\0" + (b"sAlT" if aes else b"")).digest()[:min(16, len(key) + 5)]
        if not aes:
            return rc4(key, data)
        iv, n = hashlib.md5(b"iv%d" % num).digest(), 16 - len(data) % 16
        return iv + aes_cbc(key, iv, data + bytes([n]) * n)


def hand_pdf(objects: dict, form="table", lock: PdfLock = None, front=b"") -> bytes:
    """A PDF from { number: dictionary, or (dictionary, stream data) }; object 1 is the catalog. "@name@" in a dictionary is a string,
    { "name": bytes } under "strings" says which. form: "table", "stream" (objects packed in an object stream, and the
    table a stream), or "lost" (the table says the wrong places)."""
    strings = objects.get("strings", {})
    out, at = bytearray(b"%PDF-1.7\n%\xe2\xe3\xcf\xd3\n"), {}

    def text(num, body, sealed=True):
        def string(m):
            s = strings[m[1].decode()]
            return b"<" + (lock.seal(s, num) if lock and sealed else s).hex().encode() + b">"
        return re.sub(rb"@(\w+)@", string, body)

    def put(num, body, data=None, plain=False):
        at[num] = len(out)
        out.extend(b"%d 0 obj\n" % num)
        if data is None:
            out.extend(b"<<" + text(num, body) + b">>")
        else:
            data = lock.seal(data, num) if lock and not plain else data
            out.extend(b"<<" + text(num, body) + b" /Length %d>>\nstream\n" % len(data) + data + b"\nendstream")
        out.extend(b"\nendobj\n")

    numbers = sorted(n for n in objects if isinstance(n, int))
    size = numbers[-1] + 1
    trailer = b" /Root 1 0 R /ID [<%s> <%s>]" % ((PdfLock.ID.hex().encode(),) * 2)
    if lock:  # never encrypted itself
        at[size] = len(out)
        out.extend(b"%d 0 obj\n<<%s>>\nendobj\n" % (size, lock.dict))
        trailer += b" /Encrypt %d 0 R" % size
        size += 1
    packed = [n for n in numbers if isinstance(objects[n], bytes)] if form == "stream" else []
    for n in numbers:
        if n not in packed:
            put(n, *(objects[n] if isinstance(objects[n], tuple) else (objects[n],)))
    if form != "stream":
        start = len(out)
        rows = b"".join(b"%010d 00000 n \n" % (at[n] + (7 if form == "lost" else 0)) if n in at else b"0000000000 65535 f \n" for n in range(size))
        out.extend(b"xref\n0 %d\n%strailer\n<< /Size %d%s >>\nstartxref\n%d\n%%%%EOF\n" % (size, rows, size, trailer, start))
        return front + bytes(out)
    bodies, head, pos = b"", b"", 0
    for n in packed:
        body = b"<<" + text(n, objects[n], sealed=False) + b">> "
        head += b"%d %d " % (n, pos)
        bodies += body
        pos += len(body)
    pack, table = size, size + 1
    put(pack, b"/Type /ObjStm /N %d /First %d /Filter /FlateDecode" % (len(packed), len(head)), zlib.compress(head + bodies))
    start = at[table] = len(out)
    rows = [struct.pack(">BIB", 2, pack, packed.index(n)) if n in packed else struct.pack(">BIB", 1, at[n], 0) if n in at else bytes(6) for n in range(table + 1)]
    up = [bytes([2]) + bytes((a - b) & 255 for a, b in zip(row, rows[i - 1] if i else bytes(6))) for i, row in enumerate(rows)]  # PNG's "up" filter, as most writers do
    put(table, b"/Type /XRef /Size %d /W [1 4 1] /Index [0 %d]%s /Filter /FlateDecode /DecodeParms << /Predictor 12 /Columns 6 >>" % (table + 1, table + 1, trailer),
        zlib.compress(b"".join(up)), plain=True)
    out.extend(b"startxref\n%d\n%%%%EOF\n" % start)
    return front + bytes(out)


def make_unpdf_fixtures(work: Path) -> dict:
    """PDFs of images, by hand, and what each image must come out as (unpdf/want/<name>, checked by verify_unpdf).
    Returns { files: [[name, password, names]], stored: { name: what the list says } }."""
    if Image is None or not shutil.which("openssl"):
        return {}
    d = work / "unpdf"
    (d / "want").mkdir(parents=True)
    (d / "out").mkdir()
    W, H = 32, 20
    rgb = pattern(W, H)
    grey = rgb.convert("L")
    clear = Image.new("L", (W, H))
    clear.putdata([(x * 8 + y) % 256 for y in range(H) for x in range(W)])
    z = zlib.compress
    strings, stored, page1 = {}, {}, []
    objs = {"strings": strings}

    def pack(values, bits, width=W):
        """Samples of `bits` each, rows filled to a byte."""
        rows = []
        for y in range(0, len(values), width):
            s = "".join(format(v, f"0{bits}b") for v in values[y:y + width])
            s += "0" * (-len(s) % 8)
            rows.append(int(s, 2).to_bytes(len(s) // 8, "big"))
        return b"".join(rows)

    def flat(im):
        return [v for px in im.getdata() for v in (px if isinstance(px, tuple) else (px,))]

    def add(body, data, want=None, says="", w=W, h=H, ext="png", mask=None):
        """An image on the first page. want: a Pillow image, or the file's bytes."""
        num = 20 + len(objs)
        objs[num] = (b"/Type /XObject /Subtype /Image /Width %d /Height %d %s" % (w, h, body), data)
        page1.append(num)
        expect(len(page1), want, says, ext)
        if mask is not None:
            expect(len(page1), mask, None, "png", "-mask")
        return num

    def expect(k, want, says, ext="png", suffix="", page=1):
        name = f"page-{page}-{k}{suffix}.{ext}"
        if says:
            stored[name] = says
        if isinstance(want, bytes):
            (d / "want" / name).write_bytes(want)
        elif want is not None:
            want.convert("RGBA").save(d / "want" / name)

    def part(body, data):
        num = 20 + len(objs)
        objs[num] = (body, data)
        return num

    soft = part(b"/Subtype /Image /Width 32 /Height 20 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode", z(clear.tobytes()))
    see = rgb.copy()
    see.putalpha(clear)
    f8 = b"/BitsPerComponent 8 /Filter /FlateDecode "
    raw = rgb.tobytes()
    paeth = b""  # every kind of PNG filter, a row each in turn
    for y in range(H):
        row, up, kind = raw[y * 96:y * 96 + 96], raw[y * 96 - 96:y * 96] if y else bytes(96), y % 5
        line = bytearray([kind])
        for i, v in enumerate(row):
            a, b, c = row[i - 3] if i > 2 else 0, up[i], up[i - 3] if i > 2 else 0
            p = a + b - c
            best = min((abs(p - a), 0, a), (abs(p - b), 1, b), (abs(p - c), 2, c))[2]
            line.append((v - [0, a, b, (a + b) // 2, best][kind]) & 255)
        paeth += bytes(line)
    add(f8 + b"/ColorSpace /DeviceRGB /DecodeParms << /Predictor 15 /Colors 3 /Columns 32 >>", z(paeth), rgb, "Deflate, RGB, 8-bit")
    add(f8 + b"/ColorSpace /DeviceRGB /SMask %d 0 R" % soft, z(raw), see, "Deflate, RGB, 8-bit, transparency")
    # 4 bits, upside down, and TIFF's predictor.
    four = [v >> 4 for v in flat(grey)]
    diff = [(v - four[i - 1]) & 15 if i % W else v for i, v in enumerate(four)]
    turned = Image.new("L", (W, H))
    turned.putdata([(15 - v) * 17 for v in four])
    add(b"/BitsPerComponent 4 /ColorSpace /DeviceGray /Decode [1 0] /Filter /FlateDecode /DecodeParms << /Predictor 2 /BitsPerComponent 4 /Columns 32 >>",
        z(pack(diff, 4)), turned, "Deflate, grey, 4-bit")
    # A palette of four, as a string, which is encrypted in an encrypted file.
    colours = [(255, 0, 0), (0, 128, 0), (0, 0, 255), (250, 240, 10)]
    strings["pal"] = bytes(v for c in colours for v in c)
    index = [(x // 5 + y // 3) % 4 for y in range(H) for x in range(W)]
    four_colours = Image.new("RGB", (W, H))
    four_colours.putdata([colours[i] for i in index])
    add(b"/BitsPerComponent 2 /ColorSpace [/Indexed /DeviceRGB 3 @pal@] /Filter /LZWDecode", pdf_lzw(pack(index, 2)), four_colours, "LZW, palette, 2-bit")
    jpg = io.BytesIO()
    rgb.save(jpg, "JPEG", quality=90)
    jpg = jpg.getvalue()
    add(b"/BitsPerComponent 8 /ColorSpace /DeviceRGB /Filter [/FlateDecode /DCTDecode] /SMask %d 0 R" % soft, z(jpg), jpg, "JPEG, RGB", ext="jpg", mask=clear)
    # CMYK without a profile: the plain sum.
    cmyk = [(x * 8 % 256, y * 12, (x + y) * 4, (x * y) % 200) for y in range(H) for x in range(W)]
    made = Image.new("RGB", (W, H))
    made.putdata([tuple(round((255 - v) * (255 - px[3]) / 255) for v in px[:3]) for px in cmyk])
    add(f8 + b"/ColorSpace /DeviceCMYK", z(bytes(v for px in cmyk for v in px)), made, "Deflate, CMYK, 8-bit")
    deep = [v * 257 - (v > 0) * 99 for v in raw]
    top = Image.new("RGB", (W, H))
    top.frombytes(bytes(v >> 8 for v in deep))
    add(b"/BitsPerComponent 16 /ColorSpace /DeviceRGB /Filter /FlateDecode", z(struct.pack(f">{len(deep)}H", *deep)), top, "Deflate, RGB, 16-bit")
    keyed = four_colours.convert("RGBA")
    keyed.putdata([(*px[:3], 0 if px[:3] == (0, 0, 255) else 255) for px in keyed.getdata()])
    add(f8 + b"/ColorSpace /DeviceRGB /Mask [0 10 0 10 250 255]", z(four_colours.tobytes()), keyed, "Deflate, RGB, 8-bit")
    # Spot colours: the ways to describe one.
    half = [v / 255 for v in flat(grey)]
    def spot(fn, colour):
        im = Image.new("RGB", (W, H))
        im.putdata([tuple(min(255, max(0, round(c * 255))) for c in colour(t)) for t in half])
        return im
    add(f8 + b"/ColorSpace [/Separation /Orange /DeviceRGB << /FunctionType 2 /Domain [0 1] /C0 [1 1 1] /C1 [1 0.5 0] /N 1 >>]", z(grey.tobytes()),
        spot(2, lambda t: (1, 1 - t / 2, 1 - t)), "Deflate, spot colour, 8-bit")
    code = part(b"/FunctionType 4 /Domain [0 1] /Range [0 1 0 1 0 1]", b"{ dup 0.5 gt { 1 exch sub } { pop 0.25 } ifelse dup 2 mul 0 3 1 roll }")
    add(f8 + b"/ColorSpace [/Separation /Odd /DeviceRGB %d 0 R]" % code, z(grey.tobytes()),
        spot(4, lambda t: (0, 1 - t, 2 - 2 * t) if t > 0.5 else (0, 0.25, 0.5)), "Deflate, spot colour, 8-bit")
    table = part(b"/FunctionType 0 /Domain [0 1 0 1] /Range [0 1 0 1 0 1] /Size [2 2] /BitsPerSample 8", bytes([255, 255, 255, 255, 0, 0, 0, 0, 255, 0, 0, 0]))
    inks = [(x * 8, y * 12) for y in range(H) for x in range(W)]
    mixed = Image.new("RGB", (W, H))
    mixed.putdata([tuple(round(255 * v) for v in ((1 - b), (1 - a) * (1 - b), (1 - a))) for a, b in ((p / 255, q / 255) for p, q in inks)])
    add(f8 + b"/ColorSpace [/DeviceN [/Red /Blue] /DeviceRGB %d 0 R]" % table, z(bytes(v for p in inks for v in p)), mixed, "Deflate, spot colour, 8-bit")
    # Lab's greys.
    lab = bytes(v for x in flat(grey) for v in (x, 128, 128))
    lin = lambda t: t ** 3 if t > 6 / 29 else 3 * (6 / 29) ** 2 * (t - 4 / 29)
    gamma = lambda v: 12.92 * v if v <= 0.0031308 else 1.055 * v ** (1 / 2.4) - 0.055
    light = Image.new("RGB", (W, H))
    light.putdata([(round(255 * gamma(lin((t * 100 + 16) / 116))),) * 3 for t in half])
    add(f8 + b"/ColorSpace [/Lab << /WhitePoint [0.9505 1 1.089] /Range [-128 127 -128 127] >>]", z(lab), light, "Deflate, Lab, 8-bit")
    bits = Image.new("1", (W, H), 1)
    bits.paste(0, (4, 3, 20, 9))
    bits.paste(0, (15, 12, 30, 19))
    t = io.BytesIO()
    bits.save(t, "TIFF", compression="group4")
    with Image.open(t) as tif:
        g4 = t.getvalue()[tif.tag_v2[273][0]:][:tif.tag_v2[279][0]]
        g4_black = tif.tag_v2[262] == 0
    add(b"/BitsPerComponent 1 /ColorSpace /DeviceGray /Filter /CCITTFaxDecode /DecodeParms << /K -1 /Columns 32 /Rows 20%s >>" % (b"" if g4_black else b" /BlackIs1 true"),
        g4, bits, "fax, grey, 1-bit")
    packed = pack([1 if v else 0 for v in bits.getdata()], 1)
    runs = b"".join(bytes([len(packed[i:i + 50]) - 1]) + packed[i:i + 50] for i in range(0, len(packed), 50)) + bytes([254, 0xff, 128])
    add(b"/ImageMask true /Filter [/ASCII85Decode /RunLengthDecode]", base64.a85encode(runs) + b"~>", bits, "run lengths, stencil, 1-bit")
    add(b"/ImageMask true /Decode [1 0] /Filter /ASCIIHexDecode", bytes(255 - v for v in packed).hex().encode() + b">", bits, "uncompressed, stencil, 1-bit")
    shared = part(b"/Segment 1", b"SHARED")
    add(b"/BitsPerComponent 1 /ColorSpace /DeviceGray /Filter /JBIG2Decode /DecodeParms << /JBIG2Globals %d 0 R >>" % shared, b"PAGE",
        bytes.fromhex("974a42320d0a1a0a0100000001") + b"SHAREDPAGE" + bytes.fromhex("0000fffe31000100000000") + bytes.fromhex("0000ffff33000000000000"), "JBIG2, grey", ext="jb2")
    add(b"/BitsPerComponent 8 /ColorSpace /DeviceRGB /Filter /JPXDecode", b"\0\0\0\x0cjP  \r\n\x87\n", b"\0\0\0\x0cjP  \r\n\x87\n", "JPEG 2000, RGB", ext="jp2")
    odd = add(b"/BitsPerComponent 8 /ColorSpace /DeviceRGB /Filter /OddDecode", b"x")
    # Inline, with "EI" in its data: uncompressed, where the size says how long it is, and deflated.
    inline = bytearray(rgb.tobytes())
    inline[300:306] = b"\nEI Q\n"
    inline_rgb = Image.frombytes("RGB", (W, H), bytes(inline))
    contents = b"q 1 0 0 1 0 0 cm\n" + b"".join(b"/Im%d Do\n" % n for n in page1) + b"/Im%d Do (not /Im0 Do) Tj Q\n" % page1[0]
    contents += b"BI /W 32 /H 20 /CS /RGB /BPC 8 ID " + bytes(inline) + b"\nEI Q\n"
    contents += b"q BI /W 32 /H 20 /CS /Pal /BPC 8 /F /Fl ID\r\n" + z(bytes(index)) + b"\nEI\nQ /P1 scn /G1 gs /F1 Do 0 0 9 9 re f\n"
    k = len(page1)
    # In a form that's in a form and draws itself too, in a tiling pattern, in a mask that's drawn, and in an annotation.
    def small(c):
        im = Image.new("RGB", (4, 3), c)
        return im, (b"/Subtype /Image /Width 4 /Height 3 /ColorSpace /DeviceRGB /BitsPerComponent 8", im.tobytes())
    hidden = [small(c) for c in ((1, 2, 3), (9, 8, 7), (70, 80, 90), (200, 100, 50), (5, 5, 5))]
    tile, masked, inner, note, never = (part(*h[1]) for h in hidden)
    form2 = part(b"/Subtype /Form /BBox [0 0 9 9] /Resources << /XObject << /A %d 0 R >> >>" % inner, b"/A Do")
    form1 = 20 + len(objs)
    part(b"/Subtype /Form /BBox [0 0 9 9] /Resources << /XObject << /B %d 0 R /Me %d 0 R >> >> /Filter /FlateDecode" % (form2, form1), z(b"/B Do /Me Do"))
    tiles = part(b"/Type /Pattern /PatternType 1 /Resources << /XObject << /T %d 0 R >> >>" % tile, b"/T Do")
    group = part(b"/Subtype /Form /BBox [0 0 9 9] /Resources << /XObject << /M %d 0 R >> >>" % masked, b"/M Do")
    look = part(b"/Subtype /Form /BBox [0 0 9 9] /Resources << /XObject << /N %d 0 R >> >>" % note, b"/N Do")
    first, second = part(b"", b""), part(b"", b"")  # filled in below
    last = part(b"", b"/Again Do BT (nothing) Tj ET")
    for n, want in enumerate([inline_rgb, four_colours, *(h[0] for h in (hidden[0], hidden[1], hidden[2], hidden[3]))]):
        expect(k + 1 + n, want, None)
    objs[1] = b"/Type /Catalog /Pages 2 0 R"
    objs[2] = b"/Type /Pages /Kids [3 0 R 4 0 R] /Count 2 /MediaBox [0 0 99 99] /Resources << /XObject << /Again %d 0 R /Never %d 0 R >> >>" % (page1[0], never)
    objs[3] = (b"/Type /Page /Parent 2 0 R /Contents [%d 0 R %d 0 R] /Annots [5 0 R] /Resources << /ColorSpace << /Pal [/Indexed /DeviceRGB 3 @pal@] >> "
               b"/Pattern << /P1 %d 0 R >> /ExtGState << /G1 << /SMask << /S /Luminosity /G %d 0 R >> >> >> /XObject << /F1 %d 0 R /Never %d 0 R %s >> >>"
               % (first, second, tiles, group, form1, never, b" ".join(b"/Im%d %d 0 R" % (n, n) for n in page1)))
    objs[4] = b"/Type /Page /Parent 2 0 R /Contents %d 0 R" % last
    objs[5] = b"/Type /Annot /Subtype /Stamp /Rect [0 0 9 9] /AP << /N %d 0 R >>" % look
    # A page's contents can be cut in two, between words.
    cut = contents.index(b"\n", 200) + 1
    objs[first] = (b"", contents[:cut])
    objs[second] = (b"/Filter /FlateDecode", z(contents[cut:]))

    files = []
    def write(name, password="", **how):
        (d / name).write_bytes(hand_pdf(objs, **how))
        files.append([name, password])
    write("plain.pdf")
    write("packed.pdf", form="stream")
    write("lost.pdf", form="lost")
    write("front.pdf", front=b"some mail headers\n")
    for kind in ("rc4-40", "rc4-128", "aes-128", "aes-256"):
        write(f"{kind}.pdf", lock=PdfLock(kind, "", "owner"))
    write("aes-256-packed.pdf", form="stream", lock=PdfLock("aes-256", "", "owner"))
    for kind in ("rc4-40", "rc4-128", "aes-128", "aes-256"):
        write(f"user-{kind}.pdf", "caf\u00e9", lock=PdfLock(kind, "caf\u00e9", "owner"))
        write(f"owner-{kind}.pdf", "owner", lock=PdfLock(kind, "caf\u00e9", "owner"))
    # Deflate that was flushed and never ended, as some signing software writes it, and data with junk after it.
    def unended(body, data):
        if not re.search(rb"/Filter \[?/FlateDecode", body):
            return body, data
        c = zlib.compressobj()
        return body, c.compress(zlib.decompress(data)) + c.flush(zlib.Z_SYNC_FLUSH)
    whole = objs
    for name, change in (("unended.pdf", unended), ("junk.pdf", lambda body, data: (body, data + b"\njunk" if b"/FlateDecode" in body else data))):
        objs = {n: change(*o) if isinstance(o, tuple) else o for n, o in whole.items()}
        write(name)
    objs = whole
    # The images nothing draws, when the page's contents are damaged.
    objs[first] = (b"/Filter /FlateDecode", z(contents[:cut])[:40])
    (d / "damaged.pdf").write_bytes(hand_pdf(objs))
    (d / "empty.pdf").write_bytes(hand_pdf({1: b"/Type /Catalog /Pages 2 0 R", 2: b"/Type /Pages /Kids [3 0 R] /Count 1", 3: b"/Type /Page /Parent 2 0 R"}))
    if shutil.which("pdfimages"):  # poppler's reading of our encryption and structure
        for name, password in files:
            typed = password.encode("utf-8" if "256" in name else "latin-1")  # it takes the bytes as they come
            got = subprocess.run(["pdfimages", "-list", "-upw", typed, "-opw", typed, str(d / name)], capture_output=True, text=True)
            assert got.returncode == 0 and len(got.stdout.splitlines()) > 20, f"pdfimages can't read unpdf/{name}: {got.stderr[:300]}"
    return {"files": files, "stored": stored, "count": len(page1), "odd": f"page-1-{page1.index(odd) + 1}.png"}


def make_pdfpages_fixtures(work: Path):
    """pdfpages/a.pdf: five pages ("a1" to "a5") that take their size, turn and fonts from the page tree, with links, bookmarks, a form
    and a hidden layer. b.pdf: two pages, a form with the same field name, encrypted (password "b"). c.pdf: with another password."""
    d = work / "pdfpages"
    (d / "out").mkdir(parents=True)
    say = lambda s: (b"", b"BT /F1 24 Tf 20 100 Td (%s) Tj ET" % s)
    hidden = b"\n/OC /L1 BDC BT /F1 24 Tf 20 50 Td (hidden) Tj ET EMC"
    font = b"/Type /Font /Subtype /Type1 /BaseFont /%s"
    a = {
        "strings": {"title": b"A (title)\\\r", "one": b"One", "two": b"Two", "sub": b"Sub", "field": b"name", "val": b"Ann", "top": b"top", "kid": b"kid", "sig": b"sig", "layer": b"Layer", "da": b"/F1 12 Tf"},
        1: b"/Type /Catalog /Pages 2 0 R /Outlines 20 0 R /Names << /Dests 25 0 R /EmbeddedFiles << /Names [] >> >> /AcroForm << /Fields [30 0 R 31 0 R 34 0 R] /DA @da@ /SigFlags 3 /DR << /Font << /F1 10 0 R >> >> >>"
           b" /OCProperties << /OCGs [40 0 R 41 0 R] /D << /OFF [40 0 R] /Order [@layer@ [40 0 R] 41 0 R] >> >>",
        2: b"/Type /Pages /Count 5 /Kids [3 0 R 7 0 R] /MediaBox [0 0 200 300] /Resources 9 0 R",
        3: b"/Type /Pages /Parent 2 0 R /Count 3 /Kids [4 0 R 5 0 R 6 0 R] /Rotate 90",
        # Links from page 1: to page 3 by name, to page 5 by an action, and to the web.
        4: b"/Type /Page /Parent 3 0 R /Contents 11 0 R /Annots [26 0 R 27 0 R 28 0 R 30 0 R]",
        5: b"/Type /Page /Parent 3 0 R /Contents 12 0 R /Annots [32 0 R 34 0 R]",
        6: b"/Type /Page /Parent 3 0 R /Contents [13 0 R] /Annots [33 0 R] /StructParents 4",
        7: b"/Type /Pages /Parent 2 0 R /Count 2 /Kids [8 0 R 15 0 R]",
        8: b"/Type /Page /Parent 7 0 R /Contents 14 0 R /Rotate 270 /CropBox [0 0 200 200]",
        15: b"/Type /Page /Parent 7 0 R /Contents 16 0 R /MediaBox [0 0 400 400]",
        9: b"/Font << /F1 10 0 R /F2 17 0 R >> /XObject << /Im1 18 0 R /Im2 19 0 R >> /Properties << /L1 40 0 R >>",
        10: font % b"Helvetica", 17: font % b"Courier",
        18: (b"/Type /XObject /Subtype /Image /Width 1 /Height 1 /BitsPerComponent 8 /ColorSpace /DeviceGray", b"\x40"),
        19: (b"/Type /XObject /Subtype /Image /Width 200 /Height 200 /BitsPerComponent 8 /ColorSpace /DeviceGray", b"IM2!" * 10000),
        11: (b"", say(b"a1")[1] + hidden), 12: say(b"a2"), 13: (b"", say(b"a3")[1] + b" /Im1 Do"), 14: say(b"a4"), 16: (b"", say(b"a5")[1] + b" /Im2 Do"),
        20: b"/Type /Outlines /First 21 0 R /Last 22 0 R /Count 2",
        21: b"/Title @one@ /Parent 20 0 R /Next 22 0 R /Dest [4 0 R /Fit]",
        22: b"/Title @two@ /Parent 20 0 R /Prev 21 0 R /A << /S /GoTo /D [6 0 R /XYZ 0 100 0] >> /First 23 0 R /Last 23 0 R /Count -1",
        23: b"/Title @sub@ /Parent 22 0 R /Dest @top@",
        25: b"/Names [@top@ << /D [15 0 R /FitH 50] >> @kid@ [6 0 R /XYZ 1 2 0]]",
        26: b"/Type /Annot /Subtype /Link /Rect [0 0 50 50] /Dest @kid@",
        27: b"/Type /Annot /Subtype /Link /Rect [50 0 99 50] /A << /S /GoTo /D [15 0 R /Fit] >>",
        28: b"/Type /Annot /Subtype /Link /Rect [0 50 50 99] /A << /S /URI /URI (https://example.com/) >>",
        30: b"/Type /Annot /Subtype /Widget /Rect [0 200 90 220] /FT /Tx /T @field@ /V @val@ /P 4 0 R",
        31: b"/FT /Tx /T @kid@ /Kids [32 0 R 33 0 R]",  # one field, on pages 2 and 3
        32: b"/Type /Annot /Subtype /Widget /Rect [0 200 90 220] /Parent 31 0 R /P 5 0 R",
        33: b"/Type /Annot /Subtype /Widget /Rect [0 200 90 220] /Parent 31 0 R /P 6 0 R",
        34: b"/Type /Annot /Subtype /Widget /Rect [0 0 90 20] /FT /Sig /T @sig@ /V 35 0 R",
        35: b"/Type /Sig /Contents @val@",
        40: b"/Type /OCG /Name @layer@", 41: b"/Type /OCG /Name @one@",
        42: b"/Title @title@",
    }
    data = hand_pdf(a)
    for name, form in (("a.pdf", "table"), ("a-packed.pdf", "stream")):
        data = hand_pdf(a, form=form)
        (d / name).write_bytes(data.replace(b"/Root 1 0 R", b"/Root 1 0 R /Info 42 0 R") if form == "table" else data)
    for name in "bc":
        b = {
            "strings": {"field": b"name", "val": b"Bob", "da": b"/F1 12 Tf"},
            1: b"/Type /Catalog /Pages 2 0 R /AcroForm << /Fields [5 0 R] /DA @da@ /DR << /Font << /F1 6 0 R >> >> >>", 2: b"/Type /Pages /Count 2 /Kids [3 0 R 4 0 R]",
            3: b"/Type /Page /Parent 2 0 R /MediaBox [0 0 200 300] /Resources << /Font << /F1 6 0 R >> >> /Contents 7 0 R /Annots [5 0 R]",
            4: b"/Type /Page /Parent 2 0 R /MediaBox [0 0 200 300] /Resources << /Font << /F1 6 0 R >> >> /Contents 8 0 R",
            5: b"/Type /Annot /Subtype /Widget /Rect [0 200 90 220] /FT /Tx /T @field@ /V @val@ /P 3 0 R",
            6: font % b"Helvetica", 7: say(b"%s1" % name.encode()), 8: say(b"%s2" % name.encode()),
        }
        (d / f"{name}.pdf").write_bytes(hand_pdf(b, lock=PdfLock("rc4-128", name, "owner")))


def pdf_lzw(data: bytes) -> bytes:
    """LZW as PDF has it (widened one code early), for the fixtures."""
    table, bits, width, out = {bytes([i]): i for i in range(256)}, "", 9, []
    def put(c):
        out.append(format(c, f"0{width}b"))
    put(256)
    n, w = 258, b""
    for c in data:
        c = bytes([c])
        if w + c in table:
            w += c
            continue
        put(table[w])
        table[w + c] = n
        n += 1
        if n + 1 > 1 << width and width < 12:
            width += 1
        w = c
        if n == 4094:
            put(table[w])
            put(256)
            table, n, width, w = {bytes([i]): i for i in range(256)}, 258, 9, b""
    if w:
        put(table[w])
        n += 1
        if n + 1 > 1 << width and width < 12:
            width += 1
    put(257)
    s = "".join(out)
    s += "0" * (-len(s) % 8)
    return int(s, 2).to_bytes(len(s) // 8, "big")


def make_pdf_fixtures(d: Path):
    """img/pdf/*: turned-1.jpg to turned-8.jpg (every EXIF orientation of one picture, each with a location and,
    after the image, bytes that aren't part of it), and one image of each kind lib/pdf.js writes differently."""
    d.mkdir()
    rot = Image.new("RGB", (40, 24))
    for i, c in enumerate(QUADS):
        rot.paste(c, (i % 2 * 20, i // 2 * 12, i % 2 * 20 + 20, i // 2 * 12 + 12))
    icc = ImageCms.ImageCmsProfile(ImageCms.createProfile("sRGB")).tobytes()
    for o in range(1, 9):
        exif = Image.Exif()
        exif[0x0112] = o
        exif[0x8825] = {1: "N", 2: (51.0, 30.0, 0.0)}
        rot.save(d / f"turned-{o}.jpg", quality=95, exif=exif, icc_profile=icc, comment=b"a comment", progressive=o % 2 == 0)
        with open(d / f"turned-{o}.jpg", "ab") as f:
            f.write(b"a video clip")
    big = pattern(64, 48)
    big.convert("L").save(d / "1-grey.jpg", quality=95)
    big.convert("CMYK").save(d / "2-cmyk.jpg", quality=95)          # Adobe's marker, inverted
    big.save(d / "3-dense.jpg", quality=95, dpi=(192, 192))
    big.save(d / "4-dense.png", dpi=(192, 96))                      # not square: 32 x 48 at 96
    big.convert("L").save(d / "5-grey.png")
    big.convert("1").save(d / "6-bits.png")
    alpha_pattern(40, 24).save(d / "7-alpha.png")
    noise = Image.new("RGB", (150, 100))
    noise.putdata([tuple(random.Random(i).randbytes(3)) for i in range(15000)])
    noise.save(d / "noise.png")
    fax = Image.new("1", (204, 98), 1)
    fax.paste(0, (10, 10, 100, 40))
    turned = TiffImagePlugin.ImageFileDirectory_v2()
    turned[274] = 6
    fax.save(d / "fax.tif", compression="group4", dpi=(204, 98), tiffinfo=turned)


def make_layered_fixtures(d: Path):
    """img/layers.ora, img/old.ora (no merged image) and img/art.kra: zips of layers with their flattened
    picture as mergedimage.png (lib/image.js layeredParts). The layers are solid colours, so a conversion
    that used one instead of the merged image shows."""
    def png(im):
        buf = io.BytesIO()
        im.save(buf, "PNG")
        return buf.getvalue()

    def layered(path, mime, files):
        with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
            z.writestr(zipfile.ZipInfo("mimetype"), mime, compress_type=zipfile.ZIP_STORED)  # first and stored, as the specs say
            for n, b in files.items():
                z.writestr(n, b)

    solid = lambda c: png(Image.new("RGBA", (40, 24), c))
    # OpenRaster by the spec: a group (nested <stack>) of two layers and one more, one of them hidden.
    stack = ('<?xml version="1.0" encoding="UTF-8"?>\n<image version="0.0.5" w="40" h="24"><stack>'
             '<stack name="Group"><layer name="Ink" src="data/ink.png" x="0" y="0"/>'
             '<layer name="Wash" src="data/wash.png" opacity="0.5" visibility="hidden"/></stack>'
             '<layer name="Paper" src="data/paper.png" composite-op="svg:src-over"/></stack></image>')
    ora = {"stack.xml": stack, "data/ink.png": solid((255, 0, 0, 255)), "data/wash.png": solid((0, 255, 0, 128)),
           "data/paper.png": solid((255, 255, 255, 255)), "Thumbnails/thumbnail.png": solid((0, 0, 255, 255))}
    layered(d / "layers.ora", "image/openraster", {**ora, "mergedimage.png": png(alpha_pattern(40, 24))})
    layered(d / "old.ora", "image/openraster", ora)
    # Krita: maindoc.xml lists layers as <layer> elements; a group layer holds its own <layers>.
    maindoc = ('<?xml version="1.0" encoding="UTF-8"?>\n<DOC><IMAGE width="64" height="48" mime="application/x-kra"><layers>'
               '<layer name="Sketch" nodetype="paintlayer" filename="layer2"/>'
               '<layer name="Group" nodetype="grouplayer" filename="layer3"><layers>'
               '<layer name="Colour" nodetype="paintlayer" filename="layer4"/></layers></layer>'
               '</layers></IMAGE></DOC>')
    layered(d / "art.kra", "application/x-krita", {"maindoc.xml": maindoc, "layers/layer2": b"not a png", "layers/layer4": b"not a png",
                                                    "preview.png": solid((0, 0, 255, 255)), "mergedimage.png": png(pattern(64, 48))})


def packbits(row: bytes) -> bytes:
    """PackBits (PSD / TIFF RLE): runs of 3+ as repeats, the rest as literals."""
    out, i, lit = bytearray(), 0, bytearray()

    def flush():
        for k in range(0, len(lit), 128):
            part = lit[k:k + 128]
            out.append(len(part) - 1)
            out.extend(part)
        lit.clear()
    while i < len(row):
        j = i
        while j < len(row) and j - i < 128 and row[j] == row[i]:
            j += 1
        if j - i >= 3:
            flush()
            out.append(257 - (j - i))
            out.append(row[i])
            i = j
        else:
            lit.append(row[i])
            i += 1
    flush()
    return bytes(out)


def psd_file(w, h, mode, depth, planes, *, psb=False, rle=False, colour=b"", resources=b"", layers=b"", channels=None):
    """A Photoshop file by the spec: `planes` (bytes per channel, rows of the merged image), `layers` the
    layer and mask section's contents."""
    L = ">Q" if psb else ">I"
    head = b"8BPS" + struct.pack(">H6xHIIHH", 2 if psb else 1, channels or len(planes), h, w, depth, mode)
    row = (w + 7) // 8 if depth == 1 else w * depth // 8
    if rle:
        rows = [packbits(pl[y * row:(y + 1) * row]) for pl in planes for y in range(h)]
        data = struct.pack(">H", 1) + b"".join(struct.pack(">I" if psb else ">H", len(r)) for r in rows) + b"".join(rows)
    else:
        data = struct.pack(">H", 0) + b"".join(planes)
    return (head + struct.pack(">I", len(colour)) + colour + struct.pack(">I", len(resources)) + resources
            + struct.pack(L, len(layers)) + layers + data)


def psd_resource(rid: int, data: bytes) -> bytes:
    return b"8BIM" + struct.pack(">H", rid) + b"\0\0" + struct.pack(">I", len(data)) + data + b"\0" * (len(data) & 1)


def psd_version(real: bool) -> bytes:
    """Resource 1057, version info: hasRealMergedData, as Photoshop writes it (0 without "Maximize compatibility")."""
    u = lambda t: struct.pack(">I", len(t)) + t.encode("utf-16-be")
    return psd_resource(1057, struct.pack(">IB", 1, 1 if real else 0) + u("Adobe Photoshop") + u("Adobe Photoshop 2024") + struct.pack(">I", 1))


def psd_layers(kinds, *, psb=False, negative=False, tagged=None):
    """A layer and mask section of empty layers (no channels), one per entry of `kinds`: None for a plain
    layer, or an 'lsct' type (1: group, 3: a group's end marker). `tagged`: put the layer info in an
    Lr16 / Lr32 block after the global mask, as Photoshop does for 16 / 32-bit files."""
    recs = b""
    for k, kind in enumerate(kinds):
        name = f"Layer {k}".encode()
        pname = bytes([len(name)]) + name
        pname += b"\0" * (-len(pname) % 4)
        extra = struct.pack(">II", 0, 0) + pname
        if kind is not None:
            extra += b"8BIM" + b"lsct" + struct.pack(">II", 4, kind)
        recs += struct.pack(">iiiiH", 0, 0, 0, 0, 0) + b"8BIMnorm" + bytes([255, 0, 0, 0]) + struct.pack(">I", len(extra)) + extra
    info = struct.pack(">h", -len(kinds) if negative else len(kinds)) + recs
    info += b"\0" * (len(info) & 1)
    L = ">Q" if psb else ">I"
    if tagged:
        return struct.pack(L, 0) + struct.pack(">I", 0) + b"8BIM" + tagged.encode() + struct.pack(L, len(info)) + info
    return struct.pack(L, len(info)) + info + struct.pack(">I", 0)


def psd_lab(L8, a8, b8):
    """lib/psd.js's Lab (D50) to sRGB, for the expected pixels."""
    def srgb(v):
        c = min(1, max(0, v))
        return round(255 * (12.92 * c if c <= 0.0031308 else 1.055 * c ** (1 / 2.4) - 0.055))
    fy = (L8 * 100 / 255 + 16) / 116
    fx, fz = fy + (a8 - 128) / 500, fy - (b8 - 128) / 200
    f = lambda t: t ** 3 if t > 6 / 29 else 3 * (6 / 29) ** 2 * (t - 4 / 29)
    X, Y, Z = 0.96422 * f(fx), f(fy), 0.82521 * f(fz)
    return (srgb(3.1338561 * X - 1.6168667 * Y - 0.4906146 * Z), srgb(-0.9787684 * X + 1.9161415 * Y + 0.0334540 * Z),
            srgb(0.0719453 * X - 0.2289914 * Y + 1.4052427 * Z))


def psd_expected():
    """name -> (size, RGBA pixels) that each img/psd-*.psd should convert to (built with the same numbers
    as make_psd_fixtures)."""
    w, h = 64, 48
    px = list(pattern(w, h).getdata())
    exp = {"psd-rgb.psd": px, "psb-rgb.psb": px, "psd-flat-layers.psd": px}
    exp = {k: ((w, h), [(*p, 255) for p in v]) for k, v in exp.items()}
    exp["psd-alpha.psd"] = ((40, 24), list(alpha_pattern(40, 24).getdata()))
    exp["psd-grey16.psd"] = ((40, 30), [(v, v, v, 255) for v in (round(((x * 1600 + y * 37) % 65536) / 257) for y in range(30) for x in range(40))])
    exp["psd-index.psd"] = ((w, h), [(0, 0, 0, 0) if (x + y) % 16 == 3 else (((x + y) % 16) * 16, 255 - ((x + y) % 16) * 16, 77, 255)
                                    for y in range(h) for x in range(w)])
    exp["psd-cmyk.psd"] = ((w, h), [(round(r * k / 255), round(g * k / 255), round(b * k / 255), 255)
                                   for (r, g, b), k in zip(px, (200 + (x % 56) for y in range(h) for x in range(w)))])
    exp["psd-bitmap.psd"] = ((30, 20), [(0, 0, 0, 255) if (x * y) % 3 == 0 else (255, 255, 255, 255) for y in range(20) for x in range(30)])
    exp["psd-lab.psd"] = ((w, h), [(*psd_lab(r, g, b), 255) for r, g, b in px])
    def srgb(v):
        return round(255 * (12.92 * v if v <= 0.0031308 else 1.055 * v ** (1 / 2.4) - 0.055))
    exp["psd-float.psd"] = ((32, 16), [(srgb(x / 31), srgb(y / 15), srgb(((x + y) % 8) / 7), 255) for y in range(16) for x in range(32)])
    return exp


def make_psd_fixtures(d: Path):
    """img/psd-*.psd and psb-rgb.psb: Photoshop files built by hand (Pillow reads PSD but can't write it),
    one per colour mode and depth lib/psd.js reads, and the ones it refuses."""
    w, h = 64, 48
    rgb = pattern(w, h)
    planes = [bytes(rgb.getchannel(c).tobytes()) for c in "RGB"]
    meta = psd_version(True) + psd_resource(1039, b"\0" * 128) + psd_resource(1060, b"<x:xmpmeta/>")
    # Two layers and a group (its end marker, the layers, then the group, bottom to top).
    (d / "psd-rgb.psd").write_bytes(psd_file(w, h, 3, 8, planes, resources=meta, layers=psd_layers([3, None, None, 1])))
    (d / "psb-rgb.psb").write_bytes(psd_file(w, h, 3, 8, planes, psb=True, rle=True, layers=psd_layers([None], psb=True)))
    (d / "psd-flat-layers.psd").write_bytes(psd_file(w, h, 3, 8, planes, rle=True))  # no layer section: a flattened file
    # The merged transparency: a negative layer count and a 4th channel; the colours laid over white.
    ap = alpha_pattern(40, 24)
    matted = [tuple(round(c * a / 255 + 255 * (1 - a / 255)) for c in (r, g, b)) + (a,) for r, g, b, a in ap.getdata()]
    (d / "psd-alpha.psd").write_bytes(psd_file(40, 24, 3, 8, [bytes(p[c] for p in matted) for c in range(4)], rle=True,
                                               layers=psd_layers([None, None], negative=True)))
    # 16-bit grey, its layers in an Lr16 block.
    g16 = b"".join(struct.pack(">H", (x * 1600 + y * 37) % 65536) for y in range(30) for x in range(40))
    (d / "psd-grey16.psd").write_bytes(psd_file(40, 30, 1, 16, [g16], layers=psd_layers([None, None], tagged="Lr16")))
    # Indexed: a planar palette, index 3 transparent (resource 1047).
    pal = bytearray(768)
    for k in range(16):
        pal[k], pal[256 + k], pal[512 + k] = k * 16, 255 - k * 16, 77
    idx = bytes((x + y) % 16 for y in range(h) for x in range(w))
    (d / "psd-index.psd").write_bytes(psd_file(w, h, 2, 8, [idx], colour=bytes(pal), resources=psd_resource(1047, struct.pack(">H", 3))))
    # CMYK, stored inverted (255: no ink): the pattern as C, M, Y and a K that varies.
    k = bytes(200 + (x % 56) for y in range(h) for x in range(w))
    (d / "psd-cmyk.psd").write_bytes(psd_file(w, h, 4, 8, planes + [k], rle=True))
    # Bitmap: 1 bit a pixel, 1 is black, rows padded to a byte.
    rows = b""
    for y in range(20):
        bits = [(x * y) % 3 == 0 for x in range(30)] + [False] * 2
        rows += bytes(sum(bit << (7 - i) for i, bit in enumerate(bits[j:j + 8])) for j in range(0, 32, 8))
    (d / "psd-bitmap.psd").write_bytes(psd_file(30, 20, 0, 1, [rows]))
    (d / "psd-lab.psd").write_bytes(psd_file(w, h, 9, 8, planes))
    flt = [b"".join(struct.pack(">f", v) for v in vals) for vals in (
        [x / 31 for y in range(16) for x in range(32)], [y / 15 for y in range(16) for x in range(32)],
        [((x + y) % 8) / 7 for y in range(16) for x in range(32)])]
    (d / "psd-float.psd").write_bytes(psd_file(32, 16, 3, 32, flt, layers=psd_layers([None], tagged="Lr32")))
    # Refused: saved without "Maximize compatibility" (the merged image is white), and multichannel.
    white = [b"\xff" * (w * h)] * 3
    (d / "psd-nocompat.psd").write_bytes(psd_file(w, h, 3, 8, white, resources=psd_version(False), layers=psd_layers([None, None])))
    (d / "psd-multi.psd").write_bytes(psd_file(w, h, 7, 8, planes))


def make_sheet_fixtures(work: Path, d: Path):
    """sheet.zip / sheet.tar.gz for the contact sheet (core/grid.js): many small photos (more than fit in
    view, to check the thumbnails are made lazily), an SVG, a QOI, a broken PNG and a text file."""
    files = {}
    for i in range(150):
        im = Image.new("RGB", (64 + i % 5 * 8, 48), ((i * 37) % 256, (i * 91) % 256, (i * 53) % 256))
        buf = io.BytesIO()
        im.save(buf, "JPEG" if i % 2 else "PNG")
        files[f"photos/p{i:03}.{'jpg' if i % 2 else 'png'}"] = buf.getvalue()
    files["photos/broken.png"] = b"\x89PNG\r\n\x1a\n" + b"\0" * 40
    files["photos/logo.svg"] = b'<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><rect width="40" height="20" fill="#0a0"/></svg>'
    files["photos/icon.qoi"] = (d / "alpha.qoi").read_bytes()
    files["readme.txt"] = b"some photos\n"
    with zipfile.ZipFile(work / "sheet.zip", "w") as z:
        for n, b in files.items():
            z.writestr(n, b)
    # A .tar.gz (read only from the start: one pass makes every thumbnail): the first 10 photos and the rest.
    small = {n: b for i, (n, b) in enumerate(files.items()) if i < 10 or not n.startswith("photos/p")}
    with tarfile.open(work / "sheet.tar.gz", "w:gz") as t:
        for n, b in small.items():
            info = tarfile.TarInfo(n)
            info.size = len(b)
            t.addfile(info, io.BytesIO(b))


def frame_pattern(w: int, h: int, k: int):
    im = Image.new("RGB", (w, h))
    im.putdata([((x * 4 + k * 40) % 256, (y * 5 + k * 20) % 256, (x + y + k * 60) % 256) for y in range(h) for x in range(w)])
    return im


# The animations lib/frames.js reads, and how many frames Pillow should find in each (the "default.png"
# APNG's first image isn't a frame: Pillow lists it first, the browser and lib/frames.js don't).
FRAME_FIXTURES = ["frames.gif", "interlaced.gif", "frames.png", "default.png", "frames.webp", "lossy.webp"]


def write_apng(path: Path, frames: list, ms: int):
    """An APNG of whole RGBA frames, by hand: Pillow joins two frames that are the same into one."""
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))

    w, h = frames[0].size
    out = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 6, 0, 0, 0)) + chunk(b"acTL", struct.pack(">II", len(frames), 0))
    seq = 0
    for k, f in enumerate(frames):
        out += chunk(b"fcTL", struct.pack(">IIIIIHHBB", seq, w, h, 0, 0, ms, 1000, 0, 0))
        seq += 1
        raw = f.tobytes()
        data = zlib.compress(b"".join(b"\0" + raw[y * w * 4:(y + 1) * w * 4] for y in range(h)))
        if k:
            data = struct.pack(">I", seq) + data
            seq += 1
        out += chunk(b"fdAT" if k else b"IDAT", data)
    path.write_bytes(out + chunk(b"IEND", b""))


def make_frame_fixtures(d: Path):
    """img/frames.* and friends: animations whose frames are a pattern with a patch moving over it, one with
    a transparent hole. Pillow writes each frame as the rectangle that changed, so offsets, local palettes,
    every disposal and blend, and alpha all come up; Pillow's own reading (it combines frames) is the reference."""
    base = frame_pattern(64, 48, 0)
    frames = []
    for k in range(5):
        f = base.copy().convert("RGBA")
        f.paste(frame_pattern(20, 16, k + 1).convert("RGBA"), (8 + k * 6, 6 + k * 4))
        if k == 2:
            f.paste((0, 0, 0, 0), (30, 20, 50, 40))
        frames.append(f)
    first, rest = frames[0], frames[1:]
    # GIF: disposal none / background / previous; a 0 delay (browsers play it as 100 ms).
    first.save(d / "frames.gif", save_all=True, append_images=rest, duration=[100, 50, 0, 200, 70], loop=0, disposal=[1, 2, 3, 1, 0])
    # Interlaced, no loop extension (plays once), three frames.
    first.save(d / "interlaced.gif", save_all=True, append_images=rest[:2], duration=120, interlace=True, disposal=2)
    # APNG: every dispose_op and blend_op; and one whose first image is shown only by viewers that don't animate.
    first.save(d / "frames.png", save_all=True, append_images=rest, duration=[100, 50, 30, 200, 70],
               disposal=[0, 1, 2, 0, 1], blend=[0, 1, 0, 1, 0], default_image=False)
    Image.new("RGBA", (64, 48), (255, 0, 255, 255)).save(d / "default.png", save_all=True, append_images=frames[:3], duration=90, default_image=True)
    # Three flat colours, a square that moves, stays, then moves on: one small palette holds every frame.
    flat = []
    for x in (4, 12, 12, 30):
        f = Image.new("RGBA", (64, 48), (0, 0, 128, 255))
        f.paste((255, 200, 0, 255), (x, 10, x + 16, 26))
        f.paste((255, 255, 255, 255), (x + 4, 14, x + 8, 18))
        flat.append(f)
    write_apng(d / "flat.png", flat, 40)
    # WebP: lossless, plays twice; lossy, with alpha in one frame (ALPH + VP8).
    first.save(d / "frames.webp", save_all=True, append_images=rest, duration=[100, 50, 30, 200, 70], lossless=True, loop=2)
    first.save(d / "lossy.webp", save_all=True, append_images=rest, duration=80, quality=80)


def append_tiff_page(path: Path, fields: dict, chunks: list):
    """Add a page (an IFD and its strips) to the end of a little-endian TIFF's IFD chain, by hand:
    for a page Pillow won't write among others (a thumbnail with a name, a compression we don't read)."""
    body = bytearray(path.read_bytes())
    at = struct.unpack_from("<I", body, 4)[0]
    while True:  # the last IFD's "next" pointer
        n = struct.unpack_from("<H", body, at)[0]
        nxt = at + 2 + 12 * n
        if not struct.unpack_from("<I", body, nxt)[0]:
            break
        at = struct.unpack_from("<I", body, nxt)[0]
    if len(body) % 2:
        body += b"\0"
    offs = []
    for c in chunks:
        offs.append(len(body))
        body += c + (b"\0" if len(c) % 2 else b"")
    fields = {t: ((4, offs) if v == "OFFSETS" else (4, [len(c) for c in chunks]) if v == "COUNTS" else (ty, v))
              for t, (ty, v) in fields.items()}
    ifd_at = len(body)
    extra_at = ifd_at + 2 + 12 * len(fields) + 4
    ifd, extra = bytearray(struct.pack("<H", len(fields))), bytearray()
    for tag in sorted(fields):
        typ, vals = fields[tag]
        data = vals if isinstance(vals, bytes) else b"".join(struct.pack({3: "<H", 4: "<I"}[typ], v) for v in vals)
        if len(data) <= 4:
            ifd += struct.pack("<HHI", tag, typ, len(vals)) + data.ljust(4, b"\0")
        else:
            ifd += struct.pack("<HHII", tag, typ, len(vals), extra_at + len(extra))
            extra += data + (b"\0" if len(data) % 2 else b"")
    struct.pack_into("<I", body, nxt, ifd_at)
    path.write_bytes(bytes(body + ifd + bytes(4) + extra))


def ico_file(entries: list, cursor=False) -> bytes:
    """An ICO (or CUR) by hand from (width, height, bits, data) entries; a cursor's hotspot is 5,7."""
    head = struct.pack("<HHH", 0, 2 if cursor else 1, len(entries))
    at, dirs, body = 6 + 16 * len(entries), b"", b""
    for w, h, bits, data in entries:
        dirs += struct.pack("<BBBBHHII", w % 256, h % 256, 0, 0, 5 if cursor else 1, 7 if cursor else bits, len(data), at + len(body))
        body += data
    return head + dirs + body


def ico_entries(path: Path) -> list:
    """The (width, height, bits, data) entries of an ICO or CUR. A BMP entry's bits are from its own header
    (a cursor's directory has its hotspot there)."""
    b = path.read_bytes()
    out = []
    for k in range(struct.unpack_from("<H", b, 4)[0]):
        w, h, _, _, _, bits, size, at = struct.unpack_from("<BBBBHHII", b, 6 + 16 * k)
        data = b[at:at + size]
        if not data.startswith(b"\x89PNG"):
            bits = struct.unpack_from("<H", data, 14)[0]
        out.append((w or 256, h or 256, bits, data))
    return out


# TIFF pages and ICO / CUR images for `frames` (lib/frames.js), with what Pillow says each holds:
# (file, [(size, how Pillow gets that one)]). The browser's PNGs (pages-out/<file>-<n>.png) are checked against them.
PAGE_FIXTURES = ["pages.tiff", "sizes.ico", "mixed.ico", "pointer.cur", "icon.icns", "raw.cr2", "raw.cr3", "cube.dds", "layers.exr"]


def icns_pack(data: bytes) -> bytes:
    """One channel of an old .icns image: 3 to 130 of one byte as (125 + n, byte), others as (n - 1, the n bytes)."""
    out, lit, i = b"", b"", 0
    while i < len(data):
        n = 1
        while n < 130 and i + n < len(data) and data[i + n] == data[i]:
            n += 1
        if n < 3:
            lit += data[i:i + 1]
            i += 1
        if lit and (n >= 3 or len(lit) == 128 or i == len(data)):
            out, lit = out + bytes([len(lit) - 1]) + lit, b""
        if n >= 3:
            out += bytes([125 + n, data[i]])
            i += n
    return out


def icns_images() -> tuple:
    """img/icon.icns: (its chunks, what each image in it should come out as: None for the JPEG 2000 one)."""
    def png(im):
        buf = io.BytesIO()
        im.save(buf, "PNG")
        return buf.getvalue()

    def shape(w, h):  # a flat top (long runs), then a pattern
        im = alpha_pattern(w, h)
        im.paste((200, 30, 60, 255), (0, 0, w, h // 3))
        return im

    chunks, refs = [(b"TOC ", bytes(16)), (b"icnV", struct.pack(">f", 1.0))], []
    # The oldest: 1 bit a pixel (1 is black), then the mask that the palette image of that size uses too.
    bits, mask = Image.new("1", (32, 32)), Image.new("L", (32, 32))
    bits.putdata([255 * ((x // 3 + y // 5) % 2) for y in range(32) for x in range(32)])
    mask.paste(255, (2, 1, 29, 31))
    chunks.append((b"ICN#", bits.tobytes() + mask.convert("1", dither=0).tobytes()))
    ref = bits.convert("L").point(lambda v: 255 - v).convert("RGBA")
    ref.putalpha(mask)
    refs.append(ref)
    # The Mac's 256 colours: white to black in steps of 0x33, blue fastest, then four ramps, and black last.
    steps, ramp = range(255, -1, -51), [v for v in range(0xEE, 0, -0x11) if v % 0x33]
    table = [(r, g, b) for r in steps for g in steps for b in steps][:-1]
    table += [(v, 0, 0) for v in ramp] + [(0, v, 0) for v in ramp] + [(0, 0, v) for v in ramp] + [(v, v, v) for v in ramp] + [(0, 0, 0)]
    idx = bytes(i % 256 for i in range(1024))
    chunks.append((b"icl8", idx))
    ref = Image.new("RGB", (32, 32))
    ref.putdata([table[i] for i in idx])
    ref.putalpha(mask)
    refs.append(ref)
    # The 16 colours, with no mask in the file: opaque.
    sixteen = ["#ffffff", "#fcf305", "#ff6402", "#dd0806", "#f20884", "#4600a5", "#0000d4", "#02abea",
               "#1fb714", "#006411", "#562c05", "#90713a", "#c0c0c0", "#808080", "#404040", "#000000"]
    chunks.append((b"ich4", bytes(((2 * i) % 16) << 4 | (2 * i + 1) % 16 for i in range(48 * 24))))
    ref = Image.new("RGB", (48, 48))
    ref.putdata([ImageColor.getrgb(sixteen[i % 16]) for i in range(48 * 48)])
    refs.append(ref.convert("RGBA"))
    # Packed channels with the alpha in a chunk of its own; the 128 x 128 one starts with four zero bytes.
    for kind, alpha, w in ((b"is32", b"s8mk", 16), (b"it32", b"t8mk", 128)):
        im = shape(w, w)
        r, g, b, a = (c.tobytes() for c in im.split())
        chunks += [(kind, (bytes(4) if w == 128 else b"") + b"".join(map(icns_pack, (r, g, b)))), (alpha, a)]
        refs.append(im)
    im = shape(16, 16)
    r, g, b, a = (c.tobytes() for c in im.split())
    chunks.append((b"ic04", b"ARGB" + b"".join(map(icns_pack, (a, r, g, b)))))
    refs.append(im)
    for kind, w in ((b"ic11", 32), (b"icp6", 64)):
        chunks.append((kind, png(shape(w, w))))
        refs.append(shape(w, w))
    chunks.append((b"ic08", bytes.fromhex("0000000c6a5020200d0a870a") + bytes(52)))
    refs.append(None)
    return chunks, refs


def icns_file(chunks: list) -> bytes:
    body = b"".join(kind + struct.pack(">I", 8 + len(data)) + data for kind, data in chunks)
    return b"icns" + struct.pack(">I", 8 + len(body)) + body


def cr2_jpegs() -> list:
    """img/raw.cr2's preview (as stored: lying on its side) and thumbnail, as JPEG files."""
    out = []
    for w, h, exif in ((64, 48, True), (24, 16, False)):
        buf, e = io.BytesIO(), Image.Exif()
        e[0x0112] = 6  # says so again: turning it for both would be wrong
        pattern(w, h).save(buf, "JPEG", quality=95, subsampling=0, **({"exif": e} if exif else {}))
        out.append(buf.getvalue())
    return out


def cr2_file() -> bytes:
    """img/raw.cr2: a Canon raw as the camera lays it out: a JPEG preview (a strip of "old-style JPEG", turned by the
    Orientation tag), a JPEG thumbnail given by tags 513 and 514 alone, a small 16-bit RGB image, and the sensor's
    data as lossless JPEG (just its headers here)."""
    preview, thumb = cr2_jpegs()
    rgb16 = b"".join(struct.pack("<H", 257 * c) for p in pattern(20, 10).getdata() for c in p)
    sensor = bytes.fromhex("ffd8 ffc3 000e 0e 0030 0020 02 011100 021100 ffda 000a 02 0100 0200 01 00 00") + bytes(40)
    # The header, then "CR", version 2.0 and where the raw IFD is.
    out = bytearray(b"II*\0" + bytes(4) + b"CR\2\0" + bytes(4))
    nxt = 4
    for data, fields in (
            (preview, {256: 64, 257: 48, 259: 6, 273: "AT", 274: 6, 279: "SIZE"}),
            (thumb, {513: "AT", 514: "SIZE"}),
            (rgb16, {256: 20, 257: 10, 258: [16, 16, 16], 259: 1, 262: 2, 273: "AT", 277: 3, 278: 10, 279: "SIZE"}),
            (sensor, {256: 70, 257: 50, 259: 6, 273: "AT", 279: "SIZE"})):
        at = len(out)
        out += data + b"\0" * (len(data) % 2)
        bits_at = len(out)
        out += struct.pack("<3H", 16, 16, 16)
        struct.pack_into("<I", out, nxt, len(out))
        if data is sensor:
            struct.pack_into("<I", out, 12, len(out))
        out += struct.pack("<H", len(fields))
        for tag, v in fields.items():
            if isinstance(v, list):
                out += struct.pack("<HHII", tag, 3, 3, bits_at)
            else:
                out += struct.pack("<HHII", tag, 4, 1, {"AT": at, "SIZE": len(data)}.get(v, v))
        nxt = len(out)
        out += bytes(4)
    return bytes(out)


def cr3_jpegs() -> list:
    """img/raw.cr3's previews, largest first, as stored: lying on their side. The first has EXIF of its own."""
    out = []
    for w, h in ((64, 48), (32, 24), (16, 12)):
        buf, e = io.BytesIO(), Image.Exif()
        e[0x0112] = 6  # says so again: turning it for both would be wrong
        pattern(w, h).save(buf, "JPEG", quality=95, subsampling=0, **({"exif": e} if w == 64 else {}))
        out.append(buf.getvalue())
    return out


def cr3_file() -> bytes:
    """img/raw.cr3: a newer Canon raw, its boxes laid out as an EOS 250D's: in moov, Canon's uuid (EXIF as small TIFFs,
    a thumbnail), a track for the full-size JPEG, one for the raw data and one for the camera's settings; then XMP, the
    middle preview, and mdat with what the tracks point to."""
    box = lambda kind, body: struct.pack(">I4s", 8 + len(body), kind) + body
    uuid = lambda name, body: box(b"uuid", bytes.fromhex(name) + body)
    full, middle, thumb = cr3_jpegs()

    def tiff(*fields):
        return b"II*\0" + struct.pack("<IH", 8, len(fields)) + b"".join(struct.pack("<HHII", *f) for f in fields) + bytes(4)

    def trak(kind, w, h, extra, size, at):
        entry = box(kind, struct.pack(">6xH16xHH", 1, w, h) + bytes(50) + extra)
        stbl = (box(b"stsd", struct.pack(">II", 0, 1) + entry) + box(b"stsz", struct.pack(">4I", 0, 0, 1, size))
                + box(b"free", bytes(4)) + box(b"co64", struct.pack(">IIQ", 0, 1, at)))
        return box(b"trak", box(b"tkhd", bytes(84)) + box(b"mdia", box(b"hdlr", bytes(25)) + box(b"minf", box(b"vmhd", bytes(12)) + box(b"stbl", stbl))))

    def head(at):
        canon = (box(b"CNCV", b"CanonCR3_001/00.09.00/00.00.00") + box(b"CMT1", tiff((256, 3, 1, 64), (257, 3, 1, 48), (274, 3, 1, 6), (315, 2, 1, 0)))
                 + box(b"CMT2", tiff((34855, 3, 1, 100))) + box(b"CMT4", tiff((0, 1, 4, 770), (1, 2, 2, ord("N"))))
                 + box(b"THMB", struct.pack(">IHHIHH", 0, 16, 12, len(thumb), 1, 0) + thumb))
        moov = (uuid("85c0b687820f11e08111f4ce462b6a48", canon) + box(b"mvhd", bytes(100))
                + trak(b"CRAW", 64, 48, box(b"JPEG", bytes(4)), len(full), at) + trak(b"CRAW", 70, 50, box(b"CMP1", bytes(52)), 40, at + len(full))
                + trak(b"CTMD", 0, 0, b"", 20, at + len(full) + 40))
        return (box(b"ftyp", b"crx \0\0\0\1crx isom") + box(b"moov", moov) + uuid("be7acfcb97a942e89c71999491e3afac", b"<?xpacket?>")
                + uuid("eaf42b5e1c984b88b9fbb7dc406e4d16", struct.pack(">II", 0, 1) + box(b"PRVW", struct.pack(">IHHHHI", 0, 1, 32, 24, 1, len(middle)) + middle)))

    # mdat's length is 64-bit, as the camera writes it.
    data = full + bytes(60)
    at = len(head(0)) + 16
    return head(at) + struct.pack(">I4sQ", 1, b"mdat", 16 + len(data)) + data


def exr_squash(raw: bytes, how: int) -> bytes:
    """A block as OpenEXR's RLE (1) or ZIP (2, 3) keeps it: even bytes, odd bytes, then differences. As it is when that isn't smaller."""
    if not how:
        return raw
    mixed = raw[::2] + raw[1::2]
    diff = mixed[:1] + bytes((b - a + 128) & 255 for a, b in zip(mixed, mixed[1:]))
    if how == 1:
        packed, i = b"", 0
        while i < len(diff):
            n = 1
            while n < 128 and i + n < len(diff) and diff[i + n] == diff[i]:
                n += 1
            if n >= 3:
                packed += bytes([n - 1, diff[i]])
            else:
                n = 1
                while n < 127 and i + n < len(diff) and diff[i + n:i + n + 1] * 3 != diff[i + n:i + n + 3]:
                    n += 1
                packed += bytes([256 - n]) + diff[i:i + n]
            i += n
    else:
        packed = zlib.compress(diff)
    return packed if len(packed) < len(raw) else raw


def exr_pxr24(rows: list, raw: bytes) -> bytes:
    """A block as PXR24 keeps it. `rows`: (format, numbers) for each channel's row. Differences, top bytes first; a 32-bit float loses its lowest byte."""
    planes = b""
    for form, values in rows:
        size = struct.calcsize(form)
        whole = [int.from_bytes(struct.pack("<" + form, v), "little") >> (8 if form == "f" else 0) for v in values]
        kept = 3 if form == "f" else size
        steps = [(b - a) % 256 ** kept for a, b in zip([0] + whole, whole)]
        planes += b"".join(bytes(s >> 8 * k & 255 for s in steps) for k in reversed(range(kept)))
    packed = zlib.compress(planes)
    return packed if len(packed) < len(raw) else raw


def exr_b44(planes: list, raw: bytes, flat: bool) -> bytes:
    """A block as B44 (or B44A: `flat`) keeps it. `planes`: (format, perceptually linear, rows of numbers) for each channel.
    Each 4 × 4 of a half channel: its first number, a shift, and 15 rounded 6-bit steps."""
    packed = b""
    for form, linear, rows in planes:
        if form != "e":
            packed += b"".join(struct.pack(f"<{len(r)}{form}", *r) for r in rows)
            continue
        if linear: # kept as e^(v / 8)
            rows = [[math.exp(v / 8) for v in r] for r in rows]
        codes = [struct.unpack(f"<{len(r)}H", struct.pack(f"<{len(r)}e", *r)) for r in rows]
        # In order of size; not a number and infinity are 0.
        codes = [[0x8000 if v & 0x7c00 == 0x7c00 else v ^ 0xffff if v & 0x8000 else v | 0x8000 for v in r] for r in codes]
        for y in range(0, len(codes), 4):
            for x in range(0, len(codes[0]), 4):
                t = [codes[min(y + j, len(codes) - 1)][min(x + i, len(codes[0]) - 1)] for j in range(4) for i in range(4)]
                top, shift = max(t), 0
                while True:
                    half = (1 << shift) >> 1
                    d = [(top - v + half - (1 if shift and not (top - v) >> shift & 1 else 0)) >> shift for v in t] # a tie goes to the even one
                    steps = [d[i] - d[i + 4] + 32 for i in (0, 4, 8)] + [d[4 * j + i] - d[4 * j + i + 1] + 32 for i in range(3) for j in range(4)]
                    if 0 <= min(steps) and max(steps) < 64:
                        break
                    shift += 1
                if flat and set(steps) == {32}:
                    packed += struct.pack(">HB", t[0], 0xfc)
                    continue
                n = shift
                for s in steps:
                    n = n << 6 | s
                packed += struct.pack(">H", t[0] if linear else (top - (d[0] << shift)) & 0xffff) + n.to_bytes(12, "big")
    return packed if len(packed) < len(raw) else raw


def exr_file(parts: list, *, unwritten=()) -> bytes:
    """An .exr by the documented layout. A part: { size: (w, h), channels: { name: (format 'e' / 'f' / 'I', value(x, y)) },
    how (compression), at (the data window's corner), view (the display window: x0, y0, x1, y1), step ({ name: 2 }: every second pixel),
    linear (names of the perceptually linear channels, which only B44 minds),
    tile (w, h), mips (an extra level, of 0x99), down (rows stored bottom first), name, type, attrs: [(name, type, bytes)] }.
    `unwritten`: blocks of the first part whose offset is 0, as in a render that was stopped."""
    many = len(parts) > 1
    attr = lambda name, kind, data: name.encode() + b"\0" + kind.encode() + b"\0" + struct.pack("<I", len(data)) + data
    heads, blocks = b"", []
    for number, p in enumerate(parts):
        (w, h), (x0, y0) = p["size"], p.get("at", (0, 0))
        how, step, tile, names = p.get("how", 0), p.get("step", {}), p.get("tile"), sorted(p["channels"])
        window = (x0, y0, x0 + w - 1, y0 + h - 1)
        chans = b"".join(n.encode() + b"\0" + struct.pack("<4I", "Ief".index(p["channels"][n][0]), n in p.get("linear", ()), step.get(n, 1), step.get(n, 1)) for n in names)

        def block(bx, by, bw, bh):
            rows = [(p["channels"][n][0], [p["channels"][n][1](x, y) for x in range(bx, bx + bw) if x % step.get(n, 1) == 0])
                    for y in range(by, by + bh) for n in names if y % step.get(n, 1) == 0]
            raw = b"".join(struct.pack(f"<{len(values)}{form}", *values) for form, values in rows)
            if how in (6, 7):
                planes = []
                for n in names:
                    form, value = p["channels"][n]
                    lines = [[value(x, y) for x in range(bx, bx + bw) if x % step.get(n, 1) == 0] for y in range(by, by + bh) if y % step.get(n, 1) == 0]
                    if lines and lines[0]:
                        planes.append((form, n in p.get("linear", ()), lines))
                return exr_b44(planes, raw, how == 7)
            return exr_pxr24(rows, raw) if how == 5 else exr_squash(raw, how)

        made = []
        if tile:
            for ty in range(0, h, tile[1]):
                for tx in range(0, w, tile[0]):
                    made.append((struct.pack("<4I", tx // tile[0], ty // tile[1], 0, 0), block(x0 + tx, y0 + ty, min(tile[0], w - tx), min(tile[1], h - ty))))
            if p.get("mips"):
                made.append((struct.pack("<4I", 0, 0, 1, 1), b"\x99" * 40))
        else:
            rows = 32 if how in (4, 6, 7) else 16 if how > 2 else 1
            made = [(struct.pack("<i", y), block(x0, y, w, min(rows, y0 + h - y))) for y in range(y0, y0 + h, rows)]
        blocks.append([(struct.pack("<I", number) if many else b"") + where + struct.pack("<I", len(data)) + data for where, data in made])
        heads += attr("channels", "chlist", chans + b"\0") + attr("compression", "compression", bytes([how]))
        heads += attr("dataWindow", "box2i", struct.pack("<4i", *window)) + attr("displayWindow", "box2i", struct.pack("<4i", *p.get("view", window)))
        heads += attr("lineOrder", "lineOrder", bytes([1 if p.get("down") else 0])) + attr("pixelAspectRatio", "float", struct.pack("<f", 1))
        heads += attr("screenWindowCenter", "v2f", bytes(8)) + attr("screenWindowWidth", "float", struct.pack("<f", 1))
        if tile:
            heads += attr("tiles", "tiledesc", struct.pack("<2IB", *tile, 1 if p.get("mips") else 0))
        if many:
            heads += attr("name", "string", p["name"].encode()) + attr("type", "string", p.get("type", "tiledimage" if tile else "scanlineimage").encode())
            heads += attr("chunkCount", "int", struct.pack("<I", len(made)))
        heads += b"".join(attr(*a) for a in p.get("attrs", [])) + b"\0"
    flags = 2 | (0x1000 if many else 0x200 if parts[0].get("tile") else 0)
    head = struct.pack("<II", 0x01312f76, flags) + heads + (b"\0" if many else b"")
    at, tables, body = len(head) + 8 * sum(map(len, blocks)), b"", b""
    for number, made in enumerate(blocks):
        offsets = [0] * len(made)
        for k in (reversed(range(len(made))) if parts[number].get("down") else range(len(made))):
            offsets[k] = 0 if number == 0 and k in unwritten else at + len(body)
            body += made[k]
        tables += struct.pack(f"<{len(made)}Q", *offsets)
    return head + tables + body


def exr_channels(im, layer="", form="e") -> dict:
    """An RGBA image's channels for exr_file: linear light, the colours multiplied by the alpha."""
    px = im.convert("RGBA").load()
    light = [v / 255 / 12.92 if v <= 10 else ((v / 255 + 0.055) / 1.055) ** 2.4 for v in range(256)]
    colour = lambda c: lambda x, y: light[px[x, y][c]] * px[x, y][3] / 255
    return {**{layer + n: (form, colour(c)) for c, n in enumerate("RGB")}, layer + "A": (form, lambda x, y: px[x, y][3] / 255)}


def layered_exr() -> bytes:
    """img/layers.exr: two parts. The picture isn't the first thing in it; the last layer is in a compression that isn't read."""
    w, h = 40, 30
    diffuse = {n: c for n, c in exr_channels(pattern(w, h), "diffuse.").items() if n != "diffuse.A"}
    return exr_file([
        {"name": "main", "size": (w, h), "how": 3, "channels": {**diffuse, **exr_channels(alpha_pattern(w, h)), "Z": ("f", lambda x, y: x / 39)}},
        {"name": "extra", "size": (20, 10), "how": 10, "channels": {"Y": ("e", lambda x, y: 0)}}])


def piz_files() -> dict:
    """What's in test/exr/*.exr: { name: (parts for exr_file, how its first image is stored, its pixel at (x, y)) }.
    exr_file can't write PIZ: OpenEXR's own library did (test/exr/README.md)."""
    im = alpha_pattern(37, 35)
    px = im.load()
    grey = lambda v: (linear_srgb(v),) * 3 + (255,)
    # Enough different values (over 16384 in a block) for the wavelet that wraps round at 16 bits.
    wide = lambda x, y: struct.unpack("<f", struct.pack("<I", 0x3e000000 + (y * 700 + x) * 977))[0]
    luma, red, blue = (lambda x, y: x / 128), (lambda x, y: (x // 2) / 64 - 0.5), (lambda x, y: (y // 2) / 64 - 0.25)
    def chroma(x, y):
        x, y = x + 4, y + 2
        v = luma(x, y)
        r, b = (red(x, y) + 1) * v, (blue(x, y) + 1) * v
        return linear_srgb(r), linear_srgb((v - 0.2126 * r - 0.0722 * b) / 0.7152), linear_srgb(b), 255
    return {
        "piz": ([{"size": (37, 35), "channels": exr_channels(im)}], "RGBA float, 16-bit, PIZ", lambda x, y: px[x, y] if px[x, y][3] else (0, 0, 0, 0)),
        "piz-tiles": ([{"size": (90, 70), "tile": (64, 40), "channels": {"R": ("f", lambda x, y: x / 128), "G": ("e", lambda x, y: y / 128), "B": ("f", lambda x, y: 0.25)}}],
            "RGB float, 32-bit, PIZ", lambda x, y: (linear_srgb(x / 128), linear_srgb(y / 128), linear_srgb(0.25), 255)),
        "piz-chroma": ([{"size": (96, 72), "at": (4, 2), "step": {"RY": 2, "BY": 2}, "channels": {"Y": ("e", luma), "RY": ("e", red), "BY": ("e", blue)}}],
            "luma and chroma float, 16-bit, PIZ", chroma),
        "piz-wide": ([{"size": (700, 33), "channels": {"Y": ("f", wide)}}], "grey float, 32-bit, PIZ", lambda x, y: grey(wide(x, y))),
        # Whole numbers, and a part of nothing but 0.
        "piz-parts": ([{"name": "ids", "size": (40, 34), "channels": {"id": ("I", lambda x, y: x // 8)}},
                       {"name": "blank", "size": (40, 34), "channels": {c: ("e", lambda x, y: 0) for c in "RGB"}}], "RGB float, 16-bit, PIZ", lambda x, y: (0, 0, 0, 255)),
    }


def dwa_files() -> dict:
    """What's in test/exr/dwa*.exr, as piz_files. Smooth, since DWA is lossy, and alpha and Z are exact."""
    red, green, blue = (lambda x, y: 0.2 + x / 200), (lambda x, y: 0.2 + y / 200), (lambda x, y: 0.7 - (x + y) / 400)
    rgb = lambda x, y: tuple(linear_srgb(c(x, y)) for c in (red, green, blue))
    luma, ry, by = (lambda x, y: 0.3 + x / 300), (lambda x, y: 0.2 + (x // 2) / 300), (lambda x, y: -0.2 - (y // 2) / 300)
    def chroma(x, y):
        x, y = x + 4, y + 2
        v = luma(x, y)
        r, b = (ry(x, y) + 1) * v, (by(x, y) + 1) * v
        return linear_srgb(r), linear_srgb((v - 0.2126 * r - 0.0722 * b) / 0.7152), linear_srgb(b), 255
    half = {"R": ("e", red), "G": ("e", green), "B": ("e", blue)}
    return {
        "dwaa": ([{"size": (75, 70), "channels": {**half, "Z": ("f", lambda x, y: x / 75)}}], "RGB float, 16-bit, DWAA", lambda x, y: rgb(x, y) + (255,)),
        # Tiles use Deflate where rows use Huffman. 32-bit colours, and whole numbers.
        "dwaa-tiles": ([{"size": (75, 70), "tile": (40, 36), "channels": {**{n: ("f", v) for n, (_, v) in half.items()}, "A": ("f", lambda x, y: 1), "id": ("I", lambda x, y: x // 8)}}],
            "RGBA float, 32-bit, DWAA", lambda x, y: rgb(x, y) + (255,)),
        "dwab": ([{"size": (40, 300), "channels": {"Y": ("e", luma), "A": ("e", lambda x, y: 1 if y < 290 else 0)}}], "grey and alpha float, 16-bit, DWAB",
            lambda x, y: (linear_srgb(luma(x, y)),) * 3 + (255,) if y < 290 else (0, 0, 0, 0)),
        "dwab-chroma": ([{"size": (72, 64), "at": (4, 2), "step": {"RY": 2, "BY": 2}, "channels": {"Y": ("e", luma), "RY": ("e", ry), "BY": ("e", by)}}],
            "luma and chroma float, 16-bit, DWAB", chroma),
    }


def old_dwa(b: bytes) -> bytes:
    """A DWA file (one part, in rows) as OpenEXR before 2.2 wrote it: version 1 blocks, without the rules for their channels."""
    first = 8
    while b[first]: # a name, a type and a size for each thing in the header
        size = b.index(b"\0", b.index(b"\0", first) + 1) + 1
        first = size + 4 + struct.unpack_from("<I", b, size)[0]
    first += 1
    at = struct.unpack_from("<Q", b, first)[0]
    blocks = []
    for (k,) in struct.iter_unpack("<Q", b[first:at]):
        y, size = struct.unpack_from("<iI", b, k)
        data = b[k + 8:k + 8 + size]
        data = struct.pack("<Q", 1) + data[8:88] + data[88 + struct.unpack_from("<H", data, 88)[0]:]
        blocks.append(struct.pack("<iI", y, len(data)) + data)
    return b[:first] + struct.pack(f"<{len(blocks)}Q", *itertools.accumulate(map(len, blocks[:-1]), initial=at)) + b"".join(blocks)


def make_exr_fixtures(d: Path):
    """img/exr/<name>.exr, what each should come out as (<name>.rgba) and list.json, for lib/exr.js."""
    d.mkdir()
    listed = []
    grey = lambda v: (linear_srgb(v),) * 3 + (255,)

    def add(name, stored, want, *parts, size=None, note="", **more):
        (d / f"{name}.exr").write_bytes(exr_file(list(parts), **more))
        w, h = size or parts[0]["size"]
        (d / f"{name}.rgba").write_bytes(bytes(v for y in range(h) for x in range(w) for v in want(x, y)))
        listed.append({"name": name, "stored": stored, "width": w, "height": h, "note": note})

    im = alpha_pattern(37, 35)
    px = im.load()
    # A clear pixel has no colour left once it's multiplied by its alpha.
    rgba = lambda x, y: px[x, y] if px[x, y][3] else (0, 0, 0, 0)
    for how, label in [(0, "uncompressed"), (1, "RLE"), (2, "ZIP (single rows)"), (3, "ZIP"), (5, "PXR24")]:
        add(f"half{how}", f"RGBA float, 16-bit, {label}", rgba, {"size": (37, 35), "how": how, "channels": exr_channels(im, form="e")})
        add(f"float{how}", f"RGBA float, 32-bit, {label}", rgba, {"size": (37, 35), "how": how, "channels": exr_channels(im, form="f")})
    add("down", "RGBA float, 16-bit, ZIP", rgba, {"size": (37, 35), "how": 3, "down": True, "channels": exr_channels(im)})
    add("tiles", "RGBA float, 16-bit, ZIP", rgba, {"size": (37, 35), "how": 3, "tile": (16, 10), "mips": True, "channels": exr_channels(im)})
    add("tiles0", "RGBA float, 32-bit, uncompressed", rgba, {"size": (37, 35), "tile": (64, 64), "channels": exr_channels(im, form="f")})

    # Numbers no picture should have: not a number, infinite, below 0, above 1, and the smallest there are.
    odd = [float("nan"), float("inf"), float("-inf"), -2.0, 7.5, 2.0 ** -24, 0.0031308, 1.0]
    add("odd", "grey float, 16-bit, uncompressed", lambda x, y: (0, 0, 0, 255) if x == 0 else grey(odd[x]), {"size": (8, 1), "channels": {"Y": ("e", lambda x, y: odd[x])}})
    add("uint", "one channel whole numbers, 32-bit, RLE", lambda x, y: grey(x), {"size": (5, 3), "how": 1, "channels": {"id": ("I", lambda x, y: x)}})
    add("mixed", "RGB float, 32-bit, ZIP", lambda x, y: (linear_srgb(x / 20), linear_srgb(0.5), linear_srgb(y / 20), 255),
        {"size": (21, 20), "how": 3, "channels": {"R": ("f", lambda x, y: x / 20), "G": ("e", lambda x, y: 0.5), "B": ("e", lambda x, y: y / 20), "AA": ("I", lambda x, y: 9)}})
    add("pxr24-tiles", "RGB float, 32-bit, PXR24", lambda x, y: (linear_srgb(x / 40), linear_srgb(0.5), linear_srgb(y / 30), 255),
        {"size": (40, 30), "how": 5, "tile": (16, 12), "channels": {"R": ("f", lambda x, y: x / 40), "G": ("e", lambda x, y: 0.5), "B": ("f", lambda x, y: y / 30), "AA": ("I", lambda x, y: x * 99999)}})
    add("pxr24-uint", "one channel whole numbers, 32-bit, PXR24", lambda x, y: grey(x % 2), {"size": (40, 20), "how": 5, "channels": {"id": ("I", lambda x, y: x % 2)}})
    # All one colour: a 32-bit float block shrinks by a third more than Deflate alone can, and isn't taken for a damaged one.
    add("pxr24-flat", "grey float, 32-bit, PXR24", lambda x, y: (0, 0, 0, 255), {"size": (4000, 16), "how": 5, "channels": {"Y": ("f", lambda x, y: 0)}})
    # B44 loses a little wherever neighbours differ much, so these are smooth, and not too near 0. 37 × 35 isn't a whole number of 4 × 4s.
    soft = {"R": ("e", lambda x, y: 0.25 + x / 64), "G": ("e", lambda x, y: 0.25 + y / 64), "B": ("e", lambda x, y: 0.5)}
    softer = lambda x, y: (linear_srgb(0.25 + x / 64), linear_srgb(0.25 + y / 64), linear_srgb(0.5), 255)
    for how, label in [(6, "B44"), (7, "B44A")]:
        add(f"half{how}", f"RGB float, 16-bit, {label}", softer, {"size": (37, 35), "how": how, "channels": soft})
        # The other number types are stored as they are, and a linear channel as a logarithm.
        add(f"b44-tiles{how}", f"RGB float, 32-bit, {label}", softer, {"size": (37, 35), "how": how, "tile": (16, 10), "linear": ["G", "R"],
            "channels": {**soft, "B": ("f", lambda x, y: 0.5), "AA": ("I", lambda x, y: x * 99999)}})
    add("b44-dark", "RGB float, 16-bit, B44", lambda x, y: (0, 255 * (y < 4), 0, 255), {"size": (8, 8), "how": 6, "linear": ["R"],
        "channels": {"R": ("e", lambda x, y: -3 - x / 8), "G": ("e", lambda x, y: 9 if y < 4 else -9), "B": ("e", lambda x, y: float("inf"))}})
    add("normal", "XYZ float, 16-bit, ZIP (single rows)", lambda x, y: (linear_srgb(x / 9 - 0.5), 255, linear_srgb(y / 9), 255),
        {"size": (10, 10), "how": 2, "channels": {"N.X": ("e", lambda x, y: x / 9 - 0.5), "N.Y": ("e", lambda x, y: 1), "N.Z": ("e", lambda x, y: y / 9)}})

    # Brightness for every pixel, colour for every second one each way, from a corner that isn't 0,0.
    luma, red, blue = (lambda x, y: (x - 4) / 24), (lambda x, y: (x // 2 - 2) / 12 - 0.5), (lambda x, y: (y // 2 - 1) / 20 - 0.3)
    def chroma(x, y):
        x, y = x + 4, y + 2
        v = luma(x, y)
        r, b = (red(x, y) + 1) * v, (blue(x, y) + 1) * v
        return linear_srgb(r), linear_srgb((v - 0.2126 * r - 0.0722 * b) / 0.7152), linear_srgb(b), 255
    for how, label in [(0, "uncompressed"), (3, "ZIP"), (5, "PXR24"), (6, "B44")]:
        if how == 6:
            luma, red, blue = (lambda x, y: 0.25 + x / 64), (lambda x, y: 0.25 + (x // 2) / 64), (lambda x, y: -0.25 - (y // 2) / 64)
        add(f"chroma{how}", f"luma and chroma float, 16-bit, {label}", chroma, {"size": (24, 20), "at": (4, 2), "how": how, "step": {"RY": 2, "BY": 2},
            "channels": {"Y": ("e", luma), "RY": ("e", red), "BY": ("e", blue)}})

    # The stored area and the frame: smaller than it (the rest is clear, or black with no alpha), and partly outside it.
    ramp = {"R": ("e", lambda x, y: (x % 10) / 10), "G": ("e", lambda x, y: (y % 10) / 10), "B": ("e", lambda x, y: 0.25)}
    shown = lambda x, y: (linear_srgb((x % 10) / 10), linear_srgb((y % 10) / 10), linear_srgb(0.25), 255)
    add("inside", "RGB float, 16-bit, ZIP", lambda x, y: shown(x - 10, y - 20) if 5 <= x < 17 and 4 <= y < 22 else (0, 0, 0, 255),
        {"size": (12, 18), "at": (-5, -16), "view": (-10, -20, 14, 9), "how": 3, "channels": ramp}, size=(25, 30), note="stored area 12 × 18 at 5,4")
    add("inside-alpha", "RGBA float, 16-bit, uncompressed", lambda x, y: shown(x, y) if x >= 6 else (0, 0, 0, 0),
        {"size": (4, 10), "at": (6, 0), "view": (0, 0, 9, 9), "channels": {**ramp, "A": ("e", lambda x, y: 1)}}, size=(10, 10), note="stored area 4 × 10 at 6,0")
    for name, tile in [("overscan", None), ("overscan-tiles", (7, 5))]:
        add(name, "RGB float, 16-bit, ZIP", lambda x, y: shown(x + 3, y + 3),
            {"size": (40, 40), "at": (-5, -5), "view": (3, 3, 22, 20), "how": 3, "tile": tile, "channels": ramp}, size=(20, 18), note="stored area 40 × 40 at -8,-8")
    # A render that was stopped: rows 16 to 31 were never written.
    add("stopped", "RGB float, 16-bit, ZIP", lambda x, y: (0, 0, 0, 255) if 16 <= y < 32 else shown(x, y), {"size": (10, 40), "how": 3, "channels": ramp}, unwritten=[1], note="cut off")
    made = {**piz_files(), **dwa_files()}
    for name, (parts, stored, want) in made.items():
        add(name, stored, want, *parts)
        shutil.copy(ROOT / "test" / "exr" / f"{name}.exr", d)
    parts, stored, want = made["dwaa"]
    add("dwaa-old", stored, want, *parts)
    (d / "dwaa-old.exr").write_bytes(old_dwa((d / "dwaa.exr").read_bytes()))
    (d / "list.json").write_text(json.dumps(listed))

    # Names: what Blender calls its layers, one named twice, and one that isn't a file name.
    flat = {"size": (4, 2), "channels": {f"View.{layer}.{c}": ("e", lambda x, y: 0.5) for layer in ("AO", "Combined") for c in "RGB"}}
    flat["channels"].update({"View.Depth.Z": ("f", lambda x, y: 1), "a/b:c.V": ("e", lambda x, y: 1), "a/b:c.U": ("e", lambda x, y: 1)})
    own = struct.pack("<8f", 0.7347, 0.2653, 0, 1, 0.0001, -0.077, 0.32168, 0.33767) # ACES AP0
    text = [("owner", "string", b"me"), ("latitude", "float", struct.pack("<f", 1)), ("longitude", "float", struct.pack("<f", 1)), ("chromaticities", "chromaticities", own)]
    (d / "named.exr").write_bytes(exr_file([{**flat, "attrs": text}]))
    eyes = [{"name": n, "size": (4, 2), "channels": {c: ("e", lambda x, y, v=v: v) for c in "RGB"}} for n, v in [("left", 0.0), ("right", 1.0)]]
    (d / "eyes.exr").write_bytes(exr_file(eyes + [{"name": "points", "type": "deepscanline", "size": (4, 2), "channels": {"Z": ("f", lambda x, y: 1)}}]))


def dds_file(w: int, h: int, body: bytes, *, dxgi=None, four=b"", masks=None, bits=32, flags=None, mips=1, depth=0,
             caps2=0, dimension=3, misc=0, layers=1, alpha_mode=0) -> bytes:
    """A .dds by the documented layout: `dxgi` for a DX10 header, else `four` letters or `masks` (R, G, B, A)."""
    if dxgi is not None:
        four = b"DX10"
    pf = 4 if four else flags if flags is not None else 0x40 | (1 if masks[3] else 0)
    head = struct.pack("<4s7I44x", b"DDS ", 124, 0x1007 | (0x20000 if mips > 1 else 0) | (0x800000 if depth else 0), h, w, 0, depth, mips)
    head += struct.pack("<2I4s5I", 32, pf, four or bytes(4), 0 if four else bits, *(masks or [0] * 4)) + struct.pack("<5I", 0x1000, caps2, 0, 0, 0)
    assert len(head) == 128
    return head + (struct.pack("<5I", dxgi, dimension, misc, layers, alpha_mode) if dxgi is not None else b"") + body


def dds_blocks(kind: str) -> bytes:
    """Random blocks for a BC format, an equal share of each layout (BC6H, BC7). 40 × 30 pixels, or 56 × 8 for BC6H."""
    rnd = random.Random(f"dds {kind}")
    n, size = (28, 16) if kind.startswith("bc6") else (80, 8 if kind in ("bc1", "bc4") else 16)
    out = [bytearray(rnd.randbytes(size)) for _ in range(n)]
    for i, b in enumerate(out):
        if kind == "bc7":
            b[0] = (b[0] & ~((2 << i % 8) - 1) & 255) | 1 << i % 8
        elif kind.startswith("bc6"):
            mode = [0, 1, 2, 6, 10, 14, 18, 22, 26, 30, 3, 7, 11, 15][i % 14]
            b[0] = (b[0] & ~(3 if mode < 2 else 31)) | mode
    return b"".join(out)


def linear_srgb(v: float) -> int:
    """Linear light, clipped to 0-1, as an sRGB byte."""
    v = min(1.0, max(0.0, v))
    return round(255 * (12.92 * v if v <= 0.0031308 else 1.055 * v ** (1 / 2.4) - 0.055))


def cube_faces() -> list:
    return [Image.eval(alpha_pattern(16, 16).rotate(90 * (k % 4)), lambda v, k=k: (v + 20 * k) % 256) for k in range(6)]


def make_dds_fixtures(d: Path):
    """img/dds/<name>.dds, what each should come out as (<name>.rgba, or a hash) and list.json, for lib/dds.js.
    Pillow reads BC1-5 and BC7. It gets BC6H and signed BC5 wrong in places, so for those the hash is of
    lib/dds.js's own pixels, taken once a graphics driver (WebGL) had agreed with it on 65536 random blocks of each.
    The rest are worked out here."""
    d.mkdir()
    listed = []

    def add(name, data, want, stored, off=0):
        (d / f"{name}.dds").write_bytes(data)
        if isinstance(want, bytes):
            (d / f"{name}.rgba").write_bytes(want)
        listed.append({"name": name, "stored": stored, "off": off, "hash": want if isinstance(want, str) else None})

    for kind, number, label in [("bc1", 71, "BC1"), ("bc2", 74, "BC2"), ("bc3", 77, "BC3"), ("bc4", 80, "BC4"), ("bc5", 83, "BC5"), ("bc7", 98, "BC7")]:
        data = dds_file(40, 30, dds_blocks(kind), dxgi=number)
        # The cards may round the colours in between either way.
        add(kind, data, Image.open(io.BytesIO(data)).convert("RGBA").tobytes(), label, 0 if kind == "bc7" else 1)
    old = dds_file(40, 30, dds_blocks("bc3"), four=b"DXT5")
    add("dxt5", old, Image.open(io.BytesIO(old)).convert("RGBA").tobytes(), "BC3 (DXT5)", 1)
    add("bc6", dds_file(56, 8, dds_blocks("bc6"), dxgi=95), "1bbc56d6dc8324b2", "BC6H")
    add("bc6s", dds_file(56, 8, dds_blocks("bc6s"), dxgi=96), "4ce7f6ba8df8d974", "BC6H")
    add("bc5s", dds_file(40, 30, dds_blocks("bc5s"), four=b"BC5S"), "33d35ea6fb735ccb", "BC5")

    im = alpha_pattern(20, 10)
    px = list(im.getdata())
    solid = [(r, g, b, 255) for r, g, b, _ in px]
    flat = lambda rows: bytes(v for p in rows for v in p)
    wide = lambda v, n: round(v * 255 / ((1 << n) - 1))
    each = lambda fmt, rows: b"".join(struct.pack(fmt, *(r if isinstance(r, tuple) else (r,))) for r in rows)
    add("bgra", dds_file(20, 10, each("4B", [(b, g, r, a) for r, g, b, a in px]), masks=[0xff0000, 0xff00, 0xff, 0xff000000]), flat(px), "RGBA, 8-bit")
    add("rgb24", dds_file(20, 10, each("3B", [(b, g, r) for r, g, b, _ in px]), masks=[0xff0000, 0xff00, 0xff, 0], bits=24), flat(solid), "RGB, 8-bit")
    add("rgb565", dds_file(20, 10, each("<H", [r >> 3 << 11 | g >> 2 << 5 | b >> 3 for r, g, b, _ in px]), masks=[0xf800, 0x7e0, 0x1f, 0], bits=16),
        flat((wide(r >> 3, 5), wide(g >> 2, 6), wide(b >> 3, 5), 255) for r, g, b, _ in px), "RGB, 6-bit")
    add("grey", dds_file(20, 10, bytes(p[1] for p in px), masks=[0xff, 0, 0, 0], bits=8, flags=0x20000), flat((g, g, g, 255) for _, g, _, _ in px), "grey, 8-bit")
    add("palette", dds_file(20, 10, flat((v, 255 - v, 7, 0) for v in range(256)) + bytes(range(200)), masks=[0] * 4, bits=8, flags=0x20),
        flat((v, 255 - v, 7, 255) for v in range(200)), "palette, 8-bit")
    signed = [((x * 13) % 256 - 128, (x * 7) % 256 - 128) for x in range(200)]
    half_way = lambda v: int((max(-1, v / 127) + 1) / 2 * 255 + 0.5)
    add("bump", dds_file(20, 10, each("2b", signed), masks=[0xff, 0xff00, 0, 0], bits=16, flags=0x80000), flat((half_way(u), half_way(v), 128, 255) for u, v in signed), "two channels, 8-bit")
    rows = [(r << 2 | r >> 6, g << 2 | g >> 6, b << 2 | b >> 6, a >> 6) for r, g, b, a in px]
    add("rgb10", dds_file(20, 10, each("<I", [r | g << 10 | b << 20 | a << 30 for r, g, b, a in rows]), dxgi=24),
        flat((wide(r, 10), wide(g, 10), wide(b, 10), wide(a, 2)) for r, g, b, a in rows), "RGBA, 10-bit")
    add("opaque", dds_file(20, 10, flat(px), dxgi=28, alpha_mode=3), flat(solid), "RGBA, 8-bit")
    pre = [(r * a // 255, g * a // 255, b * a // 255, a) for r, g, b, a in px]
    add("premultiplied", dds_file(20, 10, flat(pre), dxgi=28, alpha_mode=2),
        flat((*(int(v * 255 / p[3] + 0.5) if p[3] else v for v in p[:3]), p[3]) for p in pre), "RGBA, 8-bit")
    light = [(k / 150 - 0.1, (k % 20) / 16, 2.0 ** (k % 12 - 11), k / 199) for k in range(200)]
    lit = lambda rows: flat((linear_srgb(r), linear_srgb(g), linear_srgb(b), 255) for r, g, b in rows)
    add("f32", dds_file(20, 10, each("<4f", light), four=struct.pack("<I", 116)), flat((*map(linear_srgb, p[:3]), round(p[3] * 255)) for p in light), "RGBA float, 32-bit", 1)
    halves = each("<3e", [p[:3] for p in light])
    add("f16", dds_file(20, 10, b"".join(halves[6 * k:6 * k + 6] + struct.pack("<e", 1) for k in range(200)), dxgi=10),
        lit(struct.iter_unpack("<3e", halves)), "RGBA float, 16-bit")
    add("u16", dds_file(20, 10, each("<H", [k * 329 for k in range(200)]), dxgi=56), flat((*[round(k * 329 / 257)] * 3, 255) for k in range(200)), "one channel, 16-bit")
    # Three floats in 32 bits: 6-bit (blue: 5) fractions with an exponent each, or 9 bits each with one between them.
    small = [((k % 16) << 6 | k % 64, (k % 15) << 6 | k * 5 % 64, (k % 14) << 5 | k * 3 % 32) for k in range(200)]
    real = lambda v, m: (1 + (v % m) / m) * 2.0 ** (v // m - 15) if v // m else v / m * 2.0 ** -14
    add("r11g11b10", dds_file(20, 10, each("<I", [r | g << 11 | b << 22 for r, g, b in small]), dxgi=26), lit((real(r, 64), real(g, 64), real(b, 32)) for r, g, b in small), "RGB float, 11-bit")
    shared = [(k * 2, 511 - k * 2, k, 8 + k % 9) for k in range(200)]
    add("rgb9e5", dds_file(20, 10, each("<I", [r | g << 9 | b << 18 | e << 27 for r, g, b, e in shared]), dxgi=67),
        lit((r * 2.0 ** (e - 24), g * 2.0 ** (e - 24), b * 2.0 ** (e - 24)) for r, g, b, e in shared), "RGB, shared exponent, 9-bit")

    # Several images in one file; their smaller copies are filled with 0x99, which must not turn up.
    copies = lambda size, n=1: b"\x99" * (n * size)
    layer = lambda v: struct.pack("<2HI", v, v, 0)
    add("array", dds_file(8, 8, b"".join(layer(v) * 4 + copies(8) for v in (0xf800, 0x7e0, 0x1f)), dxgi=71, layers=3, mips=2), bytes((255, 0, 0, 255)) * 64, "BC1", 0)
    add("volume", dds_file(4, 4, b"".join(bytes((v,)) * 16 for v in (10, 20, 30)) + copies(4), dxgi=61, dimension=4, depth=3, mips=2), bytes((10, 10, 10, 255)) * 16, "one channel, 8-bit")
    (d / "list.json").write_text(json.dumps(listed))


def cube_file() -> bytes:
    """img/cube.dds: a cube map, each face with a smaller copy, in blue-first order."""
    swap = lambda im: Image.merge("RGBA", [im.getchannel(c) for c in "BGRA"]).tobytes()
    return dds_file(16, 16, b"".join(swap(f) + bytes(8 * 8 * 4) for f in cube_faces()), masks=[0xff0000, 0xff00, 0xff, 0xff000000], mips=2, caps2=0xfe00)


def make_page_fixtures(d: Path):
    """img/pages.tiff: pages of different sizes, kinds and compressions, then a thumbnail with a name and a
    JPEG 2000 page (which lib/tiff.js doesn't read) added by hand. img/sizes.ico: PNG entries (Pillow's
    default); mixed.ico: three images of one size (PNG, 32-bit and 8-bit BMP) and a small one; pointer.cur: BMP cursors.
    icon.icns, raw.cr2, raw.cr3, cube.dds, layers.exr: see icns_images, cr2_file, cr3_file, cube_file and layered_exr."""
    make_dds_fixtures(d / "dds")
    make_exr_fixtures(d / "exr")
    (d / "layers.exr").write_bytes(layered_exr())
    (d / "cube.dds").write_bytes(cube_file())
    (d / "icon.icns").write_bytes(icns_file(icns_images()[0]))
    (d / "raw.cr2").write_bytes(cr2_file())
    (d / "raw.cr3").write_bytes(cr3_file())
    grey = pattern(20, 50).convert("L")
    pattern(40, 30).save(d / "pages.tiff", save_all=True, append_images=[grey, alpha_pattern(16, 16)], compression="tiff_lzw")
    thumb = pattern(8, 6)
    rgb = {256: (3, [8]), 257: (3, [6]), 258: (3, [8, 8, 8]), 259: (3, [1]), 262: (3, [2]), 277: (3, [3]), 278: (3, [6]),
           273: (4, "OFFSETS"), 279: (4, "COUNTS")}
    append_tiff_page(d / "pages.tiff", {**rgb, 254: (4, [1]), 285: (2, b"small\0")}, [thumb.tobytes()])
    append_tiff_page(d / "pages.tiff", {**rgb, 259: (3, [34712])}, [bytes(64)])
    icon = alpha_pattern(48, 48)
    icon.save(d / "sizes.ico", sizes=[(16, 16), (32, 32), (48, 48)])
    icon.save(d / "bmp-tmp.ico", sizes=[(16, 16), (32, 32)], bitmap_format="bmp")
    bmp = ico_entries(d / "bmp-tmp.ico")
    (d / "bmp-tmp.ico").unlink()
    pattern(32, 32).convert("P").save(d / "bmp-tmp.ico", sizes=[(32, 32)], bitmap_format="bmp")
    bmp8 = ico_entries(d / "bmp-tmp.ico")
    (d / "bmp-tmp.ico").unlink()
    png32 = [e for e in ico_entries(d / "sizes.ico") if e[0] == 32]
    # Three 32 × 32 images (a PNG, a 32-bit BMP, an 8-bit BMP with a palette), then a 16 × 16 one.
    (d / "mixed.ico").write_bytes(ico_file(png32 + [e for e in bmp if e[0] == 32] + bmp8 + [e for e in bmp if e[0] == 16]))
    (d / "pointer.cur").write_bytes(ico_file(bmp, cursor=True))


# img/stack.ora's layers, top first as stack.xml lists them: (name, file, size, x, y, extra attributes).
ORA_STACK = [("Top", "data/top.png", (16, 12), 40, 24, ' opacity="0.75" composite-op="svg:multiply"'),
             ("Wave", "data/wave1.png", (20, 10), 4, 20, ""), ("Wave", "data/wave2.png", (10, 10), 30, 2, ""),
             ("Lost", "data/lost.png", None, 0, 0, ""), ("Base", "data/base.png", (48, 32), 0, 0, "")]


def ora_layer(name: str, size):
    """A layer's picture: a pattern with alpha, different per layer."""
    im = alpha_pattern(*size)
    return im.rotate(180) if name == "Wave" and size == (10, 10) else im


def ora_stack() -> bytes:
    """img/stack.ora: layers at offsets (one partly off the 48 x 32 canvas), a hidden group holding two
    layers of one name, a layer whose file is missing, and a merged image."""
    xml = ['<?xml version="1.0" encoding="UTF-8"?>\n<image version="0.0.5" w="48" h="32"><stack>']
    for name, src, size, x, y, extra in ORA_STACK:
        if src == "data/wave1.png":
            xml.append('<stack name="Sky &amp; Sea" visibility="hidden">')
        xml.append(f'<layer name="{name}" src="{src}" x="{x}" y="{y}"{extra}/>')
        if src == "data/wave2.png":
            xml.append("</stack>")
    xml.append("</stack></image>")
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr(zipfile.ZipInfo("mimetype"), "image/openraster", compress_type=zipfile.ZIP_STORED)
        z.writestr("stack.xml", "".join(xml))
        for name, src, size, *_ in ORA_STACK:
            if size:
                buf = io.BytesIO()
                ora_layer(name, size).save(buf, "PNG")
                z.writestr(src, buf.getvalue())
        buf = io.BytesIO()
        pattern(48, 32).save(buf, "PNG")
        z.writestr("mergedimage.png", buf.getvalue())
    return out.getvalue()


def psd_predict(plane: bytes, w: int, h: int, depth: int) -> bytes:
    """"ZIP with prediction" before the zlib: each row as differences (16-bit: of samples; 32-bit: the row's
    bytes put in planes, byte 0 of every sample first, then differences of bytes)."""
    out = bytearray()
    n = w * depth // 8
    for y in range(h):
        row = plane[y * n:(y + 1) * n]
        if depth == 16:
            v = [int.from_bytes(row[2 * x:2 * x + 2], "big") for x in range(w)]
            out += b"".join(((v[x] - (v[x - 1] if x else 0)) & 0xffff).to_bytes(2, "big") for x in range(w))
            continue
        if depth == 32:
            row = bytes(row[4 * x + k] for k in range(4) for x in range(w))
        out += bytes((row[i] - (row[i - 1] if i else 0)) & 255 for i in range(len(row)))
    return bytes(out)


def psd_channel(plane: bytes, w: int, h: int, depth: int, comp: int, psb=False) -> bytes:
    """One layer channel: compression 0 raw, 1 RLE, 2 ZIP, 3 ZIP with prediction."""
    if comp == 1:
        n = w * depth // 8
        rows = [packbits(plane[y * n:(y + 1) * n]) for y in range(h)]
        return struct.pack(">H", 1) + b"".join(struct.pack(">I" if psb else ">H", len(r)) for r in rows) + b"".join(rows)
    if comp == 2:
        return struct.pack(">H", 2) + zlib.compress(plane)
    if comp == 3:
        return struct.pack(">H", 3) + zlib.compress(psd_predict(plane, w, h, depth))
    return struct.pack(">H", 0) + plane


def psd_layer_section(layers, *, psb=False, depth=8, tagged=None) -> bytes:
    """A layer and mask section with real layers, stored bottom first. Each layer: name, rect (top, left,
    bottom, right), channels {id: plane}, comp, and optional blend, opacity, flags (2: hidden), clip,
    section (lsct), luni (a UTF-16 name), key (an extra info key: 'TySh', 'levl'), mask (top, left, bottom,
    right) for its -2 channel."""
    recs, data = b"", b""
    for l in layers:
        t, lf, bt, rt = l.get("rect", (0, 0, 0, 0))
        w, h = rt - lf, bt - t
        chans = b""
        for cid, plane in l.get("channels", {}).items():
            mw, mh = (l["mask"][3] - l["mask"][1], l["mask"][2] - l["mask"][0]) if cid == -2 else (w, h)
            c = psd_channel(plane, mw, mh, depth, l.get("comp", 0), psb)
            chans += struct.pack(">h", cid) + struct.pack(">Q" if psb else ">I", len(c))
            data += c
        name = l["name"].encode("latin-1", "replace")[:255]
        pname = bytes([len(name)]) + name
        pname += b"\0" * (-len(pname) % 4)
        mask = struct.pack(">I", 0)
        if "mask" in l:
            mask = struct.pack(">I", 20) + struct.pack(">iiii", *l["mask"]) + bytes([0, 0, 0, 0])
        extra = mask + struct.pack(">I", 0) + pname
        info = []
        if "section" in l:
            info.append((b"lsct", struct.pack(">I", l["section"])))
        if "luni" in l:
            u = l["luni"].encode("utf-16-be")
            info.append((b"luni", struct.pack(">I", len(u) // 2) + u))
        if "key" in l:
            info.append((l["key"].encode(), bytes(4)))
        for k, v in info:
            v += b"\0" * (len(v) & 1)
            extra += b"8BIM" + k + struct.pack(">I", len(v)) + v
        n = len(l.get("channels", {}))
        recs += (struct.pack(">iiiiH", t, lf, bt, rt, n) + chans + b"8BIM" + l.get("blend", "norm").encode()
                 + bytes([l.get("opacity", 255), l.get("clip", 0), l.get("flags", 0), 0]) + struct.pack(">I", len(extra)) + extra)
    body = struct.pack(">h", len(layers)) + recs + data
    body += b"\0" * (len(body) & 1)
    L = ">Q" if psb else ">I"
    if tagged:
        return struct.pack(L, 0) + struct.pack(">I", 0) + b"8BIM" + tagged.encode() + struct.pack(L, len(body)) + body
    return struct.pack(L, len(body)) + body + struct.pack(">I", 0)


def rgba_planes(im, depth=8) -> dict:
    """An RGBA picture as PSD layer channels 0, 1, 2 and -1 (alpha), at 8 bits (16: v * 257)."""
    out = {}
    for cid, band in ((0, "R"), (1, "G"), (2, "B"), (-1, "A")):
        if band not in im.getbands():
            continue
        v = im.getchannel(band).tobytes()
        out[cid] = v if depth == 8 else b"".join(struct.pack(">H", x * 257) for x in v)
    return out


def layer_fixtures() -> dict:
    """The layered files `frames` reads: name -> (bytes, (canvas w, h), [(layer name, its picture or None
    if it isn't drawn, x, y)]), bottom first with the merged image first, as lib/frames.js lists them."""
    out = {"stack.ora": (ora_stack(), (48, 32), [("merged", pattern(48, 32), 0, 0)]
                         + [(n, ora_layer(n, s) if s else None, x, y) for n, _, s, x, y, _ in reversed(ORA_STACK)])}
    # Photoshop, RGB 8-bit, 48 x 32, bottom first: every compression, a group, a hidden layer, offsets past the
    # edges, a mask, a text and an adjustment layer, a UTF-16 name.
    bg, ink, wash, text = pattern(48, 32).convert("RGBA"), alpha_pattern(20, 10), alpha_pattern(16, 12).rotate(180), alpha_pattern(10, 6)
    layers = [
        {"name": "Background", "rect": (0, 0, 32, 48), "channels": rgba_planes(bg.convert("RGB")), "comp": 1},
        {"name": "</Layer group>", "section": 3},
        {"name": "Ink", "luni": "Ink \u2713", "rect": (20, 4, 30, 24), "channels": {**rgba_planes(ink), -2: bytes(range(0, 240, 3))[:8 * 10]},
         "comp": 0, "blend": "mul ", "opacity": 191, "mask": (20, 4, 30, 12)},
        {"name": "Wash", "rect": (24, 40, 36, 56), "channels": rgba_planes(wash), "comp": 2, "flags": 2},
        {"name": "Shapes", "section": 1},
        {"name": "Title", "rect": (-2, -3, 4, 7), "channels": rgba_planes(text), "comp": 3, "key": "TySh", "clip": 1},
        {"name": "Levels", "key": "levl"},
    ]
    merged = [bytes(pattern(48, 32).getchannel(c).tobytes()) for c in "RGB"]
    section = psd_layer_section(layers)
    want = [("merged", pattern(48, 32), 0, 0), ("Background", bg, 0, 0), ("Shapes/Ink \u2713", ink, 4, 20),
            ("Shapes/Wash", wash, 40, 24), ("Title", text, -3, -2), ("Levels", None, 0, 0)]
    out["layers.psd"] = (psd_file(48, 32, 3, 8, merged, resources=psd_version(True), layers=section), (48, 32), want)
    # The same without "Maximize compatibility": the merged image is white, the layers are still there.
    white = [b"\xff" * (48 * 32)] * 3
    out["nocompat-layers.psd"] = (psd_file(48, 32, 3, 8, white, resources=psd_version(False), layers=section), (48, 32),
                                  [("merged", None, 0, 0)] + want[1:])
    # PSB, 16-bit grey (layers in an Lr16 block, 8-byte lengths): RLE with 4-byte row counts, ZIP with prediction.
    g = pattern(24, 16).convert("L")
    g16 = b"".join(struct.pack(">H", (v * 257) ^ (x & 7)) for x, v in enumerate(g.tobytes()))
    ga = alpha_pattern(12, 8)
    grey = lambda im: im.convert("LA") if "A" in im.getbands() else im.convert("L")
    gl = grey(ga)
    l16 = [{"name": "Grey", "rect": (0, 0, 16, 24), "channels": {0: g16}, "comp": 1},
           {"name": "Soft", "rect": (5, 6, 13, 18), "channels": {0: b"".join(struct.pack(">H", v * 257) for v in gl.getchannel("L").tobytes()),
                                                                -1: b"".join(struct.pack(">H", v * 257) for v in gl.getchannel("A").tobytes())}, "comp": 3}]
    g8 = Image.frombytes("L", (24, 16), bytes(round(int.from_bytes(g16[2 * i:2 * i + 2], "big") / 257) for i in range(24 * 16)))
    out["layers16.psb"] = (psd_file(24, 16, 1, 16, [g16], psb=True, rle=True, resources=psd_version(True),
                                    layers=psd_layer_section(l16, psb=True, depth=16, tagged="Lr16")), (24, 16),
                           [("merged", g8, 0, 0), ("Grey", g8, 0, 0), ("Soft", gl.convert("RGBA"), 6, 5)])
    # 32-bit float RGB (linear light: made sRGB), a layer in ZIP with prediction.
    fl = [[x / 7 for y in range(4) for x in range(8)], [y / 3 for y in range(4) for x in range(8)], [((x + y) % 4) / 3 for y in range(4) for x in range(8)]]
    fplanes = [b"".join(struct.pack(">f", v) for v in vals) for vals in fl]
    srgb = lambda v: round(255 * (12.92 * v if v <= 0.0031308 else 1.055 * v ** (1 / 2.4) - 0.055))
    f8 = Image.new("RGB", (8, 4))
    f8.putdata([tuple(srgb(fl[c][i]) for c in range(3)) for i in range(32)])
    l32 = [{"name": "Float", "rect": (0, 0, 4, 8), "channels": dict(enumerate(fplanes)), "comp": 3}]
    out["layers32.psd"] = (psd_file(8, 4, 3, 32, fplanes, resources=psd_version(True), layers=psd_layer_section(l32, depth=32, tagged="Lr32")),
                           (8, 4), [("merged", f8, 0, 0), ("Float", f8, 0, 0)])
    return out


def make_layer_fixtures(d: Path):
    for name, (data, _, _) in layer_fixtures().items():
        (d / name).write_bytes(data)


def close_to(im, ref) -> tuple:
    """(same size, alpha exact, colour off by at most where alpha > 50): the canvas premultiplies."""
    a, b = list(im.convert("RGBA").getdata()), list(ref.convert("RGBA").getdata())
    off = max((abs(u - v) for x, y in zip(a, b) if y[3] > 50 for u, v in zip(x[:3], y[:3])), default=0)
    return im.size == ref.size, all(x[3] == y[3] for x, y in zip(a, b)), off


def verify_layers(work: Path, results: list):
    """Each layered file's layers as the browser drew them (pages-out/<file>-<n>.png, each alone on the canvas;
    raw-<file>-<n>.png, as stored), against the layer pictures placed by Pillow."""
    out = work / "pages-out"
    for file, (_, canvas, want) in layer_fixtures().items():
        for kind in ("", "raw-"):
            bad = []
            for i, (name, layer, x, y) in enumerate(want):
                p = out / f"{kind}{file}-{i}.png"
                if layer is None:
                    if p.exists():
                        bad.append(f"{i} drawn")
                    continue
                ref = layer.convert("RGBA")
                if not kind and name != "merged":
                    ref = Image.new("RGBA", canvas)
                    ref.paste(layer.convert("RGBA"), (x, y))  # over a clear canvas, without a mask: the layer's own pixels, cut to the canvas
                if not p.exists():
                    bad.append(f"{i} missing")
                    continue
                size, alpha, off = close_to(Image.open(p), ref)
                if not (size and alpha and off <= 5):
                    bad.append(f"{i} ({name}): size {size}, alpha {alpha}, off by {off}")
            results.append(f"{'FAIL' if bad else 'PASS'} frames: {file}'s layers {'as stored' if kind else 'each alone on the canvas'}, "
                           f"as Pillow places them{f' ({bad})' if bad else ''}")


def verify_convert_layers(work: Path, results: list):
    """convert -f with a layer (pages-out/convert-<file>-<n>.png): that layer alone, placed on the canvas by Pillow."""
    if Image is None:
        return
    files = layer_fixtures()
    for file, i in [("layers.psd", 2), ("nocompat-layers.psd", 1), ("stack.ora", 5)]:
        _, canvas, want = files[file]
        name, layer, x, y = want[i]
        p = work / "pages-out" / f"convert-{file}-{i}.png"
        if not p.exists():
            results.append(f"FAIL convert -f: {p.name} wasn't made")
            continue
        ref = Image.new("RGBA", canvas)
        ref.paste(layer.convert("RGBA"), (x, y))
        size, alpha, off = close_to(Image.open(p), ref)
        results.append(f"{'PASS' if size and alpha and off <= 5 else 'FAIL'} convert -f: {file}'s layer {name}, as Pillow places it "
                       f"(size {size}, alpha exact: {alpha}, colour off by {off} where alpha > 50)")


def page_refs(src: Path, name: str) -> list:
    """Each page / image of a PAGE_FIXTURES file as RGBA: Pillow's reading, or what went into one built by hand
    (None: one that can't be read)."""
    if name == "icon.icns":
        return icns_images()[1]
    if name == "cube.dds":
        return cube_faces()
    if name == "layers.exr":
        depth = Image.new("RGBA", (40, 30))
        depth.putdata([(linear_srgb(x / 39),) * 3 + (255,) for _ in range(30) for x in range(40)])
        return [alpha_pattern(40, 30), pattern(40, 30).convert("RGBA"), depth, None]
    if name == "raw.cr2":
        preview, thumb = (Image.open(io.BytesIO(j)).convert("RGBA") for j in cr2_jpegs())
        return [preview.transpose(Image.ROTATE_270), thumb, pattern(20, 10).convert("RGBA"), None]
    if name == "raw.cr3":
        return [Image.open(io.BytesIO(j)).convert("RGBA").transpose(Image.ROTATE_270) for j in cr3_jpegs()] + [None]
    if name.endswith((".tif", ".tiff")):
        im = Image.open(src / name)
        out = []
        for k in range(100):  # not n_frames: Pillow can't seek to the JPEG 2000 page to count it
            try:
                im.seek(k)
                out.append(im.convert("RGBA"))
            except EOFError:
                break
            except (KeyError, OSError):
                out.append(None)
                break
        return out
    # Each entry alone, as an ICO of its own: Pillow picks one image by size, not by place.
    out = []
    for w, h, bits, d in ico_entries(src / name):
        one = io.BytesIO(ico_file([(w, h, bits, d)]))
        out.append(Image.open(one).convert("RGBA"))
    return out


def verify_pages(work: Path, results: list):
    """TIFF pages and ICO images the browser drew (pages-out/<file>-<n>.png) against Pillow; convert -f on them."""
    def check(ok, msg):
        results.append(f"{'PASS' if ok else 'FAIL'} {msg}")

    if Image is None:
        return
    out, src = work / "pages-out", work / "img"
    for name in PAGE_FIXTURES:
        refs = page_refs(src, name)
        got = {int(p.stem.rsplit("-", 1)[1]): p for p in out.glob(f"{name}-*.png")}
        readable = [i for i, r in enumerate(refs) if r is not None]
        same = sorted(got) == readable
        sizes, worst, alpha_ok = [], 0, True
        for i in readable:
            if i not in got:
                continue
            im = Image.open(got[i]).convert("RGBA")
            sizes.append(im.size)
            if im.size != refs[i].size:
                worst = 999
                continue
            a, b = list(im.getdata()), list(refs[i].getdata())
            alpha_ok &= all(x[3] == y[3] for x, y in zip(a, b))
            worst = max(worst, max((abs(u - v) for x, y in zip(a, b) if y[3] > 50 for u, v in zip(x[:3], y[:3])), default=0))
        # Through the canvas, which premultiplies: a clear pixel's colour is gone, a nearly clear one's rough.
        check(same and alpha_ok and worst <= 5,
              f"frames: {name}: {len(got)} of {len(refs)} images drawn, as Pillow reads them ({sizes}, alpha exact: {alpha_ok}, colour off by {worst} where alpha > 50)")
    for up, name, i in [("convert-pages.tiff-1.png", "pages.tiff", 1), ("convert-mixed.ico-2.png", "mixed.ico", 2),
                        ("convert-icon.icns-4.png", "icon.icns", 4), ("convert-icon.icns-7.png", "icon.icns", 7),
                        ("convert-raw.cr2-0.png", "raw.cr2", 0), ("convert-raw.cr3-0.png", "raw.cr3", 0), ("convert-raw.cr3-1.png", "raw.cr3", 1), ("convert-cube.dds-0.png", "cube.dds", 0),
                        ("convert-cube.dds-3.png", "cube.dds", 3), ("convert-layers.exr-0.png", "layers.exr", 0), ("convert-layers.exr-1.png", "layers.exr", 1)]:
        p = out / up
        if not p.exists():
            check(False, f"convert -f: {up} wasn't made")
            continue
        im, ref = Image.open(p).convert("RGBA"), page_refs(src, name)[i]
        a, b = list(im.getdata()), list(ref.getdata())
        off = max((abs(u - v) for x, y in zip(a, b) if y[3] > 50 for u, v in zip(x[:3], y[:3])), default=0)
        check(im.size == ref.size and all(x[3] == y[3] for x, y in zip(a, b)) and off <= 5,
              f"convert -f: {up} is {name}'s image {i + 1} ({im.size}, colour off by {off} where alpha > 50)")


def verify_frames(work: Path, results: list):
    """The frames the browser drew (frames-out/<fixture>-<n>.png), against Pillow's own combined frames."""
    def check(ok, msg):
        results.append(f"{'PASS' if ok else 'FAIL'} {msg}")

    if Image is None:
        return
    out, src = work / "frames-out", work / "img"
    for name in FRAME_FIXTURES:
        ref = [f.convert("RGBA") for f in ImageSequence.Iterator(Image.open(src / name))]
        if name == "default.png":
            ref = ref[1:]
        got = sorted(out.glob(f"{name}-*.png"), key=lambda p: int(p.stem.rsplit("-", 1)[1]))
        if len(got) != len(ref):
            check(False, f"frames: {name}: {len(got)} frames drawn, Pillow reads {len(ref)}")
            continue
        worst, alpha_ok, sizes = 0, True, True
        for p, want in zip(got, ref):
            im = Image.open(p)
            sizes &= im.format == "PNG" and im.size == want.size
            a, b = list(im.convert("RGBA").getdata()), list(want.getdata())
            alpha_ok &= all(abs(x[3] - y[3]) <= 1 for x, y in zip(a, b))
            worst = max(worst, max((abs(u - v) for x, y in zip(a, b) if y[3] > 50 for u, v in zip(x[:3], y[:3])), default=0))
        tol = 3 if name == "lossy.webp" else 0
        check(sizes and alpha_ok and worst <= tol,
              f"frames: {name}: {len(got)} frames as Pillow combines them (PNGs of the canvas: {sizes}, alpha: {alpha_ok}, colour off by {worst})")
    # --raw: each frame as stored, its own rectangle.
    raw = sorted(out.glob("raw-frames.gif-*.png"), key=lambda p: int(p.stem.rsplit("-", 1)[1]))
    gif = Image.open(src / "frames.gif")
    tiles = []
    for i in range(gif.n_frames):
        gif.seek(i)
        tiles.append(gif.tile[0][1] if gif.tile else None)  # (x0, y0, x1, y1) of the stored frame
    ok = len(raw) == len(tiles) and all(Image.open(p).size == (t[2] - t[0], t[3] - t[1]) for p, t in zip(raw, tiles) if t)
    check(ok, f"frames --raw: frames.gif's {len(raw)} frames at their stored sizes ({[Image.open(p).size for p in raw]})")
    # convert -f: one frame, as the PNG / JPEG convert made of it.
    for up, name, i, tol in [("convert-frames.gif-2.png", "frames.gif", 2, 0), ("convert-frames.png-4.png", "frames.png", 4, 0),
                             ("convert-default.png-0.png", "default.png", 1, 0), ("convert-frames.webp-1.jpg", "frames.webp", 1, 4)]:
        p = out / up
        if not p.exists():
            check(False, f"convert -f: {up} was not uploaded")
            continue
        im = Image.open(p)
        seq = Image.open(src / name)
        seq.seek(i)
        want = seq.convert("RGBA")
        if up.endswith(".jpg"):  # over white, lossy
            flat = Image.new("RGBA", want.size, (255, 255, 255, 255))
            flat.alpha_composite(want)
            want = flat
        a, b = list(im.convert("RGBA").getdata()), list(want.getdata())
        diffs = [abs(u - v) for x, y in zip(a, b) if y[3] > 50 for u, v in zip(x[:3], y[:3])]
        # A JPEG: off on average by a little (its edges blur), not the worst pixel.
        worst = round(sum(diffs) / len(diffs), 1) if up.endswith(".jpg") else max(diffs, default=0)
        alpha_ok = all(abs(x[3] - y[3]) <= 1 for x, y in zip(a, b))
        check(im.size == want.size and alpha_ok and worst <= tol,
              f"convert -f: {up} is {name}'s frame as Pillow combines it (Pillow's frame {i}; {im.format}, {im.size}, alpha: {alpha_ok}, colour off by {worst})")


def verify_sheets(work: Path, results: list):
    """Contact sheets the sheet op made (img-out/sheet-*): each tile where the layout puts it, against Pillow's reading of the image."""
    def check(ok, msg):
        results.append(f"{'PASS' if ok else 'FAIL'} {msg}")

    if Image is None:
        return
    out, src = work / "img-out", work / "img"
    gap, label = 8, 18
    photos = [Image.open(src / "opaque.png"), ImageOps.exif_transpose(Image.open(src / "rotated.jpg")), None, alpha_pattern(40, 24)]
    gif = [f.convert("RGBA") for f in ImageSequence.Iterator(Image.open(src / "frames.gif"))]
    for up, parts, cols, (w, h), text, back in (
            ("sheet-labels.png", photos, 2, (64, 64), label, (255, 255, 255)),
            ("sheet-plain.png", photos, 2, (64, 64), 0, (16, 32, 48)),
            ("sheet-frames.png", gif, 5, (64, 48), 0, (255, 255, 255))):
        if not (out / up).exists():
            check(False, f"sheet: {up} was not uploaded")
            continue
        im = Image.open(out / up).convert("RGB")
        off, inked = [], []
        for i, p in enumerate(parts):
            x, y = gap + i % cols * (w + gap), gap + i // cols * (h + gap + text)
            box = im.crop((x, y, x + w, y + h))
            if text:
                inked.append(sum(sum(c) < 300 for c in im.crop((x, y + h, x + w, y + h + text)).getdata()) > 5)
            if p is None:  # cut short: whatever the browser decoded, or a box saying it couldn't
                continue
            p = p.convert("RGBA")
            want = Image.new("RGBA", (w, h), back + (255,))
            want.alpha_composite(p, ((w - p.width) // 2, (h - p.height) // 2))
            off.append(max(abs(a - b) for u, v in zip(box.getdata(), want.convert("RGB").getdata()) for a, b in zip(u, v)))
        edge = {im.getpixel((k, 3)) for k in range(im.width)} | {im.getpixel((3, k)) for k in range(im.height)}
        check(max(off) <= 6 and edge == {back} and all(inked), f"sheet: {up}: every tile in its place (off by {off}, labels drawn: {inked}, background {edge})")


def verify_pdfs(work: Path, results: list):
    """PDFs the pdf op made (img-out/pdf-*): the file's own structure, then each page drawn by poppler and by
    Ghostscript, against Pillow's reading of the image."""
    def check(ok, msg):
        results.append(f"{'PASS' if ok else 'FAIL'} {msg}")

    if Image is None:
        return
    out, src = work / "img-out", work / "img" / "pdf"

    def flat(im):
        im = ImageOps.exif_transpose(im)
        if im.mode == "CMYK":
            return im.convert("RGB")
        page = Image.new("RGBA", im.size, (255, 255, 255, 255))
        page.alpha_composite(im.convert("RGBA"))
        return page.convert("RGB")

    names = ["1-grey.jpg", "2-cmyk.jpg", "3-dense.jpg", "4-dense.png", "5-grey.png", "6-bits.png", "7-alpha.png"]
    kinds = [flat(Image.open(src / n)) for n in names]
    kinds[2] = kinds[2].resize((32, 24), Image.BOX)
    kinds[3] = kinds[3].resize((32, 48), Image.BOX)
    tiff = [flat(f.copy()) for f in itertools.islice(ImageSequence.Iterator(Image.open(work / "img" / "pages.tiff")), 3)]
    turned = [flat(Image.open(src / f"turned-{o}.jpg")) for o in range(1, 9)]
    noise = flat(Image.open(src / "noise.png"))

    # The structure: every entry of the table points at its object, every stream is as long as it says.
    files = {n: (out / n).read_bytes() if (out / n).exists() else b"" for n in
             ("pdf-turned.pdf", "pdf-kinds.pdf", "pdf-a4.pdf", "pdf-noise.pdf", "pdf-small.pdf", "pdf-fax.pdf")}
    for name, b in files.items():
        if not b:
            check(False, f"pdf: {name} was not uploaded")
            return
        at = int(re.search(rb"startxref\n(\d+)\n%%EOF\n$", b)[1])
        table = re.match(rb"xref\n0 (\d+)\n((?:\d{10} \d{5} [nf] \n)+)trailer", b[at:])
        rows = [table[2][i:i + 20] for i in range(0, len(table[2]), 20)] if table else []
        placed = all(b[int(r[:10]):].startswith(b"%d 0 obj\n" % i) for i, r in enumerate(rows) if i)
        # By the table, not by searching: "stream" could turn up inside an image.
        lengths = []
        for r in rows[1:]:
            m = re.match(rb"\d+ 0 obj\n<< [^\n]*/Length (\d+) >>\nstream\n", b[int(r[:10]):int(r[:10]) + 1000])
            if m:
                lengths.append(b[int(r[:10]) + m.end() + int(m[1]):].startswith(b"\nendstream\nendobj\n"))
        check(bool(rows) and len(rows) == int(table[1]) and placed and lengths and all(lengths), f"pdf: {name}: the object table and {len(lengths)} stream lengths are right")

    t = files["pdf-turned.pdf"]
    check(not any(w in t for w in (b"Exif", b"a comment", b"a video clip")) and t.count(b"/ICCBased") == 8 and t.count(b"/N 3") == 1,
          "pdf: a JPEG's location, comment and trailing bytes are left out; its colour profile is kept, once")
    scan = lambda j: j[j.index(b"\xff\xda"):j.rindex(b"\xff\xd9") + 2]
    originals = [(src / f"turned-{o}.jpg").read_bytes() for o in range(1, 9)]
    check(all(scan(j) in t for j in originals), "pdf: the JPEGs' own compressed data, untouched")
    k = files["pdf-kinds.pdf"]
    check(k.count(b"/DCTDecode") == 3 and k.count(b"/SMask") == 2 and k.count(b"/BitsPerComponent 1 ") == 1 and b"/Decode [1 0 1 0 1 0 1 0]" in k,
          "pdf: JPEGs kept, transparency as a soft mask, black and white at 1 bit, Adobe's CMYK the right way up")
    check(files["pdf-noise.pdf"].count(b"/FlateDecode") == 1 and files["pdf-small.pdf"].count(b"/DCTDecode") == 1
          and len(files["pdf-small.pdf"]) < len(files["pdf-noise.pdf"]) / 2, "pdf: -q makes a smaller file")

    # Bare page is clear, or cropped off, in some programs. An image that is the whole page has nothing under it.
    check(re.findall(rb"1 g 0 0 [\d.]+ [\d.]+ re f\nq ", files["pdf-a4.pdf"]) == [b"1 g 0 0 841.89 595.276 re f\nq ", b"1 g 0 0 595.276 841.89 re f\nq "]
          and b" re f" not in files["pdf-fax.pdf"], "pdf: on paper, the whole page is painted white under the image")

    with tempfile.TemporaryDirectory() as tmp:
        def poppler(name, dpi=96):
            # Drawn 10 times as big and reduced: poppler rounds an image's edges out to whole pixels, which at
            # one pixel to a dot stretches it by one and blurs it. The exact pixels are checked with pdfimages.
            subprocess.run(["pdftoppm", "-r", str(dpi * 10), out / name, f"{tmp}/p-{name}"], check=True, capture_output=True)
            return [Image.open(p).convert("RGB").reduce(10) for p in sorted(Path(tmp).glob(f"p-{name}-*"))]

        def ghostscript(name, dpi=96):
            r = subprocess.run(["gs", "-q", "-dSAFER", "-dBATCH", "-dNOPAUSE", "-sDEVICE=png16m", f"-r{dpi}", f"-sOutputFile={tmp}/g-{name}-%03d.png", out / name],
                               check=True, capture_output=True, text=True)
            check(not (r.stdout + r.stderr).strip(), f"pdf: Ghostscript has nothing to say about {name} ({(r.stdout + r.stderr)[:200]})")
            return [Image.open(p).convert("RGB") for p in sorted(Path(tmp).glob(f"g-{name}-*"))]

        def off(a, b):
            """The mean difference, and None for another size."""
            return round(sum(ImageStat.Stat(ImageChops.difference(a, b)).mean) / 3, 1) if a.size == b.size else None

        if shutil.which("pdfimages"):
            subprocess.run(["pdfimages", "-png", out / "pdf-noise.pdf", f"{tmp}/n"], check=True)
            subprocess.run(["pdfimages", "-png", out / "pdf-kinds.pdf", f"{tmp}/k"], check=True)
            n = Image.open(f"{tmp}/n-000.png").convert("RGB")
            k = [Image.open(p) for p in sorted(Path(tmp).glob("k-*.png"))]  # a mask comes after its image
            rgba = [Image.merge("RGBA", (*k[i].convert("RGB").split(), k[i + 1].convert("L"))) for i in (6, 10)]
            wants = [alpha_pattern(40, 24), alpha_pattern(16, 16)]
            same = [off(n, noise) == 0, off(k[4].convert("RGB"), kinds[4]) == 0, off(k[5].convert("RGB"), kinds[5]) == 0, off(k[8].convert("RGB"), tiff[0]) == 0]
            clear = [max(max(abs(p - q) for p, q in zip(u, v)) if v[3] > 50 else abs(u[3] - v[3]) for u, v in zip(a.getdata(), b.getdata())) for a, b in zip(rgba, wants)]
            check(all(same) and max(clear) <= 3, f"pdf: pdfimages: the stored pixels are the image's, transparency too ({same}, off by {clear})")
        else:
            results.append("SKIP pdf: no pdfimages to take the pixels out with")
        for tool, draw in (("pdftoppm", poppler), ("gs", ghostscript)):
            if not shutil.which(tool):
                results.append(f"SKIP pdf: no {tool} to draw the pages with")
                continue
            got = draw("pdf-turned.pdf")
            diffs = [off(a, b) for a, b in zip(got, turned)]
            check(len(got) == 8 and all(d is not None and d <= 4 for d in diffs), f"pdf: {tool}: every EXIF orientation is drawn upright (off by {diffs}, {[g.size for g in got]})")
            got = draw("pdf-kinds.pdf")
            diffs = [off(a, b) for a, b in zip(got, kinds + tiff)]
            # CMYK (page 2) is each reader's own conversion; pages 3 and 4 are scaled by it.
            most = [4, 30, 8, 8] + [4] * 6
            check(len(got) == 10 and all(d is not None and d <= m for d, m in zip(diffs, most)),
                  f"pdf: {tool}: each kind of image, and a TIFF's pages (off by {diffs}, {[g.size for g in got]})")
            got = draw("pdf-noise.pdf")
            if tool == "gs":
                check(off(got[0], noise) == 0, f"pdf: gs: lossless is exact (off by {off(got[0], noise)})")
            got = draw("pdf-fax.pdf", 98)[0]
            # 204 x 98 at 204 x 98 dpi is an inch square; its black box, turned right: x 58-88 of 98, y 5-48.
            box = got.convert("L").point(lambda v: 255 * (v < 128)).getbbox()
            check(all(abs(a - b) <= 1 for a, b in zip(got.size + (box or (0,) * 4), (98, 98, 58, 5, 88, 48))), f"pdf: {tool}: a fax's uneven dots, turned ({got.size}, {box})")
            got = draw("pdf-a4.pdf", 72)
            # A4 with 10 mm margins: tall images on an upright page, wide ones on a turned page, filling it.
            places = [(g.size, g.point(lambda v: 255 * (v < 250)).convert("L").getbbox()) for g in got]
            ok = [abs(s[0] - w) <= 1 and abs(s[1] - h) <= 1 and b is not None and all(abs(p - q) <= 2 for p, q in zip(b, want))
                  for (s, b), (w, h, want) in zip(places, [(842, 595, (77, 28, 765, 567)), (595, 842, (79, 28, 517, 814))])]
            check(ok == [True, True], f"pdf: {tool}: A4, margins, turned for a wide image ({places})")


def verify_unpdf(work: Path, results: list):
    """Images the browser took out of unpdf/plain.pdf (uploaded to unpdf/out/), against what was put in."""
    d = work / "unpdf"
    if Image is None or not (d / "want").is_dir():
        return
    wrong = []
    names = sorted(p.name for p in (d / "want").iterdir())
    for name in names:
        want, got = d / "want" / name, d / "out" / name
        if not got.exists():
            wrong.append(f"{name}: not uploaded")
        elif not name.endswith(".png"):
            if want.read_bytes() != got.read_bytes():
                wrong.append(f"{name}: differs")
        else:
            a, b = (Image.open(p).convert("RGBA") for p in (want, got))
            off = max(abs(x - y) for p, q in zip(a.getdata(), b.getdata()) for x, y in zip(p, q)) if a.size == b.size else b.size
            if off != 0 and off != 1:  # 1: a colour worked out, and rounded
                wrong.append(f"{name}: off by {off}")
    depth = {n: (d / "out" / n).read_bytes()[24:26] for n in ("page-1-3.png", "page-1-4.png", "page-1-7.png") if (d / "out" / n).exists()}
    results.append(f"{'FAIL' if wrong else 'PASS'} unpdf: {len(names)} images come out as they were put in ({'; '.join(wrong[:6])})")
    kept = list(depth.values()) == [b"\x04\0", b"\x02\x03", b"\x10\x02"]
    results.append(f"{'PASS' if kept else 'FAIL'} unpdf: 4-bit grey, a 2-bit palette and 16-bit RGB keep their depth ({depth})")


def verify_pdfpages(work: Path, results: list):
    """PDFs the browser made of the pages of others (pdfpages/out/), as poppler and Ghostscript read them."""
    def check(ok, msg):
        results.append(f"{'PASS' if ok else 'FAIL'} pdfpages: {msg}")
    d = work / "pdfpages"
    if not shutil.which("pdftotext"):
        results.append("SKIP pdfpages: no poppler to read the PDFs with")
        return
    # The text on each page, and its size and turn.
    want = {
        "mixed.pdf": ("a5 a1 a1 a4", ["400x400 0", "200x300 90", "200x300 90", "200x200 270"]),
        "turned.pdf": ("a1 a2 a3 a4 a5", ["200x300 180", "200x300 180", "200x300 180", "200x200 0", "400x400 90"]),
        "joined.pdf": ("a1 a2 a3 a4 a5 b1 b2 c1 c2", None),
        "split-1.pdf": ("a1 a2", None), "split-2.pdf": ("a3 a4", None), "split-3.pdf": ("a5", None),
    }
    for name, (text, boxes) in want.items():
        path = d / "out" / name
        if not path.exists():
            check(False, f"{name} was not uploaded")
            continue
        r = subprocess.run(["pdftotext", str(path), "-"], capture_output=True, text=True)
        info = subprocess.run(["pdfinfo", "-l", "99", str(path)], capture_output=True, text=True)
        sizes = re.findall(r"Page +\d+ size: +([\d.]+) x ([\d.]+)", info.stdout)
        turns = re.findall(r"Page +\d+ rot: +(\d+)", info.stdout)
        got = [f"{w}x{h} {t}" for (w, h), t in zip(sizes, turns)]
        words = " ".join(w for w in r.stdout.split() if w not in ("Ann", "Bob"))  # the form's values may be drawn
        check(words == text and not r.stderr and not info.stderr and (boxes is None or got == boxes), f"poppler: {name}: {words}; {', '.join(got)} {r.stderr[:200]}")
        if shutil.which("gs"):
            g = subprocess.run(["gs", "-q", "-dSAFER", "-dBATCH", "-dNOPAUSE", "-dPDFSTOPONERROR", "-sDEVICE=nullpage", str(path)], capture_output=True, text=True)
            check(g.returncode == 0 and not (g.stdout + g.stderr).strip(), f"Ghostscript has nothing to say about {name} ({(g.stdout + g.stderr)[:200]})")
    if (d / "out" / "turned.pdf").exists():
        info = subprocess.run(["pdfinfo", str(d / "out" / "turned.pdf")], capture_output=True, text=True).stdout
        check("A (title)\\" in info and "AcroForm" in info, "a copy of one file keeps its title, and its form")


def verify_crops(work: Path, results: list):
    """What the crop op made (img-out/crop-*): the same part of the original as Pillow cuts out, frame by frame."""
    def check(ok, msg):
        results.append(f"{'PASS' if ok else 'FAIL'} {msg}")

    if Image is None:
        return
    out, src = work / "img-out", work / "img"
    red = Image.new("RGBA", (40, 24), (255, 0, 0, 255))
    turned = ImageOps.exif_transpose(Image.open(src / "rotated.jpg"))
    # upload, original, the box (left, top, right, bottom), how far a colour may be off
    for up, ref, (x, y, r, b), most in (
            ("crop-opaque.png", Image.open(src / "opaque.png"), (14, 4, 55, 45), 0),
            ("crop-opaque.bmp", Image.open(src / "opaque.png"), (30, 20, 60, 40), 0),
            ("crop-rotated.jpg", turned, (5, 8, 15, 38), 40),
            ("crop-alpha.qoi", alpha_pattern(40, 24), (13, 7, 33, 17), 0),
            ("crop-alpha.jpg", Image.alpha_composite(red, alpha_pattern(40, 24)), (13, 7, 33, 17), None),
            ("crop-frames.gif", Image.open(src / "frames.gif"), (9, 11, 40, 32), 0),
            ("crop-frames.png", Image.open(src / "frames.png"), (9, 11, 40, 32), 0),
            ("crop-frames.webp", Image.open(src / "frames.webp"), (9, 11, 40, 32), None)):
        if not (out / up).exists():
            check(False, f"crop: {up} was not uploaded")
            continue
        im = Image.open(out / up)
        n = getattr(ref, "n_frames", 1)
        frames = [f.convert("RGBA") for f in ImageSequence.Iterator(im)]
        whole = [f.convert("RGBA") for f in ImageSequence.Iterator(ref)] if n > 1 else [ref.convert("RGBA")]
        wants = [f.crop((x, y, r, b)) for f in whole]
        same_size = len(frames) == n and all(f.size == w.size for f, w in zip(frames, wants))
        # Clear pixels have no colour to compare.
        def differ(wants):
            off = [[max(abs(p - q) for p, q in zip(u, v)) if u[3] or v[3] else 0 for u, v in zip(f.getdata(), w.getdata())] for f, w in zip(frames, wants)]
            return max(map(max, off)), max(sum(o) / len(o) for o in off)
        worst, mean = differ(wants)
        if most is None:  # lossy: closer to this part than to the ones a pixel away
            near = [differ([f.crop((x + i, y + j, r + i, b + j)) for f in whole])[1] for i, j in ((-1, 0), (1, 0), (0, -1), (0, 1))]
            close = mean <= 20 and mean < min(near)
        else:
            close = worst <= most
        check(same_size and close, f"crop: {up} is that part of the image, {n} frame(s) (off by {worst} at most, {mean:.1f} on average)")


def verify_animated(work: Path, results: list):
    """APNGs, WebPs and GIFs convert wrote (frames-out/apng-*.png, webp-*.webp, gif-*.gif) against the animation each was made from: both read by Pillow."""
    def check(ok, msg):
        results.append(f"{'PASS' if ok else 'FAIL'} {msg}")

    if Image is None:
        return
    out, src = work / "frames-out", work / "img"
    gif = [100, 50, 0, 200, 70]
    # upload, original, the frames kept (Pillow's numbers), delays, loop, what's done to each frame, tolerance
    red = lambda im: Image.alpha_composite(Image.new("RGBA", im.size, (255, 0, 0, 255)), im)
    jobs = [("apng-frames.gif.png", "frames.gif", range(5), gif, 0, None, 0),
            ("apng-range.png", "frames.gif", range(1, 4), [25, 50, 100], 3, None, 0),
            ("apng-small.png", "frames.gif", range(5), gif, 0, lambda im: red(im).resize((32, 24), Image.BOX), 12),
            ("apng-frames.png.png", "frames.png", range(5), [100, 50, 30, 200, 70], 0, None, 0),
            ("apng-frames.webp.png", "frames.webp", range(5), [100, 50, 30, 200, 70], 2, None, 0),
            ("apng-interlaced.gif.png", "interlaced.gif", range(3), [120] * 3, 1, None, 0),
            ("apng-default.png.png", "default.png", range(1, 4), [90] * 3, 0, None, 0),
            # Lossy, with the colours at half size: the average, not the worst pixel.
            ("webp-frames.gif.webp", "frames.gif", range(5), gif, 0, None, 10),
            ("webp-range.webp", "frames.gif", range(1, 4), [25, 50, 100], 3, None, 10),
            ("webp-small.webp", "frames.gif", range(5), gif, 0, lambda im: red(im).resize((32, 24), Image.BOX), 14),
            ("webp-frames.png.webp", "frames.png", range(5), [100, 50, 30, 200, 70], 0, None, 10),
            ("webp-frames.webp.webp", "frames.webp", range(5), [100, 50, 30, 200, 70], 2, None, 10),
            # GIF: exact where a frame's changes have at most 256 colours; the loop count is the repeats, none if it plays once.
            ("gif-frames.gif.gif", "frames.gif", range(5), gif, 0, None, 0),
            ("gif-range.gif", "frames.gif", range(1, 4), [30, 50, 100], 2, None, 0),
            ("gif-small.gif", "frames.gif", range(5), gif, 0, lambda im: red(im).resize((32, 24), Image.BOX), 14),
            ("gif-c16.gif", "frames.gif", range(5), gif, 0, None, 30),
            ("gif-c16-plain.gif", "frames.gif", range(5), gif, 0, None, 30),
            ("gif-frames.png.gif", "frames.png", range(5), [100, 50, 30, 200, 70], 0, None, 10),
            ("gif-frames.webp.gif", "frames.webp", range(5), [100, 50, 30, 200, 70], 1, None, 10),
            ("gif-interlaced.gif.gif", "interlaced.gif", range(3), [120] * 3, None, None, 0),
            ("gif-flat.png.gif", "flat.png", range(4), [40] * 4, 0, None, 0),
            # animate: the same frames, unpacked to PNGs and packed again.
            ("gif-animate.gif", "frames.gif", range(5), [100] * 5, 0, None, 0),
            ("webp-animate.webp", "frames.gif", range(5), [85] * 5, 3, None, 10),
            ("apng-animate-small.png", "frames.gif", range(5), [40] * 5, 0, lambda im: im.resize((32, 24), Image.BOX), 12)]
    for up, name, keep, delays, loop, change, tol in jobs:
        if not (out / up).exists():
            check(False, f"convert to an animation: {up} was not uploaded")
            continue
        im, orig = Image.open(out / up), Image.open(src / name)
        ref = [f.convert("RGBA") for f in ImageSequence.Iterator(orig)]
        got, times = [], []
        for f in ImageSequence.Iterator(im):
            got.append(f.convert("RGBA"))
            times.append(round(f.info["duration"]))
        ok, worst = len(got) == len(keep), 0
        for g, k in zip(got, keep):
            want = change(ref[k]) if change else ref[k]
            ok &= g.size == want.size
            a, b = list(g.getdata()), list(want.getdata())
            ok &= all(abs(x[3] - y[3]) <= 1 for x, y in zip(a, b))
            diffs = [abs(u - v) for x, y in zip(a, b) if y[3] > 50 for u, v in zip(x[:3], y[:3])]
            # Resized: other filters blur edges differently, so the average; else the worst pixel.
            worst = max(worst, sum(diffs) / len(diffs) if tol else max(diffs))
        check(im.format == {".webp": "WEBP", ".png": "PNG", ".gif": "GIF"}[up[up.rindex("."):]] and ok and worst <= tol and times == delays and im.info.get("loop") == loop,
              f"convert to an animation: {up}: {len(got)} frames of {name} (sizes and alpha: {ok}, colour off by {round(worst, 1)}, delays {times}, loop {im.info.get('loop')})")
    # animate: images of different sizes, each centred on a 64 x 48 canvas.
    parts = [Image.open(src / "opaque.png"), ImageOps.exif_transpose(Image.open(src / "rotated.jpg")), alpha_pattern(40, 24),
             next(ImageSequence.Iterator(Image.open(src / "frames.gif")))]
    for up, back in (("animate-mixed.png", (0, 0, 0, 0)), ("animate-mixed-red.png", (255, 0, 0, 255))):
        if not (out / up).exists():
            check(False, f"animate: {up} was not uploaded")
            continue
        got = [f.convert("RGBA") for f in ImageSequence.Iterator(Image.open(out / up))]
        off = []
        for g, p in zip(got, parts):
            want = Image.new("RGBA", (64, 48), back)
            p = p.convert("RGBA")
            want.alpha_composite(p, ((64 - p.width) // 2, (48 - p.height) // 2))
            pairs = list(zip(g.getdata(), want.getdata()))
            off.append((max(abs(a[3] - b[3]) for a, b in pairs), max(abs(u - v) for a, b in pairs if b[3] > 50 for u, v in zip(a[:3], b[:3]))))
        check(len(got) == 4 and all(a <= 1 and c <= 6 for a, c in off), f"animate: {up}: each image centred (alpha, colour off by: {off})")
    for up in ("apng-one.png", "apng-still.png"):
        p = out / up
        check(p.exists() and not getattr(Image.open(p), "is_animated", False), f"convert apng: {up} is a plain PNG")


def verify_images(work: Path, results: list):
    """The images the browser converted (uploaded as img-out/<name>), checked with Pillow."""
    def check(ok, msg):
        results.append(f"{'PASS' if ok else 'FAIL'} {msg}")

    if Image is None:
        results.append("SKIP convert: Pillow not installed (pip install pillow)")
        return
    out, src = work / "img-out", work / "img"

    def load(name, fmt, size):
        p = out / name
        if not p.exists():
            check(False, f"convert: {name} was not uploaded")
            return None
        im = Image.open(p)
        im.load()
        ok = im.format == fmt and im.size == size
        check(ok, f"convert: {name} is a {fmt} of {size} ({im.format}, {im.size}, {im.mode})")
        return im if ok else None

    def close(a, b, tol):
        return max(abs(x - y) for p, q in zip(a, b) for x, y in zip(p if isinstance(p, tuple) else (p,), q if isinstance(q, tuple) else (q,))) <= tol

    want = pattern(64, 48)
    if im := load("opaque.bmp", "BMP", (64, 48)):
        check(im.mode == "RGB" and list(im.getdata()) == list(want.getdata()), "convert: PNG -> BMP (ours) has the same pixels")
    if im := load("opaque-from-bmp.png", "PNG", (64, 48)):
        check(list(im.convert("RGB").getdata()) == list(want.getdata()), "convert: BMP -> PNG has the same pixels")
    if im := load("photo.png", "PNG", (64, 48)):
        ref = Image.open(src / "photo.webp").convert("RGB")
        check(close(list(im.convert("RGB").getdata()), list(ref.getdata()), 8), "convert: lossy WebP -> PNG matches Pillow's decode")
    if im := load("alpha.jpg", "JPEG", (64, 48)):
        px = im.convert("RGB")
        check(close([px.getpixel((8, 20))], [(255, 255, 255)], 6) and close([px.getpixel((50, 20))], [(200, 50, 50)], 12),
              f"convert: PNG -> JPEG fills transparency with white ({px.getpixel((8, 20))}, {px.getpixel((50, 20))})")
        check(not im.info.get("exif") and not im.info.get("icc_profile"), "convert: the JPEG has no EXIF or ICC profile")
    if im := load("alpha.webp", "WEBP", (64, 48)):
        px = im.convert("RGBA")
        check(px.getpixel((8, 20))[3] == 0 and px.getpixel((50, 20))[3] == 255 and close([px.getpixel((50, 20))[:3]], [(200, 50, 50)], 12),
              f"convert: PNG -> WebP keeps transparency ({px.getpixel((8, 20))}, {px.getpixel((50, 20))})")
    if im := load("rotated.png", "PNG", (20, 40)):
        ref = ImageOps.exif_transpose(Image.open(src / "rotated.jpg")).convert("RGB")
        pts = [(5, 5), (15, 5), (5, 35), (15, 35), (5, 15), (15, 25)]
        got, exp = [im.convert("RGB").getpixel(p) for p in pts], [ref.getpixel(p) for p in pts]
        check(close(got, exp, 12), f"convert: JPEG -> PNG is turned upright from EXIF orientation 6 ({got} vs {exp})")
        check("exif" not in im.info and "icc_profile" not in im.info and not im.getexif(), "convert: the PNG has no EXIF or ICC profile")
    for name in ("anim-gif.png", "anim-png.png", "anim-webp.png"):
        if im := load(name, "PNG", (32, 32)):
            check(close([im.convert("RGB").getpixel((16, 16))], [(255, 0, 0)], 2) and not getattr(im, "is_animated", False),
                  f"convert: {name}: one frame, the first one")
    if im := load("deep.png", "PNG", (32, 32)):
        got = [p[0] if isinstance(p, tuple) else p for p in im.getdata()]
        exp = [((x * 32 + y) * 64) / 257 for y in range(32) for x in range(32)]
        worst = max(abs(a - b) for a, b in zip(got, exp))
        check(im.mode in ("L", "LA", "RGB", "RGBA") and worst <= 2, f"convert: 16-bit PNG -> 8-bit PNG ({im.mode}, off by {worst:.1f} at most)")
    if im := load("lossless.bmp", "BMP", (48, 32)):
        check(im.getpixel((5, 5)) == (255, 255, 255) and im.getpixel((40, 5)) == (10, 200, 30),
              f"convert: lossless WebP -> BMP, transparency white ({im.getpixel((5, 5))}, {im.getpixel((40, 5))})")
    if im := load("icons.png", "PNG", (48, 48)):
        check(close([im.convert("RGB").getpixel((24, 24))], [(20, 40, 220)], 2), "convert: ICO -> PNG, the 48 x 48 icon")

    # lib/imagefmt.js: QOI, TGA, PNM in and out, and the ICO writer.
    ap = list(alpha_pattern(40, 24).getdata())
    def same(got, exp, what, opaque_only=False):
        bad = [i for i, (p, q) in enumerate(zip(got, exp)) if (p != q and not (opaque_only and q[3] < 255 and p[3] == q[3]))]
        check(len(got) == len(exp) and not bad, f"convert: {what}" + (f" (pixel {bad[0]}: {got[bad[0]]} vs {exp[bad[0]]})" if bad else ""))
    if im := load("alpha-from-qoi.tga", "TGA", (40, 24)):
        same(list(im.convert("RGBA").getdata()), ap, "QOI -> TGA (no canvas in between) keeps every pixel, transparent ones too")
    if im := load("alpha-from-qoi.png", "PNG", (40, 24)):
        same([p if p[3] == 255 else (0, 0, 0, p[3]) for p in im.convert("RGBA").getdata()],
             [p if p[3] == 255 else (0, 0, 0, p[3]) for p in ap], "QOI -> PNG: the opaque pixels and every alpha value", True)
    for name, src_name, what in (("alpha.qoi", "alpha.tga", "TGA (32-bit, bottom-up) -> QOI"), ("pam.qoi", "alpha.pam", "PAM -> QOI")):
        p = out / name
        try:
            w, h, ch, px = qoi_decode(p.read_bytes())
            check((w, h, ch) == (40, 24, 4), f"convert: {name} is a 40 x 24 QOI with alpha ({w} x {h}, {ch} channels)")
            same(px, ap, f"{what} keeps every pixel")
        except (OSError, ValueError) as e:
            check(False, f"convert: {name}: {e}")
    try:
        w, h, ch, px = qoi_decode((out / "opaque.qoi").read_bytes())
        check((w, h, ch) == (64, 48, 3) and px == [p + (255,) for p in want.getdata()],
              f"convert: PNG -> QOI: 3 channels, the same pixels ({w} x {h}, {ch} channels)")
        size = (out / "opaque.qoi").stat().st_size
        check(size == len(qoi_encode(64, 48, [p + (255,) for p in want.getdata()])), f"convert: our QOI is the reference encoder's size ({size})")
    except (OSError, ValueError) as e:
        check(False, f"convert: opaque.qoi: {e}")
    if im := load("alpha.tga", "TGA", (64, 48)):
        px = im.convert("RGBA")
        check(px.getpixel((8, 20)) == (0, 0, 0, 0) and px.getpixel((50, 20)) == (200, 50, 50, 255),
              f"convert: PNG -> TGA keeps transparency ({px.getpixel((8, 20))}, {px.getpixel((50, 20))})")
    wrgb = list(want.getdata())
    for name in ("rle.png", "top.png", "opaque-from-ppm.png", "ascii-ppm.png"):
        if im := load(name, "PNG", (64, 48)):
            check(list(im.convert("RGB").getdata()) == wrgb, f"convert: {name}: the same pixels as the source")
    if im := load("palette.png", "PNG", (64, 48)):
        ref = Image.open(src / "palette.tga").convert("RGB")
        check(list(im.convert("RGB").getdata()) == list(ref.getdata()), "convert: colour-mapped TGA -> PNG: Pillow's colours")
    if im := load("grey.png", "PNG", (64, 48)):
        check([p[0] for p in im.convert("RGB").getdata()] == list(want.convert("L").getdata()), "convert: PGM -> PNG, the same greys")
    if im := load("deep-pgm.png", "PNG", (32, 32)):
        got = [p[0] for p in im.convert("RGB").getdata()]
        exp = [round((x * 32 + y) * 64 * 255 / 65535) for y in range(32) for x in range(32)]
        check(got == exp, "convert: 16-bit PGM -> PNG, scaled to 8 bits")
    bw = [0 if (x // 4 + y // 4) % 2 else 255 for y in range(20) for x in range(30)]
    for name in ("ascii-pbm.png", "packed-pbm.png"):
        if im := load(name, "PNG", (30, 20)):
            check([p[0] for p in im.convert("RGB").getdata()] == bw, f"convert: {name}: black and white where the PBM says")
    if im := load("alpha.ppm", "PPM", (64, 48)):
        check(im.getpixel((8, 20)) == (255, 255, 255) and im.getpixel((50, 20)) == (200, 50, 50),
              f"convert: PNG -> PPM, transparency white ({im.getpixel((8, 20))}, {im.getpixel((50, 20))})")
    for name, size, sizes in (("opaque.ico", (48, 48), {(16, 16), (32, 32), (48, 48)}),
                              ("checker.ico", (256, 256), {(16, 16), (32, 32), (48, 48), (256, 256)})):
        if not (im := load(name, "ICO", size)):
            continue
        check(set(im.ico.sizes()) == sizes, f"convert: {name} holds {sorted(sizes)} ({sorted(im.ico.sizes())})")
        if name == "opaque.ico":
            px = im.convert("RGBA")
            check(px.getpixel((24, 2))[3] == 0 and px.getpixel((24, 45))[3] == 0 and px.getpixel((24, 24))[3] == 255,
                  f"convert: a 64 x 48 image as a 48 x 48 icon: centred, transparent above and below ({px.getpixel((24, 2))}, {px.getpixel((24, 24))})")
        else:
            im.size = (16, 16)
            im.load()
            greys = [p[0] for p in im.convert("RGB").getdata()]
            check(min(greys) >= 96 and max(greys) <= 160,
                  f"convert: a 1-pixel checkerboard shrunk to 16 x 16 is grey, not aliased ({min(greys)}-{max(greys)})")

    # GIF (lib/imagefmt.js): exact colours when there are 256 or fewer, else close; transparency on or off.
    def gif(name, size):
        im = load(name, "GIF", size)
        if im and getattr(im, "is_animated", False):
            check(False, f"convert: {name} has one frame")
        return im
    for name, ref, what in (("palette.gif", Image.open(src / "palette.tga"), "16 colours"),
                            ("grey.gif", Image.open(src / "grey.pgm"), "a PGM's greys"),
                            ("checker.gif", Image.open(src / "checker.png"), "black and white")):
        if im := gif(name, ref.size):
            check(list(im.convert("RGB").getdata()) == list(ref.convert("RGB").getdata()), f"convert: {name}: {what}, exactly")
    if im := gif("alpha.gif", (64, 48)):
        px = im.convert("RGBA")
        check(px.getpixel((8, 20))[3] == 0 and px.getpixel((50, 20)) == (200, 50, 50, 255) and len(im.getcolors()) <= 4,
              f"convert: PNG -> GIF keeps transparency and the colour ({px.getpixel((8, 20))}, {px.getpixel((50, 20))})")
    if im := gif("opaque.gif", (64, 48)):
        got, exp = list(im.convert("RGB").getdata()), list(want.getdata())
        err = sum(abs(a - b) for p, q in zip(got, exp) for a, b in zip(p, q)) / len(exp) / 3
        check(err < 8 and len(set(got)) <= 256, f"convert: PNG of {len(set(exp))} colours -> GIF: {len(set(got))}, off by {err:.2f} a channel")
    # -c and --no-dither.
    if im := gif("opaque-c16.gif", (64, 48)):
        got, exp = list(im.convert("RGB").getdata()), list(want.getdata())
        err = sum(abs(a - b) for p, q in zip(got, exp) for a, b in zip(p, q)) / len(exp) / 3
        check(len(set(got)) <= 16 and err < 24, f"convert -c 16: PNG -> GIF of {len(set(got))} colours, off by {err:.2f} a channel")
    if im := gif("opaque-c16-plain.gif", (64, 48)):
        # Without dithering, each source colour always becomes the same palette colour.
        got, exp = list(im.convert("RGB").getdata()), list(want.getdata())
        to = {}
        mixed = sum(to.setdefault(q, p) != p for p, q in zip(got, exp))
        check(len(set(got)) <= 16 and not mixed, f"convert -c 16 --no-dither: {len(set(got))} colours, {mixed} pixels mapped unlike others of their colour")
    if im := gif("palette-c16.gif", (64, 48)):
        ref = Image.open(src / "palette.tga")
        check(list(im.convert("RGB").getdata()) == list(ref.convert("RGB").getdata()), "convert -c 16: 16 colours stay exact")
    if im := gif("palette-c8.gif", (64, 48)):
        got = list(im.convert("RGB").getdata())
        check(len(set(got)) <= 8 and len(im.getpalette()) <= 8 * 3, f"convert -c 8: 16 colours -> {len(set(got))}, an {len(im.getpalette()) // 3}-entry palette")
    if im := gif("alpha-c2.gif", (64, 48)):
        px = im.convert("RGBA")
        check(px.getpixel((8, 20))[3] == 0 and len(im.getcolors()) <= 2 and len(im.getpalette()) <= 2 * 3,
              f"convert -c 2: transparent and one colour ({im.getcolors()})")
    if im := gif("alpha-qoi.gif", (40, 24)):
        got, exp = list(im.convert("RGBA").getdata()), ap
        bad = [i for i, (p, q) in enumerate(zip(got, exp)) if (p[3] == 255) != (q[3] >= 128) or p[3] not in (0, 255)]
        check(not bad, f"convert: QOI with alpha -> GIF: clear where alpha is under 128, solid elsewhere"
              + (f" (pixel {bad[0]}: {got[bad[0]]} vs {exp[bad[0]]})" if bad else ""))

    verify_tiffs(out, src, load, check)
    # OpenRaster and Krita: their merged image, not a layer.
    if im := load("from-ora.png", "PNG", (40, 24)):
        got, exp = list(im.convert("RGBA").getdata()), ap
        alpha_ok = all(a[3] == b[3] for a, b in zip(got, exp))
        off = max((abs(x - y) for p, q in zip(got, exp) if q[3] > 50 for x, y in zip(p, q)), default=0)
        check(alpha_ok and off <= 5, f"convert: an OpenRaster file -> its merged image as PNG (alpha exact: {alpha_ok}, colour off by {off} where alpha > 50)")
    if im := load("from-kra.png", "PNG", (64, 48)):
        check(list(im.convert("RGB").getdata()) == list(pattern(64, 48).getdata()), "convert: a Krita file -> its merged image as PNG, exactly")
    # Photoshop: the merged image of each colour mode and depth, against the numbers the fixture was made from.
    try:
        ref = Image.open(src / "psd-rgb.psd")
        ref.load()
        check(list(ref.convert("RGB").getdata()) == list(pattern(64, 48).getdata()), "PSD fixtures: Pillow reads psd-rgb.psd as the pattern")
    except Exception as e:
        check(False, f"PSD fixtures: Pillow can't read psd-rgb.psd ({e})")
    for name, (size, exp) in psd_expected().items():
        if im := load(f"from-{name.replace('.', '-')}.png", "PNG", size):
            got = list(im.convert("RGBA").getdata())
            alpha_ok = all(a[3] == b[3] for a, b in zip(got, exp))
            off = max((abs(x - y) for p, q in zip(got, exp) if q[3] > 50 for x, y in zip(p[:3], q[:3])), default=0)
            tol = 5 if name == "psd-alpha.psd" else 1 if name in ("psd-lab.psd", "psd-float.psd") else 0
            check(alpha_ok and off <= tol, f"convert: {name} -> PNG (alpha exact: {alpha_ok}, colour off by {off} at most)")
    if im := load("from-kra.jpg", "JPEG", (64, 48)):
        got, exp = list(im.getdata()), list(pattern(64, 48).getdata())
        err = sum(abs(a - b) for p, q in zip(got, exp) for a, b in zip(p, q)) / len(exp) / 3
        check(err < 4, f"convert: a Krita file -> JPEG (off by {err:.2f} a channel)")


def verify_tiffs(out: Path, src: Path, load, check):
    """TIFF in (each img/tif-*.tif and fax-*.tif as PNG) against Pillow's own decode, and TIFF out."""
    def flat(im):
        return list(im.get_flattened_data() if hasattr(im, "get_flattened_data") else im.getdata())

    def worst(got, exp, mask=None):
        return max((abs(a - b) for i, (p, q) in enumerate(zip(got, exp)) if mask is None or mask(i) for a, b in zip(p, q)), default=0)

    for p in sorted(src.glob("*.tif")):
        if p.stem == "tif-jp2":
            continue
        ref = Image.open(p)
        if p.stem == "tif-orient6":
            ref = ImageOps.exif_transpose(ref)
        if ref.mode.startswith("I;16"):
            ref = Image.frombytes("L", ref.size, bytes(round(v / 257) for v in flat(ref)))
        elif ref.mode == "F":
            ref = Image.frombytes("L", ref.size, bytes(round(min(1, max(0, v)) * 255) for v in flat(ref)))
        im = load(f"from-{p.stem}.png", "PNG", ref.size)
        if not im:
            continue
        got, exp = flat(im.convert("RGBA")), flat(ref.convert("RGBA"))
        if p.stem in ("tif-assoc", "tif-rgba"):
            # To PNG through the canvas, which premultiplies: a clear pixel's colour is gone, a nearly clear one's rough.
            alpha_ok = all(a[3] == b[3] for a, b in zip(got, exp))
            off = worst(got, exp, lambda i: exp[i][3] > 50)
            check(alpha_ok and off <= 5, f"convert: {p.name} (alpha) -> PNG (alpha exact: {alpha_ok}, colour off by {off} where alpha > 50)")
            continue
        tol = {"tif-jpeg": 4}.get(p.stem, 0)
        off = worst(got, exp)
        check(off <= tol, f"convert: {p.name} -> PNG matches Pillow's decode (off by {off} at most)")
    for name, ref in (("opaque.tif", pattern(64, 48).convert("RGBA")), ("alpha-qoi.tif", alpha_pattern(40, 24)),
                      ("tif-again.tif", pattern(64, 48).convert("RGBA"))):
        if im := load(name, "TIFF", ref.size):
            same = flat(im.convert("RGBA")) == flat(ref)
            check(same and im.info.get("compression") == "tiff_lzw" and im.mode == ("RGBA" if "alpha" in name else "RGB"),
                  f"convert: {name}: our LZW TIFF reads back exactly in Pillow ({im.mode}, {im.info.get('compression')})")
    if im := load("alpha-bg.tif", "TIFF", (64, 48)):
        check(im.mode == "RGB" and im.getpixel((8, 20)) == (0, 0, 128) and im.getpixel((50, 20)) == (200, 50, 50),
              f"convert -b: TIFF laid over a colour has no alpha ({im.mode}, {im.getpixel((8, 20))})")


# The MD5 of the samples (whole numbers, little-endian) ffmpeg decodes test/audio/* to.
AUDIO_MD5 = {
    "ref.flac": "2bd5e9124cbe4d48e9820a37781382a8", "ref24.flac": "b1258885ee4b27d21b1b615ea8426984", "six.flac": "209e30bc3769a6089d9966ff4a02c01f",
    "ulaw.wav": "7a83b16200281a339580907e681171e3", "alaw.wav": "cbcf7ac1c96183d6eefb1a7bf5326915",
}


def wav_file(channels: list, rate: int, width=2, code=1, sizes=None, riff=b"RIFF", first=b"") -> bytes:
    """A WAVE of `channels` (lists of numbers, a channel each); `sizes`: what its header claims, for (RIFF, data)."""
    if code == 3:
        data = b"".join(struct.pack("<f", v) for fr in zip(*channels) for v in fr)
    else:
        data = b"".join(int(v).to_bytes(width, "little", signed=True) for fr in zip(*channels) for v in fr)
    n = len(channels)
    fmt = struct.pack("<4sIHHIIHH", b"fmt ", 16, code, n, rate, rate * n * width, n * width, width * 8)
    whole, part = sizes or (4 + len(first) + len(fmt) + 8 + len(data), len(data))
    return riff + struct.pack("<I", whole) + b"WAVE" + first + fmt + b"data" + struct.pack("<I", part) + data


def tone(hz: float, rate: int, seconds: float, amp: float) -> list:
    return [amp * math.sin(2 * math.pi * hz * i / rate) for i in range(int(rate * seconds))]


def s24_channels() -> list:
    return [[round(v) for v in tone(hz, 44100, 0.5, 8000000)] for hz in (440, 660)]


def make_audio_fixtures(work: Path):
    d = work / "audio"
    d.mkdir()
    a = [round(v) for v in tone(441, 44100, 1, 16384)]
    (d / "quad.wav").write_bytes(wav_file([a, [0] * len(a), a, [-v for v in a]], 44100))
    rnd = random.Random(5)
    # Full-scale noise (stored plainly), an odd length, and quiet stretches.
    noise = [[rnd.randrange(-32768, 32768) if i % 20000 < 9000 else rnd.randrange(-3, 4) for i in range(30001)] for _ in range(2)]
    (d / "noise.wav").write_bytes(wav_file(noise, 44100))
    (d / "tone.wav").write_bytes(wav_file([tone(1000, 44100, 0.5, 0.5)], 44100, 4, 3))
    (d / "high.wav").write_bytes(wav_file([tone(15000, 44100, 0.5, 0.5)], 44100, 4, 3))
    (d / "loud.wav").write_bytes(wav_file([tone(100, 48000, 0.5, 1.5)], 48000, 4, 3))
    (d / "s32.wav").write_bytes(wav_file([[round(v) for v in tone(300, 8000, 0.5, 2e9)]], 8000, 4))
    (d / "hires.wav").write_bytes(wav_file([[round(v) for v in tone(300, 96000, 0.3, 8000000)]], 96000, 3))
    (d / "long.wav").write_bytes(wav_file([[round(v) for v in tone(hz, 44100, 5, 12000)] for hz in (220, 330)], 44100))
    low = [round(v) for v in tone(300, 8000, 0.5, 20000)]
    (d / "pipe.wav").write_bytes(wav_file([low], 8000, sizes=(0xFFFFFFFF, 0xFFFFFFFF)))
    (d / "rf64.wav").write_bytes(wav_file([low], 8000, sizes=(0xFFFFFFFF, 0xFFFFFFFF), riff=b"RF64",
                                          first=b"ds64" + struct.pack("<IQQQI", 28, 8000 + 72, 8000, 4000, 0)))
    (d / "short.wav").write_bytes(wav_file([low], 8000)[:44 + 2000])
    (d / "u8.au").write_bytes(struct.pack(">4sIIIII", b".snd", 24, 4000, 2, 8000, 1) + bytes((v >> 8) & 255 for v in low))
    frames = b"".join(v.to_bytes(3, "big", signed=True) for fr in zip(*s24_channels()) for v in fr)
    comm = struct.pack(">HIH", 2, 22050, 24) + bytes.fromhex("400eac44000000000000")  # 44100 as an 80-bit float
    body = b"COMM" + struct.pack(">I", 18) + comm + b"SSND" + struct.pack(">III", len(frames) + 8, 0, 0) + frames
    (d / "s24.aiff").write_bytes(b"FORM" + struct.pack(">I", 4 + len(body)) + b"AIFF" + body)
    box = lambda kind, *parts: struct.pack(">I", 8 + sum(map(len, parts))) + kind + b"".join(parts)
    hdlr = box(b"hdlr", bytes(8), b"vide", bytes(13))
    (d / "video.mp4").write_bytes(box(b"ftyp", b"isom\0\0\0\0") + box(b"moov", box(b"trak", box(b"mdia", hdlr))))


def wav_parts(data: bytes) -> dict:
    """A WAVE's chunks by name, checking that the sizes add up."""
    assert data[:4] == b"RIFF" and data[8:12] == b"WAVE" and struct.unpack("<I", data[4:8])[0] == len(data) - 8
    parts, p = {}, 12
    while p < len(data):
        n = struct.unpack("<I", data[p + 4:p + 8])[0]
        parts[data[p:p + 4].decode()] = data[p + 8:p + 8 + n]
        p += 8 + n + (n & 1)
    assert p == len(data)
    return parts


def verify_audio(work: Path, results: list):
    def check(ok, msg):
        results.append(f"{'PASS' if ok else 'FAIL'} {msg}")

    def load(name):
        try:
            return (work / f"audio-{name}").read_bytes()
        except OSError:
            check(False, f"audio: {name} was not uploaded")

    def ints(b, width):
        return [int.from_bytes(b[i:i + width], "little", signed=True) for i in range(0, len(b), width)]

    for name, md5 in AUDIO_MD5.items():
        if data := load(f"{name}.wav"):
            check(hashlib.md5(wav_parts(data)["data"]).hexdigest() == md5, f"audio: {name} decodes to the samples ffmpeg gets")
    for name, width in (("ref.flac", 2), ("ref24.flac", 3), ("quad.wav", 2), ("noise.wav", 2)):
        if not (flac := load(f"{name}.flac")):
            continue
        if name in AUDIO_MD5:
            want = AUDIO_MD5[name]
        else:
            want = hashlib.md5(wav_parts((work / "audio" / name).read_bytes())["data"]).hexdigest()
        info = flac[8:42]
        packed = int.from_bytes(info[10:18], "big")
        check(flac[:4] == b"fLaC" and info[18:].hex() == want and ((packed >> 36) & 31) + 1 == width * 8,
              f"audio: our FLAC of {name} has the MD5 of the samples in its header")
    left, right = s24_channels()
    want24 = [v for fr in zip(left, right) for v in fr]
    if data := load("s24.wav"):
        p = wav_parts(data)
        check(ints(p["data"], 3) == want24 and p["fmt "][:2] == b"\xfe\xff", "audio: 24-bit AIFF to WAV, every sample the same")
    if data := load("s24.aiff"):
        at = data.index(b"SSND") + 16
        got = [int.from_bytes(data[i:i + 3], "big", signed=True) for i in range(at, len(data), 3)]
        check(got == want24 and data[:4] == b"FORM" and struct.unpack(">I", data[4:8])[0] == len(data) - 8
              and data[20:38] == struct.pack(">HIH", 2, 22050, 24) + bytes.fromhex("400eac44000000000000"), "audio: 24-bit AIFF written, every sample the same")
    if (a := load("tags.wav")) and (b := load("untagged.wav")):
        check("Tést".encode() in wav_parts(a).get("LIST", b"") and "LIST" not in wav_parts(b), "audio: tags are kept in a WAV, and left out with --no-tags")
    if data := load("loud.wav"):
        got = ints(wav_parts(data)["data"], 2)
        check(max(got) == 32767 and min(got) == -32768, f"audio: float over full scale is clipped, not wrapped ({min(got)} to {max(got)})")
    tone16 = [round(v) for v in tone(441, 44100, 1, 16384)]
    if data := load("three.wav"):
        got = ints(wav_parts(data)["data"], 2)
        check(got[0::3] == tone16 and got[1::3] == tone16 and got[2::3] == [-v for v in tone16], "audio: without the empty channel, the others are untouched")
    if data := load("mono.wav"):
        got = ints(wav_parts(data)["data"], 2)
        off = max(abs(g - v / 2) for g, v in zip(got, tone16))
        check(len(got) == len(tone16) and off <= 1.5, f"audio: mono is the average of the two channels (off by {off} at most, with dither)")


def make_wasm(work: Path) -> None:
    """add.wasm -> add.wasm.js through tools/wasm2js.py, the same way ops will ship wasm."""
    (work / "add.wasm").write_bytes(ADD_WASM)
    subprocess.run([sys.executable, str(ROOT / "tools" / "wasm2js.py"), str(work / "add.wasm")],
                   check=True, stdout=subprocess.DEVNULL)


def csp_check_page(query: str) -> bytes:
    """A page with index.html's own <meta> CSP (GitHub Pages only has that one) that runs test/wasm-csp.js.
    ?nowasm drops 'wasm-unsafe-eval', ?noworker drops worker-src, to show the checks can fail."""
    html = (ROOT / "public" / "index.html").read_text()
    meta = re.search(r'<meta http-equiv="Content-Security-Policy"[^>]*>', html).group(0)
    if "nowasm" in query:
        meta = meta.replace(" 'wasm-unsafe-eval'", "")
    if "noworker" in query:
        meta = re.sub(r" worker-src [^;]*;", "", meta)
    return (f'<!doctype html><meta charset="utf-8">{meta}'
            '<script type="module" src="/test/wasm-csp.js"></script>').encode()


PROGRESS = []  # (when, what) zip-test.js has said of how far it is


def run_firefox(url, until=None, seconds=None):
    """Open url in a throwaway headless Firefox until `until` is set or `seconds` pass."""
    # Snap Firefox can't see /tmp, so keep the throwaway profile in its own area.
    snap_home = Path.home() / "snap" / "firefox" / "common"
    profile = Path(tempfile.mkdtemp(prefix="zipmedia-profile-", dir=snap_home if snap_home.is_dir() else None))
    ff = subprocess.Popen(
        ["firefox", "--headless", "--no-remote", "--profile", str(profile), url],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    try:
        if until is not None:
            if not until.wait(TIMEOUT):
                last = f"{PROGRESS[-1][1]} ({time.monotonic() - PROGRESS[-1][0]:.0f} s before)" if PROGRESS else "no checks"
                sys.exit(f"timed out after {TIMEOUT} s waiting for browser ({url})\nlast heard from zip-test.js: {last}")
        else:
            time.sleep(seconds)
    finally:
        ff.terminate()
        ff.wait(10)
        shutil.rmtree(profile, ignore_errors=True)


AREAS = json.loads((ROOT / "test" / "areas.json").read_text())


def pick_areas(words: list) -> list:
    """The areas the words on the command line name: an area, a command in it, or a group. None given: None, for everything."""
    groups = {a["group"] for a in AREAS.values() if "group" in a}
    if "--list" in words:
        for name, a in AREAS.items():
            print(f"{name:<11} {a.get('group', ''):<12} {' '.join(a['ops'])}".rstrip())
        sys.exit()
    picked = []
    for w in words:
        found = [n for n, a in AREAS.items() if n == w] or [n for n, a in AREAS.items() if a.get("group") == w or w in a["ops"]]
        if not found:
            sys.exit(f"no test area '{w}'. Areas: {', '.join(AREAS)}. Groups: {', '.join(sorted(groups))}. A command's name works too.")
        picked += [n for n in found if n not in picked]
    return picked or None


def cached_fixtures(work: Path) -> None:
    """The fixtures for a run of some areas: a copy of the ones made last time, unless the code or the tools that make them
    have changed. They're made in full, as one area's tests read another's files. A full run always makes new ones."""
    code = Path(__file__).read_text().split("\ndef run_firefox(")[0]
    code = re.sub(r"\ndef verify_.*?(?=\n(?:def|class|[A-Z_]+ =) )", "", code, flags=re.S)  # these make nothing
    tools = "zip 7zz 7z 7za xz zstd bzip2 lzip lzop cpio ar dpkg-deb pigz git genisoimage mkisofs mkzftree mksquashfs".split()
    modules = []
    for m in ("PIL", "brotli", "lz4"):
        try:
            modules.append(f"{m} {getattr(__import__(m), '__version__', '')}")
        except ImportError:
            pass
    wasm = (ROOT / "tools" / "wasm2js.py").read_text()
    key = hashlib.sha256(repr((code, wasm, sys.version, [shutil.which(t) for t in tools], modules)).encode()).hexdigest()[:16]
    cache = Path(os.environ.get("XDG_CACHE_HOME") or Path.home() / ".cache") / "zipmedia-tests"
    kept = cache / key
    if not kept.is_dir():
        cache.mkdir(parents=True, exist_ok=True)
        new = Path(tempfile.mkdtemp(prefix="new-", dir=cache))
        try:
            make_fixtures(new)
            make_audio_fixtures(new)
            for old in cache.glob("[0-9a-f]" * 16):
                shutil.rmtree(old, ignore_errors=True)
            new.rename(kept)
        except OSError:
            if not kept.is_dir():  # else another run got there first
                raise
        finally:
            shutil.rmtree(new, ignore_errors=True)
    subprocess.run(["cp", "-a", f"{kept}/.", str(work)], check=True)  # shutil.copytree refuses the named pipes


def main():
    areas = pick_areas(sys.argv[1:])
    wants = lambda *names: areas is None or any(n in areas for n in names)
    if not shutil.which("firefox"):
        sys.exit("firefox not found")
    work = Path(tempfile.mkdtemp(prefix="zipmedia-test-"))
    if areas is None:
        make_fixtures(work)
        make_audio_fixtures(work)
    elif areas != ["lazy"]:
        cached_fixtures(work)
    done, audio_done = threading.Event(), threading.Event()
    audio_result = {}
    browser_result = {}
    requested = []
    fetched = []  # requests the page's network frame made, with the headers that came with them

    class Handler(http.server.SimpleHTTPRequestHandler):
        def do_GET(self):
            requested.append(self.path.split("?")[0])
            if self.path.split("?")[0] == "/csp-check.html":
                body = csp_check_page(self.path)
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            if self.path.startswith("/cors/"):
                return self.cors()
            super().do_GET()

        def cors(self):
            """/cors/<fixture>: a fixture another site may read (Access-Control-Allow-Origin), for URL sources.
            ?cd=<name> adds a Content-Disposition naming it (exposed to the page). A missing one is a 404."""
            path, _, query = self.path.partition("?")
            fetched.append({"path": path, "origin": self.headers.get("Origin"), "referer": self.headers.get("Referer"),
                            "cookie": self.headers.get("Cookie")})
            f = work / unquote(path[len("/cors/"):])
            body = f.read_bytes() if f.is_file() else b"not found"
            self.send_response(200 if f.is_file() else 404)
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Last-Modified", "Mon, 06 May 2024 12:53:20 GMT")
            cd = dict(kv.split("=", 1) for kv in query.split("&") if "=" in kv).get("cd")
            if cd:
                self.send_header("Content-Disposition", f'attachment; filename="{unquote(cd)}"')
                self.send_header("Access-Control-Expose-Headers", "Content-Disposition")
            self.end_headers()
            self.wfile.write(body)

        def translate_path(self, path):
            path = path.split("?")[0]
            if path.startswith("/fixtures/"):
                return str(work / unquote(path[len("/fixtures/"):]))
            return super().translate_path(path)

        def do_POST(self):
            body = self.rfile.read(int(self.headers["Content-Length"]))
            if self.path == "/result":
                browser_result.update(json.loads(body))
                done.set()
            elif self.path == "/result-audio":
                audio_result.update(json.loads(body))
                audio_done.set()
            elif self.path == "/progress":
                PROGRESS.append((time.monotonic(), body.decode()))
            elif self.path.startswith("/upload/"):
                (work / self.path[len("/upload/"):]).write_bytes(body)
            self.send_response(204)
            self.end_headers()

        def log_message(self, *a):
            pass

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(Handler, directory=str(ROOT)))
    threading.Thread(target=server.serve_forever, daemon=True).start()

    base = f"http://127.0.0.1:{server.server_port}"
    try:
        # The sound tests have a page and a Firefox of their own, at the same time as the rest
        # (which mounts the audio op, as it does every other).
        pages = [("audio-test.html", audio_done)] if wants("audio") else []
        in_page = [a for a in areas or [] if a != "lazy"]
        if areas is None or in_page:
            pages.append(("zip-test.html" + (f"?only={','.join(in_page)}" if in_page else ""), done))
        with concurrent.futures.ThreadPoolExecutor() as pool:
            for job in [pool.submit(run_firefox, f"{base}/test/{page}", until=event) for page, event in pages]:
                job.result()
        bare, hashed = [], []
        if wants("lazy"):
            # Lazy loading: the bare page loads no op code; #unzip loads only unzip.
            requested.clear()
            run_firefox(f"{base}/public/index.html", seconds=8)
            bare = list(requested)
            requested.clear()
            run_firefox(f"{base}/public/index.html#unzip", seconds=8)
            hashed = list(requested)
    finally:
        server.shutdown()
    page_checks = []
    if wants("lazy"):
        page_checks += [
            ("/public/ops/registry.js" in bare, "page loads ops/registry.js"),
            (not any(p.startswith("/public/ops/") and p.endswith("/op.js") for p in bare),
             "bare page loads no op code until a command is run"),
            ("/public/ops/unzip/op.js" in hashed, "#unzip runs the unzip op"),
            ("/public/ops/zip/op.js" not in hashed, "#unzip does not load the zip op"),
            (not any(p.startswith("/public/net/") for p in bare + hashed), "the page loads no network frame until a URL is typed"),
        ]
    if wants("url"):
        page_checks += [
            (bool(fetched) and all(r["origin"] == "null" for r in fetched),
             f"URL: the network frame is sandboxed (Origin: null on {len(fetched)} requests)"),
            (bool(fetched) and not any(r["referer"] or r["cookie"] for r in fetched), "URL: no Referer or Cookie sent with a fetch"),
        ]

    results = list(browser_result.get("log", [])) + list(audio_result.get("log", []))
    results += [f"{'PASS' if ok else 'FAIL'} {msg}" for ok, msg in page_checks]
    if wants("zip"):
        for name in ("written.zip", "stored.zip", "many.zip"):
            p = work / name
            if p.exists():
                verify_written(p, name, results)
            else:
                results.append(f"FAIL {name} was not uploaded")
        for name, password, method in (("sealed.zip", "secret", "Deflate"), ("sealed-stored.zip", "sécret ✓", "Store")):
            verify_sealed(work / name, password, method, results)

    # What the browser wrote, checked here: the area that uploads it, and its checks.
    for area, *verifies in (
        ("gzip", verify_gzip), ("tar", verify_tar, verify_bundle), ("ar", verify_ar), ("cpio", verify_cpio), ("hash", verify_sums),
        ("textenc", verify_textenc), ("brotli", verify_brotli), ("zlib", verify_zlib), ("lz4", verify_lz4),
        ("images", verify_images, verify_frames, verify_animated, verify_sheets, verify_crops, verify_pdfs, verify_pages,
         verify_layers, verify_convert_layers),
        ("unpdf", verify_unpdf),
        ("pdfpages", verify_pdfpages),
        ("audio", verify_audio),
        ("video", verify_video),
    ):
        if wants(area):
            for verify in verifies:
                verify(work, results)
    report(work, results)


def report(work: Path, results: list):
    print("\n".join(results))
    fails = sum(r.startswith("FAIL") for r in results)
    skips = sum(r.startswith("SKIP") for r in results)
    print(f"\n{len(results) - fails - skips} passed, {fails} failed" + (f", {skips} skipped" if skips else ""))
    shutil.rmtree(work, ignore_errors=True)
    sys.exit(1 if fails else 0)


if __name__ == "__main__":
    main()
