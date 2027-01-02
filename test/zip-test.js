// Browser side of test/run_tests.py. Exercises lib/zip.js, core helpers and every op, then POSTs results.
import { createZip, readZip, zipParts, entryBlob, peekEntry } from '../public/lib/zip.js';
import { aesEncryptBlock, aesCtr, aesKeys, pbkdf2Sha1 } from '../public/lib/zipcrypt.js';
import { decodeText, hexDump, viewer } from '../public/core/viewer.js';
import { safePath, acceptsFiles, pickOp, openerFor, openersFor, opsFor, splitSet } from '../public/core/files.js';
import { describeFile } from '../public/lib/fileinfo.js';
import { OPS, GROUPS } from '../public/ops/registry.js';
import { gzip, gunzip, parseHeader, gunzipName, isGzip } from '../public/lib/gzip.js';
import { base64Encode, base64Decode, parseDataUrl, unbase64Name } from '../public/lib/base64.js';
import { openMp4, editMp4 } from '../public/lib/mp4.js';
import { stills } from '../public/core/stills.js';
import { videoInfo, videoText, trackTexts, parseTime, clockText, stillName, stillTimes } from '../public/lib/video.js';
import { sniffType, extForMime, sniffFile, decodedName } from '../public/lib/magic.js';
import { uuEncode, readUu, openUuEntry } from '../public/lib/uu.js';
import { hexEncode, hexDecode, hexFormat } from '../public/lib/hex.js';
import { readTar, openTarEntry, tarWalk, createTar, paxRecord, tarName, TAR_FORMATS } from '../public/lib/tar.js';
import { readAr, openArEntry, createAr, arNames, arName } from '../public/lib/ar.js';
import { readCpio, openCpioEntry, cpioWalk, createCpio, cpioName, cpioFormat } from '../public/lib/cpio.js';
import { readRpm, rpmLabel, isRpm } from '../public/lib/rpm.js';
import { base32Encode, base32Decode, ascii85Encode, ascii85Decode, qpEncode, qpDecode, urlEncode, urlDecode,
  ENCODINGS, detectEncoding, decodedTextName } from '../public/lib/textenc.js';
import { brotli, unbrotli, canBrotli, canUnbrotli } from '../public/lib/brotli.js';
import { zlib, unzlib, zlibInfo, isZlib, adler32, gitObject } from '../public/lib/zlib.js';
import { unxz, xzChunks, xzInfo, crc64, unxzName, isXz, lzmaInfo } from '../public/lib/xz.js';
import { isLzmaAlone } from '../public/lib/lzma.js';
import { unzstd, zstdChunks, zstdInfo, unzstdName, isZstd, xxh64 } from '../public/lib/zstd.js';
import { unlz4, lz4, lz4Info, unlz4Name, isLz4, xxh32, lz4Block } from '../public/lib/lz4.js';
import { uncompress, uncompressName, compressBits } from '../public/lib/compress.js';
import { unlzop, lzopInfo, unlzopName } from '../public/lib/lzop.js';
import { readXar, xarFile } from '../public/lib/xar.js';
import { readCab, openCabEntry, cabWalk, cabParts, cabSet } from '../public/lib/cab.js';
import { readLha, openLhaEntry } from '../public/lib/lha.js';
import { archiveInside } from '../public/lib/sfx.js';
import { readRar, openRarEntry, rarWalk, rarParts } from '../public/lib/rar.js';
import { unpbzx } from '../public/lib/pbzx.js';
import { unlzip, lzipInfo, unlzipName, isLzip, lzipDictSize } from '../public/lib/lzip.js';
import { compression } from '../public/lib/decompress.js';
import { read7z, open7zEntry, sevenZipWalk, folderStream, is7z } from '../public/lib/7z.js';
import { readIso, openIsoEntry, isIso, readDisc } from '../public/lib/iso.js';
import { listPdfImages, pdfImage } from '../public/lib/pdfimages.js';
import { openPdf, unlzw, Stream } from '../public/lib/pdfread.js';
import { pageList, pagePlan, pdfInfo, unpackPdfs, writePages } from '../public/lib/pdfpages.js';
import { readUdf, openUdfEntry } from '../public/lib/udf.js';
import { readSquashfs, squashfsFile, appImageOffset, isSquashfs, unpackBlock } from '../public/lib/squashfs.js';
import { lzo1xDecode } from '../public/lib/lzo.js';
import { NAME_PAGES, passwordBytes } from '../public/lib/codepage.js';
import { bunzip2, bunzip2Name, isBzip2 } from '../public/lib/bzip2.js';
import { inflate, salvage } from '../public/lib/inflate.js';
import { zipNameFor } from '../public/core/archive.js';
import { readStart, countBytes, streamToBlob } from '../public/core/streams.js';
import { streamReader, toStream } from '../public/lib/source.js';
import { offload, offloadStats, setOffloadThreshold } from '../public/lib/offload.js';
import { imageInfo, imageNotes, convertImage, canWrite, convertedName, tooBig, resizedSize, OUTPUTS, svgSize, sizedSvg, svgText, colourRgb, svgTooBig } from '../public/lib/image.js';
import { tokenize, quote, parseArgs, formatArgs, defaults, sameValue, optionHelp, completeArg, optionsForm } from '../public/core/options.js';
import { loadSettings, saveSettings, loadHistory, saveHistory, clearAll, loadPref } from '../public/core/store.js';
import { gridStats, cutMiddle, isImageName } from '../public/core/grid.js';
import { ALGOS, hasher, hashStream, toHex, formatSums, parseSums, sumsFileAlgo, parseExpected } from '../public/lib/hash.js';

const log = [];
let failed = 0;
const check = (ok, msg) => { log.push(`${ok ? 'PASS' : 'FAIL'} ${msg}`); if (!ok) failed++; progress(msg); };
// How far it has got, every 2 seconds at most, so that run_tests.py can say where a run that never ends stopped.
let told = 0;
function progress(msg) {
  if (performance.now() - told < 2000) return;
  told = performance.now();
  fetch('/progress', { method: 'POST', body: `${log.length} checks, ${failed} failed, at: ${msg}` }).catch(() => {});
}
const skip = (msg) => log.push(`SKIP ${msg}`);

const bytes = async (b) => new Uint8Array(await b.arrayBuffer());
const hexOf = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

/** `data` as a lib/source.js reader that can only be read once, in pieces of odd sizes. taken(): the bytes it has handed over. */
function onceReader(data) {
  let p = 0, n = 1;
  const stream = new ReadableStream({
    pull(ctl) {
      if (p >= data.length) { ctl.close(); return; }
      ctl.enqueue(data.slice(p, p + n));
      p += n;
      n = (n * 3 + 1) % 5003;
    },
  }, { highWaterMark: 0 });
  return { src: streamReader(stream, () => new Error('the stream is cut off')), taken: () => Math.min(p, data.length) };
}

const fx2 = async (n) => (await fetch(`/fixtures/${n}`)).blob();

// zip-test.html?only=viewer,tar runs just those areas (test/areas.json; run_tests.py sets it).
const ONLY = new URLSearchParams(location.search).get('only')?.split(',');
const wants = (area) => !ONLY || ONLY.includes(area);
const AREAS = await (await fetch('/test/areas.json')).json();
const areaOf = (op) => Object.keys(AREAS).find((a) => AREAS[a].ops.includes(op));

async function post(path, body) {
  await fetch(path, { method: 'POST', body });
}

async function readerTests(url, label, sample) {
  const zip = await (await fetch(url)).blob();
  const entries = await readZip(zip);
  const files = entries.filter((e) => !e.dir);
  check(files.length === sample.count, `${label}: ${files.length} files listed (expected ${sample.count})`);
  for (const name of sample.check) {
    const e = entries.find((x) => x.name === name);
    if (!e) { check(false, `${label}: missing ${name}`); continue; }
    const got = await bytes(await entryBlob(zip, e));
    const want = await bytes(await (await fetch(`/fixtures/src/${name}`)).blob());
    check(same(got, want), `${label}: ${name} content matches (${got.length} bytes, method ${e.method})`);
  }
}

async function run() {
  const manifest = await (await fetch('/fixtures/manifest.json')).json();

  if (wants('zip')) {
    // 1. Read zips made by Info-ZIP and Python.
    for (const z of manifest.zips) await readerTests(`/fixtures/${z.file}`, z.file, z);

    {
      const got = (await readZip(await fx2('modes.zip'))).map((e) => `${e.name} ${e.mode?.toString(8)}`).join(', ');
      check(got === 'run.sh 755, own.txt 600, windows.txt undefined, none.txt undefined, mac.sh 755', `readZip: permissions (${got})`);
    }

    // Names without the UTF-8 flag (lib/codepage.js).
    for (const z of manifest.nameZips) {
      const zip = await fx2(z.file);
      const entries = await readZip(zip, { names: z.page });
      const got = entries.map((e) => e.name);
      check(JSON.stringify(got) === JSON.stringify(z.names) && entries.every((e) => e.dir === e.name.endsWith('/')),
        `${z.file}: names (${got.join(', ')})`);
      check(new TextDecoder().decode(await bytes(await entryBlob(zip, entries.at(-1)))) === 'x\n', `${z.file}: the last entry extracts`);
    }

    {
      // A chosen page beats valid UTF-8 without the flag, but not the flag or Info-ZIP's Unicode field.
      const names = async (f, page) => (await readZip(await fx2(f), { names: page })).map((e) => e.name).join();
      check(await names('names-utf8-noflag.zip', 'cp1252') === 'cafÃ© âœ“.txt,å\u0090\u008då‰\u008d.txt', 'readZip: a chosen page is used for names without the UTF-8 flag');
      check((await names('names-7075.zip', 'cp866')).startsWith('名前.txt,'), "readZip: Info-ZIP's Unicode name beats a chosen page");
      const ids = OPS.find((o) => o.id === 'unzip').options[0].values.map(([id]) => id);
      check(ids.join() === ['auto', ...Object.keys(NAME_PAGES)].join(), 'unzip: the code pages in the registry are those in lib/codepage.js');
    }

    // Split zips (a.z01, …, a.zip): the parts end to end, with their sizes.
    {
      const msg = async (p) => { try { await p; return ''; } catch (e) { return e.message; } };
      const join = (blobs) => Object.assign(new Blob(blobs), { partSizes: blobs.map((b) => b.size) });
      for (const z of manifest.splitZips) {
        const parts = await Promise.all(z.parts.map(fx2)), n = parts.length, last = parts[n - 1];
        const zip = join(parts), entries = await readZip(zip), bad = [];
        for (const name of z.check) {
          const e = entries.find((x) => x.name === name);
          if (!e || !same(await bytes(await entryBlob(zip, e, undefined, { password: z.password })), await bytes(await fx2(name === 'big.bin' ? name : `src/${name}`)))) bad.push(name);
        }
        check(!bad.length && await zipParts(last) === n, `${z.name}: a split zip in ${n} parts, ${z.check.length} files match ${bad}`);
        const said = [await msg(readZip(join(parts.slice(1)))), await msg(readZip(new Blob(parts))), await msg(readZip(parts[0]))];
        check(said[0] === `this zip is in ${n} parts, and ${n - 1} are here` && said[1].startsWith(`this is a split zip with its ${n} parts joined into one file`) && said[2] === 'Not a zip file',
          `${z.name}: a part missing, parts joined without their sizes, the first part alone (${said.join(' | ')})`);
      }
      const [s] = manifest.splitZips, n = s.parts.length, last = await fx2(`${s.name}.zip`);
      const alone = await msg(readZip(last));
      check(alone.startsWith(`this is the last of the ${n} parts of a split zip: add the others too (.z01`), `readZip: the last part alone (${alone})`);
      const unsplit = await fx2('unsplit.zip');
      check(await zipParts(unsplit) === 1 && (await readZip(unsplit)).length > 0 && await sniffFile(unsplit) === 'zip' && await zipParts(new Blob(['no'])) === 0,
        'readZip: a zip that was to be split but fitted in one part');
      const d = [await describeFile(await fx2(s.parts[0])), await describeFile(join(await Promise.all(s.parts.map(fx2))))].map((x) => x.text);
      check(d[0] === 'the first part of a split Zip archive' && d[1].endsWith(`, in ${n} parts`), `describeFile: a split zip (${d.join(' | ')})`);
    }

    // 2. Corrupt data must be detected.
    {
      const zip = await (await fetch('/fixtures/corrupt.zip')).blob();
      const [e] = await readZip(zip);
      let threw = false;
      try { await entryBlob(zip, e); } catch { threw = true; }
      check(threw, 'corrupt.zip: CRC/inflate error detected');
    }
    {
      let threw = false;
      try { await readZip(new Blob(['not a zip at all'])); } catch { threw = true; }
      check(threw, 'non-zip input rejected');
    }
    {
      // bzip2 / LZMA / xz / zstd entries (the method zips in manifest.zips): unsupported methods are named,
      // corrupt data errors, and peek stops early.
      const msg = async (p) => { try { await p; return ''; } catch (e) { return e.message; } };
      const ppmd = await fx2('ppmd.zip');
      check(await msg(entryBlob(ppmd, (await readZip(ppmd))[0])) === 'a.txt: unsupported compression method 98 (PPMd)',
        'zip: unsupported method named (PPMd)');
      const cb = await fx2('corrupt-bzip2.zip');
      check((await msg(entryBlob(cb, (await readZip(cb))[0]))) !== '', 'zip: corrupt bzip2 entry detected');
      const methods = [];
      for (const z of manifest.zips.filter((x) => /^(python-(bzip2|lzma)|cli-|hand-)/.test(x.file))) {
        const zip = await fx2(z.file);
        const e = (await readZip(zip)).find((x) => x.name === 'hello.txt');
        const head = await peekEntry(zip, e, 11);
        methods.push(e.method);
        check(new TextDecoder().decode(head) === 'hello world', `${z.file}: peek at a method ${e.method} entry`);
      }
      check([12, 14, 95].every((m) => methods.includes(m)), `zip: method zips cover bzip2, LZMA and xz (${[...new Set(methods)]})`);
      if (manifest.inflates.some((x) => x.deflate64)) check(methods.includes(9), 'zip: the 7-Zip command line wrote a Deflate64 (9) zip');
    }
  }

  // 2b. Encrypted zips (lib/zipcrypt.js): ZipCrypto and WinZip AES, password "secret".
  if (wants('zip')) {
    const hex = (b) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
    const unhex = (h) => Uint8Array.from(h.match(/../g), (x) => parseInt(x, 16));
    const te = new TextEncoder();
    const pt = unhex('00112233445566778899aabbccddeeff');
    const fips = { 16: '69c4e0d86a7b0430d8cdb78070b4c55a', 24: 'dda97ca4864cdfe06eaf70a0ec0d7191', 32: '8ea2b7ca516745bfeafc49904b496089' };
    check(Object.entries(fips).every(([n, want]) => hex(aesEncryptBlock(Uint8Array.from({ length: +n }, (_, i) => i), pt)) === want),
      'zipcrypt: AES-128 / 192 / 256 match FIPS-197 appendix C');
    // RFC 6070 (PBKDF2-HMAC-SHA1).
    check(hex(pbkdf2Sha1(te.encode('password'), te.encode('salt'), 4096, 20)) === '4b007901b765489abead49d926f721d065a429c1'
      && hex(pbkdf2Sha1(te.encode('passwordPASSWORDpassword'), te.encode('saltSALTsaltSALTsaltSALTsaltSALTsalt'), 4096, 25))
        === '3d2eec4fe41c849b80c8d83662c0e44a8b291a964cf2f07038', 'zipcrypt: our PBKDF2 matches RFC 6070');
    const salt = te.encode('0123456789abcdef');
    const k = await aesKeys(te.encode('secret'), salt, 3);
    check(hex([...k.key, ...k.macKey, ...k.verifier]) === hex(pbkdf2Sha1(te.encode('secret'), salt, 1000, 66)),
      'zipcrypt: crypto.subtle PBKDF2 (aesKeys) and ours agree');
    const data = Uint8Array.from({ length: 5000 }, (_, i) => (i * 31) & 255);
    const whole = aesCtr(k.key)(data);
    const f = aesCtr(k.key);
    const parts = [];
    for (let p = 0, n = 1; p < data.length; p += n, n = (n * 3 + 1) % 97) parts.push(...f(data.subarray(p, p + n)));
    check(same(Uint8Array.from(parts), whole) && same(aesCtr(k.key)(whole), data), 'zipcrypt: AES-CTR in odd-sized chunks, and back');

    const msg = async (p) => { try { await p; return ''; } catch (e) { return `${e.password ?? ''}:${e.message}`; } };
    for (const z of manifest.cryptZips) {
      const zip = await fx2(z.file);
      const entries = await readZip(zip);
      const hello = entries.find((e) => e.name === 'hello.txt');
      check(hello.encrypted && hello.encryption === z.encryption && hello.method === z.method,
        `${z.file}: hello.txt is ${hello.encryption}, method ${hello.method} (expected ${z.encryption}, ${z.method})`);
      const none = await msg(entryBlob(zip, hello));
      const wrong = await msg(entryBlob(zip, hello, undefined, { password: 'Secret' }));
      check(none === `needed:hello.txt is encrypted (${z.encryption}): it needs the password` && wrong === 'wrong:hello.txt: wrong password',
        `${z.file}: no password / a wrong one (${none} / ${wrong})`);
      let ok = 0;
      for (const name of z.check) {
        const e = entries.find((x) => x.name === name);
        const want = name === 'plain.txt' ? te.encode('not secret\n') : await bytes(await fx2(`src/${name}`));
        if (e && same(await bytes(await entryBlob(zip, e, undefined, { password: 'secret' })), want)) ok++;
      }
      check(ok === z.check.length, `${z.file}: ${ok}/${z.check.length} files decrypt and match`);
      const head = await peekEntry(zip, hello, 11, { password: 'secret' });
      check(new TextDecoder().decode(head) === 'hello world', `${z.file}: peek at an encrypted entry`);
    }
    if (!manifest.cryptZips.some((z) => z.file.startsWith('cli-aes'))) skip('zip AES: fixtures need the 7-Zip command line (7zz or 7z)');
    {
      const zip = await fx2('hand-zc-utf8.zip');
      const [e] = await readZip(zip);
      check(same(await bytes(await entryBlob(zip, e, undefined, { password: 'sécret ✓' })), await bytes(await fx2('src/hello.txt'))),
        'zip: a non-ASCII ZipCrypto password (UTF-8)');
      // The same kind of password from Windows, in an old code page.
      for (const z of manifest.codepageZips) {
        const old = await fx2(z.file);
        const entries = await readZip(old);
        let ok = 0;
        for (const [i, x] of entries.entries()) {
          const got = await entryBlob(old, x, undefined, { password: z.password, page: z.page ?? undefined }).then((b) => b.text(), (err) => err.message);
          if (got === `file ${i}\n`) ok++;
        }
        check(ok === z.count && await msg(entryBlob(old, entries[0], undefined, { password: 'Ünrecht' }))
          === 'wrong:0.txt: wrong password. If it was set on Windows in another language, pick its code page with -O (-O cp866 for Russian, say)',
          `${z.file}: ${ok}/${z.count} files open with a non-ASCII password`);
        if (z.page) {
          const open = await Promise.all(entries.map((x) => entryBlob(old, x, undefined, { password: z.password }).then(() => 1, () => 0)));
          check(!open.includes(1), `${z.file}: the password needs the code page`);
        }
      }
      {
        const ru = await fx2('hand-zc-cp1251.zip');
        const m = await msg(entryBlob(ru, (await readZip(ru))[0], undefined, { password: 'Пароль', page: 'koi8-r' }));
        check(m === 'wrong:0.txt: wrong password. If it was set on Windows in a code page other than koi8-r, pick that one with -O',
          `zip: a wrong password in a chosen page names the page (${m})`);
      }
      // Characters only the Windows version of a page has, or that have two codes in it (checked against Python's cp949, cp950, and Microsoft's cp932).
      for (const [page, ch, want] of [['cp1252', 'Œ', '8c'], ['euc-kr', '갂', '8141'], ['euc-kr', '€', 'a2e6'], ['big5', '十', 'a451'],
        ['shift-jis', '髙', 'fbfc'], ['shift-jis', 'ｱ', 'b1'], ['gbk', '€', '80']]) {
        const got = Array.from(passwordBytes(ch, page)[0] ?? [], (c) => c.toString(16).padStart(2, '0')).join('');
        check(got === want, `passwordBytes: ${ch} in ${page} is ${want} (${got})`);
      }
      const strong = await fx2('strong.zip');
      const [s] = await readZip(strong);
      check(s.encryption === 'strong' && await msg(entryBlob(strong, s, undefined, { password: 'x' })) === ":a.txt: PKWARE strong encryption isn't supported",
        'zip: PKWARE strong encryption is named');
    }
    if (manifest.cryptZips.some((z) => z.file === 'ae1.zip')) {
      const bad = await fx2('ae1-badcrc.zip');
      const e = (await readZip(bad)).find((x) => x.name === 'hello.txt');
      const m = await msg(entryBlob(bad, e, undefined, { password: 'secret' }));
      check(m === 'wrong:hello.txt: CRC mismatch: a wrong password, or the archive is corrupt', `zip AE-1: the CRC is checked (${m})`);
      const t = await fx2('aes-tampered.zip');
      const te2 = (await readZip(t)).find((x) => x.name === 'hello.txt');
      const mt = await msg(entryBlob(t, te2, undefined, { password: 'secret' }));
      check(mt === ":hello.txt: the AES authentication code doesn't match: the archive is corrupt", `zip AE-2: a flipped byte fails the MAC (${mt})`);
      // xz stops at its own end: the MAC after it must still be checked. Flip the MAC's last byte.
      if (manifest.cryptZips.some((z) => z.file === 'cli-aes256-xz.zip')) {
        const xz = await fx2('cli-aes256-xz.zip');
        const x = (await readZip(xz)).find((f) => f.name === 'hello.txt');
        const raw = await bytes(xz);
        const lh = new DataView(raw.buffer, raw.byteOffset + x.offset, 30);
        raw[x.offset + 30 + lh.getUint16(26, true) + lh.getUint16(28, true) + x.compressedSize - 1] ^= 1;
        const mx = await msg(entryBlob(new Blob([raw]), x, undefined, { password: 'secret' }));
        check(mx === ":hello.txt: the AES authentication code doesn't match: the archive is corrupt", `zip AES over xz: a wrong MAC is caught (${mx})`);
      } else skip('zip AES over xz: this 7-Zip makes none');
      // In a worker: a big AES entry (over offload's threshold).
      const z = await fx2('cli-aes256.zip');
      const r = (await readZip(z)).find((x) => x.name === 'random.bin');
      const jobs = offloadStats.jobs + offloadStats.local;
      const t0 = performance.now();
      check(same(await bytes(await entryBlob(z, r, undefined, { password: 'secret' })), await bytes(await fx2('src/random.bin')))
        && offloadStats.jobs + offloadStats.local > jobs, `zip AES: a ${r.size}-byte entry through offload (${Math.round(performance.now() - t0)} ms)`);
    }
  }

  if (wants('zip')) {
    // 3. Write a zip from the source files; Python verifies it.
    const items = [];
    for (const name of manifest.sources) {
      const blob = await (await fetch(`/fixtures/src/${name}`)).blob();
      items.push({ name, file: new File([blob], name.split('/').pop(), { lastModified: Date.UTC(2024, 4, 6, 12, 30, 10) }) });
    }
    const out = await createZip(items, { compress: true });
    await post('/upload/written.zip', out);
    // Round trip through our own reader too.
    const back = await readZip(out);
    check(back.length === items.length, `round trip: ${back.length} entries`);
    for (const it of items) {
      const e = back.find((x) => x.name === it.name);
      check(e && same(await bytes(await entryBlob(out, e)), await bytes(it.file)), `round trip: ${it.name}`);
    }
    const stored = await createZip(items, { compress: false });
    await post('/upload/stored.zip', stored);

    // Encrypted (AES-256, AE-2): run_tests.py has 7-Zip read these.
    for (const [file, password, compress] of [['sealed.zip', 'secret', true], ['sealed-stored.zip', 'sécret ✓', false]]) {
      const seen = [];
      const z = await createZip(items, { compress, password, onProgress: (done, all) => seen.push([done, all]) });
      await post(`/upload/${file}`, z);
      const list = await readZip(z);
      let ok = 0;
      for (const it of items) {
        const x = list.find((f) => f.name === it.name);
        if (x?.encryption === 'AES-256' && x.crc === 0 && same(await bytes(await entryBlob(z, x, undefined, { password })), await bytes(it.file))) ok++;
      }
      check(ok === items.length, `${file}: ${ok}/${items.length} files decrypt and match`);
      const no = await entryBlob(z, list[0], undefined, { password: 'Secret' }).then(() => 'opened', (err) => err.password);
      check(no === 'wrong', `${file}: a wrong password is refused (${no})`);
      const all = 2 * items.reduce((n, it) => n + it.file.size, 0);
      check(seen.at(-1).join() === `${all},${all}` && seen.every(([d], i) => !i || d >= seen[i - 1][0]), `${file}: progress ends at the total (${seen.at(-1)})`);
    }
    {
      const twice = await createZip([1, 2].map((n) => ({ name: `${n}.txt`, file: new Blob(['the same text']) })), { password: 'x' });
      const raw = await bytes(twice), [a, b] = (await readZip(twice)).map((x) => hexOf(raw.subarray(x.offset + 30 + 5 + 11, x.offset + 30 + 5 + 11 + x.compressedSize)));
      check(a.length === b.length && a.slice(0, 32) !== b.slice(0, 32) && a.slice(36) !== b.slice(36), 'createZip: each file has its own salt, so the same text looks different');
      const err = (password) => createZip([], { password }).then(() => '', (e) => e.message);
      check(await err('') === 'the password is empty' && await err('é'.repeat(50)) === 'the password is too long: 100 bytes, and zip programs take up to 99'
        && await err('x'.repeat(99)) === '', 'createZip: an empty or too long password is refused');
    }

    // 4. >65535 entries forces the ZIP64 end-of-central-directory path.
    const many = [];
    for (let i = 0; i < 70000; i++) many.push({ name: `m/${i}.txt`, file: new Blob([`entry ${i}\n`]) });
    const manyZip = await createZip(many);
    await post('/upload/many.zip', manyZip);
    const manyBack = await readZip(manyZip);
    check(manyBack.length === 70000, `zip64 write+read: ${manyBack.length} entries`);
    const e = manyBack[69999];
    check(new TextDecoder().decode(await bytes(await entryBlob(manyZip, e))) === 'entry 69999\n', 'zip64: last entry content');

    // 5. Path sanitising.
    check(JSON.stringify(safePath('../../etc/passwd')) === '["etc","passwd"]', 'safePath strips ..');
    check(JSON.stringify(safePath('a\\b/./c:d')) === '["a","b","c_d"]', 'safePath backslash, ., bad chars');
  }

  // 6. Viewer: peek at the first bytes of an entry and show them as text or hex.
  if (wants('viewer')) {
    const zip = await (await fetch('/fixtures/python.zip')).blob();
    const entries = await readZip(zip);
    const get = (n) => entries.find((x) => x.name === n);
    const src = async (n) => bytes(await (await fetch(`/fixtures/src/${n}`)).blob());

    const hello = get('hello.txt');
    const peek = await peekEntry(zip, hello, 1000);
    check(hello.method === 8 && same(peek, (await src('hello.txt')).subarray(0, 1000)), 'peekEntry: first 1000 bytes of a deflated entry');
    check((await peekEntry(zip, get('empty.txt'), 1000)).length === 0, 'peekEntry: empty entry');
    const small = await peekEntry(zip, get('hello.txt'), 5);
    check(new TextDecoder().decode(small) === 'hello', 'peekEntry: limit smaller than a chunk');
    const bad = await (await fetch('/fixtures/corrupt.zip')).blob();
    let threw = false;
    try { await peekEntry(bad, (await readZip(bad))[0], 1000); } catch { threw = true; }
    check(threw, 'peekEntry: corrupt deflate data throws');

    check(decodeText(peek) === 'hello world\n'.repeat(1000).slice(0, 1000), 'decodeText: plain text');
    const split = await peekEntry(zip, get('split.txt'), 1000);
    check(decodeText(split) === 'a'.repeat(999), 'decodeText: drops a character cut off at the end');
    const uni = await peekEntry(zip, get('unicodé 名前.txt'), 1000);
    check(decodeText(uni)?.startsWith('héllo wörld ✓'), 'decodeText: UTF-8 text');
    check(decodeText(await peekEntry(zip, get('random.bin'), 1000)) === null, 'decodeText: random bytes are binary');
    check(decodeText(new Uint8Array([0x41, 0, 0x42])) === null, 'decodeText: NUL means binary');
    check(decodeText(new Uint8Array([0x41, 0xff, 0x42])) === null, 'decodeText: invalid UTF-8 means binary');

    const dump = hexDump(new TextEncoder().encode('PK\x03\x04 hello, world!!'));
    check(dump === '00000000  50 4b 03 04 20 68 65 6c  6c 6f 2c 20 77 6f 72 6c  |PK.. hello, worl|\n'
                + '00000010  64 21 21                                          |d!!|', 'hexDump format');

    const v = viewer();
    v.show('hello.txt', peek, hello.size);
    check(!v.el.hidden && v.mode === 'text' && v.content === decodeText(peek), 'viewer: text opens in text mode');
    check(v.el.textContent.includes('first 1,000 bytes of'), 'viewer: says only the start is shown');
    [...v.el.querySelectorAll('button')].find((b) => b.textContent === 'Hex').click();
    check(v.mode === 'hex' && v.content === hexDump(peek), 'viewer: switch to hex');
    v.show('random.bin', await peekEntry(zip, get('random.bin'), 1000), 300000);
    const textBtn = [...v.el.querySelectorAll('button')].find((b) => b.textContent === 'Text');
    check(v.mode === 'hex' && textBtn.disabled, 'viewer: binary opens in hex, text disabled');
    v.show('x.html', new TextEncoder().encode('<b>hi</b><script>x</script>'));
    check(v.content === '<b>hi</b><script>x</script>' && !v.el.querySelector('b, script'), 'viewer: content is never parsed as HTML');
    v.error('enc.txt', 'encrypted');
    check(!v.el.hidden && v.el.textContent.includes('encrypted'), 'viewer: shows errors');
    v.close();
    check(v.el.hidden, 'viewer: close');
  }

  // 6b. gzip / gunzip.
  if (wants('gzip')) {
    const fx = async (n) => (await fetch(`/fixtures/${n}`)).blob();
    const src = async (n) => bytes(await (await fetch(`/fixtures/src/${n}`)).blob());
    const unz = async (blob) => bytes(await new Response(gunzip(blob)).blob());
    const head = async (blob) => parseHeader(await bytes(blob.slice(0, 65536)));

    const named = await fx('named.txt.gz');
    const h = await head(named);
    check(h.name === 'hello.txt' && h.mtime?.getTime() === 1715000000 * 1000, `parseHeader: name and mtime (${h.name})`);
    check(same(await unz(named), await src('hello.txt')), 'gunzip: python-made .gz');
    const plain = await fx('plain.gz');
    check((await head(plain)).name === null && same(await unz(plain), await src('random.bin')), 'gunzip: no name in header');
    check(gunzipName('plain.gz', await head(plain)) === 'plain' && gunzipName('x.tgz', {}) === 'x.tar'
      && gunzipName('a.gz', { name: '../../evil' }) === 'evil' && gunzipName('README', {}) === 'README.out', 'gunzipName');
    let multi = null;
    try { multi = new TextDecoder().decode(await unz(await fx('multi.gz'))); } catch (e) { multi = `error: ${e.message}`; }
    check(multi === 'part one\npart two\n', `gunzip: multi-member .gz (${JSON.stringify(multi)})`);
    // Many members, each made by our own gzip(), plus trailing zeros (ignored, like gzip -d).
    const parts = [];
    for (let i = 0; i < 40; i++) parts.push(await new Response(gzip(new Blob([`member ${i}\n`.repeat(i * 50)]).stream())).blob());
    const many = await unz(new Blob([...parts, new Uint8Array(512)]));
    const want = Array.from({ length: 40 }, (_, i) => `member ${i}\n`.repeat(i * 50)).join('');
    check(new TextDecoder().decode(many) === want, 'gunzip: 40 members (some empty) + trailing zeros');
    const emptyLast = await unz(new Blob([parts[3], parts[0], new Uint8Array(100)]));
    check(new TextDecoder().decode(emptyLast) === 'member 3\n'.repeat(150), 'gunzip: empty last member + trailing zeros');
    const t0 = performance.now();
    const bg = await unz(await fx('bgzf-like.gz'));
    const ms = Math.round(performance.now() - t0);
    check(same(bg, await bytes(await fx('bgzf-like.txt'))) && ms < 20000, `gunzip: 129 members of 64 KB (bgzip-like) in ${ms} ms`);
    let progress = 0;
    await unz(await fx('multi.gz')).then(() => new Response(gunzip(named, { onBytes: (n) => { progress += n; } })).blob());
    check(progress === named.size, `gunzip: onBytes reaches the file size (${progress}/${named.size})`);
    let threw = false;
    try { await unz(await fx('badcrc.gz')); } catch { threw = true; }
    check(threw, 'gunzip: bad CRC detected');
    threw = false;
    try { await unz(new Blob([await fx('multi.gz'), await fx('badcrc.gz')])); } catch { threw = true; }
    check(threw, 'gunzip: bad CRC in a later member detected');
    threw = false;
    try { parseHeader(new TextEncoder().encode('not gzip at all')); } catch { threw = true; }
    check(threw, 'parseHeader: rejects non-gzip');

    // Our output: name + mtime in the header, round trip, and Python checks it (verify_gzip).
    const data = await src('unicodé 名前.txt');
    const big = new Blob(Array(50).fill(data));
    const gz = await new Response(gzip(big.stream(), { name: 'unicodé.txt', mtime: 1715000000 * 1000 })).blob();
    await post('/upload/written.gz', gz);
    const gh = await head(gz);
    check(gh.name === 'unicodé.txt' && gh.mtime?.getTime() === 1715000000 * 1000, 'gzip: writes name and mtime');
    check(same(await unz(gz), await bytes(big)), 'gzip: round trip');
    const noLatin = await new Response(gzip(new Blob(['x']).stream(), { name: '名前.txt' })).blob();
    check((await head(noLatin)).name === null && isGzip(await bytes(noLatin)), 'gzip: non-Latin-1 name left out');
    const empty = await new Response(gzip(new Blob([]).stream())).blob();
    check((await unz(empty)).length === 0, 'gzip: empty input');

    const start = await readStart(gunzip(named), 5);
    check(new TextDecoder().decode(start.bytes) === 'hello' && !start.done, 'readStart: first bytes, not done');
    const all = await readStart(new Blob(['abc']).stream(), 10);
    check(all.done && all.bytes.length === 3, 'readStart: short stream is done');
    let counted = 0;
    await new Response(new Blob(['12345']).stream().pipeThrough(countBytes((n) => { counted += n; }))).blob();
    check(counted === 5, 'countBytes');
    let msg = '';
    try { await streamToBlob(gunzip(await fx('badcrc.gz'))); } catch (e) { msg = e.message; }
    check(msg.startsWith('corrupt or cut-off gzip data'), `streamToBlob keeps the stream's error (${msg})`);
  }

  // 6i. brotli / unbrotli: the browser's native codec (Firefox 153+). .br fixtures from Python's brotli module.
  if (wants('brotli')) {
    const unb = async (blob) => bytes(await streamToBlob(unbrotli(blob.stream())));
    const err = async (fn) => { try { await fn(); } catch (e) { return e.message; } return ''; };
    if (!canUnbrotli()) {
      skip('brotli: this browser has no native brotli decoder');
      const m = await err(() => unbrotli(new Blob(['x']).stream()));
      check(m.includes("can't decompress brotli"), `unbrotli: says the browser can't do it (${m})`);
    } else if (!manifest.brotli) {
      skip('brotli: fixtures need the Python brotli module (pip install brotli)');
    } else {
      check(same(await unb(await fx2('hello.txt.br')), await bytes(await fx2('src/hello.txt'))), 'unbrotli: python-made .br');
      check(same(await unb(await fx2('random.bin.br')), await bytes(await fx2('src/random.bin'))), 'unbrotli: incompressible data');
      check((await unb(await fx2('empty.br'))).length === 0, 'unbrotli: empty');
      const cut = await err(async () => unb(await fx2('cut.br')));
      const junk = await err(async () => unb(await fx2('not.br')));
      check(cut === 'corrupt or cut-off brotli data' && junk === cut, `unbrotli: cut-off and non-brotli data rejected (${cut} / ${junk})`);
      // In odd-sized chunks, to cross every boundary in the native decoder's input.
      const raw = await bytes(await fx2('hello.txt.br'));
      const chunked = new ReadableStream({ start(c) { for (let i = 0; i < raw.length; i += 7) c.enqueue(raw.slice(i, i + 7)); c.close(); } });
      check(same(await bytes(await streamToBlob(unbrotli(chunked))), await bytes(await fx2('src/hello.txt'))), 'unbrotli: 7-byte chunks');
    }
    if (canBrotli()) {
      const text = new Blob([(await fx2('src/unicodé 名前.txt'))].concat(Array(49).fill(await fx2('src/unicodé 名前.txt'))));
      const br = await streamToBlob(brotli(text.stream()));
      check(br.size < text.size && (!canUnbrotli() || same(await unb(br), await bytes(text))), `brotli: compresses (${text.size} -> ${br.size}), round trip`);
      await post('/upload/written.br', br);
    } else {
      skip('brotli: this browser has no native brotli encoder');
      const m = await err(() => brotli(new Blob(['x']).stream()));
      check(m.includes("can't compress brotli"), `brotli: says the browser can't do it (${m})`);
    }
  }

  // 6i2. zlib / unzlib (lib/zlib.js): Python's zlib, pigz -z and git made the fixtures; what we write is checked by verify_zlib.
  if (wants('zlib')) {
    const unz = async (blob, opts) => bytes(await streamToBlob(unzlib(blob, opts)));
    const err = async (fn) => { try { await fn(); } catch (e) { return e.message; } return ''; };
    const a = adler32();
    a.update(new TextEncoder().encode('Wikipedia'));
    check(a.value() === 0x11e60398, `adler32: "Wikipedia" (${a.value().toString(16)})`);
    for (const x of manifest.zlibs) {
      const blob = await fx2(x.file);
      const head = await bytes(blob.slice(0, 2));
      const t = performance.now();
      let got, msg = '';
      try { got = await unz(blob); } catch (e) { msg = e.message; }
      const want = await bytes(await fx2(x.want));
      check(got && same(got, want) && (!x.level || zlibInfo(head).level === x.level),
        `unzlib: ${x.file} (${want.length} bytes, level ${zlibInfo(head).level}, ${Math.round(performance.now() - t)} ms) ${msg}`);
      if (x.git) check(gitObject(got.subarray(0, 32))?.type === x.git, `unzlib: ${x.file} is a git ${x.git} object`);
    }
    check(zlibInfo(await bytes((await fx2('window.zz')).slice(0, 2))).window === 512, 'zlibInfo: a 512-byte window (wbits 9)');
    const m = {};
    for (const n of ['cut.zz', 'corrupt.zz', 'badsum.zz', 'dict.zz', 'fake.zz', 'src/random.bin']) m[n] = await err(async () => unz(await fx2(n)));
    check(m['cut.zz'] === 'zlib data is cut off', `unzlib: cut off (${m['cut.zz']})`);
    check(m['corrupt.zz'].startsWith('corrupt'), `unzlib: a flipped byte is caught (${m['corrupt.zz']})`);
    check(m['badsum.zz'] === 'corrupt zlib data: the Adler-32 checksum does not match', `unzlib: wrong Adler-32 (${m['badsum.zz']})`);
    check(m['dict.zz'].includes('preset dictionary'), `unzlib: preset dictionary named (${m['dict.zz']})`);
    check(m['fake.zz'] !== '' && m['src/random.bin'] === 'not zlib data (no zlib header)', `unzlib: not zlib (${m['fake.zz']} / ${m['src/random.bin']})`);
    const big = await fx2('text9.zz');
    let progress = 0;
    await unz(big, { onBytes: (n) => { progress += n; } });
    check(progress === big.size, `unzlib: onBytes reaches the file size (${progress}/${big.size})`);
    let tp = 0;
    const tb = await fx2('trailing.zz');
    await unz(tb, { onBytes: (n) => { tp += n; } });
    check(tp === tb.size, `unzlib: onBytes reaches the end past trailing bytes (${tp}/${tb.size})`);
    const types = [];
    for (const n of ['hello.txt.zz', 'random.bin.zz', manifest.zlibs.find((x) => x.git).file, 'fake.zz', 'dict.zz', 'src/random.bin']) types.push(await sniffFile(await fx2(n)));
    check(types.join() === 'zlib,zlib,zlib,,,', `sniffFile: zlib only when it inflates (${types.join()})`);
    check(isZlib(new TextEncoder().encode('x^ not zlib')) && await sniffFile(new File(['x^ not zlib at all, just text'], 'a.txt')) === null,
      'sniffFile: text that passes the header check is not zlib');
    const text = new Blob(Array(50).fill(await fx2('src/unicodé 名前.txt')));
    const zz = await streamToBlob(zlib(text.stream()));
    check(zz.size < text.size && isZlib(await bytes(zz.slice(0, 2))) && same(await unz(zz), await bytes(text)), `zlib: compresses (${text.size} -> ${zz.size}), round trip`);
    await post('/upload/written.zz', zz);
  }

  // 6j. xz / lzma (lib/xz.js, lib/lzma.js): Python's lzma (liblzma) and the xz tool made the fixtures.
  if (wants('xz')) {
    const read = async (s) => bytes(await streamToBlob(s));
    const err = async (fn) => { try { await fn(); } catch (e) { return e.message; } return ''; };
    const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
    {
      // 8 bytes at a time, or not: the pieces it comes in don't matter.
      const data = await bytes(await fx2('src/random.bin'));
      const whole = crc64(), pieces = crc64(), single = crc64();
      whole.update(data);
      for (let p = 0, n = 1; p < data.length; p += n, n = (n * 3 + 1) % 97) pieces.update(data.subarray(p, p + n));
      for (let p = 0; p < data.length; p++) single.update(data.subarray(p, p + 1));
      check(same(whole.digest(), single.digest()) && same(pieces.digest(), single.digest()), 'crc64: whole, in odd pieces and byte by byte are the same');
    }
    const c = crc64();
    c.update(new TextEncoder().encode('123456789'));
    check(hex([...c.digest()].reverse()) === '995dc9bbdf1939fa', 'crc64: check value of "123456789"');
    for (const x of manifest.xzs) {
      const blob = await fx2(x.file);
      const t = performance.now();
      let got, msg = '';
      try { got = await read(unxz(blob)); } catch (e) { msg = e.message; }
      const want = await bytes(await fx2(x.want));
      check(got && same(got, want), `unxz: ${x.file} (${want.length} bytes, ${Math.round(performance.now() - t)} ms) ${msg}`);
      if (x.size !== null) {
        const info = await xzInfo(blob);
        check(info.size === x.size, `xzInfo: ${x.file} size ${info.size}, ${info.streams} stream(s), ${info.blocks} block(s), ${info.check}`);
      }
    }
    const info = async (n) => xzInfo(await fx2(n));
    check((await info('multi.xz')).streams === 2 && (await info('check-sha256.xz')).check === 'SHA-256'
      && (await info('check-none.xz')).check === 'no check' && (await info('empty.xz')).blocks === 0,
      'xzInfo: streams, check names, empty file');
    if (manifest.xzs.some((x) => x.file === 'blocks.xz')) check((await info('blocks.xz')).blocks === 5, 'xzInfo: 5 blocks (xz --block-size)');
    const lz = await lzmaInfo(await fx2('known.lzma'));
    check(lz.size === 100000 && (await lzmaInfo(await fx2('text.lzma'))).size === null, 'lzmaInfo: stored size, or unknown');
    let progress = 0;
    const tx = await fx2('text.xz');
    await read(unxz(tx, { onBytes: (n) => { progress += n; } }));
    check(progress === tx.size, `unxz: onBytes reaches the file size (${progress}/${tx.size})`);
    const m = {};
    for (const n of ['corrupt.xz', 'cut.xz', 'badcheck.xz', 'junk.xz', 'unknown-filter.xz', 'odd-start.xz']) m[n] = await err(async () => read(unxz(await fx2(n))));
    check(/^corrupt|check failed/.test(m['corrupt.xz']), `unxz: a flipped byte is caught (${m['corrupt.xz']})`);
    check(m['cut.xz'] === 'xz file is cut off', `unxz: cut off (${m['cut.xz']})`);
    check(m['badcheck.xz'] === 'xz CRC64 check failed: the data is corrupt', `unxz: wrong CRC64 (${m['badcheck.xz']})`);
    check(m['junk.xz'].startsWith('not xz data after the end'), `unxz: junk after the end (${m['junk.xz']})`);
    check(m['unknown-filter.xz'] === 'unknown xz filter 0xc' && m['odd-start.xz'] === 'corrupt xz file: ARM properties',
      `unxz: an unknown filter, and one with a bad start (${m['unknown-filter.xz']} / ${m['odd-start.xz']})`);
    // xzChunks: the same from a stream that can only be read once, in odd-sized pieces (decrypted data comes like that).
    const wrong = [];
    for (const x of manifest.xzs.filter((f) => f.size !== null)) {
      const want = await bytes(await fx2(x.want));
      const got = await read(toStream(xzChunks(onceReader(await bytes(await fx2(x.file))).src))).catch((e) => e.message);
      if (typeof got === 'string' || !same(got, want)) wrong.push(`${x.file}: ${typeof got === 'string' ? got : 'differs'}`);
    }
    check(!wrong.length, `xzChunks: the fixtures from a stream (${wrong.join('; ') || 'all the same'})`);
    for (const n of ['cut.xz', 'junk.xz']) {
      const got = await err(async () => read(toStream(xzChunks(onceReader(await bytes(await fx2(n))).src))));
      check(got === m[n], `xzChunks: ${n} gives the same error (${got})`);
    }
    {
      const data = await bytes(await fx2('text.xz'));
      const once = onceReader(data);
      await xzChunks(once.src).next();
      check(once.taken() < data.length / 2, `xzChunks: output starts before the input is all read (${once.taken()} of ${data.length} bytes)`);
    }
    const cutInfo = await err(async () => xzInfo(await fx2('cut.xz')));
    const notXz = await err(async () => read(unxz(await fx2('src/random.bin'))));
    check(cutInfo === 'xz file is cut off' && notXz === 'not an xz or lzma file', `xzInfo: cut off; unxz: not xz (${cutInfo} / ${notXz})`);
    const cutLzma = await err(async () => read(unxz(new Blob([(await bytes(await fx2('text.lzma'))).subarray(0, 50000)]))));
    check(cutLzma === 'lzma file is cut off' || cutLzma.startsWith('corrupt'), `unxz: cut-off .lzma (${cutLzma})`);
    const start = await readStart(unxz(await fx2('picture.xz')), 512);
    check(sniffType(start.bytes)?.ext === 'png' && !start.done, 'unxz: readStart sees the PNG inside');
    check(unxzName('a.txt.xz') === 'a.txt' && unxzName('x.txz') === 'x.tar' && unxzName('pic.xz', { ext: 'png' }) === 'pic.png'
      && unxzName('x.tlz') === 'x.tar' && unxzName('a.lzma') === 'a' && unxzName('data') === 'data.out', 'unxzName');
    const head = async (n) => new Uint8Array(await (await fx2(n)).slice(0, 14).arrayBuffer());
    check(isXz(await head('text.xz')) && isLzmaAlone(await head('text.lzma')) && isLzmaAlone(await head('known.lzma'))
      && !isLzmaAlone(await head('src/random.bin')) && !isLzmaAlone(await head('src/photo.jpg')) && !isLzmaAlone(await head('text.xz')),
      'isXz / isLzmaAlone');

    // Archives inside xz: untar / uncpio read them through lib/decompress.js.
    const txz = await fx2('python.tar.xz');
    const t = await readTar(txz);
    const hello = t.entries.find((e) => e.name === 'hello.txt');
    check(t.compressed === 'xz' && t.entries.filter((e) => e.kind === 'file').length === manifest.sources.length
      && same(await read(openTarEntry(txz, hello, { compressed: 'xz' })), await bytes(await fx2('src/hello.txt'))),
      'readTar: a .tar.xz (list, open one entry)');
    let walked = 0;
    for await (const { stream } of tarWalk(txz, { compressed: 'xz' })) if (stream) { await read(stream); walked++; }
    check(walked === manifest.sources.length, `tarWalk: one pass over a .tar.xz (${walked})`);
    if (manifest.cpios.length) {
      const cxz = await fx2('newc.cpio.xz');
      const c2 = await readCpio(cxz);
      const h2 = c2.entries.find((e) => e.name === 'hello.txt');
      check(c2.compressed === 'xz' && same(await read(openCpioEntry(cxz, h2, { compressed: 'xz' })), await bytes(await fx2('src/hello.txt'))),
        'readCpio: a .cpio.xz');
    }
    const types = [];
    for (const n of ['text.xz', 'python.tar.xz', 'text.lzma', 'known.lzma', 'src/random.bin']) types.push(await sniffFile(await fx2(n)));
    if (manifest.cpios.length) types.push(await sniffFile(await fx2('newc.cpio.xz')));
    check(types.join() === 'xz,tar.xz,lzma,lzma,' + (manifest.cpios.length ? ',cpio.xz' : ''), `sniffFile: xz, tar.xz, lzma, cpio.xz (${types.join()})`);
  }

  // 6k. zstd (lib/zstd.js): the zstd tool made the fixtures (none without it).
  if (!wants('zstd')) { /* not asked for */ }
  else if (!manifest.zstds.length) skip('zstd: the zstd tool is not installed, no fixtures');
  else {
    const read = async (s) => bytes(await streamToBlob(s));
    const err = async (fn) => { try { await fn(); } catch (e) { return e.message; } return ''; };
    const e = xxh64().digest();
    check(e.hi === 0xef46db37 && e.lo === 0x51d8e999, 'xxh64: check value of ""');
    for (const x of manifest.zstds) {
      const blob = await fx2(x.file);
      const t = performance.now();
      let got, msg = '';
      try { got = await read(unzstd(blob)); } catch (e) { msg = e.message; }
      const want = await bytes(await fx2(x.want));
      check(got && same(got, want), `unzstd: ${x.file} (${want.length} bytes, ${Math.round(performance.now() - t)} ms) ${msg}`);
      const info = await zstdInfo(blob);
      check(info.size === x.size, `zstdInfo: ${x.file} size ${info.size}, ${info.frames} frame(s), window ${info.window}`);
    }
    const info = async (n) => zstdInfo(await fx2(n));
    check((await info('multi.zst')).frames === 2 && (await info('skip.zst')).frames === 1 && (await info('sizes.zst')).frames === 15
      && (await info('text-nocheck.zst')).checksum === false && (await info('text.zst')).checksum === true,
      'zstdInfo: frames (skippable ones not counted), checksum flag');
    let progress = 0;
    const tz = await fx2('text-19.zst');
    await read(unzstd(tz, { onBytes: (n) => { progress += n; } }));
    check(progress === tz.size, `unzstd: onBytes reaches the file size (${progress}/${tz.size})`);
    const m = {};
    for (const n of ['corrupt.zst', 'cut.zst', 'badcheck.zst', 'junk.zst', 'dict.zst', 'bigwindow.zst']) {
      m[n] = await err(async () => read(unzstd(await fx2(n))));
    }
    check(/^corrupt|checksum failed/.test(m['corrupt.zst']), `unzstd: a flipped byte is caught (${m['corrupt.zst']})`);
    check(m['cut.zst'] === 'zstd file is cut off', `unzstd: cut off (${m['cut.zst']})`);
    check(m['badcheck.zst'] === 'zstd checksum failed: the data is corrupt', `unzstd: wrong checksum (${m['badcheck.zst']})`);
    check(m['junk.zst'].startsWith('not zstd data after the end'), `unzstd: junk after the end (${m['junk.zst']})`);
    check(m['dict.zst'] === "this zstd file needs a dictionary (id 7), which isn't supported", `unzstd: dictionary named (${m['dict.zst']})`);
    check(m['bigwindow.zst'].startsWith('this zstd file needs a 2048 MB window'), `unzstd: window limit (${m['bigwindow.zst']})`);
    // zstdChunks: the same from a stream that can only be read once, in odd-sized pieces (decrypted data comes like that).
    const wrong = [];
    for (const x of manifest.zstds) {
      const want = await bytes(await fx2(x.want));
      const got = await read(toStream(zstdChunks(onceReader(await bytes(await fx2(x.file))).src))).catch((e) => e.message);
      if (typeof got === 'string' || !same(got, want)) wrong.push(`${x.file}: ${typeof got === 'string' ? got : 'differs'}`);
    }
    check(!wrong.length, `zstdChunks: the fixtures from a stream (${wrong.join('; ') || 'all the same'})`);
    for (const n of ['cut.zst', 'junk.zst']) {
      const got = await err(async () => read(toStream(zstdChunks(onceReader(await bytes(await fx2(n))).src))));
      check(got === m[n], `zstdChunks: ${n} gives the same error (${got})`);
    }
    {
      const data = await bytes(await fx2('text.zst'));
      const once = onceReader(data);
      await zstdChunks(once.src).next();
      check(once.taken() < data.length / 2, `zstdChunks: output starts before the input is all read (${once.taken()} of ${data.length} bytes)`);
    }
    const cutInfo = await err(async () => zstdInfo(await fx2('cut.zst')));
    const notZstd = await err(async () => read(unzstd(await fx2('src/random.bin'))));
    check(cutInfo === 'zstd file is cut off' && notZstd === 'not a zstd file', `zstdInfo: cut off; unzstd: not zstd (${cutInfo} / ${notZstd})`);
    const start = await readStart(unzstd(await fx2('picture.zst')), 512);
    check(sniffType(start.bytes)?.ext === 'png' && !start.done, 'unzstd: readStart sees the PNG inside');
    check(unzstdName('a.txt.zst') === 'a.txt' && unzstdName('x.tzst') === 'x.tar' && unzstdName('pic.zst', { ext: 'png' }) === 'pic.png'
      && unzstdName('a.ZSTD') === 'a' && unzstdName('data') === 'data.out', 'unzstdName');
    const head = async (n) => new Uint8Array(await (await fx2(n)).slice(0, 4).arrayBuffer());
    check(isZstd(await head('text.zst')) && isZstd(await head('skip.zst')) && !isZstd(await head('src/random.bin')), 'isZstd');

    // Archives inside zstd: untar / uncpio read them through lib/decompress.js.
    const tzst = await fx2('python.tar.zst');
    const t = await readTar(tzst);
    const hello = t.entries.find((e) => e.name === 'hello.txt');
    check(t.compressed === 'zstd' && t.entries.filter((e) => e.kind === 'file').length === manifest.sources.length
      && same(await read(openTarEntry(tzst, hello, { compressed: 'zstd' })), await bytes(await fx2('src/hello.txt'))),
      'readTar: a .tar.zst (list, open one entry)');
    let walked = 0;
    for await (const { stream } of tarWalk(tzst, { compressed: 'zstd' })) if (stream) { await read(stream); walked++; }
    check(walked === manifest.sources.length, `tarWalk: one pass over a .tar.zst (${walked})`);
    if (manifest.cpios.length) {
      const czst = await fx2('newc.cpio.zst');
      const c2 = await readCpio(czst);
      const h2 = c2.entries.find((e) => e.name === 'hello.txt');
      check(c2.compressed === 'zstd' && same(await read(openCpioEntry(czst, h2, { compressed: 'zstd' })), await bytes(await fx2('src/hello.txt'))),
        'readCpio: a .cpio.zst');
    }
    const zdeb = await fetch('/fixtures/pkg-zstd.deb');
    if (zdeb.ok) {
      const blob = await zdeb.blob();
      const zd = (await readAr(blob)).entries.find((e) => e.name === 'data.tar.zst');
      const inner = zd && blob.slice(zd.offset, zd.offset + zd.size);
      const ztar = inner && await readTar(inner);
      const zhello = ztar?.entries.find((e) => e.name.endsWith('zm-test/hello.txt'));
      check(ztar?.compressed === 'zstd' && zhello && same(await read(openTarEntry(inner, zhello, { compressed: 'zstd' })), await bytes(await fx2('src/hello.txt'))),
        'pkg-zstd.deb (dpkg-deb -Zzstd): data.tar.zst opens with untar');
    } else skip('pkg-zstd.deb: dpkg-deb not installed or has no zstd');
    const types = [];
    for (const n of ['text.zst', 'python.tar.zst', 'skip.zst', 'src/random.bin']) types.push(await sniffFile(await fx2(n)));
    if (manifest.cpios.length) types.push(await sniffFile(await fx2('newc.cpio.zst')));
    check(types.join() === 'zst,tar.zst,zst,' + (manifest.cpios.length ? ',cpio.zst' : ''), `sniffFile: zst, tar.zst, cpio.zst (${types.join()})`);
  }

  // 6l. lz4 (lib/lz4.js): the Python lz4 module made the fixtures (none without it); what we write is checked by verify_lz4.
  if (!wants('lz4')) { /* not asked for */ }
  else if (!manifest.lz4s.length) skip('lz4: fixtures need the Python lz4 module (pip install lz4)');
  else {
    const read = async (s) => bytes(await streamToBlob(s));
    const err = async (fn) => { try { await fn(); } catch (e) { return e.message; } return ''; };
    const x32 = (s) => { const h = xxh32(); h.update(new TextEncoder().encode(s)); return h.digest(); };
    const parts = xxh32();
    for (const c of 'Nobody inspects the spammish repetition') parts.update(new TextEncoder().encode(c));
    check(x32('') === 0x02cc5d05 && x32('abc') === 0x32d153ff && x32('Nobody inspects the spammish repetition') === 0xe2293b2f
      && parts.digest() === 0xe2293b2f, 'xxh32: check values, and fed a byte at a time');
    for (const x of manifest.lz4s) {
      const blob = await fx2(x.file);
      const t = performance.now();
      let got, msg = '';
      try { got = await read(unlz4(blob)); } catch (e) { msg = e.message; }
      const want = await bytes(await fx2(x.want));
      check(got && same(got, want), `unlz4: ${x.file} (${want.length} bytes, ${Math.round(performance.now() - t)} ms) ${msg}`);
      const info = await lz4Info(blob);
      check(info.size === x.size, `lz4Info: ${x.file} size ${info.size}, ${info.frames} frame(s), blocks up to ${info.blockMax}`);
    }
    const info = async (n) => lz4Info(await fx2(n));
    const [multi, skipped, sizes, plain, four, legacy, cat] = await Promise.all(
      ['multi.lz4', 'skip.lz4', 'sizes.lz4', 'text.lz4', 'text-4mb.lz4', 'legacy.lz4', 'legacy-cat.lz4'].map(info));
    check(multi.frames === 2 && skipped.frames === 1 && sizes.frames === 12 && !plain.checksum && plain.linked && plain.blockMax === 65536
      && four.checksum && !four.linked && four.blockMax === 4 << 20 && legacy.legacy && legacy.frames === 1 && cat.frames === 2 && cat.legacy,
      'lz4Info: frames (skippable ones not counted), checksum, linked blocks, block size, legacy');
    let progress = 0;
    const tz = await fx2('text-hc.lz4');
    await read(unlz4(tz, { onBytes: (n) => { progress += n; } }));
    check(progress === tz.size, `unlz4: onBytes reaches the file size (${progress}/${tz.size})`);
    const m = {};
    for (const n of ['corrupt.lz4', 'cut.lz4', 'badcheck.lz4', 'badhc.lz4', 'badblock.lz4', 'junk.lz4', 'dict.lz4']) {
      m[n] = await err(async () => read(unlz4(await fx2(n))));
    }
    check(/^corrupt|checksum failed/.test(m['corrupt.lz4']), `unlz4: a flipped byte is caught (${m['corrupt.lz4']})`);
    check(m['cut.lz4'] === 'lz4 file is cut off', `unlz4: cut off (${m['cut.lz4']})`);
    check(m['badcheck.lz4'] === 'lz4 checksum failed: the data is corrupt', `unlz4: wrong checksum (${m['badcheck.lz4']})`);
    check(m['badhc.lz4'] === 'corrupt lz4 file: frame header checksum', `unlz4: wrong header checksum (${m['badhc.lz4']})`);
    check(m['badblock.lz4'] === 'lz4 block checksum failed: the data is corrupt', `unlz4: wrong block checksum (${m['badblock.lz4']})`);
    check(m['junk.lz4'].startsWith('not lz4 data after the end'), `unlz4: junk after the end (${m['junk.lz4']})`);
    check(m['dict.lz4'].includes('needs a dictionary'), `unlz4: dictionary named (${m['dict.lz4']})`);
    const cutInfo = await err(async () => lz4Info(await fx2('cut.lz4')));
    const notLz4 = await err(async () => read(unlz4(await fx2('src/random.bin'))));
    check(cutInfo === 'lz4 file is cut off' && notLz4 === 'not an lz4 file', `lz4Info: cut off; unlz4: not lz4 (${cutInfo} / ${notLz4})`);
    const start = await readStart(unlz4(await fx2('picture.lz4')), 512);
    check(sniffType(start.bytes)?.ext === 'png' && !start.done, 'unlz4: readStart sees the PNG inside');
    check(unlz4Name('a.txt.lz4') === 'a.txt' && unlz4Name('x.tlz4') === 'x.tar' && unlz4Name('pic.lz4', { ext: 'png' }) === 'pic.png'
      && unlz4Name('a.LZ4') === 'a' && unlz4Name('data') === 'data.out', 'unlz4Name');
    const head = async (n) => new Uint8Array(await (await fx2(n)).slice(0, 4).arrayBuffer());
    check(isLz4(await head('text.lz4')) && isLz4(await head('legacy.lz4')) && !isLz4(await head('src/random.bin')), 'isLz4');

    // Writing: every level round trips, through odd sizes (no match may start in a block's last 12 bytes).
    const text = await fx2('lz4-text.txt');
    const sizes2 = [0, 1, 12, 13, 17, 100, 65535, 65536, 70000];
    let rt = 0;
    for (const level of [1, 2, 9, 12]) for (const old of [false, true]) for (const n of sizes2) {
      const src = text.slice(0, n);
      if (same(await read(unlz4(await streamToBlob(lz4(src, { level, legacy: old })))), await bytes(src))) rt++;
    }
    check(rt === 4 * 2 * sizes2.length, `lz4: levels 1/2/9/12, frame and legacy, ${sizes2.length} sizes round trip (${rt})`);
    const t1 = performance.now();
    const fast = await streamToBlob(lz4(text));
    const t2 = performance.now();
    const nine = await streamToBlob(lz4(text, { level: 9 }));
    const t3 = performance.now();
    check(nine.size < fast.size && fast.size < text.size / 2,
      `lz4: compresses 3 MB of text (level 1: ${fast.size} in ${Math.round(t2 - t1)} ms, level 9: ${nine.size} in ${Math.round(t3 - t2)} ms)`);
    const fi = await lz4Info(fast);
    check(fi.size === text.size && fi.checksum && !fi.linked && fi.blockMax === 4 << 20, 'lz4: one frame, 4 MB independent blocks, size and checksum stored');
    const rnd = await fx2('src/random.bin');
    const rz = await streamToBlob(lz4(rnd));
    check(rz.size === rnd.size + 27 && same(await read(unlz4(rz)), await bytes(rnd)), `lz4: incompressible data is stored (${rnd.size} -> ${rz.size}: header 15, block size 4, end mark 4, checksum 4)`);
    const blk = lz4Block(new TextEncoder().encode('abcabcabcabcabcabcabcabcabcabc'));
    check(blk.length < 30, `lz4Block: one block (${blk.length} bytes)`);
    await post('/upload/written.lz4', fast);
    await post('/upload/written-9.lz4', nine);
    await post('/upload/written-random.lz4', rz);
    await post('/upload/written-legacy.lz4', await streamToBlob(lz4(await fx2('lz4-big.txt'), { legacy: true })));

    // Archives inside lz4: untar / uncpio read them through lib/decompress.js.
    const tlz = await fx2('python.tar.lz4');
    const t = await readTar(tlz);
    const hello = t.entries.find((e) => e.name === 'hello.txt');
    check(t.compressed === 'lz4' && t.entries.filter((e) => e.kind === 'file').length === manifest.sources.length
      && same(await read(openTarEntry(tlz, hello, { compressed: 'lz4' })), await bytes(await fx2('src/hello.txt'))),
      'readTar: a .tar.lz4 (list, open one entry)');
    if (manifest.cpios.length) {
      const clz = await fx2('newc.cpio.lz4');
      const c2 = await readCpio(clz);
      const h2 = c2.entries.find((e) => e.name === 'hello.txt');
      check(c2.compressed === 'lz4' && same(await read(openCpioEntry(clz, h2, { compressed: 'lz4' })), await bytes(await fx2('src/hello.txt'))),
        'readCpio: a .cpio.lz4 (legacy format)');
    }
    const types = [];
    for (const n of ['text.lz4', 'legacy.lz4', 'python.tar.lz4', 'src/random.bin']) types.push(await sniffFile(await fx2(n)));
    if (manifest.cpios.length) types.push(await sniffFile(await fx2('newc.cpio.lz4')));
    check(types.join() === 'lz4,lz4,tar.lz4,' + (manifest.cpios.length ? ',cpio.lz4' : ''), `sniffFile: lz4, tar.lz4, cpio.lz4 (${types.join()})`);
  }

  // 6l3. Unix compress (lib/compress.js): made by compress_z in run_tests.py, where gzip (and 7-Zip) read them back.
  if (wants('uncompress')) {
    const read = async (s) => bytes(await streamToBlob(s));
    const err = async (fn) => { try { await fn(); } catch (e) { return e.message; } return ''; };
    for (const x of manifest.compresses) {
      const blob = await fx2(x.file);
      const want = await bytes(await fx2(x.want));
      let got = null, msg = '', progress = 0;
      const t = performance.now();
      try { got = await read(uncompress(blob, { onBytes: (n) => { progress += n; } })); } catch (e) { msg = e.message; }
      check(got && same(got, want) && progress === blob.size && compressBits(await bytes(blob.slice(0, 3))) === x.bits,
        `uncompress: ${x.file} (${blob.size} -> ${want.length} bytes, up to ${x.bits} bits, ${Math.round(performance.now() - t)} ms) ${msg}`);
    }
    const m = {};
    for (const n of ['cut.Z', 'corrupt.Z', 'bits17.Z', 'src/random.bin']) m[n] = await err(async () => read(uncompress(await fx2(n))));
    m.short = await err(async () => read(uncompress(new Blob([new Uint8Array([0x1f, 0x9d])]))));
    check(m['corrupt.Z'] === 'corrupt .Z file: bad code near byte 4' && m['bits17.Z'] === 'corrupt .Z file: 17-bit codes (they go from 9 to 16)'
      && m['src/random.bin'] === 'not a .Z (Unix compress) file' && m.short === '.Z file is cut off', `uncompress: damaged files (${JSON.stringify(m)})`);
    // Cut inside a code, wherever it is; between two codes it can't be told.
    const whole = await bytes(await fx2('text-12.Z'));
    const tail = [];
    for (let k = 1; k <= 24; k++) tail.push(await err(async () => read(uncompress(new Blob([whole.subarray(0, 60000 - k)])))));
    check(m['cut.Z'] === '' || m['cut.Z'] === '.Z file is cut off', `uncompress: cut off (${m['cut.Z'] || 'between two codes'})`);
    check(tail.filter((x) => x === '.Z file is cut off').length === 8 && tail.every((x) => !x || x === '.Z file is cut off'), `uncompress: a 12-bit file cut inside a code: 1 byte in 3 (${tail.filter(Boolean).length} of 24)`);
    check(uncompressName('a.txt.Z') === 'a.txt' && uncompressName('x.tar.Z') === 'x.tar' && uncompressName('x.taz') === 'x.tar' && uncompressName('pic.Z', { ext: 'png' }) === 'pic.png'
      && uncompressName('a.z') === 'a' && uncompressName('data') === 'data.out', 'uncompressName');
    const tz = await fx2('python.tar.Z');
    const t = await readTar(tz);
    const hello = t.entries.find((e) => e.name === 'hello.txt');
    check(await compression(tz) === 'compress' && t.compressed === 'compress' && t.entries.filter((e) => e.kind === 'file').length === manifest.sources.length
      && same(await read(openTarEntry(tz, hello, { compressed: 'compress' })), await bytes(await fx2('src/hello.txt'))), 'readTar: a .tar.Z (list, open one entry)');
    const types = [];
    for (const n of ['text.Z', 'python.tar.Z', 'bits17.Z']) types.push(await sniffFile(await fx2(n)));
    if (manifest.cpios.length) {
      const cz = await fx2('newc.cpio.Z');
      const c = await readCpio(cz);
      check(c.compressed === 'compress' && same(await read(openCpioEntry(cz, c.entries.find((e) => e.name === 'hello.txt'), { compressed: 'compress' })), await bytes(await fx2('src/hello.txt'))),
        'readCpio: a .cpio.Z');
      types.push(await sniffFile(cz));
    }
    check(types.join() === 'Z,tar.Z,' + (manifest.cpios.length ? ',cpio.Z' : ''), `sniffFile: Z, tar.Z, cpio.Z; not 17 bits (${types.join()})`);
    const what = async (n) => (await describeFile(await fx2(n))).text;
    const d = [await what('text-12.Z'), await what('python.tar.Z'), await what('bits17.Z')];
    check(d.join(' | ') === 'Unix compress data (.Z), codes up to 12 bits | tar archive, compressed with compress | Unix compress data (.Z), damaged: 17-bit codes',
      `describeFile: compress (${d.join(' | ')})`);
  }

  // 6l4. lzop (lib/lzop.js): a real file, ones built by lzop_file in run_tests.py, and lzop's own when it's installed.
  if (wants('lzop')) {
    const read = async (s) => bytes(await streamToBlob(s));
    const err = async (fn) => { try { await fn(); } catch (e) { return e.message; } return ''; };
    if (!manifest.lzops.some((x) => x.file.startsWith('tool-'))) skip('lzop: the lzop tool is not installed (only the hand-built fixtures)');
    for (const x of manifest.lzops) {
      const blob = await fx2(x.file);
      const want = await bytes(await fx2(x.want));
      let got = null, info = null, msg = '', progress = 0;
      const t = performance.now();
      try { got = await read(unlzop(blob, { onBytes: (n) => { progress += n; } })); info = await lzopInfo(blob); } catch (e) { msg = e.message; }
      check(got && same(got, want) && progress === blob.size && info?.size === want.length && info.parts.length === x.parts
        && info.checksum === x.checksum && info.trailing === x.trailing,
        `unlzop: ${x.file} (${blob.size} -> ${want.length} bytes, ${Math.round(performance.now() - t)} ms) ${msg}`);
    }
    const [first] = (await lzopInfo(await fx2('real.lzo'))).parts;
    check(first.name === 'hello.txt' && first.method === 'LZO1X-999' && first.level === 9 && first.mtime.toISOString() === '2024-05-06T12:53:20.000Z',
      `lzopInfo: what lzop stored (${JSON.stringify(first)})`);
    const names = (await lzopInfo(await fx2('multi.lzo'))).parts.map((p) => p.name);
    check(names.join() === 'one.txt,none.txt,two.txt', `lzopInfo: several files (${names.join()})`);
    const wrong = {
      'badsum.lzo': 'lzop Adler-32 check failed: the data is corrupt', 'badcrc.lzo': 'lzop CRC-32 check failed: the data is corrupt',
      'badhead.lzo': 'corrupt lzop file: the header checksum does not match', 'cut.lzo': 'lzop file is cut off', 'noend.lzo': 'lzop file is cut off',
      'method.lzo': "lzop compression method 7 isn't supported (only LZO1X is)", 'newer.lzo': "this file needs lzop 2.01 or later, which isn't supported",
      'flags.lzo': "this lzop file uses header flags that aren't known", 'src/random.bin': 'not an lzop file', 'src/empty.txt': 'not an lzop file',
    };
    for (const [n, want] of Object.entries(wrong)) {
      const got = await err(async () => read(unlzop(await fx2(n))));
      // lzopInfo doesn't look at the data, so a wrong checksum there is unlzop's to find.
      const info = await err(async () => lzopInfo(await fx2(n)));
      check(got === want && info === (/^bad(sum|crc)/.test(n) ? '' : want), `unlzop: ${n} (${got} | ${info})`);
    }
    const big = await err(async () => read(unlzop(await fx2('badsize.lzo'))));
    check(big.startsWith('corrupt lzop file: block size, near byte '), `unlzop: a block over 64 MB (${big})`);
    check(unlzopName('a.txt.lzo') === 'a.txt' && unlzopName('x.tzo') === 'x.tar' && unlzopName('pic.lzo', { ext: 'png' }) === 'pic.png'
      && unlzopName('a.LZOP') === 'a' && unlzopName('data') === 'data.out', 'unlzopName');
    // Archives inside lzop: untar / uncpio read them through lib/decompress.js.
    const tz = await fx2('python.tar.lzo');
    const t = await readTar(tz);
    const hello = t.entries.find((e) => e.name === 'hello.txt');
    check(await compression(tz) === 'lzop' && t.compressed === 'lzop' && t.entries.filter((e) => e.kind === 'file').length === manifest.sources.length
      && same(await read(openTarEntry(tz, hello, { compressed: 'lzop' })), await bytes(await fx2('src/hello.txt'))), 'readTar: a .tar.lzo (list, open one entry)');
    const types = [];
    for (const n of ['text.lzo', 'python.tar.lzo']) types.push(await sniffFile(await fx2(n)));
    if (manifest.cpios.length) {
      const cz = await fx2('newc.cpio.lzo');
      const c = await readCpio(cz);
      check(c.compressed === 'lzop' && same(await read(openCpioEntry(cz, c.entries.find((e) => e.name === 'hello.txt'), { compressed: 'lzop' })), await bytes(await fx2('src/hello.txt'))),
        'readCpio: a .cpio.lzo');
      types.push(await sniffFile(cz));
    }
    check(types.join() === 'lzo,tar.lzo' + (manifest.cpios.length ? ',cpio.lzo' : ''), `sniffFile: lzo, tar.lzo, cpio.lzo (${types.join()})`);
    const what = async (n) => (await describeFile(await fx2(n))).text;
    const d = [await what('real.lzo'), await what('multi.lzo'), await what('python.tar.lzo'), await what('cut.lzo')];
    check(d.join(' | ') === 'lzop compressed data, LZO1X-999, was "hello.txt", 50 bytes uncompressed | lzop compressed data, LZO1X-1, 3 files, 18 bytes uncompressed | tar archive, lzop-compressed | lzop compressed data',
      `describeFile: lzop (${d.join(' | ')})`);
  }

  // 6l5. xar (lib/xar.js) and pbzx (lib/pbzx.js): real files, and ones built by xar_file / pbzx_file in run_tests.py.
  if (wants('xar')) {
    const read = async (s) => bytes(await streamToBlob(s));
    const err = async (fn) => { try { await fn(); } catch (e) { return e.message; } return ''; };
    for (const x of manifest.xars) {
      const blob = await fx2(x.file);
      const bad = [];
      let r = null;
      try {
        r = await readXar(blob);
        const files = r.entries.filter((e) => e.data);
        if (files.map((e) => e.name).sort().join('|') !== Object.keys(x.files).sort().join('|')) bad.push(`names: ${files.map((e) => e.name)}`);
        for (const e of files) {
          if (x.files[e.name] && !same(await read(xarFile(blob, e.data)), await bytes(await fx2(x.files[e.name])))) bad.push(e.name);
        }
        const others = Object.fromEntries(r.entries.filter((e) => e.link || e.special).map((e) => [e.name, e.link || e.special]));
        if (Object.keys(others).length !== Object.keys(x.others).length || Object.entries(x.others).some(([n, v]) => others[n] !== v)) bad.push(JSON.stringify(others));
      } catch (e) { bad.push(e.message); }
      check(!bad.length && r.checksum === x.checksum && !r.missing, `readXar: ${x.file}: ${Object.keys(x.files).length} files match, ${r?.checksum} checksum ${bad.join(', ')}`);
    }
    const s1 = await fx2('sha1.xar');
    const r1 = await readXar(s1);
    const nested = r1.entries.find((e) => e.name === 'dir/sub/nested.csv');
    check(r1.entries.filter((e) => e.dir).map((e) => e.name).join() === 'dir,dir/sub' && nested.mtime.toISOString() === '2024-05-06T12:53:20.000Z' && nested.mode === 0o644
      && r1.created.toISOString() === '2024-05-06T12:53:20.000Z' && r1.encodings.join() === 'gzip,bzip2' && !r1.signed && !r1.pkg, 'readXar: folders, times, modes, compression');
    check(same(await read(offload('xar', s1, nested.data, { size: nested.size })), await bytes(await fx2('src/dir/sub/nested.csv'))), 'xarFile: through the worker task');
    const start = await readStart(xarFile(s1, r1.entries.find((e) => e.name === 'hello.txt').data), 100);
    check(start.bytes.length === 100 && !start.done, 'xarFile: readStart stops early');
    const pkg = await readXar(await fx2('hello.pkg'));
    check(pkg.pkg && pkg.signed && !pkg.xip, 'readXar: a signed installer package');
    // A download that stopped: what's there is listed, and the rest says why it can't be read.
    const cutPkg = await fx2('cut.pkg');
    const cut = await readXar(cutPkg);
    check(cut.missing === 1 && cut.entries.length === pkg.entries.length
      && await err(async () => read(xarFile(cutPkg, cut.entries.find((e) => e.name.endsWith('Payload')).data))) === 'xar archive is cut off'
      && same(await read(xarFile(cutPkg, cut.entries[0].data)), await bytes(await fx2('xar-dist.txt'))), `readXar: cut off in the data (${cut.missing} missing)`);
    const wrong = {
      'badtocsum.xar': "corrupt xar archive: the table of contents doesn't match its checksum", 'cuttoc.xar': 'xar archive is cut off',
      'version.xar': "xar version 2 isn't supported (only version 1 is)", 'hugetoc.xar': 'the table of contents is too big to read (1048576 MB; the limit is 128 MB)',
      'smalltoc.xar': 'corrupt xar archive: the table of contents: it unpacks to more than the header says', 'badtoc.xar': /^corrupt xar archive: the table of contents/,
      'offset.xar': "corrupt xar archive: <offset> isn't a number", 'xml.xar': /^corrupt xar archive: the table of contents isn't valid XML, near character \d+$/,
      'doctype.xar': /isn't valid XML, near character 0$/, 'deep.xar': 'corrupt xar archive: folders more than 256 deep',
      'src/random.bin': 'not a xar archive', 'src/empty.txt': 'not a xar archive',
    };
    for (const [n, want] of Object.entries(wrong)) {
      const got = await err(async () => readXar(await fx2(n)));
      check(want instanceof RegExp ? want.test(got) : got === want, `readXar: ${n} (${got})`);
    }
    const wrongData = {
      'badsum.xar': 'SHA-1 check failed: the data is corrupt', 'badsum2.xar': 'SHA-1 check failed: the data is corrupt', 'short.xar': 'corrupt xar archive: a file unpacks to less than its size',
      'long.xar': 'corrupt xar archive: a file unpacks to more than its size', 'odd.xar': "packed with application/x-odd, which isn't supported",
    };
    for (const [n, want] of Object.entries(wrongData)) {
      const b = await fx2(n);
      const got = await err(async () => read(xarFile(b, (await readXar(b)).entries[0].data)));
      check(got === want, `xarFile: ${n} (${got})`);
    }
    // pbzx: the cpio inside a package's Payload.
    if (manifest.cpios.length) {
      const want = await bytes(await fx2('newc.cpio'));
      for (const n of ['payload.pbzx', 'chunks.pbzx', 'exact.pbzx']) {
        const b = await fx2(n);
        let progress = 0;
        const got = await read(unpbzx(b, { onBytes: (k) => { progress += k; } }));
        check(same(got, want) && progress === b.size, `unpbzx: ${n} (${b.size} -> ${got.length} bytes)`);
      }
      const p = await fx2('payload.pbzx');
      const c = await readCpio(p);
      check(c.compressed === 'pbzx' && same(await read(openCpioEntry(p, c.entries.find((e) => e.name === 'hello.txt'), { compressed: 'pbzx' })), await bytes(await fx2('src/hello.txt'))),
        'readCpio: a pbzx payload');
      check(await sniffFile(p) === 'cpio.pbzx' && (await describeFile(p)).text.endsWith(', pbzx-compressed'), `describeFile: ${(await describeFile(p)).text}`);
      const m = {};
      for (const n of ['cut', 'cutchunk', 'size', 'kind']) m[n] = await err(async () => read(unpbzx(await fx2(`${n}.pbzx`))));
      check(m.cut === 'pbzx data is cut off' && m.size === 'corrupt pbzx data: the chunk at byte 12 has the wrong size'
        && m.kind === "the pbzx chunk at byte 12 isn't xz, which is the only kind supported" && m.cutchunk === '', `unpbzx: damaged (${JSON.stringify(m)})`);
    } else skip('pbzx: no cpio to put in it');
    const types = [];
    for (const n of ['sha1.xar', 'hello.pkg', 'src/random.bin']) types.push(await sniffFile(await fx2(n)));
    check(types.join() === 'xar,xar,', `sniffFile: xar (${types.join()})`);
    const d = [];
    for (const n of ['real-two.xar', 'hello.pkg', 'badtocsum.xar']) d.push((await describeFile(await fx2(n))).text);
    check(d.join(' | ') === 'xar archive, 2 files | macOS installer package (xar archive), 3 files, signed | xar archive', `describeFile: xar (${d.join(' | ')})`);
  }

  // 6l6. cab (lib/cab.js, lib/lzx.js): built by cab_file and LzxPacker in run_tests.py, which 7-Zip and cabextract read back.
  if (wants('cab')) {
    const read = async (s) => bytes(await streamToBlob(s));
    const err = async (fn) => { try { await fn(); } catch (e) { return e.message; } return ''; };
    for (const x of manifest.cabs.files) {
      const blob = await fx2(x.file);
      const bad = [];
      let c = null;
      const t = performance.now();
      try {
        c = await readCab(blob);
        if (c.entries.map((e) => e.name).sort().join('|') !== Object.keys(x.files).sort().join('|')) bad.push(`names: ${c.entries.map((e) => e.name)}`);
        for await (const { entry, stream } of cabWalk(blob, c)) {
          if (!same(await read(stream), await bytes(await fx2(x.files[entry.name])))) bad.push(entry.name);
        }
      } catch (e) { bad.push(e.message); }
      check(!bad.length && c.methods.join() === x.methods && !c.problem && !c.missing, `readCab: ${x.file}: ${Object.keys(x.files).length} files match (${c?.methods}, ${Math.round(performance.now() - t)} ms) ${bad.join(', ')}`);
    }
    const lz = await fx2('lzx.cab');
    const lc = await readCab(lz);
    const csv = lc.entries.find((e) => e.name === 'dir/sub/nested.csv');
    check(same(await read(openCabEntry(lz, lc, csv)), await bytes(await fx2('src/dir/sub/nested.csv'))), 'openCabEntry: one file, from the middle of a folder');
    const start = await readStart(openCabEntry(lz, lc, csv), 100);
    check(start.bytes.length === 100 && !start.done, 'openCabEntry: readStart stops early');
    // One cab of a set: what's all here is read, the rest says why not.
    const pb = await fx2('part.cab');
    const part = await readCab(pb);
    const got = [];
    for await (const { entry, stream } of cabWalk(pb, part)) got.push(`${entry.name}=${stream ? new TextDecoder().decode(await read(stream)) : entry.special}`);
    check(part.part === 2 && part.prev === 'ONE.CAB' && part.next === 'THREE.CAB'
      && got.join() === 'before.txt=starts in another cab,after-it.txt=needs the cab before,whole.txt=whole.,first.txt=first,goes-on.txt=continues in another cab',
      `readCab: one of a set (${got.join()})`);
    // Sets, joined as the shell does: the cabs end to end, with their sizes.
    const join = (blobs) => Object.assign(new Blob(blobs), { partSizes: blobs.map((b) => b.size) });
    const sets = await Promise.all(manifest.cabs.sets.map((x) => Promise.all(x.parts.map(fx2))));
    for (const [i, x] of manifest.cabs.sets.entries()) {
      const blob = join(sets[i]), bad = [], n = x.parts.length;
      let c = null;
      try {
        c = await readCab(blob);
        if (c.entries.map((e) => e.name).sort().join('|') !== Object.keys(x.files).sort().join('|')) bad.push(`names: ${c.entries.map((e) => e.name)}`);
        if (c.entries.some((e) => e.special) || c.missing || c.problem || cabParts(c) !== `in ${n} parts`) bad.push(cabParts(c));
        for await (const { entry, stream } of cabWalk(blob, c)) if (!same(await read(stream), await bytes(await fx2(x.files[entry.name])))) bad.push(`walk: ${entry.name}`);
        for (const e of c.entries) if (!same(await read(openCabEntry(blob, c, e)), await bytes(await fx2(x.files[e.name])))) bad.push(e.name);
      } catch (e) { bad.push(e.message); }
      check(!bad.length && c.methods.join() === x.methods, `readCab: a set, ${x.parts[0]} and on ${bad.join(', ')}`);
    }
    {
      // Without one of its cabs: what's whole is right, and the rest says why not.
      const [mszip, lzx, mixed] = sets, { files } = manifest.cabs.sets[2];
      const say = async (...blobs) => {
        const blob = join(blobs), seen = [];
        try {
          const c = await readCab(blob);
          for await (const { entry, stream } of cabWalk(blob, c)) seen.push(!stream ? entry.special.split(' ')[0] : same(await read(stream), await bytes(await fx2(files[entry.name]))) ? 'ok' : 'wrong');
          return `${cabParts(c)}: ${seen.join(' ')}`;
        } catch (e) { return e.message; }
      };
      const got = [await say(...mixed.slice(0, 2)), await say(...mixed.slice(1)), await say(...mixed.slice(2, 4)), await say(mixed[0], mixed[2]), await say(mixed[1], mixed[0]), await say(mixed[0], mixed[1].slice(0, -900), ...mixed.slice(2))];
      const want = ['parts 1 to 2 of a set: ok continues', 'parts 2 to 5 of a set: starts starts ok ok ok ok', 'parts 3 to 4 of a set: starts continues',
        "these cabs aren't one set: part 1 is followed by part 3", "these cabs aren't one set: part 2 is followed by part 1", 'cab file is cut off'];
      check(want.join(' | ') === got.join(' | '), `readCab: a set with a part missing, cut off, or out of order (${got.join(' | ')})`);
      const other = await bytes(mszip[1]);
      other[32] ^= 1; // the set's id
      check(await say(mszip[0], new Blob([other])) === "these cabs aren't one set: part 1 is followed by part 2 of another", 'readCab: a cab of another set');
      // The same cab numbers, but another set's data: nothing is joined, so nothing is mixed up.
      const mixedUp = await readCab(join([mszip[0], lzx[1]]));
      check(mixedUp.entries.some((e) => e.special === 'continues in another cab') && mixedUp.entries.some((e) => e.special === 'starts in another cab') && mixedUp.folders.length === 2, 'readCab: cabs that only have the numbers of one set');
      const broken = await bytes(mixed[1]);
      broken[broken.length - 1] ^= 1;
      check((await say(mixed[0], new Blob([broken]), ...mixed.slice(2))).startsWith('cab checksum failed in block '), 'readCab: a set with a damaged cab');

      // Which cabs on the list are one set: by what their headers say.
      const f = (path, blob) => ({ path, file: new File([blob], path.slice(path.lastIndexOf('/') + 1)) });
      const on = (dir, blobs, name) => blobs.map((b, i) => f(`${dir}${name}${i + 1}.cab`, b));
      const list = on('a/', mszip, 'set-mszip'), twin = on('b/', mszip, 'set-mszip'), disks = mixed.map((b, i) => f(`disk${i + 1}/SET-MIXED${i + 1}.CAB`, b));
      const set = async (files, all) => { const s = await cabSet(files, all); return s && (s.missing ? `no ${s.missing}` : s.parts.map((p) => p.path.replace(/[^/\d]*(\d)\.cab$/i, '$1')).join(' ')); };
      const renamed = [list[0], f('a/set-mszip2 (1).cab', mszip[1]), ...list.slice(2)];
      const ran = [await set([list[2]], [...twin, ...list]), await set([list[3], list[0]], [...list].reverse()), await set([disks[4]], [...list, ...disks]),
        await set([list[0], list[3]], [list[0], list[3], list[2]]), await set([list[3]], [list[3], list[0]]), (await cabSet([renamed[3]], renamed))?.parts.length];
      check(ran.join(' | ') === 'a/1 a/2 a/3 a/4 | a/1 a/2 a/3 a/4 | disk1/1 disk2/2 disk3/3 disk4/4 disk5/5 | no set-mszip2.cab | a/4 | 4', `cabSet: the cabs of one set (${ran.join(' | ')})`);
      const none = [await set([f('lzx.cab', lz)]), await set([list[0], f('a.txt', new Blob(['hello']))]), await set([list[0], twin[0]]), await set([])];
      check(none.every((x) => x === null), `cabSet: not cabs of one set (${none.join(' | ')})`);
    }
    {
      const { entries } = await readCab(await fx2('lzx.cab'));
      check(entries.every((e) => e.mtime?.getTime() === new Date(2024, 4, 6, 12, 53).getTime()), `cab: dates (${entries[0].mtime})`);
    }
    const readAll = async (n) => { const b = await fx2(n); const c = await readCab(b); return read(openCabEntry(b, c, c.entries[0])); };
    const wrong = {
      'badsum.cab': 'cab checksum failed in block 1 of 1: the data is corrupt', 'cut.cab': 'cab file is cut off', 'cuthead.cab': 'cab file is cut off',
      'badzip.cab': 'corrupt cab file: an MSZIP block without its "CK"', 'size.cab': 'corrupt cab file: an MSZIP block is bigger than it says',
      'badlzx.cab': /^corrupt LZX data: /, 'quantum.cab': "Quantum compression isn't supported", 'version.cab': "cab version 2.3 isn't supported (only version 1 is)",
      'folder.cab': "corrupt cab file: a file in a folder that isn't there", 'src/random.bin': 'not a cab file', 'src/empty.txt': 'not a cab file',
    };
    for (const [n, want] of Object.entries(wrong)) {
      const msg = await err(() => readAll(n));
      check(want instanceof RegExp ? want.test(msg) : msg === want, `cab: ${n} (${msg})`);
    }
    check((await readCab(await fx2('cut.cab'))).missing === 20 && (await readCab(await fx2('quantum.cab'))).problem === "Quantum compression isn't supported",
      'readCab: a cab that is cut off, or packed with Quantum, is still listed');
    // Damaged LZX data with no checksum to catch it: an error or wrong bytes, never a hang or a crash.
    const clean = new Uint8Array(await (await fx2('lzx-15.cab')).arrayBuffer());
    const at = new DataView(clean.buffer).getUint32(36, true);
    const kinds = new Set();
    for (let i = 0; i < 40; i++) {
      const b = clean.slice();
      b.fill(0, at, at + 4); // the first block's checksum: none
      b[at + 8 + i * 37] ^= 1 << (i % 8);
      const blob = new Blob([b]);
      const c = await readCab(blob);
      kinds.add((await err(() => read(openCabEntry(blob, c, c.entries[0])))).split(':')[0]);
    }
    check([...kinds].every((k) => k === '' || k === 'corrupt LZX data' || k.startsWith('cab checksum failed')) && kinds.has('corrupt LZX data'), `LzxDecoder: 40 damaged copies (${[...kinds].join(' / ')})`);
    check(await sniffFile(lz) === 'cab', 'sniffFile: cab');
    const d = [];
    for (const n of ['lzx.cab', 'part.cab', 'cuthead.cab']) d.push((await describeFile(await fx2(n))).text);
    d.push((await describeFile(join(sets[1]))).text);
    check(d.join(' | ') === `Microsoft Cabinet archive (.cab), ${lc.entries.length} files, LZX | Microsoft Cabinet archive (.cab), 5 files, stored, part 2 of a set | Microsoft Cabinet archive (.cab) | Microsoft Cabinet archive (.cab), 3 files, LZX, in 3 parts`,
      `describeFile: cab (${d.join(' | ')})`);
  }

  // 6l7. LHA (lib/lha.js): built by lha_entry and LhaPacker in run_tests.py, which 7-Zip and lhasa read back.
  if (wants('lha')) {
    const read = async (s) => bytes(await streamToBlob(s));
    const err = async (fn) => { try { await fn(); } catch (e) { return e.message; } return ''; };
    for (const x of manifest.lhas) {
      const blob = await fx2(x.file);
      const bad = [];
      let a = null;
      const t = performance.now();
      try {
        a = await readLha(blob);
        if (a.entries.map((e) => e.name).join('|') !== Object.keys(x.files).join('|')) bad.push(`names: ${a.entries.map((e) => e.name)}`);
        for (const e of a.entries) if (!same(await read(openLhaEntry(blob, e)), await bytes(await fx2(x.files[e.name])))) bad.push(e.name);
      } catch (e) { bad.push(e.message); }
      check(!bad.length && a.methods.join() === x.methods && !a.problem && !a.missing, `readLha: ${x.file}: ${Object.keys(x.files).length} files match (${Math.round(performance.now() - t)} ms) ${bad.join(', ')}`);
    }
    const nb = await fx2('names.lzh');
    {
      // Level 2 has Unix time, level 1 DOS's, which is local; an extended header's goes over it.
      const dated = async (n) => (await readLha(await fx2(n))).entries.map((e) => `${e.name} ${e.mtime?.getTime()}`);
      const dos = new Date(2024, 4, 6).getTime();
      const got = [(await dated('lh5.lzh'))[0], (await dated('lh7.lzh'))[0], (await dated('stored.lzh'))[0], ...await dated('dates.lzh')].join(', ');
      check(got === `hello.txt 1715000000000, hello.txt ${dos}, a.txt 1715000000000, windows 1600000001000, unix 1600000003000, none ${dos}, short ${dos}`, `lha: dates (${got})`);
    }
    const names = await readLha(nb);
    const got = [];
    for (const e of names.entries) got.push(`${e.name}${e.dir ? ' (folder)' : e.link ? ` -> ${e.link}` : e.special ? ` (${e.special})` : `=${new TextDecoder().decode(await read(openLhaEntry(nb, e))).trim()}`}`);
    const want = ['DIR/DOS.TXT=hi', 'ソフト/表.txt=hi', 'Größe=hi', 'empty/ (folder)', 'old-empty/ (folder)', 'link -> dir/target', 'abs.txt=hi',
      'new.bin (lhx: not supported)', "lhark.bin (LHARK's lh7: not supported)", 'last.txt=hi'];
    check(got.join('|') === want.join('|') && !names.problem, `readLha: names, folders, links and every header level (${got.join('|')})`);
    const readAll = async (n) => { const b = await fx2(n); const a = await readLha(b); return read(openLhaEntry(b, a.entries[0])); };
    const wrong = {
      'badcrc.lzh': 'CRC check failed: the data is corrupt', 'short.lzh': "corrupt LHA archive: a file's data ends early", 'cuthead.lzh': 'LHA archive is cut off',
      'badhead.lzh': 'corrupt LHA archive: a header fails its checksum', 'badhead0.lzh': 'corrupt LHA archive: a header fails its checksum',
      'stored.lzh': 'corrupt LHA archive: a stored file has two sizes', 'src/random.bin': 'not an LHA archive', 'src/empty.txt': 'empty file',
    };
    for (const [n, w] of Object.entries(wrong)) {
      const msg = await err(() => readAll(n));
      check(msg === w, `LHA: ${n} (${msg})`);
    }
    const cut = await readLha(await fx2('cut.lzh')), second = await readLha(await fx2('second.lzh'));
    check(cut.missing === 10 && cut.entries.map((e) => e.special).join() === ',cut off' && second.entries.length === 1 && second.problem === 'corrupt LHA archive: a header fails its checksum',
      'readLha: what comes before the damage is still listed');
    // Damaged data: an error, never a hang, a crash or wrong bytes.
    const kinds = new Set();
    for (const n of ['lh1.lzh', 'lh5.lzh', 'lh7.lzh']) {
      const clean = await bytes(await fx2(n));
      const e = (await readLha(new Blob([clean]))).entries.find((x) => x.name === 'text.txt');
      for (let i = 0; i < 15; i++) {
        const b = clean.slice();
        b[e.offset + i * i * 37] ^= 1 << (i % 8);
        kinds.add((await err(() => read(openLhaEntry(new Blob([b]), e)))).split(':')[0]);
      }
    }
    check([...kinds].every((k) => k === 'corrupt LHA archive' || k === 'CRC check failed') && kinds.size === 2, `lhaData: 45 damaged copies (${[...kinds].join(' / ')})`);
    const before = offloadStats.jobs;
    const lb = await fx2('lh5.lzh');
    const viaWorker = await read(openLhaEntry(lb, (await readLha(lb)).entries.find((e) => e.name === 'text.txt')));
    check(offloadStats.jobs === before + 1 && same(viaWorker, await bytes(await fx2('lha-text.txt'))), 'openLhaEntry: the same in a worker');
    check(await sniffFile(lb) === 'lzh' && await sniffFile(nb) === 'lzh' && await sniffFile(new Blob(['xx-lhasa- is a city in Tibet'])) === null, 'sniffFile: lzh');
    const d = [];
    for (const n of ['lh5.lzh', 'names.lzh', 'cuthead.lzh']) d.push((await describeFile(await fx2(n))).text);
    check(d.join(' | ') === `LHA archive (.lzh), ${Object.keys(manifest.lhas[0].files).length} files, lh5 | LHA archive (.lzh), 8 files, lh0 + lhx + lh7 | LHA archive (.lzh)`, `describeFile: LHA (${d.join(' | ')})`);
  }

  // 6l8. RAR (lib/rar.js, lib/unrar.js, lib/ppmd.js): RARLAB's own archives in test/rar, and make_rar_fixtures in run_tests.py.
  if (wants('rar')) {
    const read = async (s) => bytes(await streamToBlob(await s));
    const err = async (fn) => { try { await fn(); } catch (e) { return e.message; } return ''; };
    const md5 = async (s) => (await hashStream(await s, ['md5'])).md5;
    for (const [file, [version, methods, files]] of Object.entries(manifest.rars.files)) {
      const blob = await fx2(file);
      const bad = [], names = Object.keys(files);
      const t = performance.now();
      try {
        const a = await readRar(blob);
        const mine = a.entries.filter((e) => e.data);
        if (mine.map((e) => e.name).sort().join('|') !== [...names].sort().join('|')) bad.push(`names: ${mine.map((e) => e.name)}`);
        if (a.version !== version || a.methods.join() !== methods || a.problem || a.missing) bad.push(`${a.version}, ${a.methods}, ${a.problem}, ${a.missing}`);
        for (const e of mine) {
          const sum = await md5(openRarEntry(blob, a, e));
          if (files[e.name] && files[e.name] !== sum) bad.push(e.name);
        }
        if (a.solid) {
          // One pass, leaving one file unread.
          let n = 0;
          for await (const { entry, stream } of rarWalk(blob, a)) {
            if (!stream) continue;
            if (n++ === 1) await stream.cancel();
            else if (await md5(stream) !== files[entry.name]) bad.push(`walk: ${entry.name}`);
          }
          if (n !== names.length) bad.push(`walk: ${n} files`);
        }
      } catch (e) { bad.push(e.message); }
      check(!bad.length, `readRar: ${file}: ${names.length} files match (${Math.round(performance.now() - t)} ms) ${bad.join(', ')}`);
    }
    // Passwords (lib/rarcrypt.js): make_rar_crypt_fixtures.
    const failed = async (fn) => { try { await fn(); } catch (e) { return `${e.password ?? ''}:${e.message}`; } return 'no error'; };
    for (const { file, password, files, locked, sure, solid } of manifest.rars.locked) {
      const blob = await fx2(file), bad = [], names = Object.keys(files), first = names[0];
      const t = performance.now();
      try {
        const a = await readRar(blob, { password });
        if (a.entries.map((e) => e.name).join() !== names.join() || a.problem || a.lockedList !== !!locked) bad.push(`list: ${a.entries.map((e) => `${e.name} ${e.special}`)}, ${a.problem}`);
        for (const e of a.entries) if (await md5(openRarEntry(blob, a, e, { password })) !== files[e.name]) bad.push(e.name);
        if (solid) for await (const { entry, stream } of rarWalk(blob, a, { password })) if (await md5(stream) !== files[entry.name]) bad.push(`walk: ${entry.name}`);
      } catch (e) { bad.push(e.message); }
      check(!bad.length, `readRar: ${file}: opened with its password (${Math.round(performance.now() - t)} ms) ${bad.join(', ')}`);
      const open = (p) => failed(async () => { const a = await readRar(blob, { password: p }); await read(openRarEntry(blob, a, a.entries[0], { password: p })); });
      const none = await open(''), wrong = await open('Password');
      check(locked ? none === 'needed:the list of files is encrypted: it needs the password' && wrong === 'wrong:the list of files is encrypted: wrong password'
        : none === `needed:${first} is encrypted: it needs the password` && wrong === `wrong:${first}: wrong password${sure ? '' : ', or the archive is corrupt'}`,
        `readRar: ${file}: no password / a wrong one (${none} / ${wrong})`);
    }
    if (manifest.rars.locked.length < 5) skip('rar: most encrypted archives need openssl');
    {
      // The keys without crypto.subtle (a page on plain http), and RFC 7914's example.
      const { pbkdf2Sha256, rar5Keys } = await import('../public/lib/rarcrypt.js');
      const te = new TextEncoder(), hex = (b) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
      const [rfc] = pbkdf2Sha256(te.encode('passwd'), te.encode('salt'), [1]), salt = new Uint8Array(16).fill(7);
      const [key, macKey] = pbkdf2Sha256(te.encode('sécret'), salt, [1024, 1040]), k = await rar5Keys('sécret', salt, 10);
      check(hex(rfc) === '55ac046e56e3089fec1691c22544b605f94185216dde0465e68b9d57c20dacbc' && hex(k.key) === hex(key) && hex(k.macKey) === hex(macKey),
        `pbkdf2Sha256: as RFC 7914 and crypto.subtle have it (${hex(rfc)})`);
    }
    const describe = async (n) => {
      const b = await fx2(n), a = await readRar(b), got = [];
      for (const e of a.entries) got.push(`${e.name}${e.dir ? ' (folder)' : e.link ? ` -> ${e.link}` : e.special ? ` (${e.special})` : e.encrypted ? ' (encrypted)' : `=${new TextDecoder().decode(await read(openRarEntry(b, a, e))).trim()}`}`);
      return got.join('|');
    };
    const want = {
      'names5.rar': ['dir/Größe ソフト.txt=hi', 'empty (folder)', 'nothing.txt=', 'link -> dir/to', 'win -> C:/x', 'hard -> nothing.txt', 'copy.txt=hi',
        "lost.txt (a copy of gone.txt, which isn't here)", 'old.txt;2=hi', 'locked.txt (encrypted)', "newlock.txt (encrypted in a way this doesn't know)", 'new.txt (RAR 7 compression: not supported)',
        'half.txt (partly in another part of the set)', 'odd.txt (method 6: not supported)', "after.txt (packed with odd.txt, which can't be read)", 'abs.txt=hi'],
      'names4.rar': ['DIR/DOS.TXT=hi', 'né.txt=hi', 'né.txt=hi', 'aбб.txt=hi', 'folder (folder)', 'link -> DIR/to', 'rar2.txt (RAR 2 compression: not supported)',
        'rar15.txt (RAR 1.5 compression: not supported)', 'locked.txt (encrypted)', "oldlock.txt (RAR 2's encryption: not supported)", 'half.txt (partly in another part of the set)'],
    };
    for (const [n, w] of Object.entries(want)) {
      const got = await describe(n);
      check(got === w.join('|'), `readRar: ${n}: names, folders, links and what can't be read (${got})`);
    }
    {
      // As unrar lists them. Version 4 has local time.
      const dated = async (n) => (await readRar(await fx2(n))).entries.map((e) => `${e.name} ${e.mtime ? e.mtime.getTime() / 1000 : '-'} ${e.mode?.toString(8)}`);
      const got = [(await dated('rar-solid5.rar'))[0], (await dated('rar-best4.rar'))[0], ...await dated('rar-dates5.rar')].join(', ');
      check(got === `test.bin 1538021259 644, LibarchiveAddingTest.html ${new Date(2011, 5, 26, 22, 25, 44) / 1000} 644, `
        + 'unix 1600000001 644, windows 1600000002 644, read-only - 644, short - 644, none - 644, header 1600000003 644', `rar: dates and permissions (${got})`);
      const win = (await readRar(await fx2('rar-win5.rar'))).entries[0];
      check(Math.floor(win.mtime / 1000) === 1556872382 && win.mode === null, `rar: a date from Windows (${win.name}, ${win.mtime?.toISOString()})`);
    }
    const readAll = async (n) => { const b = await fx2(n), a = await readRar(b); return read(openRarEntry(b, a, a.entries[0])); };
    const wrong = {
      'rar-badcrc.rar': 'CRC check failed: the data is corrupt', 'rar-short.rar': "corrupt RAR archive: a file's data ends early",
      'rar-badhead5.rar': 'corrupt RAR archive: a header fails its checksum', 'rar-badhead4.rar': 'corrupt RAR archive: a header fails its checksum',
      'rar-lockedlist5.rar': 'the list of files is encrypted: it needs the password', 'rar-lockedlist4.rar': 'the list of files is encrypted: it needs the password',
      'rar-old.rar': 'made by RAR 1.4 or older: not supported', 'src/random.bin': 'not a RAR archive', 'src/empty.txt': 'empty file',
    };
    for (const [n, w] of Object.entries(wrong)) {
      const msg = await err(() => readAll(n));
      check(msg === w, `RAR: ${n} (${msg})`);
    }
    const cut = await readRar(await fx2('rar-cut.rar'));
    const seconds = await Promise.all(['rar-second5.rar', 'rar-second4.rar'].map(async (n) => readRar(await fx2(n))));
    check(cut.missing === 2 && cut.entries.map((e) => e.special).join() === ',cut off'
      && seconds.every((a) => a.entries.length === 1 && a.problem === 'corrupt RAR archive: a header fails its checksum'), 'readRar: what comes before the damage is still listed');
    const part2 = await readRar(await fx2('rar-set.part02.rar'));
    check(part2.volume.part === 2 && part2.volume.more && part2.entries.every((e) => e.special === 'partly in another part of the set'), 'readRar: the second part of a set');
    // Sets of parts, joined as the shell does: make_rar_set_fixtures.
    const partsOf = (x) => Promise.all(x.parts.map(fx2));
    for (const x of manifest.rars.sets) {
      const blob = new Blob(await partsOf(x)), bad = [], { password } = x;
      try {
        const a = await readRar(blob, { password });
        if (a.entries.map((e) => e.name).sort().join() !== Object.keys(x.files).sort().join() || a.version !== x.version || a.methods.join(' + ') !== x.methods) bad.push(`list: ${a.entries.map((e) => `${e.name} ${e.special}`)}, ${a.methods}`);
        if (a.problem || a.missing || a.volume.more || rarParts(a) !== `in ${x.parts.length} parts`) bad.push(`${a.problem}, ${a.missing}, ${a.volume.more}, ${rarParts(a)}`);
        for (const e of a.entries) if (await md5(openRarEntry(blob, a, e, { password })) !== x.files[e.name]) bad.push(e.name);
        for await (const { entry, stream } of rarWalk(blob, a, { password })) if (await md5(stream) !== x.files[entry.name]) bad.push(`walk: ${entry.name}`);
      } catch (e) { bad.push(e.message); }
      check(!bad.length, `readRar: a set, ${x.parts[0]} and on ${bad.join(', ')}`);
    }
    {
      const [p5, p4] = await Promise.all(manifest.rars.sets.slice(0, 2).map(partsOf));
      const say = async (...parts) => {
        try {
          const a = await readRar(new Blob(parts));
          return `${rarParts(a)}${a.volume?.more ? ', more' : ''}${a.problem ? `, ${a.problem}` : ''}: ${a.entries.filter((e) => e.data).length} + ${a.entries.filter((e) => e.special).length}`;
        } catch (e) { return e.message; }
      };
      const got = [await say(...p5.slice(0, 3)), await say(...p5.slice(1)), await say(p5[0], p5[2], p5[1]), await say(p5[0], p4[1]),
        await say(p5[0], p5[1].slice(0, -3000), p5[2], p5[3]), await say(...p4.slice(0, 2)), await say(p4[0].slice(0, 5000), p4[1], p4[2]), await say(await fx2('rar-win5.rar'), p5[0])];
      const want = ['the first 3 parts of a set, more: 8 + 1', 'parts 2 to 4 of a set: 0 + 1', 'part 1 of a set, more, part 2: not the next part of this set, but part 3 of one: 8 + 1',
        'part 1 of a set, more, the next part is of another set, version 4: 8 + 1', 'the first 2 parts of a set, more, part 2: corrupt RAR archive: a header fails its checksum: 8 + 1',
        'the first 2 parts of a set, more: 0 + 1', 'part 1 of a set, more, corrupt RAR archive: no header where one should be: 0 + 1', ', this was the end of it, but another archive follows: 7 + 0'];
      check(want.join(' | ') === got.join(' | '),
        `readRar: a set with a part missing, damaged, or out of order (${got.join(' | ')})`);
    }
    // Damaged data: an error, never a hang, a crash or wrong bytes.
    const kinds = new Set();
    for (const n of ['rar-blake2.rar', 'rar-arm.rar', 'rar-best4.rar', 'rar4-audio.rar', 'rar5-delta.rar']) {
      const clean = await bytes(await fx2(n));
      const a = await readRar(new Blob([clean]));
      const e = a.entries.find((x) => x.data);
      const { pieces: [{ offset }], packed } = e.data.file;
      for (let i = 0; i < 15; i++) {
        const b = clean.slice();
        b[offset + (i * i * 37) % packed] ^= 1 << (i % 8);
        kinds.add((await err(() => read(openRarEntry(new Blob([b]), a, e)))).split(':')[0]);
      }
    }
    // (A bit that means nothing can be flipped: '' is no error, with the right checksum.)
    kinds.delete('');
    check([...kinds].sort().join() === 'BLAKE2 check failed,CRC check failed,a filter RAR itself never wrote,corrupt RAR archive'
      || [...kinds].sort().join() === 'BLAKE2 check failed,CRC check failed,corrupt RAR archive', `rarData: 75 damaged copies (${[...kinds].join(' / ')})`);
    const before = offloadStats.jobs;
    const sb = await fx2('rar-solid5.rar'), sa = await readRar(sb);
    await read(openRarEntry(sb, sa, sa.entries[3]));
    check(offloadStats.jobs === before + 1, 'openRarEntry: in a worker');
    check(await sniffFile(sb) === 'rar' && await sniffFile(await fx2('rar-solid4.rar')) === 'rar', 'sniffFile: rar');
    const d = [];
    for (const n of ['rar-solid5.rar', 'rar-set.part02.rar', 'rar-win4.rar', 'rar-lockedlist4.rar', 'rar-locked5.rar']) d.push((await describeFile(await fx2(n))).text);
    d.push((await describeFile(new Blob(await partsOf(manifest.rars.sets[1])))).text);
    check(d.join(' | ') === 'RAR archive, version 5, 7 files, best, solid | RAR archive, version 5, 1 file, best, solid, part 2 of a set | RAR archive, version 4, 3 files, stored'
      + ' | RAR archive, version 4 (the list of files is encrypted: it needs the password) | RAR archive, version 5, 2 files, stored + normal, encrypted | RAR archive, version 4, 1 file, stored, in 3 parts', `describeFile: RAR (${d.join(' | ')})`);
  }

  // 6l9. Self-extracting programs (lib/sfx.js): make_sfx_fixtures in run_tests.py.
  if (wants('sfx')) {
    const read = async (s) => bytes(await streamToBlob(await s));
    const open = { // each reader: the entries, and one's bytes
      '7z': async (b) => { const a = await read7z(b); return [a.entries, (e) => read(open7zEntry(b, a, e))]; },
      rar: async (b) => { const a = await readRar(b, { password: 'password' }); return [a.entries, (e) => read(openRarEntry(b, a, e, { password: 'password' }))]; },
      zip: async (b) => [await readZip(b), (e) => entryBlob(b, e).then(bytes)],
      cab: async (b) => { const a = await readCab(b); return [a.entries, (e) => read(openCabEntry(b, a, e))]; },
      lzh: async (b) => [(await readLha(b)).entries, (e) => read(openLhaEntry(b, e))],
    };
    for (const x of manifest.sfx) {
      const file = new File([await fx2(x.file)], x.file);
      const hit = await archiveInside(file);
      check(hit?.type === x.type && hit.offset === x.offset && hit.file.name === x.file && await sniffFile(file) === x.type,
        `archiveInside: ${x.file} (${hit?.type} at ${hit?.offset}, want ${x.type} at ${x.offset})`);
      if (!hit) continue;
      const [entries, get] = await open[x.type](hit.file);
      let bad = '';
      const plain = x.of ? await open[x.type](await fx2(x.of)) : null;
      const files = entries.filter((e) => !e.dir && !e.link && !e.special);
      if (plain && plain[0].map((e) => e.name).join() !== entries.map((e) => e.name).join()) bad = 'other names';
      for (const e of files) {
        const want = plain ? await plain[1](plain[0][entries.indexOf(e)]) : await bytes(await fx2(`src/${e.name.replace('src/', '')}`));
        if (!same(await get(e), want)) bad = e.name;
      }
      check(files.length > 0 && !bad, `${x.file}: the same ${files.length} files as the archive alone ${bad}`);
      const { type, text } = await describeFile(file);
      const inner = x.of && (await describeFile(await fx2(x.of))).text;
      check(type === x.type && (inner ? text === `${x.text}; holds a${x.type === 'lzh' ? 'n' : ''} ${inner}` : text.startsWith(`${x.text}; holds a 7-Zip archive`)), `describeFile: ${x.file} (${text})`);
      // And its command, on the whole file.
      const op = OPS.find((o) => o.input.programs && o.input.sniff.includes(x.type)), root = document.createElement('div');
      document.body.append(root);
      const api = (await import(`../public/ops/${op.id}/op.js`)).mount(root, {});
      await api.addFiles([{ path: x.file, file }]);
      const said = root.textContent;
      check(x.file === 'sfx-list4.exe' ? said.includes('it needs the password')
        : said.includes("Inside a program, which isn't run") && root.querySelectorAll('tbody tr').length === entries.filter((e) => !e.dir).length, `${op.id} op: opens ${x.file} (${said.slice(0, 160)})`);
      root.remove();
    }
    const none = new File([await fx2('sfx-none.exe')], 'sfx-none.exe'), cut = new File([await fx2('sfx-cut.exe')], 'sfx-cut.exe');
    check(await archiveInside(none) === null && await sniffFile(none) === null && await sniffFile(cut) === null && (await describeFile(none)).text === 'PE32 executable (GUI), x86 (i386), for Windows',
      'archiveInside: a program with only the signatures in it, or a 7z that is cut off, is a plain program');
    // Headers that lie, or stop: no error, and it's still found by searching from the start.
    const rar = await bytes(await fx2('sfx-rar4.exe')), at = manifest.sfx.find((x) => x.file === 'sfx-rar4.exe').offset;
    const odd = [];
    for (const [p, v] of [[0x3c, [255, 255, 255, 127]], [64 + 6, [255, 255]], [64 + 20, [255, 255]], [64 + 24 + 224 + 16, [255, 255, 255, 255]]]) {
      const b = rar.slice();
      b.set(v, p);
      odd.push((await archiveInside(new File([b], 'x')))?.offset);
    }
    check(odd.every((o) => o === at), `archiveInside: headers that lie (${odd})`);
    const short = [];
    for (const n of [2, 4, 20, 63, 64, 70, 100, 300, at, at + 7, at + 12]) short.push(await archiveInside(new File([rar.subarray(0, n)], 'x')));
    for (const s of ['MZ', '\x7fELF', '\x7fELF\x02\x01'.padEnd(64, '\xff')]) short.push(await archiveInside(new File([Uint8Array.from(s, (c) => c.charCodeAt(0))], 'x')));
    check(short.every((h) => h === null), 'archiveInside: a program that is cut off');
    // Nothing but signatures: it gives up, soon.
    const many = new Uint8Array(4 << 20);
    for (let i = 2; i + 6 < many.length; i += 6) many.set([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c], i);
    many.set([0x4d, 0x5a]);
    const start = performance.now();
    check(await archiveInside(new File([many], 'x')) === null && performance.now() - start < 5000, `archiveInside: 700,000 signatures (${Math.round(performance.now() - start)} ms)`);
    // The first part of a RAR set can be a program.
    const set = ['sfx-set.part1.exe', 'rar-set4.part2.rar', 'rar-set4.part3.rar'];
    const joined = new File(await Promise.all(set.map(fx2)), 'a.rar'), inSet = (await archiveInside(joined))?.file;
    const a = inSet && await readRar(inSet);
    check(a?.entries.length === 1 && !a.entries[0].special && a.volume.count === 3 && (await read(openRarEntry(inSet, a, a.entries[0]))).length === a.entries[0].size, 'a RAR set that starts with a program');
  }

  // 6l2. lzip (lib/lzip.js): members built by hand with Python's lzma, and by the lzip tool when it's installed.
  if (wants('lzip')) {
    const read = async (s) => bytes(await streamToBlob(s));
    const err = async (fn) => { try { await fn(); } catch (e) { return e.message; } return ''; };
    if (!manifest.lzips.some((x) => x.file.startsWith('tool-'))) skip('lzip: the lzip tool is not installed (only the hand-built fixtures)');
    for (const x of manifest.lzips) {
      const blob = await fx2(x.file);
      const want = await bytes(await fx2(x.want));
      let got = null, msg = '';
      const t = performance.now();
      try { got = await read(unlzip(blob)); } catch (e) { msg = e.message; }
      check(got && same(got, want), `unlzip: ${x.file} (${want.length} bytes, ${Math.round(performance.now() - t)} ms) ${msg}`);
      const info = await lzipInfo(blob);
      check(info.size === x.size && info.members === x.members, `lzipInfo: ${x.file} size ${info.size}, ${info.members} member(s), ${info.dictSize} dictionary`);
    }
    const tz = await fx2('text.lz');
    let progress = 0;
    await read(unlzip(tz, { onBytes: (n) => { progress += n; } }));
    check(progress === tz.size, `unlzip: onBytes reaches the file size (${progress}/${tz.size})`);
    const m = {};
    for (const n of ['corrupt.lz', 'cut.lz', 'badcrc.lz', 'badsize.lz', 'v0.lz']) m[n] = await err(async () => read(unlzip(await fx2(n))));
    check(/^corrupt/.test(m['corrupt.lz']), `unlzip: a flipped byte is caught (${m['corrupt.lz']})`);
    check(m['cut.lz'] === 'lzip file is cut off', `unlzip: cut off (${m['cut.lz']})`);
    check(m['badcrc.lz'] === 'corrupt lzip file: the CRC-32 does not match', `unlzip: wrong CRC (${m['badcrc.lz']})`);
    check(m['badsize.lz'] === 'corrupt lzip file: the member size does not match', `unlzip: wrong member size (${m['badsize.lz']})`);
    check(m['v0.lz'].startsWith('lzip version 0 file'), `unlzip: version 0 is named (${m['v0.lz']})`);
    const notLz = await err(async () => read(unlzip(await fx2('src/random.bin'))));
    check(notLz.startsWith('corrupt lzip file: no member header'), `unlzip: not lzip (${notLz})`);
    const start = await readStart(unlzip(await fx2('picture.lz')), 512);
    check(sniffType(start.bytes)?.ext === 'png' && !start.done, 'unlzip: readStart sees the PNG inside');
    check(unlzipName('a.txt.lz') === 'a.txt' && unlzipName('x.tlz') === 'x.tar' && unlzipName('pic.lz', { ext: 'png' }) === 'pic.png'
      && unlzipName('a.LZ') === 'a' && unlzipName('data') === 'data.out', 'unlzipName');
    check(lzipDictSize(12) === 4096 && lzipDictSize(23) === 8 << 20 && lzipDictSize(0x96) === 3 << 20 && lzipDictSize(0x34) === 15 << 16 && lzipDictSize(11) === null
      && lzipDictSize(30) === null && lzipDictSize(29) === 512 << 20, 'lzipDictSize: powers of 2, less sixteenths, 4 KB to 512 MB');
    const head = async (n) => new Uint8Array(await (await fx2(n)).slice(0, 6).arrayBuffer());
    check(isLzip(await head('text.lz')) && !isLzip(await head('v0.lz')) && !isLzip(await head('src/random.bin')), 'isLzip');
    // Archives inside lzip: untar / uncpio read them through lib/decompress.js.
    const tlz = await fx2('python.tar.lz');
    const t = await readTar(tlz);
    const hello = t.entries.find((e) => e.name === 'hello.txt');
    check(await compression(tlz) === 'lzip' && t.compressed === 'lzip' && t.entries.filter((e) => e.kind === 'file').length === manifest.sources.length
      && same(await read(openTarEntry(tlz, hello, { compressed: 'lzip' })), await bytes(await fx2('src/hello.txt'))),
      'readTar: a .tar.lz (list, open one entry)');
    if (manifest.cpios.length) {
      const clz = await fx2('newc.cpio.lz');
      const c2 = await readCpio(clz);
      const h2 = c2.entries.find((e) => e.name === 'hello.txt');
      check(c2.compressed === 'lzip' && same(await read(openCpioEntry(clz, h2, { compressed: 'lzip' })), await bytes(await fx2('src/hello.txt'))),
        'readCpio: a .cpio.lz');
    }
    const types = [];
    for (const n of ['text.lz', 'python.tar.lz', 'v0.lz', 'src/random.bin']) types.push(await sniffFile(await fx2(n)));
    if (manifest.cpios.length) types.push(await sniffFile(await fx2('newc.cpio.lz')));
    check(types.join() === 'lz,tar.lz,,' + (manifest.cpios.length ? ',cpio.lz' : ''), `sniffFile: lz, tar.lz, cpio.lz; not version 0 (${types.join()})`);
    const what = async (n) => (await describeFile(await fx2(n))).text;
    const d = [await what('multi.lz'), await what('python.tar.lz'), await what('v0.lz'), await what('trailing.lz')];
    check(d[0] === 'lzip compressed data, 3 members, 18 bytes uncompressed' && d[1] === 'tar archive, lzip-compressed'
      && d[2] === 'lzip compressed data, version 0' && d[3] === 'lzip compressed data', `describeFile: lzip (${d.join(' | ')})`);
  }

  // 6m. bzip2 (lib/bzip2.js): the bzip2 tool made the fixtures (none without it).
  if (!wants('bzip2')) { /* not asked for */ }
  else if (!manifest.bzip2s.length) skip('bzip2: the bzip2 tool is not installed, no fixtures');
  else {
    const read = async (s) => bytes(await streamToBlob(s));
    const err = async (fn) => { try { await fn(); } catch (e) { return e.message; } return ''; };
    for (const x of manifest.bzip2s) {
      const blob = await fx2(x.file);
      const t = performance.now();
      let got, msg = '';
      try { got = await read(bunzip2(blob)); } catch (e) { msg = e.message; }
      const want = await bytes(await fx2(x.want));
      check(got && same(got, want), `bunzip2: ${x.file} (${want.length} bytes, ${Math.round(performance.now() - t)} ms) ${msg}`);
    }
    let progress = 0;
    const tb = await fx2('text-1.bz2');
    await read(bunzip2(tb, { onBytes: (n) => { progress += n; } }));
    check(progress === tb.size, `bunzip2: onBytes reaches the file size (${progress}/${tb.size})`);
    const m = {};
    for (const n of ['corrupt.bz2', 'cut.bz2', 'badcrc.bz2', 'badstreamcrc.bz2', 'junk.bz2', 'randomised.bz2', 'src/random.bin']) {
      m[n] = await err(async () => read(bunzip2(await fx2(n))));
    }
    check(m['corrupt.bz2'].startsWith('corrupt bzip2 file'), `bunzip2: a flipped byte is caught (${m['corrupt.bz2']})`);
    check(m['cut.bz2'] === 'bzip2 file is cut off', `bunzip2: cut off (${m['cut.bz2']})`);
    check(m['badcrc.bz2'] === 'corrupt bzip2 file: block CRC mismatch', `bunzip2: wrong block CRC (${m['badcrc.bz2']})`);
    check(m['badstreamcrc.bz2'] === 'corrupt bzip2 file: stream CRC mismatch', `bunzip2: wrong stream CRC (${m['badstreamcrc.bz2']})`);
    check(m['junk.bz2'].startsWith('not bzip2 data after the end'), `bunzip2: junk after the end (${m['junk.bz2']})`);
    check(m['randomised.bz2'].startsWith('this bzip2 file uses randomised blocks'), `bunzip2: randomised blocks named (${m['randomised.bz2']})`);
    check(m['src/random.bin'] === 'not a bzip2 file', `bunzip2: not bzip2 (${m['src/random.bin']})`);
    const start = await readStart(bunzip2(await fx2('picture.bz2')), 512);
    check(sniffType(start.bytes)?.ext === 'png' && !start.done, 'bunzip2: readStart sees the PNG inside');
    check(bunzip2Name('a.txt.bz2') === 'a.txt' && bunzip2Name('x.tbz2') === 'x.tar' && bunzip2Name('x.TBZ') === 'x.tar'
      && bunzip2Name('pic.bz2', { ext: 'png' }) === 'pic.png' && bunzip2Name('data') === 'data.out', 'bunzip2Name');
    const head = async (n) => new Uint8Array(await (await fx2(n)).slice(0, 4).arrayBuffer());
    check(isBzip2(await head('text-1.bz2')) && !isBzip2(await head('src/random.bin')) && !isBzip2(new TextEncoder().encode('BZh!')), 'isBzip2');

    // Archives inside bzip2: untar / uncpio read them through lib/decompress.js.
    const tbz = await fx2('python.tar.bz2');
    const t = await readTar(tbz);
    const hello = t.entries.find((e) => e.name === 'hello.txt');
    check(t.compressed === 'bzip2' && t.entries.filter((e) => e.kind === 'file').length === manifest.sources.length
      && same(await read(openTarEntry(tbz, hello, { compressed: 'bzip2' })), await bytes(await fx2('src/hello.txt'))),
      'readTar: a .tar.bz2 (list, open one entry)');
    let walked = 0;
    for await (const { stream } of tarWalk(tbz, { compressed: 'bzip2' })) if (stream) { await read(stream); walked++; }
    check(walked === manifest.sources.length, `tarWalk: one pass over a .tar.bz2 (${walked})`);
    if (manifest.cpios.length) {
      const cbz = await fx2('newc.cpio.bz2');
      const c2 = await readCpio(cbz);
      const h2 = c2.entries.find((e) => e.name === 'hello.txt');
      check(c2.compressed === 'bzip2' && same(await read(openCpioEntry(cbz, h2, { compressed: 'bzip2' })), await bytes(await fx2('src/hello.txt'))),
        'readCpio: a .cpio.bz2');
    }
    const types = [];
    for (const n of ['text.bz2', 'python.tar.bz2', 'src/random.bin']) types.push(await sniffFile(await fx2(n)));
    if (manifest.cpios.length) types.push(await sniffFile(await fx2('newc.cpio.bz2')));
    types.push(await sniffFile(new Blob(['BZh is not a bzip2 file'])));
    check(types.join() === 'bz2,tar.bz2,' + (manifest.cpios.length ? ',cpio.bz2' : '') + ',', `sniffFile: bz2, tar.bz2, cpio.bz2 (${types.join()})`);
  }

  // 6m2. Deflate / Deflate64 (lib/inflate.js): raw streams from zlib and (Deflate64) the 7-Zip command line.
  if (wants('inflate')) {
    const read = async (s) => bytes(await streamToBlob(s));
    const err = async (fn) => { try { await fn(); } catch (e) { return e.message; } return ''; };
    {
      // salvage: cut off anywhere, a run from the start of what was there, and never more.
      const text = new TextEncoder().encode(Array.from({ length: 3000 }, (_, i) => `line ${i * 7919 % 1000} of it\n`).join(''));
      const z = await bytes(await streamToBlob(new Blob([text]).stream().pipeThrough(new CompressionStream('deflate-raw'))));
      const whole = await salvage(z);
      let bad = 0, before = 0;
      for (let n = 0; n < z.length; n += 97) {
        const s = await salvage(z.subarray(0, n));
        if (s.end !== -1 || s.bytes.length < before || !same(s.bytes, text.subarray(0, s.bytes.length))) bad++;
        before = s.bytes.length;
      }
      check(!bad && before > text.length * 0.9 && whole.end === z.length && same(whole.bytes, text), `salvage: all that came before the cut (${bad}, ${before} of ${text.length})`);
    }
    for (const x of manifest.inflates) {
      const blob = await fx2(x.file);
      const want = await bytes(await fx2(x.want));
      let got = null, msg = '';
      const t = performance.now();
      try { got = await read(inflate(blob, { deflate64: x.deflate64 })); } catch (e) { msg = e.message; }
      check(got && same(got, want), `inflate${x.deflate64 ? ' (Deflate64)' : ''}: ${x.file} (${want.length} bytes, ${Math.round(performance.now() - t)} ms) ${msg}`);
    }
    if (!manifest.inflates.some((x) => x.deflate64)) skip('Deflate64: fixtures need the 7-Zip command line (7zz or 7z)');
    const cut = await err(async () => read(inflate(await fx2('cut.deflate'), { deflate64: false })));
    const bad = await err(async () => read(inflate(await fx2('corrupt.deflate'), { deflate64: false })));
    check(cut === 'deflate data is cut off', `inflate: cut off (${cut})`);
    check(bad.startsWith('corrupt deflate data'), `inflate: a flipped byte zlib refuses (${bad})`);
    // The same random inputs through ours and the browser's deflate-raw, compressed by the browser.
    let agree = 0;
    const sizes = [0, 1, 100, 33_000, 70_000, 300_000];
    for (const n of sizes) {
      const text = await bytes(await fx2('lz4-text.txt'));
      const data = new Blob([text.subarray(1000, 1000 + n)]);
      const packed = await streamToBlob(data.stream().pipeThrough(new CompressionStream('deflate-raw')));
      if (same(await read(inflate(packed, { deflate64: false })), await bytes(data))) agree++;
    }
    check(agree === sizes.length, `inflate: reads the browser's own deflate-raw (${agree}/${sizes.length} sizes)`);
    let progress = 0;
    const tb = await fx2('text-9.deflate');
    await read(inflate(tb, { deflate64: false, onBytes: (n) => { progress += n; } }));
    check(progress === tb.size, `inflate: onBytes reaches the input size (${progress}/${tb.size})`);
  }

  // 6l. 7z (lib/7z.js): libarchive, hand-built coder chains and (if installed) the 7-Zip command line.
  if (wants('7z')) {
    const read = async (s) => bytes(await streamToBlob(s));
    const err = async (fn) => { try { await fn(); } catch (e) { return e.message; } return ''; };
    if (!manifest.sevenzips.some((x) => x.file.startsWith('cli'))) skip('7z: no 7-Zip command line (7zz / 7z / 7za), only libarchive and hand-built fixtures');
    for (const x of manifest.sevenzips) {
      const blob = await fx2(x.file);
      const t = performance.now();
      let a;
      if (x.locked) {
        const why = [];
        for (const password of ['', 'nope']) { try { await read7z(blob, { password }); } catch (e) { why.push(`${e.password}: ${e.message}`); } }
        check(why.join(' / ') === 'needed: the list of files is encrypted: it needs the password / wrong: the list of files is encrypted: wrong password, or the archive is corrupt',
          `read7z: ${x.file}: an encrypted list asks for the password (${why.join(' / ')})`);
      } else if (x.password) {
        const b = await read7z(blob), e = b.entries.find((y) => y.name === 'hello.txt'), why = [];
        for (const password of ['', 'nope']) { try { await open7zEntry(blob, b, e, { password }); } catch (y) { why.push(`${y.password}: ${y.message}`); } }
        check(b.encrypted === Object.keys(x.files).filter((n) => n !== 'empty.txt').length - (x.open || 0)
          && why.join(' / ') === 'needed: hello.txt is encrypted: it needs the password / wrong: wrong password, or the archive is corrupt',
          `un7z: ${x.file}: no password, and a wrong one (${b.encrypted} encrypted; ${why.join(' / ')})`);
      }
      try { a = await read7z(blob, { password: x.password || '' }); } catch (e) { check(false, `read7z: ${x.file}: ${e.message}`); continue; }
      const byName = new Map(a.entries.map((e) => [e.name, e]));
      const listed = Object.keys(x.files).every((n) => byName.get(n) && !byName.get(n).dir)
        && x.dirs.every((n) => byName.get(n)?.dir) && Object.entries(x.links).every(([n, to]) => byName.get(n)?.link === to);
      check(listed, `read7z: ${x.file} lists files, folders and links (${a.methods.join(', ')}${a.solid ? ', solid' : ''})`);
      if (x.problem) {
        const m = await err(async () => read(await open7zEntry(blob, a, byName.get('hello.txt'))));
        check(a.problem?.startsWith(x.problem) && m.startsWith(x.problem), `read7z: ${x.file} says what isn't supported (${a.problem})`);
        continue;
      }
      let ok = 0;
      for (const [n, fx] of Object.entries(x.files)) {
        const e = byName.get(n);
        if (e && same(await read(await open7zEntry(blob, a, e)), await bytes(await fx2(fx)))) ok++;
      }
      let walked = 0;
      for await (const { entry, stream } of sevenZipWalk(blob, a)) {
        if (!stream) continue;
        const got = await read(stream);
        if (x.files[entry.name] && same(got, await bytes(await fx2(x.files[entry.name])))) walked++;
      }
      const n = Object.keys(x.files).length;
      check(ok === n && walked === n, `un7z: ${x.file}: ${ok}/${n} files open, ${walked}/${n} in one pass (${Math.round(performance.now() - t)} ms)`);
    }
    const m = {};
    for (const n of ['badcrc.7z', 'badheader.7z', 'cut.7z', 'aes.7z', 'brotli.7z', 'branch-start.7z', 'ppmd-short.7z', 'ppmd-start.7z', 'ppmd-order.7z', 'ppmd-memory.7z']) {
      m[n] = await err(async () => { const b = await fx2(n); const a = await read7z(b); await read(await open7zEntry(b, a, a.entries[0])); });
    }
    check(m['badcrc.7z'] === '7z CRC check failed for hello.txt: the data is corrupt', `un7z: a flipped byte is caught (${m['badcrc.7z']})`);
    check(m['badheader.7z'] === 'corrupt 7z file: header CRC', `read7z: header CRC (${m['badheader.7z']})`);
    check(m['cut.7z'].startsWith('7z file is cut off'), `read7z: cut off (${m['cut.7z']})`);
    check(m['aes.7z'] === 'hello.txt is encrypted: it needs the password' && m['brotli.7z'] === "the 7z Brotli method isn't supported yet",
      `un7z: encryption and an unsupported method named (${m['aes.7z']} / ${m['brotli.7z']})`);
    check(m['branch-start.7z'] === 'corrupt 7z file: ARM64 properties', `un7z: an ARM64 filter with a bad start (${m['branch-start.7z']})`);
    check(m['ppmd-short.7z'] === 'corrupt 7z file: the PPMd data ends early' && m['ppmd-start.7z'] === 'corrupt 7z file: PPMd data'
      && m['ppmd-order.7z'] === 'corrupt 7z file: PPMd properties',
      `un7z: damaged PPMd (${m['ppmd-short.7z']} / ${m['ppmd-start.7z']} / ${m['ppmd-order.7z']})`);
    check(m['ppmd-memory.7z'] === 'this 7z needs 3072 MB of memory for PPMd, more than the browser gives', `un7z: PPMd with too much memory (${m['ppmd-memory.7z']})`);
    const over = await err(async () => { const b = await fx2('overrun.7z'); await read(folderStream(b, (await read7z(b)).folders[0])); });
    check(over === 'corrupt LZMA data', `un7z: a match past the end is an error (${over})`);
    for (const n of ['bcj2-short.7z', 'bcj2-twice.7z']) {
      m[n] = await err(async () => { const b = await fx2(n); await read(folderStream(b, (await read7z(b)).folders[0])); });
    }
    check(m['bcj2-short.7z'] === 'corrupt 7z file: a BCJ2 stream ends early' && m['bcj2-twice.7z'] === 'corrupt 7z file: folder',
      `un7z: damaged BCJ2 (${m['bcj2-short.7z']} / ${m['bcj2-twice.7z']})`);
    const hard = manifest.sevenzips.find((x) => x.file === 'aes-hand.7z');
    if (!hard) skip('7z: encrypted fixtures by hand need openssl');
    else {
      const open = async (file, i, password) => {
        const b = await fx2(file), a = await read7z(b);
        try { return new TextDecoder().decode(await read(await open7zEntry(b, a, a.entries[i], { password }))); } catch (e) { return `${e.password}: ${e.message}`; }
      };
      const tiny = [await open('aes-tiny.7z', 0, hard.password), await open('aes-tiny.7z', 0, 'nope')];
      check(tiny.join(' / ') === 'hi / wrong: hi.txt: wrong password, or the archive is corrupt', `un7z: a file too small to test the password on (${tiny.join(' / ')})`);
      const rounds = await open('aes-rounds.7z', 0, hard.password);
      check(rounds === 'undefined: this 7z asks for 2^30 rounds of hashing to make its key: 2^24 is the most 7-Zip allows', `un7z: a key that would take too long (${rounds})`);
      const two = [await open('aes-damaged.7z', 0, hard.password), await open('aes-damaged.7z', 1, hard.password)];
      check(two[0] === 'undefined: 7z CRC check failed for bad.txt: the data is corrupt' && two[1] === new TextDecoder().decode(await bytes(await fx2('src/hello.txt'))),
        `un7z: a damaged file doesn't make the password look wrong (${two[0]})`);
    }
    const empty = await read7z(await fx2('empty.7z'));
    const notSz = await err(async () => read7z(await fx2('src/random.bin')));
    check(empty.entries.length === 0 && notSz === 'not a 7z archive', `read7z: empty archive; not a 7z (${notSz})`);
    const hand = await read7z(await fx2('hand.7z'));
    check(hand.entries.find((e) => e.name === 'empty.txt')?.size === 0 && !hand.entries.find((e) => e.name === 'empty.txt').dir
      && hand.folders.length === 3 && hand.solid, 'read7z: an empty file, three folders, one of them solid');
    check(is7z(new Uint8Array(await (await fx2('hand.7z')).slice(0, 6).arrayBuffer())) && await sniffFile(await fx2('hand.7z')) === '7z', 'is7z, sniffFile');
  }

  // 6n2. squashfs (lib/squashfs.js): mksquashfs images of one tree, every compressor; a type 2 AppImage; damaged copies.
  if (!wants('squashfs')) { /* not asked for */ }
  else if (!manifest.squashfs.images) skip('squashfs: mksquashfs (squashfs-tools) is not installed, no fixtures');
  else {
    const read = async (s) => bytes(await streamToBlob(s));
    const err = async (fn) => { try { await fn(); } catch (e) { return e.message; } return ''; };
    const want = new Map();
    for (const line of manifest.squashfs.entries) {
      const [path, kind, size, target] = line.split('|');
      want.set(path, { kind, size: +size, target, bytes: kind === 'file' ? await bytes(await fx2(`sqfs-tree/${path.split('/').map(encodeURIComponent).join('/')}`)) : null });
    }
    for (const x of manifest.squashfs.images) {
      const blob = await fx2(x.file);
      const t = performance.now();
      let fs, msg = '';
      try { fs = await readSquashfs(blob); } catch (e) { msg = e.message; }
      if (!fs) { check(false, `readSquashfs: ${x.file}: ${msg}`); continue; }
      const listed = fs.entries.map((e) => `${e.name}|${e.dir ? 'dir' : e.link ? 'link' : e.special ? 'special' : 'file'}|${e.size}|${e.link || ''}`).sort();
      const expected = [...manifest.squashfs.entries, ...Object.keys(x.specials).map((n) => `${n}|special|0|`), ...(Object.keys(x.specials).length ? ['dev|dir|0|'] : [])].sort();
      const specialsOk = Object.entries(x.specials).every(([n, kind]) => fs.entries.find((e) => e.name === n)?.special === kind);
      check(fs.compressor === x.compressor && listed.join('\n') === expected.join('\n') && specialsOk,
        `readSquashfs: ${x.file} lists ${fs.entries.length} entries (${listed.filter((l) => !expected.includes(l)).slice(0, 3).join(', ')} | ${expected.filter((l) => !listed.includes(l)).slice(0, 3).join(', ')})`);
      let ok = 0;
      const bad = [];
      const cache = new Map();
      for (const e of fs.entries.filter((e) => e.data)) {
        const got = await read(squashfsFile(blob, e.data, cache));
        if (same(got, want.get(e.name).bytes)) ok++; else bad.push(e.name);
      }
      check(!bad.length && ok === [...want.values()].filter((w) => w.kind === 'file').length,
        `squashfsFile: ${x.file}: ${ok} files match (${Math.round(performance.now() - t)} ms) ${bad.slice(0, 3).join(', ')}`);
    }
    const gz = await fx2('gzip.sqfs');
    const fs = await readSquashfs(gz);
    const big = fs.entries.find((e) => e.name === 'a/b/text.txt');
    const viaWorker = await read(offload('squashfs', gz, big.data, { size: big.size }));
    check(same(viaWorker, want.get('a/b/text.txt').bytes) && fs.entries.find((e) => e.name === 'a/link').link === '../hello.txt'
      && fs.entries.find((e) => e.name === 'a/sparse.bin').size === 2_000_005 && fs.blockSize === 131072
      && fs.entries.find((e) => e.name === 'hello.txt').mtime.getTime() === 1700000000 * 1000,
      'squashfs: a file through the worker task, a symlink, a sparse file, the block size, times');
    if (manifest.squashfs.appimage) {
      const ai = await fx2('tool.AppImage');
      const at = await appImageOffset(ai);
      const inside = await readSquashfs(ai.slice(at));
      check(at > 0 && at === ai.size - gz.size && inside.entries.length === fs.entries.length && await appImageOffset(await fx2('gzip.sqfs')) === 0
        && await sniffFile(ai) === 'appimage', `appImageOffset: a type 2 AppImage's image starts at ${at}`);
    } else skip('squashfs: no ELF `true` to make an AppImage from');
    const m = {};
    for (const n of ['cut.sqfs', 'v3.sqfs', 'be.sqfs', 'badcomp.sqfs']) m[n] = await err(async () => readSquashfs(await fx2(n)));
    check(m['cut.sqfs'] === 'squashfs image is cut off' && m['v3.sqfs'].startsWith('squashfs version 3.0: only version 4')
      && m['be.sqfs'].startsWith('big-endian squashfs') && m['badcomp.sqfs'] === 'unknown squashfs compressor (id 9)',
      `readSquashfs: cut off, version 3, big-endian, unknown compressor (${Object.values(m).join(' | ')})`);
    check(await err(async () => readSquashfs(await fx2('src/random.bin'))) === 'not a squashfs image', 'readSquashfs: not squashfs');
    const types = [];
    for (const n of ['gzip.sqfs', 'xz.sqfs', 'be.sqfs', 'src/random.bin']) types.push(await sniffFile(await fx2(n)));
    check(types.join() === 'squashfs,squashfs,squashfs,', `sniffFile: squashfs (${types.join()})`);
    check(isSquashfs(new Uint8Array(await gz.slice(0, 4).arrayBuffer())), 'isSquashfs');
    const d = (await describeFile(gz)).text;
    check(d.startsWith('squashfs filesystem, version 4, gzip-compressed'), `describeFile: squashfs (${d})`);
    // LZO by itself (the squashfs lzo image covers matches): a first byte of 17 + 18 literals, them, the end marker; and damage.
    const lzo = new Uint8Array([17 + 18, ...new TextEncoder().encode('abcabcabcabcabcabc'), 0x11, 0, 0]);
    const lzoMsg = await err(async () => lzo1xDecode(new Uint8Array([0x11, 0, 0, 0]), 10));
    check(new TextDecoder().decode(lzo1xDecode(lzo, 100)) === 'abcabcabcabcabcabc' && lzoMsg === 'corrupt LZO data: data after the end marker'
      && (await err(async () => lzo1xDecode(lzo.subarray(0, 10), 100))).startsWith('corrupt LZO data'),
      `lzo1xDecode: literals and the end marker; damage is caught (${lzoMsg})`);
    check(same(await unpackBlock('lz4', new Uint8Array([0x50, 104, 101, 108, 108, 111]), 10), new TextEncoder().encode('hello')), 'unpackBlock: a raw lz4 block');
  }

  // 6m. Images in PDFs (lib/pdfread.js, lib/pdfimages.js). What they look like is checked by verify_unpdf in run_tests.py.
  if (wants('unpdf')) {
    const { files, stored, count, odd } = manifest.unpdf;
    const err = async (fn) => { try { await fn(); } catch (e) { return e; } return new Error('nothing'); };
    if (!files) skip('unpdf: no Pillow or openssl, no fixtures');
    else {
      const src = (n) => fx2(`unpdf/${n}`);
      const plain = await src('plain.pdf');
      const list = await listPdfImages(plain);
      const names = list.images.map((i) => i.name);
      const wrong = Object.entries(stored).filter(([n, s]) => list.images.find((i) => i.name === n)?.stored !== s).map(([n]) => n);
      check(!wrong.length && list.pages === 2 && list.version === '1.7' && !list.encrypted && names.length === count + 7 && names.at(-1) === `page-1-${count + 6}.png`,
        `listPdfImages: ${names.length} images, in the order they're drawn: in forms, a pattern, a mask, an annotation and inline too (${wrong.join()} ${names.at(-1)})`);
      check(list.images[0].note === 'on 2 pages' && list.images.find((i) => i.name === odd)?.error === "compressed in a way that isn't read (OddDecode)"
        && list.images.find((i) => i.name === 'page-1-5-mask.png')?.note === 'the transparency of page-1-5', 'listPdfImages: an image on two pages is listed once; one that can\'t be read says why; a JPEG\'s transparency is apart');
      const made = new Map();
      for (const i of list.images) if (!i.error) made.set(i.name, await bytes(await pdfImage(plain, i.job)));
      for (const [n, b] of made) await fetch(`/upload/unpdf/out/${n}`, { method: 'POST', body: b });
      for (const [name, password] of files.slice(1)) {
        const blob = await src(name);
        let good = 0, why = '';
        try {
          const a = await listPdfImages(blob, { password });
          for (const i of a.images) if (!i.error && same(await bytes(await pdfImage(blob, i.job)), made.get(i.name))) good++;
          if (a.encrypted !== /rc4|aes/.test(name)) why = 'encrypted?';
          if (a.images.length !== list.images.length) why = `${a.images.length} listed`;
        } catch (e) { why = e.message; }
        check(good === made.size && !why, `unpdf: ${name}: the same ${good} images${password ? ` with the password ${password}` : ''} ${why}`);
      }
      const locked = await src('user-aes-256.pdf');
      const [none, bad] = [await err(() => openPdf(locked)), await err(() => openPdf(locked, { password: 'no' }))];
      check(none.password === 'needed' && bad.password === 'wrong' && bad.message === 'wrong password', `openPdf: a password is needed, or wrong (${none.message} | ${bad.message})`);
      const damaged = await listPdfImages(await src('damaged.pdf'));
      check(damaged.images.filter((i) => i.name.startsWith('page-1-')).length >= count + 2, `listPdfImages: with a page's contents damaged, all it could draw (${damaged.images.length})`);
      const cut = await listPdfImages(plain.slice(0, plain.size - 400)); // no table
      check(cut.images.length === list.images.length, `listPdfImages: a file cut off in its table is searched (${cut.images.length})`);
      const not = await err(async () => openPdf(await fx2('src/random.bin')));
      const nothing = await listPdfImages(await src('empty.pdf'));
      const clear = unlzw(new Uint8Array([0x80, 0x0b, 0x60, 0x50, 0x22, 0x0c, 0x0c, 0x85, 0x01])); // the specification's own example
      check(not.message === 'not a PDF' && !nothing.images.length && nothing.pages === 1 && clear.join() === '45,45,45,45,45,65,45,45,45,66', `openPdf: not a PDF; no images; unlzw (${not.message}, ${clear})`);
      const said = [(await describeFile(plain)).text, (await describeFile(await src('aes-256.pdf'))).text, (await describeFile(locked)).text];
      check(said.join('|') === 'PDF document, version 1.7, 2 pages|PDF document, version 1.7, 2 pages, encrypted, but opens without a password|PDF document, version 1.7, encrypted', `describeFile: PDFs (${said.join(' | ')})`);
    }
  }

  // 6m2. PDFs made of pages of others (lib/pdfpages.js). verify_pdfpages in run_tests.py has poppler and Ghostscript read them.
  if (wants('pdfpages')) {
    const src = (n) => fx2(`pdfpages/${n}`);
    const list = (t, n = 9) => { try { return pageList(t, n).map((p) => p + 1).join(); } catch (e) { return e.message; } };
    check(list('1-3,7') === '1,2,3,7' && list('9-6') === '9,8,7,6' && list('7-') === '7,8,9' && list('last-8') === '9,8' && list('even 1, 1') === '2,4,6,8,1,1' && list('ODD') === '1,3,5,7,9' && list('', 2) === '1,2',
      'pageList: ranges, backwards, to the end, last, odd and even');
    const wrong = ['10', '0', 'x.pdf', '2-12'].map((t) => list(t));
    check(wrong[0] === 'there is no page 10: the last is 9' && wrong[1] === 'pages count from 1' && wrong[2].startsWith("'x.pdf' isn't a page") && wrong[3].includes('no page 12') && list('even', 1) === 'no pages are left',
      `pageList: says what's wrong (${wrong.join(' | ')})`);
    const split = pagePlan([2, 3], { split: 2 });
    check(JSON.stringify(split.parts) === '[[[0,0],[0,1]],[[1,0],[1,1]],[[1,2]]]' && pagePlan([5000], { split: 1 }).error?.includes('5000 files'), 'pagePlan: split across files, and into too many');

    const a = await src('a.pdf'), b = await src('b.pdf'), c = await src('c.pdf');
    const info = [await pdfInfo(a), await pdfInfo(b, { password: 'b' })];
    check(JSON.stringify(info) === '[{"pages":5,"encrypted":false,"signed":true,"attachments":true},{"pages":2,"encrypted":true,"signed":false,"attachments":false}]', `pdfInfo (${JSON.stringify(info)})`);
    const make = async (files, options, turn, ...names) => {
      const counts = [];
      for (const f of files) counts.push((await pdfInfo(f.blob, f)).pages);
      const made = await unpackPdfs(await writePages({ files, parts: pagePlan(counts, options).parts, turn }));
      for (const [i, n] of names.entries()) await fetch(`/upload/pdfpages/out/${n}`, { method: 'POST', body: made[i] });
      return made;
    };
    /** What's in a PDF, for the checks: pages by number, and its dictionaries looked up. */
    const read = async (blob) => {
      const doc = await openPdf(blob), pages = [], root = await doc.top('Root');
      for await (const p of doc.pages()) pages.push(p);
      const at = async (v, ...keys) => { let x = await doc.get(v); for (const k of keys) x = await doc.get(x instanceof Map ? x.get(k) : x?.[k]); return x; };
      const text = (s) => (s instanceof Uint8Array ? String.fromCharCode(...s) : s);
      const dest = (d) => `${pages.findIndex((p) => p.num === d?.[0]?.num) + 1}${d?.[1]?.name}`;
      const marks = async (first) => { const out = []; for (let v = first; v; v = (await doc.get(v)).get('Next')) { const d = await doc.get(v); out.push(`${text(d.get('Title'))}>${d.has('Dest') ? dest(d.get('Dest')) : ''}[${await marks(d.get('First'))}]`); } return out.join(); };
      return { doc, root, pages, at, text, dest, marks: async () => marks((await at(root, 'Outlines'))?.get('First')) };
    };

    for (const name of ['a.pdf', 'a-packed.pdf']) {
      const [whole] = await make([{ blob: await src(name) }], {}, 90, ...(name === 'a.pdf' ? ['turned.pdf'] : []));
      const r = await read(whole);
      const links = [];
      for (const l of await r.at(r.pages[0].dict, 'Annots')) { const d = await r.at(l); links.push(d.has('Dest') ? r.dest(d.get('Dest')) : r.dest(await r.at(d, 'A', 'D')) + (r.text(await r.at(d, 'A', 'URI')) ?? '')); }
      const marks = await r.marks();
      check(marks === 'One>1Fit[],Two>3XYZ[Sub>5FitH[]]' && links.slice(0, 3).join() === '3XYZ,5Fit,0undefinedhttps://example.com/', `writePages: ${name}: links and bookmarks, by name too (${marks} | ${links})`);
      const fields = await r.at(r.root, 'AcroForm', 'Fields');
      const kinds = [];
      for (const f of fields) { const d = await r.at(f); kinds.push(`${r.text(d.get('T'))}:${(await r.at(d, 'Kids'))?.length ?? ''}:${d.has('V')}:${r.text(d.get('DA'))}`); }
      const page1 = r.pages[0].num;
      check(kinds.sort().join() === 'kid:2:false:/F1 12 Tf,name::true:/F1 12 Tf,sig::false:/F1 12 Tf' && (await r.at(r.pages[0].dict, 'Annots', 3, 'P')) === r.pages[0].dict && page1 > 0, `writePages: ${name}: the form's fields; the signature is gone (${kinds})`);
      const oc = await r.at(r.root, 'OCProperties');
      check((await r.at(oc, 'OCGs')).length === 1 && (await r.at(oc, 'D', 'OFF', 0))?.get('Name') && (await r.at(oc, 'D', 'OFF')).length === 1, `writePages: ${name}: a hidden layer stays hidden`);
    }

    const [mixed] = await make([{ blob: a }], { pages: '5,1,1,4' }, 0, 'mixed.pdf');
    let r = await read(mixed);
    const said = [await r.marks(), (await r.at(r.pages[1].dict, 'Annots')).length, (await r.at(r.root, 'AcroForm', 'Fields')).length];
    check(said.join('|') === 'One>2Fit[],Two>[Sub>1FitH[]]|3|1', `writePages: links, bookmarks and fields of pages left out go, a bookmark above a kept one stays (${said.join('|')})`);
    const parts = await make([{ blob: a }], { split: 2 }, 0, 'split-1.pdf', 'split-2.pdf', 'split-3.pdf');
    r = await read(parts[1]);
    const res = await r.at(r.pages[0].dict, 'Resources');
    check(parts.length === 3 && parts[1].size < 3000 && [...(await r.at(res, 'XObject')).keys()].join() === 'Im1' && [...(await r.at(res, 'Font')).keys()].join() === 'F1' && (await r.at(r.root, 'AcroForm', 'Fields', 0, 'Kids')).length === 1,
      `writePages: a piece has only its own images and fonts (${parts.map((p) => p.size)})`);

    const [joined] = await make([{ blob: a }, { blob: b, password: 'b' }, { blob: c, password: 'owner' }], {}, 0, 'joined.pdf');
    r = await read(joined);
    const names = [];
    for (const f of await r.at(r.root, 'AcroForm', 'Fields')) { const d = await r.at(f); names.push(`${r.text(d.get('T'))}=${r.text(await r.at(d, 'V')) ?? ''}`); }
    check(names.sort().join() === 'kid=,name-2=Bob,name-3=Bob,name=Ann,sig=' && !r.doc.encrypted && !(await r.doc.top('Info')).size, `writePages: joined, decrypted; fields with the same name are told apart (${names})`);
    check((await r.at(r.pages[5].dict, 'Contents')) instanceof Stream, 'writePages: contents are streams');
  }

  // 6n. ISO 9660 (lib/iso.js): genisoimage (Rock Ridge, Joliet, plain, El Torito + UDF), mkzftree (zisofs), and by hand.
  if (wants('iso')) {
    const read = async (s) => bytes(await streamToBlob(s));
    const err = async (fn) => { try { await fn(); } catch (e) { return e.message; } return ''; };
    if (!manifest.isos.some((x) => x.file === 'rr.iso')) skip('iso: no genisoimage / mkisofs, only the hand-built image');
    if (!manifest.isos.some((x) => x.file === 'zisofs.iso')) skip('iso: no mkzftree, zisofs not tested');
    for (const x of manifest.isos) {
      const blob = await fx2(x.file);
      let a;
      try { a = await readIso(blob); } catch (e) { check(false, `readIso: ${x.file}: ${e.message}`); continue; }
      const byName = new Map(a.entries.map((e) => [e.name, e]));
      const missing = [...Object.keys(x.files).filter((n) => !byName.get(n) || byName.get(n).dir),
        ...x.dirs.filter((n) => !byName.get(n)?.dir),
        ...Object.entries(x.links).filter(([n, to]) => byName.get(n)?.link !== to).map(([n]) => `link ${n}`),
        ...Object.entries(x.specials).filter(([n, k]) => byName.get(n)?.special !== k).map(([n]) => `special ${n}`),
        ...x.absent.filter((n) => byName.has(n)).map((n) => `not ${n}`)];
      check(!missing.length && a.names === x.names && a.boot === x.boot && a.udf === x.udf && (!x.volume || a.volume === x.volume),
        `readIso: ${x.file}: ${a.entries.length} entries, ${a.names}${a.boot ? ', boot' : ''}${a.udf ? ', udf' : ''} (${missing.slice(0, 4).join(', ')})`);
      let ok = 0;
      for (const [n, f] of Object.entries(x.files)) {
        const e = byName.get(n);
        if (e && e.size === (await fx2(f)).size && same(await read(openIsoEntry(blob, e)), await bytes(await fx2(f)))) ok++;
        else if (e) check(false, `uniso: ${x.file}: ${n} differs`);
      }
      const n = Object.keys(x.files).length;
      check(ok === n && (!x.zisofs || x.zisofs.every((z) => byName.get(z)?.zisofs)) && (!x.zisofs || !byName.get('random.bin').zisofs),
        `uniso: ${x.file}: ${ok}/${n} files read back${x.zisofs ? ' (zisofs inflated)' : ''}`);
    }
    const hand = await readIso(await fx2('hand.iso'));
    const big = hand.entries.find((e) => e.name === 'BIG.BIN');
    check(big?.extents.length === 3 && big.size === 10340 && hand.entries.filter((e) => e.name === 'BIG.BIN').length === 1
      && hand.entries.some((e) => e.name === 'LOOP/BACK' && e.dir) && !hand.entries.some((e) => e.name.startsWith('LOOP/BACK/')),
      `readIso: a file in three extents is one entry; a folder loop is walked once (${hand.entries.map((e) => e.name).join(' ')})`);
    check(hand.volume === 'HAND' && big.mtime?.toISOString() === '2024-05-06T07:08:09.000Z', `readIso: volume name, record date (${big?.mtime?.toISOString()})`);
    const full = await fx2('hand.iso');
    const inter = await err(async () => read(openIsoEntry(full, hand.entries.find((e) => e.name === 'INTER.BIN'))));
    const noRoot = await err(async () => readIso(full.slice(0, 18 * 2048))); // the descriptors, not the root folder
    const notIso = await err(async () => readIso(await fx2('src/random.bin')));
    check(inter === 'INTER.BIN has no data to read' && noRoot === 'the ISO is cut off' && notIso === 'not an ISO 9660 image',
      `readIso: an interleaved file isn't read; cut off; not an ISO (${inter} | ${noRoot} | ${notIso})`);
    const lastFile = hand.entries.filter((e) => !e.dir && !e.special).sort((p, q) => q.extents.at(-1)[0] - p.extents.at(-1)[0])[0];
    const pastEnd = await err(async () => read(openIsoEntry(full.slice(0, lastFile.extents.at(-1)[0] + 10), lastFile)));
    check(pastEnd === `the ISO is cut off: ${lastFile.name} runs past its end`, `openIsoEntry: data past the end of a cut-off image (${pastEnd})`);
    const types = [];
    for (const f of manifest.isos.map((x) => x.file)) types.push(await sniffFile(await fx2(f)));
    check(types.every((t) => t === 'iso') && await isIso(full) && !(await isIso(await fx2('src/random.bin'))), `sniffFile: iso (${types.join()})`);

    // UDF (lib/udf.js): by hand, one for each kind of partition.
    for (const x of manifest.udfs.images) {
      const blob = await fx2(x.file);
      let a;
      try { a = await readUdf(blob); } catch (e) { check(false, `readUdf: ${x.file}: ${e.message}`); continue; }
      const byName = new Map(a.entries.map((e) => [e.name, e]));
      let good = 0;
      for (const [n, f] of Object.entries(x.files)) {
        const e = byName.get(n);
        const want = await bytes(await fx2(f));
        if (e?.size === want.length && same(await read(openUdfEntry(blob, e)), want)) good++;
        else check(false, `readUdf: ${x.file}: ${n} ${e ? 'differs' : 'is missing'}`);
      }
      check(good === Object.keys(x.files).length && a.volume === 'HAND UDF' && a.revision === x.revision, `readUdf: ${x.file}: ${good} files read back, volume "${a.volume}", UDF ${a.revision}`);
      const hello = byName.get('hello.txt');
      check(hello?.mtime?.toISOString() === '2024-05-06T12:08:09.000Z' && hello.mode === 0o444 && byName.get('split.bin')?.mode === 0o777
        && byName.get('link')?.link === '../sub/nested.csv' && byName.get('pipe')?.special === 'fifo' && !byName.has('gone.txt')
        && byName.get('sub/back')?.dir && a.entries.length === 12,
        `readUdf: ${x.file}: time, modes, a link, a FIFO, no deleted file, a loop walked once (${a.entries.length}: ${hello?.mtime?.toISOString()} ${hello?.mode} ${byName.get('link')?.link})`);
    }
    const udf = await fx2('udf-plain.udf');
    const patched = async (o, ...v) => { const b = await bytes(udf); b.set(v, o); return new Blob([b]); };
    const reserve = await readUdf(await patched(100 * 2048 + 30, 1, 2, 3));
    check(reserve.entries.length === 12 && reserve.volume === 'HAND UDF', 'readUdf: damaged volume descriptors, read from their copy');
    const plain = await readUdf(udf);
    const split = plain.entries.find((e) => e.name === 'split.bin');
    const errs = [
      await err(async () => readUdf(await fx2('src/random.bin'))), await err(async () => readUdf(udf.slice(0, 200 * 2048))),
      await err(async () => readUdf(await patched((300 + 41) * 2048 + 60, 9))), await err(async () => readUdf((await fx2('udf-virtual201.udf')).slice(0, -2048))),
      await err(async () => read(openUdfEntry(udf.slice(0, split.runs.at(-1)[0] + 5), split))),
      await err(async () => read(openUdfEntry(udf, plain.entries.find((e) => e.name === 'pipe')))),
    ];
    check(JSON.stringify(errs) === JSON.stringify(['not a UDF image', 'the image is cut off', 'the UDF part is damaged: a file entry fails its checksum',
      'no allocation table at the end of the image: the disc wasn\'t finished, or the image is cut off', 'the image is cut off: split.bin runs past its end', 'pipe has no data to read']),
      `readUdf: errors (${errs.join(' | ')})`);

    // Which of the two is read, of an image with both (readDisc).
    const stub = await fx2('udf-stub.iso');
    const both = await readDisc(stub);
    const isoOnly = await readIso(stub);
    check(both.names === 'udf' && both.discs.join() === 'iso,udf' && both.entries.length === 12 && isoOnly.entries.map((e) => e.name).join() === 'README.TXT',
      `readDisc: the UDF files, not the ISO 9660 part's README (${both.names}, ${both.entries.length})`);
    const spoilt = await bytes(stub);
    spoilt.fill(0xee, 100 * 2048, 125 * 2048);
    const fallback = await readDisc(new Blob([spoilt]));
    check(fallback.names === 'iso9660' && fallback.entries.length === 1 && /^the UDF part is damaged/.test(fallback.udfError), `readDisc: damaged UDF, so the ISO 9660 part (${fallback.udfError})`);
    const neither = await err(async () => readDisc(await fx2('src/random.bin')));
    const kinds = [await sniffFile(udf), await sniffFile(stub), await sniffFile(await fx2('udf-plain512.udf'))];
    check(neither === 'not an ISO 9660 or UDF image' && kinds.join() === 'iso,iso,iso', `readDisc: neither; sniffFile: UDF (${neither} | ${kinds})`);
    const said = [(await describeFile(udf)).text, (await describeFile(stub)).text];
    check(said[0] === 'UDF 1.02 disc image, volume "HAND UDF"' && said[1] === 'ISO 9660 CD / DVD image, volume "HAND"; also a UDF 1.02 disc image, volume "HAND UDF"', `describeFile: UDF (${said.join(' | ')})`);
    if (manifest.isos.some((x) => x.file === 'boot-udf.iso')) {
      // genisoimage's own UDF tree, next to its ISO 9660 one.
      const g = await fx2('boot-udf.iso');
      const u = await readUdf(g);
      let n = 0;
      for (const s of manifest.sources) {
        const e = u.entries.find((q) => q.name === s);
        if (e && same(await read(openUdfEntry(g, e)), await bytes(await fx2(`src/${s}`)))) n++;
      }
      check(n === manifest.sources.length && (await readDisc(g)).names === 'rockridge', `readUdf: genisoimage's UDF: ${n}/${manifest.sources.length} files; readDisc keeps to Rock Ridge`);
      // A file the ISO 9660 part has less of (over 4 GB, in real ones): then it's the UDF one.
      const b = await bytes(g);
      const id = new TextEncoder().encode('RANDOM.BIN;1');
      for (let i = 33; i < 1 << 20; i++) if (id.every((c, k) => b[i + k] === c)) b.fill(0, i - 23, i - 15); // its size, in the record before the name
      const more = await readDisc(new Blob([b]));
      check(more.names === 'udf' && more.entries.find((e) => e.name === 'random.bin').size > 0, `readDisc: the UDF part when it holds more than Rock Ridge's (${more.names})`);
    }
  }

  // 6c. base64 / unbase64, checked byte for byte against Python's output.
  if (wants('base64')) {
    const fx = fx2;
    const run = async (s) => bytes(await streamToBlob(s));
    const fail = async (s) => { try { await run(s); return ''; } catch (e) { return e.message; } };
    const txt = (s) => new Blob([s]).stream();
    const rnd = await bytes(await fx('src/random.bin'));
    // Tiny chunks, to cross every 3-byte and 4-char boundary.
    const chunked = (b, n) => new ReadableStream({
      start(c) { for (let i = 0; i < b.length; i += n) c.enqueue(b.slice(i, i + n)); c.close(); },
    });
    check(same(await run(base64Encode(chunked(rnd, 7))), await bytes(await fx('random.b64'))), 'base64: matches GNU-style 76-column output');
    check(same(await run(base64Encode(chunked(rnd, 1000), { wrap: 0 })), await bytes(await fx('random.w0.b64'))), 'base64: wrap 0 matches b64encode');
    const enc = async (s, wrap = 0) => new TextDecoder().decode(await run(base64Encode(txt(s), { wrap })));
    check(await enc('') === '' && await enc('', 76) === '' && await enc('f') === 'Zg==' && await enc('fo') === 'Zm8='
      && await enc('foo') === 'Zm9v' && await enc('foob', 76) === 'Zm9vYg==\n', 'base64: RFC 4648 vectors, empty input');
    check(same(await run(base64Decode((await fx('random.b64')).stream())), rnd), 'unbase64: wrapped');
    check(same(await run(base64Decode(chunked(await bytes(await fx('random.b64')), 5))), rnd), 'unbase64: 5-byte chunks');
    check(same(await run(base64Decode((await fx('random.w0.b64')).stream())), rnd), 'unbase64: one line');
    check(same(await run(base64Decode((await fx('random-url.txt')).stream())), rnd.subarray(0, 1000)), 'unbase64: base64url, no padding');
    const png = await bytes(await fx('png.bin'));
    check(same(await run(base64Decode(chunked(await bytes(await fx('pixel.txt')), 3))), png), 'unbase64: data: URL (prefix split across chunks)');
    check(new TextDecoder().decode(await run(base64Decode((await fx('concat.b64')).stream()))) === 'abcdef', 'unbase64: concatenated padded inputs');
    let m = await fail(base64Decode((await fx('not.b64')).stream()));
    check(m === "not base64: unexpected '<' at byte 0", `unbase64: rejects non-base64 (${m})`);
    m = await fail(base64Decode(txt('Zm9v\nZm9v=')));
    check(m === "not base64: unexpected '=' at byte 9", `unbase64: '=' in the wrong place (${m})`);
    m = await fail(base64Decode(txt('Zg===')));
    check(m === "not base64: unexpected '=' at byte 4", `unbase64: too much padding (${m})`);
    m = await fail(base64Decode(txt('Zm9vY')));
    check(m.includes('cut off'), `unbase64: one char left over (${m})`);
    m = await fail(base64Decode(txt('data:text/plain,hello')));
    check(m === 'data: URL is not base64 (text/plain)', `unbase64: non-base64 data: URL (${m})`);
    check(parseDataUrl('data:') === undefined && parseDataUrl('Zm9v') === null && parseDataUrl('DATA:;base64,')?.mime === 'text/plain',
      'parseDataUrl');
    check(unbase64Name('photo.png.b64', { ext: 'jpg' }) === 'photo.png' && unbase64Name('x.b64') === 'x.bin'
      && unbase64Name('image.txt', { ext: 'png' }) === 'image.png' && unbase64Name('a.bin') === 'a.bin.out'
      && unbase64Name('data.BASE64', { ext: 'pdf' }) === 'data.pdf', 'unbase64Name');
    check(sniffType(png)?.ext === 'png' && sniffType(rnd) === null && sniffType(new TextEncoder().encode('RIFF....WEBPVP8 '))?.ext === 'webp'
      && sniffType(new TextEncoder().encode('xxxxxxxxWEBP')) === null, 'sniffType');
    {
      const bmp = new Uint8Array(54);
      bmp.set([0x42, 0x4d]);
      bmp[14] = 40;
      const avif = new TextEncoder().encode('\0\0\0\x1cftypavif\0\0\0\0');
      check(sniffType(bmp)?.ext === 'bmp' && sniffType(new TextEncoder().encode('BMW cars are fast, they say')) === null
        && sniffType(avif)?.mime === 'image/avif' && sniffType(new TextEncoder().encode('\0\0\0\x1cftypisom'))?.ext === 'mp4'
        && sniffType(new TextEncoder().encode('\0\0\0\x18ftypcrx '))?.ext === 'cr3'
        && sniffType(new Uint8Array([0x76, 0x2f, 0x31, 1, 2, 0, 0, 0]))?.ext === 'exr',
        'sniffType: BMP (with a real DIB header), AVIF, CR3 before mp4, and OpenEXR');
    }
    check(extForMime('image/svg+xml') === 'svg' && extForMime('application/pdf') === 'pdf' && extForMime('image/png') === 'png'
      && extForMime('application/vnd.ms-excel') === null, 'extForMime');
  }

  // 6e. uuencode / uudecode, checked byte for byte against binascii.b2a_uu (GNU-style "`" for zero).
  if (wants('uuencode')) {
    const run = async (s) => bytes(await streamToBlob(s));
    const fail = async (p) => { try { await p; return ''; } catch (e) { return e.message; } };
    const rnd = await bytes(await fx2('src/random.bin'));
    const chunked = (b, n) => new ReadableStream({
      start(c) { for (let i = 0; i < b.length; i += n) c.enqueue(b.slice(i, i + n)); c.close(); },
    });
    check(same(await run(uuEncode(chunked(rnd, 7), { name: 'random.bin' })), await bytes(await fx2('random.uu'))),
      'uuencode: matches GNU-style output (7-byte chunks)');
    check(same(await run(uuEncode(new Blob([]).stream(), { name: 'empty.txt' })), await bytes(await fx2('empty.uu'))), 'uuencode: empty file');
    let m = await fail(Promise.resolve().then(() => uuEncode(new Blob([]).stream(), { name: 'a\nb' })));
    check(m.includes('line break'), `uuencode: rejects a name with a line break (${m})`);
    // Decode our own output, read in 1-byte and 13-byte chunks via Blob slices of an odd size.
    const own = new Blob([await run(uuEncode(chunked(rnd, 1000), { name: 'r.bin', mode: 0o755 }))]);
    let [e] = await readUu(own);
    check(e.name === 'r.bin' && e.mode === 0o755 && e.size === rnd.length && same(await run(openUuEntry(own, e)), rnd), 'uudecode: round trip');
    const uu = await fx2('random.uu');
    [e] = await readUu(uu);
    check(e.size === rnd.length && same(await run(openUuEntry(uu, e)), rnd), 'uudecode: GNU-style file');
    const sp = await fx2('spaces.uue');
    [e] = await readUu(sp);
    const want = await bytes(await fx2('src/unicodé 名前.txt'));
    check(e.name === 'unicodé 名前.txt' && e.size === want.length && same(await run(openUuEntry(sp, e)), want),
      `uudecode: space for zero, CRLF, trailing spaces stripped, UTF-8 name (${e.name})`);
    const mail = await fx2('mail.txt');
    const list = await readUu(mail);
    const png = await bytes(await fx2('png.bin'));
    check(list.length === 2 && list[0].name === 'dir/hello.txt' && list[1].name === 'pixel.png' && list[1].base64 && list[1].mode === 0o600
      && list[1].size === png.length && same(await run(openUuEntry(mail, list[0])), await bytes(await fx2('src/hello.txt')))
      && same(await run(openUuEntry(mail, list[1])), png), `uudecode: two files in an email, one begin-base64 (${list.map((x) => x.name)})`);
    const [empty] = await readUu(await fx2('empty.uu'));
    check(empty.size === 0 && (await run(openUuEntry(await fx2('empty.uu'), empty))).length === 0, 'uudecode: empty file');
    m = await fail(readUu(await fx2('cut.uu')));
    check(m === "random.bin: cut off (no 'end' line)", `uudecode: cut off (${m})`);
    m = await fail(readUu(await fx2('bad.uu')));
    check(m === "not uuencoded: unexpected 'h' on line 2", `uudecode: bad character (${m})`);
    m = await fail(readUu(new Blob(['hello\nworld\n'])));
    check(m === "not uuencoded: no 'begin' line", `uudecode: no begin line (${m})`);
    m = await fail(readUu(new Blob(['begin 644 a\n#0V%T\n`\nnope\n'])));
    check(m === "not uuencoded: expected 'end' on line 4", `uudecode: junk instead of 'end' (${m})`);
    const noEnd = new Blob(['begin 644 a\n#0V%T\n`\n']);
    [e] = await readUu(noEnd);
    check(new TextDecoder().decode(await run(openUuEntry(noEnd, e))) === 'Cat', "uudecode: missing 'end' after the zero line is fine");
    check(await sniffFile(uu) === 'uu' && await sniffFile(new Blob(['begin-base64 644 x\n'])) === 'uu'
      && await sniffFile(mail) === null && await sniffFile(new Blob(['beginning'])) === null, 'sniffFile: uu');
  }

  // 6f. hex / unhex, against the real xxd, hexdump -C and od.
  if (wants('hex')) {
    const run = async (s) => bytes(await streamToBlob(s));
    const fail = async (p) => { try { await p; return ''; } catch (e) { return e.message; } };
    const txt = (t) => new Blob([t]).stream();
    const rnd = await bytes(await fx2('src/random.bin'));
    const chunked = (b, n) => new ReadableStream({
      start(c) { for (let i = 0; i < b.length; i += n) c.enqueue(b.slice(i, i + n)); c.close(); },
    });
    const xxd = await bytes(await fx2('random.xxd'));
    check(same(await run(hexEncode(chunked(rnd, 7))), xxd), 'hex: matches xxd byte for byte (7-byte chunks)');
    check((await run(hexEncode(txt('')))).length === 0, 'hex: empty file');
    check(same(await run(hexDecode(chunked(xxd, 5))), rnd), 'unhex: xxd dump (5-byte chunks)');
    check(same(await run(hexDecode(chunked(await run(hexEncode(chunked(rnd, 999))), 4096))), rnd), 'unhex: round trip');
    for (const [flags, o] of [['-c7-g3', { cols: 7, group: 3 }], ['-u-g0', { upper: true, group: 0 }], ['-g20', { group: 20 }],
      ['-c256-g1', { cols: 256, group: 1 }], ['-c1-g1', { cols: 1, group: 1 }], ['-u-c12-g4', { upper: true, cols: 12, group: 4 }],
      ['-p-c8', { plain: true, cols: 8 }], ['-p-u', { plain: true, upper: true }]]) {
      const want = await bytes(await fx2(`random${flags}.xxd`));
      const got = await run(hexEncode(chunked(rnd.subarray(0, 5000), 13), o));
      check(same(got, want), `hex ${flags}: matches xxd byte for byte (${got.length} / ${want.length} bytes)`);
      check(same(await run(hexDecode(chunked(got, 777))), rnd.subarray(0, 5000)), `unhex: reads hex ${flags} back`);
    }
    // -s / -l / -o: the op slices the file (hexRange) and starts the offsets there.
    const { hexRange } = await import('../public/ops/hex/op.js');
    for (const [flags, o] of [['-s20-l100', { seek: 20, len: 100 }], ['-s-50', { seek: -50 }], ['-s100-o4096-c8', { seek: 100, offset: 4096, cols: 8 }],
      ['-s0x10-l0x20-p', { seek: 16, len: 32, plain: true }], ['-l0', { len: 0 }], ['-s9999', { seek: 9999 }], ['-o0x1fffffff0-l64', { offset: 0x1fffffff0, len: 64 }]]) {
      const want = await bytes(await fx2(`random${flags}.xxd`));
      const [start, end] = hexRange(5000, o);
      const got = await run(hexEncode(chunked(rnd.subarray(start, end), 13), { ...o, offset: start + (o.offset || 0) }));
      check(same(got, want), `hex ${flags}: matches xxd byte for byte (${got.length} / ${want.length} bytes)`);
    }
    check(hexRange(100, { seek: -100 }).join() === '0,100' && (await fail((async () => hexRange(100, { seek: -101 }))())).includes('the file is 100 bytes')
      && hexRange(100, { seek: 90, len: 50 }).join() === '90,100', 'hexRange: from the end, past the start, past the end');
    const hello = await bytes(await fx2('src/unicodé 名前.txt'));
    check(same(await run(hexDecode((await fx2('hello.xxd')).stream())), hello), 'unhex: xxd -u -c 8 -g 1');
    check(same(await run(hexDecode(chunked(await bytes(await fx2('random.p.hex')), 3))), rnd.subarray(0, 10000)), 'unhex: xxd -p (plain, 3-byte chunks)');
    const rep = await bytes(await fx2('rep.bin'));
    check(same(await run(hexDecode((await fx2('rep.hexdump')).stream())), rep), "unhex: hexdump -C with '*' lines");
    check(same(await run(hexDecode(txt(hexDump(rnd.subarray(0, 1000))))), rnd.subarray(0, 1000)), "unhex: the viewer's Hex mode");
    const gap = await run(hexDecode(txt('00000000: 4142  AB\n00000010: 4344  CD\n')));
    check(gap.length === 18 && gap[1] === 66 && gap[2] === 0 && gap[15] === 0 && gap[16] === 67, 'unhex: xxd offset jump filled with zeros');
    check(new TextDecoder().decode(await run(hexDecode(txt('\n  48 65 6C\r\n6c 6f\n')))) === 'Hello', 'unhex: plain hex with spaces, CRLF, upper case');
    let m = await fail(run(hexDecode((await fx2('intel.hex')).stream())));
    check(m.includes('Intel HEX'), `unhex: Intel HEX is named (${m})`);
    m = await fail(run(hexDecode((await fx2('hello.od')).stream())));
    check(m === 'not hex: odd number of digits (7) on line 1', `unhex: rejects od output (${m})`);
    m = await fail(run(hexDecode(txt('4865\n6c6x\n'))));
    check(m === "not hex: unexpected 'x' on line 2", `unhex: bad character (${m})`);
    m = await fail(run(hexDecode(txt('486'))));
    check(m.includes('odd number'), `unhex: odd digits at the end (${m})`);
    m = await fail(run(hexDecode(txt('00000010: 4142\n00000000: 4344\n'))));
    check(m === 'xxd dump: offset goes backwards on line 2', `unhex: offset backwards (${m})`);
    m = await fail(run(hexDecode(txt('00000000: 4142\nhello\n'))));
    check(m.includes("line 2 doesn't start with an offset"), `unhex: junk line in an xxd dump (${m})`);
    m = await fail(run(hexDecode(txt('00000000  41 42  |AB|\n*\n'))));
    check(m.includes("ends with '*'"), `unhex: hexdump cut off after '*' (${m})`);
    check(hexFormat('\n00000000: 4142') === 'xxd' && hexFormat('00000000  41 42 ') === 'hexdump' && hexFormat('4142') === 'plain'
      && hexFormat('') === 'plain', 'hexFormat');
    check(await sniffFile(await fx2('random.xxd')) === 'hex' && await sniffFile(await fx2('rep.hexdump')) === 'hex'
      && await sniffFile(await fx2('random.p.hex')) === null && await sniffFile(await fx2('intel.hex')) === null, 'sniffFile: hex');
    check(decodedName('a.bin.hex', ['hex', 'xxd']) === 'a.bin' && decodedName('dump.txt', ['hex'], { ext: 'png' }) === 'dump.png'
      && decodedName('x.XXD', ['hex', 'xxd']) === 'x.bin', 'decodedName');
  }

  // 6g. Text encodings (lib/textenc.js), against GNU basenc and Python.
  if (wants('textenc')) {
    const run = async (s) => bytes(await streamToBlob(s));
    const fail = async (p) => { try { await p; return ''; } catch (e) { return e.message; } };
    const txt = (t) => new Blob([t]).stream();
    const str = async (s) => new TextDecoder().decode(await run(s));
    const chunked = (b, n) => new ReadableStream({
      start(c) { for (let i = 0; i < b.length; i += n) c.enqueue(b.slice(i, i + n)); c.close(); },
    });
    const rnd = await bytes(await fx2('src/random.bin'));
    const fix = async (n) => bytes(await fx2(n));
    const b32 = await fix('random.b32'), b32hex = await fix('random.b32hex');
    check(same(await run(base32Encode(chunked(rnd, 7))), b32), 'base32: matches basenc --base32 (7-byte chunks)');
    check(same(await run(base32Encode(chunked(rnd, 1000), { hex: true })), b32hex), 'base32hex: matches basenc --base32hex');
    check(same(await run(base32Encode(txt(rnd.subarray(0, 1003)), { wrap: 0 })), await fix('short.w0.b32')), 'base32: wrap 0 matches base32 -w 0');
    const vec = ['', 'f', 'fo', 'foo', 'foob', 'fooba', 'foobar'];
    const b32v = ['', 'MY======', 'MZXQ====', 'MZXW6===', 'MZXW6YQ=', 'MZXW6YTB', 'MZXW6YTBOI======'];
    const b32hv = ['', 'CO======', 'CPNG====', 'CPNMU===', 'CPNMUOG=', 'CPNMUOJ1', 'CPNMUOJ1E8======'];
    let ok = true;
    for (let i = 0; i < vec.length; i++) {
      ok &&= await str(base32Encode(txt(vec[i]), { wrap: 0 })) === b32v[i] && await str(base32Encode(txt(vec[i]), { hex: true, wrap: 0 })) === b32hv[i];
      ok &&= await str(base32Decode(txt(b32v[i]))) === vec[i] && await str(base32Decode(txt(b32hv[i]), { hex: true })) === vec[i];
    }
    check(ok, 'base32 / base32hex: RFC 4648 vectors both ways');
    check(same(await run(base32Decode(chunked(b32, 5))), rnd) && same(await run(base32Decode(chunked(b32hex, 3), { hex: true })), rnd),
      'unbase32: basenc output (5- and 3-byte chunks)');
    check(await str(base32Decode(txt('mzxw6ytboi\n'))) === 'foobar' && await str(base32Decode(txt('MZXQ====MZXW6===\n'))) === 'fofoo',
      'unbase32: lower case, no padding, concatenated padded inputs');
    let m = await fail(run(base32Decode(txt('MZXW1'))));
    check(m === "not base32: unexpected '1' at byte 4", `unbase32: bad character (${m})`);
    m = await fail(run(base32Decode(txt('MZX'))));
    check(m.includes('cut off'), `unbase32: impossible group length (${m})`);
    m = await fail(run(base32Decode(txt('MZXQ==MZ'))));
    check(m.includes("more '=' expected"), `unbase32: data inside the padding (${m})`);

    const zeros = await fix('zeros.bin');
    check(same(await run(ascii85Encode(chunked(rnd, 7))), await fix('random.a85')), 'ascii85: matches a85encode(wrapcol=76, adobe=True)');
    check(same(await run(ascii85Encode(chunked(zeros, 3))), await fix('zeros.a85')), "ascii85: 'z' groups and a short last group");
    check(await str(ascii85Encode(txt(''))) === '<~~>\n' && await str(ascii85Encode(txt('hello'))) === '<~BOu!rDZ~>\n', 'ascii85: empty, short');
    check(same(await run(ascii85Decode(chunked(await fix('random.a85'), 5))), rnd) && same(await run(ascii85Decode(chunked(await fix('zeros.a85'), 1))), zeros)
      && same(await run(ascii85Decode((await fx2('plain.a85')).stream())), rnd.subarray(0, 1001)), 'unascii85: Adobe, z, 1-byte chunks, no delimiters');
    check(await str(ascii85Decode(txt(' <~ BOu!r\nDZ ~> \n'))) === 'hello' && await str(ascii85Decode(txt('y'))) === '    ',
      "unascii85: whitespace around everything, 'y' for spaces");
    m = await fail(run(ascii85Decode(txt('<~BOu!rDZ~>x'))));
    check(m === "not ascii85: unexpected 'x' at byte 11 after '~>'", `unascii85: data after ~> (${m})`);
    m = await fail(run(ascii85Decode(txt('BOu!rD{'))));
    check(m === "not ascii85: unexpected '{' at byte 6", `unascii85: bad character (${m})`);
    m = await fail(run(ascii85Decode(txt('s8W-"'))));
    check(m.includes('too big'), `unascii85: group over 2^32 (${m})`);
    m = await fail(run(ascii85Decode(txt('BOu!rD'))));
    check(m.includes('one character'), `unascii85: one character left over (${m})`);

    const qpSrc = await fix('qp-src.txt');
    const qpOut = await run(qpEncode(chunked(rnd, 13)));
    await post('/upload/written.qp', new Blob([qpOut]));
    const qpText = await run(qpEncode(chunked(qpSrc, 2)));
    await post('/upload/written-text.qp', new Blob([qpText]));
    check(same(await run(qpDecode(chunked(qpOut, 7))), rnd) && same(await run(qpDecode(chunked(qpText, 1))), qpSrc), 'qp: our encoder round trip');
    check(same(await run(qpDecode(chunked(await fix('random.qp'), 3))), rnd), 'unqp: binascii.b2a_qp of random bytes');
    check(same(await run(qpDecode(chunked(await fix('text.qp'), 1))), await fix('text.qp.out')), 'unqp: same as a2b_qp on b2a_qp text (1-byte chunks)');
    check(await str(qpEncode(txt('a = b \n\tx'))) === 'a =3D b=20\n\tx=\n' && await str(qpEncode(txt(''))) === '', 'qp: =, trailing space, soft break at the end');
    check(await str(qpDecode(txt('a=3d=ZZ b= \t\r\nc=\nd=4'))) === 'a==ZZ bcd=4' && await str(qpDecode(txt('x='))) === 'x',
      'unqp: lower case, junk escapes kept, soft breaks with spaces/CRLF/EOF');

    check(same(await run(urlEncode(chunked(rnd, 7))), await fix('random.urlenc')), 'url: matches quote(safe="")');
    check(same(await run(urlEncode(txt(qpSrc), { form: true })), (await fix('form.urlenc')).subarray(0, -1)), 'form: matches quote_plus');
    check(same(await run(urlDecode(chunked(await fix('random.urlenc'), 2))), rnd) && same(await run(urlDecode(chunked(await fix('form.urlenc'), 3), { form: true })), qpSrc),
      'unurl: quote and quote_plus output (final newline dropped)');
    check(await str(urlDecode(txt('a%2fb+c%zz%4'))) === 'a/b+c%zz%4' && await str(urlDecode(txt('a+b\nc\r\n'), { form: true })) === 'a b\nc',
      'unurl: + only in form, bad % kept, only trailing line breaks dropped');

    for (const e of ENCODINGS) {
      check(same(await run(e.decode(chunked(await run(e.encode(chunked(rnd, 4099))), 999))), rnd), `${e.id}: round trip`);
    }
    const det = async (n) => detectEncoding(new TextDecoder('latin1').decode((await fix(n)).subarray(0, 4096)));
    check(await det('random.b32') === 'base32' && await det('random.b32hex') === 'base32hex' && await det('random.a85') === 'ascii85'
      && await det('plain.a85') === 'ascii85' && await det('random.qp') === 'qp' && await det('text.qp') === 'qp'
      && await det('random.urlenc') === 'url' && await det('form.urlenc') === 'form', 'detectEncoding: each fixture');
    check(detectEncoding('hello world\n') === null && detectEncoding('') === null && detectEncoding('just some text, really.') === null
      && detectEncoding('<html>') === null, 'detectEncoding: plain text is none of them');
    check(decodedTextName('photo.png.b32', 'base32') === 'photo.png' && decodedTextName('mail.txt', 'qp', { ext: 'pdf' }) === 'mail.pdf'
      && decodedTextName('x.urlenc', 'form') === 'x.bin', 'decodedTextName');
  }

  // 6d. tar / untar: read what Python's tarfile and GNU tar wrote, write tars Python checks (verify_tar).
  if (wants('tar')) {
    const src = async (n) => bytes(await fx2(`src/${n}`));
    const read = async (s) => bytes(await streamToBlob(s));
    const fail = async (p) => { try { await p; return ''; } catch (e) { return e.message; } };
    for (const t of manifest.tars) {
      const blob = await fx2(t.file);
      const { entries, compressed } = await readTar(blob);
      const files = entries.filter((e) => e.kind === 'file');
      check(files.length === t.count && compressed === (/gz$/.test(t.file) ? 'gzip' : null),
        `${t.file}: ${files.length} files listed (expected ${t.count}), compressed ${compressed}`);
      let ok = 0;
      for (const name of t.check) {
        const e = entries.find((x) => x.name === (t.prefix || '') + name);
        if (e && same(await read(openTarEntry(blob, e, { compressed })), await src(name))) ok++;
        else check(false, `${t.file}: ${name} ${e ? 'content differs' : 'missing'}`);
      }
      check(ok === t.check.length, `${t.file}: ${ok} files match their source`);
      if (t.long) {
        const e = entries.find((x) => x.name === manifest.long);
        check(e && new TextDecoder().decode(await read(openTarEntry(blob, e, { compressed }))) === 'long\n', `${t.file}: 240-byte name`);
      }
      if (!t.prefix) {
        const link = entries.find((x) => x.name === 'link-to-hello');
        const dir = entries.find((x) => x.name === 'dir');
        const hello = entries.find((x) => x.name === 'hello.txt');
        check(link?.kind === 'symlink' && link.link === 'hello.txt' && link.size === 0 && dir?.dir
          && hello.mtime?.getTime() === 1715000000 * 1000, `${t.file}: symlink, folder and mtime`);
      }
      // One pass: every file's data in order; unread streams are skipped.
      let n = 0, good = 0;
      for await (const { entry, stream } of tarWalk(blob, { compressed })) {
        if (!stream) continue;
        n++;
        if (n % 2) { await stream.cancel(); continue; }
        const name = entry.name.replace(/^\.\//, '');
        if (!manifest.sources.includes(name) || same(await read(stream), await src(name))) good++;
      }
      check(n === t.count && good === Math.floor(n / 2), `${t.file}: tarWalk reads ${n} files, ${good} checked`);
    }
    check(await fail(readTar(await fx2('corrupt.tar'))) === 'corrupt tar header at byte 512', 'readTar: bad header checksum');
    check(await fail(readTar(new Blob(['hello '.repeat(200)]))) === 'not a tar file', 'readTar: rejects non-tar');
    check(await fail(readTar((await fx2('ustar.tar')).slice(0, 5000))) === 'tar file is cut off', 'readTar: cut-off tar');
    const empty = await readTar(new Blob([new Uint8Array(10240)]));
    check(empty.entries.length === 0, 'readTar: empty archive (only zero blocks)');

    // Writer: sources + a long name, with a set mtime. Python checks both files.
    const items = [];
    for (const name of manifest.sources) {
      items.push({ name, file: new File([await fx2(`src/${name}`)], name.split('/').pop(), { lastModified: 1715000000 * 1000 }) });
    }
    items.push({ name: manifest.long, file: new File(['long\n'], 'long.txt', { lastModified: 1715000000 * 1000 }) });
    let progress = 0;
    const tar = await streamToBlob(createTar(items, { onProgress: (d) => { progress = d; } }));
    await post('/upload/written.tar', tar);
    await post('/upload/written.tar.gz', await streamToBlob(gzip(createTar(items))));
    const total = items.reduce((a, i) => a + i.file.size, 0);
    check(tar.size % 10240 === 0 && progress === total, `createTar: 10 KB records, progress ${progress}/${total}`);
    const back = await readTar(tar);
    let rt = 0;
    for (const it of items) {
      const e = back.entries.find((x) => x.name === it.name);
      if (e && same(await read(openTarEntry(tar, e)), await bytes(it.file))) rt++;
    }
    check(rt === items.length && back.entries.filter((e) => e.dir).length === 4, `createTar: round trip ${rt}/${items.length}, 4 folders`);
    // --format gnu (././@LongLink) and ustar (no extra headers; the long name can't go in).
    const gnuTar = await streamToBlob(createTar(items, { format: 'gnu' }));
    await post('/upload/written.gnu.tar', gnuTar);
    const plain = items.filter((it) => it.name !== manifest.long);
    await post('/upload/written.ustar.tar', await streamToBlob(createTar(plain, { format: 'ustar' })));
    const gback = await readTar(gnuTar);
    let grt = 0;
    for (const it of items) {
      const e = gback.entries.find((x) => x.name === it.name);
      if (e && same(await read(openTarEntry(gnuTar, e)), await bytes(it.file))) grt++;
    }
    check(grt === items.length && gback.entries.length === back.entries.length, `createTar gnu: round trip ${grt}/${items.length}`);
    let ustarErr = '';
    try { createTar(items, { format: 'ustar' }); } catch (e) { ustarErr = e.message; }
    check(/^deep\/d+\/: name too long for ustar .*\(and 1 more\); use pax or gnu$/.test(ustarErr), `createTar ustar: refuses long names before writing (${ustarErr})`);
    let fmtErr = '';
    try { createTar(items, { format: 'v7' }); } catch (e) { fmtErr = e.message; }
    check(fmtErr === "unknown tar format 'v7'", 'createTar: unknown format');
    // A size over 8 GB goes in a pax header (gnu: base-256). Only the start of the stream is read.
    const huge = { size: 9e9, lastModified: 0, stream: () => new ReadableStream({ pull(c) { c.enqueue(new Uint8Array(65536)); } }) };
    const head = await readStart(createTar([{ name: 'big.bin', file: huge }]), 4096);
    let big = null;
    for await (const { entry } of tarWalk(new Blob([head.bytes]))) { big = entry; break; }
    check(big?.name === 'big.bin' && big.size === 9e9, `createTar: 9 GB size in a pax header (${big?.size})`);
    const ghead = await readStart(createTar([{ name: 'big.bin', file: huge }], { format: 'gnu' }), 4096);
    let gbig = null;
    for await (const { entry } of tarWalk(new Blob([ghead.bytes]))) { gbig = entry; break; }
    check(gbig?.size === 9e9 && ghead.bytes[124] === 0x80 && ghead.bytes[512] === 0, `createTar gnu: 9 GB size in base-256 (${gbig?.size})`);
    let bigErr = '';
    try { createTar([{ name: 'big.bin', file: huge }], { format: 'ustar' }); } catch (e) { bigErr = e.message; }
    check(bigErr === 'big.bin: 8 GB or more, too big for ustar; use pax or gnu', `createTar ustar: refuses 8 GB (${bigErr})`);
    let paxOk = true;
    for (let i = 0; i < 300; i++) {
      const r = paxRecord('k', 'é'.repeat(i));
      if (parseInt(r, 10) !== new TextEncoder().encode(r).length) paxOk = false;
    }
    check(paxOk && paxRecord('path', 'x') === '9 path=x\n', 'paxRecord: length counts itself');
    check(tarName('a', true) === 'a.tar.gz' && tarName('a.tar.gz', false) === 'a.tar' && tarName('b.tgz', true) === 'b.tar.gz'
      && tarName('', false) === 'archive.tar', 'tarName');

    // Content sniffing for routing.
    const types = [];
    for (const n of ['pax.tar.gz', 'named.txt.gz', 'ustar.tar', 'python.zip', 'src/random.bin']) types.push(await sniffFile(await fx2(n)));
    check(types.join() === 'tar.gz,gz,tar,zip,', `sniffFile (${types.join()})`);
  }

  // 6e. ar / unar: GNU ar, BSD-style and dpkg-deb fixtures; written ar / .deb checked by verify_ar.
  if (wants('ar')) {
    const read = async (s) => bytes(await streamToBlob(s));
    const fail = async (p) => { try { await p; return ''; } catch (e) { return e.message; } };
    let deb = null;
    for (const a of manifest.ars) {
      const blob = await fx2(a.file);
      const { entries, symbols, flavor } = await readAr(blob);
      check(entries.length === a.count && (a.deb || (symbols === a.symbols && flavor === a.flavor)),
        `${a.file}: ${entries.length} members (expected ${a.count}), ${flavor}, symbols ${symbols}`);
      let ok = 0;
      for (const [base, path] of Object.entries(a.check)) {
        const e = entries.find((x) => x.name === base);
        if (e && same(await read(openArEntry(blob, e)), await bytes(await fx2(`src/${path}`)))) ok++;
        else check(false, `${a.file}: ${base} ${e ? 'content differs' : 'missing'}`);
      }
      if (!a.deb) check(ok === a.count, `${a.file}: ${ok} members match their source`);
      if (a.deb) deb = { blob, entries };
    }
    if (deb) {
      const names = deb.entries.map((e) => e.name);
      const data = deb.entries.find((e) => e.name === 'data.tar.gz');
      const inner = data && deb.blob.slice(data.offset, data.offset + data.size);
      const tar = inner && await readTar(inner);
      const hello = tar?.entries.find((e) => e.name.endsWith('zm-test/hello.txt'));
      check(names.join() === 'debian-binary,control.tar.gz,data.tar.gz' && hello
        && same(await read(openTarEntry(inner, hello, { compressed: true })), await bytes(await fx2('src/hello.txt'))),
        `pkg.deb: members ${names.join()}, data.tar.gz opens with untar`);
      const xdeb = await fx2('pkg-xz.deb');
      const xd = (await readAr(xdeb)).entries.find((e) => e.name === 'data.tar.xz');
      const xinner = xd && xdeb.slice(xd.offset, xd.offset + xd.size);
      const xtar = xinner && await readTar(xinner);
      const xhello = xtar?.entries.find((e) => e.name.endsWith('zm-test/hello.txt'));
      check(xtar?.compressed === 'xz' && xhello && same(await read(openTarEntry(xinner, xhello, { compressed: 'xz' })), await bytes(await fx2('src/hello.txt'))),
        'pkg-xz.deb (dpkg-deb -Zxz): data.tar.xz opens with untar');
      // Pack the three members again: dpkg-deb must accept it (verify_ar).
      const items = [];
      for (const e of deb.entries) items.push({ name: e.name, file: new File([await read(openArEntry(deb.blob, e))], e.name) });
      await post('/upload/written.deb', await streamToBlob(createAr(items)));
    }
    if (manifest.ars.some((a) => a.file === 'gnu.a')) {
      check(await fail(readAr(await fx2('corrupt.a'))) === 'corrupt ar header at byte 8', 'readAr: bad header');
      check(await fail(readAr(await fx2('cut.a'))) === 'ar archive is cut off', 'readAr: cut-off archive');
    }
    check(await fail(readAr(new Blob(['hello '.repeat(20)]))) === 'not an ar archive', 'readAr: rejects non-ar');
    check((await fail(readAr(await fx2('thin.a')))).startsWith('thin ar archive'), 'readAr: rejects thin archives');
    check((await readAr(new Blob(['!<arch>\n']))).entries.length === 0, 'readAr: empty archive');

    // Writer: every source, paths dropped to their last part. Odd sizes get a "\n" pad.
    const items = [];
    for (const name of manifest.sources) {
      items.push({ name, file: new File([await fx2(`src/${name}`)], name.split('/').pop(), { lastModified: 1715000000 * 1000 }) });
    }
    let progress = 0;
    const ar = await streamToBlob(createAr(items, { onProgress: (d) => { progress = d; } }));
    await post('/upload/written.a', ar);
    const back = await readAr(ar);
    let rt = 0;
    for (const it of items) {
      const e = back.entries.find((x) => x.name === it.name.split('/').pop());
      if (e && same(await read(openArEntry(ar, e)), await bytes(it.file)) && e.mtime?.getTime() === 1715000000 * 1000) rt++;
    }
    const total = items.reduce((a, i) => a + i.file.size, 0);
    check(rt === items.length && back.flavor === 'gnu' && progress === total, `createAr: round trip ${rt}/${items.length}, progress ${progress}/${total}`);
    check((await fail((async () => arNames([{ name: 'a/x.o' }, { name: 'b/x.o' }]))())) === 'two files are named x.o: ar has no folders'
      && arNames([{ name: 'd/e/f.o' }]).join() === 'f.o', 'arNames: last part of the path, duplicates rejected');
    check(arName('lib') === 'lib.a' && arName('x.deb') === 'x.deb' && arName('') === 'archive.a' && arName('y.A') === 'y.A', 'arName');
    const types = [];
    for (const n of ['gnu.a', 'bsd.a', 'pkg.deb']) if (manifest.ars.some((a) => a.file === n)) types.push(await sniffFile(await fx2(n)));
    check(types.every((t) => t === 'a' || t === 'deb') && (!manifest.ars.some((a) => a.deb) || types.includes('deb')), `sniffFile: ar (${types.join()})`);
  }

  // 6f. cpio / uncpio: GNU cpio in newc/crc/odc/bin, links, end-to-end archives; written ones checked by verify_cpio.
  if (wants('cpio')) {
    const src = async (n) => bytes(await fx2(`src/${n}`));
    const read = async (s) => bytes(await streamToBlob(s));
    const fail = async (p) => { try { await p; return ''; } catch (e) { return e.message; } };
    for (const c of manifest.cpios) {
      const blob = await fx2(c.file);
      const start = c.rpm ? (await readRpm(blob)).payload : 0;
      const { entries, compressed, parts, formats, trailing, error } = await readCpio(blob, { start });
      const files = entries.filter((e) => e.kind === 'file');
      const wantParts = c.parts || [c.file.endsWith('.gz') ? 'gzip' : null];
      const wantError = c.error ? `the ${wantParts[1]}-compressed part at byte ${c.second}: ${c.error}` : null;
      check((c.files === null || files.length === c.files) && formats.join() === c.formats.join() && compressed === wantParts[0]
        && parts.map((p) => p.compressed).join() === wantParts.join() && (!c.second || parts[1].start === c.second)
        && trailing === (c.trailing || 0) && error === wantError,
        `${c.file}: ${files.length} files (expected ${c.files}), formats ${formats}, parts ${parts.map((p) => p.compressed)}, `
        + `trailing ${trailing}, error ${error}`);
      let ok = 0;
      for (const name of c.check) {
        const e = entries.findLast((x) => x.name === name); // concat.cpio has two hello.txt: the later one wins, as on extract
        if (e && same(await read(openCpioEntry(blob, e, { parts })), await src(name))) ok++;
        else check(false, `${c.file}: ${name} ${e ? 'content differs' : 'missing'}`);
      }
      if (c.check.length) check(ok === c.check.length, `${c.file}: ${ok} files match their source`);
      if (c.file === 'newc.cpio') {
        const dir = entries.find((e) => e.name === 'dir/sub');
        const hello = entries.find((e) => e.name === 'hello.txt');
        check(dir?.dir && hello?.mode > 0 && !entries.some((e) => e.name === '.' || e.name.startsWith('./')),
          'newc.cpio: folders, "./" dropped, no "." entry');
      }
      if (c.links) {
        const hello = entries.find((e) => e.name === 'hello.txt');
        const hard = entries.find((e) => e.name === 'hard.txt');
        const soft = entries.find((e) => e.name === 'soft');
        const fifo = entries.find((e) => e.name === 'fifo');
        const want = await src('hello.txt');
        let linkOk;
        if (c.formats[0] === 'newc') {
          // The data is stored once (in the last of the two); the other is listed as a link to it.
          const [holder, other] = hello?.kind === 'file' ? [hello, hard] : [hard, hello];
          linkOk = holder?.kind === 'file' && other?.kind === 'link' && other.link === holder.name
            && same(await read(openCpioEntry(blob, holder)), want);
        } else {
          linkOk = hello?.kind === 'file' && hard?.kind === 'file' && same(await read(openCpioEntry(blob, hard)), want);
        }
        check(linkOk && soft?.kind === 'symlink' && soft.link === 'hello.txt' && soft.size === 0
          && fifo?.special === 'fifo' && fifo.size === 0, `${c.file}: hard link, symlink, FIFO`);
      }
    }
    if (manifest.cpios.length) {
      // One pass over a .cpio.gz: every file's data in order; unread streams are skipped.
      const blob = await fx2('newc.cpio.gz');
      const { entries } = await readCpio(blob);
      let n = 0, good = 0;
      for await (const { entry, stream } of cpioWalk(blob, entries, { compressed: true })) {
        if (!stream) continue;
        n++;
        if (n % 2) { await stream.cancel(); continue; }
        if (same(await read(stream), await src(entry.name))) good++;
      }
      check(n === manifest.sources.length && good === Math.floor(n / 2), `cpioWalk: one pass over a .cpio.gz (${good}/${Math.floor(n / 2)} read)`);
      const links = await fx2('links-newc.cpio');
      const lr = await readCpio(links);
      const walked = [];
      for await (const { entry, stream } of cpioWalk(links, lr.entries)) { walked.push(`${entry.kind}:${!!stream}`); await stream?.cancel(); }
      check(walked.filter((w) => w === 'file:true').length === 1 && walked.includes('link:false') && walked.includes('fifo:false'),
        `cpioWalk: only real files get a stream (${walked.join()})`);
      check(await fail(readCpio(await fx2('corrupt.cpio'))) === 'corrupt cpio header at byte 0', 'readCpio: bad header');
      check(await fail(readCpio(await fx2('cut.cpio'))) === 'cpio archive is cut off', 'readCpio: cut-off archive');
    }
    if (manifest.cpios.some((c) => c.file === 'initrd-xz.img')) {
      // An initramfs: the microcode from the first part, everything else from the compressed one, in one walk.
      const blob = await fx2('initrd-xz.img');
      const r = await readCpio(blob);
      const micro = r.entries.find((e) => e.name === 'kernel/x86/microcode/GenuineIntel.bin');
      const microOk = micro?.part === 0 && micro.size === 4000 && (await read(openCpioEntry(blob, micro, { parts: r.parts }))).length === 4000;
      let good = 0, n = 0;
      for await (const { entry, stream } of cpioWalk(blob, r.entries, { parts: r.parts })) {
        if (!stream) continue;
        n++;
        const data = await read(stream);
        if (entry.part === 1 ? same(data, await src(entry.name)) : data.length === 4000) good++;
      }
      check(microOk && n === manifest.sources.length + 1 && good === n, `initrd-xz.img: microcode, then the xz part, in one walk (${good}/${n})`);
      // A part that's cut off inside: the walk stops after the listed entries, without the error.
      const cut = await fx2('initrd-cut.img');
      const rc = await readCpio(cut);
      let walked = 0;
      const walkErr = await fail((async () => { for await (const { stream } of cpioWalk(cut, rc.entries, { parts: rc.parts })) { walked++; await stream?.cancel(); } })());
      check(rc.parts[1].count > 0 && walked === rc.entries.length && walkErr === '', `initrd-cut.img: walk keeps to the listed entries (${walked}/${rc.entries.length}${walkErr ? `, ${walkErr}` : ''})`);
    }
    if (manifest.cpios.some((c) => c.rpm)) {
      const rpm = await readRpm(await fx2('hello-xz.rpm'));
      check(rpm.name === 'hello' && rpm.version === '1.0' && rpm.release === '1.fc41' && rpm.arch === 'x86_64' && !rpm.source
        && rpm.payloadCompressor === 'xz' && rpmLabel(rpm) === 'hello-1.0-1.fc41.x86_64' && (await readRpm(await fx2('hello-plain.rpm'))).payloadCompressor === null,
        `readRpm: name, version, release, arch, compressor (${rpmLabel(rpm)}, ${rpm.payloadCompressor})`);
      check(await fail(readRpm(await fx2('newc.cpio'))) === 'not an rpm package' && isRpm(Uint8Array.of(0xed, 0xab, 0xee, 0xdb))
        && await sniffFile(await fx2('hello-xz.rpm')) === 'rpm', 'readRpm: rejects non-rpm; sniffFile: rpm');
    }
    check(await fail(readCpio(new Blob(['hello '.repeat(20)]))) === 'not a cpio archive', 'readCpio: rejects non-cpio');
    check(await fail(readCpio(new Blob([]))) === 'empty file', 'readCpio: empty file');
    check(cpioFormat(new TextEncoder().encode('070701')) === 'newc' && cpioFormat(Uint8Array.of(0x71, 0xc7)) === 'bin-be'
      && cpioFormat(new TextEncoder().encode('07070x')) === null, 'cpioFormat');

    // Writer: every source, with folders; uploaded for GNU cpio to read.
    const items = [];
    for (const name of manifest.sources) {
      items.push({ name, file: new File([await fx2(`src/${name}`)], name.split('/').pop(), { lastModified: 1715000000 * 1000 }) });
    }
    let progress = 0;
    const cp = await streamToBlob(createCpio(items, { onProgress: (d) => { progress = d; } }));
    await post('/upload/written.cpio', cp);
    await post('/upload/written.cpio.gz', await streamToBlob(gzip(createCpio(items))));
    const back = await readCpio(cp);
    let rt = 0;
    for (const it of items) {
      const e = back.entries.find((x) => x.name === it.name);
      if (e && same(await read(openCpioEntry(cp, e)), await bytes(it.file)) && e.mtime?.getTime() === 1715000000 * 1000) rt++;
    }
    const total = items.reduce((a, i) => a + i.file.size, 0);
    check(rt === items.length && back.entries.filter((e) => e.dir).length === 2 && cp.size % 512 === 0 && progress === total,
      `createCpio: round trip ${rt}/${items.length}, 2 folders, progress ${progress}/${total}`);
    check(cpioName('a', true) === 'a.cpio.gz' && cpioName('a.cpio.gz', false) === 'a.cpio' && cpioName('', false) === 'archive.cpio'
      && cpioName('x.CPIO', true) === 'x.cpio.gz', 'cpioName');
    if (manifest.cpios.length) {
      const types = [];
      for (const n of ['newc.cpio', 'odc.cpio', 'newc.cpio.gz', 'bin.cpio']) types.push(await sniffFile(await fx2(n)));
      check(types.join() === 'cpio,cpio,cpio.gz,', `sniffFile: cpio (${types.join()})`);
    }
  }

  // 6h. Hashes and checksum lists (reference values from hashlib / zlib, lists from coreutils).
  if (wants('hash')) {
    const H = manifest.hashes;
    const ids = ALGOS.map((a) => a.id);
    const rnd = await bytes(await fx2('src/random.bin'));
    for (const id of ids) {
      let bad = 0;
      for (let n = 0; n <= 300; n++) {
        const h = hasher(id);
        h.update(rnd.subarray(0, n));
        if (toHex(h.digest()) !== H.prefixes[n][id]) bad++;
      }
      check(bad === 0, `${id}: every length 0..300 matches hashlib (${bad} wrong)`);
    }
    // Every source file, all algorithms in one pass, fed in odd-sized chunks.
    let wrong = [];
    for (const name of manifest.sources) {
      const data = await bytes(await fx2(`src/${name}`));
      let i = 0, k = 0;
      const sizes = [1, 63, 64, 65, 127, 128, 129, 1000, 4096, 7];
      const stream = new ReadableStream({
        pull(c) {
          if (i >= data.length) return c.close();
          const n = sizes[k++ % sizes.length];
          c.enqueue(data.slice(i, i += n));
        },
      });
      const got = await hashStream(stream, ids);
      for (const id of ids) if (got[id] !== H.files[name][id]) wrong.push(`${name}/${id}`);
    }
    check(wrong.length === 0, `hashStream: all sources, odd chunks (${wrong.join(' ') || 'all match'})`);
    const ac = new AbortController();
    ac.abort();
    let aborted = false;
    try { await hashStream(new Blob(['x']).stream(), ['md5'], { signal: ac.signal }); } catch (e) { aborted = e.name === 'AbortError'; }
    check(aborted, 'hashStream: stops on an aborted signal');
    // Throughput, for the docs (always passes).
    const big = new Uint8Array(16 << 20).map((_, i) => i * 31);
    const speed = ids.map((id) => {
      const h = hasher(id), t0 = performance.now();
      for (let o = 0; o < big.length; o += 65536) h.update(big.subarray(o, o + 65536));
      h.digest();
      return `${id} ${Math.round(16 / ((performance.now() - t0) / 1000))}`;
    });
    check(true, `hash speed MB/s: ${speed.join(', ')}`);

    // Lists written by coreutils.
    const text = async (n) => (await fx2(n)).text();
    let l = parseSums(await text('SHA256SUMS'), 'sha256');
    check(l.entries.length === manifest.sources.length && l.skipped === 0
      && l.entries.every((e) => e.algo === 'sha256' && e.hex === H.files[e.name]?.sha256), 'parseSums: sha256sum output, unicode names');
    l = parseSums(await text('tag.md5'));
    check(l.entries.length === manifest.sources.length && l.entries.every((e) => e.algo === 'md5' && e.hex === H.files[e.name]?.md5),
      'parseSums: md5sum --tag');
    l = parseSums(await text('star.sha1'));
    check(l.entries.length === 2 && l.entries[0].name === 'hello.txt' && l.entries[0].hex === H.files['hello.txt'].sha1, 'parseSums: sha1sum -b (*name)');
    l = parseSums(await text('odd.sha256'));
    check(l.entries.length === 2 && l.entries[0].name === 'back\\slash.txt' && l.entries[1].name === 'new\nline.txt'
      && l.entries[0].hex === H.x.sha256, `parseSums: escaped names (${JSON.stringify(l.entries.map((e) => e.name))})`);
    l = parseSums(await text('odd.tag'));
    check(l.entries[0]?.name === 'back\\slash.txt' && l.entries[0].algo === 'sha512' && l.entries[0].hex === H.x.sha512, 'parseSums: escaped --tag line');
    l = parseSums(await text('check.sfv'));
    check(l.entries.length === 2 && l.entries[1].name === 'dir/sub/nested.csv' && l.entries[1].hex === H.files['dir/sub/nested.csv'].crc32,
      'parseSums: SFV with CRLF and a comment');
    l = parseSums('hello\nBLAKE2b (a) = ' + 'ab'.repeat(64) + '\n' + H.x.md5 + '  a\n');
    check(l.entries.length === 1 && l.skipped === 2, 'parseSums: skips lines it does not understand');

    // Lists we write: sha256sum -c checks them (run_tests.py).
    const rows = manifest.sources.map((name) => ({ name, sums: H.files[name] }));
    await post('/upload/written.SHA256SUMS', formatSums(rows, ['sha256']));
    await post('/upload/written.MD5SUMS', formatSums(rows, ['md5']));
    await post('/upload/written.CHECKSUMS', formatSums(rows, ['sha256', 'sha512']));
    await post('/upload/written.odd.sha256', formatSums([{ name: 'back\\slash.txt', sums: H.x }, { name: 'new\nline.txt', sums: H.y }], ['sha256']));
    const sfv = formatSums(rows, ['crc32']);
    const back = parseSums(sfv).entries;
    check(back.length === rows.length && back.every((e, i) => e.name === rows[i].name && e.hex === rows[i].sums.crc32 && e.algo === 'crc32'),
      'formatSums: SFV round trip');
    const multi = parseSums(formatSums(rows, ['crc32', 'md5', 'sha384'])).entries;
    check(multi.length === rows.length * 3 && multi.every((e) => H.files[e.name][e.algo] === e.hex), 'formatSums: tagged lines round trip');

    check(sumsFileAlgo('SHA256SUMS') === 'sha256' && sumsFileAlgo('x.iso.sha256') === 'sha256' && sumsFileAlgo('a.MD5') === 'md5'
      && sumsFileAlgo('CHECKSUMS') === '' && sumsFileAlgo('sums.sfv') === 'crc32' && sumsFileAlgo('b2sums') === null
      && sumsFileAlgo('notes.txt') === null, 'sumsFileAlgo');
    const e1 = parseExpected(` ${H.x.sha1.toUpperCase()} `), e2 = parseExpected('DE:AD:BE:EF'), e3 = parseExpected('xyz');
    check(e1?.hex === H.x.sha1 && e1.algos.join() === 'sha1' && e2?.algos.join() === 'crc32' && e3 === null
      && parseExpected('abc') === null, 'parseExpected');
  }

  // 6i. Images: header info, and conversions in a worker (checked with Pillow by run_tests.py).
  if (wants('images') && manifest.images) {
    const img = (n) => fx2(`img/${n}`);
    const info = async (n) => imageInfo(await img(n));
    const fmt = (i) => `${i.format} ${i.width}x${i.height}${i.alpha ? ' alpha' : ''}${i.animated ? ' anim' : ''} d${i.depth} o${i.orientation} [${i.meta}]`;
    const infos = {};
    for (const n of ['opaque.png', 'opaque.bmp', 'photo.webp', 'alpha.png', 'rotated.jpg', 'anim.gif', 'anim.png', 'anim.webp',
      'deep.png', 'lossless.webp', 'icons.ico', 'alpha.qoi', 'alpha.tga', 'rle.tga', 'palette.tga', 'opaque.ppm', 'deep.pgm',
      'ascii.ppm', 'packed.pbm', 'alpha.pam']) infos[n] = await info(n);
    const expect = {
      'opaque.png': 'png 64x48 d8 o1 []', 'opaque.bmp': 'bmp 64x48 d8 o1 []', 'photo.webp': 'webp 64x48 d8 o1 []',
      'alpha.png': 'png 64x48 alpha d8 o1 [text]', 'rotated.jpg': 'jpg 20x40 d8 o6 [EXIF,GPS location,ICC profile]',
      'anim.gif': 'gif 32x32 anim d8 o1 []', 'anim.png': 'png 32x32 anim d8 o1 []', 'deep.png': 'png 32x32 d16 o1 []',
      'icons.ico': 'ico 48x48 alpha d8 o1 []', 'alpha.qoi': 'qoi 40x24 alpha d8 o1 []', 'alpha.tga': 'tga 40x24 alpha d8 o1 []',
      'rle.tga': 'tga 64x48 d8 o1 []', 'palette.tga': 'tga 64x48 d8 o1 []', 'opaque.ppm': 'pnm 64x48 d8 o1 []',
      'deep.pgm': 'pnm 32x32 d16 o1 []', 'ascii.ppm': 'pnm 64x48 d8 o1 [comment]', 'packed.pbm': 'pnm 30x20 d1 o1 []',
      'alpha.pam': 'pnm 40x24 alpha d8 o1 []',
    };
    for (const [n, want] of Object.entries(expect)) check(fmt(infos[n]) === want, `imageInfo: ${n} (${fmt(infos[n])})`);
    check(infos['anim.webp'].format === 'webp' && infos['anim.webp'].animated && infos['anim.webp'].width === 32,
      `imageInfo: animated WebP (${fmt(infos['anim.webp'])})`);
    check(infos['lossless.webp'].alpha && infos['lossless.webp'].width === 48 && infos['lossless.webp'].height === 32,
      `imageInfo: lossless WebP with alpha (${fmt(infos['lossless.webp'])})`);
    check(infos['icons.ico'].sizes === 3, 'imageInfo: ICO counts its sizes');
    check(['opaque.ppm', 'deep.pgm', 'packed.pbm', 'alpha.pam', 'rle.tga', 'alpha.qoi'].map((n) => infos[n].label).join() === 'PPM,PGM,PBM,PAM,TGA,QOI',
      'imageInfo: PNM / TGA / QOI labels');
    // A TGA has no magic number: without the TGA 2.0 footer it takes a .tga name.
    const bare = (await img('rle.tga')).slice(0, -26);
    let bareMsg = '';
    try { await imageInfo(bare); } catch (e) { bareMsg = e.message; }
    check(bareMsg.startsWith('not an image') && (await imageInfo(new File([bare], 'x.TGA'))).format === 'tga',
      'imageInfo: a TGA without its footer is one only by name');
    // Some programs leave junk in the colour map fields of a TGA that has no colour map.
    const junk = await img('junk.tga'), [jpng, rpng] = await Promise.all([junk, await img('rle.tga')].map(async (f) => bytes(await convertImage(f, { type: 'png' })).catch(() => [])));
    check(fmt(await info('junk.tga').catch(() => ({}))) === 'tga 64x48 d8 o1 []' && jpng.length > 0 && same(jpng, rpng), 'convert: a TGA with junk in its unused colour map fields');
    const bareTga = await streamToBlob(offload('image', new File([bare], 'x.tga'), { type: 'png' })).catch((e) => e);
    const sig = bareTga instanceof Blob ? new Uint8Array(await bareTga.slice(0, 4).arrayBuffer()) : [];
    check(sig[1] === 0x50 && sig[2] === 0x4e && sig[3] === 0x47, `convert: a footerless TGA by its name, through offload (${bareTga.message || sig})`);
    check(imageNotes({ ...infos['opaque.ppm'], width: 64, height: 48 }, 'ico').join('; ') === '16, 32, 48 px icons; padded to a square'
      && imageNotes(infos['icons.ico'], 'ico').join('; ') === '16, 32, 48 px icons; made again from the largest of its 3 sizes'
      && imageNotes(infos['alpha.qoi'], 'ppm')[0] === 'any transparency becomes white'
      && imageNotes(infos['deep.pgm'], 'tga').join('; ') === '16-bit: written as 8-bit; lossless', 'imageNotes: ICO, PPM, TGA');
    const notes = imageNotes(infos['rotated.jpg'], 'png').join('; ');
    check(notes === 'turned upright from its EXIF orientation; EXIF, GPS location dropped; ICC colour profile dropped (colours converted to sRGB); lossless',
      `imageNotes: rotated.jpg as PNG (${notes})`);
    check(imageNotes(infos['alpha.png'], 'jpeg').join('; ') === 'any transparency becomes white; text dropped; lossy, quality 90'
      && imageNotes(infos['alpha.png'], 'webp').join('; ') === 'text dropped; lossy, quality 90'
      && imageNotes(infos['anim.gif'], 'png')[0] === 'only the first frame is kept'
      && imageNotes(infos['deep.png'], 'png')[0] === '16-bit: written as 8-bit', 'imageNotes: transparency, frames, depth');
    let msg = '';
    try { await imageInfo(new Blob(['hello, world'])); } catch (e) { msg = e.message; }
    check(msg.startsWith('not an image this can convert'), `imageInfo: rejects a non-image (${msg})`);
    check(convertedName('Photo.JPG', 'png') === 'Photo.png' && convertedName('scan', 'jpeg') === 'scan.jpg'
      && convertedName('a.b.webp', 'bmp') === 'a.b.bmp', 'convertedName');
    check(tooBig(16384, 16384) === null && /megapixels/.test(tooBig(20000, 20000)) && /a side/.test(tooBig(40000, 10)), 'tooBig');
    check(await canWrite('image/png') && await canWrite('image/jpeg') && await canWrite('image/bmp') && !(await canWrite('image/avif'))
      && await canWrite('image/gif'), 'canWrite: PNG, JPEG, BMP, GIF (ours) yes; AVIF no (the canvas silently gives PNG)');
    msg = '';
    try { await convertImage(await img('opaque.png'), { type: 'avif' }); } catch (e) { msg = e.message; }
    check(msg === "can't write avif images", `convertImage: refuses an output it can't write (${msg})`);
    msg = '';
    // A PNG signature and no header. (A cut-off or damaged image isn't an error: the browser
    // decodes what it can, as when showing it.)
    try { await convertImage(new Blob(['\x89PNG\r\n\x1a\n', 'x'.repeat(200)])); } catch (e) { msg = e.message; }
    check(msg.startsWith("can't decode this image"), `convertImage: a broken image fails clearly (${msg})`);

    // TIFF (lib/tiff.js): header info read from the IFDs (Pillow's are at the end of the file).
    const TIFS = ['raw', 'lzw', 'deflate', 'packbits', 'jpeg', 'lzma', 'zstd', 'rgba', 'g16', 'be16', 'palette', 'cmyk', 'float', 'big',
      'orient6', 'pages', 'tiled', 'planar', 'grey4', 'assoc', 'meta'].map((n) => `tif-${n}.tif`).concat(['g3', 'g3-2d', 'g4', 'rle'].map((n) => `fax-${n}.tif`));
    const tifs = {};
    for (const n of TIFS) tifs[n] = await info(n);
    const tifExpect = {
      'tif-raw.tif': 'tif 64x48 d8 o1 []', 'tif-lzw.tif': 'tif 64x48 d8 o1 []', 'tif-jpeg.tif': 'tif 64x48 d8 o1 []',
      'tif-rgba.tif': 'tif 40x24 alpha d8 o1 []', 'tif-g16.tif': 'tif 40x30 d16 o1 []', 'tif-orient6.tif': 'tif 48x64 d8 o6 []',
      'tif-pages.tif': 'tif 64x48 d8 o1 [text,ICC profile]', 'tif-meta.tif': 'tif 50x37 d8 o1 [EXIF,GPS location,XMP]', 'fax-g4.tif': 'tif 203x61 d1 o1 []',
      'tif-float.tif': 'tif 32x16 d32 o1 []', 'tif-tiled.tif': 'tif 50x37 d8 o1 []', 'tif-assoc.tif': 'tif 50x37 alpha d8 o1 []',
    };
    for (const [n, want] of Object.entries(tifExpect)) check(fmt(tifs[n]) === want, `imageInfo: ${n} (${fmt(tifs[n])})`);
    check(['raw', 'lzw', 'deflate', 'packbits', 'jpeg', 'lzma', 'zstd'].map((n) => tifs[`tif-${n}.tif`].compression).join()
      === 'uncompressed,LZW,Deflate,PackBits,JPEG,LZMA,zstd'
      && ['g3', 'g3-2d', 'g4', 'rle'].map((n) => tifs[`fax-${n}.tif`].compression).join() === 'CCITT G3 fax,CCITT G3 fax,CCITT G4 fax,CCITT RLE',
      'imageInfo: TIFF compressions');
    check(tifs['tif-big.tif'].label === 'BigTIFF' && tifs['tif-raw.tif'].label === 'TIFF' && tifs['tif-pages.tif'].pages === 3
      && tifs['tif-raw.tif'].pages === 1, `imageInfo: BigTIFF label, TIFF pages (${tifs['tif-big.tif'].label}, ${tifs['tif-pages.tif'].pages})`);
    const tifNotes = imageNotes(tifs['tif-pages.tif'], 'png').join('; ');
    check(tifNotes === '3 pages: only the first is kept (-f picks another); text dropped; ICC colour profile dropped (colours not converted); lossless',
      `imageNotes: a 3-page TIFF (${tifNotes})`);
    check(imageNotes(tifs['tif-orient6.tif'], 'png')[0] === 'turned upright from its Orientation tag'
      && imageNotes(tifs['tif-float.tif'], 'png')[0] === '32-bit: written as 8-bit', 'imageNotes: TIFF orientation, float depth');
    let jp2 = '';
    try { await info('tif-jp2.tif'); } catch (e) { jp2 = e.message; }
    check(jp2 === "TIFF, 50 × 37 (JPEG 2000): can't convert it: JPEG 2000 isn't read", `imageInfo: a TIFF it can't decode says why (${jp2})`);
    jp2 = '';
    try { await convertImage(await img('tif-jp2.tif')); } catch (e) { jp2 = e.message; }
    check(jp2 === "can't decode this TIFF: JPEG 2000 isn't read", `convertImage: a TIFF it can't decode (${jp2})`);

    // OpenRaster / Krita: zips of layers, read for their mergedimage.png.
    const ora = await info('layers.ora'), kra = await info('art.kra');
    check(fmt(ora) === 'ora 40x24 alpha d8 o1 []' && ora.label === 'OpenRaster' && ora.layers === 3
      && fmt(kra) === 'kra 64x48 d8 o1 []' && kra.label === 'Krita' && kra.layers === 2,
      `imageInfo: OpenRaster and Krita, from the merged image; layers counted, not groups (${fmt(ora)} ${ora.layers}, ${fmt(kra)} ${kra.layers})`);
    const oraNotes = imageNotes(ora, 'png').join('; ');
    check(oraNotes === 'the merged image only: 3 layers not kept (-f picks one); lossless', `imageNotes: OpenRaster (${oraNotes})`);
    let old = '';
    try { await info('old.ora'); } catch (e) { old = e.message; }
    check(old === "this OpenRaster file has no merged image (mergedimage.png, required since OpenRaster 0.0.5), and convert doesn't combine layers itself",
      `imageInfo: an OpenRaster file without a merged image says why (${old})`);
    old = '';
    try { await convertImage(await img('old.ora')); } catch (e) { old = e.message; }
    check(old.startsWith('this OpenRaster file has no merged image'), `convertImage: an OpenRaster file without a merged image (${old})`);
    const layeredTypes = [];
    for (const n of ['layers.ora', 'old.ora', 'art.kra']) layeredTypes.push(await sniffFile(await img(n)));
    check(layeredTypes.join() === 'ora,ora,kra' && await sniffFile(await fx2('python.zip')) === 'zip',
      `sniffFile: OpenRaster and Krita by their mimetype entry, other zips stay zip (${layeredTypes})`);
    // Photoshop (lib/psd.js): the merged image, built by hand in run_tests.py (make_psd_fixtures).
    const PSDS = ['psd-rgb.psd', 'psb-rgb.psb', 'psd-flat-layers.psd', 'psd-alpha.psd', 'psd-grey16.psd', 'psd-index.psd', 'psd-cmyk.psd',
      'psd-bitmap.psd', 'psd-lab.psd', 'psd-float.psd'];
    const psds = {};
    for (const n of PSDS) psds[n] = await info(n);
    const psdFmt = (i) => `${fmt(i)} ${i.label} L${i.layers}${i.colour ? ` ${i.colour}` : ''}`;
    const psdExpect = {
      'psd-rgb.psd': 'psd 64x48 d8 o1 [ICC profile,XMP] Photoshop L2', 'psb-rgb.psb': 'psd 64x48 d8 o1 [] Photoshop PSB L1',
      'psd-flat-layers.psd': 'psd 64x48 d8 o1 [] Photoshop L0', 'psd-alpha.psd': 'psd 40x24 alpha d8 o1 [] Photoshop L2',
      'psd-grey16.psd': 'psd 40x30 d16 o1 [] Photoshop L2 grey', 'psd-index.psd': 'psd 64x48 alpha d8 o1 [] Photoshop L0 indexed',
      'psd-cmyk.psd': 'psd 64x48 d8 o1 [] Photoshop L0 CMYK', 'psd-bitmap.psd': 'psd 30x20 d1 o1 [] Photoshop L0 bitmap',
      'psd-lab.psd': 'psd 64x48 d8 o1 [] Photoshop L0 Lab', 'psd-float.psd': 'psd 32x16 d32 o1 [] Photoshop L1',
    };
    for (const [n, want] of Object.entries(psdExpect)) check(psdFmt(psds[n]) === want, `imageInfo: ${n} (${psdFmt(psds[n])})`);
    const psdNotes = (n) => imageNotes(psds[n], 'png').join('; ');
    check(psdNotes('psd-rgb.psd') === 'the merged image only: 2 layers not kept (-f picks one); XMP dropped; ICC colour profile dropped (colours not converted); lossless'
      && psdNotes('psd-flat-layers.psd') === 'lossless'
      && psdNotes('psd-cmyk.psd') === 'CMYK: made RGB without a colour profile, so colours are rough; lossless'
      && psdNotes('psd-float.psd') === 'the merged image only: 1 layer not kept (-f picks one); 32-bit (linear light): made sRGB, clipped to 0-1; 32-bit: written as 8-bit; lossless',
      `imageNotes: Photoshop (${['psd-rgb.psd', 'psd-flat-layers.psd', 'psd-cmyk.psd', 'psd-float.psd'].map(psdNotes).join(' | ')})`);
    const refused = [];
    for (const n of ['psd-nocompat.psd', 'psd-multi.psd']) {
      try { await info(n); refused.push('read'); } catch (e) { refused.push(e.message); }
    }
    check(refused[0] === 'Photoshop, 64 × 48: can\'t convert it: it was saved without "Maximize compatibility", so the merged image in it isn\'t real '
      + "(Photoshop leaves it white), and convert doesn't combine layers itself"
      && refused[1] === "Photoshop, 64 × 48: can't convert it: multichannel images aren't read", `imageInfo: Photoshop files it refuses say why (${refused.join(' | ')})`);
    refused.length = 0;
    try { await convertImage(await img('psd-nocompat.psd')); } catch (e) { refused.push(e.message); }
    check(refused[0]?.startsWith('can\'t decode this Photoshop file: it was saved without "Maximize compatibility"'), `convertImage: a PSD without a real merged image (${refused[0]})`);
    check(await sniffFile(await img('psd-rgb.psd')) === 'psd' && await sniffFile(await img('psb-rgb.psb')) === 'psd', 'sniffFile: Photoshop (PSD and PSB)');
    const psdText = [];
    for (const n of ['psd-rgb.psd', 'psb-rgb.psb', 'psd-grey16.psd', 'psd-alpha.psd', 'psd-nocompat.psd']) psdText.push((await describeFile(await img(n))).text);
    check(psdText[0] === 'Photoshop image, 64 × 48, 2 layers, ICC profile, XMP' && psdText[1] === 'Photoshop PSB image, 64 × 48, 1 layer'
      && psdText[2] === 'Photoshop image, 40 × 30, grey, 16-bit, 2 layers' && psdText[3] === 'Photoshop image, 40 × 24, with alpha, 2 layers'
      && psdText[4] === 'Photoshop image', `describeFile: Photoshop (${psdText.join(' | ')})`);
    const layeredText = [];
    for (const n of ['layers.ora', 'art.kra', 'old.ora']) layeredText.push((await describeFile(await img(n))).text);
    check(layeredText[0] === 'OpenRaster image, 40 × 24, with alpha, 3 layers' && layeredText[1] === 'Krita image, 64 × 48, 2 layers'
      && layeredText[2] === 'OpenRaster image', `describeFile: OpenRaster and Krita (${layeredText.join(' | ')})`);

    const several = [];
    for (const n of ['frames.gif', 'frames.png', 'frames.webp', 'opaque.png', 'pages.tiff', 'mixed.ico', 'stack.ora', 'old.ora', 'art.kra', 'layers.psd', 'nocompat-layers.psd', 'psd-flat-layers.psd']) {
      several.push((await describeFile(new File([await img(n)], n))).several);
    }
    check(several.join() === 'frames,frames,frames,,pages,sizes,layers,layers,,layers,layers,', `describeFile: which images have several pictures in them (${several})`);

    const jobs = offloadStats.jobs;
    const conversions = [
      ['opaque.png', 'bmp', 'opaque.bmp'], ['opaque.bmp', 'png', 'opaque-from-bmp.png'], ['photo.webp', 'png', 'photo.png'],
      ['alpha.png', 'jpeg', 'alpha.jpg'], ['alpha.png', 'webp', 'alpha.webp'], ['rotated.jpg', 'png', 'rotated.png'],
      ['anim.gif', 'png', 'anim-gif.png'], ['anim.png', 'png', 'anim-png.png'], ['anim.webp', 'png', 'anim-webp.png'],
      ['deep.png', 'png', 'deep.png'], ['lossless.webp', 'bmp', 'lossless.bmp'], ['icons.ico', 'png', 'icons.png'],
      ['alpha.qoi', 'tga', 'alpha-from-qoi.tga'], ['alpha.qoi', 'png', 'alpha-from-qoi.png'], ['alpha.tga', 'qoi', 'alpha.qoi'],
      ['alpha.pam', 'qoi', 'pam.qoi'], ['opaque.png', 'qoi', 'opaque.qoi'], ['alpha.png', 'tga', 'alpha.tga'],
      ['rle.tga', 'png', 'rle.png'], ['top.tga', 'png', 'top.png'], ['palette.tga', 'png', 'palette.png'],
      ['opaque.ppm', 'png', 'opaque-from-ppm.png'], ['ascii.ppm', 'png', 'ascii-ppm.png'], ['grey.pgm', 'png', 'grey.png'],
      ['deep.pgm', 'png', 'deep-pgm.png'], ['ascii.pbm', 'png', 'ascii-pbm.png'], ['packed.pbm', 'png', 'packed-pbm.png'],
      ['alpha.png', 'ppm', 'alpha.ppm'], ['opaque.png', 'ico', 'opaque.ico'], ['checker.png', 'ico', 'checker.ico'],
      ['opaque.png', 'gif', 'opaque.gif'], ['alpha.png', 'gif', 'alpha.gif'], ['alpha.qoi', 'gif', 'alpha-qoi.gif'],
      ['palette.tga', 'gif', 'palette.gif'], ['grey.pgm', 'gif', 'grey.gif'], ['checker.png', 'gif', 'checker.gif'],
      // GIF's -c and --no-dither.
      ['opaque.png', 'gif', 'opaque-c16.gif', { colours: 16 }], ['opaque.png', 'gif', 'opaque-c16-plain.gif', { colours: 16, dither: false }],
      ['palette.tga', 'gif', 'palette-c16.gif', { colours: 16 }], ['palette.tga', 'gif', 'palette-c8.gif', { colours: 8 }],
      ['alpha.png', 'gif', 'alpha-c2.gif', { colours: 2 }],
      // TIFF in (lib/tiff.js), and out.
      ...TIFS.map((n) => [n, 'png', `from-${n.replace('.tif', '')}.png`]),
      ['opaque.png', 'tiff', 'opaque.tif'], ['alpha.qoi', 'tiff', 'alpha-qoi.tif'], ['tif-lzw.tif', 'tiff', 'tif-again.tif'],
      ['alpha.png', 'tiff', 'alpha-bg.tif', { background: '#000080' }],
      // OpenRaster / Krita: the merged image.
      ['layers.ora', 'png', 'from-ora.png'], ['art.kra', 'png', 'from-kra.png'], ['art.kra', 'jpeg', 'from-kra.jpg'],
      // Photoshop: the merged image.
      ...PSDS.map((n) => [n, 'png', `from-${n.replace('.', '-')}.png`]),
    ];
    for (const [src, type, out, more] of conversions) {
      try {
        const blob = await streamToBlob(offload('image', await img(src), { type, ...more }));
        await post(`/upload/img-out/${out}`, blob);
      } catch (e) {
        check(false, `convert: ${src} -> ${type}: ${e.message}`);
      }
    }
    check(offloadStats.jobs - jobs === conversions.length, `convert: the conversions ran in a worker (${offloadStats.jobs - jobs} jobs)`);
  }

  // 6i, frames. Frames of animations (lib/frames.js): drawn here, checked against Pillow's by run_tests.py.
  if (wants('images') && manifest.images) {
    const { readFrames, framePngs, duration, loopText, MAX_FRAMES } = await import('../public/lib/frames.js');
    const img = (n) => fx2(`img/${n}`);
    const desc = (a) => `${a.label} ${a.width}x${a.height} ${a.frames.length}f ${duration(a)}ms ${loopText(a) || '-'}`;
    const anims = {};
    for (const n of ['frames.gif', 'interlaced.gif', 'frames.png', 'default.png', 'frames.webp', 'lossy.webp', 'opaque.png', 'photo.webp']) {
      try { anims[n] = await readFrames(await img(n)); } catch (e) { check(false, `readFrames ${n}: ${e.message}`); }
    }
    const got = Object.entries(anims).map(([n, a]) => `${n}: ${desc(a)}`).join(' | ');
    check(desc(anims['frames.gif']) === 'GIF 64x48 5f 420ms loops forever' && desc(anims['interlaced.gif']) === 'GIF 64x48 3f 360ms plays once'
      && desc(anims['frames.png']) === 'APNG 64x48 5f 450ms loops forever' && desc(anims['default.png']) === 'APNG 64x48 3f 270ms loops forever'
      && desc(anims['frames.webp']) === 'WebP 64x48 5f 450ms plays 2 times' && desc(anims['lossy.webp']) === 'WebP 64x48 5f 400ms loops forever'
      && desc(anims['opaque.png']) === 'PNG 64x48 1f 0ms -' && desc(anims['photo.webp']) === 'WebP 64x48 1f 0ms -', `readFrames: ${got}`);
    const fg = anims['frames.gif'].frames;
    check(fg.map((f) => f.dispose).join() === 'none,background,previous,none,none' && fg.map((f) => f.delay).join() === '100,50,0,200,70'
      && fg.some((f) => f.x || f.y) && anims['frames.gif'].notes.join() === 'browsers play a delay of 0 or 10 ms as 100 ms',
      `readFrames: a GIF's disposal, delays, offsets (${fg.map((f) => `${f.dispose} ${f.delay} ${f.w}x${f.h}@${f.x},${f.y}`).join(' | ')})`);
    const fp = anims['frames.png'].frames;
    check(fp.map((f) => f.blend).join() === 'source,over,source,over,source' && fp.map((f) => f.dispose).join() === 'none,background,previous,none,background'
      && anims['default.png'].notes.includes("the first image isn't part of the animation: not listed"),
      `readFrames: an APNG's blend and dispose (${fp.map((f) => `${f.blend}/${f.dispose}`).join(' ')})`);
    for (const n of ['frames.gif', 'interlaced.gif', 'frames.png', 'default.png', 'frames.webp', 'lossy.webp']) {
      try {
        for await (const { index, blob } of framePngs(anims[n]).all()) await post(`/upload/frames-out/${n}-${index}.png`, blob);
      } catch (e) {
        check(false, `framePngs ${n}: ${e.message}`);
      }
    }
    for await (const { index, blob } of framePngs(anims['frames.gif'], { raw: true }).all()) await post(`/upload/frames-out/raw-frames.gif-${index}.png`, blob);
    // One at a time, out of order: the same PNGs as the one pass.
    const all = [];
    for await (const { blob } of framePngs(anims['frames.png']).all()) all.push(await bytes(blob));
    const maker = framePngs(anims['frames.png']);
    const order = [3, 1, 4, 4, 0];
    const picked = await Promise.all(order.map((i) => maker.png(i).then(bytes)));
    check(order.every((i, k) => same(picked[k], all[i])), 'framePngs: png(i) in any order gives the frames all() gives');
    // A GIF cut off in its last frame: the frames before it, and a note.
    const whole = await img('frames.gif');
    const cut = await readFrames(whole.slice(0, whole.size - 200));
    check(cut.frames.length === 4 && cut.notes.includes('the file is cut off: the last frame is missing'), `readFrames: a cut-off GIF (${cut.frames.length}, ${cut.notes})`);
    const refused = [];
    for (const b of [await img('opaque.bmp'), new Blob(['GIF89a\x40\x00\x30\x00\x00\x00\x00;'])]) {
      try { await readFrames(b); refused.push('read'); } catch (e) { refused.push(e.message); }
    }
    check(refused[0] === 'not a file this reads frames from (GIF, APNG, WebP, TIFF, CR3, ICO, ICNS, DDS, EXR, OpenRaster or Photoshop)' && refused[1] === 'this GIF has no frames' && MAX_FRAMES === 10000,
      `readFrames: refuses what it can't read (${refused.join(' | ')})`);

    // convert -f: one frame, drawn in the worker. run_tests.py checks the uploads (frames-out/convert-*) against Pillow.
    const { parseFrame, frameIndex } = await import('../public/lib/frames.js');
    const fail = (f) => { try { f(); return ''; } catch (e) { return e.message; } };
    check(parseFrame('3') === 3 && parseFrame(' LAST ') === 'last' && parseFrame('') === null && parseFrame(undefined) === null
      && fail(() => parseFrame('0')) === "-f takes a frame number (1 is the first) or last, not '0'" && fail(() => parseFrame('2-4')) !== ''
      && frameIndex('last', 5) === 4 && frameIndex(5, 5) === 4 && fail(() => frameIndex(9, 5, 'GIF')) === '-f 9: this GIF has 5 frames',
      'parseFrame / frameIndex: a number from 1 or last; past the end says how many there are');
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const wait = async (cond) => { for (let i = 0; i < 100 && !cond(); i++) await sleep(50); return cond(); };
    const croot = document.createElement('div');
    const capi = (await import('../public/ops/convert/op.js')).mount(croot, { options: { to: 'png', quality: 90, width: '', height: '', background: '', frame: '' } });
    const ctext = () => croot.querySelector('.muted')?.textContent || '';
    const cgo = croot.querySelector('button.primary');
    const cadd = async (n) => { await capi.addFiles([{ path: n, file: new File([await img(n)], n) }]); await sleep(100); };
    await cadd('frames.gif');
    check(ctext().startsWith('GIF, 64 × 48 (alpha, 5 frames). As PNG:') && ctext().includes('only the first of 5 frames is kept (-f picks another)'),
      `convert op: an animated GIF says how many frames it has (${ctext()})`);
    let lastMade = null;
    const convertTo = async (opts, upload, dir = 'frames-out') => {
      capi.setOptions(opts);
      await sleep(100);
      // A file of the same name replaces the one made before: look for a new blob, not a longer list.
      const old = new Set(capi.products.items.map((p) => p.blob));
      const made = () => capi.products.items.find((p) => !old.has(p.blob));
      cgo.click();
      if (!await wait(made)) return check(false, `convert -f: nothing made for ${upload} (${croot.textContent.slice(0, 200)})`);
      lastMade = made().blob;
      await post(`/upload/${dir}/${upload}`, lastMade);
      return ctext();
    };
    const t3 = await convertTo({ to: 'png', frame: '3' }, 'convert-frames.gif-2.png');
    check(t3?.includes('only frame 3 of 5 is kept'), `convert op: -f 3 (${t3})`);
    await cadd('frames.png');
    const tl = await convertTo({ to: 'png', frame: 'last' }, 'convert-frames.png-4.png');
    check(tl?.includes('only frame 5 of 5 is kept'), `convert op: -f last of an APNG (${tl})`);
    // The default image isn't a frame: -f 1 is the animation's first frame, not it.
    await cadd('default.png');
    await convertTo({ to: 'png', frame: '1' }, 'convert-default.png-0.png');
    await cadd('frames.webp');
    const tw = await convertTo({ to: 'jpeg', frame: '2' }, 'convert-frames.webp-1.jpg');
    check(tw?.includes('only frame 2 of 5 is kept') && capi.products.items.some((p) => p.name === 'frames.jpg' && p.blob.type === 'image/jpeg'), `convert op: -f 2 of a WebP to JPEG (${tw})`);
    capi.setOptions({ to: 'png', frame: '9' });
    await sleep(100);
    const past = croot.textContent.includes('frames.webp: -f 9: this WebP has 5 frames') && cgo.disabled;
    await cadd('opaque.png');
    const still2 = croot.textContent.includes('opaque.png: -f 9: this PNG has one frame') && cgo.disabled;
    capi.setOptions({ frame: 'last' });
    await sleep(100);
    const stillLast = !cgo.disabled && !ctext().includes('frame');
    capi.setOptions({ frame: 'x' });
    await sleep(100);
    check(past && still2 && stillLast && croot.textContent.includes("-f takes a frame number (1 is the first) or last, not 'x'") && cgo.disabled,
      `convert op: -f past the end, on a still, or not a number (${croot.textContent.slice(0, 300)})`);

    // TIFF pages and ICO / CUR images: each its own size, never combined. run_tests.py checks the PNGs (pages-out/*) against Pillow.
    const pg = {};
    for (const n of ['pages.tiff', 'sizes.ico', 'mixed.ico', 'pointer.cur', 'icon.icns', 'raw.cr2', 'raw.cr3', 'cube.dds', 'layers.exr']) {
      try { pg[n] = await readFrames(await img(n)); } catch (e) { check(false, `readFrames ${n}: ${e.message}`); }
    }
    const pdesc = (a) => a && `${a.label} ${a.kind} ${a.width}x${a.height}: ${a.frames.map((f) => `${f.w}x${f.h} ${f.stored}${f.note ? ` (${f.note})` : ''}${f.error ? ` [${f.error}]` : ''}`).join(' | ')}`;
    check(pdesc(pg['pages.tiff']) === "TIFF pages 40x30: 40x30 LZW, RGB, 8-bit | 20x50 LZW, grey, 8-bit | 16x16 LZW, RGB, 8-bit, alpha"
      + " | 8x6 uncompressed, RGB, 8-bit (thumbnail, small) | 8x6 JPEG 2000, RGB, 8-bit [can't decode it: JPEG 2000 isn't read]",
      `readFrames: a TIFF's pages, their sizes, kinds and names (${pdesc(pg['pages.tiff'])})`);
    check(pdesc(pg['sizes.ico']) === 'ICO icons 48x48: 16x16 PNG, 32-bit | 32x32 PNG, 32-bit | 48x48 PNG, 32-bit'
      && pdesc(pg['mixed.ico']) === 'ICO icons 32x32: 32x32 PNG, 32-bit | 32x32 BMP, 32-bit | 32x32 BMP, 8-bit | 16x16 BMP, 32-bit'
      && pdesc(pg['pointer.cur']) === 'CUR icons 32x32: 16x16 BMP, 32-bit (hotspot 5,7) | 32x32 BMP, 32-bit (hotspot 5,7)',
      `readFrames: an ICO's and a CUR's images (${pdesc(pg['mixed.ico'])} / ${pdesc(pg['pointer.cur'])})`);
    check(pdesc(pg['icon.icns']) === "ICNS icons 256x256: 32x32 black and white | 32x32 8-bit, the Mac's palette | 48x48 4-bit, the Mac's palette | 16x16 RGB and a mask, 32-bit"
      + " | 128x128 RGB and a mask, 32-bit | 16x16 ARGB, 32-bit | 32x32 PNG, 32-bit (16 × 16 @2x) | 64x64 PNG, 32-bit | 256x256 JPEG 2000 [can't decode it: JPEG 2000 isn't read]",
      `readFrames: an .icns file's images (${pdesc(pg['icon.icns'])})`);
    check(pdesc(pg['raw.cr2']) === "Canon raw (CR2) pages 70x50: 48x64 JPEG, YCbCr, 8-bit | 24x16 JPEG, YCbCr, 8-bit | 20x10 uncompressed, RGB, 16-bit"
      + " | 70x50 lossless JPEG, CFA (camera raw), 14-bit [can't decode it: lossless JPEG (the camera's raw data) isn't read]",
      `readFrames: a .cr2's previews and its raw image (${pdesc(pg['raw.cr2'])})`);
    const icns = await imageInfo(await img('icon.icns')), cr2 = await imageInfo(await img('raw.cr2'));
    const says = (i) => `${i.format} ${i.width}x${i.height}${i.alpha ? ' alpha' : ''} d${i.depth} o${i.orientation} [${i.meta}]`;
    check(says(icns) === 'icns 128x128 alpha d8 o1 []' && icns.label === 'ICNS' && icns.sizes === 9
      && imageNotes(icns, 'png').join('; ') === "9 icon sizes: only one is kept (-f picks one); its 256 × 256 (JPEG 2000) image can't be read: the next largest is used; lossless"
      && imageNotes(icns, 'ico').join('; ').includes('made again from the largest of its 9 sizes that can be read'),
      `imageInfo: an .icns is its largest image that can be read (${says(icns)} ${imageNotes(icns, 'png').join('; ')})`);
    check(says(cr2) === 'tif 48x64 d8 o6 []' && cr2.label === 'Canon raw (CR2)' && cr2.raw && cr2.pages === 4
      && imageNotes(cr2, 'jpeg').includes('a camera raw file: only its preview image (the first in the file) is read'), `imageInfo: a .cr2 is its preview (${says(cr2)} ${cr2.label})`);
    // .cr3: the previews largest first, turned as CMT1 says, then the raw data. The camera's settings track isn't an image.
    check(pdesc(pg['raw.cr3']) === "Canon raw (CR3) pages 50x70: 48x64 JPEG, YCbCr, 8-bit | 24x32 JPEG, YCbCr, 8-bit | 12x16 JPEG, YCbCr, 8-bit"
      + " | 50x70 camera raw [can't decode it: the camera's raw data isn't read]" && !pg['raw.cr3'].notes.length,
      `readFrames: a .cr3's previews and its raw image (${pdesc(pg['raw.cr3'])}; ${pg['raw.cr3']?.notes})`);
    const cr3 = await imageInfo(await img('raw.cr3'));
    check(says(cr3) === 'cr3 48x64 d8 o6 [EXIF,GPS location,XMP]' && cr3.label === 'Canon raw (CR3)' && cr3.raw && cr3.pages === 4 && imageNotes(cr3, 'png').join('; ')
      === '4 pages: only the first is kept (-f picks another); a camera raw file: only its preview image (the largest in the file) is read; turned upright from its Orientation tag; EXIF, GPS location, XMP dropped; lossless',
      `imageInfo: a .cr3 is its largest preview (${says(cr3)} ${imageNotes(cr3, 'png').join('; ')})`);
    // Cut off in the full-size JPEG: the middle preview is used. Cut off before any image, or a box with a length too short: says so.
    const cr3Bytes = await bytes(await img('raw.cr3'));
    const boxAt = (t) => { for (let i = 0; ; i++) if (String.fromCharCode(...cr3Bytes.subarray(i, i + 4)) === t) return i - 4; };
    const cutCr3 = new Blob([cr3Bytes.subarray(0, boxAt('mdat') + 100)]), cutInfo = await imageInfo(cutCr3), cutList = await readFrames(cutCr3);
    check(says(cutInfo) === 'cr3 24x32 d8 o6 [EXIF,GPS location,XMP]' && imageNotes(cutInfo, 'png').includes("its 48 × 64 image can't be read: the next largest is used")
      && cutList.frames.map((f) => f.error).join('|') === "||its data is cut off|can't decode it: the camera's raw data isn't read" && cutList.notes.join() === 'the file is cut off',
      `.cr3: cut off in the full-size preview (${says(cutInfo)} | ${cutList.frames.map((f) => f.error).join('|')} | ${cutList.notes})`);
    const shortBox = cr3Bytes.slice();
    shortBox.set([0, 0, 0, 4], boxAt('moov'));
    const badCr3 = await Promise.all([cr3Bytes.subarray(0, 24), shortBox].map((b) => imageInfo(new Blob([b])).then(says, (e) => e.message)));
    check(badCr3.every((m) => m === 'Canon raw (CR3): it has no preview image in it'), `.cr3: nothing in it, or damaged (${badCr3.join(' | ')})`);
    const said = await Promise.all(['icon.icns', 'raw.cr2', 'raw.cr3'].map(async (n) => (await describeFile(new File([await img(n)], n))).text));
    check(said.join(' | ') === 'ICNS image, 128 × 128, with alpha, 9 sizes | Canon raw (CR2) image, 48 × 64, 4 pages | Canon raw (CR3) image, 48 × 64, 4 pages, EXIF, GPS location, XMP', `describeFile: .icns, .cr2 and .cr3 (${said.join(' | ')})`);
    for (const [n, i] of [['icon.icns', 4], ['raw.cr2', 0], ['raw.cr3', 0], ['cube.dds', 0], ['layers.exr', 0]]) {
      const png = await convertImage(await img(n), { type: 'png' }).catch((e) => e);
      if (png instanceof Blob) await post(`/upload/pages-out/convert-${n}-${i}.png`, png);
      else check(false, `convertImage ${n}: ${png.message}`);
    }
    // DDS textures: every pixel format, against run_tests.py make_dds_fixtures.
    const { ddsInfo, readDds } = await import('../public/lib/dds.js');
    const dds = (n) => img(`dds/${n}`), fits = () => {};
    for (const { name, stored, off, hash } of await (await dds('list.json')).text().then(JSON.parse)) {
      try {
        const file = await dds(`${name}.dds`), t = await ddsInfo(file), { pixels } = await readDds(file, fits);
        let got;
        if (hash) got = [...new Uint8Array(await crypto.subtle.digest('SHA-256', pixels))].map((v) => v.toString(16).padStart(2, '0')).join('').slice(0, 16);
        else {
          const want = await bytes(await dds(`${name}.rgba`));
          got = want.length === pixels.length ? want.reduce((m, v, i) => Math.max(m, Math.abs(v - pixels[i])), 0) : 'the wrong size';
        }
        check(t.stored === stored && (hash ? got === hash : got <= off), `readDds: ${name} (${t.stored}, ${hash ? 'pixels' : 'off by'} ${got})`);
      } catch (e) { check(false, `readDds ${name}: ${e.message}`); }
    }
    check(pdesc(pg['cube.dds']) === `DDS images 16x16: ${['+X', '-X', '+Y', '-Y', '+Z', '-Z'].map((f) => `16x16 RGBA, 8-bit (the ${f} face)`).join(' | ')}`
      && pg['cube.dds'].notes.join() === "its smaller copies (1 mip level) aren't listed", `readFrames: a cube map's faces (${pdesc(pg['cube.dds'])}; ${pg['cube.dds']?.notes})`);
    const several = await Promise.all([['array.dds', 2], ['volume.dds', 1]].map(async ([n, k]) => {
      const file = await dds(n), a = await readFrames(file);
      return `${a.group} ${a.frames.map((f) => f.name)} ${(await readDds(file, fits, k)).pixels.subarray(0, 4)}`;
    }));
    check(several.join(' | ') === 'array layer-01,layer-02,layer-03 0,0,255,255 | volume slice-01,slice-02,slice-03 20,20,20,255', `readFrames: a DDS array and volume (${several.join(' | ')})`);
    const cubeInfo = await imageInfo(await img('cube.dds')), lightInfo = await imageInfo(await dds('f32.dds'));
    check(says(cubeInfo) === 'dds 16x16 alpha d8 o1 []' && imageNotes(cubeInfo, 'png').join('; ') === 'a cube map of 6 images: only the first is kept (-f picks another); lossless'
      && imageNotes(lightInfo, 'png').join('; ') === 'floating point (linear light): made sRGB, clipped to 0-1; 32-bit: written as 8-bit; lossless',
      `imageInfo: DDS (${says(cubeInfo)} ${imageNotes(cubeInfo, 'png').join('; ')} | ${imageNotes(lightInfo, 'png').join('; ')})`);
    const ddsSaid = await Promise.all([img('cube.dds'), dds('bc7.dds'), dds('f32.dds')].map(async (f) => (await describeFile(new File([await f], 'a.dds'))).text));
    check(ddsSaid.join(' | ') === 'DDS image, 16 × 16, with alpha, RGBA, cube map of 6 images | DDS image, 40 × 30, with alpha, BC7 | DDS image, 20 × 10, 32-bit, with alpha, RGBA float', `describeFile: DDS (${ddsSaid.join(' | ')})`);
    // Damaged: cut off after two faces and a bit, a header claiming billions of images, no size, a format that isn't read.
    const cubeBytes = await bytes(await img('cube.dds')), bc7Bytes = await bytes(await dds('bc7.dds'));
    const patched = (b, at, v) => { const c = b.slice(); new DataView(c.buffer).setUint32(at, v, true); return new Blob([c]); };
    const cutCube = await readFrames(new Blob([cubeBytes.subarray(0, 128 + 2 * 1280 + 100)]));
    const cutPixels = (await cutCube.frames[2].decode()).pixels;
    const claims = await readFrames(patched(bc7Bytes, 140, 0xffffffff));
    const refusedDds = await Promise.all([patched(bc7Bytes, 16, 0), patched(bc7Bytes, 128, 107), patched(cubeBytes, 80, 0), new Blob([cubeBytes.subarray(0, 90)])]
      .map((f) => imageInfo(f).then(says, (e) => e.message)));
    check(cutCube.frames.length === 3 && cutCube.frames[2].note === 'the +Y face, cut off' && cutCube.notes[0] === 'the file is cut off: it should have 6 images' && cutPixels.length === 1024
      && claims.frames.length === 1 && claims.notes[0] === 'the file is cut off: it should have 4294967295 images', `DDS: cut off, or claiming too much (${cutCube.notes} | ${claims.notes})`);
    check(refusedDds.join(' | ') === "DDS, 0 × 30: can't convert it: it says it's 0 × 30 | DDS, 40 × 30: can't convert it: its pixel format (DXGI 107) isn't read"
      + " | DDS, 16 × 16: can't convert it: its header doesn't say how the pixels are stored | can't decode this image: not a DDS file", `DDS: refused with the reason (${refusedDds.join(' | ')})`);
    // OpenEXR: every way of storing the pixels lib/exr.js reads, against run_tests.py make_exr_fixtures.
    const { exrInfo, readExr } = await import('../public/lib/exr.js');
    const exr = (n) => img(`exr/${n}`);
    for (const { name, stored, width, height, note } of await (await exr('list.json')).text().then(JSON.parse)) {
      try {
        const file = await exr(`${name}.exr`), [first] = (await exrInfo(file)).images, got = await readExr(file, fits), want = await bytes(await exr(`${name}.rgba`));
        // Half floats of a nearly clear pixel's colour are rough: compared where it can be seen.
        const off = want.length === got.pixels.length ? want.reduce((m, v, i) => (want[i | 3] > 20 || (i & 3) === 3 ? Math.max(m, Math.abs(v - got.pixels[i])) : m), 0) : 'the wrong size';
        check(first.stored === stored && first.note === note && got.width === width && got.height === height && off <= 1, `readExr: ${name} (${first.stored}, ${first.note}, off by ${off})`);
      } catch (e) { check(false, `readExr ${name}: ${e.message}`); }
    }
    check(pdesc(pg['layers.exr']) === "OpenEXR images 40x30: 40x30 RGBA float, 16-bit, ZIP | 40x30 RGB float, 16-bit, ZIP | 40x30 one channel float, 32-bit, ZIP | 20x10 grey float, 16-bit, HTJ2K [can't decode it: HTJ2K compression isn't read]"
      && pg['layers.exr'].frames.map((f) => f.name).join() === 'main,main.diffuse,main.Z,extra' && pg['layers.exr'].notes.join() === 'linear light made sRGB, clipped to 0-1',
      `readFrames: an OpenEXR file's layers and parts (${pdesc(pg['layers.exr'])}; ${pg['layers.exr']?.frames.map((f) => f.name)}; ${pg['layers.exr']?.notes})`);
    const exrNames = await Promise.all(['named.exr', 'eyes.exr', 'tiles.exr'].map(async (n) => { const a = await readFrames(await exr(n)); return `${a.frames.map((f) => `${f.name}${f.error ? ` [${f.error}]` : ''}`)}: ${a.notes.slice(0, -1)}`; }));
    check(exrNames.join(' | ') === "View.Combined,View.AO,a_b_c,View.Depth.Z: its own colour primaries: colours not converted | left,right,points.Z [can't decode it: deep data (many samples a pixel) isn't read]:  | image: its smaller copies aren't listed",
      `readFrames: OpenEXR names, two eyes, deep data, mip levels (${exrNames.join(' | ')})`);
    const rightEye = (await (await readFrames(await exr('eyes.exr'))).frames[1].decode()).pixels;
    check(rightEye.every((v) => v === 255), `readExr: the second part (${rightEye.subarray(0, 4)})`);
    const ids = (await (await readFrames(await exr('piz-parts.exr'))).frames[1].decode()).pixels;
    check(ids.every((v, i) => v === ((i & 3) === 3 || (i >> 2) % 40 >= 8 ? 255 : 0)), 'readExr: whole numbers in PIZ, in another part');
    const exrInfos = await Promise.all([img('layers.exr'), exr('named.exr'), exr('stopped.exr'), exr('overscan.exr')].map(async (f) => imageInfo(await f)));
    const exrNotes = exrInfos.map((i) => `${says(i)} ${imageNotes(i, 'png').join('; ')}`);
    const light = 'floating point (linear light): made sRGB, clipped to 0-1', deep16 = '16-bit: written as 8-bit';
    check(exrNotes.join(' | ') === `exr 40x30 alpha d16 o1 [] ${light}; 4 layers: only the first is kept (-f picks another); ${deep16}; lossless`
      + ` | exr 4x2 d16 o1 [GPS location,text] ${light}; its own colour primaries: colours not converted; 4 layers: only the first is kept (-f picks another); ${deep16}; GPS location, text dropped; lossless`
      + ` | exr 10x40 d16 o1 [] ${light}; cut off or unfinished: 33% of the picture isn't in the file; ${deep16}; lossless`
      + ` | exr 20x18 d16 o1 [] ${light}; what it stores outside the frame is left out; ${deep16}; lossless`, `imageInfo: OpenEXR (${exrNotes.join(' | ')})`);
    const exrSaid = await Promise.all([img('layers.exr'), exr('float1.exr')].map(async (f) => (await describeFile(new File([await f], 'a.exr'))).text));
    check(exrSaid.join(' | ') === 'OpenEXR image, 40 × 30, 16-bit, with alpha, RGBA float, ZIP, 4 layers | OpenEXR image, 37 × 35, 32-bit, with alpha, RGBA float, RLE', `describeFile: OpenEXR (${exrSaid.join(' | ')})`);
    // Damaged: cut off in the last block, in the header, a compression that isn't read, a size nothing could fill, a block out of place, and ZIP, PIZ and PXR24 data spoilt, B44 data too short, and DWA data that says it has more numbers than it can.
    const exrBytes = await bytes(await exr('down.exr')), flatBytes = await bytes(await exr('half0.exr')), zipBytes = await bytes(await exr('half3.exr')), pizBytes = await bytes(await exr('piz.exr')), pxrBytes = await bytes(await exr('float5.exr')), b44Bytes = await bytes(await exr('half6.exr')), dwaBytes = await bytes(await exr('dwaa.exr'));
    const after = (b, name, type) => { const t = new TextEncoder().encode(`${name}\0${type}\0`); for (let i = 8; ; i++) if (t.every((v, k) => b[i + k] === v)) return i + t.length + 4; };
    const spoil = (b, at, ...v) => { const c = b.slice(); c.set(v, at); return new Blob([c]); };
    const cutExr = new Blob([exrBytes.subarray(0, exrBytes.length - 50)]), cutExrInfo = await imageInfo(cutExr), cutExrPixels = (await readExr(cutExr, fits)).pixels;
    check(cutExrInfo.missing > 0.33 && cutExrInfo.missing < 0.34 && cutExrPixels[3] === 0 && cutExrPixels.subarray(16 * 37 * 4).some((v) => v), `.exr: cut off in its last block, its top rows (${cutExrInfo.missing})`);
    const window = after(zipBytes, 'dataWindow', 'box2i');
    const badExr = await Promise.all([spoil(zipBytes, after(zipBytes, 'compression', 'compression'), 10), new Blob([zipBytes.subarray(0, 100)]), spoil(zipBytes, window + 8, 255, 255, 255, 255), spoil(zipBytes, 4, 3)]
      .map((f) => imageInfo(f).then(says, (e) => e.message)));
    check(badExr.join(' | ') === "OpenEXR, 37 × 35: can't convert it: HTJ2K compression isn't read | can't decode this image: the file is cut off in its header"
      + " | OpenEXR, 37 × 35: can't convert it: it says it's 0 × 35 | can't decode this image: OpenEXR version 3 isn't read", `OpenEXR: refused with the reason (${badExr.join(' | ')})`);
    // PIZ has no checksum, so most damage is just wrong pixels. This is the size of its table of values. The first of two offsets points past both.
    const pizView = new DataView(pizBytes.buffer, pizBytes.byteOffset), pizBlock = 16 + pizBytes.findIndex((_, i) => pizView.getUint32(i, true) === i + 16);
    // The last block is 3 rows: 10 packed 4 × 4s for each of 3 channels.
    const b44Last = b44Bytes.length - 10 * 3 * 14 - 4;
    // The first of three offsets points past them, to a block: its row, its size, then 11 64-bit numbers.
    const dwaView = new DataView(dwaBytes.buffer, dwaBytes.byteOffset), dwaBlock = 24 + dwaBytes.findIndex((_, i) => dwaView.getUint32(i, true) === i + 24);
    const spoilt = await Promise.all([spoil(zipBytes, zipBytes.length - 300, 1, 2, 3, 4, 5, 6, 7, 8), spoil(flatBytes, flatBytes.length - 37 * 8 - 8, 7), spoil(zipBytes, window + 8, 255, 255, 255, 127), spoil(pizBytes, pizBlock + 10, 255, 255), spoil(pxrBytes, pxrBytes.length - 100, 1, 2, 3, 4, 5, 6, 7, 8), spoil(b44Bytes, b44Last, 200, 0), spoil(dwaBytes, dwaBlock + 8 + 9 * 8 + 3, 100), spoil(dwaBytes, dwaBlock + 8 + 200, 1, 2, 3, 4, 5, 6, 7, 8)]
      .map((f) => readExr(f, fits).then(() => 'read', (e) => e.message)));
    const broken = (w) => `can't decode this image: damaged OpenEXR file (${w})`;
    check(spoilt.join(' | ') === [broken('a block of its ZIP data'), broken("a block isn't where it says"), broken('a block of the wrong size'), broken('a block of its PIZ data'), broken('a block of its PXR24 data'), broken('a block of its B44 data'), broken('a block of its DWA data'), broken('a block of its DWA data')].join(' | '), `OpenEXR: damaged blocks (${spoilt.join(' | ')})`);
    // One with nothing to convert, one cut off in the middle of an image, and one that's only a header.
    const icnsBytes = await bytes(await img('icon.icns'));
    const chunkAt = (t) => { for (let at = 8; ; at += new DataView(icnsBytes.buffer).getUint32(at + 4)) if (String.fromCharCode(...icnsBytes.subarray(at, at + 4)) === t) return at; };
    const icnsOf = (b) => { const h = new Uint8Array(8); h.set(icnsBytes.subarray(0, 4)); new DataView(h.buffer).setUint32(4, 8 + b.length); return new Blob([h, b]); };
    const icnsErr = async (b) => imageInfo(b).then(says, (e) => e.message);
    const onlyJp2 = await icnsErr(icnsOf(icnsBytes.subarray(chunkAt('ic08')))), none = await icnsErr(icnsOf(new Uint8Array()));
    const cutFrames = await readFrames(new Blob([icnsBytes.subarray(0, chunkAt('it32') + 100)]));
    check(onlyJp2 === "ICNS, 256 × 256: can't decode it: JPEG 2000 isn't read" && none === 'ICNS: it has no images in it'
      && cutFrames.notes.join() === 'the file is cut off' && cutFrames.frames.length === 5 && cutFrames.frames[4].error === 'its data is cut off'
      && cutFrames.frames.slice(0, 4).every((f) => !f.error), `.icns: only JPEG 2000, empty, or cut off (${onlyJp2} | ${none} | ${cutFrames.frames.map((f) => f.error)})`);
    for (const n of Object.keys(pg)) {
      try {
        for await (const { index, blob } of framePngs(pg[n]).all()) await post(`/upload/pages-out/${n}-${index}.png`, blob);
      } catch (e) { check(false, `framePngs ${n}: ${e.message}`); }
    }
    let jp2 = '';
    try { await framePngs(pg['pages.tiff']).png(4); } catch (e) { jp2 = e.message; }
    check(jp2 === "page 5: can't decode it: JPEG 2000 isn't read", `framePngs: a page it can't decode says why (${jp2})`);
    await cadd('pages.tiff');
    const tp = await convertTo({ to: 'png', frame: '2' }, 'convert-pages.tiff-1.png', 'pages-out');
    check(tp?.startsWith('TIFF, 20 × 50') && tp.includes('only page 2 of 5 is kept') && !tp.includes('pages: only the first'), `convert op: -f 2 of a TIFF is its second page (${tp})`);
    capi.setOptions({ frame: '5' });
    await sleep(150);
    const tj = croot.textContent.includes("pages.tiff: TIFF, page 5: can't decode it: JPEG 2000 isn't read") && cgo.disabled;
    capi.setOptions({ frame: '9' });
    await sleep(150);
    check(tj && croot.textContent.includes('pages.tiff: -f 9: this TIFF has 5 pages') && cgo.disabled, `convert op: -f on a TIFF page it can't read, or past the end (${croot.textContent.slice(0, 200)})`);
    await cadd('mixed.ico');
    const ti = await convertTo({ to: 'png', frame: '3' }, 'convert-mixed.ico-2.png', 'pages-out');
    check(ti?.includes('only image 3 of 4 is kept') && !ti.includes('icon sizes'), `convert op: -f 3 of an ICO (${ti})`);
    await cadd('icon.icns');
    const tIcns = await convertTo({ to: 'png', frame: '8' }, 'convert-icon.icns-7.png', 'pages-out');
    check(tIcns?.startsWith('ICNS, 64 × 64') && tIcns.includes('only image 8 of 9 is kept'), `convert op: -f 8 of an .icns (${tIcns})`);
    await cadd('raw.cr3');
    const tCr3 = await convertTo({ to: 'png', frame: '2' }, 'convert-raw.cr3-1.png', 'pages-out');
    check(tCr3?.startsWith('Canon raw (CR3), 24 × 32') && tCr3.includes('only page 2 of 4 is kept'), `convert op: -f 2 of a .cr3 (${tCr3})`);
    await cadd('cube.dds');
    const tDds = await convertTo({ to: 'png', frame: '4' }, 'convert-cube.dds-3.png', 'pages-out');
    check(tDds?.startsWith('DDS, 16 × 16') && tDds.includes('only image 4 of 6 is kept') && !tDds.includes('cube map of'), `convert op: -f 4 of a DDS cube map (${tDds})`);
    await cadd('layers.exr');
    const tExr = await convertTo({ to: 'png', frame: '2' }, 'convert-layers.exr-1.png', 'pages-out');
    check(tExr?.startsWith('OpenEXR, 40 × 30 (16-bit)') && tExr.includes('only image 2 of 4 is kept') && !tExr.includes('4 layers'), `convert op: -f 2 of an OpenEXR file (${tExr})`);
    await cadd('mixed.ico');
    capi.setOptions({ frame: '' });
    await sleep(100);
    check(ctext().includes('4 icon sizes: only one is kept (-f picks one)'), `convert op: an ICO without -f says -f picks one (${ctext()})`);

    // -f with a layer: a number from the bottom, last, a path or a name; also of a file with no merged image to convert.
    const { pickLayer } = await import('../public/lib/frames.js');
    const lpsd = await readFrames(await img('layers.psd')), lora = await readFrames(await img('stack.ora'));
    const picks = (a, names) => names.map((n) => { try { return pickLayer(a, n); } catch (e) { return e.message; } }).join(' | ');
    const gotPicks = picks(lpsd, ['', '1', '5', 'last', 'merged', 'Shapes/Wash', 'wash', 'Ink \u2713', '0', '6']);
    check(gotPicks === ' | 1 | 5 | 5 | 0 | 3 | 3 | 2 | -f 0: this Photoshop file has 5 layers (1 is the bottom one) | -f 6: this Photoshop file has 5 layers (1 is the bottom one)',
      `pickLayer: a number, last, merged, a path or a name (${gotPicks})`);
    const oddPicks = picks(lora, ['Wave', 'Sky & Sea/Wave (2)', 'Sun']);
    check(oddPicks === "-f Wave: 2 layers are called that: give the number (3, 4) | 4 | -f Sun: this OpenRaster file has no layer called that (it has Base, Lost, Sky & Sea/Wave, Sky & Sea/Wave (2), Top)",
      `pickLayer: a name two layers share, or none has (${oddPicks})`);
    const layerErr = async (frame) => { capi.setOptions({ frame }); await sleep(150); return croot.textContent; };
    await cadd('layers.psd');
    check(ctext().includes('the merged image only: 5 layers not kept (-f picks one)'), `convert op: a Photoshop file says -f picks a layer (${ctext()})`);
    const tk = await convertTo({ to: 'png', frame: 'ink \u2713' }, 'convert-layers.psd-2.png', 'pages-out');
    check(tk?.startsWith('Photoshop, 48 × 32 (alpha)') && tk.includes('only layer 2 of 5 (Shapes/Ink \u2713) is kept; its 75% opacity, multiply blending, mask not applied')
      && !tk.includes('merged'), `convert op: -f with a layer's name (${tk})`);
    check((await layerErr('levels')).includes('layer 5 (Levels): an adjustment layer: no pixels') && cgo.disabled, `convert op: -f with a layer that has no pixels (${croot.textContent.slice(0, 200)})`);
    check((await layerErr('nosuch')).includes('no layer called that') && cgo.disabled, 'convert op: -f with a name no layer has');
    capi.setOptions({ frame: '' });
    await cadd('nocompat-layers.psd');
    check(croot.textContent.includes("convert doesn't combine layers itself. -f picks one of its layers (1 to 5, or a name)") && cgo.disabled,
      `convert op: a PSD with no real merged image says -f picks a layer (${croot.textContent.slice(0, 300)})`);
    const tn = await convertTo({ to: 'png', frame: '1' }, 'convert-nocompat-layers.psd-1.png', 'pages-out');
    check(tn?.includes('only layer 1 of 5 (Background) is kept'), `convert op: -f 1 of it is the bottom layer (${tn})`);
    capi.setOptions({ frame: '' });
    await cadd('stack.ora');
    const to = await convertTo({ to: 'png', frame: 'last' }, 'convert-stack.ora-5.png', 'pages-out');
    check(to?.includes('only layer 5 of 5 (Top) is kept'), `convert op: -f last of an OpenRaster file is its top layer (${to})`);
    capi.setOptions({ frame: 'Base' });
    await cadd('art.kra');
    check(croot.textContent.includes('Krita keeps its layers in its own tiled format') && cgo.disabled, `convert op: -f with a Krita file is refused (${croot.textContent.slice(0, 200)})`);
    capi.setOptions({ frame: '' });

    // Animated output: every frame kept as an APNG. run_tests.py compares the uploads with the originals, frame by frame.
    {
      const { animationPlan, parseSpeed, parseRange, changedRect, evenRect, webpTooBig, gifDelays } = await import('../public/lib/animate.js');
      const g = anims['frames.gif'];
      const plan = (o) => { try { const p = animationPlan(g, o); return `${p.from}-${p.to} ${p.delays} x${p.plays} ${p.text}`; } catch (e) { return e.message; } };
      const plans = [{}, { speed: '2' }, { speed: '10' }, { speed: '50%', loop: 3 }, { frames: '2-4' }, { frames: '4-last', loop: 1 }].map(plan);
      check(plans[0] === '0-4 100,50,0,200,70 x0 5 frames kept, 0.4 s, loops forever'
        && plans[1] === '0-4 50,25,50,100,35 x0 5 frames kept, 0.3 s, loops forever'
        && plans[2] === '0-4 20,20,20,20,20 x0 5 frames kept, 0.1 s, loops forever, no frame under 20 ms (browsers slow those down)'
        && plans[3] === '0-4 200,100,200,400,140 x3 5 frames kept, 1.0 s, plays 3 times'
        && plans[4] === '1-3 50,0,200 x0 frames 2 to 4 of 5 kept, 0.3 s, loops forever'
        && plans[5] === '3-4 200,70 x1 frames 4 to 5 of 5 kept, 0.3 s, plays once', `animationPlan: delays, speed, loop, a range (${plans.join(' | ')})`);
      const bad = [{ frames: '3-9' }, { frames: '4-2' }, { frames: '0-2' }, { speed: 'fast' }, { speed: '0' }].map(plan);
      check(bad[0] === '-f 3-9: this GIF has 5 frames' && bad[1] === '-f 4-2: the range is backwards' && bad[2] === '-f 0-2: this GIF has 5 frames'
        && bad[3].startsWith('--speed takes a factor') && bad[4].startsWith('--speed takes') && parseSpeed('2x') === 2 && parseSpeed('.5') === 0.5
        && parseRange('3', 5, 'GIF') === null, `animationPlan: a bad range or speed is refused (${bad.join(' | ')})`);
      const px = (...at) => { const a = new Uint32Array(20); for (const i of at) a[i] = 1; return a; };
      check(changedRect(px(), px(7, 13), 5).join() === '2,1,2,2' && changedRect(px(), px(), 5).join() === '0,0,1,1'
        && changedRect(px(), px(0, 19), 5).join() === '0,0,5,4' && changedRect(px(), px(4), 5).join() === '4,0,1,1', 'changedRect: the smallest rectangle, 1 x 1 when nothing changed');
      const reread = async (name, frames, loop, delays, label = 'APNG') => {
        const a = await readFrames(lastMade);
        check(a.label === label && a.frames.length === frames && a.loop === loop && a.frames.map((f) => f.delay).join() === delays && lastMade.type === `image/${label.toLowerCase()}`,
          `convert ${label}: ${name}: ${a.frames.length} frames, loop ${a.loop}, delays ${a.frames.map((f) => f.delay)}`);
        return a;
      };
      const plain = { to: 'apng', frame: '', speed: '', loop: '', width: '', height: '', background: '' };
      await cadd('frames.gif');
      const kept = await convertTo(plain, 'apng-frames.gif.png');
      check(kept?.includes('As APNG: 5 frames kept, 0.4 s, loops forever; lossless'), `convert op: apng keeps every frame (${kept})`);
      const rects = await reread('frames.gif', 5, 0, '100,50,0,200,70');
      check(rects.frames[0].w === 64 && rects.frames.slice(1).every((f) => f.w * f.h < 64 * 48), `convert apng: only what changed is stored (${rects.frames.map((f) => `${f.w}x${f.h}`)})`);
      await convertTo({ ...plain, frame: '2-4', speed: '2', loop: 3 }, 'apng-range.png');
      await reread('-f 2-4 --speed 2 --loop 3', 3, 3, '25,50,100');
      await convertTo({ ...plain, width: '32', background: '#ff0000' }, 'apng-small.png');
      await reread('-w 32 -b red', 5, 0, '100,50,0,200,70');
      const one = await convertTo({ ...plain, frame: '3' }, 'apng-one.png');
      check(one?.includes('only frame 3 of 5 is kept; one image: a plain PNG'), `convert op: apng with -f 3 is one image (${one})`);
      for (const [n, loop, delays] of [['frames.png', 0, '100,50,30,200,70'], ['frames.webp', 2, '100,50,30,200,70'], ['interlaced.gif', 1, '120,120,120'], ['default.png', 0, '90,90,90']]) {
        capi.setOptions(plain);
        await cadd(n);
        await convertTo(plain, `apng-${n}.png`);
        await reread(n, delays.split(',').length, loop, delays);
      }
      // The same as WebP: lossy, so the pixels are compared more loosely.
      check(evenRect([3, 4, 5, 6]).join() === '2,4,6,6' && evenRect([0, 1, 1, 1]).join() === '0,0,1,2' && webpTooBig(16383, 9) === null
        && webpTooBig(9, 16384)?.startsWith('too big for WebP'), 'evenRect, webpTooBig');
      const webp = { ...plain, to: 'webp', quality: 90 };
      capi.setOptions(webp);
      await cadd('frames.gif');
      const wkept = await convertTo(webp, 'webp-frames.gif.webp');
      check(wkept?.includes('As WebP: 5 frames kept, 0.4 s, loops forever; lossy, quality 90'), `convert op: webp keeps every frame (${wkept})`);
      const wrects = await reread('frames.gif', 5, 0, '100,50,0,200,70', 'WebP');
      check(wrects.frames.slice(1).every((f) => f.w * f.h < 64 * 48 && !(f.x & 1) && !(f.y & 1)), 'convert webp: only what changed is stored, at even offsets');
      const q90 = lastMade.size;
      await convertTo({ ...webp, quality: 20 }, 'webp-q20.webp');
      check(lastMade.size < q90, `convert webp: -q 20 is smaller (${lastMade.size} < ${q90})`);
      await convertTo({ ...webp, frame: '2-4', speed: '2', loop: 3 }, 'webp-range.webp');
      await reread('-f 2-4 --speed 2 --loop 3', 3, 3, '25,50,100', 'WebP');
      await convertTo({ ...webp, width: '32', background: '#ff0000' }, 'webp-small.webp');
      const wone = await convertTo({ ...webp, frame: '1' }, 'webp-one.webp');
      check(wone?.includes('only frame 1 of 5 is kept') && (await readFrames(lastMade)).frames.length === 1, `convert webp: -f 1 is a still (${wone})`);
      await cadd('frames.png');
      await convertTo(webp, 'webp-frames.png.webp');
      await reread('frames.png', 5, 0, '100,50,30,200,70', 'WebP');
      await cadd('frames.webp');
      await convertTo(webp, 'webp-frames.webp.webp');
      await reread('frames.webp', 5, 2, '100,50,30,200,70', 'WebP');
      // And as GIF: 256 colours a frame, delays in 10 ms steps, one frame's pixels made clear by the frame before's disposal.
      check(gifDelays([100, 50, 0, 10]).join() === '100,50,0,10' && gifDelays([25, 25, 25, 25]).join() === '30,20,30,20'
        && gifDelays([17, 17, 17]).join() === '20,20,20' && gifDelays([11, 1000]).join() === '20,1000' && gifDelays([1e6]).join() === '655350',
      `gifDelays: rounded, made up for later, never down to 10 ms (${gifDelays([25, 25, 25, 25])} | ${gifDelays([17, 17, 17])} | ${gifDelays([11, 1000])})`);
      const gifPlan = animationPlan(g, { speed: '2' }, 'gif');
      check(gifPlan.delays.join() === '50,30,50,100,30' && gifPlan.text.endsWith('delays rounded to 10 ms') && !animationPlan(g, {}, 'gif').text.includes('rounded'),
        `animationPlan: a GIF's delays (${gifPlan.delays}, ${gifPlan.text})`);
      const gif = { ...plain, to: 'gif', colours: 256, dither: true };
      capi.setOptions(gif);
      await cadd('frames.gif');
      const gkept = await convertTo(gif, 'gif-frames.gif.gif');
      check(gkept?.includes('; 5 frames kept, 0.4 s, loops forever; ') && gkept.includes('256 colours a frame at most'), `convert op: gif keeps every frame (${gkept})`);
      const grects = await reread('frames.gif', 5, 0, '100,50,0,200,70', 'GIF');
      check(grects.frames[0].w === 64 && grects.frames.slice(1).some((f) => f.w * f.h < 64 * 48), `convert gif: only what changed is stored (${grects.frames.map((f) => `${f.w}x${f.h}`)})`);
      check(grects.frames.map((f) => f.dispose).join() === 'none,background,background,none,none', `convert gif: a frame is cleared before each one with a new hole (${grects.frames.map((f) => f.dispose)})`);
      await convertTo({ ...gif, frame: '2-4', speed: '2', loop: 3 }, 'gif-range.gif');
      await reread('-f 2-4 --speed 2 --loop 3', 3, 2, '30,50,100', 'GIF'); // a GIF's loop count is the repeats
      await convertTo({ ...gif, width: '32', background: '#ff0000' }, 'gif-small.gif');
      await convertTo({ ...gif, colours: 16 }, 'gif-c16.gif');
      const c16 = lastMade.size;
      await convertTo({ ...gif, colours: 16, dither: false }, 'gif-c16-plain.gif');
      check(lastMade.size < c16, `convert gif: --no-dither is smaller (${lastMade.size} < ${c16})`);
      const gone = await convertTo({ ...gif, frame: '1' }, 'gif-one.gif');
      check(gone?.includes('only frame 1 of 5 is kept') && (await readFrames(lastMade)).frames.length === 1, `convert gif: -f 1 is a still (${gone})`);
      for (const [n, loop, delays] of [['frames.png', 0, '100,50,30,200,70'], ['frames.webp', 1, '100,50,30,200,70'], ['interlaced.gif', null, '120,120,120'], ['flat.png', 0, '40,40,40,40']]) {
        capi.setOptions(gif);
        await cadd(n);
        capi.setOptions(gif);
        await convertTo(gif, `gif-${n}.gif`);
        const a = await reread(n, delays.split(',').length, loop, delays, 'GIF');
        if (n === 'flat.png') {
          const b = await bytes(lastMade);
          check(b[10] === 0x91 && a.frames[2].w === 1 && a.frames[2].h === 1, `convert gif: few colours share one palette, a frame with no change is 1 x 1 (${b[10]}, ${a.frames.map((f) => `${f.w}x${f.h}`)})`);
        }
      }
      capi.setOptions({ ...plain, frame: '2-3', to: 'jpeg' });
      await sleep(150);
      check(croot.textContent.includes("-f takes a frame number (1 is the first) or last, not '2-3'") && cgo.disabled, 'convert op: a range needs an animated output');
      capi.setOptions({ ...plain, to: 'apng' });
      await cadd('opaque.png');
      const still = await convertTo(plain, 'apng-still.png');
      check(still?.includes('one image: a plain PNG'), `convert op: a still image as apng is a plain PNG (${still})`);
      capi.setOptions({ ...plain, to: 'png' });
    }

    // OpenRaster layers: the merged image, then each layer bottom first, alone on the canvas (or as stored). run_tests.py checks the PNGs.
    const ora = await readFrames(await img('stack.ora'));
    const odesc = ora.frames.map((f) => `${f.name} ${f.w}x${f.h}@${f.x},${f.y} ${f.opacity} ${f.mode || '-'}${f.hidden ? ' hidden' : ''}${f.error ? ` [${f.error}]` : ''}`).join(' | ');
    check(ora.label === 'OpenRaster' && ora.kind === 'layers' && ora.width === 48 && ora.height === 32
      && odesc === "merged 48x32@0,0 1 - | Base 48x32@0,0 1 normal | Lost 0x0@0,0 1 normal [its file data/lost.png isn't in the zip]"
        + ' | Sky & Sea/Wave 10x10@30,2 1 normal hidden | Sky & Sea/Wave 20x10@4,20 1 normal hidden | Top 16x12@40,24 0.75 multiply',
      `readFrames: an OpenRaster file's layers, bottom first, groups as folders (${odesc})`);
    // Photoshop layers: every compression, groups, offsets past the edges; a file without a real merged image; PSB 16-bit; 32-bit.
    const layered = { 'stack.ora': ora };
    for (const n of ['layers.psd', 'nocompat-layers.psd', 'layers16.psb', 'layers32.psd']) {
      try { layered[n] = await readFrames(await img(n)); } catch (e) { check(false, `readFrames ${n}: ${e.message}`); }
    }
    const ldesc = (a) => a && a.frames.map((f) => `${f.name} ${f.w}x${f.h}@${f.x},${f.y} ${Math.round(f.opacity * 100)} ${f.mode || '-'}`
      + `${[f.kind, f.hidden && 'hidden', f.clipped && 'clipped', f.mask && 'mask'].filter(Boolean).map((k) => ` ${k}`).join('')}${f.error ? ` [${f.error}]` : ''}`).join(' | ');
    check(layered['layers.psd']?.label === 'Photoshop' && ldesc(layered['layers.psd']) === 'merged 48x32@0,0 100 - | Background 48x32@0,0 100 normal'
      + ' | Shapes/Ink \u2713 20x10@4,20 75 multiply mask | Shapes/Wash 16x12@40,24 100 normal hidden | Title 10x6@-3,-2 100 normal text clipped'
      + ' | Levels 0x0@0,0 100 normal adjustment [an adjustment layer: no pixels]',
      `readFrames: a Photoshop file's layers, bottom first, groups as folders (${ldesc(layered['layers.psd'])})`);
    check(layered['nocompat-layers.psd']?.frames[0].error === 'can\'t decode it: saved without "Maximize compatibility": no real merged image in the file'
      && layered['nocompat-layers.psd'].frames.length === 6 && layered['layers16.psb']?.label === 'Photoshop PSB'
      && ldesc(layered['layers16.psb']) === 'merged 24x16@0,0 100 - | Grey 24x16@0,0 100 normal | Soft 12x8@6,5 100 normal',
      `readFrames: Photoshop layers without a real merged image; PSB 16-bit (${layered['nocompat-layers.psd']?.frames[0].error} | ${ldesc(layered['layers16.psb'])})`);
    const flat = await readFrames(await img('psd-flat-layers.psd'));
    check(flat.frames.length === 1 && flat.notes[0] === 'no layers: a flattened file', `readFrames: a flattened Photoshop file is its merged image (${flat.notes})`);
    for (const [n, a] of Object.entries(layered)) {
      for (const [raw, pre] of [[false, ''], [true, 'raw-']]) {
        try {
          for await (const { index, blob } of framePngs(a, { raw }).all()) await post(`/upload/pages-out/${pre}${n}-${index}.png`, blob);
        } catch (e) { check(false, `framePngs ${n}${raw ? ' raw' : ''}: ${e.message}`); }
      }
    }
    const oldOra = await readFrames(await img('old.ora'));
    let kra = '';
    try { await readFrames(await img('art.kra')); } catch (e) { kra = e.message; }
    check(oldOra.frames.length === 3 && !oldOra.frames.some((f) => f.merged) && oldOra.notes[0].startsWith('no merged image')
      && kra === "Krita keeps its layers in its own tiled format, which isn't read: convert takes its merged image",
      `readFrames: an OpenRaster file without a merged image; Krita refused (${oldOra.notes} | ${kra})`);
    const { oraStack } = await import('../public/lib/frames.js');
    const os = oraStack(`<image><stack><stack name='A &amp; B' visibility="hidden"><layer name="x/y" src="a.png" x="3.4" opacity="2"/></stack><layer src="b.png"/><stack/></stack></image>`);
    check(JSON.stringify(os) === '[{"name":"A & B/x_y","src":"a.png","x":3,"y":0,"opacity":1,"mode":"normal","hidden":true},'
      + '{"name":"layer","src":"b.png","x":0,"y":0,"opacity":1,"mode":"normal","hidden":false}]', `oraStack: entities, unsafe and missing names, a hidden group (${JSON.stringify(os)})`);

    // frameAt: the frame a browser shows after some time. frames.gif plays 100, 50, 0 (as 100), 200, 70 ms, forever.
    const { frameAt, playedDelay } = await import('../public/lib/frames.js');
    const at = (n, times) => times.map((t) => frameAt(anims[n], t)).join(',');
    check(at('frames.gif', [0, 99, 100, 150, 249, 250, 450, 519, 520, 1040]) === '0,0,1,2,2,3,4,4,0,0'
      && at('interlaced.gif', [0, 119, 120, 359, 360, 5000]) === '0,0,1,2,2,2'
      && at('frames.webp', [0, 449, 450, 899, 900, 5000]) === '0,4,0,4,4,4' && at('opaque.png', [0, 500]) === '0,0'
      && playedDelay({ delay: 0 }) === 100 && playedDelay({ delay: 10 }) === 100 && playedDelay({ delay: 20 }) === 20,
      `frameAt: delays as browsers play them, the loop count kept (${at('frames.gif', [0, 99, 100, 150, 249, 250, 450, 519, 520, 1040])} | ${at('interlaced.gif', [0, 119, 120, 359, 360, 5000])} | ${at('frames.webp', [0, 449, 450, 899, 900, 5000])})`);
  }

  // 6i, viewer. The viewer's Image mode and its frame stepper.
  // Video in the viewer (core/player.js watch). VP9 and Opus are built into Firefox; H.264 depends on the system.
  if (wants('video')) {
    const clip = async (n) => (await fetch(`/test/video/${n}`)).blob();
    const head = async (b) => new Uint8Array(await b.slice(0, 1000).arrayBuffer());
    // Each of these agrees with ffprobe.
    for (const [n, text] of [
      ['h264.mp4', 'MP4, H.264, 160 × 120, 10 fps, 1.00 s, 62 kb/s | Sound: AAC, mono, 48000 Hz, 25 kb/s'],
      ['fragmented.mp4', 'MP4, H.264, 160 × 120, 10 fps, 1.20 s, 53 kb/s | Sound: AAC, mono, 48000 Hz, 21 kb/s'],
      ['hdr.mp4', 'MP4, HEVC, 10-bit, HDR, 160 × 120, 10 fps, 1.00 s, 39 kb/s'],
      ['uneven.mp4', 'MP4, VP9, 160 × 120 (shown as 213 × 120), about 7 fps (it varies), 1.00 s, 49 kb/s'],
      ['mpeg4.mp4', 'MP4, MPEG-4 Part 2, 160 × 120, 10 fps, 1.00 s, 70 kb/s | Sound: Opus, mono, 48000 Hz, 30 kb/s'],
      ['turned.mov', 'QuickTime, H.264, 120 × 160, 10 fps, 1.00 s, 62 kb/s | Sound: AAC, mono, 48000 Hz, 25 kb/s'],
      ['vp9.webm', 'WebM, VP9, 160 × 120, 10 fps, 1.01 s, 80 kb/s | Sound: Opus, mono, 48000 Hz'],
      ['tracks.mkv', 'Matroska, VP9, 160 × 120, 10 fps, 1.03 s, 121 kb/s | Sound: Opus, mono, 48000 Hz, English | Sound: Opus, stereo, 48000 Hz, French, “Commentary” | Subtitles: SRT, German'],
    ]) {
      const info = await videoInfo(await clip(n));
      const got = [videoText(info), ...trackTexts(info)].join(' | ');
      check(got === text && !info.notes.length, `videoInfo: ${n}: ${got} ${info.notes}`);
    }
    const why = async (blob) => { try { return (await videoInfo(blob)).notes.join(); } catch (e) { return e.message; } };
    const whole = await clip('h264.mp4'), frag = await clip('fragmented.mp4'), web = await clip('vp9.webm');
    const cuts = [await why(whole.slice(0, 5000)), await why(frag.slice(0, 5000)), await why(web.slice(0, 5000)), await why(new Blob(['hello, not a video']))];
    check(cuts.join(' | ') === 'an MP4 with no index (moov): it was cut short, or never finished | cut short: the end is missing | cut short: the end is missing'
      + ' | not a video this can read: it takes MP4, QuickTime, WebM and Matroska', `videoInfo: cut-off files (${cuts.join(' | ')})`);
    {
      // Damaged bytes anywhere give a plain message or some answer, and never hang.
      const odd = [];
      for (const n of ['h264.mp4', 'fragmented.mp4', 'hdr.mp4', 'tracks.mkv']) {
        const good = new Uint8Array(await (await clip(n)).arrayBuffer());
        for (let i = 0; i < 150; i++) {
          const bad = good.slice();
          for (let k = 0; k < 8; k++) bad[(i * 7919 + k * 104729) % bad.length] = (i * 31 + k * 97) & 255;
          const said = await why(new Blob([bad]));
          if (/undefined|null|not a function|bounds|NaN|Invalid|out of/i.test(said)) odd.push(`${n} ${i}: ${said}`);
        }
      }
      check(!odd.length, `videoInfo: 600 damaged files (${odd.slice(0, 3).join(' | ')})`);
    }
    for (const [n, ext, text] of [['vp9.webm', 'webm', 'WebM video, VP9, 160 × 120, 10 fps'], ['vp9.mkv', 'mkv', 'Matroska video (.mkv), VP9'], ['h264.mp4', 'mp4', 'MP4 video (isom), H.264, 160 × 120'], ['turned.mov', 'mov', 'QuickTime video, H.264, 120 × 160']]) {
      const file = new File([await clip(n)], 'x');
      const d = await describeFile(file);
      check(sniffType(await head(file))?.ext === ext && d.text.startsWith(text), `video: ${n} is known by its content (${sniffType(await head(file))?.ext}, ${d.text})`);
    }
    const heic = new TextEncoder().encode('\0\0\0\x18ftypheic\0\0\0\0mif1heic');
    check(sniffType(heic)?.ext === 'heic' && (await describeFile(new File([heic], 'x'))).text === 'HEIC image', 'sniffType: HEIC isn\'t taken for an MP4');
    const v = viewer();
    document.body.append(v.el);
    const show = async (name, blob, { as = name, total = blob.size, source = blob } = {}) => v.show(as, await head(blob), total, { blob: source });
    const p = v.sound;
    const note = () => v.el.querySelector('.row').textContent;
    await show('vp9.webm', await clip('vp9.webm'));
    check(!p.el.hidden && !p.video.hidden && p.audio.hidden && p.video.paused && p.video.src.startsWith('blob:') && note().includes('WebM, VP9, 160 × 120, 10 fps, 1.0'),
      `viewer: a WebM plays, when asked (${note()}, ${p.message})`);
    check(v.mode === 'hex' && v.content.startsWith('00000000  1a 45 df a3'), 'viewer: a video\'s bytes are under it');
    const first = p.video.src;
    await show('silent.mp4', await clip('silent.mp4'));
    check(!p.video.hidden && p.video.src !== first && note().includes('MP4, VP9, 160 × 120') && !p.message, `viewer: an MP4 with no sound (${note()})`);
    await show('vp9.mkv', await clip('vp9.mkv'));
    check(note().includes('Matroska') && (p.video.videoWidth === 160 || p.message.startsWith("can't play it")), `viewer: a Matroska file plays, or says it can't (${note()}, ${p.message})`);
    await show('mpeg4.mp4', await clip('mpeg4.mp4'));
    check(p.video.hidden && !p.audio.hidden && p.message === 'only sound: this browser has no decoder for the picture (MPEG-4 Part 2)' && note().includes('MPEG-4 Part 2, 160 × 120'), `viewer: a picture with no decoder leaves the sound, and says so (${note()}, ${p.message})`);
    await show('h264.mp4', await clip('h264.mp4'));
    if (p.video.videoWidth) {
      check(note().includes('MP4, H.264, 160 × 120'), `viewer: H.264 (${note()})`);
      await show('turned.mov', await clip('turned.mov'));
      check(note().includes('QuickTime, H.264, 120 × 160') && p.video.videoWidth === 120, `viewer: a turned .mov (${note()})`);
    } else skip('video: this system has no H.264 decoder');
    await show('cut.webm', (await clip('vp9.webm')).slice(0, 60));
    check(p.video.hidden && p.message.startsWith("can't play it") && !note().includes('×'), `viewer: a broken video says so (${p.message})`);
    let calls = 0;
    const webm = await clip('vp9.webm');
    const source = async () => { calls++; return webm; };
    await show('big.webm', webm, { total: 100 << 20, source });
    check(calls === 0 && p.el.hidden && note().includes('too big to play here'), `viewer: a huge video in an archive isn't unpacked (${note()})`);
    await show('big.webm', webm, { total: 100 << 20 });
    check(!p.video.hidden && p.video.videoWidth === 160, 'viewer: a huge video that\'s a file already plays');
    await show('in-zip.webm', webm, { source });
    check(calls === 1 && p.video.videoWidth === 160, 'viewer: a small one is unpacked and plays');
    const start = await head(webm);
    const slow = v.show('slow.webm', start, webm.size, { blob: webm });
    await v.show('a.txt', new TextEncoder().encode('hello'), 5, { blob: new Blob(['hello']) });
    await slow;
    check(p.el.hidden && !p.video.hasAttribute('src') && v.content === 'hello' && !note().includes('WebM'), 'viewer: the next file takes the video away');
    const m4a = await (await fetch('/test/audio/ref.m4a')).blob();
    await show('m4a', m4a, { as: 'noname' });
    check(p.video.hidden && !p.audio.hidden && note().includes('AAC'), `viewer: an .m4a is sound, whatever its name (${note()})`);
    await v.show('x.heic', heic, heic.length, { blob: new Blob([heic]) });
    check(p.el.hidden, 'viewer: a HEIC gets no player');
    v.el.remove();

    const file = (name) => ({ path: name, file: new File(['x'], name) });
    const opens = (name, type) => openerFor(OPS, [file(name)], [type])?.id;
    check(opens('a.mp4', 'mp4') === 'video' && opens('x', 'webm') === 'video' && opens('old.mov', null) === 'video' && opens('a.m4a', 'm4a') === 'audio'
      && opens('a.m4a', 'mp4') === 'audio' && opens('a.mp3', 'mp3') === 'audio', 'open: a video goes to video, an .m4a to audio, whatever it says it is');
    // Stills.
    const fails = (f) => { try { f(); return ''; } catch (e) { return e.message; } };
    check(parseTime('1:23.5') === 83.5 && parseTime('83.5s') === 83.5 && parseTime('1:02:03') === 3723 && parseTime(' .5 ') === 0.5
      && ['', 'x', '1:75', '-1', '1:2:3:4'].every((x) => fails(() => parseTime(x)).includes("isn't a time")), 'parseTime');
    check(clockText(83.5) === '1:23.50' && clockText(3723.999) === '1:02:03.99' && clockText(0) === '0:00.00' && parseTime(clockText(0.29)) === 0.29
      && stillName('a.b.mp4', 83.5, 'png') === 'a.b-00-01-23.50.png' && stillName('x', 36000, 'jpg') === 'x-10-00-00.00.jpg', `clockText, stillName (${clockText(3723.999)}, ${stillName('a.b.mp4', 83.5, 'png')})`);
    check(stillTimes(1, 0.25).join() === '0,0.25,0.5,0.75' && stillTimes(1.01, 0.5).length === 3 && stillTimes(0.2, 5).join() === '0'
      && fails(() => stillTimes(7200, 1)) === 'that would be 7,200 frames, and 1,000 is the most: try every 7.2 s' && fails(() => stillTimes(5, 0)).includes('0.01 s or more'), 'stillTimes');
    const pixels = async (blob) => {
      const b = await createImageBitmap(blob);
      const c = new OffscreenCanvas(b.width, b.height).getContext('2d');
      c.drawImage(b, 0, 0);
      return { w: b.width, h: b.height, d: c.getImageData(0, 0, b.width, b.height).data };
    };
    const diff = (a, b) => a.d.reduce((n, x, i) => n + Math.abs(x - b.d[i]), 0) / a.d.length;
    const want = await pixels(await clip('frame5.png')); // the 6th frame of silent.mp4, by ffmpeg
    const film = await stills(await clip('silent.mp4'), 'video/mp4');
    const off = [];
    for (const time of [0.45, 0.55, 0.65, 0.5]) off.push(diff(await pixels(await film.at(time)), want));
    film.close();
    check(off[1] < 4 && off[3] === off[1] && off[1] < off[0] && off[1] < off[2], `stills: the frame at 0.55 s is the one ffmpeg gets (${off.map((x) => x.toFixed(2))})`);
    const live = await stills(await clip('live.webm'), 'video/webm').catch((e) => e);
    check(Math.abs(live.seconds - 1) < 0.15, `stills: finds the length of a recording that doesn't say (${live.seconds ?? live.message})`);
    live.close?.();
    const bad = await stills(new Blob(['not a video']), 'video/mp4').then(() => '', (e) => e.message);
    check(bad.includes("can't decode"), `stills: a file that isn't one (${bad})`);
    const tall = await stills(await clip('turned.mov'), 'video/mp4').catch(() => null);
    if (tall) {
      const up = await pixels(await tall.at(0)), flat = await stills(await clip('h264.mp4'), 'video/mp4');
      const side = await pixels(await flat.at(0));
      // Turned by 90° to the right, the left side's bottom is the top left corner.
      let n = 0;
      for (let y = 0; y < up.h; y += 5) for (let x = 0; x < up.w; x += 5) n += Math.abs(up.d[(y * up.w + x) * 4] - side.d[((side.h - 1 - x) * side.w + y) * 4]);
      let m = 0;
      for (let y = 0; y < up.h; y += 5) for (let x = 0; x < up.w; x += 5) m += Math.abs(up.d[(y * up.w + x) * 4] - side.d[(x * side.w + side.w - 1 - y) * 4]);
      check(up.w === 120 && up.h === 160 && Math.min(n, m) / (24 * 32) < 6, `stills: a turned video comes out turned (${up.w} × ${up.h}, off by ${Math.min(n, m) / 768})`);
      tall.close();
      flat.close();
    } else skip('video: no H.264 decoder for the turned still');

    // Changes with nothing re-encoded: every sample of the copy is one of the original's, byte for byte.
    const samples = async (movie, kind) => {
      const track = movie.tracks.find((x) => x.kind === kind && x.count);
      if (!track) return null;
      const all = [];
      let i = 0;
      for (const c of track.chunks) {
        let at = c.at;
        for (let k = 0; k < c.count; k++, i++) {
          const size = track.each || track.sizes[i];
          all.push(new Uint8Array(await movie.file.slice(at, at + size).arrayBuffer()).reduce((h, x) => (h * 31 + x) | 0, size));
          at += size;
        }
      }
      return all;
    };
    const within = (part, all) => all.join().includes(part.join());
    const copies = [];
    const edited = async (name, options, label = name) => {
      const movie = await openMp4(await clip(name));
      const made = editMp4(movie, options);
      await post(`/upload/video-${label}`, made.blob);
      const again = await openMp4(made.blob);
      const same = [];
      for (const kind of ['vide', 'soun']) {
        const was = await samples(movie, kind), now = await samples(again, kind);
        if (now) same.push(`${now.length} of ${was.length}${within(now, was) ? '' : ' CHANGED'}`);
      }
      copies.push(`${label}: ${same.join(', ')}`);
      const info = await videoInfo(made.blob);
      return { ...made, movie, again, info, text: [videoText(info), ...trackTexts(info), ...info.notes].join(' | '), bytes: new Uint8Array(await made.blob.arrayBuffer()) };
    };
    const hasText = (b, word) => new TextDecoder('latin1').decode(b).includes(word);
    const whole2 = await edited('keys.mp4', {}, 'copy.mp4');
    check(whole2.movie.holds.join() === 'the place it was made,a title or comment,the program that made it' && hasText(whole2.bytes, 'Secret') && hasText(whole2.bytes, 'moov')
      && new TextDecoder('latin1').decode(whole2.bytes).indexOf('moov') < new TextDecoder('latin1').decode(whole2.bytes).indexOf('mdat'), `editMp4: a plain copy has its index at the front, and its metadata (${whole2.movie.holds})`);
    const clean = await edited('keys.mp4', { metadata: false }, 'clean.mp4');
    check(!clean.again.holds.length && !/Secret|loci|Lavf|udta/.test(new TextDecoder('latin1').decode(clean.bytes)), `editMp4: no metadata left (${clean.again.holds})`);
    const mute = await edited('keys.mp4', { sound: false }, 'silent.mp4');
    check(mute.text.startsWith('MP4, VP9, 160 × 120, 10 fps, 3.00 s') && !mute.text.includes('Sound'), `editMp4: no sound (${mute.text})`);
    const part = await edited('keys.mp4', { from: 1.35, to: 2.5 }, 'cut.mp4');
    check(part.start === 1 && part.end === 2.5 && part.info.seconds === 1.5 && part.again.tracks[0].count === 15, `editMp4: cut at the keyframe before (${part.start} to ${part.end}, ${part.text})`);
    {
      const a = await stills(await clip('keys.mp4'), 'video/mp4'), b = await stills(part.blob, 'video/mp4');
      const apart = [];
      for (const [x, y] of [[1.05, 0.05], [1.55, 0.55], [2.45, 1.45], [1.55, 0.95]]) apart.push(diff(await pixels(await a.at(x)), await pixels(await b.at(y))));
      check(apart[0] === 0 && apart[1] === 0 && apart[2] === 0 && apart[3] > 0, `editMp4: the cut video shows the same frames, 1 s earlier (${apart.map((x) => x.toFixed(2))})`);
      a.close();
      b.close();
    }
    const sound = await edited('turned.mov', { only: 'sound' }, 'sound.m4a');
    check(sound.mime === 'audio/mp4' && sniffType(sound.bytes)?.ext === 'm4a' && sound.text.includes('Sound: AAC, mono, 48000 Hz') && !sound.info.video, `editMp4: the sound as an .m4a (${sound.text})`);
    const soundCut = await edited('keys.mp4', { only: 'sound', from: 1.35, to: 2 }, 'sound-cut.m4a');
    check(soundCut.start === 1.35 && Math.abs(soundCut.info.seconds - 0.65) < 0.002, `editMp4: sound is cut where it's asked (${soundCut.start}, ${soundCut.text})`);
    const joined = await edited('fragmented.mp4', {}, 'whole.mp4');
    check(!joined.again.fragmented && joined.text.startsWith('MP4, H.264, 160 × 120, 10 fps, 1.2') && joined.again.tracks.find((x) => x.kind === 'vide').count === 10, `editMp4: a fragmented file comes out whole (${joined.text})`);
    const upright = await edited('turned.mov', { sound: false, metadata: false }, 'turned.mov');
    check(upright.text.includes('QuickTime, H.264, 120 × 160'), `editMp4: still turned (${upright.text})`);
    check(copies.join('; ') === 'copy.mp4: 30 of 30, 151 of 151; clean.mp4: 30 of 30, 151 of 151; silent.mp4: 30 of 30; cut.mp4: 15 of 30, 81 of 151; sound.m4a: 48 of 48; sound-cut.m4a: 39 of 151; whole.mp4: 10 of 10, 48 of 48; turned.mov: 10 of 10',
      `editMp4: every sample is the original's (${copies.join('; ')})`);
    const no = async (name, options) => { try { editMp4(await openMp4(await clip(name)), options); return ''; } catch (e) { return e.message; } };
    const refused = [await no('silent.mp4', { only: 'sound' }), await no('keys.mp4', { from: 9 }), await no('keys.mp4', { from: 2, to: 1 })];
    check(refused.join(' | ') === 'it has no sound | the start is past the end of it | the end has to come after the start', `editMp4: says why not (${refused.join(' | ')})`);
    {
      const odd = [];
      let fine = 0;
      for (const n of ['keys.mp4', 'fragmented.mp4', 'turned.mov']) {
        const good = new Uint8Array(await (await clip(n)).arrayBuffer());
        const at = n === 'fragmented.mp4' ? 0 : new TextDecoder('latin1').decode(good).lastIndexOf('moov'); // where the index is
        for (let i = 0; i < 150; i++) {
          const bad = good.slice();
          for (let k = 0; k < 4; k++) bad[at + (i * 7919 + k * 104729) % (bad.length - at)] = (i * 31 + k * 97) & 255;
          try {
            editMp4(await openMp4(new Blob([bad])), i % 2 ? { from: 0.5, to: 0.9 } : { metadata: false });
            fine++;
          } catch (e) {
            if (e.constructor !== Error) odd.push(`${n} ${i}: ${e.stack.slice(0, 200)}`);
          }
        }
      }
      check(!odd.length && fine > 50, `editMp4: 450 damaged files (${fine} still read; ${odd.slice(0, 3).join(' | ')})`);
    }

    const offered = opsFor(OPS, [file('a.mp4')], ['mp4']).map((o) => o.id);
    check(offered.includes('audio') && offered.indexOf('video') === offered.indexOf('audio') - 1, `opsFor: an .mp4 has video, then audio (${offered})`);
  }

  if (wants('viewer') && manifest.images) {
    const img = (n) => fx2(`img/${n}`);
    // The viewer's Image mode.
    const v = viewer();
    document.body.append(v.el);
    const showImg = async (name, blob, opts = { blob }) => v.show(name, new Uint8Array(await blob.slice(0, 1000).arrayBuffer()), blob.size, opts);
    const btn = (label) => [...v.el.querySelectorAll('button')].find((b) => b.textContent === label);
    await showImg('opaque.png', await img('opaque.png'));
    check(v.mode === 'image' && v.image.naturalWidth === 64 && v.image.src.startsWith('blob:') && v.el.textContent.includes('PNG, 64 × 48')
      && !btn('Image').hidden, `viewer: a PNG opens as an image (${v.mode}, ${v.el.textContent.slice(0, 80)})`);
    btn('Hex').click();
    check(v.mode === 'hex' && v.image.hidden && v.content.startsWith('00000000  89 50 4e 47'), 'viewer: Hex shows the bytes of an image');
    btn('Image').click();
    check(v.mode === 'image' && !v.image.hidden, 'viewer: back to Image');
    const first = v.image.src;
    await showImg('alpha.qoi', await img('alpha.qoi'));
    check(v.mode === 'image' && v.image.naturalWidth === 40 && v.el.textContent.includes('QOI, 40 × 24') && first !== v.image.src,
      `viewer: a QOI is converted to show it (${v.el.textContent.slice(0, 80)})`);
    await showImg('scan.tif', await img('tif-lzw.tif'));
    check(v.mode === 'image' && v.image.naturalWidth === 64 && v.el.textContent.includes('TIFF, 64 × 48'),
      `viewer: a TIFF is converted to show it (${v.el.textContent.slice(0, 80)})`);
    await showImg('layers.ora', await img('layers.ora'));
    check(v.mode === 'image' && v.image.naturalWidth === 40 && v.el.textContent.includes('OpenRaster, 40 × 24'),
      `viewer: an OpenRaster file shows its merged image (${v.el.textContent.slice(0, 80)})`);
    await showImg('poster.psd', await img('psd-rgb.psd'));
    check(v.mode === 'image' && v.image.naturalWidth === 64 && v.el.textContent.includes('Photoshop, 64 × 48'),
      `viewer: a Photoshop file shows its merged image (${v.el.textContent.slice(0, 80)})`);
    await showImg('icons.ico', await img('icons.ico'));
    check(v.mode === 'image' && v.image.classList.contains('tiny'), 'viewer: a 48 x 48 icon is shown bigger');
    const svg = new Blob(['<?xml version="1.0"?>\n<!-- c -->\n<svg xmlns="http://www.w3.org/2000/svg" width="20" height="10">'
      + '<script>parent.svgRan = 1</script><image href="/fixtures/img/opaque.png" width="5" height="5"/><rect width="20" height="10" fill="red"/></svg>']);
    await showImg('pic.svg', svg);
    check(v.mode === 'image' && v.image.naturalWidth === 20 && !v.image.classList.contains('tiny') && !window.svgRan
      && !v.el.querySelector('svg, script, iframe, object, embed') && !btn('Text').disabled,
      `viewer: an SVG is shown through <img> only, its script never runs (${v.mode}, ${v.image.naturalWidth})`);
    btn('Text').click();
    check(v.mode === 'text' && v.content.includes('<script>'), 'viewer: an SVG can still be read as text');
    // A PNG signature and IHDR, then junk.
    const sigIhdr = new Uint8Array(await (await img('opaque.png')).slice(0, 33).arrayBuffer());
    await showImg('broken.png', new Blob([sigIhdr, new Uint8Array(200).fill(7)]));
    check(v.mode === 'hex' && btn('Image').hidden && v.el.textContent.includes("can't show the image"),
      `viewer: an image that won't decode stays in hex and says so (${v.el.textContent.slice(0, 90)})`);
    await showImg('opaque.png', await img('opaque.png'), {});
    check(v.mode === 'hex' && btn('Image').hidden, 'viewer: no blob, no preview');
    let calls = 0;
    await v.show('big.png', new Uint8Array(await (await img('opaque.png')).slice(0, 1000).arrayBuffer()), 100 << 20,
      { blob: async () => { calls++; return img('opaque.png'); } });
    check(v.mode === 'hex' && calls === 0 && v.el.textContent.includes('too big to preview'), 'viewer: a huge image isn\'t read');
    await v.show('later.png', new Uint8Array(await (await img('opaque.png')).slice(0, 1000).arrayBuffer()), 2000,
      { blob: async () => { calls++; return img('opaque.png'); } });
    check(calls === 1 && v.mode === 'image', 'viewer: the whole file is read through blob() only for an image');
    // While an image loads, its bytes aren't shown, unless they're asked for.
    const pre = v.el.querySelector('pre');
    const head1000 = new Uint8Array(await (await img('opaque.png')).slice(0, 1000).arrayBuffer());
    const gated = () => {
      let open;
      const gate = new Promise((r) => { open = r; });
      let asked;
      const reading = new Promise((r) => { asked = r; });
      const done = v.show('wait.png', head1000, 2000, { blob: async () => { asked(); await gate; return img('opaque.png'); } });
      return { open, reading, done };
    };
    let g = gated();
    const atOnce = pre.hidden && v.content === '';
    await g.reading;
    check(atOnce && pre.hidden && v.content === '' && v.image.hidden && v.el.textContent.includes('opening the image'),
      'viewer: no flash of hex before an image');
    g.open();
    await g.done;
    check(v.mode === 'image' && pre.hidden && !v.el.style.minHeight, 'viewer: then the image');
    g = gated();
    await g.reading;
    btn('Hex').click();
    const hexNow = !pre.hidden && v.content.startsWith('00000000  89 50 4e 47');
    g.open();
    await g.done;
    check(hexNow && v.mode === 'hex' && !btn('Image').hidden, 'viewer: Hex clicked while an image loads stays on hex');
    const slow = v.show('slow.png', new Uint8Array(await (await img('opaque.png')).slice(0, 1000).arrayBuffer()), 2000,
      { blob: async () => { await new Promise((r) => setTimeout(r, 200)); return img('opaque.png'); } });
    v.show('notes.txt', new TextEncoder().encode('hello'), 5, { blob: new Blob(['hello']) });
    await slow;
    check(v.mode === 'text' && v.image.hidden && v.el.textContent.includes('notes.txt'), 'viewer: a slow image load doesn\'t replace the next file');
    v.close();
    check(!v.image.getAttribute('src'), 'viewer: close drops the image');
    v.el.remove();

    const { readFrames, framePngs } = await import('../public/lib/frames.js');
    const wait = async (cond) => { for (let i = 0; i < 100 && !cond(); i++) await new Promise((r) => setTimeout(r, 50)); return cond(); };
    // The viewer's frame stepper: pause, step both ways (wrapping round), play again.
    const fv = viewer();
    document.body.append(fv.el);
    const fbtn = (t) => [...fv.el.querySelectorAll('button')].find((b) => b.textContent === t);
    const frow = () => fv.el.querySelector('.row.frames');
    const fshow = async (n) => { const b = await img(n); await fv.show(n, new Uint8Array(await b.slice(0, 1000).arrayBuffer()), b.size, { blob: b }); };
    const settled = () => wait(() => fv.frames.index !== null && !frow().textContent.includes('drawing') && fv.image.complete);
    const shownBytes = async () => bytes(await (await fetch(fv.image.src)).blob());
    await fshow('frames.gif');
    const playing = fv.image.src;
    check(fv.frames.count === 5 && !frow().hidden && fv.frames.index === null && frow().textContent === 'Pause◀▶5 frames · playing',
      `viewer: an animated GIF gets a frame stepper (${fv.frames.count}, ${frow().textContent})`);
    fbtn('Pause').click();
    await settled();
    const k = fv.frames.index;
    check(k >= 0 && k < 5 && fbtn('Play') && fv.image.src !== playing && fv.image.naturalWidth === 64
      && frow().textContent.includes(`frame ${k + 1} / 5`), `viewer: Pause shows the frame it was on (${frow().textContent})`);
    fbtn('▶').click();
    await settled();
    const k1 = fv.frames.index;
    fbtn('◀').click();
    fbtn('◀').click(); // the first draw is overtaken: only the last one shows
    await settled();
    const k2 = fv.frames.index;
    check(k1 === (k + 1) % 5 && k2 === (k + 4) % 5, `viewer: ▶ and ◀ step one frame, wrapping round (${k} → ${k1} → ${k2})`);
    for (let i = 0; i < 5 && fv.frames.index !== 2; i++) { fbtn('▶').click(); await settled(); }
    const want = await bytes(await framePngs(await readFrames(await img('frames.gif'))).png(2));
    check(frow().textContent.endsWith('frame 3 / 5 · 0 ms, played as 100') && same(await shownBytes(), want),
      `viewer: a paused frame is the frame drawn by lib/frames.js, its delay as played (${frow().textContent})`);
    fbtn('Hex').click();
    const hexHides = frow().hidden;
    fbtn('Image').click();
    check(hexHides && !frow().hidden && fv.frames.index === 2, 'viewer: Text / Hex hide the stepper; Image brings it back paused');
    fbtn('Play').click();
    await wait(() => fv.image.complete);
    check(fv.frames.index === null && fv.image.src !== playing && fv.image.src.startsWith('blob:') && frow().textContent.endsWith('5 frames · playing')
      && fv.image.naturalWidth === 64, `viewer: Play starts the animation again from a new URL (${frow().textContent})`);
    await fshow('frames.webp');
    const webp = fv.frames.count;
    await fshow('frames.png');
    const apng = fv.frames.count;
    await fshow('opaque.png');
    check(webp === 5 && apng === 5 && fv.frames.count === 0 && frow().hidden && fv.mode === 'image',
      `viewer: WebP and APNG get the stepper, a still PNG doesn't (${webp}, ${apng}, ${fv.frames.count})`);
    fv.el.remove();
  }

  // 7a. Routing dropped files to an op.
  if (wants('files')) {
    const f = (name, type = '') => ({ path: name, file: new File(['x'], name, { type }) });
    const zipF = f('a.ZIP'), jpg = f('p.jpg', 'image/jpeg');
    check(acceptsFiles({ accept: '.zip' }, [zipF]) && !acceptsFiles({ accept: '.zip' }, [jpg]), 'acceptsFiles: extension, case-insensitive');
    check(acceptsFiles({ accept: 'image/*' }, [jpg]) && !acceptsFiles({ accept: 'image/*' }, [zipF]), 'acceptsFiles: mime wildcard');
    check(!acceptsFiles({ accept: '.zip' }, [zipF, zipF]) && acceptsFiles({ multiple: true }, [zipF, jpg]), 'acceptsFiles: multiple');
    const set = (names, all = names) => {
      const on = all.map((n) => f(n)), s = splitSet(names.map((n) => on.find((x) => x.path === n)), on);
      return s && `${s.path}: ${s.parts.map((p) => p.path.slice(-4)).join(' ')}${s.missing.length ? ` no ${s.missing}` : ''}`;
    };
    check(set(['d/a.7z.002', 'd/a.7z.001']) === 'd/a.7z: .001 .002' && set(['a.7z.002'], ['a.7z.003', 'a.7z.001', 'b.7z.001', 'd/a.7z.004', 'a.7z.002', 'a.7z']) === 'a.7z: .001 .002 .003',
      `splitSet: the parts in order, with the others on the list (${set(['d/a.7z.002', 'd/a.7z.001'])})`);
    check(set(['a.7z.004', 'a.7z.002']) === 'a.7z: .002 .004 no 1,3' && set(['a.7z.999', 'a.7z.1000']).startsWith('a.7z: .999 1000 no 1,2,'), 'splitSet: the missing parts');
    check([['a.7z'], ['a.7z.001', 'b.7z.002'], ['a.7z.001', 'notes.txt'], ['a.7z.01'], ['a.7z.000'], ['log.001', 'log.002'], ['a.rar'], ['a.rar', 'b.rar'], ['a.part0.rar'], ['a.part1.rar', 'b.part2.rar'], ['a.rar', 'a.part2.rar'], ['a.zip'], ['a.zip', 'b.zip'], ['a.zip', 'b.z01'], ['a.z00'], ['a.z5'], ['.z01'], []].every((x) => set(x) === null), 'splitSet: not the parts of one file');
    const rarSet = (names, all) => {
      const on = (all || names).map((n) => f(n)), s = splitSet(names.map((n) => on.find((x) => x.path === n)), on);
      return s && `${s.path}: ${s.parts.map((p) => p.path).join(' ')}${s.missing.length ? ` no ${s.missing.map(s.ext)}` : ''}`;
    };
    check(rarSet(['d/a.part02.rar'], ['d/a.part10.rar', 'd/a.part02.rar', 'a.part01.rar', 'd/a.rar', 'd/a.r00']) === 'd/a.rar: d/a.part02.rar d/a.part10.rar no .part01.rar,.part03.rar,.part04.rar,.part05.rar,.part06.rar,.part07.rar,.part08.rar,.part09.rar'
      && rarSet(['a.part2.rar', 'a.part1.exe']) === 'a.rar: a.part1.exe a.part2.rar' && rarSet(['a.exe']) === null
      && rarSet(['a.b.PART2.RAR', 'a.b.part1.rar']) === 'a.b.rar: a.b.part1.rar a.b.PART2.RAR', `splitSet: a RAR set (${rarSet(['a.b.PART2.RAR', 'a.b.part1.rar'])})`);
    const r00 = Array.from({ length: 101 }, (_, i) => `a.${i < 100 ? 'r' : 's'}${String(i % 100).padStart(2, '0')}`);
    check(rarSet(['a.rar'], ['a.r01', 'a.r00', 'a.rar', 'a.part1.rar']) === 'a.rar: a.rar a.r00 a.r01' && rarSet(['a.r01']) === 'a.rar: a.r01 no .rar,.r00'
      && rarSet([...r00.slice(0, 99), 'a.s00', 'a.rar']).endsWith(' a.r98 a.s00 no .r99') && rarSet([...r00, 'a.rar']).endsWith(' a.r99 a.s00'), `splitSet: a RAR set with its older names (${rarSet(['a.r01'])})`);
    check(rarSet(['a.zip'], ['a.z02', 'a.zip', 'a.z01', 'b.z03']) === 'a.zip: a.z01 a.z02 a.zip' && rarSet(['a.Z01']) === 'a.zip: a.Z01 no .zip' && rarSet(['a.z03', 'a.z01']) === 'a.zip: a.z01 a.z03 no .z02,.zip'
      && rarSet(['a.z100', 'a.zip']).includes('no .z01,'), `splitSet: a split zip (${rarSet(['a.z03', 'a.z01'])})`);
    const id = (files, cur) => pickOp(OPS, files, cur)?.id;
    check(id([zipF]) === 'unzip', 'pickOp: one zip -> unzip');
    check(id([zipF, zipF]) === 'zip' && id([jpg]) === 'zip', 'pickOp: other files -> zip');
    check(id([zipF], 'zip') === 'zip', 'pickOp: running op keeps files it accepts');
    check(id([jpg], 'unzip') === 'zip', 'pickOp: running op that rejects them hands off');
    check(id([f('a.gz')]) === 'gunzip' && id([f('a.tar.gz')]) === 'untar' && id([f('b.tgz')]) === 'untar' && id([f('c.TAR')]) === 'untar',
      'pickOp: .gz -> gunzip, .tar/.tar.gz/.tgz -> untar');
    const by = (name, type, cur) => pickOp(OPS, [f(name)], cur, [type])?.id;
    check(by('a.dat', 'tar.gz') === 'untar' && by('a.gz', 'tar.gz') === 'untar' && by('a.dat', 'gz') === 'gunzip'
      && by('a.dat', 'zip') === 'unzip' && by('x.dat', 'tar') === 'untar', 'pickOp: by content when it is recognised');
    check(by('a.tar.gz', 'gz') === 'gunzip' && by('fake.zip', 'png') === 'zip' && by('a.tar.gz', 'tar.gz', 'gunzip') === 'gunzip'
      && by('x.b64', null) === 'unbase64', 'pickOp: content beats the name; running op keeps what it takes; name as fallback');
    check(id([jpg, jpg], 'tar') === 'tar', 'pickOp: tar takes files while running');
    check(id([f('x.deb')]) === 'unar' && id([f('libz.a')]) === 'unar' && by('x.dat', 'a') === 'unar' && by('x.dat', 'deb') === 'unar'
      && id([jpg, jpg], 'ar') === 'ar' && id([jpg]) === 'zip', 'pickOp: .a/.deb or ar content -> unar, ar takes files while running');
    check(id([f('init.cpio')]) === 'uncpio' && id([f('initrd.cpio.gz')]) === 'uncpio' && by('initrd.img', 'cpio') === 'uncpio'
      && by('initrd.img', 'cpio.gz') === 'uncpio' && by('x.cpio.gz', 'cpio.gz', 'gunzip') === 'gunzip'
      && id([jpg, jpg], 'cpio') === 'cpio', 'pickOp: .cpio / cpio content -> uncpio, gunzip keeps a .cpio.gz while running, cpio takes files');
    check(id([jpg], 'gzip') === 'gzip' && id([jpg, jpg], 'gzip') === 'zip', 'pickOp: gzip takes one file only while running');
    check(id([f('a.xz')]) === 'unxz' && id([f('a.lzma')]) === 'unxz' && id([f('a.tar.xz')]) === 'untar' && id([f('a.txz')]) === 'untar'
      && by('a.dat', 'xz') === 'unxz' && by('a.dat', 'lzma') === 'unxz' && by('a.xz', 'tar.xz') === 'untar' && by('i.img', 'cpio.xz') === 'uncpio'
      && by('a.tar.xz', 'tar.xz', 'unxz') === 'unxz' && id([f('x.tlz')]) === 'unxz',
      'pickOp: .xz/.lzma -> unxz, .tar.xz/.txz or tar inside -> untar, cpio inside -> uncpio, unxz keeps them while running');
    check(id([f('a.zst')]) === 'unzstd' && id([f('a.tar.zst')]) === 'untar' && id([f('a.tzst')]) === 'untar' && id([f('i.cpio.zst')]) === 'uncpio'
      && by('a.dat', 'zst') === 'unzstd' && by('a.zst', 'tar.zst') === 'untar' && by('i.img', 'cpio.zst') === 'uncpio'
      && by('a.tar.zst', 'tar.zst', 'unzstd') === 'unzstd',
      'pickOp: .zst -> unzstd, .tar.zst/.tzst or tar inside -> untar, cpio inside -> uncpio, unzstd keeps them while running');
    check(id([f('a.lz4')]) === 'unlz4' && id([f('a.tar.lz4')]) === 'untar' && id([f('a.tlz4')]) === 'untar' && id([f('i.cpio.lz4')]) === 'uncpio'
      && by('a.dat', 'lz4') === 'unlz4' && by('a.lz4', 'tar.lz4') === 'untar' && by('a.tlz4', 'tar.lz4') === 'untar' && by('i.img', 'cpio.lz4') === 'uncpio'
      && by('a.tar.lz4', 'tar.lz4', 'unlz4') === 'unlz4' && id([jpg], 'lz4') === 'lz4' && id([jpg]) === 'zip',
      'pickOp: .lz4 -> unlz4, .tar.lz4/.tlz4 or tar inside -> untar, cpio inside -> uncpio, unlz4 keeps them while running, lz4 takes a file while running');
    check(id([f('a.bz2')]) === 'bunzip2' && id([f('a.tar.bz2')]) === 'untar' && id([f('a.tbz2')]) === 'untar' && id([f('a.tbz')]) === 'untar'
      && id([f('i.cpio.bz2')]) === 'uncpio' && by('a.dat', 'bz2') === 'bunzip2' && by('a.bz2', 'tar.bz2') === 'untar'
      && by('i.img', 'cpio.bz2') === 'uncpio' && by('a.tar.bz2', 'tar.bz2', 'bunzip2') === 'bunzip2',
      'pickOp: .bz2 -> bunzip2, .tar.bz2/.tbz2 or tar inside -> untar, cpio inside -> uncpio, bunzip2 keeps them while running');
    check(id([f('a.Z')]) === 'uncompress' && id([f('a.tar.Z')]) === 'untar' && id([f('a.taz')]) === 'untar' && id([f('i.cpio.Z')]) === 'uncpio'
      && by('a.dat', 'Z') === 'uncompress' && by('a.Z', 'tar.Z') === 'untar' && by('i.img', 'cpio.Z') === 'uncpio' && by('a.tar.Z', 'tar.Z', 'uncompress') === 'uncompress',
      'pickOp: .Z -> uncompress, .tar.Z/.taz or tar inside -> untar, cpio inside -> uncpio, uncompress keeps them while running');
    check(id([f('a.lzo')]) === 'unlzop' && id([f('a.tar.lzo')]) === 'untar' && id([f('a.tzo')]) === 'untar' && id([f('i.cpio.lzo')]) === 'uncpio'
      && by('a.dat', 'lzo') === 'unlzop' && by('a.lzo', 'tar.lzo') === 'untar' && by('i.img', 'cpio.lzo') === 'uncpio' && by('a.tar.lzo', 'tar.lzo', 'unlzop') === 'unlzop',
      'pickOp: .lzo -> unlzop, .tar.lzo/.tzo or tar inside -> untar, cpio inside -> uncpio, unlzop keeps them while running');
    check(id([f('a.lz')]) === 'unlzip' && id([f('a.tar.lz')]) === 'untar' && id([f('i.cpio.lz')]) === 'uncpio' && id([f('a.tlz')]) === 'unxz'
      && by('a.dat', 'lz') === 'unlzip' && by('a.tlz', 'tar.lz') === 'untar' && by('a.tlz', 'lz') === 'unlzip' && by('i.img', 'cpio.lz') === 'uncpio'
      && by('a.tar.lz', 'tar.lz', 'unlzip') === 'unlzip',
      'pickOp: .lz -> unlzip, .tar.lz or tar inside -> untar, cpio inside -> uncpio, .tlz by name -> unxz (by content when it is lzip), unlzip keeps them while running');
    check(id([f('pkg.rpm')]) === 'uncpio' && by('x.dat', 'rpm') === 'uncpio', 'pickOp: .rpm or rpm content -> uncpio');
    check(id([f('root.sqfs')]) === 'unsquashfs' && id([f('core.snap')]) === 'unsquashfs' && by('x.img', 'squashfs') === 'unsquashfs'
      && by('Tool-x86_64.AppImage', 'appimage') === 'unsquashfs' && by('tool', 'appimage') === 'unsquashfs' && by('x.sqfs', null) === 'unsquashfs',
      'pickOp: .sqfs / .snap / squashfs content / an AppImage -> unsquashfs');
    check(id([f('a.xar')]) === 'unxar' && id([f('Install.pkg')]) === 'unxar' && id([f('Xcode.xip')]) === 'unxar' && by('x.dat', 'xar') === 'unxar'
      && by('tool.pkg', 'tar.zst') === 'untar' && by('Payload', 'cpio.pbzx') === 'uncpio',
      'pickOp: .xar / .pkg / .xip or xar content -> unxar, a .pkg that is a tar -> untar, a pbzx Payload -> uncpio');
    check(id([f('data1.cab')]) === 'uncab' && id([f('KB123.msu')]) === 'uncab' && by('x.dat', 'cab') === 'uncab', 'pickOp: .cab / .msu or cab content -> uncab');
    check(id([f('GAME.LZH')]) === 'unlha' && id([f('tool.lha')]) === 'unlha' && by('x.dat', 'lzh') === 'unlha', 'pickOp: .lzh / .lha or LHA content -> unlha');
    check(id([f('a.rar')]) === 'unrar' && id([f('Comic 01.cbr')]) === 'unrar' && by('a.cbr', 'rar') === 'unrar' && by('a.cbr', 'zip') === 'unzip', 'pickOp: .rar / .cbr or RAR content -> unrar');
    check(id([f('a.7z')]) === 'un7z' && id([f('A.7Z')]) === 'un7z' && by('a.dat', '7z') === 'un7z', 'pickOp: .7z or 7z content -> un7z');
    check(id([f('a.zz')]) === 'unzlib' && by('3b18e512dba79e4c8300dd08aeb37f8e728b8d', 'zlib') === 'unzlib' && id([f('a.txt')], 'zlib') === 'zlib'
      && id([f('a.zz')], 'zlib') === 'zlib', 'pickOp: .zz or zlib content -> unzlib; zlib takes anything while running');
    check(id([f('a.css.br')]) === 'unbrotli' && id([f('B.BR')]) === 'unbrotli' && id([jpg], 'brotli') === 'brotli' && id([jpg, jpg], 'brotli') === 'zip',
      'pickOp: .br -> unbrotli (by name: brotli has no magic number), brotli takes one file while running');
    check(id([f('a.b64')]) === 'unbase64' && id([f('a.BASE64')]) === 'unbase64' && id([jpg], 'base64') === 'base64',
      'pickOp: .b64 -> unbase64, base64 takes any file while running');
    check(id([f('a.uu')]) === 'uudecode' && id([f('a.UUE')]) === 'uudecode' && by('mail.txt', 'uu') === 'uudecode'
      && id([jpg], 'uuencode') === 'uuencode' && by('a.uu', 'png') === 'zip',
      'pickOp: .uu/.uue or a begin line -> uudecode, uuencode takes any file while running');
    check(id([f('a.hex')]) === 'unhex' && id([f('a.XXD')]) === 'unhex' && by('dump.txt', 'hex') === 'unhex'
      && id([jpg], 'hex') === 'hex' && id([jpg]) === 'zip', 'pickOp: .hex/.xxd or a dump -> unhex, hex takes any file while running');
    check(id([f('a.b32')]) === 'decode' && id([f('m.QP')]) === 'decode' && id([f('x.a85')]) === 'decode' && id([f('q.urlenc')]) === 'decode'
      && id([jpg], 'encode') === 'encode' && id([jpg, jpg], 'encode') === 'zip' && id([f('a.txt')]) === 'zip',
      'pickOp: .b32/.a85/.qp/.urlenc -> decode, encode takes one file while running');
    check(id([jpg]) === 'zip' && id([jpg], 'convert') === 'convert' && by('x.dat', 'png', 'convert') === 'convert'
      && by('x.dat', 'bmp', 'convert') === 'convert' && by('x.png', 'zip', 'convert') === 'unzip' && id([jpg, jpg], 'convert') === 'zip'
      && id([f('a.txt')], 'convert') === 'zip' && id([f('fav.ico')], 'convert') === 'convert' && by('x.dat', 'png') === 'zip'
      && by('x.dat', 'qoi', 'convert') === 'convert' && id([f('a.tga')], 'convert') === 'convert' && id([f('scan.pgm')], 'convert') === 'convert'
      && id([f('a.ppm')]) === 'zip' && by('a.svg', 'svg', 'convert') === 'convert' && by('a.svg', 'svg') === 'zip'
      && by('x.dat', 'svgz', 'convert') === 'convert' && by('a.svgz', 'svgz') === 'gunzip' && id([f('b.svg')], 'convert') === 'convert',
      'pickOp: convert takes one image (SVG too) only while running; images still go to zip otherwise, .svgz to gunzip');
    check(by('x.dat', 'tif', 'convert') === 'convert' && id([f('scan.TIFF')], 'convert') === 'convert' && id([f('a.tif')], 'convert') === 'convert'
      && by('x.tif', 'tif') === 'zip', 'pickOp: convert takes a TIFF (by content or name) while running');
    check(id([jpg, zipF], 'hash') === 'hash' && id([f('SHA256SUMS'), jpg], 'hash') === 'hash' && id([f('SHA256SUMS')]) === 'zip',
      'pickOp: hash takes any files while running');
  }

  // 7b. open: the op that reads a file (openerFor), and file: what it is (lib/fileinfo.js).
  if (wants('files')) {
    const f = (name, type = '') => ({ path: name, file: new File(['x'], name, { type }) });
    const opener = (name, type) => openerFor(OPS, [f(name)], type === undefined ? [] : [type])?.id ?? null;
    check(opener('a.zip') === 'unzip' && opener('a.dat', 'tar.gz') === 'untar' && opener('a.gz', 'gz') === 'gunzip'
      && opener('x.b64', null) === 'unbase64' && opener('a.br') === 'unbrotli' && opener('a.b32') === 'decode',
      'openerFor: the reader, by content or by name');
    check(opener('a.psd', 'psd') === 'convert' && opener('big.psb', null) === 'convert' && pickOp(OPS, [f('a.psd')], null, ['psd'])?.id === 'zip',
      'openerFor / pickOp: a Photoshop file goes to convert (zip when nothing runs)');
    check(opener('art.kra', 'kra') === 'convert' && opener('x.ora', 'ora') === 'convert' && opener('x.ora', null) === 'convert'
      && pickOp(OPS, [f('x.ora')], null, ['ora'])?.id === 'zip' && pickOp(OPS, [f('x.ora')], 'unzip', ['ora'])?.id === 'unzip'
      && pickOp(OPS, [f('x.kra')], 'convert', ['kra'])?.id === 'convert' && pickOp(OPS, [f('x.png')], 'unzip', ['png'])?.id === 'zip',
      'openerFor / pickOp: OpenRaster and Krita go to convert, or to unzip while it runs');
    check(opener('p.dat', 'png') === 'convert' && opener('fav.ico', null) === 'convert' && opener('a.svgz', 'svgz') === 'gunzip',
      'openerFor: an image goes to convert (which pickOp only gives it while running)');
    check(opener('notes.txt', null) === null && opener('a.pdf', 'pdf') === 'unpdf' && opener('x.zip', 'png') === 'convert'
      && openerFor(OPS, [f('a.zip'), f('b.zip')]) === null, 'openerFor: nothing for a file no op reads, or for several files; content beats the name');
    const both = (name, type, several) => openersFor(OPS, [f(name)], [type], several).map((o) => o.id).join();
    check(both('a.gif', 'gif', 'frames') === 'convert,frames' && both('a.gif', 'gif', null) === 'convert' && both('a.ico', null, 'sizes') === 'convert,frames' && both('a.icns', 'icns', 'sizes') === 'convert,frames'
      && both('a.psd', 'psd', 'layers') === 'frames,convert' && both('a.kra', 'kra', null) === 'convert' && both('a.zip', 'zip', null) === 'unzip'
      && both('a.txt', null, null) === '' && both('icon.dat', null, 'sizes') === 'frames',
      'openersFor: layers open in frames, then convert; an animation, pages or sizes in convert, then frames');
    check(pickOp(OPS, [f('a.png'), f('a.txt')], 'animate', ['png', null])?.id === 'animate' && pickOp(OPS, [f('a.png'), f('b.png')], null, ['png', 'png'])?.id === 'zip'
      && opener('a.png', 'png') === 'convert', 'pickOp: animate takes a mixed list, but only while running');
    // The list of ops for files that come while none runs: only ones that can do something with them.
    const offered = (names, types = [], opts) => opsFor(OPS, names.map((n) => f(n)), types, opts).map((o) => o.id);
    const ANY = 'zip,tar,ar,cpio,gzip,brotli,zlib,lz4,base64,uuencode,hex,encode';
    let ids = offered(['a.txt']).join();
    check(ids === `${ANY},hash,file`, `opsFor: a text file (${ids})`);
    ids = offered(['a.dat'], ['tar.gz']).join();
    check(ids === `untar,gunzip,${ANY},hash,file`, `opsFor: by content, every op that reads it (${ids})`);
    ids = offered(['a.png'], ['png']).join();
    check(ids === `${ANY},convert,crop,pdf,hash,file`, `opsFor: a still image: no frames, animate or sheet (${ids})`);
    ids = offered(['a.gif'], ['gif'], { several: 'frames' }).join();
    check(ids === `${ANY},convert,crop,frames,sheet,pdf,hash,file`, `opsFor: an animation has frames and sheet (${ids})`);
    ids = offered(['a.svg'], ['svg']).join();
    check(ids === `${ANY},convert,hash,file`, `opsFor: an SVG only has convert (${ids})`);
    ids = offered(['a.png', 'b.jpg', 'c.txt']).join();
    check(ids === 'zip,tar,ar,cpio,animate,sheet,pdf,hash,file', `opsFor: several files, no op that takes one (${ids})`);
    ids = offered(['a.zip', 'b.txt']).join();
    check(ids === 'zip,tar,ar,cpio,hash,file', `opsFor: several files, no images (${ids})`);
    const pngs = [f('a.png'), f('b.png')];
    check(opsFor(OPS, [pngs[0]], ['png'], { all: pngs }).some((o) => o.id === 'animate')
      && !opsFor(OPS, [f('a.txt')], [], { all: pngs }).some((o) => o.id === 'animate'), 'opsFor: animate counts the whole list, for an image on it');
    check(!offered(['a.txt'], [], { without: ['brotli'] }).includes('brotli'), "opsFor: leaves out what the browser can't do");
    check(pickOp(OPS, [f('a.txt')], 'open')?.id === 'open' && pickOp(OPS, [f('a.txt')])?.id === 'zip' && pickOp(OPS, [f('a.txt'), f('b')], 'file')?.id === 'file',
      'pickOp: open and file take files only while running');

    const what = async (blob, name = 'x') => (await describeFile(new File([blob], name))).text;
    const u8 = (...parts) => new Uint8Array(parts.flatMap((p) => (typeof p === 'string' ? [...p].map((c) => c.charCodeAt(0)) : p)));
    const got = [];
    for (const n of ['pax.tar.gz', 'named.txt.gz', 'ustar.tar', 'python.zip', 'src/random.bin', 'random.xxd']) got.push(await what(await fx2(n), n));
    check(got[0] === 'tar archive, gzip-compressed' && got[1].startsWith('gzip compressed data, was "hello.txt"')
      && /^tar archive \((POSIX|GNU)\)$/.test(got[2]) && /^Zip archive, \d+ files$/.test(got[3]) && got[4] === 'data' && got[5] === 'hex dump (xxd)',
      `describeFile: fixtures (${got.join(' | ')})`);
    check(await what(new Blob([])) === 'empty' && await what('hello\r\nworld\r\n') === 'ASCII text, with CRLF line endings'
      && await what('héllo\n') === 'UTF-8 text' && await what('#!/usr/bin/env python3\nprint(1)\n') === 'python3 script, ASCII text'
      && await what('{"a": [1, 2]}') === 'JSON data, ASCII text' && await what('{"a": [1, 2') === 'ASCII text'
      && await what(u8([0xff, 0xfe], 'h\0i\0\n\0')) === 'Unicode text, UTF-16 (little-endian), with BOM'
      && await what('<!DOCTYPE html><title>x</title>') === 'HTML document, ASCII text'
      && await what('-----BEGIN CERTIFICATE-----\nMIIB\n') === 'PEM certificate',
      'describeFile: text, its kind and line endings');
    // An ELF header with a PT_INTERP program header: a PIE executable.
    const elf = new Uint8Array(256);
    elf.set(u8([0x7f], 'ELF', [2, 1, 1]));
    elf.set([3, 0, 62, 0], 16);   // ET_DYN, x86-64
    elf.set([64], 32);            // e_phoff
    elf.set([56, 0, 1, 0], 54);   // e_phentsize, e_phnum
    elf.set([3], 64);             // PT_INTERP
    const pe = new Uint8Array(512);
    pe.set(u8('MZ'));
    pe.set([0x80], 0x3c);
    pe.set(u8('PE\0\0', [0x64, 0x86]), 0x80);
    pe.set([0x22, 0x20], 0x80 + 22); // characteristics: DLL
    pe.set([0x0b, 0x02], 0x80 + 24); // PE32+
    pe.set([3], 0x80 + 92);          // console
    const sqlite = u8('SQLite format 3\0', [0x10, 0]);
    const png = u8([0x89], 'PNG\r\n\x1a\n', [0, 0, 0, 13], 'IHDR', [0, 0, 1, 64, 0, 0, 0, 200, 8, 6, 0, 0, 0], [0, 0, 0, 0]);
    // ODF: "mimetype" first and stored, as LibreOffice writes it.
    const odt = await createZip([['mimetype', 'application/vnd.oasis.opendocument.text'], ['content.xml', '<x/>']]
      .map(([name, text]) => ({ name, file: new File([text], name) })), { compress: false });
    const docx = await createZip(['[Content_Types].xml', 'word/document.xml'].map((name) => ({ name, file: new File(['<x/>'], name) })));
    const results = [await what(elf), await what(pe), await what(sqlite), await what(png), await what(u8('\0asm', [1, 0, 0, 0])),
      await what(u8([0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 61])), await what(u8('%PDF-1.7\n')), await what(docx, 'a.docx'), await what(odt, 'a.odt')];
    check(results[0] === 'ELF 64-bit LSB pie executable, x86-64, dynamically linked'
      && results[1] === 'PE32+ DLL (console), x86-64, for Windows' && results[2] === 'SQLite 3 database, page size 4096'
      && results[3] === 'PNG image, 320 × 200, with alpha' && results[4] === 'WebAssembly module, version 1'
      && results[5] === 'Java class file, version 61 (Java 17)' && results[6] === 'PDF document, version 1.7 (the PDF is damaged: no pages were found in it)'
      && results[7] === 'Microsoft Word document (.docx), 2 files' && results[8] === 'OpenDocument text, 2 files',
      `describeFile: by magic number (${results.join(' | ')})`);
    check(await what(u8('PK\x03\x04 cut off')) === 'Zip archive, damaged or cut off (no central directory)' && await what(u8([0x1f, 0x8b, 8, 0x08])) === 'gzip compressed data',
      'describeFile: a header that does not parse gives the plain name');
  }

  // 7. Every registered op loads and mounts without throwing.
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const unz2 = async (blob) => bytes(await streamToBlob(unzlib(blob)));
  const btnIn = (root, label) => [...root.querySelectorAll('button')].find((b) => b.textContent === label);
  /** Click the primary button, wait for the product, [view] it; resolves to the product row's text and the viewer text. */
  async function make(root) {
    root.querySelector('button.primary').click();
    for (let i = 0; i < 50 && !root.querySelector('.products:not([hidden]) .file:not(.muted)'); i++) await sleep(100);
    const prow = root.querySelector('.products .file:not(.muted)');
    if (!prow) return { row: '', text: '' };
    btnIn(prow, 'view').click();
    await sleep(300);
    return { row: prow.textContent, text: root.querySelector('.viewer pre')?.textContent || '' };
  }
  /** Open a file in an archive op and click "All as a zip": the product, its entries and the status line. */
  async function allAsZip(root, api, name, fixture, password) {
    const until = async (fn) => { for (let i = 0; i < 100 && !fn(); i++) await sleep(50); };
    const go = btnIn(root, 'All as a zip');
    api.products.clear();
    await api.addFiles([{ path: name, file: new File([await fx2(fixture)], name) }]);
    await until(() => !go.disabled);
    if (password != null) root.querySelector('input[type=password]').value = password;
    go.click();
    await until(() => !go.disabled);
    const made = api.products.items[0];
    return { name: made?.name, blob: made?.blob, entries: made ? await readZip(made.blob) : [], status: root.querySelector('[role=status]')?.textContent ?? '' };
  }
  const ids = new Set();
  for (const op of OPS) {
    check(/^[a-z0-9-]+$/.test(op.id) && !ids.has(op.id) && op.title && op.description && GROUPS[op.group],
      `registry entry ${op.id} is valid`);
    ids.add(op.id);
    check(areaOf(op.id), `op ${op.id} is in an area (test/areas.json)`);
    if (!wants(areaOf(op.id))) continue;
    try {
      const mod = await import(`../public/ops/${op.id}/op.js`);
      const root = document.createElement('div');
      const listed = []; // what an op puts on the list
      const api = mod.mount(root, { list: (files) => listed.push(...files) });
      check(root.childElementCount > 0, `op ${op.id} mounts`);
      if (op.input) check(typeof api?.addFiles === 'function', `op ${op.id} returns addFiles`);
      if (op.id === 'zip') {
        api.setFiles([{ path: 'a.txt', file: new File(['x'], 'a.txt') }, { path: 'd/b.txt', file: new File(['yy'], 'b.txt') }]);
        check(!root.querySelector('tbody tr') && root.textContent.includes('packs the 2 files'), 'zip op: takes the list, does not show it');
        const { row } = await make(root);
        check(row.startsWith('archive.zip') && api.products.items.length === 1, `zip op: Create zip makes a product (${row})`);
        const blob = api.products.items[0].blob;
        const entries = await readZip(blob);
        check(entries.map((e) => e.name).join() === 'a.txt,d/b.txt', 'zip op: the product holds the files');
        const link = root.querySelector('.products a[download]');
        check(link?.download === 'archive.zip' && link.href.startsWith('blob:') && !btnIn(root, 'save'),
          'zip op: the product name is the download link');
        btnIn(root, 'clear').click();
        check(api.products.items.length === 0 && root.querySelector('.products').hidden, 'zip op: clear empties the products');
        await make(root);
        check(api.products.items.length === 1, 'zip op: Create zip again after clear');
        await make(root);
        check(api.products.items.length === 1, 'zip op: the same name replaces the older product');

        // zip -e
        document.body.append(root);
        const [pw, again] = root.querySelectorAll('input[type=password]');
        const box = [...root.querySelectorAll('label')].find((l) => l.textContent.trim() === 'Encrypt').querySelector('input');
        check(pw.offsetParent === null && !box.checked && !api.getOptions().encrypt, 'zip op: no password fields until Encrypt is on');
        box.click();
        check(pw.offsetParent && document.activeElement === pw && api.getOptions().encrypt && root.textContent.includes('sizes stay readable'), 'zip op: Encrypt shows them, and what it does');
        btnIn(root, 'clear').click();
        const go = root.querySelector('button.primary');
        const tries = [];
        for (const [a, b] of [['', ''], ['secret', ''], ['secret', 'secert']]) {
          pw.value = a; again.value = b;
          go.click();
          tries.push(`${root.querySelector('.error')?.textContent} ${document.activeElement === pw ? 'first' : document.activeElement === again ? 'second' : 'none'}`);
        }
        check(tries.join(' | ') === "Type a password first, or turn Encrypt off first | Type the password again, to be sure of it second | The two passwords aren't the same second"
          && !api.products.items.length, `zip op: nothing is made until the passwords agree (${tries.join(' | ')})`);
        again.value = 'secret';
        again.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', cancelable: true }));
        for (let i = 0; i < 50 && (!api.products.items.length || go.disabled); i++) await sleep(100);
        const sealed = api.products.items[0]?.blob;
        const inside = sealed ? await readZip(sealed) : [];
        check(inside.length === 2 && inside.every((e) => e.encryption === 'AES-256') && root.textContent.includes(', encrypted)')
          && await (await entryBlob(sealed, inside[1], undefined, { password: 'secret' })).text() === 'yy', 'zip op: Enter makes an encrypted zip');
        check(!JSON.stringify(api.getOptions()).includes('secret'), "zip op: the password isn't among the options");
        pw.value = 'é'; pw.dispatchEvent(new Event('input'));
        check(root.textContent.includes("isn't all ASCII"), 'zip op: warns about a password that is not ASCII');
        api.setOptions({ encrypt: false });
        check(pw.offsetParent === null && !box.checked, 'zip op: --no-encrypt hides the fields');
        api.products.items.length = 0;
        go.click();
        for (let i = 0; i < 50 && !api.products.items.length; i++) await sleep(100);
        check(!(await readZip(api.products.items[0].blob)).some((e) => e.encrypted), 'zip op: with Encrypt off, a password left in the field is not used');
        root.remove();
      }
      if (op.id === 'file') {
        const gz = new File([await fx2('named.txt.gz')], 'x.gz'), txt = new File(['plain text\n'], 'a.txt');
        await api.setFiles([{ path: 'x.gz', file: gz }, { path: 'd/a.txt', file: txt }]);
        const cells = [...root.querySelectorAll('tbody tr')].map((r) => [...r.children].map((c) => c.textContent));
        check(cells.length === 2 && cells[0][2].startsWith('gzip compressed data, was "hello.txt"') && cells[0][3] === 'gunzip'
          && cells[1][0] === 'd/a.txt' && cells[1][2] === 'ASCII text' && cells[1][3] === '-' && root.textContent.includes('2 files'),
          `file op: describes the list, says what opens each (${cells.map((c) => c.join(' / ')).join(' | ')})`);
      }
      if (op.id === 'open') {
        await api.addFiles([{ path: 'a.txt', file: new File(['plain text\n'], 'a.txt') }]);
        check(root.textContent.includes('a.txt: ASCII text') && root.textContent.includes('No command here opens it'),
          'open op: a file no command reads is described');
      }
      if (op.id === 'video') {
        const give = async (n) => api.addFiles([{ path: n, file: new File([await fx2(`../test/video/${n}`)], n) }]);
        document.body.append(root);
        await give('tracks.mkv');
        const shown = root.querySelector('video');
        check(root.textContent.includes('tracks.mkv: Matroska, VP9, 160 × 120') && root.textContent.includes('Subtitles: SRT, German') && shown.paused,
          `video op: says what a file is (${root.textContent})`);
        await give('silent.mp4');
        check(root.textContent.includes('No sound.') && !root.textContent.includes('German') && !shown.hidden && shown.videoWidth === 160, `video op: plays the next one (${root.textContent})`);
        const field = (text) => [...root.querySelectorAll('label')].find((l) => l.textContent.startsWith(text)).querySelector('input');
        const until = async (fn) => { for (let i = 0; i < 100 && !fn(); i++) await sleep(50); return fn(); };
        const names = () => api.products.items.map((p) => p.name).join();
        api.setOptions({ to: 'jpeg', at: '0.5', quality: 80 });
        await until(() => !shown.seeking && shown.currentTime === 0.5);
        check(field('At').value === '0:00.50' && btnIn(root, 'Save frame') && api.getOptions().at === '0.5', `video op: -t shows that frame (${field('At').value})`);
        btnIn(root, 'Save frame').click();
        await until(() => api.products.items.length);
        check(names() === 'silent-00-00-00.50.jpg' && api.products.items[0].blob.type === 'image/jpeg', `video op: saves the frame on show (${names()})`);
        api.setOptions({ to: 'png', every: '0.25' });
        btnIn(root, 'Save frames').click();
        await until(() => api.products.items.length === 5 && !btnIn(root, 'Save frames').disabled);
        check(names().endsWith('silent-00-00-00.00.png,silent-00-00-00.25.png,silent-00-00-00.50.png,silent-00-00-00.75.png') && root.textContent.includes('silent.mp4 -> 4 frames'),
          `video op: a frame every 0.25 s (${names()})`);
        btnIn(root, 'put them on the list').click();
        btnIn(root, 'put them on the list').click();
        check(listed.length === 10 && listed[1].file instanceof File && listed[1].file === listed[6].file, `video op: hands them to the list (${listed.length})`);
        api.setOptions({ every: 'x' });
        btnIn(root, 'Save frames').click();
        await until(() => root.querySelector('.error'));
        check(root.querySelector('.error')?.textContent.includes("'x' isn't a time"), 'video op: a wrong gap is said');
        api.setOptions({ every: '', at: '9' });
        check(root.querySelector('.error')?.textContent.includes("it's only 0:01.00 long"), 'video op: a time past the end is said');
        api.products.clear();
        api.setOptions({ at: '', from: '0:01.35', until: '2.5', metadata: false });
        await give('keys.mp4');
        check(root.textContent.includes('0:01.00 to 0:02.50, ') && root.textContent.includes('It starts 0.35 s early: a video can only be cut at a keyframe.')
          && root.textContent.includes('The metadata (the place it was made, a title or comment, the program that made it) is left out.'), `video op: says what the copy will be (${root.textContent})`);
        btnIn(root, 'Save a copy').click();
        api.setOptions({ make: 'sound', from: '', until: '' });
        btnIn(root, 'Save a copy').click();
        check(names() === 'keys-cut-clean.mp4,keys.m4a' && root.textContent.includes('keys.mp4 -> keys.m4a'), `video op: saves copies (${names()})`);
        api.setOptions({ from: '7' });
        check(btnIn(root, 'Save a copy').disabled && root.textContent.includes('the start is past the end of it'), 'video op: a cut that makes no sense is said');
        api.setOptions({ from: '', make: 'video' });
        await give('vp9.webm');
        check(root.textContent.includes('is for MP4 and QuickTime files, not WebM.') && btnIn(root, 'Save a copy').closest('.row').hidden, 'video op: a WebM can\'t be cut');
        await api.addFiles([{ path: 'x.mp4', file: new File(['not a video'], 'x.mp4') }]);
        check(root.querySelector('.error')?.textContent.includes('not a video this can read') && !shown.hasAttribute('src'), 'video op: a file it can\'t read');
        root.remove();
      }
      if (op.id === 'gunzip') {
        const file = new File([await fx2('named.txt.gz')], 'named.txt.gz');
        await api.addFiles([{ path: file.name, file }]);
        const name = root.querySelector('input').value;
        check(name === 'hello.txt' && root.textContent.includes('name hello.txt'), `gunzip op: reads the header (${name})`);
        const { row, text } = await make(root);
        check(text.startsWith('hello world') && row.startsWith('hello.txt') && row.includes('11.7 KB'), 'gunzip op: makes the output, view shows it');
        await api.addFiles([{ path: 'x.gz', file: new File(['nope'], 'x.gz') }]);
        check(root.textContent.includes('not a gzip file') && root.querySelector('button.primary').disabled, 'gunzip op: rejects non-gzip');
      }
      if (op.id === 'unbrotli' && canUnbrotli() && manifest.brotli) {
        const file = new File([await fx2('picture.br')], 'picture.br');
        await api.addFiles([{ path: file.name, file }]);
        const name = root.querySelector('input').value;
        check(name === 'picture.png' && root.textContent.includes('looks like PNG'), `unbrotli op: names the output from the content (${name})`);
        const h = new File([await fx2('hello.txt.br')], 'hello.txt.br');
        await api.addFiles([{ path: h.name, file: h }]);
        check(root.querySelector('input').value === 'hello.txt', 'unbrotli op: strips .br');
        const { row, text } = await make(root);
        check(text.startsWith('hello world') && row.startsWith('hello.txt') && row.includes('11.7 KB'), 'unbrotli op: makes the output, view shows it');
        await api.addFiles([{ path: 'x.br', file: new File([await fx2('not.br')], 'x.br') }]);
        check(root.textContent.includes('corrupt or cut-off brotli data') && root.querySelector('button.primary').disabled, 'unbrotli op: rejects non-brotli');
      }
      if (op.id === 'brotli' && canBrotli()) {
        await api.addFiles([{ path: 'a.txt', file: new File(['hello'.repeat(100)], 'a.txt') }]);
        check(root.querySelector('input').value === 'a.txt.br' && !root.querySelector('button.primary').disabled, 'brotli op: suggests a.txt.br');
        const { row } = await make(root);
        check(row.startsWith('a.txt.br'), `brotli op: makes the output (${row})`);
      }
      if (op.id === 'unxz') {
        const file = new File([await fx2('text.xz')], 'notes.txt.xz');
        await api.addFiles([{ path: file.name, file }]);
        const name = root.querySelector('input').value;
        check(name === 'notes.txt' && root.textContent.includes('xz, CRC64') && root.textContent.includes('3.0 MB uncompressed'),
          `unxz op: reads the index (${name}; ${root.querySelector('.muted')?.textContent})`);
        const { row, text } = await make(root);
        check(row.startsWith('notes.txt') && text.length > 100, `unxz op: makes the output, view shows it (${row})`);
        await api.addFiles([{ path: 'picture.xz', file: new File([await fx2('picture.xz')], 'picture.xz') }]);
        check(root.querySelector('input').value === 'picture.png' && root.textContent.includes('looks like PNG'), 'unxz op: names the output from the content');
        await api.addFiles([{ path: 'k.lzma', file: new File([await fx2('known.lzma')], 'k.lzma') }]);
        check(root.textContent.includes('lzma (legacy format)') && root.textContent.includes('97.7 KB uncompressed'), 'unxz op: legacy .lzma');
        await api.addFiles([{ path: 'cut.xz', file: new File([await fx2('cut.xz')], 'cut.xz') }]);
        check(root.textContent.includes('xz file is cut off') && root.querySelector('button.primary').disabled, 'unxz op: rejects a cut-off file');
        await api.addFiles([{ path: 'x.xz', file: new File([await fx2('unknown-filter.xz')], 'x.xz') }]);
        check(root.textContent.includes('unknown xz filter 0xc') && root.querySelector('button.primary').disabled, 'unxz op: rejects an unsupported filter');
      }
      if (op.id === 'unlzop') {
        await api.addFiles([{ path: 'notes.txt.lzo', file: new File([await fx2('real.lzo')], 'notes.txt.lzo') }]);
        check(root.querySelector('input').value === 'notes.txt' && root.textContent.includes('lzop, LZO1X-999, name hello.txt, 2024-05-06 12:53:20, checksum, 50 B uncompressed'),
          `unlzop op: says what it is (${root.querySelector('.muted')?.textContent})`);
        const { row, text } = await make(root);
        check(row.startsWith('notes.txt') && text.startsWith('hello from lzop'), `unlzop op: makes the output (${row})`);
        await api.addFiles([{ path: 'multi.lzo', file: new File([await fx2('multi.lzo')], 'multi.lzo') }]);
        check(root.textContent.includes('3 files, joined into one'), 'unlzop op: says when it joins several files');
        await api.addFiles([{ path: 'picture.lzo', file: new File([await fx2('picture.lzo')], 'picture.lzo') }]);
        check(root.querySelector('input').value === 'picture.png' && root.textContent.includes('looks like PNG'), 'unlzop op: names the output from the content');
        await api.addFiles([{ path: 'x.lzo', file: new File([await fx2('cut.lzo')], 'x.lzo') }]);
        check(root.textContent.includes('lzop file is cut off') && root.querySelector('button.primary').disabled, 'unlzop op: rejects a file that is cut off');
      }
      if (op.id === 'uncompress') {
        await api.addFiles([{ path: 'notes.txt.Z', file: new File([await fx2('text-9.Z')], 'notes.txt.Z') }]);
        check(root.querySelector('input').value === 'notes.txt' && root.textContent.includes('Unix compress, codes up to 9 bits, size not stored, no checksum'),
          `uncompress op: says what it is (${root.querySelector('.muted')?.textContent})`);
        const { row } = await make(root);
        check(row.startsWith('notes.txt') && same(await bytes(api.products.items[0].blob), await bytes(await fx2('compress-small.txt'))), `uncompress op: makes the output (${row})`);
        await api.addFiles([{ path: 'picture.Z', file: new File([await fx2('picture.Z')], 'picture.Z') }]);
        check(root.querySelector('input').value === 'picture.png' && root.textContent.includes('looks like PNG'), 'uncompress op: names the output from the content');
        await api.addFiles([{ path: 'x.Z', file: new File([await fx2('corrupt.Z')], 'x.Z') }]);
        check(root.textContent.includes('corrupt .Z file') && root.querySelector('button.primary').disabled, 'uncompress op: rejects a damaged file');
      }
      if (op.id === 'unlzip') {
        const file = new File([await fx2('multi.lz')], 'notes.txt.lz');
        await api.addFiles([{ path: file.name, file }]);
        const name = root.querySelector('input').value;
        check(name === 'notes.txt' && root.textContent.includes('lzip, 1.0 MB dictionary, 3 members') && root.textContent.includes('18 B uncompressed'),
          `unlzip op: reads the trailers (${name}; ${root.querySelector('.muted')?.textContent})`);
        const { row, text } = await make(root);
        check(row.startsWith('notes.txt') && text.includes('part one'), `unlzip op: makes the output, view shows it (${row})`);
        await api.addFiles([{ path: 'picture.lz', file: new File([await fx2('picture.lz')], 'picture.lz') }]);
        check(root.querySelector('input').value === 'picture.png' && root.textContent.includes('looks like PNG'), 'unlzip op: names the output from the content');
        await api.addFiles([{ path: 't.lz', file: new File([await fx2('trailing.lz')], 't.lz') }]);
        check(root.textContent.includes('size unknown'), 'unlzip op: trailing data, size unknown');
        await api.addFiles([{ path: 'cut.lz', file: new File([await fx2('cut.lz')], 'cut.lz') }]);
        check(root.textContent.includes('lzip file is cut off') && root.querySelector('button.primary').disabled, 'unlzip op: rejects a cut-off file');
      }
      if (op.id === 'unlz4' && manifest.lz4s.length) {
        const file = new File([await fx2('small.lz4')], 'notes.txt.lz4');
        await api.addFiles([{ path: file.name, file }]);
        const name = root.querySelector('input').value;
        check(name === 'notes.txt' && root.textContent.includes('lz4, checksum') && root.textContent.includes('97.7 KB uncompressed'),
          `unlz4 op: reads the frame headers (${name}; ${root.querySelector('.muted')?.textContent})`);
        const { row, text } = await make(root);
        check(row.startsWith('notes.txt') && text.length > 100, `unlz4 op: makes the output, view shows it (${row})`);
        await api.addFiles([{ path: 'picture.lz4', file: new File([await fx2('picture.lz4')], 'picture.lz4') }]);
        check(root.querySelector('input').value === 'picture.png' && root.textContent.includes('looks like PNG')
          && root.textContent.includes('size not stored'), 'unlz4 op: names the output from the content, no content size');
        await api.addFiles([{ path: 'k.lz4', file: new File([await fx2('legacy-pad.lz4')], 'k.lz4') }]);
        check(root.textContent.includes('lz4 (legacy format)'), 'unlz4 op: legacy format');
        await api.addFiles([{ path: 'cut.lz4', file: new File([await fx2('cut.lz4')], 'cut.lz4') }]);
        check(root.textContent.includes('lz4 file is cut off') && root.querySelector('button.primary').disabled, 'unlz4 op: rejects a cut-off file');
      }
      if (op.id === 'lz4') {
        const txt = 'hello lz4 '.repeat(500);
        await api.addFiles([{ path: 'a.txt', file: new File([txt], 'a.txt') }]);
        check(root.querySelector('input').value === 'a.txt.lz4' && !root.querySelector('button.primary').disabled, 'lz4 op: suggests a.txt.lz4');
        const { row } = await make(root);
        const out = api.products.items.at(-1)?.blob;
        const back = out && new TextDecoder().decode(await bytes(await streamToBlob(unlz4(out))));
        check(row.startsWith('a.txt.lz4') && back === txt && out.size < 100, `lz4 op: makes the output (${row})`);
        api.setOptions({ level: 9, legacy: true });
        btnIn(root, 'clear')?.click();
        const r2 = await make(root);
        const leg = api.products.items.at(-1)?.blob;
        const magic = leg && [...new Uint8Array(await leg.slice(0, 4).arrayBuffer())].join();
        check(r2.row.startsWith('a.txt.lz4') && magic === '2,33,76,24', `lz4 op: -9 -l writes the legacy format (${magic})`);
      }
      if (op.id === 'unzstd' && manifest.zstds.length) {
        const file = new File([await fx2('small.zst')], 'notes.txt.zst');
        await api.addFiles([{ path: file.name, file }]);
        const name = root.querySelector('input').value;
        check(name === 'notes.txt' && root.textContent.includes('zstd, checksum') && root.textContent.includes('97.7 KB uncompressed'),
          `unzstd op: reads the frame headers (${name}; ${root.querySelector('.muted')?.textContent})`);
        const { row, text } = await make(root);
        check(row.startsWith('notes.txt') && text.length > 100, `unzstd op: makes the output, view shows it (${row})`);
        await api.addFiles([{ path: 'picture.zst', file: new File([await fx2('picture.zst')], 'picture.zst') }]);
        check(root.querySelector('input').value === 'picture.png' && root.textContent.includes('looks like PNG'), 'unzstd op: names the output from the content');
        await api.addFiles([{ path: 'p.zst', file: new File([await fx2('text-pipe.zst')], 'p.zst') }]);
        check(root.textContent.includes('size not stored'), 'unzstd op: no content size (from a pipe)');
        await api.addFiles([{ path: 'cut.zst', file: new File([await fx2('cut.zst')], 'cut.zst') }]);
        check(root.textContent.includes('zstd file is cut off') && root.querySelector('button.primary').disabled, 'unzstd op: rejects a cut-off file');
        await api.addFiles([{ path: 'dict.zst', file: new File([await fx2('dict.zst')], 'dict.zst') }]);
        check(root.textContent.includes('needs a dictionary') && root.querySelector('button.primary').disabled, 'unzstd op: rejects a dictionary file');
      }
      if (op.id === 'untar') {
        const file = new File([await fx2('python.tar.xz')], 'python.tar.xz');
        await api.addFiles([{ path: file.name, file }]);
        for (let i = 0; i < 50 && !root.querySelector('tbody tr'); i++) await sleep(100);
        check(root.querySelectorAll('tbody tr').length >= manifest.sources.length && root.textContent.includes('xz-compressed'),
          'untar op: lists a .tar.xz');
      }
      if (op.id === 'bunzip2' && manifest.bzip2s.length) {
        const file = new File([await fx2('text-1.bz2')], 'notes.txt.bz2');
        await api.addFiles([{ path: file.name, file }]);
        const name = root.querySelector('input').value;
        check(name === 'notes.txt' && root.textContent.includes('bzip2, 100 KB blocks') && root.textContent.includes('size not stored'),
          `bunzip2 op: reads the header (${name}; ${root.querySelector('.muted')?.textContent})`);
        const { row, text } = await make(root);
        check(row.startsWith('notes.txt') && text.length > 100, `bunzip2 op: makes the output, view shows it (${row})`);
        await api.addFiles([{ path: 'picture.bz2', file: new File([await fx2('picture.bz2')], 'picture.bz2') }]);
        check(root.querySelector('input').value === 'picture.png' && root.textContent.includes('looks like PNG'), 'bunzip2 op: names the output from the content');
        await api.addFiles([{ path: 'cut.bz2', file: new File([await fx2('cut.bz2')], 'cut.bz2') }]);
        check(root.textContent.includes('bzip2 file is cut off') && root.querySelector('button.primary').disabled, 'bunzip2 op: rejects a cut-off file');
        await api.addFiles([{ path: 'r.bz2', file: new File([await fx2('randomised.bz2')], 'r.bz2') }]);
        check(root.textContent.includes('randomised blocks') && root.querySelector('button.primary').disabled, 'bunzip2 op: rejects randomised blocks');
      }
      if (op.id === 'untar' && manifest.bzip2s.length) {
        const file = new File([await fx2('python.tar.bz2')], 'python.tar.bz2');
        await api.addFiles([{ path: file.name, file }]);
        for (let i = 0; i < 50 && !root.textContent.includes('bzip2-compressed'); i++) await sleep(100);
        check(root.querySelectorAll('tbody tr').length >= manifest.sources.length && root.textContent.includes('bzip2-compressed'),
          'untar op: lists a .tar.bz2');
      }
      if (op.id === 'untar' && manifest.zstds.length) {
        const file = new File([await fx2('python.tar.zst')], 'python.tar.zst');
        await api.addFiles([{ path: file.name, file }]);
        for (let i = 0; i < 50 && !root.textContent.includes('zstd-compressed'); i++) await sleep(100);
        check(root.querySelectorAll('tbody tr').length >= manifest.sources.length && root.textContent.includes('zstd-compressed'),
          'untar op: lists a .tar.zst');
      }
      if (op.id === 'unsquashfs' && manifest.squashfs.images) {
        const file = new File([await fx2('xz.sqfs')], 'root.sqfs');
        await api.addFiles([{ path: file.name, file }]);
        for (let i = 0; i < 80 && !root.querySelector('tbody tr'); i++) await sleep(100);
        const text = root.textContent;
        check(root.querySelectorAll('tbody tr').length >= 607 && text.includes('xz-compressed, 128 KB blocks') && text.includes('a/link')
          && text.includes('made 2023-11-14'), `unsquashfs op: lists an image and says what it is (${text.slice(0, 160)})`);
        if (manifest.squashfs.appimage) {
          await api.addFiles([{ path: 'tool.AppImage', file: new File([await fx2('tool.AppImage')], 'tool.AppImage') }]);
          for (let i = 0; i < 80 && !root.textContent.includes('an AppImage'); i++) await sleep(100);
          check(root.textContent.includes('an AppImage: the image starts at byte'), 'unsquashfs op: opens the image inside an AppImage');
        }
      }
      if (op.id === 'unxar') {
        await api.addFiles([{ path: 'hello.pkg', file: new File([await fx2('hello.pkg')], 'hello.pkg') }]);
        for (let i = 0; i < 50 && !root.querySelector('tbody tr'); i++) await sleep(100);
        const text = root.textContent;
        check(root.querySelectorAll('tbody tr').length === 3 && text.includes('hello.pkg/Payload')
          && text.includes("a macOS installer package, gzip-compressed, SHA-1 checksum, made 2024-05-06, signed (the signature isn't checked), save Payload and open it with uncpio"),
          `unxar op: lists a package and says what it is (${text.slice(0, 300)})`);
        [...root.querySelectorAll('button')].find((b) => b.textContent.includes('view')).click();
        for (let i = 0; i < 50 && !root.textContent.includes('installer-gui-script'); i++) await sleep(100);
        check(root.textContent.includes('installer-gui-script'), 'unxar op: views a file');
        await api.addFiles([{ path: 'cut.pkg', file: new File([await fx2('cut.pkg')], 'cut.pkg') }]);
        for (let i = 0; i < 50 && !root.textContent.includes('cut off'); i++) await sleep(100);
        check(root.textContent.includes('cut off: the data of 1 file is missing'), 'unxar op: says when data is missing');
      }
      if (op.id === 'uncab') {
        await api.addFiles([{ path: 'lzx.cab', file: new File([await fx2('lzx.cab')], 'lzx.cab') }]);
        for (let i = 0; i < 50 && !root.querySelector('tbody tr'); i++) await sleep(100);
        check(root.querySelectorAll('tbody tr').length >= manifest.sources.length && root.textContent.includes('. LZX'), 'uncab op: lists a cab');
        await api.addFiles([{ path: 'part.cab', file: new File([await fx2('part.cab')], 'part.cab') }]);
        for (let i = 0; i < 50 && !root.textContent.includes('of a set'); i++) await sleep(100);
        check(root.textContent.includes('2 files, 11 B uncompressed, 3 more partly in other cabs (not extracted). stored, part 2 of a set (ONE.CAB before it, THREE.CAB after it: add them too)'),
          `uncab op: one cab of a set (${root.textContent.slice(0, 200)})`);
      }
      if (op.id === 'unlha') {
        await api.addFiles([{ path: 'lh5.lzh', file: new File([await fx2('lh5.lzh')], 'lh5.lzh') }]);
        for (let i = 0; i < 50 && !root.querySelector('tbody tr'); i++) await sleep(100);
        check(root.querySelectorAll('tbody tr').length === Object.keys(manifest.lhas[0].files).length && root.textContent.includes('. lh5'), 'unlha op: lists an LHA archive');
        await api.addFiles([{ path: 'names.lzh', file: new File([await fx2('names.lzh')], 'names.lzh') }]);
        for (let i = 0; i < 50 && !root.textContent.includes('names.lzh: '); i++) await sleep(100);
        check(root.textContent.includes("names.lzh: 5 files, 15 B uncompressed, 2 more can't be extracted, 1 links (not extracted). lh0 + lhx + lh7"),
          `unlha op: says what can't be extracted (${root.textContent.slice(0, 200)})`);
      }
      if (op.id === 'unrar') {
        await api.addFiles([{ path: 'solid.rar', file: new File([await fx2('rar-solid5.rar')], 'solid.rar') }]);
        for (let i = 0; i < 50 && !root.querySelector('tbody tr'); i++) await sleep(100);
        check(root.querySelectorAll('tbody tr').length === 7 && root.textContent.includes('. RAR 5, best, solid'), 'unrar op: lists a RAR archive');
        await api.addFiles([{ path: 'names.rar', file: new File([await fx2('names4.rar')], 'names.rar') }]);
        for (let i = 0; i < 50 && !root.textContent.includes('names.rar: '); i++) await sleep(100);
        check(root.textContent.includes("names.rar: 5 files, 28 B uncompressed, 4 more can't be extracted, 1 links (not extracted). RAR 4, stored, 1 encrypted"),
          `unrar op: says what can't be extracted (${root.textContent.slice(0, 200)})`);
        // The list of files is encrypted too: the password comes first.
        const field = root.querySelector('input[type=password]'), pwRow = field.closest('p');
        const until = async (fn) => { for (let i = 0; i < 50 && !fn(); i++) await sleep(100); return fn(); };
        const type = (p) => { field.value = p; field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' })); };
        await api.addFiles([{ path: 'l.rar', file: new File([await fx2('rar-lockedlist5.rar')], 'l.rar') }]);
        check(await until(() => root.textContent.includes('l.rar: the list of files is encrypted: it needs the password')) && !pwRow.hidden, 'unrar op: an encrypted list asks for the password');
        type('nope');
        check(await until(() => root.textContent.includes('l.rar: the list of files is encrypted: wrong password')) && !pwRow.hidden, 'unrar op: a wrong one');
        type('password');
        check(await until(() => root.querySelectorAll('tbody tr').length === 2) && root.textContent.includes('RAR 5, stored + normal, all encrypted, the list of files too') && !pwRow.hidden,
          `unrar op: Enter opens it again (${root.querySelector('.status')?.textContent ?? ''})`);
        btnIn(root, 'view').click();
        check(await until(() => root.querySelector('.viewer pre')?.textContent), 'unrar op: a file of it is shown');
        check(!JSON.stringify(api.getOptions()).includes('password'), "unrar op: the password isn't one of the options (they go in the URL)");
        field.value = '';
        await api.addFiles([{ path: 'solid.rar', file: new File([await fx2('rar-solid5.rar')], 'solid.rar') }]);
        check(await until(() => root.querySelectorAll('tbody tr').length === 7) && pwRow.hidden, 'unrar op: the password field goes away');
        const all = await allAsZip(root, api, 'solid.rar', 'rar-solid5.rar');
        const file = new File([await fx2('rar-solid5.rar')], 'solid.rar'), rar = await readRar(file);
        let ok = 0;
        const files = rar.entries.filter((e) => !e.dir);
        for (const e of files) {
          const x = all.entries.find((f) => f.name === e.name);
          if (x && same(await bytes(await entryBlob(all.blob, x)), await bytes(await streamToBlob(await openRarEntry(file, rar, e))))) ok++;
        }
        check(files.length && files.every((e) => Math.abs(all.entries.find((f) => f.name === e.name)?.lastModified - e.mtime) < 2000), 'unrar op: the zip keeps the dates');
        check(all.name === 'solid.zip' && ok === files.length && ok > 0, `unrar op: a solid archive as a zip, ${ok}/${files.length} files match (${all.status})`);
      }
      if (op.id === 'unpdf' && manifest.unpdf.files) {
        const drop = async (n) => api.addFiles([{ path: n, file: new File([await fx2(`unpdf/${n}`)], n) }]);
        const until = async (fn) => { for (let i = 0; i < 50 && !fn(); i++) await sleep(100); return fn(); };
        const listed = () => root.querySelectorAll('tbody tr').length;
        await drop('plain.pdf');
        const jobs = offloadStats.jobs + offloadStats.local;
        check(await until(listed) && root.textContent.includes('PDF 1.7, 2 pages, 25 images, 1 can\'t be read')
          && root.textContent.includes('LZW, palette, 2-bit'), `unpdf op: lists the images (${root.textContent.slice(0, 200)})`);
        const row = [...root.querySelectorAll('tbody tr')].find((r) => r.textContent.startsWith('page-1-4.png'));
        row.querySelector('button').click();
        check(await until(() => [...root.querySelectorAll('img')].some((i) => i.naturalWidth === 32)) && offloadStats.jobs + offloadStats.local > jobs, 'unpdf op: shows one, made in a worker');
        await drop('user-aes-128.pdf');
        const pw = root.querySelector('input[type=password]');
        check(await until(() => root.textContent.includes('the PDF is encrypted')) && !pw.closest('p').hidden, 'unpdf op: asks for a password');
        pw.value = 'café';
        pw.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        check(await until(listed) && root.textContent.includes('Encrypted'), `unpdf op: opens with it (${root.textContent.slice(0, 120)})`);
        pw.value = '';
        await drop('empty.pdf');
        check(await until(() => root.textContent.includes('no images')) && root.querySelector('button.primary').disabled, 'unpdf op: a PDF with no images says so');
      }
      if (op.id === 'pdfpages') {
        const src = async (n, path = n) => ({ path, file: new File([await fx2(`pdfpages/${n}`)], path) });
        const until = async (fn) => { for (let i = 0; i < 50 && !fn(); i++) await sleep(100); return fn(); };
        const says = () => root.querySelector('.muted').textContent;
        const go = root.querySelector('button.primary');
        const [pagesBox, nameBox] = root.querySelectorAll('input:not([type])');
        const pw = root.querySelector('input[type=password]');
        const made = () => api.products.items.map((p) => p.name).join();
        await api.setFiles([await src('a.pdf')]);
        check(says() === "a.pdf: 5 pages; makes one PDF of them all; a signature doesn't carry over (a.pdf); attached files are left out (a.pdf)" && !go.disabled && !pw.offsetParent, `pdfpages op: one file (${says()})`);
        pagesBox.value = '5,1-2';
        pagesBox.dispatchEvent(new Event('input'));
        check(says().includes('makes one PDF of 3 pages') && api.getOptions().pages === '5,1-2', `pdfpages op: the pages field (${says()})`);
        const jobs = offloadStats.jobs;
        go.click();
        check(await until(() => made() === 'pages.pdf') && offloadStats.jobs > jobs && (await pdfInfo(api.products.items[0].blob)).pages === 3, `pdfpages op: made in a worker (${root.textContent.slice(0, 200)})`);
        api.setOptions({ pages: '', split: 2, rotate: '90', name: 'part' });
        check(pagesBox.value === '' && nameBox.value === 'part.pdf' && says().includes('makes 3 PDFs of 2 pages, the last of 1; turned 90°'), `pdfpages op: split (${says()})`);
        go.click();
        check(await until(() => made().split(',').length === 4) && ['part-1.pdf', 'part-2.pdf', 'part-3.pdf'].every((n) => made().includes(n)), `pdfpages op: a file each (${made()})`);
        api.setOptions({ pages: '7', split: undefined, rotate: '0' });
        check(go.disabled && says() === 'a.pdf: 5 pages; there is no page 7: the last is 5', `pdfpages op: a page that isn't there (${says()})`);
        // Two encrypted files, each with its own password.
        api.setOptions({ pages: '' });
        await api.setFiles([await src('c.pdf', 'x-10.pdf'), await src('b.pdf', 'x-9.pdf'), await src('a.pdf'), { path: 'notes.txt', file: new File(['hello'], 'notes.txt') }]);
        check(says() === 'x-9.pdf is encrypted: type its password' && go.disabled && !pw.closest('[hidden]'), `pdfpages op: asks for a password (${says()})`);
        const type = (v) => { pw.value = v; pw.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); };
        type('no');
        check(await until(() => says() === 'x-9.pdf is encrypted: wrong password'), `pdfpages op: a wrong one (${says()})`);
        type('b');
        check(await until(() => says() === 'x-10.pdf is encrypted: type its password') && pw.value === '', `pdfpages op: then for the next file (${says()})`);
        type('c');
        check(await until(() => says().startsWith('9 pages in 3 files: a.pdf 1-5, x-9.pdf 6-7, x-10.pdf 8-9; makes one PDF of them all')) && says().endsWith('left out, not PDFs: notes.txt') && pw.closest('[hidden]') && pw.value === '',
          `pdfpages op: both open, in name order (${says()})`);
        check(!JSON.stringify(api.getOptions()).includes('password'), "pdfpages op: the password isn't one of the options");
        await api.setFiles([{ path: 'bad.pdf', file: new File(['%PDF-1.4 nothing'], 'bad.pdf') }]);
        check(go.disabled && says().startsWith("can't read bad.pdf: the PDF is damaged"), `pdfpages op: a damaged file stops it (${says()})`);
        await api.setFiles([]);
      }
      if (op.id === 'uniso') {
        const name = manifest.isos.some((x) => x.file === 'boot-udf.iso') ? 'boot-udf.iso' : 'hand.iso';
        const file = new File([await fx2(name)], name);
        await api.addFiles([{ path: file.name, file }]);
        for (let i = 0; i < 50 && !root.querySelector('tbody tr'); i++) await sleep(100);
        const text = root.textContent;
        check(root.querySelectorAll('tbody tr').length >= 2 && (name === 'hand.iso'
          ? text.includes('volume "HAND"') && text.includes('interleaved (not read)')
          : text.includes('Rock Ridge names') && text.includes('bootable') && !text.includes('UDF')),
          `uniso op: lists an ISO and says what it is (${text.slice(0, 200)})`);
        const until = async (fn) => { for (let i = 0; i < 50 && !fn(); i++) await sleep(100); return fn(); };
        await api.addFiles([{ path: 'windows.iso', file: new File([await fx2('udf-stub.iso')], 'windows.iso') }]);
        check(await until(() => root.textContent.includes('volume "HAND UDF", UDF 1.02')) && root.querySelectorAll('tbody tr').length === 10
          && root.textContent.includes('link -> ../sub/nested.csv') && !root.textContent.includes('README.TXT'),
          `uniso op: lists the UDF files of an image with a stub ISO 9660 part (${root.textContent.slice(0, 200)})`);
      }
      if (op.id === 'un7z') {
        const file = new File([await fx2('hand.7z')], 'hand.7z');
        await api.addFiles([{ path: file.name, file }]);
        for (let i = 0; i < 50 && !root.querySelector('tbody tr'); i++) await sleep(100);
        check(root.querySelectorAll('tbody tr').length === 5 && root.textContent.includes('BCJ') && root.textContent.includes('solid'),
          `un7z op: lists a 7z (${root.querySelector('.muted, .status')?.textContent ?? ''})`);
        const all = await allAsZip(root, api, 'modes.7z', 'modes.7z');
        const modes = all.entries.map((e) => `${e.name} ${e.mode?.toString(8)}`).join(', ');
        check(modes === 'run.sh 755, own.txt 600, windows.txt 644, none.txt 644', `un7z op: All as a zip keeps permissions (${modes})`);
        api.products.clear();
        const p = new File([await fx2('brotli.7z')], 'p.7z');
        await api.addFiles([{ path: p.name, file: p }]);
        for (let i = 0; i < 50 && !root.textContent.includes('Brotli'); i++) await sleep(100);
        check(root.textContent.includes("Brotli method isn't supported yet: the files can be listed"), 'un7z op: says what it can\'t extract');
        const hard = manifest.sevenzips.find((x) => x.file === 'aes-list.7z');
        if (hard) {
          const field = root.querySelector('input[type=password]'), pwRow = field.closest('p');
          const until = async (fn) => { for (let i = 0; i < 50 && !fn(); i++) await sleep(100); return fn(); };
          const type = (s) => { field.value = s; field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' })); };
          const n = Object.keys(hard.files).length;
          await api.addFiles([{ path: 'l.7z', file: new File([await fx2('aes-list.7z')], 'l.7z') }]);
          check(await until(() => root.textContent.includes('l.7z: the list of files is encrypted: it needs the password')) && !pwRow.hidden, 'un7z op: an encrypted list asks for the password');
          type('nope');
          check(await until(() => root.textContent.includes('wrong password')) && !pwRow.hidden, 'un7z op: a wrong one');
          type(hard.password);
          check(await until(() => root.querySelectorAll('tbody tr').length === n) && root.textContent.includes(`${n - 1} encrypted, the list of files too`) && !pwRow.hidden,
            `un7z op: Enter opens it again (${root.querySelector('.status')?.textContent ?? ''})`);
          field.value = '';
          await api.addFiles([{ path: 'h.7z', file: new File([await fx2('aes-hand.7z')], 'h.7z') }]);
          await until(() => root.querySelectorAll('tbody tr').length === n);
          btnIn(root, 'view').click();
          check(await until(() => root.textContent.includes('hello.txt is encrypted: it needs the password')), 'un7z op: view asks for the password');
          type(hard.password);
          check(await until(() => root.querySelector('.viewer pre')?.textContent), 'un7z op: Enter shows the file');
          check(!JSON.stringify(api.getOptions()).includes('password'), "un7z op: the password isn't one of the options (they go in the URL)");
        }
      }
      if (op.id === 'unzlib') {
        const g = manifest.zlibs.find((x) => x.git && !x.file.startsWith('git-real'));
        await api.addFiles([{ path: g.file, file: new File([await fx2(g.file)], g.file) }]);
        for (let i = 0; i < 30 && !root.textContent.includes('git blob'); i++) await sleep(100);
        check(root.querySelector('input').value === `${g.file}.bin` && root.textContent.includes('a git blob object (11.7 KB)')
          && root.textContent.includes('level default'), `unzlib op: a git object (${root.querySelector('input').value})`);
        await api.addFiles([{ path: 'picture.zz', file: new File([await fx2('picture.zz')], 'picture.zz') }]);
        for (let i = 0; i < 30 && !root.textContent.includes('looks like PNG'); i++) await sleep(100);
        check(root.querySelector('input').value === 'picture.png' && !root.querySelector('button.primary').disabled, 'unzlib op: names the output from the content');
        await api.addFiles([{ path: 'x.zz', file: new File(['nope, not zlib'], 'x.zz') }]);
        for (let i = 0; i < 30 && !root.textContent.includes('not zlib'); i++) await sleep(100);
        check(root.textContent.includes('not zlib data') && root.querySelector('button.primary').disabled, 'unzlib op: rejects non-zlib');
      }
      if (op.id === 'zlib') {
        await api.addFiles([{ path: 'a.txt', file: new File(['hello '.repeat(100)], 'a.txt') }]);
        check(root.querySelector('input').value === 'a.txt.zz', 'zlib op: suggests a.txt.zz');
        const { row } = await make(root);
        const out = api.products?.items?.[0]?.blob;
        check(row.startsWith('a.txt.zz') && (!out || new TextDecoder().decode(await unz2(out)) === 'hello '.repeat(100)), `zlib op: makes the .zz (${row})`);
      }
      if (op.id === 'unbase64') {
        const file = new File([await fx2('pixel.txt')], 'pixel.txt');
        await api.addFiles([{ path: file.name, file }]);
        const name = root.querySelector('input').value;
        check(name === 'pixel.png' && root.textContent.includes('data: URL (image/png)') && root.textContent.includes('looks like PNG'),
          `unbase64 op: names the output from the content (${name})`);
        await api.addFiles([{ path: 'x.b64', file: new File(['<html>'], 'x.b64') }]);
        check(root.textContent.includes("unexpected '<'") && root.querySelector('button.primary').disabled, 'unbase64 op: rejects non-base64');
      }
      if (op.id === 'base64') {
        await api.addFiles([{ path: 'a.txt', file: new File(['hello'], 'a.txt') }]);
        check(root.querySelector('input').value === 'a.txt.b64' && !root.querySelector('button.primary').disabled, 'base64 op: suggests a.txt.b64');
        check((await make(root)).text.startsWith('aGVsbG8='), 'base64 op: makes the output, view shows it');
      }
      if (op.id === 'uuencode') {
        await api.addFiles([{ path: 'a.txt', file: new File(['Cat'], 'a.txt') }]);
        check(root.querySelector('input').value === 'a.txt.uu', 'uuencode op: suggests a.txt.uu');
        check((await make(root)).text.startsWith('begin 644 a.txt\n#0V%T\n`\nend'), 'uuencode op: makes the output, view shows it');
      }
      if (op.id === 'hex') {
        await api.addFiles([{ path: 'a.txt', file: new File(['Cat'], 'a.txt') }]);
        check(root.querySelector('input').value === 'a.txt.hex', 'hex op: suggests a.txt.hex');
        check((await make(root)).text.startsWith('00000000: 4361 74 '), 'hex op: makes the output, view shows it');
      }
      if (op.id === 'unhex') {
        await api.addFiles([{ path: 'random.bin.hex', file: new File([await fx2('random.xxd')], 'random.bin.hex') }]);
        const name = root.querySelector('input').value;
        check(name === 'random.bin' && root.textContent.includes('xxd dump') && !root.querySelector('button.primary').disabled,
          `unhex op: reads an xxd dump (${name})`);
        await api.addFiles([{ path: 'fw.hex', file: new File([await fx2('intel.hex')], 'fw.hex') }]);
        check(root.textContent.includes('Intel HEX') && root.querySelector('button.primary').disabled, 'unhex op: rejects Intel HEX');
      }
      if (op.id === 'uudecode') {
        await api.addFiles([{ path: 'mail.txt', file: new File([await fx2('mail.txt')], 'mail.txt') }]);
        check(root.querySelectorAll('tbody tr').length === 2 && root.textContent.includes('mail.txt: 2 files')
          && root.textContent.includes('decoded'), 'uudecode op: lists the files');
        await api.addFiles([{ path: 'x.uu', file: new File(['nope'], 'x.uu') }]);
        check(root.textContent.includes("no 'begin' line") && root.querySelector('button.primary').disabled, 'uudecode op: rejects non-uu');
      }
      if (op.id === 'unzip') {
        await api.addFiles([{ path: 'python.zip', file: new File([await fx2('python.zip')], 'python.zip') }]);
        check(root.querySelectorAll('tbody tr').length === manifest.sources.length && root.textContent.includes('python.zip: 7 files'),
          'unzip op: lists the files');
        // --names: the file opens again in the chosen page.
        const old = new File([await fx2('names-cp866.zip')], 'old.zip');
        const shows = (s) => root.textContent.includes(s);
        await api.addFiles([{ path: old.name, file: old }]);
        check(!shows('Привет') && /Old file names, read as (CP437|CP850|Windows-1252) \(a guess/.test(root.textContent), 'unzip op: a guessed code page is named');
        const { values } = parseArgs(op, tokenize('-O IBM866'));
        await api.setOptions(values);
        check(values.names === 'cp866' && shows('Привет/мир.txt') && shows('read as CP866') && !shows('a guess'), 'unzip op: -O cp866 reads the names again');
        await api.addFiles([{ path: 'python.zip', file: new File([await fx2('python.zip')], 'python.zip') }]);
        check(shows("The code page isn't used"), 'unzip op: says when no name needs the code page');
        await api.setOptions({ names: 'auto' });
        check(!shows('code page') && !shows('Old file names'), 'unzip op: back to guessing, a plain zip has no note');
        const pwRow = () => root.querySelector('input[type=password]')?.closest('p');
        check(pwRow()?.hidden === true, 'unzip op: no password field for a plain zip');
        {
          // A password from a Russian Windows: wrong until -O cp866 is given.
          await api.addFiles([{ path: 'ru.zip', file: new File([await fx2('hand-zc-cp1251.zip')], 'ru.zip') }]);
          const input = root.querySelector('input[type=password]');
          const view = async (want) => {
            input.value = 'Пароль';
            [...root.querySelectorAll('tbody button')].find((b) => b.textContent === 'view').click();
            for (let i = 0; i < 30 && !root.querySelector('.viewer')?.textContent.includes(want); i++) await sleep(100);
            return root.querySelector('.viewer')?.textContent.includes(want);
          };
          check(await view('pick its code page with -O'), 'unzip op: a Cyrillic password is wrong without the code page, and the error names -O');
          await api.setOptions({ names: 'cp866' });
          check(shows('The code page is only used for the password') && await view('file 0'), 'unzip op: -O cp866 opens it, though the program wrote CP1251');
          await api.setOptions({ names: 'auto' });
          input.value = '';
        }
        await api.addFiles([{ path: 'hand-zc.zip', file: new File([await fx2('hand-zc.zip')], 'hand-zc.zip') }]);
        const field = root.querySelector('input[type=password]');
        check(!pwRow().hidden && /encrypted \(ZipCrypto\)/.test(root.textContent), `unzip op: a password field for an encrypted zip (${root.querySelector('.status')?.textContent ?? ''})`);
        const viewBtn = () => [...[...root.querySelectorAll('tbody tr')].find((r) => r.textContent.startsWith('hello.txt')).querySelectorAll('button')]
          .find((b) => b.textContent === 'view');
        viewBtn().click();
        await sleep(300);
        check(root.querySelector('.viewer')?.textContent.includes('it needs the password'), 'unzip op: view without the password says so');
        field.value = 'secret';
        field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
        for (let i = 0; i < 30 && !root.querySelector('.viewer pre')?.textContent.startsWith('hello world'); i++) await sleep(100);
        check(root.querySelector('.viewer pre')?.textContent.startsWith('hello world'), 'unzip op: Enter in the password field retries the view');
        await api.addFiles([{ path: 'python.zip', file: new File([await fx2('python.zip')], 'python.zip') }]);
        check(pwRow().hidden, 'unzip op: the password field goes away for a plain zip');
        for (const [password, want] of [['', 'Some files are encrypted: type the password first'], ['nope', 'wrong password']]) {
          const no = await allAsZip(root, api, 'sealed.zip', 'hand-zc.zip', password);
          check(!no.name && no.status.includes(want), `unzip op: no zip of an encrypted one with the password '${password}' (${no.status})`);
        }
        const open = await allAsZip(root, api, 'sealed.zip', 'hand-zc.zip', 'secret');
        check(open.name === 'sealed-files.zip' && open.entries.length && !open.entries.some((e) => e.encrypted) && open.status.includes("It isn't encrypted"),
          `unzip op: an encrypted zip as a plain one (${open.status})`);
        field.value = '';
        await api.addFiles([{ path: 'python.zip', file: new File([await fx2('python.zip')], 'python.zip') }]);
        check(btnIn(root, 'Grid').closest('.actions').hidden === false && btnIn(root, 'List').getAttribute('aria-pressed') === 'true'
          && root.querySelector('.grid').hidden, 'contact sheet: a zip with one image of 7 opens as a list, Grid offered');
        if (manifest.images) {
          // The contact sheet (core/grid.js). On the page, with the site's CSS: IntersectionObserver only
          // sees what's laid out, and only a grid that scrolls has tiles out of view.
          const css = Object.assign(document.createElement('link'), { rel: 'stylesheet', href: '/public/style.css' });
          await new Promise((r) => { css.onload = css.onerror = r; document.head.append(css); });
          document.body.append(root);
          const tiles = () => [...root.querySelectorAll('.grid .tile')];
          const tile = (n) => tiles().find((t) => t.title.startsWith(`photos/${n}\n`));
          const made = () => tiles().filter((t) => t.querySelector('img')).length;
          const waitFor = async (f, ms = 10000) => { for (let i = 0; i < ms / 100 && !f(); i++) await sleep(100); return f(); };
          const box = root.querySelector('.grid');
          gridStats.maxInFlight = 0;
          await api.addFiles([{ path: 'sheet.zip', file: new File([await fx2('sheet.zip')], 'sheet.zip') }]);
          check(tiles().length === 153 && btnIn(root, 'Grid').getAttribute('aria-pressed') === 'true' && !box.hidden
            && root.querySelector('table').parentElement.hidden, `contact sheet: a zip of photos opens as a grid of its images (${tiles().length} tiles)`);
          await waitFor(() => made() >= 10 && gridStats.inFlight === 0);
          await sleep(300);
          const first = made();
          check(first >= 10 && first < 150 && gridStats.maxInFlight <= 3 && gridStats.maxInFlight > 0,
            `contact sheet: thumbnails only near the view, at most 3 at once (${first} made, ${gridStats.maxInFlight} at once)`);
          box.scrollTop = box.scrollHeight;
          await waitFor(() => tile('icon.qoi')?.querySelector('img') && tile('logo.svg')?.querySelector('img') && tile('broken.png')?.textContent.includes("can't show"));
          check(tile('icon.qoi')?.querySelector('img.tiny') && tile('logo.svg')?.querySelector('img') && tile('broken.png')?.textContent.includes("can't show")
            && made() > first, `contact sheet: scrolling makes more; QOI (ours) and SVG tiles; a broken image says so (${made()} made)`);
          tile('p003.jpg').click();
          await waitFor(() => root.querySelector('.viewer img')?.naturalWidth > 0);
          check(root.querySelector('.viewer strong')?.textContent === 'photos/p003.jpg' && root.querySelector('.viewer img')?.naturalWidth === 88
            && tile('p003.jpg').getAttribute('aria-current') === 'true', 'contact sheet: clicking a tile views it');
          tile('p003.jpg').focus();
          tile('p003.jpg').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
          const right = document.activeElement === tile('p004.png');
          tile('p004.png').dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
          check(right && document.activeElement === tile('p000.png') && tile('p000.png').tabIndex === 0 && tile('p004.png').tabIndex === -1,
            'contact sheet: arrow keys and Home move between tiles');
          btnIn(root, 'L').click();
          check(box.dataset.size === 'l' && loadPref('tile') === 'l' && tile('p000.png').textContent === 'p000.png', 'contact sheet: tile size kept');
          btnIn(root, 'M').click();
          btnIn(root, 'List').click();
          check(box.hidden && !root.querySelector('table').parentElement.hidden && root.querySelectorAll('tbody tr').length === 154,
            'contact sheet: List shows the table again');
          // A newer file wins over the thumbnails still coming for an older one.
          const older = api.addFiles([{ path: 'sheet.zip', file: new File([await fx2('sheet.zip')], 'sheet.zip') }]);
          await sleep(20);
          await api.addFiles([{ path: 'python.zip', file: new File([await fx2('python.zip')], 'python.zip') }]);
          await older;
          await sleep(500);
          check(tiles().length === 1 && root.textContent.includes('python.zip: 7 files'), `contact sheet: a newer file replaces the tiles (${tiles().length})`);
          root.remove();
          css.remove();
        }
        check(cutMiddle('IMG_20231224_183012.jpg', 17) === 'IMG_20…183012.jpg' && cutMiddle('a.png', 17) === 'a.png'
          && isImageName('x/Y.JPEG') && isImageName('a.svg') && isImageName('art.KRA') && isImageName('a.psd') && isImageName('big.psb') && !isImageName('a.svgz') && !isImageName('a.txt'), 'grid: cutMiddle, isImageName');
      }
      if (op.id === 'animate' && manifest.images) {
        const { readFrames, framePngs } = await import('../public/lib/frames.js');
        const says = () => root.querySelector('.muted').textContent;
        const go = root.querySelector('button.primary');
        const nameBox = root.querySelector('input:not([type])');
        const src = async (n, path = n) => ({ path, file: new File([await fx2(`img/${n}`)], path.split('/').pop()) });
        const create = async (upload) => {
          const old = new Set(api.products.items.map((p) => p.blob));
          const made = () => api.products.items.find((p) => !old.has(p.blob));
          go.click();
          for (let i = 0; i < 100 && !made(); i++) await sleep(100);
          if (!made()) { check(false, `animate op: nothing made for ${upload} (${root.textContent.slice(0, 200)})`); return null; }
          await post(`/upload/frames-out/${upload}`, made().blob);
          return { name: made().name, blob: made().blob, anim: await readFrames(made().blob) };
        };
        const told = (m) => m && `${m.name} ${m.blob.type} ${m.anim.label} ${m.anim.frames.length} loop ${m.anim.loop} delays ${m.anim.frames.map((f) => f.delay)}`;
        // The frames of an animation, unpacked and packed again. Names that sort wrongly as text, and given in the wrong order.
        const names = ['f-1.png', 'f-2.png', 'f-3.png', 'f-10.png', 'f-20.png'];
        const pngs = [];
        for await (const { index, blob } of framePngs(await readFrames(await fx2('img/frames.gif'))).all()) pngs.push({ path: names[index], file: new File([blob], names[index]) });
        const text = { path: 'notes.txt', file: new File(['hello'], 'notes.txt') };
        await api.setFiles([pngs[3], pngs[0], text, pngs[4], pngs[2], pngs[1]]);
        check(says() === '5 images in name order, f-1.png to f-20.png; 64 × 48; 0.5 s (100 ms each), loops forever; left out: notes.txt' && !go.disabled && nameBox.value === 'animation.gif',
          `animate op: what it will make (${says()} | ${nameBox.value})`);
        const g = await create('gif-animate.gif');
        check(told(g) === 'animation.gif image/gif GIF 5 loop 0 delays 100,100,100,100,100', `animate op: a GIF (${told(g)})`);
        const pick = root.querySelector('select');
        pick.value = 'webp';
        pick.dispatchEvent(new Event('change'));
        check(nameBox.value === 'animation.webp' && api.getOptions().to === 'webp' && api.getOptions().name === '', `animate op: the format select renames it (${nameBox.value})`);
        api.setOptions({ delay: 85, loop: 3, name: 'dance' });
        const w = await create('webp-animate.webp');
        check(told(w) === 'dance.webp image/webp WebP 5 loop 3 delays 85,85,85,85,85', `animate op: --delay, --loop and a name (${told(w)})`);
        api.setOptions({ to: 'gif' });
        check(says().includes('0.4 s (85 ms each), plays 3 times, delays rounded to 10 ms') && nameBox.value === 'dance.gif', `animate op: a GIF's delays are rounded (${says()})`);
        api.setOptions({ to: 'apng', loop: 0, delay: 40, width: '50%' });
        check(says().includes('; 32 × 24; ') && nameBox.value === 'dance.png', `animate op: -w (${says()})`);
        await create('apng-animate-small.png');
        // Different sizes, centred; other formats, an EXIF rotation, an animation's first frame; what can't be read is named.
        api.setOptions({ width: '', delay: 100, name: '', background: '' });
        const broken = { path: 'x/broken.png', file: new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, ...new Array(40).fill(0)])], 'broken.png') };
        const svg = { path: 'logo.svg', file: new File(['<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"/>'], 'logo.svg') };
        await api.setFiles([await src('opaque.png', 'x/1.png'), await src('rotated.jpg', 'x/2.jpg'), await src('alpha.qoi', 'x/3.qoi'), await src('frames.gif', 'x/4.gif'), broken, svg]);
        check(says().includes('4 images in name order, x/1.png to x/4.gif; 64 × 48 (the images differ in size: smaller ones are centred)') && says().includes('only the first frame of x/4.gif')
          && says().includes('left out: logo.svg (an SVG: convert it to PNG first), x/broken.png'), `animate op: images of different sizes (${says()})`);
        const m = await create('animate-mixed.png');
        check(m?.anim.frames.length === 4 && m.anim.width === 64 && m.anim.height === 48, `animate op: mixed images (${told(m)})`);
        api.setOptions({ background: '#ff0000' });
        await create('animate-mixed-red.png');
        await api.setFiles([pngs[0], text]);
        check(go.disabled && says() === 'needs two images or more, has 1; left out: notes.txt', `animate op: one image isn't enough (${says()})`);
        const slow = api.setFiles(pngs), fast = api.setFiles(pngs.slice(0, 2));
        await Promise.all([slow, fast]);
        check(says().startsWith('2 images'), `animate op: the latest list wins (${says()})`);
        await api.setFiles([]);
        check(go.disabled && says().startsWith('no files yet'), 'animate op: an empty list');
      }
      if (op.id === 'sheet' && manifest.images) {
        const { sheetPlan, previewPlan, drawSheet, GAP, LABEL } = await import('../public/lib/sheet.js');
        const says = () => root.querySelector('.muted').textContent;
        const go = root.querySelector('button.primary');
        const src = async (n, path = n) => ({ path, file: new File([await fx2(`img/${n}`)], path.split('/').pop()) });
        const create = async (upload, count = 1) => {
          const old = new Set(api.products.items.map((p) => p.blob));
          const made = () => api.products.items.filter((p) => !old.has(p.blob));
          go.click();
          for (let i = 0; i < 150 && (made().length < count || go.disabled); i++) await sleep(100);
          const got = made();
          if (got.length !== count) { check(false, `sheet op: ${got.length} made for ${upload} (${root.textContent.slice(0, 200)})`); return []; }
          await post(`/upload/img-out/${upload}`, got[0].blob);
          return Promise.all(got.map(async (p) => { const i = await imageInfo(p.blob); return `${p.name} ${i.format} ${i.width}x${i.height}`; }));
        };
        const five = Array(5).fill([64, 48]);
        const p5 = sheetPlan(five), one = sheetPlan([[100, 200], [100, 200]], { width: 50, columns: 2, labels: false }), mixed = sheetPlan([[400, 100], [100, 400]]);
        const big = sheetPlan(Array(5000).fill([4000, 3000]));
        check(GAP === 8 && LABEL === 18 && p5.columns === 3 && p5.tile.join() === '64,48' && p5.pages.length === 1 && p5.pages[0].width === 224 && p5.pages[0].height === 156
          && one.tile.join() === '50,100' && one.pages[0].width === 124 && one.pages[0].height === 116 && mixed.tile.join() === '160,160',
        `sheetPlan: tiles take the images' shape (${p5.text} | ${one.text} | ${mixed.text})`);
        check(big.pages.length > 1 && big.pages.every((p, i) => p.from === (i ? big.pages[i - 1].to : 0) && p.width * p.height <= 64e6 && p.height <= 16383) && big.pages.at(-1).to === 5000
          && sheetPlan(five, { width: 4096, columns: 5 }).error?.includes('too wide'), `sheetPlan: a big one is split, a too wide one refused (${big.text})`);
        const badPlan = sheetPlan([[64, 48], [64, 48]], { labels: false });
        const bad = await createImageBitmap(await drawSheet({ files: [new Blob(['not an image']), await fx2('img/opaque.png')], labels: ['a', 'b'] }, { plan: badPlan, page: 0 }));
        const bctx = new OffscreenCanvas(bad.width, bad.height).getContext('2d');
        bctx.drawImage(bad, 0, 0);
        const at = (x, y) => [...bctx.getImageData(x, y, 1, 1).data].slice(0, 3).join();
        check(at(8, 8) === '0,0,0' && at(71, 55) === '0,0,0' && at(12, 12) === '255,255,255' && at(80 + 60, 8 + 4) !== '255,255,255',
          `drawSheet: a box for an image that can't be decoded, the rest drawn (${at(8, 8)} | ${at(12, 12)} | ${at(140, 12)})`);
        const few = previewPlan(big), wide = previewPlan(sheetPlan(Array(300).fill([4000, 3000]), { columns: 50 })), all = previewPlan(p5);
        check(few.total === 5000 && few.pages.length === 1 && few.pages[0].to <= 100 && few.pages[0].to % few.columns === 0 && few.pages[0].height * few.scale <= 4000
          && wide.scale < 0.2 && wide.pages[0].to === 100 && all.scale === 1 && JSON.stringify(all.pages) === JSON.stringify(p5.pages),
        `previewPlan: the first rows, smaller when wide; a small sheet whole (${few.pages[0].to} of ${few.total}, ${wide.scale})`);
        // Images: 2 before 10, one that breaks half way, a text file.
        const cut = { path: 'p/7.png', file: new File([(await fx2('img/opaque.png')).slice(0, 60)], '7.png') };
        await api.setFiles([await src('alpha.qoi', 'p/10.qoi'), await src('opaque.png', 'p/1.png'), cut, await src('rotated.jpg', 'p/2.jpg'), { path: 'notes.txt', file: new File(['x'], 'notes.txt') }]);
        check(says() === '4 images in name order, p/1.png to p/10.qoi; 3 across, tiles of 64 × 64; 224 × 188 in all; left out: notes.txt' && !go.disabled, `sheet op: what it will make (${says()})`);
        api.setOptions({ columns: 2 });
        check((await create('sheet-labels.png')).join() === 'sheet.png png 152x188', `sheet op: a PNG (${root.querySelector('.products').textContent})`);
        const box = root.querySelector('input[type=checkbox]');
        box.checked = false;
        box.dispatchEvent(new Event('change'));
        check(api.getOptions().labels === false && says().includes('152 × 152 in all'), `sheet op: the labels box (${says()})`);
        api.setOptions({ background: '#102030', name: 'proof' });
        check((await create('sheet-plain.png')).join() === 'proof.png png 152x152', 'sheet op: -b, --no-labels and a name');
        api.setOptions({ to: 'jpeg', labels: true, columns: null, background: '', name: '' });
        check(box.checked && (await create('sheet.jpg')).join() === 'sheet.jpg jpg 224x188', 'sheet op: a JPEG');
        // The preview: drawn only on the page, as the sheet will be, and again on a change.
        const pane = root.querySelector('.pack-preview'), shot = pane.querySelector('img');
        const drawn = async (old) => {
          for (let i = 0; i < 100 && (!shot.src || shot.src === old || !shot.complete); i++) await sleep(100);
          return `${shot.naturalWidth}x${shot.naturalHeight}`;
        };
        const pixels = async (src) => {
          const b = await createImageBitmap(src);
          const c = new OffscreenCanvas(b.width, b.height).getContext('2d');
          c.drawImage(b, 0, 0);
          return c.getImageData(0, 0, b.width, b.height).data;
        };
        check(!shot.src, 'sheet op: no preview while the panel is off the page');
        const spot = root.parentNode;
        document.body.prepend(root);
        root.scrollIntoView();
        api.setOptions({ to: 'png' });
        const first = await drawn();
        const count = api.products.items.length;
        await create('sheet-preview.png');
        const want = await pixels(api.products.items.find((p) => p.name === 'sheet.png').blob), got = await pixels(shot);
        const off = want.reduce((n, v, i) => n + (Math.abs(v - got[i]) > 2), 0);
        check(first === '224x188' && want.length === got.length && off === 0 && pane.textContent === 'preview' && count > 0,
          `sheet op: the preview is the sheet (${first}, ${off} values differ, ${pane.textContent})`);
        const old = shot.src;
        api.setOptions({ columns: 1, labels: false });
        check(await drawn(old) === '80x296', `sheet op: an option changes the preview (${shot.naturalWidth}x${shot.naturalHeight})`);
        const before = shot.src;
        await api.setFiles([await src('frames.gif')]);
        check(await drawn(before) === '80x288', `sheet op: a preview of frames (${shot.naturalWidth}x${shot.naturalHeight})`);
        await api.setFiles([await src('opaque.png')]);
        check(pane.hidden && !shot.src, 'sheet op: no preview when there is nothing to make');
        if (spot) spot.append(root); else root.remove();
        // One file with several pictures in it: a tile each.
        api.setOptions({ to: 'png', labels: false, columns: 5 });
        await api.setFiles([await src('frames.gif')]);
        check(says().startsWith('the 5 frames of frames.gif; 5 across, tiles of 64 × 48'), `sheet op: an animation's frames (${says()})`);
        await create('sheet-frames.png');
        const others = [];
        for (const n of ['pages.tiff', 'mixed.ico', 'stack.ora', 'layers.psd']) {
          await api.setFiles([await src(n)]);
          others.push(says().split(';')[0]);
          check((await create(`sheet-${n}.png`)).length === 1, `sheet op: ${n} (${says()})`);
        }
        check(/^the \d+ pages of pages\.tiff,the \d+ images of mixed\.ico,the merged image and 4 layers of stack\.ora,the merged image and 4 layers of layers\.psd$/.test(others.join()), `sheet op: pages, icons and layers (${others})`);
        // Too big for one image: numbered sheets.
        api.setOptions({ width: 2048, columns: 1 });
        await api.setFiles(await Promise.all(Array.from({ length: 12 }, (_, i) => src('opaque.png', `${i}.png`))));
        const parts = await create('sheet-part.png', 2);
        check(says().includes('2 sheets') && parts.join() === 'sheet-1.png png 2064x15448,sheet-2.png png 2064x3096', `sheet op: split into numbered sheets (${parts} | ${says()})`);
        await api.setFiles([await src('opaque.png')]);
        check(go.disabled && says().startsWith('needs two images or more'), `sheet op: a single still isn't enough (${says()})`);
      }
      if (op.id === 'pdf' && manifest.images) {
        const { PAPERS, imagePages, jpegParts, pdfPlan, writePdf } = await import('../public/lib/pdf.js');
        const { listImages } = await import('../public/lib/image.js');
        const says = () => root.querySelector('.muted').textContent;
        const go = root.querySelector('button.primary');
        const nameBox = root.querySelector('input:not([type])');
        const src = async (n) => ({ path: n, file: new File([await fx2(`img/${n}`)], n.split('/').pop()) });
        const create = async (upload) => {
          const old = new Set(api.products.items.map((p) => p.blob));
          const made = () => api.products.items.find((p) => !old.has(p.blob));
          go.click();
          for (let i = 0; i < 150 && !made(); i++) await sleep(100);
          if (!made()) { check(false, `pdf op: nothing made for ${upload} (${root.textContent.slice(0, 200)})`); return ''; }
          await post(`/upload/img-out/${upload}`, made().blob);
          return `${made().name} ${made().blob.type}`;
        };
        check(PAPERS.map((p) => p[0]).join() === op.options.find((o) => o.name === 'paper').values.map((v) => v[0]).join()
          && PAPERS.map((p) => p[1]).join() === op.options.find((o) => o.name === 'paper').values.map((v) => v[1]).join(), 'pdf: the page sizes in the registry are the ones it has');
        const size = (p) => `${Math.round(p.width)}x${Math.round(p.height)} ${p.box.map(Math.round)}`;
        const wide = { width: 960, height: 480, dpi: null }, huge = { width: 30000, height: 300, dpi: null };
        check(size(pdfPlan([wide]).pages[0]) === '720x360 0,0,720,360' && size(pdfPlan([{ ...wide, dpi: [192, 96] }]).pages[0]) === '360x360 0,0,360,360'
          && size(pdfPlan([wide], { paper: 'letter' }).pages[0]) === '792x612 0,108,792,396' && size(pdfPlan([huge]).pages[0]) === '14400x144 0,0,14400,144'
          && pdfPlan([wide], { paper: 'a5', margin: 70 }).error?.includes('no room on A5'), 'pdfPlan: size from the dots an inch, paper turned, the largest page, too wide a margin');
        const head = jpegParts(new Uint8Array(await (await fx2('img/pdf/3-dense.jpg')).arrayBuffer()));
        check(head.dpi.join() === '192,192' && head.width === 64 && head.channels === 3, `jpegParts: a header (${head.dpi})`);

        // Every EXIF orientation; no metadata.
        await api.setFiles(await Promise.all([8, 7, 6, 5, 4, 3, 2, 1].map((n) => src(`pdf/turned-${n}.jpg`))));
        check(says() === '8 pages: 8 images in name order, pdf/turned-1.jpg to pdf/turned-8.jpg; each page the size of its image; JPEG as it is, metadata dropped', `pdf op: what it will make (${says()})`);
        check(await create('pdf-turned.pdf') === 'images.pdf application/pdf', 'pdf op: JPEGs');
        const kinds = ['1-grey.jpg', '2-cmyk.jpg', '3-dense.jpg', '4-dense.png', '5-grey.png', '6-bits.png', '7-alpha.png'];
        api.setOptions({ name: 'scans.PDF' });
        await api.setFiles([...await Promise.all(kinds.map((n) => src(`pdf/${n}`))), { ...await src('pages.tiff'), path: 'pdf/8.tiff' }, await src('logo.svg').catch(() => null), { path: 'notes.txt', file: new File(['x'], 'notes.txt') }].filter(Boolean));
        check(says().startsWith('10 pages: 8 images') && says().includes('lossless, JPEGs as they are') && says().includes("2 TIFF pages left out (thumbnails, or can't be read)") && says().includes('notes.txt'), `pdf op: a TIFF's pages (${says()})`);
        check(await create('pdf-kinds.pdf') === 'scans.pdf application/pdf', `pdf op: each kind of image (${nameBox.value})`);
        await api.setFiles([await src('pdf/fax.tif')]);
        check(says() === '1 page: pdf/fax.tif; 25 × 25 mm; lossless' && !go.disabled, `pdf op: one image is enough (${says()})`);
        await create('pdf-fax.pdf');
        await api.setFiles([await src('pdf/noise.png')]);
        await create('pdf-noise.pdf');
        api.setOptions({ quality: 40 });
        check(says().endsWith("JPEG quality 40 where that's smaller"), `pdf op: -q (${says()})`);
        await create('pdf-small.pdf');
        // On paper.
        const pick = root.querySelector('select');
        pick.value = 'a4';
        pick.dispatchEvent(new Event('change'));
        api.setOptions({ margin: 10, quality: null });
        const solid = async (w, h, name) => {
          const c = new OffscreenCanvas(w, h);
          const ctx = c.getContext('2d');
          ctx.fillStyle = '#204060';
          ctx.fillRect(0, 0, w, h);
          return { path: name, file: new File([await c.convertToBlob()], name) };
        };
        await api.setFiles([await solid(230, 180, 'a.png'), await solid(100, 180, 'b.png')]);
        check(says().includes('; A4, turned for wide images, 10 mm margin; ') && api.getOptions().paper === 'a4', `pdf op: A4 (${says()})`);
        await create('pdf-a4.pdf');
        api.setOptions({ margin: 150 });
        check(go.disabled && says() === 'a margin of 150 mm leaves no room on A4 (-m)', `pdf op: too wide a margin (${says()})`);
        api.setOptions({ margin: 0, paper: 'fit' });
        await api.setFiles([{ path: 'notes.txt', file: new File(['x'], 'notes.txt') }]);
        check(go.disabled && says() === 'needs an image or more, has none; left out: notes.txt', `pdf op: no images (${says()})`);
        // One that can't be decoded stops it, by name: a page that went missing quietly would be worse.
        const { items } = await listImages([{ path: 'x/bad.png', file: new File([(await fx2('img/opaque.png')).slice(0, 40)], 'bad.png') }]);
        const { pages } = await imagePages(items);
        const why = await writePdf(pages, { plan: pdfPlan(pages) }).then(() => '', (e) => e.message);
        check(why.startsWith("x/bad.png: can't decode this image"), `writePdf: names the image it can't decode (${why})`);
      }
      if (op.id === 'crop' && manifest.images) {
        const { parseRatio, parseArea, areaText, fitRatio, moveBox, resizeBox } = await import('../public/lib/crop.js');
        const fails = (fn) => { try { fn(); return ''; } catch (e) { return e.message; } };
        check(parseRatio('16:9') === 16 / 9 && parseRatio('16/9') === 16 / 9 && parseRatio('4x3') === 4 / 3 && parseRatio('1.5') === 1.5 && parseRatio('') === null && parseRatio('free') === null
          && ['0:1', '1:0', 'wide', '16:', '-1:1'].every((t) => fails(() => parseRatio(t)).includes('a ratio like 16:9')), 'parseRatio: 16:9, 16/9, 4x3, 1.5, free; not 0:1');
        const area = (t) => areaText(parseArea(t, 100, 50));
        check(area('20x10+5+6') === '20x10+5+6' && area('20×10') === '20x10+40+20' && area('80x80+50+0') === '50x50+50+0' && fails(() => area('5x5+100+0')).includes('outside the image (100 × 50)')
          && ['0x5', '5', '5x5+1', 'a'].every((t) => fails(() => area(t)).includes('like 800x600+10+20')), 'parseArea: a place, the middle, cut off at the edge, refused outside');
        const fit = (t, r) => areaText(fitRatio(parseArea(t, 100, 50), r));
        check(fit('100x50+0+0', 1) === '50x50+25+0' && fit('100x50+0+0', 4) === '100x25+0+12' && fit('33x19+1+1', 16 / 9) === '33x19+1+1', `fitRatio: the largest inside (${fit('33x19+1+1', 16 / 9)})`);
        const im = { width: 100, height: 50 };
        const b0 = { x: 20, y: 10, width: 40, height: 20 };
        const rs = (sides, dx, dy, ratio) => areaText(resizeBox(b0, sides, dx, dy, { ...im, ratio }));
        check(areaText(moveBox(b0, -50, 100, im)) === '40x20+0+30' && rs('nw', -5, -5) === '45x25+15+5' && rs('e', 999, 9) === '80x20+20+10' && rs('w', 999, 0) === '1x20+59+10',
          `moveBox, resizeBox: inside the image, never empty (${rs('w', 999, 0)})`);
        check(rs('se', 20, 0, 2) === '50x25+20+10' && rs('nw', -99, -99, 2) === '60x30+0+0' && rs('se', 99, 99, 2) === '80x40+20+10' && rs('e', 20, 0, 2) === '60x30+20+5' && rs('n', 0, -5, 2) === '50x25+15+5',
          `resizeBox: keeps the shape (${[rs('se', 20, 0, 2), rs('nw', -99, -99, 2), rs('se', 99, 99, 2), rs('e', 20, 0, 2), rs('n', 0, -5, 2)]})`);
        let odd = '';
        for (let i = 0; i < 4000; i++) { // any drag, any shape: whole pixels, in the image, the right shape
          const size = { width: 1 + (i * 7) % 97, height: 1 + (i * 13) % 89 };
          const ratio = [null, 1, 16 / 9, 9 / 16, 3][i % 5];
          const from = fitRatio({ x: 0, y: 0, ...size }, ratio);
          const b = resizeBox(from, ['n', 's', 'w', 'e', 'nw', 'ne', 'sw', 'se'][(i >> 2) % 8], (i * 31) % 160 - 80, (i * 17) % 160 - 80, { ...size, ratio });
          const inside = Object.values(b).every(Number.isInteger) && b.x >= 0 && b.y >= 0 && b.width > 0 && b.height > 0 && b.x + b.width <= size.width && b.y + b.height <= size.height;
          if (!inside || (ratio && Math.abs(b.width - b.height * ratio) > Math.max(1, ratio))) odd ||= `${JSON.stringify(size)} ${ratio} ${areaText(b)}`;
        }
        check(!odd, `resizeBox: 4000 drags stay inside and in shape (${odd || 'all'})`);

        const css = Object.assign(document.createElement('link'), { rel: 'stylesheet', href: '/public/style.css' });
        await new Promise((res) => { css.onload = res; document.head.append(css); });
        document.body.append(root);
        const text = () => root.querySelector('.muted').textContent;
        const go = root.querySelector('button.primary');
        const box = root.querySelector('.crop-box');
        const stage = root.querySelector('.crop');
        const field = [...root.querySelectorAll('label')].find((l) => l.textContent.startsWith('Area')).querySelector('input');
        const nameBox = [...root.querySelectorAll('label')].find((l) => l.textContent.startsWith('Name')).querySelector('input');
        const add = async (n) => api.addFiles([{ path: n, file: new File([await fx2(`img/${n}`)], n) }]);
        const set = async (v) => { api.setOptions(v); for (let i = 0; i < 100 && go.disabled; i++) await sleep(20); };
        const create = async (upload) => {
          const old = new Set(api.products.items.map((p) => p.blob));
          const made = () => api.products.items.find((p) => !old.has(p.blob));
          go.click();
          for (let i = 0; i < 100 && (!made() || go.disabled); i++) await sleep(50);
          if (!made()) { check(false, `crop op: nothing made for ${upload} (${root.textContent.slice(0, 200)})`); return ''; }
          await post(`/upload/img-out/${upload}`, made().blob);
          const i = await imageInfo(made().blob);
          return `${made().name} ${made().blob.type} ${i.format} ${i.width}x${i.height}`;
        };
        await add('opaque.png');
        const shown = stage.getBoundingClientRect();
        check(text() === 'PNG, 64 × 48. As PNG: lossless.' && field.value === '64x48+0+0' && nameBox.value === 'opaque-crop.png' && !go.disabled && api.getOptions().area === ''
          && Math.abs(shown.width / shown.height - 64 / 48) < 0.02 && root.textContent.includes('the whole image: drag'), `crop op: starts with the whole image (${text()} | ${field.value} | ${shown.width} x ${shown.height})`);
        // Synthetic pointers can't be captured, so that part is stubbed.
        box.setPointerCapture = () => {};
        const drag = (target, dx, dy) => {
          const k = stage.getBoundingClientRect().width / 64;
          const ev = (type, x, y) => target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 7, clientX: 100 + x * k, clientY: 100 + y * k }));
          ev('pointerdown', 0, 0); ev('pointermove', dx / 2, dy / 2); ev('pointermove', dx, dy); ev('lostpointercapture', dx, dy); ev('pointermove', 0, 0);
        };
        drag(root.querySelector('.crop-nw'), 10, 6);
        const d1 = field.value;
        drag(root.querySelector('.crop-e'), -14, 30);
        const d2 = field.value;
        drag(box, 5, 100);
        const d3 = field.value;
        const r = box.getBoundingClientRect(), s = stage.getBoundingClientRect(), k = s.width / 64;
        check(d1 === '54x42+10+6' && d2 === '40x42+10+6' && d3 === '40x42+15+6' && Math.abs(r.left - s.left - 15 * k) < 1 && Math.abs(r.width - 40 * k) < 1 && Math.abs(r.top - s.top - 6 * k) < 1,
          `crop op: dragging a corner, a side and the box (${d1}, ${d2}, ${d3})`);
        const key = (k2, shiftKey = false) => box.dispatchEvent(new KeyboardEvent('keydown', { key: k2, shiftKey, bubbles: true, cancelable: true }));
        key('ArrowLeft'); key('ArrowUp'); key('ArrowUp'); key('ArrowRight', true); key('ArrowUp', true);
        check(field.value === '41x41+14+4' && api.getOptions().area === '41x41+14+4', `crop op: arrow keys move, with Shift resize (${field.value})`);
        const c1 = await create('crop-opaque.png');
        check(c1 === 'opaque-crop.png image/png png 41x41', `crop op: a PNG stays one (${c1})`);
        field.value = 'nonsense';
        field.dispatchEvent(new Event('change'));
        check(field.value === '41x41+14+4' && root.textContent.includes("not 'nonsense'"), `crop op: a wrong area is refused (${field.value})`);
        field.value = '30x20+30+20';
        field.dispatchEvent(new Event('change'));
        const sel = root.querySelector('select');
        sel.value = 'bmp';
        sel.dispatchEvent(new Event('change'));
        for (let i = 0; i < 100 && go.disabled; i++) await sleep(20);
        const c2 = await create('crop-opaque.bmp');
        check(c2 === 'opaque-crop.bmp image/bmp bmp 30x20' && api.getOptions().to === 'bmp', `crop op: another format keeps the box (${c2})`);
        await set({ to: 'same', ratio: '1:1' });
        const q1 = field.value;
        await set({ area: '', ratio: '16:9' });
        const q2 = field.value;
        drag(root.querySelector('.crop-se'), -32, 0);
        const q3 = field.value;
        check(q1 === '20x20+35+20' && q2 === '64x36+0+6' && q3 === '48x27+0+6', `crop op: a shape (${q1}, ${q2}, dragged ${q3})`);
        await set({ area: '20x20+1+2', ratio: 'free' }); // typed while a box is on show
        check(field.value === '20x20+1+2', `crop op: a typed area beats the box on show (${field.value})`);
        await add('photo.webp');
        const pj = await imageInfo(await fx2('img/photo.webp'));
        check(nameBox.value === 'photo-crop.webp' && text().includes('lossy, quality 90')
          && field.value === (pj.width === 64 && pj.height === 48 ? '20x20+1+2' : `${pj.width}x${pj.height}+0+0`), `crop op: the box stays only for an image of the same size (${pj.width} × ${pj.height}: ${field.value})`);
        // As it's seen: a photo stored on its side, and formats the browser can't show.
        await add('rotated.jpg');
        await set({ area: '10x30+5+8' });
        const c3 = await create('crop-rotated.jpg');
        check(c3 === 'rotated-crop.jpg image/jpeg jpg 10x30' && text().includes('turned upright'), `crop op: a turned photo, as seen (${c3})`);
        await add('alpha.qoi');
        await set({ area: '20x10+13+7' });
        const c4 = await create('crop-alpha.qoi');
        check(c4 === 'alpha-crop.qoi image/qoi qoi 20x10' && root.querySelector('.crop img').src.startsWith('blob:'), `crop op: a QOI (${c4})`);
        await set({ to: 'jpeg', background: '#ff0000' });
        check((await create('crop-alpha.jpg')) === 'alpha-crop.jpg image/jpeg jpg 20x10', 'crop op: -t jpeg -b red');
        await set({ to: 'same', background: '' });
        // Every frame of an animation.
        for (const [n, out] of [['frames.gif', 'image/gif gif'], ['frames.png', 'image/apng png'], ['frames.webp', 'image/webp webp']]) {
          await add(n);
          await set({ area: '31x21+9+11' });
          const c = await create(`crop-${n}`);
          check(c === `${n.replace('.', '-crop.')} ${out} 31x21` && text().includes('5 frames kept') && !text().includes('-f '), `crop op: every frame of ${n} (${c} | ${text()})`);
        }
        await set({ to: 'png' });
        check(text().includes('only the first frame is kept') && !text().includes('-f '), `crop op: one frame as a PNG (${text()})`);
        await set({ to: 'same' });
        await add('stack.ora');
        check(nameBox.value === 'stack-crop.png' && text().includes('As PNG') && !text().includes('-f '), `crop op: a layered file becomes a PNG (${text()})`);
        const status = () => root.querySelector('[role=status]').textContent;
        await api.addFiles([{ path: 'a.svg', file: new File(['<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"/>'], 'a.svg') }]);
        check(status() === 'a.svg: an SVG: convert it to PNG first' && go.disabled && stage.parentElement.hidden, `crop op: not an SVG (${status()})`);
        await add('opaque.png');
        api.setOptions({ ratio: 'wide' });
        for (let i = 0; i < 100 && !status().includes('ratio'); i++) await sleep(20);
        check(status().includes("a ratio like 16:9 or 1:1, or free, not 'wide'") && go.disabled, `crop op: a wrong shape (${status()})`);
        await set({ ratio: '', area: '' });
        const [f1, f2] = await Promise.all(['rotated.jpg', 'opaque.png'].map(async (n) => ({ path: n, file: new File([await fx2(`img/${n}`)], n) })));
        await Promise.all([api.addFiles([f1]), api.addFiles([f2])]);
        check(field.value === '64x48+0+0' && status().startsWith('opaque.png'), `crop op: the latest file wins (${field.value})`);
        const { convertImage: conv } = await import('../public/lib/image.js');
        const past = await conv(await fx2('img/opaque.png'), { crop: { x: 60, y: 0, width: 5, height: 5 } }).catch((e) => e.message);
        check(past === 'the area goes past the image (64 × 48)', `convertImage: a crop past the image is refused (${past})`);
        root.remove();
        css.remove();
      }
      if (op.id === 'frames' && manifest.images) {
        document.body.append(root);
        const rows = () => [...root.querySelectorAll('tbody tr')].map((r) => [...r.children].map((c) => c.textContent));
        const status = () => root.querySelector('[role=status]')?.textContent ?? '';
        const tiles = () => [...root.querySelectorAll('.grid .tile')];
        await api.addFiles([{ path: 'frames.gif', file: new File([await fx2('img/frames.gif')], 'frames.gif') }]);
        const r1 = rows();
        check(r1.length === 5 && r1[0][0] === 'frame-01.png' && r1[0][1] === '64 × 48' && r1[1][1].includes(' at ') && r1[2][2] === '0 ms'
          && root.querySelector('thead').textContent.startsWith('PathStoredDelay')
          && status().startsWith('frames.gif: GIF, 5 frames · 64 × 48 · 0.4 s · loops forever. Browsers play a delay of 0 or 10 ms as 100 ms'),
          `frames op: lists the frames with their delays (${status()} | ${r1.map((r) => r.slice(0, 3).join(' ')).join(' | ')})`);
        for (let i = 0; i < 100 && !(tiles().length && tiles().every((t) => t.querySelector('img'))); i++) await sleep(100);
        check(tiles().length === 5 && tiles().every((t) => t.querySelector('img')) && tiles()[1].textContent === '02 · 50 ms'
          && btnIn(root, 'Grid').getAttribute('aria-pressed') === 'true', `frames op: a contact sheet of the frames, labelled (${tiles().map((t) => t.textContent).join(', ')})`);
        tiles()[3].click();
        for (let i = 0; i < 50 && !(root.querySelector('.viewer img')?.naturalWidth > 0); i++) await sleep(100);
        check(root.querySelector('.viewer strong')?.textContent === 'frame-04.png' && root.querySelector('.viewer img')?.naturalWidth === 64
          && /PNG, 64 × 48/.test(root.querySelector('.viewer')?.textContent), 'frames op: a frame opens in the viewer');
        const all = await allAsZip(root, api, 'frames.gif', 'img/frames.gif');
        check(all.name === 'frames.zip' && all.entries.map((e) => e.name).join() === r1.map((r) => r[0]).join() && all.entries.every((e) => e.size > 0),
          `frames op: the frames as a zip (${all.status})`);
        await api.setOptions({ raw: true });
        const r2 = rows();
        check(api.getOptions().raw === true && r2.length === 5 && status().includes('As stored, not combined') && r2[1][1] === r1[1][1],
          `frames op: --raw lists the frames as stored (${status()})`);
        await api.setOptions({ raw: false });
        await api.addFiles([{ path: 'opaque.png', file: new File([await fx2('img/opaque.png')], 'opaque.png') }]);
        check(rows().length === 1 && status().startsWith('opaque.png: PNG, 1 frame · 64 × 48. A still PNG'), `frames op: a still image is one frame (${status()})`);
        // TIFF pages: each its own size; the one it can't decode is listed with the reason, not viewed or extracted.
        await api.addFiles([{ path: 'pages.tiff', file: new File([await fx2('img/pages.tiff')], 'pages.tiff') }]);
        const rp = rows();
        check(rp.length === 5 && rp[0].slice(0, 4).join('|') === 'page-01.png|40 × 30|LZW, RGB, 8-bit|' && rp[3][3] === 'thumbnail, small'
          && rp[4][3] === "can't decode it: JPEG 2000 isn't read" && rp[4][4] === "can't read" && root.querySelector('thead').textContent.startsWith('PathSizeStoredNote')
          && status() === "pages.tiff: TIFF, 5 pages · up to 40 × 30 · 1 can't be read (not extracted)",
          `frames op: a TIFF's pages (${status()} | ${rp.map((r) => r.join(' ')).join(' | ')})`);
        for (let i = 0; i < 100 && !(tiles().length && tiles().every((t) => t.querySelector('img'))); i++) await sleep(100);
        check(tiles().length === 4 && tiles()[1].textContent === '02 · 20 × 50', `frames op: a contact sheet of the pages it can read (${tiles().map((t) => t.textContent).join(', ')})`);
        await api.addFiles([{ path: 'mixed.ico', file: new File([await fx2('img/mixed.ico')], 'mixed.ico') }]);
        check(rows().map((r) => r[0]).join() === '32x32-32bit.png,32x32-32bit (2).png,32x32-8bit.png,16x16.png'
          && status() === 'mixed.ico: ICO, 4 images · 16 to 32 px', `frames op: an ICO's images, named by size (${status()} | ${rows().map((r) => r[0]).join()})`);
        await api.addFiles([{ path: 'icon.icns', file: new File([await fx2('img/icon.icns')], 'icon.icns') }]);
        check(rows().map((r) => r[0]).join() === '32x32-1bit.png,32x32-8bit.png,48x48.png,16x16-32bit.png,128x128.png,16x16-32bit (2).png,16x16@2x.png,64x64.png,256x256.png'
          && status() === "icon.icns: ICNS, 9 images · 16 to 256 px · 1 can't be read (not extracted)", `frames op: an .icns file's images, named as Apple does (${status()} | ${rows().map((r) => r[0]).join()})`);
        await api.addFiles([{ path: 'raw.cr3', file: new File([await fx2('img/raw.cr3')], 'raw.cr3') }]);
        check(rows().map((r) => r[0]).join() === 'page-01.png,page-02.png,page-03.png,page-04.png'
          && status() === "raw.cr3: Canon raw (CR3), 4 pages · up to 50 × 70 · 1 can't be read (not extracted)", `frames op: a .cr3's previews (${status()} | ${rows().map((r) => r[0]).join()})`);
        await api.addFiles([{ path: 'cube.dds', file: new File([await fx2('img/cube.dds')], 'cube.dds') }]);
        check(rows().map((r) => r[0]).join() === 'px.png,nx.png,py.png,ny.png,pz.png,nz.png'
          && status() === "cube.dds: DDS, cube map · 6 images · 16 × 16. Its smaller copies (1 mip level) aren't listed", `frames op: a DDS cube map's faces (${status()} | ${rows().map((r) => r[0]).join()})`);
        // OpenRaster layers: the merged image first, groups as folders, the one with no file listed with the reason.
        await api.addFiles([{ path: 'stack.ora', file: new File([await fx2('img/stack.ora')], 'stack.ora') }]);
        const ro = rows();
        const want = ['merged.png|48 × 32|||all layers combined', 'Base.png|48 × 32|100%|normal|', "Lost.png|0 × 0|100%|normal|its file data/lost.png isn't in the zip|can't read",
          'Sky & Sea/Wave.png|10 × 10 at 30,2|100%|normal|hidden', 'Sky & Sea/Wave (2).png|20 × 10 at 4,20|100%|normal|hidden', 'Top.png|16 × 12 at 40,24|75%|multiply|'];
        const got = ro.map((r) => (r[5] === "can't read" ? r : r.slice(0, 5)).join('|'));
        check(got.join() === want.join() && root.querySelector('thead').textContent.startsWith('PathSizeOpacityModeNote')
          && status() === "stack.ora: OpenRaster, 5 layers · 48 × 32 · 2 hidden · 1 can't be read (not extracted)",
          `frames op: an OpenRaster file's layers (${status()} | ${got.join(' / ')})`);
        for (let i = 0; i < 100 && !(tiles().length && tiles().every((t) => t.querySelector('img'))); i++) await sleep(100);
        check(tiles().map((t) => t.textContent).join() === 'merged,Base,Wave · hidden,Wave · hidden,Top · 75%', `frames op: a contact sheet of the layers (${tiles().map((t) => t.textContent).join(', ')})`);
        await api.setOptions({ raw: true });
        check(status().endsWith('Each layer as stored, its own size'), `frames op: --raw on layers (${status()})`);
        await api.setOptions({ raw: false });
        await api.addFiles([{ path: 'layers.psd', file: new File([await fx2('img/layers.psd')], 'layers.psd') }]);
        const rpsd = rows().map((r) => r.slice(0, 5).join('|'));
        check(rpsd.join(' / ') === 'merged.png|48 × 32|||all layers combined / Background.png|48 × 32|100%|normal| / Shapes/Ink \u2713.png|20 × 10 at 4,20|75%|multiply|mask not applied'
          + ' / Shapes/Wash.png|16 × 12 at 40,24|100%|normal|hidden / Title.png|10 × 6 at -3,-2|100%|normal|text, clipped to the layer below'
          + " / Levels.png|0 × 0|100%|normal|an adjustment layer: no pixels"
          && status() === "layers.psd: Photoshop, 5 layers · 48 × 32 · 1 hidden · 1 can't be read (not extracted)",
          `frames op: a Photoshop file's layers (${status()} | ${rpsd.join(' / ')})`);
        await api.addFiles([{ path: 'a.bmp', file: new File([await fx2('img/opaque.bmp')], 'a.bmp') }]);
        check(status() === 'a.bmp: not a file this reads frames from (GIF, APNG, WebP, TIFF, CR3, ICO, ICNS, DDS, EXR, OpenRaster or Photoshop)' && !rows().length, `frames op: says what it can't read (${status()})`);
        root.remove();
      }
      if (op.id === 'untar') {
        await api.addFiles([{ path: 'pax.tar.gz', file: new File([await fx2('pax.tar.gz')], 'pax.tar.gz') }]);
        const rows = [...root.querySelectorAll('tbody tr')];
        check(rows.length === manifest.sources.length + 2 && root.textContent.includes('1 links (not extracted)')
          && root.textContent.includes('link-to-hello -> hello.txt'), `untar op: lists files and the link (${rows.length} rows)`);
        [...rows.find((r) => r.textContent.startsWith('hello.txt')).querySelectorAll('button')].find((b) => b.textContent === 'view').click();
        await new Promise((r) => setTimeout(r, 500));
        check(root.querySelector('.viewer pre')?.textContent.startsWith('hello world'), 'untar op: view one file of a .tar.gz');
        await api.addFiles([{ path: 'x.tar', file: new File(['nope'.repeat(200)], 'x.tar') }]);
        check(root.textContent.includes('not a tar file') && root.querySelector('button.primary').disabled, 'untar op: rejects non-tar');
        check(btnIn(root, 'All as a zip').disabled, 'untar op: nothing to make a zip of');
        const names = ['a.tar.gz', 'a.tar', 'a.cpio.xz', 'a.part01.rar', 'a.7z.001', 'a.zip', 'a', '.rar', 'linux-5.10.tar.xz', 'v1.2'].map(zipNameFor).join();
        check(names === 'a.zip,a.zip,a.zip,a.zip,a.zip,a-files.zip,a.zip,.rar.zip,linux-5.10.zip,v1.2.zip', `zipNameFor (${names})`);
        const all = await allAsZip(root, api, 'bundle.tar.gz', 'bundle.tar.gz'); // verify_bundle looks at what's in it
        check(all.name === 'bundle.zip' && all.entries.length === 4 && /^Made bundle\.zip: 3 files, \d+ B\. 2 links or other entries left out$/.test(all.status),
          `untar op: All as a zip (${all.status})`);
        if (all.blob) await post('/upload/bundle.zip', all.blob);
        if (manifest.images) {
          // A .tar.gz can only be read from the start: the contact sheet makes every thumbnail in one pass.
          document.body.append(root);
          await api.addFiles([{ path: 'sheet.tar.gz', file: new File([await fx2('sheet.tar.gz')], 'sheet.tar.gz') }]);
          const tiles = () => [...root.querySelectorAll('.grid .tile')];
          const settled = () => tiles().every((t) => t.querySelector('img') || /can't|password/.test(t.textContent));
          for (let i = 0; i < 100 && !(settled() && !root.textContent.includes('making thumbnails')); i++) await sleep(100);
          const made = tiles().filter((t) => t.querySelector('img')).length;
          check(tiles().length === 13 && made === 12 && tiles().find((t) => t.title.startsWith('photos/broken.png'))?.textContent.includes("can't show"),
            `contact sheet: a .tar.gz's thumbnails, all in one pass (${made} of ${tiles().length})`);
          root.remove();
        }
      }
      if (op.id === 'tar') {
        api.setFiles([{ path: 'a.txt', file: new File(['x'], 'a.txt') }, { path: 'd/b.txt', file: new File(['yy'], 'b.txt') }]);
        const name = root.querySelector('input:not([type])');
        const box = root.querySelector('input[type=checkbox]');
        const first = name.value;
        box.checked = false;
        box.dispatchEvent(new Event('change'));
        check(root.textContent.includes('packs the 2 files') && first === 'archive.tar.gz' && name.value === 'archive.tar',
          `tar op: takes the list, gzip box switches the name (${first} -> ${name.value})`);
        const { row, text } = await make(root);
        check(row.startsWith('archive.tar') && text.includes('|a.txt'), `tar op: Create tar makes a product (${row})`);
      }
      if (op.id === 'unar') {
        await api.addFiles([{ path: 'bsd.a', file: new File([await fx2('bsd.a')], 'bsd.a') }]);
        check(root.querySelectorAll('tbody tr').length === manifest.sources.length
          && root.textContent.includes(`bsd.a: ${manifest.sources.length} files`) && root.textContent.includes('BSD ar, with a symbol table'),
          'unar op: lists the members');
        await api.addFiles([{ path: 'x.a', file: new File(['nope'], 'x.a') }]);
        check(root.textContent.includes('not an ar archive') && root.querySelector('button.primary').disabled, 'unar op: rejects non-ar');
      }
      if (op.id === 'uncpio' && manifest.cpios.length) {
        await api.addFiles([{ path: 'links-newc.cpio', file: new File([await fx2('links-newc.cpio')], 'links-newc.cpio') }]);
        const text = root.textContent;
        check(root.querySelectorAll('tbody tr').length === 4 && text.includes('links-newc.cpio: 1 files') && text.includes('2 links (not extracted)')
          && text.includes('1 devices/FIFOs (not extracted)') && text.includes('soft -> hello.txt') && text.includes('newc'),
          `uncpio op: lists files, links and the FIFO (${root.querySelector('.status, [role=status]')?.textContent || ''})`);
        await api.addFiles([{ path: 'x.cpio', file: new File(['nope'], 'x.cpio') }]);
        check(root.textContent.includes('not a cpio archive') && root.querySelector('button.primary').disabled, 'uncpio op: rejects non-cpio');
        await api.addFiles([{ path: 'hello.rpm', file: new File([await fx2('hello-xz.rpm')], 'hello.rpm') }]);
        const rpmText = root.textContent;
        check(rpmText.includes(`hello.rpm: ${manifest.sources.length} files`) && rpmText.includes('rpm hello-1.0-1.fc41.x86_64, newc, xz-compressed'),
          'uncpio op: an rpm, with its name');
        await api.addFiles([{ path: 'initrd.img', file: new File([await fx2('initrd-gzip.img')], 'initrd.img') }]);
        check(root.textContent.includes(`initrd.img: ${manifest.sources.length + 1} files`) && root.textContent.includes('newc, then gzip-compressed from byte'),
          'uncpio op: an initramfs, microcode then the compressed part');
      }
      if (op.id === 'cpio') {
        api.setFiles([{ path: 'a.txt', file: new File(['x'], 'a.txt') }, { path: 'd/b.txt', file: new File(['yy'], 'b.txt') }]);
        const name = root.querySelector('input:not([type])');
        const box = root.querySelector('input[type=checkbox]');
        const first = name.value;
        box.checked = true;
        box.dispatchEvent(new Event('change'));
        check(first === 'archive.cpio' && name.value === 'archive.cpio.gz', `cpio op: gzip box switches the name (${first} -> ${name.value})`);
        box.checked = false;
        box.dispatchEvent(new Event('change'));
        const { row } = await make(root);
        check(row.startsWith('archive.cpio'), `cpio op: Create cpio makes a product (${row})`);
      }
      if (op.id === 'ar') {
        api.setFiles([{ path: 'a.txt', file: new File(['x'], 'a.txt') }, { path: 'd/b.txt', file: new File(['yy'], 'b.txt') }]);
        check(root.querySelector('input:not([type])').value === 'archive.a' && !root.querySelector('input[type=checkbox]'),
          'ar op: name archive.a, no option box');
        const { row, text } = await make(root);
        check(row.startsWith('archive.a') && text.startsWith('!<arch>'), `ar op: Create ar makes a product (${row})`);
        api.setFiles([{ path: 'a/x.o', file: new File(['1'], 'x.o') }, { path: 'b/x.o', file: new File(['2'], 'x.o') }]);
        root.querySelector('button.primary').click();
        await sleep(300);
        check(root.textContent.includes('ar has no folders'), 'ar op: same name twice is an error');
      }
      if (op.id === 'hash') {
        const H = manifest.hashes;
        const sums = new File([await fx2('SHA256SUMS')], 'SHA256SUMS');
        const hello = new File([await fx2('src/hello.txt')], 'hello.txt');
        const fake = new File(['not the csv'], 'nested.csv');
        await api.addFiles([{ path: 'SHA256SUMS', file: sums }, { path: 'hello.txt', file: hello }, { path: 'd/nested.csv', file: fake }]);
        check(root.querySelectorAll('tbody tr').length === 2 && root.textContent.includes(`checking against SHA256SUMS: ${manifest.sources.length} names, ${manifest.sources.length - 2} not added`),
          'hash op: reads the list, lists the other files');
        const btn = (label) => [...root.querySelectorAll('button')].find((b) => b.textContent === label);
        btn('Hash').click();
        for (let i = 0; i < 50 && btn('Hash') && !root.textContent.includes('Hashed'); i++) await new Promise((r) => setTimeout(r, 100));
        const rows = [...root.querySelectorAll('tbody tr')].map((r) => r.textContent);
        check(rows[0].includes(H.files['hello.txt'].sha256) && rows[0].endsWith('OK') && rows[1].endsWith('FAILED')
          && root.textContent.includes('1 OK, 1 FAILED'), `hash op: OK / FAILED against the list (${rows.map((r) => r.slice(-6)).join()})`);
        btn('Clear').click();
        check(root.querySelectorAll('tbody tr').length === 2 && !root.querySelector('tbody tr').textContent.includes(H.files['hello.txt'].sha256)
          && !btn('Hash').disabled, 'hash op: Clear forgets the hashes, Hash runs again');
        await api.setFiles([{ path: 'hello.txt', file: hello }]);
        const box = (label) => [...root.querySelectorAll('label')].find((l) => l.textContent === label).querySelector('input');
        const expect = root.querySelector('input[placeholder]');
        expect.value = H.files['hello.txt'].md5.toUpperCase();
        expect.dispatchEvent(new Event('input'));
        check(box('MD5').checked && box('SHA-256').checked && !btn('Hash').disabled, 'hash op: a pasted MD5 ticks the MD5 box');
        btn('Hash').click();
        for (let i = 0; i < 50 && !root.textContent.includes('Hashed'); i++) await new Promise((r) => setTimeout(r, 100));
        check(root.querySelector('tbody tr').textContent.endsWith('match') && root.textContent.includes('1 match')
          && btn('Hash').disabled && !btn('Save list…').disabled, 'hash op: pasted hash matches');
      }
      if (op.id === 'encode') {
        await api.addFiles([{ path: 'a.txt', file: new File(['foobar'], 'a.txt') }]);
        const sel = root.querySelector('select');
        check(sel && root.querySelector('input').value === 'a.txt.b32', 'encode op: base32 first, suggests a.txt.b32');
        sel.value = 'ascii85';
        sel.dispatchEvent(new Event('change'));
        await sleep(100);
        check(root.querySelector('input').value === 'a.txt.a85', 'encode op: picking ascii85 renames to .a85');
        const { row, text } = await make(root);
        check(row.startsWith('a.txt.a85') && text.startsWith('<~AoDTs@<)~>'), `encode op: makes the output, view shows it (${text.slice(0, 20)})`);
      }
      if (op.id === 'decode') {
        const sel = root.querySelector('select');
        await api.addFiles([{ path: 'random.bin.b32hex', file: new File([await fx2('random.b32hex')], 'random.bin.b32hex') }]);
        check(sel.value === 'base32hex' && root.textContent.includes('base32hex, about') && !root.querySelector('button.primary').disabled,
          `decode op: detects base32hex (${sel.value})`);
        await api.addFiles([{ path: 'x.qp', file: new File(['=89PNG=0D=0A=1A=0A' + 'x'.repeat(600)], 'x.qp') }]);
        check(sel.value === 'qp' && root.querySelector('input').value === 'x.png' && root.textContent.includes('looks like PNG'),
          `decode op: qp, names the output from the content (${root.querySelector('input').value})`);
        sel.value = 'base32';
        await api.addFiles([{ path: 'n.b32', file: new File(['hello, world'], 'n.b32') }]);
        check(root.textContent.includes('not base32') && root.querySelector('button.primary').disabled, 'decode op: rejects text that is not the picked format');
        sel.value = 'url';
        sel.dispatchEvent(new Event('change'));
        await sleep(100);
        check(!root.querySelector('button.primary').disabled && root.textContent.includes('URL (%20) (format not recognised: pick one)'),
          'decode op: picking another format re-checks the file');
        const { text } = await make(root);
        check(text.startsWith('hello, world'), 'decode op: decodes with the picked format');
      }
      if (op.id === 'convert' && manifest.images) {
        const sel = root.querySelector('select');
        const text = () => root.querySelector('.muted')?.textContent || '';
        const go = root.querySelector('button.primary');
        const add = async (name, as = name) => api.addFiles([{ path: as, file: new File([await fx2(`img/${name}`)], as) }]);
        await add('alpha.png');
        check(sel.value === 'jpeg' && root.querySelector('input').value === 'alpha.jpg'
          && text() === 'PNG, 64 × 48 (alpha). As JPEG: any transparency becomes white; text dropped; lossy, quality 90.',
          `convert op: a PNG goes to JPEG and says what it loses (${sel.value}; ${text()})`);
        const { row } = await make(root);
        check(row.startsWith('alpha.jpg') && api.products.items[0]?.blob.type === 'image/jpeg', `convert op: makes the JPEG (${row})`);
        await add('rotated.jpg', 'IMG_1234.JPG');
        check(sel.value === 'png' && root.querySelector('input').value === 'IMG_1234.png' && text().includes('GPS location dropped')
          && text().startsWith('JPEG, 20 × 40.'), `convert op: a JPEG goes to PNG (${sel.value}; ${text()})`);
        await add('photo.webp');
        check(sel.value === 'png', 'convert op: the next file keeps the picked format');
        sel.value = 'webp';
        sel.dispatchEvent(new Event('change'));
        await sleep(100);
        check(root.querySelector('input').value === 'photo.webp' && text().includes('As WebP: lossy'), 'convert op: picking WebP re-checks the file');
        const huge = new Uint8Array(await (await fx2('img/opaque.png')).slice(0, 33).arrayBuffer());
        new DataView(huge.buffer).setUint32(16, 40000);
        await api.addFiles([{ path: 'huge.png', file: new File([huge], 'huge.png') }]);
        check(root.textContent.includes('huge.png: PNG, too big to convert: 40000 × 48') && go.disabled, 'convert op: refuses an image too big for a canvas');
        await api.addFiles([{ path: 'x.png', file: new File(['not really'], 'x.png') }]);
        check(root.textContent.includes('not an image this can convert') && go.disabled, 'convert op: rejects a non-image');
      }
      if (op.id === 'gzip') {
        await api.addFiles([{ path: 'a.txt', file: new File(['x'], 'a.txt') }]);
        check(root.querySelector('input').value === 'a.txt.gz' && !root.querySelector('button.primary').disabled, 'gzip op: suggests a.txt.gz');
      }
    } catch (e) {
      check(false, `op ${op.id} mounts: ${e.message}`);
    }
  }
}

// WebAssembly and Web Workers under the real CSP: /csp-check.html carries index.html's <meta> CSP
// (?nowasm drops 'wasm-unsafe-eval', ?noworker drops worker-src, to show the checks can fail).
// The page can't fetch, so it's sent an .xz and its expected bytes.
async function cspCheck(query = '') {
  const f = document.createElement('iframe');
  const got = new Promise((res) => {
    addEventListener('message', function h(e) {
      if (e.source === f.contentWindow) { removeEventListener('message', h); res(e.data); }
    });
  });
  const input = { xz: await fx2('text.xz'), want: await bytes(await fx2('text.txt')) };
  f.onload = () => f.contentWindow.postMessage(input, '*');
  f.src = `/csp-check.html${query}`;
  document.body.append(f);
  const r = await Promise.race([got, new Promise((res) => setTimeout(() => res({ timeout: true }), 15000))]);
  f.remove();
  return r;
}

async function wasmTests() {
  const r = await cspCheck();
  check(r.add === 5, `wasm: core/wasm.js runs a .wasm.js module under the page CSP (${JSON.stringify(r)})`);
  check(r.fetch === 'blocked', 'wasm: the same page still blocks fetch (connect-src none)');
  check(r.eval === 'blocked', "wasm: 'wasm-unsafe-eval' does not allow JS eval");
  const no = await cspCheck('?nowasm');
  check(no.add === undefined && /CSP|Content Security|wasm|eval/i.test(no.wasmError || ''),
    `wasm: without 'wasm-unsafe-eval' the CSP blocks it (${no.wasmError})`);
}

async function workerTests() {
  // The rest of the suite ran with setOffloadThreshold(0): every JS decode went through a worker.
  if (ONLY) await streamToBlob(offload('unxz', await fx2('text.xz'))); // nothing ran before this
  check(offloadStats.jobs > 0 && offloadStats.workers > 0 && !offloadStats.broken(),
    `offload: the suite's decoders ran in workers (${offloadStats.jobs} jobs, ${offloadStats.workers} workers, ${offloadStats.local} on the page)`);
  const r = await cspCheck();
  const o = r.offload || {};
  check(r.unxz === 'same' && o.jobs === 1 && o.local === 0 && !o.broken,
    `offload: decodes in a blob: worker under the page CSP (${r.unxz}, ${JSON.stringify(o)})`);
  const p = r.probe || {};
  check(p.tasks > 0 && p.dynamicImport === 'allowed', `offload: the worker imports our modules (${JSON.stringify(p)})`);
  check(p.fetch === 'blocked', 'offload: the worker inherits connect-src none (fetch blocked)');
  check(p.eval === 'blocked', 'offload: the worker cannot eval');
  // The point of it: the page keeps running while a worker decodes. Longest gap between
  // timer ticks while decoding the 3 MB text.xz on the page, then in a worker.
  const longestGap = async (stream) => {
    let last = performance.now(), worst = 0, on = true;
    const tick = () => { const t = performance.now(); worst = Math.max(worst, t - last); last = t; if (on) setTimeout(tick, 0); };
    setTimeout(tick, 0);
    await new Response(stream).arrayBuffer();
    on = false;
    return Math.round(worst);
  };
  const tx = await fx2('text.xz');
  setOffloadThreshold(Infinity);
  const page = await longestGap(offload('unxz', tx));
  setOffloadThreshold(0);
  const worker = await longestGap(offload('unxz', tx));
  check(worker < 50 && worker < page, `offload: the page stays responsive (longest gap ${worker} ms in a worker, ${page} ms on the page)`);
  const no = await cspCheck('?noworker');
  const n = no.offload || {};
  check(no.unxz === 'same' && n.broken && n.local === 1 && n.jobs === 0,
    `offload: without worker-src it falls back to the page (${no.unxz}, ${JSON.stringify(n)})`);
}

// Command options (core/options.js), resize, and the options popup in the real page.
async function optionsTests() {
  const convert = OPS.find((o) => o.id === 'convert');
  check(tokenize(`convert  "my file.png" -q80 'a b' x\\ y ""`).join('|') === 'convert|my file.png|-q80|a b|x y|'
    && tokenize('"unclosed q').join('|') === 'unclosed q', 'tokenize: quotes, escapes, empty words');
  check(['plain', 'two words', 'a"b', ''].every((w) => tokenize(quote(w))[0] === w), 'quote: tokenize gives the word back');
  const p = (line) => parseArgs(convert, tokenize(line));
  const a = p('JPG -q 80 --width=50% -h400px');
  check(JSON.stringify(a.values) === '{"to":"jpeg","quality":80,"width":"50%","height":"400"}' && !a.errors.length,
    `parseArgs: positional alias, -q 80, --width=, -h400px (${JSON.stringify(a)})`);
  check(p('-q80 --quality 70').values.quality === 70 && p('WebP').values.to === 'webp', 'parseArgs: -q80, the last one wins, labels match');
  const bad = p('avif -q 0 -x --bogus -w 0 png -q');
  check(bad.errors.join(' / ') === "to must be one of png, apng, jpeg, webp, gif, ico, bmp, tiff, tga, qoi, ppm (not 'avif') / quality must be a whole number from 1 to 100 (not '0')"
    + " / unknown option -x / unknown option --bogus / width must be pixels or a percentage, like 800 or 50% (not '0') / -q needs a value",
    `parseArgs: errors (${bad.errors.join(' / ')})`);
  check(p('png jpeg').errors[0] === "'jpeg': to is already png", 'parseArgs: one positional');
  const gz = OPS.find((o) => o.id === 'gzip');
  check(parseArgs(gz, ['-9']).errors[0] === 'unknown option -9' && parseArgs(gz, ['x']).errors[0].startsWith("unexpected 'x'"),
    'parseArgs: an op without options takes none');
  const boolOp = { id: 't', options: [{ name: 'fast', type: 'bool', default: false }, { name: 'name', type: 'text', default: '' }] };
  check(parseArgs(boolOp, ['--fast']).values.fast === true && parseArgs(boolOp, ['--no-fast']).values.fast === false
    && parseArgs(boolOp, ['--fast=off']).values.fast === false && formatArgs(boolOp, { fast: true, name: 'my photos.zip' }) === '--fast --name "my photos.zip"',
    'parseArgs / formatArgs: bool and text');
  const v = { to: 'webp', quality: 75, width: '50%', height: '' };
  check(formatArgs(convert, v) === 'webp -q 75 -w 50%' && JSON.stringify(p(formatArgs(convert, v)).values) === '{"to":"webp","quality":75,"width":"50%"}'
    && formatArgs(convert, defaults(convert)) === '', 'formatArgs: positional first, only what differs, round trip');
  const help = optionHelp(convert);
  check(help[0].startsWith('[png|apng|jpeg|webp|gif|ico|bmp|tiff|tga|qoi|ppm]') && help.some((l) => /^-q, --quality <1-100> +JPEG \/ WebP quality \(default 90\)$/.test(l)),
    `optionHelp (${help.join(' | ')})`);
  check(completeArg(convert, [], 'w').join() === 'webp' && completeArg(convert, [], '--w').join() === '--width'
    && completeArg(convert, [], '-').length === 10 && completeArg(OPS.find((o) => o.id === 'encode'), [], 'base').join() === 'base32,base32hex',
    'completeArg: values and flags');
  const gc = p('gif -c 16 --no-dither');
  check(JSON.stringify(gc.values) === '{"to":"gif","colours":16,"dither":false}' && !gc.errors.length
    && formatArgs(convert, { ...defaults(convert), ...gc.values }) === 'gif -c 16 --no-dither'
    && p('gif -c 1').errors[0] === "colours must be a whole number from 2 to 256 (not '1')",
    `parseArgs: convert gif -c 16 --no-dither (${JSON.stringify(gc)} / ${p('gif -c 1').errors})`);
  // The registry's lists match the ops' own.
  check(convert.options[0].values.map(([id]) => id).join() === OUTPUTS.map((o) => o.id).join()
    && ['encode', 'decode'].every((id) => OPS.find((o) => o.id === id).options[0].values.map(([x]) => x).join() === ENCODINGS.map((e) => e.id).join()),
    'registry options match lib/image.js OUTPUTS and lib/textenc.js ENCODINGS');
  let got = null;
  const form = optionsForm(convert, { ...defaults(convert), quality: 60 }, (vals) => { got = vals; });
  check(form.fields.to.value === 'png' && form.fields.quality.value === '60' && form.el.querySelectorAll('label').length === 10, 'optionsForm: fields set');
  form.fields.width.value = '25%';
  form.fields.width.dispatchEvent(new Event('input'));
  check(JSON.stringify(got) === '{"to":"png","quality":60,"width":"25%","height":"","background":"","colours":256,"dither":true,"frame":"","speed":""}', `optionsForm: reports every value on a change (${JSON.stringify(got)})`);

  // The pack ops: a positional name, and -0 for --no-compress.
  const zipOp = OPS.find((o) => o.id === 'zip'), tarOp = OPS.find((o) => o.id === 'tar');
  const z = parseArgs(zipOp, tokenize('"my photos" -0'));
  check(JSON.stringify(z.values) === '{"name":"my photos","compress":false}' && !z.errors.length
    && formatArgs(zipOp, z.values) === '"my photos" -0' && formatArgs(zipOp, { name: '', compress: true }) === ''
    && parseArgs(zipOp, ['--compress']).values.compress === true && parseArgs(zipOp, ['--no-compress']).values.compress === false,
    `zip options: name, -0, --compress (${JSON.stringify(z)})`);
  check(parseArgs(zipOp, ['a', 'b']).errors[0] === "'b': name is already a", 'zip options: one name');
  // Op aliases: unique, not a command or a built-in, and their words parse.
  {
    const taken = new Set([...OPS.map((o) => o.id), 'help', 'clear', 'reset', 'info', 'thanks', 'eula', '?', 'ls', 'cls']);
    const bad = [];
    for (const op of OPS) {
      for (const [name, words] of Object.entries(op.aliases || {})) {
        if (taken.has(name) || !/^[a-z0-9-]+$/.test(name)) bad.push(`${name} clashes`);
        taken.add(name);
        const { errors } = parseArgs(op, tokenize(words));
        if (errors.length) bad.push(`${name}: ${errors[0]}`);
      }
    }
    check(!bad.length && taken.has('sha256sum') && taken.has('xxd') && taken.has('pages') && taken.has('layers'), `registry aliases are unique and parse (${bad.join('; ')})`);
  }
  const pb = parseArgs(convert, tokenize('-q 500 -q 70 -w x'));
  check(JSON.stringify(pb.bad) === '{"width":"x"}' && pb.values.quality === 70 && pb.errors.length === 2,
    `parseArgs: bad holds what didn't convert, a later good value clears it (${JSON.stringify(pb.bad)})`);
  check(JSON.stringify(parseArgs(tarOp, ['-z', 'x']).values) === '{"gzip":true,"name":"x"}' && formatArgs(tarOp, { gzip: false }) === '--no-gzip',
    'tar options: -z / --no-gzip');
  check(parseArgs(tarOp, ['-H', 'ustar']).values.format === 'ustar' && parseArgs(tarOp, ['--format=posix']).values.format === 'pax'
    && formatArgs(tarOp, { format: 'gnu' }) === '-H gnu' && parseArgs(tarOp, ['-H', 'v7']).errors[0] === 'format must be one of pax, ustar, gnu (not \'v7\')'
    && tarOp.options.find((o) => o.name === 'format').values.map(([id]) => id).join() === TAR_FORMATS.join(),
    'tar options: -H / --format, matching lib/tar.js TAR_FORMATS');
  const zh = optionHelp(zipOp);
  check(/^\[name\] +the archive's name/.test(zh[0]) && /^-0, --no-compress +deflate the files .*\(on by default\)$/.test(zh[1]),
    `optionHelp: a text positional and a -0 flag (${zh.join(' | ')})`);
  check(completeArg(zipOp, [], '--').join() === '--compress,--no-compress,--encrypt,--no-encrypt' && completeArg(zipOp, [], 'x').length === 0, 'completeArg: zip');

  // A set (hash algorithms): several words, or a comma list, kept in the list's order.
  const hashOp = OPS.find((o) => o.id === 'hash');
  const hp = (line) => parseArgs(hashOp, tokenize(line));
  check(hp('SHA1 md5').values.algos.join() === 'md5,sha1' && hp('-a sha-256,crc').values.algos.join() === 'crc32,sha256'
    && hp('md5 md5').values.algos.join() === 'md5' && hp('--algos=sha512').values.algos.join() === 'sha512',
    'parseArgs: a set from words, a comma list, labels, aliases, no repeats');
  check(hp('md5 blake3').errors[0] === "algos must be some of crc32, md5, sha1, sha256, sha384, sha512 (not 'blake3')"
    && hp('-a ""').errors[0].startsWith('algos: pick at least one'), `parseArgs: set errors (${hp('-a ""').errors})`);
  check(formatArgs(hashOp, { algos: ['md5', 'sha1'] }) === 'md5 sha1' && formatArgs(hashOp, { algos: ['sha256'] }) === ''
    && formatArgs(hashOp, { algos: [] }) === '-a ""' && sameValue(defaults(hashOp).algos, ['sha256']),
    'formatArgs: a set as words, the default left out, none as an error to see');
  check(completeArg(hashOp, ['md5'], 'm').length === 0 && completeArg(hashOp, [], 'sha').join() === 'sha1,sha256,sha384,sha512'
    && completeArg(hashOp, [], '-').join() === '--algos,--check', 'completeArg: a set leaves out what is typed');
  check(hashOp.options[0].values.map(([id, label]) => `${id}=${label}`).join() === ALGOS.map((a) => `${a.id}=${a.label}`).join(),
    'registry hash algos match lib/hash.js ALGOS');
  let hv = null;
  const hf = optionsForm(hashOp, { algos: ['md5'] }, (vals) => { hv = vals; });
  const boxes = hf.el.querySelectorAll('input[type=checkbox]');
  check(boxes.length === 6 && [...boxes].filter((b) => b.checked).map((b) => b.value).join() === 'md5', 'optionsForm: a set is checkboxes');
  boxes[3].checked = true;
  boxes[3].dispatchEvent(new Event('change', { bubbles: true }));
  check(hv?.algos.join() === 'md5,sha256', `optionsForm: a set reports its boxes (${hv?.algos})`);

  // An int without a default (hex -c): blank in the popup, left to the op.
  const hexOp = OPS.find((o) => o.id === 'hex');
  const hx = parseArgs(hexOp, tokenize('-c 8 -g1 -up'));
  check(JSON.stringify(hx.values) === '{"cols":8,"group":1,"upper":true,"plain":true}' && hx.errors.length === 0,
    `parseArgs: -c 8 -g1, and -up is -u -p (${JSON.stringify(hx)})`);
  check(parseArgs(hexOp, ['-ux']).errors[0] === "upper must be on or off (not 'x')", 'parseArgs: a bundle with a non-flag in it is an error');
  check(parseArgs(hexOp, ['-u', '-p']).values.plain === true && formatArgs(hexOp, defaults(hexOp)) === ''
    && formatArgs(hexOp, { cols: 4, plain: true }) === '-c 4 --plain' && parseArgs(hexOp, ['-c', '0']).errors[0] === "cols must be a whole number from 1 to 256 (not '0')",
    'hex options: flags, formatting, range');
  const sx = parseArgs(hexOp, tokenize('-s -10 -l 0x20 --offset=4096'));
  check(JSON.stringify(sx.values) === '{"seek":-10,"len":32,"offset":4096}' && !sx.errors.length
    && parseArgs(hexOp, ['-l', '-1']).errors[0] === "len must be a whole number of 0 or more (not '-1')"
    && parseArgs(hexOp, ['-s', '0x']).errors.length === 1 && formatArgs(hexOp, { seek: -10, len: 32 }) === '-s -10 -l 32'
    && optionHelp(hexOp).some((l) => l.startsWith('-s, --seek <offset>  ')), `hex -s / -l / -o: negative, 0x, open ranges (${JSON.stringify(sx)})`);
  const gzOp = OPS.find((o) => o.id === 'gzip'), uuOp = OPS.find((o) => o.id === 'uuencode');
  check(parseArgs(gzOp, ['-n']).values.name === false && parseArgs(gzOp, ['-N']).values.name === true && formatArgs(gzOp, { name: false }) === '-n'
    && parseArgs(uuOp, ['remote.bin']).values.name === 'remote.bin' && formatArgs(uuOp, { name: 'a b' }) === '"a b"'
    && parseArgs(hashOp, tokenize('md5 --check d41d8cd98f00b204e9800998ecf8427e')).values.check === 'd41d8cd98f00b204e9800998ecf8427e',
  'gzip -n / -N, uuencode [name], hash --check');
  const lzOp = OPS.find((o) => o.id === 'lz4');
  const l9 = parseArgs(lzOp, ['-9', '-l']), l13 = parseArgs(lzOp, ['-13']);
  check(l9.values.level === 9 && l9.values.legacy === true && !l9.errors.length && parseArgs(lzOp, ['--level', '4']).values.level === 4
    && l13.errors[0] === "level must be a whole number from 1 to 12 (not '13')" && formatArgs(lzOp, { level: 9, legacy: true }) === '-9 --legacy'
    && formatArgs(lzOp, defaults(lzOp)) === '' && parseArgs(hexOp, ['-9']).errors[0] === 'unknown option -9'
    && optionHelp(lzOp).some((l) => l.startsWith('-<1-12>, --level <1-12>  ')),
  `lz4 -9 / -l: a digits option (${JSON.stringify(l9)}; ${optionHelp(lzOp).join(' | ')})`);
  let xv = null;
  const xf = optionsForm(hexOp, defaults(hexOp), (vals) => { xv = vals; });
  xf.fields.group.value = '4';
  xf.fields.group.dispatchEvent(new Event('input'));
  check(xf.fields.cols.value === '' && xf.fields.cols.placeholder === '16' && xv.cols === undefined && xv.group === 4,
    'optionsForm: an int without a default stays blank');

  // Every op with options reports its own defaults when mounted without any.
  for (const op of OPS.filter((o) => o.options)) {
    const api = (await import(`../public/ops/${op.id}/op.js`)).mount(document.createElement('div'));
    const own = api.getOptions?.() || {};
    const off = Object.keys(own).filter((k) => !sameValue(own[k], defaults(op)[k]));
    check(!off.length, `${op.id}: mounted bare, what it reports is the registry defaults${off.length ? ` (${off.map((k) => `${k}=${own[k]}`)})` : ''}`);
  }

  // Resize.
  check(resizedSize(64, 48, {}).join() === '64,48' && resizedSize(64, 48, { width: '32' }).join() === '32,24'
    && resizedSize(64, 48, { height: '50%' }).join() === '32,24' && resizedSize(64, 48, { width: '10', height: '10' }).join() === '10,8'
    && resizedSize(64, 48, { width: '200%', height: '' }).join() === '128,96' && resizedSize(3, 1000, { width: '1%' }).join() === '1,10',
    'resizedSize: one side, percentages, fit inside both, at least 1');
  const png = await fx2('img/opaque.png');
  const info = await imageInfo(png);
  check(imageNotes(info, 'jpeg', { quality: 70, width: '32' }).join('; ') === 'resized to 32 × 24; lossy, quality 70'
    && imageNotes(info, 'png', { width: '64' })[0] === 'already that size', 'imageNotes: resize and quality');
  const size = async (blob) => { const b = await createImageBitmap(blob); const r = [b.width, b.height]; b.close(); return r.join('x'); };
  const via = async (blob, args) => streamToBlob(offload('image', blob, args));
  check(await size(await via(png, { type: 'png', width: '32' })) === '32x24' && await size(await via(png, { type: 'webp', width: '10', height: '10' })) === '10x8',
    'convert: resized in a worker');
  const tgaBlob = await via(await fx2('img/alpha.qoi'), { type: 'tga', width: '20' });
  check((await imageInfo(new File([tgaBlob], 'x.tga'))).width === 20, 'convert: QOI -> TGA resized (through the canvas)');
  const ico = await via(png, { type: 'ico', width: '200%' });
  const icoInfo = await imageInfo(new File([ico], 'x.ico'));
  check(icoInfo.sizes === 3 && icoInfo.width === 48, 'convert: an ICO of an image enlarged to 128 x 96 holds 16, 32, 48 (no 256: too small)');
  const checker = await via(await fx2('img/checker.png'), { type: 'png', width: '10%' });
  const cb = await createImageBitmap(checker);
  const cc = new OffscreenCanvas(cb.width, cb.height).getContext('2d');
  cc.drawImage(cb, 0, 0);
  const px = cc.getImageData(0, 0, cb.width, cb.height).data;
  let lo = 255, hi = 0;
  for (let i = 0; i < px.length; i += 4) { lo = Math.min(lo, px[i]); hi = Math.max(hi, px[i]); }
  check(cb.width === 30 && lo >= 96 && hi <= 160, `convert: a checkerboard shrunk to 10% is grey (${cb.width} px, ${lo}-${hi})`);
  const lowQ = await via(png, { type: 'jpeg', quality: 0.2 }), highQ = await via(png, { type: 'jpeg', quality: 0.95 });
  check(lowQ.size < highQ.size, `convert: quality changes the JPEG (${lowQ.size} < ${highQ.size} bytes)`);

  // transformOp gets the options.
  const mod = await import('../public/ops/convert/op.js');
  const root = document.createElement('div');
  let opened = 0;
  const api = mod.mount(root, { options: { to: 'webp', quality: 50, width: '', height: '' }, openOptions: () => opened++ });
  const sel = root.querySelector('select');
  check(sel.value === 'webp' && api.getOptions().quality === 50, 'transformOp: starts from the given options');
  [...root.querySelectorAll('button')].find((b) => b.textContent === 'options').click();
  check(opened === 1, 'transformOp: [options] opens the popup');
  await api.addFiles([{ path: 'opaque.png', file: new File([png], 'opaque.png') }]);
  await new Promise((r) => setTimeout(r, 100));
  api.setOptions({ to: 'jpeg', width: '50%' });
  await new Promise((r) => setTimeout(r, 100));
  const text = root.querySelector('.muted')?.textContent || '';
  check(sel.value === 'jpeg' && text.includes('As JPEG: resized to 32 × 24;') && text.includes('quality 50') && api.getOptions().width === '50%',
    `transformOp: setOptions re-checks the file (${text})`);

  // SVG: its size from the root tag, drawn on the page at the output size.
  {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const wait = async (cond) => { for (let i = 0; i < 50 && !cond(); i++) await sleep(50); return cond(); };
    const S = (attrs, body = '') => `<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"${attrs}>${body}</svg>`;
    const sz = (attrs) => { const r = svgSize(S(attrs)); return `${r.width}x${r.height} ${r.from}`; };
    check(sz(' width="40" height="20"') === '40x20 size' && sz(" width='1in' height='0.5in'") === '96x48 size'
      && sz(' viewBox="0 0 30 10"') === '30x10 viewBox' && sz(' width="60" viewBox="0,0,30,10"') === '60x20 size'
      && sz(' height="5mm" viewBox="0 0 2 1"') === '38x19 size' && sz('') === '300x150 default' && sz(' width="100%" height="100%" viewBox="0 0 8 4"') === '8x4 viewBox'
      && sz(' width="12.4px" height="9.6"') === '12x10 size' && sz(' width="50" height="bad"') === '50x150 size',
      'svgSize: width / height (units), viewBox, one side plus the aspect ratio, % and junk ignored, 300 x 150 by default');
    const re = sizedSvg(S(' width="10" stroke-width="3" height="5"', '<rect width="10" height="5"/>'), 40, 20);
    check(re.includes('<svg width="40" height="20" viewBox="0 0 10 5" xmlns=') && re.includes('stroke-width="3"') && re.includes('<rect width="10" height="5"/>')
      && !/<svg[^>]*width="10"/.test(re) && sizedSvg(S(' viewBox="0 0 2 1"'), 8, 4).includes('<svg width="8" height="4" xmlns')
      && sizedSvg('<svg viewBox="0 0 1 1"/>', 3, 3) === '<svg width="3" height="3" viewBox="0 0 1 1" />',
      `sizedSvg: the root tag gets the size (and a viewBox if it had none); nothing else changes (${re.slice(22, 110)})`);

    // Left half red, right half transparent; 20 x 10 user units, no width / height.
    const half = S(' viewBox="0 0 20 10"', '<rect width="10" height="10" fill="#f00"/><script>parent.svgDrawRan = 1</script>'
      + '<image href="https://example.com/x.png" width="1" height="1"/>');
    const svgFile = new File([half], 'half.svg', { type: 'image/svg+xml' });
    const gz = new File([await streamToBlob(new Blob([half]).stream().pipeThrough(new CompressionStream('gzip')))], 'half.svgz');
    check(await sniffFile(svgFile) === 'svg' && await sniffFile(gz) === 'svgz' && gunzipName('half.svgz', {}) === 'half.svg'
      && await svgText(gz) === half, 'sniffFile: svg and svgz; gunzipName: .svgz -> .svg; svgText gunzips');
    const si = await imageInfo(svgFile), gi = await imageInfo(gz);
    check(si.format === 'svg' && si.label === 'SVG' && si.width === 20 && si.height === 10 && si.vector && si.alpha && si.script && si.external
      && !si.animated && !si.gzipped && gi.gzipped && gi.width === 20,
      `imageInfo: an SVG and an .svgz (${JSON.stringify(si)})`);
    const n0 = imageNotes(si, 'png').join('; '), n1 = imageNotes(si, 'jpeg', { width: '200' }).join('; ');
    check(n0 === "drawn at 20 × 10 (its viewBox); its scripts don't run; files it links to are left out; lossless"
      && n1.startsWith('drawn at 200 × 100; any transparency becomes white')
      && imageNotes(await imageInfo(new Blob([S('')])), 'png')[0] === 'no size in the file: drawn at 300 × 150'
      && imageNotes(await imageInfo(new Blob([S(' width="4" height="4"', '<animate/>')])), 'png').includes('only the first frame is kept'),
      `imageNotes: SVG (${n0} | ${n1})`);
    check(svgTooBig(8192, 8192) === null && /drawn on the page/.test(svgTooBig(10000, 10000)), 'svgTooBig: 64 megapixels at most');
    let wmsg = '';
    try { await convertImage(svgFile); } catch (e) { wmsg = e.message; }
    check(wmsg.startsWith('an SVG has to be drawn on the page'), `convertImage: an SVG in a worker says why not (${wmsg})`);

    const { drawSvg } = await import('../public/ops/convert/op.js');
    const pixels = async (blob) => {
      const b = await createImageBitmap(blob);
      const c = new OffscreenCanvas(b.width, b.height).getContext('2d');
      c.drawImage(b, 0, 0);
      return { w: b.width, h: b.height, at: (x, y) => [...c.getImageData(x, y, 1, 1).data].join() };
    };
    const big = await pixels(await drawSvg(svgFile, 200, 100));
    check(big.w === 200 && big.h === 100 && big.at(50, 50) === '255,0,0,255' && big.at(150, 50) === '0,0,0,0' && big.at(98, 99) === '255,0,0,255'
      && !window.svgDrawRan, `drawSvg: drawn at 200 x 100, sharp, its script not run (${big.at(50, 50)} / ${big.at(150, 50)} / ${big.at(98, 99)})`);
    const dflt = await pixels(await drawSvg(new Blob([S('', '<rect x="290" y="140" width="10" height="10" fill="#00f"/>')]), 600, 300));
    check(dflt.w === 600 && dflt.at(595, 295) === '0,0,255,255' && dflt.at(10, 10) === '0,0,0,0',
      `drawSvg: an SVG with no size is drawn as 300 x 150, scaled (${dflt.at(595, 295)})`);
    const inGz = await pixels(await drawSvg(gz, 20, 10));
    check(inGz.at(2, 2) === '255,0,0,255', 'drawSvg: an .svgz');
    let bad = '';
    try { await drawSvg(new Blob(['<svg xmlns="http://www.w3.org/2000/svg" width="5" height="5"><rect></svg>']), 5, 5); } catch (e) { bad = e.message; }
    check(bad.includes("couldn't draw this SVG"), `drawSvg: broken XML fails clearly (${bad})`);

    // The op: SVG in, PNG / JPEG out, -w and -b.
    const r = document.createElement('div');
    const sapi = (await import('../public/ops/convert/op.js')).mount(r, { options: { to: 'png', quality: 90, width: '100', height: '', background: '' } });
    await sapi.addFiles([{ path: 'half.svg', file: svgFile }]);
    const stext = () => r.querySelector('.muted')?.textContent || '';
    check(stext().startsWith('SVG, 20 × 10. As PNG: drawn at 100 × 50;') && r.querySelector('input').value === 'half.png',
      `convert op: an SVG (${stext()})`);
    r.querySelector('button.primary').click();
    await wait(() => sapi.products.items.length);
    const made = await pixels(sapi.products.items[0].blob);
    check(made.w === 100 && made.h === 50 && made.at(20, 20) === '255,0,0,255' && made.at(80, 20) === '0,0,0,0',
      `convert op: SVG -> PNG at -w 100 (${made.w} x ${made.h}, ${made.at(80, 20)})`);
    sapi.setOptions({ to: 'jpeg', background: 'black', width: '' });
    await sleep(100);
    check(stext().includes('As JPEG: drawn at 20 × 10 (its viewBox); any transparency becomes black;'), `convert op: -b black (${stext()})`);
    r.querySelector('button.primary').click();
    await wait(() => sapi.products.items.length > 1);
    const jp = await pixels(sapi.products.items.find((p) => p.name === 'half.jpg').blob);
    const [jr, , , ] = jp.at(15, 5).split(',').map(Number), [lr, lg] = jp.at(3, 5).split(',').map(Number);
    check(jp.w === 20 && jr < 20 && lr > 230 && lg < 30, `convert op: SVG -> JPEG over black (${jp.at(3, 5)} / ${jp.at(15, 5)})`);
    await sapi.addFiles([{ path: 'huge.svg', file: new File([S(' width="20000" height="20000"')], 'huge.svg') }]);
    check(r.textContent.includes('huge.svg: SVG, too big to draw: 20000 × 20000') && r.querySelector('button.primary').disabled,
      'convert op: refuses an SVG too big to draw on the page');
  }

  // -b / --background: a colour behind the image.
  {
    const cv = OPS.find((o) => o.id === 'convert');
    const pb = (line) => parseArgs(cv, tokenize(line));
    check(pb('-b fff').values.background === '#ffffff' && pb('--background=#A0b1C2').values.background === '#a0b1c2'
      && pb('-b Navy').values.background === 'navy' && pb('-b transparent').errors.length === 1 && pb('-b nocolour').errors.length === 1
      && pb('-b #12345').errors[0] === "background must be a colour, like white, black or #ff8800 (not '#12345')"
      && formatArgs(cv, { background: '#ff0000' }) === '-b #ff0000' && optionHelp(cv).some((l) => l.startsWith('-b, --background <colour>')),
      `convert -b: hex (short or long), CSS names, not transparent (${JSON.stringify(pb('-b #12345'))})`);
    check(colourRgb('#f80').join() === '255,136,0' && colourRgb('navy').join() === '0,0,128' && colourRgb('#010203').join() === '1,2,3',
      'colourRgb: hex and names');
    let cmsg = '';
    try { colourRgb('nocolour'); } catch (e) { cmsg = e.message; }
    check(cmsg === 'not a colour: nocolour', `colourRgb: an unknown name (${cmsg})`);
    const pix = async (blob, x, y) => {
      const b = await createImageBitmap(blob);
      const c = new OffscreenCanvas(b.width, b.height).getContext('2d');
      c.drawImage(b, 0, 0);
      return [...c.getImageData(x, y, 1, 1).data].join();
    };
    const alpha = await fx2('img/alpha.png'); // (8, 20) transparent, (50, 20) opaque (200, 50, 50)
    const onGreen = await convertImage(alpha, { type: 'png', background: '#00ff00' });
    const viaQoi = await convertImage(alpha, { type: 'qoi', background: 'blue' });
    const back = await convertImage(viaQoi, { type: 'png' });
    const plain = await convertImage(alpha, { type: 'png' });
    const bmpRed = await convertImage(await fx2('img/alpha.qoi'), { type: 'bmp', background: 'red' });
    const bmpInfo = await imageInfo(bmpRed);
    check(await pix(onGreen, 8, 20) === '0,255,0,255' && await pix(onGreen, 50, 20) === '200,50,50,255'
      && await pix(back, 8, 20) === '0,0,255,255' && await pix(back, 50, 20) === '200,50,50,255' && await pix(plain, 8, 20) === '0,0,0,0'
      && bmpInfo.format === 'bmp', `convertImage: background for PNG (canvas) and QOI (ours), none without it`);
    const icoBg = await convertImage(alpha, { type: 'ico', background: '#00ff00' });
    const icoPng = await convertImage(icoBg, { type: 'png' });
    check(await pix(icoPng, 1, 1) === '0,255,0,255', `convertImage: an ICO with a background has no transparent padding (${await pix(icoPng, 1, 1)})`);
    check(imageNotes({ ...(await imageInfo(alpha)) }, 'png', { background: 'navy' }).join('; ') === 'laid over navy: no transparency left; text dropped; lossless'
      && imageNotes(await imageInfo(alpha), 'jpeg', { background: '#000000' })[0] === 'any transparency becomes #000000'
      && imageNotes(await imageInfo(await fx2('img/opaque.png')), 'png', { background: 'red' }).join() === 'lossless',
      'imageNotes: background');

    // GIF (lib/imagefmt.js): exact up to 256 colours, else median cut + dithering; transparency on or off.
    const gifGreen = await convertImage(alpha, { type: 'gif', background: '#00ff00' });
    const gifPlain = await convertImage(alpha, { type: 'gif' });
    check(gifGreen.type === 'image/gif' && await pix(gifGreen, 8, 20) === '0,255,0,255' && await pix(gifGreen, 50, 20) === '200,50,50,255'
      && await pix(gifPlain, 8, 20) === '0,0,0,0' && await pix(gifPlain, 50, 20) === '200,50,50,255',
      `convertImage: GIF keeps transparency, or lays it over -b (${await pix(gifPlain, 8, 20)} / ${await pix(gifGreen, 8, 20)})`);
    check(imageNotes(await imageInfo(alpha), 'gif').join('; ')
        === 'transparency is on or off: a pixel under half clear becomes clear, any other solid; text dropped; 256 colours at most: more are reduced, with dithering'
      && imageNotes(await imageInfo(alpha), 'gif', { background: 'red' })[0] === 'laid over red: no transparency left'
      && imageNotes(await imageInfo(await fx2('img/opaque.png')), 'gif').join('; ') === '256 colours at most: more are reduced, with dithering'
      && imageNotes(await imageInfo(await fx2('img/opaque.png')), 'gif', { colours: 16, dither: false }).join('; ') === '16 colours at most: more are reduced, without dithering',
      `imageNotes: GIF (${imageNotes(await imageInfo(alpha), 'gif').join('; ')})`);
    // A smooth 512 x 512 gradient (262144 colours): many LZW table resets, and the browser's own decoder reads it back.
    const gw = 512, grad = new Uint8ClampedArray(gw * gw * 4);
    for (let y = 0, i = 0; y < gw; y++) for (let x = 0; x < gw; x++, i += 4) grad.set([x >> 1, y >> 1, (x + y) >> 2, 255], i);
    const gradGif = await convertImage(new Blob([`P7\nWIDTH ${gw}\nHEIGHT ${gw}\nDEPTH 4\nMAXVAL 255\nTUPLTYPE RGB_ALPHA\nENDHDR\n`, grad]), { type: 'gif' });
    const gb = await createImageBitmap(gradGif);
    const gc = new OffscreenCanvas(gw, gw).getContext('2d');
    gc.drawImage(gb, 0, 0);
    const gp = gc.getImageData(0, 0, gw, gw).data;
    // Per pixel, and over 8 x 8 blocks (dithering keeps the average colour).
    let e1 = 0, eb = 0, colours = new Set();
    for (let i = 0; i < gp.length; i += 4) {
      e1 += Math.abs(gp[i] - grad[i]) + Math.abs(gp[i + 1] - grad[i + 1]) + Math.abs(gp[i + 2] - grad[i + 2]);
      colours.add((gp[i] << 16) | (gp[i + 1] << 8) | gp[i + 2]);
    }
    for (let by = 0; by < gw; by += 8) {
      for (let bx = 0; bx < gw; bx += 8) {
        for (let ch = 0; ch < 3; ch++) {
          let d = 0;
          for (let y = by; y < by + 8; y++) for (let x = bx; x < bx + 8; x++) d += gp[(y * gw + x) * 4 + ch] - grad[(y * gw + x) * 4 + ch];
          eb += Math.abs(d / 64);
        }
      }
    }
    e1 /= gw * gw * 3;
    eb /= (gw / 8) ** 2 * 3;
    check(gb.width === gw && colours.size <= 256 && colours.size > 200 && e1 < 8 && eb < 1.5,
      `convertImage: a 512 x 512 gradient as GIF: ${colours.size} colours, off by ${e1.toFixed(2)} a channel, ${eb.toFixed(2)} over 8 x 8 blocks`);
  }

  // The ops given options through mount, as the shell does.
  const wait = async (cond) => { for (let i = 0; i < 50 && !cond(); i++) await new Promise((r) => setTimeout(r, 50)); return cond(); };
  const press = (r, label) => [...r.querySelectorAll('button')].find((b) => b.textContent === label).click();
  const items = [{ path: 'a.txt', file: new File(['hello '.repeat(200)], 'a.txt') }];
  {
    const r = document.createElement('div');
    let o = 0;
    const zapi = (await import('../public/ops/zip/op.js')).mount(r, { options: { name: 'photos', compress: false }, openOptions: () => o++ });
    const [nameBox, box] = r.querySelectorAll('input');
    check(nameBox.value === 'photos.zip' && !box.checked && JSON.stringify(zapi.getOptions()) === '{"name":"photos.zip","compress":false,"encrypt":false}',
      `packOp: starts from the given options (${JSON.stringify(zapi.getOptions())})`);
    press(r, 'options');
    check(o === 1, 'packOp: [options] opens the popup');
    zapi.setFiles(items);
    press(r, 'Create zip');
    await wait(() => zapi.products.items.length);
    const [e] = await readZip(zapi.products.items[0].blob);
    check(zapi.products.items[0].name === 'photos.zip' && e.method === 0, `zip -0: stored, not deflated (method ${e?.method})`);
    zapi.setOptions({ compress: true, name: '' });
    check(nameBox.value === 'archive.zip' && box.checked && JSON.stringify(zapi.getOptions()) === '{"name":"","compress":true,"encrypt":false}',
      'packOp: setOptions; the default name reports as none');
    const t = document.createElement('div');
    const tapi = (await import('../public/ops/tar/op.js')).mount(t, { options: { name: 'backup', gzip: true } });
    const tn = t.querySelector('input');
    tapi.setOptions({ gzip: false });
    check(tn.value === 'backup.tar' && tapi.getOptions().gzip === false, `tar --no-gzip: the name follows (${tn.value})`);
    tapi.setOptions({ name: 'x.tar.gz', gzip: true });
    check(tn.value === 'x.tar.gz', 'tar: a name that already has the extension keeps it');
    check(tapi.getOptions().format === undefined, 'tar: no format given, none reported (the shell adds the default)');
    tapi.setOptions({ format: 'ustar', gzip: false });
    tapi.setFiles(items);
    press(t, 'Create tar');
    await wait(() => tapi.products.items.length);
    const ut = new Uint8Array(await tapi.products.items[0].blob.arrayBuffer());
    check(tapi.getOptions().format === 'ustar' && String.fromCharCode(...ut.subarray(257, 265)) === 'ustar\x0000'
      && t.textContent.includes('Created x.tar (10.0 KB, ustar format)'), `tar -H ustar: made, and said (${t.textContent.slice(0, 200)})`);
  }
  {
    const r = document.createElement('div');
    const bapi = (await import('../public/ops/base64/op.js')).mount(r, { options: { wrap: 0 } });
    await bapi.addFiles(items);
    press(r, 'Encode');
    await wait(() => bapi.products.items.length);
    const b64 = await bapi.products.items[0].blob.text();
    check(b64 === `${btoa('hello '.repeat(200))}`, `base64 -w 0: one line, no newline (${b64.length} chars)`);
    bapi.setOptions({ wrap: 10 });
    await new Promise((res) => setTimeout(res, 50));
    press(r, 'Encode');
    await wait(() => bapi.products.items[0]?.blob.size !== b64.length);
    const lines = (await bapi.products.items[0].blob.text()).split('\n');
    check(lines[0].length === 10 && lines.at(-1) === '', `base64 -w 10 (${lines[0]})`);
  }
  {
    const r = document.createElement('div');
    const xapi = (await import('../public/ops/hex/op.js')).mount(r, { options: { cols: 4, group: 1, upper: true, plain: false } });
    await xapi.addFiles([{ path: 'h', file: new File(['Hi!Z'], 'h') }]);
    press(r, 'Dump');
    await wait(() => xapi.products.items.length);
    const dump = await xapi.products.items[0].blob.text();
    check(dump === '00000000: 48 69 21 5A  Hi!Z\n', `hex -c 4 -g 1 -u through the op (${JSON.stringify(dump)})`);
    xapi.setOptions({ seek: -2, len: 1 });
    await wait(() => r.textContent.includes('bytes 2 to 3'));
    press(r, 'Dump');
    await wait(() => xapi.products.items[0]?.blob.size !== dump.length);
    const part = await xapi.products.items[0].blob.text();
    check(part === '00000002: 21           !\n' && r.textContent.includes('bytes 2 to 3 (1 of 4)'), `hex -s -2 -l 1 through the op (${JSON.stringify(part)})`);
    xapi.setOptions({ seek: -5 });
    await wait(() => r.textContent.includes("can't start"));
    check(r.querySelector('button.primary').disabled, 'hex -s before the start: an error, nothing to run');
  }
  {
    const r = document.createElement('div');
    const gapi = (await import('../public/ops/gzip/op.js')).mount(r, { options: { name: false } });
    await gapi.addFiles([{ path: 'a.txt', file: new File(['hi'], 'a.txt', { lastModified: 1e12 }) }]);
    press(r, 'Compress');
    await wait(() => gapi.products.items.length);
    const gz = await bytes(gapi.products.items[0].blob);
    check(gz[3] === 0 && gz.subarray(4, 8).every((b) => b === 0) && await new Response(gunzip(gapi.products.items[0].blob)).text() === 'hi',
      `gzip -n: no name, no time (flags ${gz[3]})`);
    const r2 = document.createElement('div');
    const uapi = (await import('../public/ops/uuencode/op.js')).mount(r2, { options: { name: 'other.txt' } });
    await uapi.addFiles([{ path: 'a.txt', file: new File(['hi'], 'a.txt') }]);
    press(r2, 'Encode');
    await wait(() => uapi.products.items.length);
    const uu = await uapi.products.items[0].blob.text();
    check(uu.startsWith('begin 644 other.txt\n') && uapi.products.items[0].name === 'a.txt.uu' && r2.textContent.includes('stored as other.txt'),
      `uuencode a.txt other.txt (${uu.split('\n')[0]})`);
  }
  {
    const r = document.createElement('div');
    const hapi = (await import('../public/ops/hash/op.js')).mount(r, { options: { algos: ['md5', 'sha1'] } });
    const on = () => [...r.querySelectorAll('input[type=checkbox]')].filter((b) => b.checked).length;
    check(on() === 2 && hapi.getOptions().algos.join() === 'md5,sha1', 'hash: starts from the given algorithms');
    hapi.setOptions({ algos: ['crc32'] });
    check(on() === 1 && hapi.getOptions().algos.join() === 'crc32', 'hash: setOptions sets the boxes');
    const md5 = '7d793037a0760186574b0282f2f435e7'; // md5('world')
    hapi.setOptions({ algos: ['sha1'], check: md5 });
    const exp = [...r.querySelectorAll('input')].find((i) => i.placeholder.startsWith('paste'));
    check(exp.value === md5 && hapi.getOptions().check === md5 && hapi.getOptions().algos.join() === 'md5,sha1',
      `hash --check: fills Expected and ticks the hash its length fits (${hapi.getOptions().algos})`);
    await hapi.setFiles([{ path: 'w.txt', file: new File(['world'], 'w.txt') }, { path: 'x.txt', file: new File(['x'], 'x.txt') }]);
    press(r, 'Hash');
    await wait(() => r.textContent.includes('no match'));
    check(/match.*no match/s.test(r.querySelector('table')?.textContent || r.textContent), 'hash --check: one file matches, the other not');
    const r2 = document.createElement('div');
    const h2 = (await import('../public/ops/hash/op.js')).mount(r2, { options: { algos: ['sha256'], check: md5 } });
    check(h2.getOptions().algos.join() === 'md5,sha256', 'hash: --check given at mount ticks md5 too');
  }
}

/** core/store.js: settings and history in localStorage, and a page that still works when it throws. */
function storeTests() {
  clearAll();
  check(JSON.stringify(loadSettings()) === '{}' && loadHistory().length === 0, 'store: empty to start');
  saveSettings({ convert: 'webp -q 80', zip: '' });
  saveHistory(Array.from({ length: 150 }, (_, i) => `help ${i}`));
  const h = loadHistory();
  check(JSON.stringify(loadSettings()) === '{"convert":"webp -q 80"}' && h.length === 100 && h[0] === 'help 50' && h[99] === 'help 149',
    'store: settings (empty ones left out) and the last 100 history lines');
  localStorage.setItem('zipmedia', '{"options":{"a":"x","b":3},"history":["ok",4]}');
  check(JSON.stringify(loadSettings()) === '{"a":"x"}' && loadHistory().join() === 'ok', 'store: values of the wrong type are dropped');
  localStorage.setItem('zipmedia', '{not json');
  check(JSON.stringify(loadSettings()) === '{}' && loadHistory().length === 0, 'store: unreadable JSON reads as nothing saved');
  const own = Object.getOwnPropertyDescriptor(window, 'localStorage');
  let thrown = false;
  try {
    Object.defineProperty(window, 'localStorage', { configurable: true, get() { throw new DOMException('blocked', 'SecurityError'); } });
    thrown = (() => { try { localStorage; return false; } catch { return true; } })();
    const ok = saveSettings({ convert: 'webp' }) === false && saveHistory(['x']) === false
      && JSON.stringify(loadSettings()) === '{}' && loadHistory().length === 0;
    clearAll();
    check(thrown && ok, 'store: storage that throws: nothing saved, nothing thrown');
  } finally {
    if (own) Object.defineProperty(window, 'localStorage', own);
    else delete window.localStorage;
  }
  clearAll();
  check(localStorage.getItem('zipmedia') === null, 'store: clearAll');
}

/** The prompt and the options popup in the real page (in an iframe). */
async function shellTests() {
  clearAll();
  const f = document.createElement('iframe');
  f.style.width = '1200px';
  f.style.height = '800px';
  const loadedPage = new Promise((r) => { f.onload = r; });
  f.src = '/public/index.html';
  document.body.append(f);
  await loadedPage;
  const w = f.contentWindow, d = f.contentDocument;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  for (let i = 0; i < 50 && !d.getElementById('opts'); i++) await sleep(100);
  const cmd = d.getElementById('cmd'), popup = d.getElementById('opts'), hint = d.getElementById('hint');
  const type = (text) => { cmd.value = text; cmd.dispatchEvent(new w.Event('input')); };
  const key = (k, target = cmd) => target.dispatchEvent(new w.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
  const field = (name) => d.getElementById(`opt-convert-${name}`);
  const submit = async () => { d.getElementById('prompt').requestSubmit(); await sleep(300); };
  try {
    // The page starts bare: no output column, no rules.
    const ruled = (sel, side = 'Bottom') => w.getComputedStyle(d.querySelector(sel))[`border${side}Style`] !== 'none';
    const rules = () => ['.head', '#drop', '.console'].filter((s) => ruled(s)).concat(ruled('#out', 'Left') ? '#out' : []).join();
    check(rules() === '' && !d.body.classList.contains('open') && !d.querySelector('#out > :not(noscript)'), `shell: the page starts with no rules (${rules()})`);
    // The frame it opens with, and what closes it.
    const welcome = d.getElementById('welcome'), dropLine = d.getElementById('drop');
    const framed = () => !welcome.hidden && w.getComputedStyle(dropLine).visibility === 'hidden';
    const lined = () => welcome.hidden && w.getComputedStyle(dropLine).visibility === 'visible';
    const box = welcome.getBoundingClientRect();
    check(framed() && Math.abs(box.left + box.right - w.innerWidth) < 3 && Math.abs(box.top + box.bottom - w.innerHeight) < 3,
      'shell: the page opens with a frame in the middle, in place of the line at the top');
    const x = d.getElementById('welcome-close').getBoundingClientRect();
    check(['Top', 'Right', 'Bottom', 'Left'].every((side) => ruled('#welcome', side)) && box.right - x.right < 20 && x.top - box.top < 20
      && welcome.textContent.includes('View, Extract, Compress files.'), 'shell: the frame has a solid border, [x] at its top right, and says what the page does');
    welcome.click();
    check(framed(), 'shell: a click inside the frame leaves it open');
    for (const [how, close] of [['[x]', () => d.getElementById('welcome-close').click()], ['a click outside', () => d.querySelector('.motd').click()], ['Escape', () => key('Escape')]]) {
      welcome.hidden = false;
      close();
      check(lined(), `shell: ${how} closes the frame and shows the line`);
    }
    welcome.hidden = false;
    d.getElementById('show-help').click();
    check(lined(), 'shell: help closes the frame');
    check(rules() === '#out' && d.querySelector('#out').getBoundingClientRect().top === 0 && w.getComputedStyle(d.querySelector('.layout')).display === 'grid',
      `shell: help opens on the right, the full height of the page, with a rule between (${rules()})`);
    const fits = () => d.documentElement.scrollWidth <= d.documentElement.clientWidth;
    check(fits() && d.querySelector('#out .help').textContent.startsWith('help <command> or help <group> for more.'),
      `shell: help starts with how to use it, and wraps inside its column (${d.documentElement.scrollWidth})`);
    const helpText = d.querySelector('#out .help').textContent;
    check(helpText.includes('Log an issue or feature request · info · thanks · eula') && !/\binfo\b|\bthanks\b|\beula\b/.test(helpText.split('shell:')[1]),
      'shell: help links info, thanks and eula at the top, not under shell');
    f.style.width = '600px';
    check(fits(), `shell: help wraps on a narrow page (${d.documentElement.scrollWidth})`);
    check(rules() === '.console' && w.getComputedStyle(d.querySelector('.layout')).display !== 'grid',
      `shell: on a narrow page help goes under the prompt, below a rule (${rules()})`);
    f.style.width = '1200px';
    for (const [name, has] of [['info', 'never uploaded'], ['thanks', 'LAME'], ['eula', 'at your own risk']]) {
      type(name);
      await submit();
      check(d.getElementById('out').textContent.startsWith(`> ${name}`) && d.getElementById('out').textContent.includes(has), `shell: ${name}`);
    }
    type('clear');
    await submit();
    check(rules() === '' && d.getElementById('banner').hidden && d.getElementById('choose-folder').hidden && !d.getElementById('out').hasChildNodes(),
      `shell: clear leaves one line and the prompt (${rules()})`);

    type('convert');
    check(popup.hidden, 'shell: no popup until a space follows the command');
    type('convert ');
    check(!popup.hidden && field('to')?.value === 'png' && field('quality').value === '90' && popup.textContent.includes('convert options'),
      'shell: "convert " opens its options popup with the defaults');
    field('quality').value = '70';
    field('quality').dispatchEvent(new w.Event('input'));
    field('width').value = '50%';
    field('width').dispatchEvent(new w.Event('input'));
    field('to').value = 'webp';
    field('to').dispatchEvent(new w.Event('change'));
    check(cmd.value === 'convert webp -q 70 -w 50% ', `shell: the popup writes the flags into the prompt (${cmd.value})`);
    type('convert jpeg -q 30 -h 100');
    check(field('to').value === 'jpeg' && field('quality').value === '30' && field('height').value === '100' && field('width').value === '',
      'shell: typed flags set the fields');
    type('convert -q 500');
    check(popup.querySelector('.popup-errors').textContent.includes('quality must be a whole number from 1 to 100'), 'shell: the popup shows a bad value');
    check(field('quality').value === '500' && field('quality').getAttribute('aria-invalid') === 'true' && !field('to').hasAttribute('aria-invalid'),
      `shell: a bad typed value stays in its field, marked (${field('quality').value})`);
    type('convert -q 50');
    check(field('quality').value === '50' && !field('quality').hasAttribute('aria-invalid') && !popup.querySelector('.popup-errors').textContent,
      'shell: fixing it clears the mark and the error');
    field('quality').value = 'abc';
    field('quality').dispatchEvent(new w.Event('input'));
    check(cmd.value === 'convert -q abc ' && field('quality').getAttribute('aria-invalid') === 'true'
      && popup.querySelector('.popup-errors').textContent.includes("(not 'abc')"), `shell: text in a number field goes to the prompt as typed (${cmd.value})`);
    field('quality').value = '0x20';
    field('quality').dispatchEvent(new w.Event('input'));
    check(cmd.value === 'convert -q 0x20 ' && !field('quality').hasAttribute('aria-invalid'), `shell: 0x hex from the popup (${cmd.value})`);
    type('convert -');
    key('Tab');
    check(hint.textContent === '--quality  --width  --height  --background  --colours  --dither  --no-dither  --frame  --speed  --loop', `shell: Tab lists the flags (${hint.textContent})`);
    type('convert we');
    key('Tab');
    check(cmd.value === 'convert webp ' && field('to').value === 'webp', `shell: Tab completes a value (${cmd.value})`);
    key('Tab');
    check(d.activeElement === field('to'), 'shell: Tab with nothing to complete goes into the popup');
    key('Escape', field('to'));
    check(popup.hidden && d.activeElement === cmd, 'shell: Escape closes the popup');
    type('convert webp -q 70 -w 50% ');
    await submit();
    for (let i = 0; i < 30 && !d.querySelector('#op-convert select'); i++) await sleep(100);
    const sel = d.querySelector('#op-convert select');
    check(popup.hidden && sel?.value === 'webp' && cmd.value === '', 'shell: enter runs convert with the options; the popup closes');
    check(w.location.hash === '#convert?to=webp&quality=70', `shell: the link has the settings, not the resize (${w.location.hash})`);
    type('convert ');
    check(field('quality').value === '70' && field('width').value === '50%' && field('to').value === 'webp',
      'shell: the options stick for the next time');
    type('convert -q 40 ');
    await submit();
    type('convert ');
    check(field('quality').value === '40' && field('width').value === '50%', 'shell: running again changes only what was typed');
    key('Escape');
    sel.value = 'bmp';
    sel.dispatchEvent(new w.Event('change', { bubbles: true }));
    check(w.location.hash === '#convert?to=bmp&quality=40', `shell: a change in the panel updates the link (${w.location.hash})`);
    [...d.querySelectorAll('#op-convert button')].find((b) => b.textContent === 'options').click();
    check(!popup.hidden && field('to').value === 'bmp' && cmd.value === 'convert bmp -q 40 -w 50% ' && d.activeElement === field('to'),
      `shell: the panel's [options] opens the popup with its settings (${cmd.value})`);
    field('quality').value = '90';
    field('quality').dispatchEvent(new w.Event('input'));
    check(cmd.value === 'convert bmp -q 90 -w 50% ', `shell: a value changed back to its default is still written (${cmd.value})`);
    key('Enter', field('quality'));
    await sleep(300);
    type('convert ');
    check(field('quality').value === '90' && popup.hidden === false, 'shell: Enter in a field runs the line');
    type('convert -x 3');
    await submit();
    const out = d.getElementById('out').textContent;
    check(out.includes('convert: unknown option -x') && out.includes("type 'help convert' for its options"), 'shell: a bad option is an error, nothing runs');
    type('help conv');
    key('Tab');
    check(cmd.value === 'help convert ', `shell: Tab completes a command after help (${cmd.value})`);
    type('help arch');
    key('Tab');
    check(cmd.value === 'help archive ', `shell: and a group (${cmd.value})`);
    type('help enc');
    key('Tab');
    check(cmd.value === 'help encode ', `shell: encode, a command and a group, completes once (${cmd.value})`);
    type('reset b');
    key('Tab');
    check(cmd.value === 'reset base64 ' , `shell: reset completes only commands with options (not brotli, bunzip2: ${cmd.value})`);
    type('clear x');
    key('Tab');
    check(cmd.value === 'clear x', 'shell: no completion after a command that takes no words');
    type('sha2');
    key('Tab');
    check(cmd.value === 'sha256sum ' && !popup.hidden && popup.textContent.includes('hash options')
      && [...popup.querySelectorAll('input[type=checkbox]:checked')].map((b) => b.value).join() === 'sha256',
      `shell: an alias completes, and its popup has its words set (${cmd.value})`);
    type('topng -');
    key('Tab');
    check(hint.textContent === '--quality  --width  --height  --background  --colours  --dither  --no-dither  --frame  --speed  --loop' && field('to').value === 'png', `shell: an alias's flags complete (${hint.textContent})`);
    type('help md5sum');
    await submit();
    check(d.getElementById('out').textContent.includes('hash - Checksums') && d.getElementById('out').textContent.includes('md5sum (hash md5)'),
      'shell: help <alias> shows the command, which lists its aliases');
    type('help convert');
    await submit();
    check(d.getElementById('out').textContent.includes('-q, --quality <1-100>'), 'shell: help convert lists the options');
    type('encode ');
    check(!popup.hidden && d.getElementById('opt-encode-format')?.value === 'base32', 'shell: encode has a popup too');
    type('brotli ');
    check(popup.hidden, 'shell: no popup for a command without options');
    type('zip photos -0');
    await submit();
    for (let i = 0; i < 30 && !d.querySelector('#op-zip input'); i++) await sleep(100);
    const [zn, zc] = d.querySelectorAll('#op-zip input');
    check(zn?.value === 'photos.zip' && zc && !zc.checked, `shell: zip photos -0 sets the name and the box (${zn?.value})`);
    type('zip ');
    check(d.getElementById('opt-zip-name')?.value === 'photos.zip' && !d.getElementById('opt-zip-compress').checked,
      "shell: zip's popup starts from its panel");
    d.getElementById('opt-zip-compress').checked = true;
    d.getElementById('opt-zip-compress').dispatchEvent(new w.Event('change'));
    check(cmd.value === 'zip photos.zip --compress ', `shell: zip's popup writes the line (${cmd.value})`);
    type('hash md5 sha1');
    await submit();
    for (let i = 0; i < 30 && !d.querySelector('#op-hash input[type=checkbox]'); i++) await sleep(100);
    const hon = [...d.querySelectorAll('#op-hash input[type=checkbox]')].filter((b) => b.checked).length;
    type('hash ');
    const set = [...popup.querySelectorAll('input[type=checkbox]')].filter((b) => b.checked).map((b) => b.value).join();
    check(hon === 2 && set === 'md5,sha1', `shell: hash md5 sha1 ticks those, and the popup shows them (${hon}, ${set})`);
    type('xxd -u');
    await submit();
    for (let i = 0; i < 30 && !d.querySelector('#op-hex'); i++) await sleep(100);
    check(d.querySelector('#op-hex') && w.location.hash === '#hex?upper=1' && d.getElementById('out').textContent.startsWith('> xxd -u'),
      `shell: xxd -u runs hex -u, echoed as typed (${w.location.hash})`);
    // open: a dropped file goes on to the op that reads it; `open <name>`; a file nothing reads stays.
    const out2 = () => d.getElementById('out').textContent;
    const dropFiles = async (...files) => {
      const dt = new w.DataTransfer();
      for (const x of files) dt.items.add(x);
      w.dispatchEvent(new w.DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
      await sleep(600);
    };
    const tgz = new w.File([await fx2('pax.tar.gz')], 'backup.dat');
    type('open');
    await submit();
    check(d.querySelector('#op-open') && out2().includes('it opens in the command that reads it'), 'shell: open shows its panel');
    await dropFiles(tgz);
    check(d.querySelector('#out #op-untar') && out2().startsWith('> open') && out2().includes('backup.dat: tar archive, gzip-compressed -> untar')
      && w.location.hash === '#untar', `shell: a file dropped while open runs opens in untar (${out2().slice(0, 80)})`);
    await dropFiles(new w.File(['just some notes\n'], 'notes.txt'));
    check(d.querySelector('#out #op-zip'), 'shell: after open hands a file on, drops route as usual (a text file to zip)');
    type('open notes.txt');
    await submit();
    await sleep(300);
    check(d.querySelector('#out #op-open') && out2().includes('notes.txt: ASCII text') && out2().includes('No command here opens it'),
      `shell: open <name> of a file nothing reads stays in open's panel (${out2().slice(0, 80)})`);
    type('open backup.dat');
    await submit();
    await sleep(300);
    check(d.querySelector('#out #op-untar') && out2().startsWith('> open backup.dat'), 'shell: open <name> opens a file on the list');
    type('open nosuch.zip');
    await submit();
    check(out2().includes("open: no file 'nosuch.zip' on the list"), 'shell: open <name> of a file not on the list is an error');
    type('open back');
    key('Tab');
    check(cmd.value === 'open backup.dat ', `shell: Tab completes a file name after open (${cmd.value})`);
    type('file');
    await submit();
    for (let i = 0; i < 30 && d.querySelectorAll('#op-file tbody tr').length < 2; i++) await sleep(100);
    await sleep(300);
    const frows = [...d.querySelectorAll('#op-file tbody tr')].map((r) => r.textContent);
    check(frows.some((r) => r.includes('backup.dat') && r.includes('tar archive, gzip-compressed') && r.endsWith('untar'))
      && frows.some((r) => r.includes('notes.txt') && r.includes('ASCII text') && r.endsWith('-')),
      `shell: file describes every file on the list (${frows.join(' | ')})`);
    [...d.querySelectorAll('#op-file button')].find((b) => b.textContent === 'untar')?.click();
    await sleep(300);
    check(d.querySelector('#out #op-untar') && out2().startsWith('> open backup.dat'), "shell: file's opens-with button runs open <path>");

    // An animated GIF opens in convert, with frames offered; a layered file in frames, with convert offered.
    const until = async (cond) => { for (let i = 0; i < 50 && !cond(); i++) await sleep(100); return cond(); };
    const offer = (name) => [...d.querySelectorAll('#out > .muted button')].find((b) => b.textContent === name);
    type('open');
    await submit();
    await dropFiles(new w.File([await fx2('img/frames.gif')], 'dance.gif'));
    await until(() => offer('frames'));
    check(d.querySelector('#out #op-convert') && out2().includes('animated -> convert') && out2().includes('or: frames (its frames as separate images)'),
      `shell: open puts an animated GIF in convert and offers frames (${out2().slice(0, 160)})`);
    offer('frames')?.click();
    await until(() => d.querySelector('#op-frames')?.textContent.includes('5 frames'));
    check(d.querySelector('#out #op-frames')?.textContent.includes('dance.gif: GIF, 5 frames') && out2().startsWith('> frames'), 'shell: the offered command opens the file');
    type('open');
    await submit();
    await dropFiles(new w.File([await fx2('img/layers.psd')], 'poster.psd'));
    await until(() => d.querySelector('#op-frames')?.textContent.includes('5 layers'));
    check(d.querySelector('#out #op-frames')?.textContent.includes('poster.psd: Photoshop, 5 layers') && out2().includes('-> frames') && offer('convert'),
      `shell: open puts a layered file in frames and offers convert (${out2().slice(0, 160)})`);
    type('file');
    await submit();
    const opensWith = (name) => [...d.querySelectorAll('#op-file tbody tr')].find((r) => r.textContent.startsWith(name))?.lastElementChild;
    await until(() => opensWith('poster.psd')?.textContent);
    check(opensWith('dance.gif')?.textContent === 'convert, frames' && opensWith('poster.psd')?.textContent === 'frames, convert',
      `shell: file lists both commands (${opensWith('dance.gif')?.textContent} | ${opensWith('poster.psd')?.textContent})`);
    [...opensWith('dance.gif').querySelectorAll('button')][1]?.click();
    await until(() => d.querySelector('#out #op-frames')?.textContent.includes('dance.gif'));
    check(d.querySelector('#out #op-frames')?.textContent.includes('dance.gif: GIF, 5 frames'), "shell: file's second button opens the file in that command");

    // No command running: a dropped file brings up the commands that can take it.
    const menu = () => [...d.querySelectorAll('#out .help button.cmd')].map((b) => b.textContent);
    type('clear');
    await submit();
    [...d.querySelectorAll('#files .actions button')].find((b) => b.textContent === 'clear').click();
    await dropFiles(new w.File([await fx2('pax.tar.gz')], 'backup.dat'));
    await until(() => menu().length);
    check(menu()[0] === 'untar' && menu().includes('zip') && menu().includes('gunzip') && !menu().includes('unzip') && !menu().includes('convert')
      && out2().startsWith('backup.dat: tar archive, gzip-compressed') && ruled('#out', 'Left') && w.location.hash === '',
      `shell: a file dropped with no command running lists the commands for it, the one that opens it first (${menu()})`);
    [...d.querySelectorAll('#out .help button.cmd')].find((b) => b.textContent === 'gunzip').click();
    await until(() => d.querySelector('#op-gunzip')?.textContent.includes('backup.dat'));
    check(d.querySelector('#out #op-gunzip')?.textContent.includes('backup.dat'), 'shell: a command picked there gets the file');
    type('clear');
    await submit();
    await dropFiles(new w.File(['one\n'], 'one.txt'));
    await until(() => menu().includes('gzip'));
    const single = menu().includes('gzip');
    await dropFiles(new w.File(['two\n'], 'two.txt'));
    await until(() => !menu().includes('gzip'));
    check(single && out2().startsWith('2 files') && menu().includes('zip') && !menu().includes('gzip'), `shell: another file joins it, and the commands for one file go (${menu()})`);
    [...d.querySelectorAll('#files .file:not(.muted)')].find((r) => r.textContent.includes('two.txt')).querySelector('.actions button').click();
    await until(() => menu().includes('gzip'));
    check(out2().startsWith('one.txt') && menu().includes('gzip'), 'shell: a file taken off the list leaves the menu too');
    type('help');
    await submit();
    type('base64 -w 0');
    await submit();
    await until(() => d.querySelector('#op-base64')?.textContent.includes('one.txt'));
    check(d.querySelector('#out #op-base64')?.textContent.includes('one.txt') && out2().startsWith('> base64 -w 0'), 'shell: a typed command gets the waiting file too');
    type('base64 -w 76');
    await submit();
    type('clear');
    await submit();
    d.querySelector('#files .file:not(.muted) .name').click();
    await until(() => menu().length);
    const clicked = menu().length > 0;
    [...d.querySelectorAll('#files .actions button')].find((b) => b.textContent === 'clear').click();
    check(clicked && !d.getElementById('out').hasChildNodes(), 'shell: a clicked name lists its commands; clearing the files closes the list');

    // A split file: its parts are joined for the command that reads it.
    const whole = await fx2('hand.7z'), third = Math.ceil(whole.size / 3);
    const part = (n, name = 'pack.7z') => new w.File([whole.slice((n - 1) * third, n * third)], `${name}.00${n}`);
    const clearFiles = () => [...d.querySelectorAll('#files .actions button')].find((b) => b.textContent === 'clear')?.click();
    const opened = () => d.querySelector('#out #op-un7z')?.textContent || '';
    await dropFiles(part(3), part(1));
    await until(() => menu().length);
    check(out2().includes('pack.7z is split, and not all of it is here: add .002 too.') && !menu().includes('un7z'), `shell: a split file with a part missing (${out2().slice(0, 120)})`);
    await dropFiles(part(2));
    await until(() => menu()[0] === 'un7z');
    check(menu()[0] === 'un7z' && menu().includes('hash') && !menu().includes('unzip') && out2().startsWith('pack.7z, in 3 parts: 7-Zip archive'),
      `shell: its parts bring up the command that reads the whole (${menu()} | ${out2().slice(0, 60)})`);
    [...d.querySelectorAll('#out .help button.cmd')].find((b) => b.textContent === 'un7z').click();
    await until(() => opened().includes('pack.7z: 5 files'));
    check(opened().includes('pack.7z: 5 files') && d.querySelectorAll('#op-un7z tbody tr').length === 5, `shell: un7z opens the joined parts (${opened().slice(0, 120)})`);
    await dropFiles(part(1, 'late.7z'));
    await until(() => opened().includes('late.7z.001'));
    const early = opened().includes('late.7z.001: 7z file is cut off, or a part of it is missing');
    await dropFiles(part(3, 'late.7z'));
    await until(() => out2().includes('add .002 too'));
    const gap = out2().includes('late.7z is split, and not all of it is here: add .002 too.') && !!d.querySelector('#out #op-un7z');
    await dropFiles(part(2, 'late.7z'));
    await until(() => opened().includes('late.7z: 5 files'));
    check(early && gap && opened().includes('late.7z: 5 files'), `shell: parts that come one at a time, with un7z running (${early}, ${gap}, ${opened().slice(0, 120)})`);
    type('open pack.7z.002');
    await submit();
    await until(() => opened().includes('pack.7z: 5 files'));
    check(out2().includes('pack.7z: 7-Zip archive') && opened().includes('pack.7z: 5 files'), `shell: open with one part's name opens the whole (${out2().slice(0, 120)})`);
    type('hash sha256');
    await submit();
    await dropFiles(part(1, 'late.7z'));
    check(d.querySelector('#out #op-hash')?.textContent.includes('late.7z.001'), 'shell: a command that takes any file gets the parts as they are');
    clearFiles();
    type('clear');
    await submit();
    // A RAR set, and one with its older names.
    const rarParts4 = await Promise.all([1, 2, 3].map((n) => fx2(`rar-set4.part${n}.rar`)));
    const unrarred = () => d.querySelector('#out #op-unrar')?.textContent || '';
    const rarPart = (n, name) => new w.File([rarParts4[n]], name);
    await dropFiles(rarPart(2, 'pics.part3.rar'), rarPart(0, 'pics.part1.rar'));
    await until(() => out2().includes('add .part2.rar too'));
    const rarGap = out2().includes('pics.rar is split, and not all of it is here: add .part2.rar too.') && !menu().includes('unrar');
    await dropFiles(rarPart(1, 'pics.part2.rar'));
    await until(() => menu()[0] === 'unrar');
    check(rarGap && menu()[0] === 'unrar' && menu().includes('hash') && out2().startsWith('pics.rar, in 3 parts: RAR archive, version 4, 1 file, stored, in 3 parts'), `shell: a RAR set is joined (${rarGap}, ${menu()} | ${out2().slice(0, 90)})`);
    [...d.querySelectorAll('#out .help button.cmd')].find((b) => b.textContent === 'unrar').click();
    await until(() => unrarred().includes('pics.rar: 1 file'));
    const rarWhole = unrarred();
    // Its first part may be a self-extracting .exe, which alone goes to unrar too.
    await dropFiles(new w.File([await fx2('sfx-set.part1.exe')], 'self.part1.exe'));
    await until(() => unrarred().includes('the next part is missing'));
    const exeAlone = unrarred();
    await dropFiles(rarPart(1, 'self.part2.rar'), rarPart(2, 'self.part3.rar'));
    await until(() => unrarred().includes('self.rar: 1 file'));
    check(exeAlone.includes("Inside a program, which isn't run") && unrarred().includes('self.rar: 1 file') && unrarred().includes('in 3 parts'), `shell: a RAR set that starts with an .exe (${exeAlone.slice(0, 120)} | ${unrarred().slice(0, 120)})`);
    await dropFiles(rarPart(0, 'old.rar'));
    await until(() => unrarred().includes('the next part is missing'));
    const rarAlone = unrarred();
    await dropFiles(rarPart(2, 'old.r01'), rarPart(1, 'old.r00'));
    await until(() => unrarred().includes('in 3 parts'));
    check(rarWhole.includes('pics.rar: 1 file') && rarWhole.includes('in 3 parts') && rarAlone.includes('part 1 of a set, the next part is missing: add it too') && unrarred().includes('old.rar: 1 file') && unrarred().includes('in 3 parts'),
      `shell: unrar opens a RAR set, old names too (${rarWhole.slice(0, 90)} | ${rarAlone.slice(0, 120)} | ${unrarred().slice(0, 90)})`);
    clearFiles();
    type('clear');
    await submit();
    // A split zip: its .zip comes last, and says how many parts there are.
    const split = (await (await fetch('/fixtures/manifest.json')).json()).splitZips.find((z) => z.name === 'split'), count = split.parts.length;
    const zipParts4 = await Promise.all(split.parts.map(fx2));
    const zipPart = (n, name = 'pics') => new w.File([zipParts4[n]], split.parts[n].replace('split', name));
    const unzipped = () => d.querySelector('#out #op-unzip')?.textContent || '';
    await dropFiles(zipPart(0));
    await until(() => out2().includes('add .zip too'));
    const noEnd = out2().includes('pics.zip is split, and not all of it is here: add .zip too.');
    await dropFiles(zipPart(count - 1));
    await until(() => out2().includes('add .z02'));
    const noMiddle = out2().includes('not all of it is here: add .z02') && !menu().includes('unzip');
    await dropFiles(...zipParts4.slice(1, -1).map((_, i) => zipPart(i + 1)));
    await until(() => menu()[0] === 'unzip');
    check(noEnd && noMiddle && menu()[0] === 'unzip' && out2().startsWith(`pics.zip, in ${count} parts: Zip archive, `), `shell: a split zip is joined (${noEnd}, ${noMiddle}, ${menu()} | ${out2().slice(0, 90)})`);
    [...d.querySelectorAll('#out .help button.cmd')].find((b) => b.textContent === 'unzip').click();
    await until(() => unzipped().includes('pics.zip: '));
    const zipWhole = unzipped();
    await dropFiles(zipPart(count - 1, 'late'));
    await until(() => unzipped().includes('add the others too'));
    const zipAlone = unzipped();
    await dropFiles(...zipParts4.slice(0, -1).map((_, i) => zipPart(i, 'late')));
    await until(() => unzipped().includes(`In ${count} parts`));
    check(zipWhole.includes(`In ${count} parts`) && zipAlone.includes(`late.zip: this is the last of the ${count} parts of a split zip`) && unzipped().includes('late.zip: '),
      `shell: unzip opens a split zip (${zipWhole.slice(0, 90)} | ${zipAlone.slice(0, 120)} | ${unzipped().slice(0, 90)})`);
    clearFiles();
    type('clear');
    await submit();
    const notSplit = await fx2('infozip.zip');
    await dropFiles(new w.File([notSplit], 'x.zip'), new w.File([zipParts4[0]], 'x.z01'));
    await until(() => menu().length);
    check(out2().startsWith('2 files') && !out2().includes('is split'), `shell: a whole zip beside a stray .z01 isn't joined (${out2().slice(0, 60)})`);
    clearFiles();
    type('clear');
    await submit();
    // The cabs of a set, which their headers name. Those that are here open, and a gap is named.
    const cabs = (await (await fetch('/fixtures/manifest.json')).json()).cabs.sets[0].parts;
    const cabBlobs = await Promise.all(cabs.map(fx2));
    const cab = (n) => new w.File([cabBlobs[n]], cabs[n]);
    const uncabbed = () => d.querySelector('#out #op-uncab')?.textContent || '';
    await dropFiles(cab(3), cab(0));
    await until(() => out2().includes('not all of it is here'));
    const cabGap = out2().includes(`these are of one set, and not all of it is here: add ${cabs[1]} too.`) && !menu().includes('uncab');
    await dropFiles(cab(2), cab(1));
    await until(() => menu()[0] === 'uncab');
    check(cabGap && menu()[0] === 'uncab' && menu().includes('hash') && out2().startsWith(`${cabs[0]}, in 4 parts: Microsoft Cabinet archive (.cab), `), `shell: a set of cabs is joined (${cabGap}, ${menu()} | ${out2().slice(0, 90)})`);
    [...d.querySelectorAll('#out .help button.cmd')].find((b) => b.textContent === 'uncab').click();
    await until(() => uncabbed().includes('in 4 parts'));
    const cabWhole = uncabbed();
    clearFiles();
    await dropFiles(cab(1));
    await until(() => uncabbed().includes('part 2 of a set'));
    const cabAlone = uncabbed();
    await dropFiles(cab(0));
    await until(() => uncabbed().includes('parts 1 to 2'));
    const cabTwo = uncabbed();
    await dropFiles(cab(3), cab(2));
    await until(() => uncabbed().includes('in 4 parts'));
    check(cabWhole.includes('MSZIP, in 4 parts') && cabAlone.includes(`part 2 of a set (${cabs[0]} before it, ${cabs[2]} after it: add them too)`)
      && cabTwo.includes(`parts 1 to 2 of a set (${cabs[2]} after it: add it too)`) && uncabbed().includes('MSZIP, in 4 parts'),
      `shell: uncab opens a set of cabs, as they come (${cabWhole.slice(0, 90)} | ${cabAlone.slice(0, 160)} | ${cabTwo.slice(0, 160)} | ${uncabbed().slice(0, 90)})`);
    clearFiles();
    type('clear');
    await submit();
    await dropFiles(new w.File(['not a rar'], 'x.r00'));
    await until(() => menu().length);
    check(menu().includes('hash') && !out2().includes('is split'), `shell: a file that only has a part's name isn't taken for one (${out2().slice(0, 60)})`);
    clearFiles();
    type('clear');
    await submit();
    const zipped = await fx2('img/frames.gif');
    await dropFiles(new w.File([zipped], 'scan.gif.001'), new w.File([zipped], 'scan.gif.002'));
    await until(() => menu().length);
    check(out2().startsWith('2 files') && !menu().includes('convert'), `shell: two whole files with numbers aren't joined (${out2().slice(0, 60)})`);
    clearFiles();
    type('clear');
    await submit();

    type('hash md5 sha1');
    await submit();
  } finally {
    f.remove();
  }
  await new Promise((r) => setTimeout(r, 100));

  // What that visit kept (the names and the resize aren't), then a second visit.
  const kept = JSON.parse(localStorage.getItem('zipmedia') || '{}');
  check(JSON.stringify(kept.options) === '{"zip":"-0","hex":"--upper","convert":"bmp","hash":"md5 sha1"}' && kept.history?.at(-1) === 'hash md5 sha1',
    `shell: settings and history kept for the next visit (${JSON.stringify(kept.options)}, ${kept.history?.at(-1)})`);
  kept.options.encode = 'nosuch';   // no longer valid: dropped
  kept.options.tar = 'mine -H ustar'; // the name isn't remembered
  localStorage.setItem('zipmedia', JSON.stringify(kept));
  const g = document.createElement('iframe');
  const loaded2 = new Promise((r) => { g.onload = r; });
  g.src = '/public/index.html';
  document.body.append(g);
  await loaded2;
  try {
    const w = g.contentWindow, d = g.contentDocument;
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    for (let i = 0; i < 50 && !d.getElementById('opts'); i++) await sleep(100);
    const cmd = d.getElementById('cmd');
    const type = (text) => { cmd.value = text; cmd.dispatchEvent(new w.Event('input')); };
    const run = async (text) => { type(text); d.getElementById('prompt').requestSubmit(); await sleep(300); };
    const val = (id) => d.getElementById(id)?.value;
    type('convert ');
    check(val('opt-convert-to') === 'bmp' && val('opt-convert-quality') === '90' && val('opt-convert-width') === '',
      'shell, next visit: convert starts from the kept settings');
    type('tar ');
    check(val('opt-tar-format') === 'ustar' && val('opt-tar-name') === '', 'shell, next visit: tar -H ustar kept, a saved name ignored');
    type('encode ');
    check(val('opt-encode-format') === 'base32', 'shell, next visit: a saved value that no longer parses is dropped');
    type('');
    cmd.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
    check(cmd.value === 'hash md5 sha1', `shell, next visit: up recalls the last visit's command (${cmd.value})`);
    await run('help convert');
    const out = () => d.getElementById('out').textContent;
    check(out().includes('set:   convert bmp') && out().includes("'reset convert' for the defaults"), 'shell: help <cmd> shows what is set');
    await run('convert');
    await run('reset convert');
    const said = out().includes('convert: options back to the defaults.');
    type('convert ');
    const popupTo = val('opt-convert-to');
    await run('convert');
    check(said && popupTo === 'png' && d.querySelector('#op-convert select')?.value === 'png'
      && !('convert' in JSON.parse(localStorage.getItem('zipmedia')).options),
      `shell: reset convert puts the defaults back in the panel, the popup and storage (${popupTo}, ${localStorage.getItem('zipmedia')})`);
    await run('reset zipp');
    check(out().includes("reset: no command 'zipp'"), 'shell: reset of an unknown command');
    await run('reset');
    type('');
    cmd.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
    check(out().includes('forgot the saved options and the command history.') && localStorage.getItem('zipmedia') === null && cmd.value === '',
      'shell: reset forgets settings and history');
  } finally {
    g.remove();
    clearAll();
  }
  await new Promise((r) => setTimeout(r, 100));
  clearAll();

  // Opened from a link with options, then links followed in the page.
  const k = document.createElement('iframe');
  const loaded3 = new Promise((r) => { k.onload = r; });
  k.src = '/public/index.html#tar?format=gnu&z=0&name=my%20files';
  document.body.append(k);
  await loaded3;
  try {
    const w = k.contentWindow, d = k.contentDocument;
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    for (let i = 0; i < 50 && !d.querySelector('#op-tar input'); i++) await sleep(100);
    const out = () => d.getElementById('out').textContent;
    check(out().startsWith('> tar "my files" --no-gzip -H gnu') && d.querySelector('#op-tar input')?.value === 'my files.tar'
      && w.location.hash === '#tar?gzip=0&format=gnu',
      `shell: a link runs as the line it means; the URL keeps only what's remembered (${out().slice(0, 40)} | ${w.location.hash})`);
    w.location.hash = '#hex?s=-64&u';
    for (let i = 0; i < 30 && !d.querySelector('#op-hex'); i++) await sleep(100);
    await sleep(200);
    check(out().startsWith('> hex --upper -s -64') && w.location.hash === '#hex?upper=1', `shell: a followed link with short flags (${out().slice(0, 30)} | ${w.location.hash})`);
    w.location.hash = '#convert?q=500';
    await sleep(300);
    check(out().startsWith('> convert -q500') && out().includes('quality must be a whole number from 1 to 100'), `shell: a bad link shows the error (${out().slice(0, 60)})`);
    const before = out();
    w.location.hash = '#nosuch?x=1';
    await sleep(300);
    check(out() === before, 'shell: a link to no command is ignored');
    d.getElementById('cmd').value = 'help zip';
    d.getElementById('prompt').requestSubmit();
    await sleep(200);
    check(out().includes('link:  #zip') && w.location.hash === '', `shell: help lists the link; no op running, no hash (${w.location.hash})`);
  } finally {
    k.remove();
    clearAll();
  }
}

/** URLs at the prompt (core/net.js, net/fetch.html), against the test server's /cors/ fixtures. */
async function urlTests() {
  clearAll();
  const f = document.createElement('iframe');
  f.style.width = '1200px';
  f.style.height = '800px';
  const loadedPage = new Promise((r) => { f.onload = r; });
  f.src = '/public/index.html';
  document.body.append(f);
  await loadedPage;
  const w = f.contentWindow, d = f.contentDocument;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (test, ms = 8000) => { for (let t = 0; t < ms && !test(); t += 100) await sleep(100); return test(); };
  for (let i = 0; i < 50 && !d.getElementById('opts'); i++) await sleep(100);
  const cmd = d.getElementById('cmd');
  const type = (text) => { cmd.value = text; cmd.dispatchEvent(new w.Event('input')); };
  const run = async (text) => { type(text); d.getElementById('prompt').requestSubmit(); await sleep(100); };
  const out = () => d.getElementById('out').textContent;
  const listed = () => [...d.querySelectorAll('#files .file:not(.muted) .name')].map((b) => b.title);
  const frames = () => [...d.querySelectorAll('#net .fetch')];
  const state = (i = 0) => frames()[i]?.querySelector('.state').textContent || '';
  const at = (p) => `${location.origin}${p}`;
  try {
    await run(at('/cors/python.zip'));
    const fr = frames()[0]?.querySelector('iframe');
    check(frames().length === 1 && fr?.getAttribute('sandbox') === 'allow-scripts' && fr.getAttribute('src').startsWith('net/fetch.html#')
      && frames()[0].querySelector('.host').textContent === location.host,
      `URL: a pasted URL opens a sandboxed network frame, in view (${fr?.getAttribute('sandbox')}, ${fr?.getAttribute('src')})`);
    check(out().startsWith(`> ${at('/cors/python.zip')}`), `URL: the line is echoed (${out().slice(0, 120)})`);
    const inMenu = (id) => [...d.querySelectorAll('#out .help button.cmd')].find((b) => b.textContent === id);
    await until(() => inMenu('unzip'));
    check(inMenu('unzip') && out().startsWith('> http') && out().includes('opens it:'), `URL: with no command running, the file's commands are listed (${out().slice(0, 200)})`);
    inMenu('unzip')?.click();
    await until(() => d.querySelector('#op-unzip') && out().includes('hello.txt'));
    check(listed().includes('python.zip') && d.querySelector('#op-unzip') && out().includes('hello.txt') && /^done · .* · disconnected$/.test(state()),
      `URL: the fetched zip goes on the list and opens in unzip (${listed()}, ${state()})`);
    const got = (await import('/public/core/net.js')).isUrl;
    check(got('https://example.com/a.zip') && got('HTTP://x.org') && !got('ftp://x.org/a') && !got('https://') && !got('example.com/a.zip'),
      'URL: isUrl takes http(s) URLs only');

    await run(at('/fixtures/python.zip')); // no Access-Control-Allow-Origin
    await until(() => state() === 'failed');
    check(state() === 'failed' && frames().length === 2 && out().includes("doesn't let other sites read its files")
      && out().includes('not fetched.')
      && listed().filter((p) => p === 'python.zip').length === 1,
      `URL: a server without CORS fails, saying why, and adds nothing (${state()}: ${out().slice(0, 300)})`);
    await run(at('/cors/nosuch.zip'));
    await until(() => state() === 'failed');
    check(out().includes(`${location.host} said 404`), `URL: a 404 says so (${out().slice(0, 200)})`);

    frames()[0].querySelector('.actions button').click();
    check(frames().length === 2, 'URL: [x] puts a network frame away');

    await run(`open ${at('/cors/pax.tar.gz?cd=backup.dat')}`);
    await until(() => d.querySelector('#op-untar') && out().includes('-> untar'));
    check(listed().includes('backup.dat') && out().startsWith('> open ') && /backup\.dat: .*gzip.* -> untar/.test(out()),
      `URL: open <url> names it from Content-Disposition and opens it in the command that reads it (${out().slice(0, 160)})`);

    await run(`hash ${at('/cors/src/hello.txt')}`);
    await until(() => listed().includes('hello.txt') && state() !== 'connecting …' && state() !== 'downloading …');
    check(d.querySelector('#op-hash') && out().startsWith('> hash http') && listed().includes('hello.txt'),
      `URL: <cmd> <url> runs the command with the fetched file (${listed()})`);

    type(`zip ${at('/cors/src/hello.txt')} `);
    const name = d.getElementById('opt-zip-name');
    check(name && name.value === '', `URL: a URL on the line isn't taken as an option (${name?.value})`);
    name.value = 'mine';
    name.dispatchEvent(new w.Event('input'));
    check(cmd.value === `zip mine ${at('/cors/src/hello.txt')} `, `URL: the popup keeps the URL on the line (${cmd.value})`);
    type('');

    await run('ftp://example.com/a.zip');
    check(out().includes('command not found'), 'URL: only http(s) is fetched');

    const had = listed();
    d.querySelector('#files .file:not(.muted) .name').click();
    await until(() => d.querySelector('#file-view .viewer:not([hidden])'));
    await sleep(300);
    const viewed = !!d.querySelector('#file-view .viewer:not([hidden])') && frames().length > 0;
    await run('cls');
    check(viewed && !d.querySelector('#file-view .viewer:not([hidden])') && !frames().length && out() === '' && !d.querySelector('.file.picked'),
      `shell: cls closes the output, the viewer and finished network frames (${frames().length})`);
    check(had.length > 0 && listed().join() === had.join(), `shell: cls keeps the file list (${listed()})`);
    cmd.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
    check(cmd.value === 'cls', `shell: cls keeps the command history (${cmd.value})`);
  } finally {
    f.remove();
    clearAll();
  }
}

/** Pasting files, pictures and URLs (app.js, core/clipboard.js), and [copy] on made files. */
async function clipboardTests() {
  clearAll();
  const f = document.createElement('iframe');
  f.style.width = '1200px';
  f.style.height = '800px';
  const loadedPage = new Promise((r) => { f.onload = r; });
  f.src = '/public/index.html';
  document.body.append(f);
  await loadedPage;
  const w = f.contentWindow, d = f.contentDocument;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (test, ms = 8000) => { for (let t = 0; t < ms && !test(); t += 50) await sleep(50); return test(); };
  await until(() => d.getElementById('opts'));
  const cmd = d.getElementById('cmd');
  const out = () => d.getElementById('out').textContent;
  const hint = () => d.getElementById('hint').textContent;
  const listed = () => [...d.querySelectorAll('#files .file:not(.muted) .name')].map((b) => b.title);
  const run = async (text) => { cmd.value = text; cmd.dispatchEvent(new w.Event('input')); d.getElementById('prompt').requestSubmit(); await sleep(100); };
  /** Paste on `target`; whether the page took it (its default was prevented). */
  const paste = (target, { files = [], text, html } = {}) => {
    const dt = new w.DataTransfer();
    if (text != null) dt.setData('text/plain', text);
    if (html != null) dt.setData('text/html', html);
    for (const x of files) dt.items.add(x);
    const e = new w.Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(e, 'clipboardData', { value: dt }); // Firefox's ClipboardEvent constructor doesn't take one
    return !target.dispatchEvent(e);
  };
  const c = new OffscreenCanvas(6, 4);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#f00';
  ctx.fillRect(0, 0, 6, 4);
  const png = await c.convertToBlob({ type: 'image/png' });
  const shot = (o) => new w.File([png], 'image.png', { type: 'image/png', ...o });
  const made = () => [...d.querySelectorAll('#out .products .file:not(.muted)')];
  const btn = (row, text) => [...row.querySelectorAll('button')].find((b) => b.textContent === text);
  const press = (text) => [...d.querySelectorAll('#out button')].find((b) => b.textContent === text).click();
  const said = () => d.querySelector('#out .products > div:last-child').textContent;
  try {
    check(paste(cmd, { files: [shot()] }), 'paste: a picture is taken with the focus at the prompt');
    await until(() => out().includes('choose what to do'));
    check(listed().join() === 'pasted-1.png' && out().includes('pasted-1.png: PNG image, 6 × 4') && hint() === '' && d.getElementById('welcome').hidden,
      `paste: a screenshot is listed as pasted-1.png, with the commands for it (${listed()} | ${out().slice(0, 80)} | ${hint()})`);
    paste(d.body, { files: [shot()], html: '<img src="https://example.com/a.gif">' });
    await until(hint);
    check(listed().join() === 'pasted-1.png,pasted-2.png' && hint().startsWith('pasted-2.png: a copied image is a new PNG'),
      `paste: an image copied from a page gets the next number, and a note of what it lost (${listed()} | ${hint()})`);
    check(!paste(cmd, { files: [shot()], text: 'two words' }) && !paste(cmd, { text: 'two words' }) && !paste(cmd, { text: 'zip\n' }) && !paste(d.body, { text: ' \n' }) && listed().length === 2,
      'paste: text with a picture of itself (Word, Excel) stays text in a field, and so does plain text');
    check(paste(cmd, { files: [shot()], text: 'https://example.com/a.png' }) && await until(() => listed().length === 3),
      "paste: a picture that comes with its address is taken");
    paste(d.body, { files: [shot({ lastModified: 1e12 }), new w.File(['a\n'], 'a.txt'), new w.File(['b\n'], 'b.txt')], text: 'image.png\na.txt\nb.txt' });
    await until(() => listed().length === 6);
    check(listed().slice(3).join() === 'image.png,a.txt,b.txt', `paste: copied files keep their names, even image.png (${listed()})`);

    cmd.value = '';
    check(paste(d.body, { text: 'https://example.com/a.zip\nhttps://example.com/b.zip\n' }) && cmd.value === 'https://example.com/a.zip https://example.com/b.zip'
      && d.activeElement === cmd && !d.querySelector('#net .fetch'), `paste: URLs go to the prompt on one line, and nothing is fetched yet (${cmd.value})`);
    cmd.value = 'hash ';
    cmd.setSelectionRange(5, 5);
    paste(cmd, { text: 'https://example.com/a.zip' });
    check(cmd.value === 'hash https://example.com/a.zip', `paste: a URL goes in at the cursor (${cmd.value})`);

    // Text as a file. The names carry on from the pictures'.
    const { textKind, oneHash } = await import('/public/lib/textkind.js');
    const sha = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad', md5 = '900150983cd24fb0d6963f7d28e17f72';
    const b64 = btoa(Array.from({ length: 120 }, (_, i) => String.fromCharCode(i * 7 % 256)).join(''));
    const kinds = [
      ['svg', '<svg viewBox="0 0 1 1"/>'], ['svg', '<?xml version="1.0"?>\n<!-- a -->\n<svg xmlns="http://www.w3.org/2000/svg"/>'],
      ['uu', 'begin 644 a.txt\n#86)C\n`\nend'], ['uu', 'Here it is:\n\nbegin 644 a.txt\n#86)C\n`\nend'],
      ['hex', '00000000: 6162 63                                  abc'], ['hex', '00000000  61 62 63                                          |abc|'],
      ['hex', '48 65 6c 6c 6f'], ['hex', '48656c6c\n6f0a'],
      ['b64', 'aGVsbG8='], ['b64', b64], ['b64', b64.replace(/.{76}/g, '$&\r\n')], ['b64', 'data:image/png;base64,iVBORw0KGgo='],
      ['sha256', `${sha}  abc.txt\n${sha} *b c.txt\n`], ['md5', `MD5 (abc.txt) = ${md5}`], ['sfv', '; made by me\nabc.txt 352441C2\n'],
      [null, 'hello world'], [null, 'HelloWorld'], [null, 'deadbeef'], [null, '2024 2025 2026'], [null, 'added facade'], [null, 'report.pdf 20240101'],
      [null, 'one\ntwo\nthree'], [null, 'public/lib/magic.js'], [null, `${sha}  abc.txt\nand some words`], [null, ''],
      [null, '<p><svg></svg></p>'], [null, '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----'],
    ];
    const wrong = kinds.filter(([want, text]) => textKind(text) !== want).map(([want, text]) => `${JSON.stringify(text.slice(0, 40))}: ${textKind(text)}, not ${want}`);
    check(!wrong.length, `paste: textKind tells base64, hex, uuencoded, SVG and checksum lists from words (${wrong.join(' | ')})`);
    check(oneHash(` ${md5.toUpperCase()}\n`) === md5 && oneHash(`sha256:${sha}`) === sha && oneHash(md5.replace(/..(?=.)/g, '$&:')) === md5
      && oneHash(`sha1:${sha}`) === null && oneHash('352441c2') === null && oneHash(`${md5} a`) === null, 'paste: oneHash reads a hash, with its tag or colons');

    /** Paste text and wait for its file; [taken, its name on the list]. */
    const pasteFile = async (target, text) => {
      const n = listed().length, took = paste(target, { text });
      await until(() => listed().length > n, 2000);
      return [took, listed().length > n ? listed().at(-1) : 'nothing'].join();
    };
    cmd.value = '';
    check(await pasteFile(d.body, 'two words') === 'true,pasted-4.txt' && await pasteFile(cmd, 'two\nlines') === 'true,pasted-5.txt',
      `paste: words outside a field, and several lines at the prompt, are a .txt (${listed().slice(6)})`);
    check(await pasteFile(cmd, 'aGVsbG8=') === 'true,pasted-6.b64', `paste: one line of base64 is taken at an empty prompt (${listed().at(-1)})`);
    cmd.value = 'unbase64 ';
    check(!paste(cmd, { text: 'aGVsbG8=' }) && await pasteFile(cmd, 'data:text/plain;base64,aGVsbG8=') === 'true,pasted-7.b64' && cmd.value === 'unbase64 ',
      `paste: after a command it's left alone, but a data: URL is a file (${listed().at(-1)})`);
    cmd.value = '';
    await pasteFile(d.body, '<?xml version="1.0" encoding="utf-16"?><svg width="6" height="4"/>');
    await until(() => hint().includes('xmlns'));
    check(listed().at(-1) === 'pasted-8.svg' && hint().startsWith('pasted-8.svg: added the xmlns'), `paste: an SVG without its namespace gets one, and a note (${listed().at(-1)} | ${hint()})`);

    cmd.value = 'zip';
    check(!paste(cmd, { text: md5 }) && paste(d.body, { text: `MD5:${md5}` }) && cmd.value === `hash --check ${md5}`, `paste: a hash goes to the prompt, to check files against (${cmd.value})`);
    cmd.value = '';
    await run('hash');
    await until(() => d.querySelector('#op-hash input[size]'));
    const expect = d.querySelector('#op-hash input[size]');
    check(!paste(expect, { text: md5 }) && !paste(expect, { text: 'two\nlines' }), "paste: text stays in an op's own field");

    await run('unbase64');
    await until(() => d.querySelector('#op-unbase64 button'));
    await pasteFile(d.body, b64);
    await until(() => out().includes('pasted-9') && !([...d.querySelectorAll('#op-unbase64 button')].find((b) => b.textContent === 'Decode')?.disabled ?? true));
    press('Decode');
    check(await until(() => made().length) && made()[0].textContent.startsWith('pasted-9.bin'), `paste: with unbase64 running, pasted base64 goes to it (${made()[0]?.textContent})`);

    // The [paste] button. Its read() is a stand-in too.
    const button = d.getElementById('paste');
    check(button.hidden === !w.navigator.clipboard?.read, 'paste button: shown if the browser can read the clipboard');
    let holds = null;
    Object.defineProperty(w.navigator, 'clipboard', { configurable: true, value: { read: async () => { if (!Array.isArray(holds)) throw holds; return holds; } } });
    const item = (parts) => new w.ClipboardItem(Object.fromEntries(Object.entries(parts).map(([type, x]) => [type, new w.Blob([x], { type })])));
    const pressPaste = async (what, test) => { holds = what; button.click(); return until(test, 3000); };
    await pressPaste([item({ 'image/png': png, 'text/html': '<img src="a.gif">' })], () => hint().startsWith('pasted-10.png'));
    check(listed().at(-1) === 'pasted-10.png' && hint().includes('a copied image is a new PNG'), `paste button: a picture (${listed().at(-1)} | ${hint()})`);
    await pressPaste([item({ 'text/plain': '48 65 6c 6c 6f' })], () => listed().at(-1) === 'pasted-11.hex');
    check(listed().at(-1) === 'pasted-11.hex', `paste button: text is a file (${listed().at(-1)})`);
    await pressPaste([item({ 'text/plain': 'https://example.com/a.zip' })], () => cmd.value);
    check(cmd.value === 'https://example.com/a.zip' && !d.querySelector('#net .fetch'), `paste button: a URL goes to the prompt (${cmd.value})`);
    await pressPaste([], () => hint().includes('no picture or text'));
    check(hint().startsWith('paste: no picture or text on the clipboard'), `paste button: says when there's nothing (${hint()})`);
    await pressPaste(new w.DOMException('no', 'NotAllowedError'), () => hint().includes('allow'));
    check(hint() === "paste: the browser didn't allow reading the clipboard.", `paste button: says when the browser refuses (${hint()})`);
    cmd.value = '';

    // Copying. A page can't read the clipboard back without a prompt, so its write() is a stand-in.
    const copied = [];
    let refuse = null;
    Object.defineProperty(w.navigator, 'clipboard', { configurable: true, value: {
      write: async ([item]) => { if (refuse) throw refuse; copied.push(await item.getType(item.types[0])); },
    } });
    check(w.ClipboardItem, 'copy: this browser has ClipboardItem');
    await run('convert gif');
    await until(() => d.querySelector('#op-convert'));
    paste(d.body, { files: [shot()] });
    await until(() => !([...d.querySelectorAll('#op-convert button')].find((b) => b.textContent === 'Convert')?.disabled ?? true));
    press('Convert');
    await until(() => made().length);
    check(listed().at(-1) === 'pasted-12.png' && made()[0]?.textContent.startsWith('pasted-12.gif'), `paste: with convert running, the picture goes to it (${made()[0]?.textContent})`);
    btn(made()[0], 'copy').click();
    await until(() => copied.length);
    await until(() => said().includes('copied'));
    const back = copied[0] && await createImageBitmap(copied[0]);
    check(copied[0]?.type === 'image/png' && back.width === 6 && back.height === 4 && said().startsWith('pasted-12.gif: copied as a PNG'),
      `copy: a GIF goes on the clipboard as a PNG (${copied[0]?.type}, ${said()})`);
    refuse = new Error('not allowed');
    btn(made()[0], 'copy').click();
    await until(() => said().includes('not allowed'));
    check(said() === "pasted-12.gif: can't copy it: not allowed", `copy: a refusal is shown (${said()})`);
    refuse = null;

    await run('base64');
    await until(() => d.querySelector('#op-base64'));
    paste(d.body, { files: [new w.File(['hello'], 'hello.txt')] });
    await until(() => out().includes('hello.txt') && !([...d.querySelectorAll('#op-base64 button')].find((b) => b.textContent === 'Encode')?.disabled ?? true));
    press('Encode');
    await until(() => made().length);
    btn(made()[0], 'copy')?.click();
    await until(() => copied.length === 2);
    check(copied[1]?.type === 'text/plain' && (await copied[1].text()).trim() === 'aGVsbG8=', `copy: base64 is copied as text (${copied[1] && await copied[1].text()})`);

    const { canCopy } = await import('/public/core/clipboard.js');
    const b = (type) => new Blob(['x'], { type });
    check(canCopy('a.png', b('')) && canCopy('a.webp', b('application/octet-stream')) && canCopy('a.txt', b('')) && !canCopy('a.zip', b('application/zip')) && !canCopy('a.tif', b('image/tiff')) && !canCopy('a.bin', b('')),
      'copy: offered for text and the pictures a browser draws, not for a zip or a TIFF');
  } finally {
    f.remove();
    clearAll();
  }
}

setOffloadThreshold(0);
// A stage fails (instead of hanging the runner, which gives up after TIMEOUT) if it takes too long.
const stage = (area, fn, name, ms = 30000) => () => wants(area) && Promise.race([fn(), new Promise((_, no) => setTimeout(() => no(new Error(`${name} timed out`)), ms))]);
run()
  .then(stage('shell', optionsTests, 'optionsTests'))
  .then(stage('shell', async () => storeTests(), 'storeTests'))
  .then(stage('shell', shellTests, 'shellTests', 60000)) // mostly short waits, about 30 s of them
  .then(stage('url', urlTests, 'urlTests'))
  .then(stage('clipboard', clipboardTests, 'clipboardTests'))
  .then(stage('csp', wasmTests, 'wasmTests'))
  .then(stage('csp', workerTests, 'workerTests'))
  .catch((e) => { failed++; log.push(`FAIL exception: ${e && e.stack || e}`); })
  .finally(() => post('/result', JSON.stringify({ failed, log })));
