// Op: PDFs joined, split, reordered or turned (lib/pdfpages.js), in a worker.
//
// The PDFs are the whole list on the left (core/pack.js), in name order, as for `pdf`. Their
// pages count on from one file to the next, so one list of numbers picks and orders them all.
import { packOp } from '../../core/pack.js';
import { streamToBlob } from '../../core/streams.js';
import { offload } from '../../lib/offload.js';
import { fewNames } from '../../lib/image.js';
import { sniffFile } from '../../lib/magic.js';
import { pagePlan, pdfInfo, unpackPdfs } from '../../lib/pdfpages.js';

const byName = new Intl.Collator('en', { numeric: true }).compare; // part-2 before part-10
const count = (n, noun) => `${n} ${noun}${n === 1 ? '' : 's'}`;
const range = (from, n) => (n === 1 ? `${from}` : `${from}-${from + n - 1}`);

/** What was found in each file, with the password that opened it: two files can have different ones, typed one after the other. */
const seen = new WeakMap();

async function inspect(sources, { password } = {}) {
  const files = [], left = [], bad = [];
  let locked = null, opened = false; // opened: the password typed was right for one
  for (const { path, file } of [...sources].sort((a, b) => byName(a.path, b.path))) {
    let known = seen.get(file);
    if (!known) {
      try {
        if (await sniffFile(file) !== 'pdf') known = { other: true };
        else {
          // Most need no password: try without first, so the one typed is only kept for a file that needs it.
          const info = await pdfInfo(file).catch((e) => { if (e.password && password) return null; throw e; });
          known = info ? { info } : { info: await pdfInfo(file, { password }), password };
          if (!info) opened = true;
        }
      } catch (e) {
        if (e.password) { locked ??= { path, wrong: e.password === 'wrong' }; continue; }
        known = { error: e.message };
      }
      seen.set(file, known);
    }
    if (known.other) left.push(path);
    else if (known.error || !known.info.pages) bad.push(`${path}: ${known.error || 'it has no pages'}`);
    else files.push({ path, file, ...known });
  }
  if (opened && locked) Object.assign(locked, { wrong: false, next: true });
  return { files, left, bad, locked };
}

function describe({ files, left, bad, locked }, options) {
  const leftOut = left.length && `left out, not PDFs: ${fewNames(left)}`;
  // A file missing quietly from the result would be worse than stopping.
  if (locked) return { error: `${locked.path} is encrypted: ${locked.wrong ? 'wrong password' : 'type its password'}` };
  if (bad.length) return { error: `can't read ${bad[0]}${bad.length > 1 ? ` (and ${bad.length - 1} more)` : ''}` };
  if (!files.length) return { error: ['needs a PDF or more, has none', leftOut].filter(Boolean).join('; ') };
  let at = 1;
  const where = files.map(({ path, info }) => { const r = range(at, info.pages); at += info.pages; return `${path} ${r}`; });
  const have = files.length === 1 ? `${files[0].path}: ${count(at - 1, 'page')}` : `${count(at - 1, 'page')} in ${files.length} files: ${fewNames(where)}`;
  const plan = pagePlan(files.map((f) => f.info.pages), options);
  if (plan.error) return { error: `${have}; ${plan.error}` };
  const { picked, parts } = plan;
  const whole = picked.length === at - 1 && picked.every((p, i) => p === i);
  const has = (k) => files.filter((f) => f.info[k]).map((f) => f.path);
  const note = (k, text) => has(k).length && `${text} (${fewNames(has(k))})`;
  return {
    text: [
      have,
      `makes ${parts.length > 1 ? `${parts.length} PDFs of ${count(parts[0].length, 'page')}${parts.at(-1).length < parts[0].length ? `, the last of ${parts.at(-1).length}` : ''}`
        : `one PDF of ${whole ? (picked.length === 1 ? 'that page' : 'them all') : count(picked.length, 'page')}`}`,
      options.rotate > 0 && `turned ${options.rotate}°`,
      note('encrypted', "the new file isn't encrypted"),
      note('signed', "a signature doesn't carry over"),
      note('attachments', 'attached files are left out'),
      leftOut,
    ].filter(Boolean).join('; '),
  };
}

const fixName = (name) => `${name.trim().replace(/\.pdf$/i, '') || 'pages'}.pdf`;

export const mount = packOp({
  verb: 'Create PDF',
  defaultName: 'pages',
  field: { option: 'pages', label: 'Pages', placeholder: 'all' },
  fixName,
  inspect,
  describe,
  save: () => ({ mime: 'application/pdf' }),
  async make(_, { name, options, found: { files }, onProgress }) {
    const { parts, picked, error } = pagePlan(files.map((f) => f.info.pages), options);
    if (error) throw new Error(error);
    let done = 0;
    const all = await streamToBlob(offload('pdfpages', new Blob(), { files: files.map((f) => ({ blob: f.file, password: f.password })), parts, turn: Number(options.rotate) || 0 },
      { size: files.reduce((n, f) => n + f.file.size, 0), onBytes: (n) => onProgress(done += n, picked.length) }));
    const made = await unpackPdfs(all);
    const digits = String(made.length).length;
    return made.map((data, i) => ({ name: made.length > 1 ? name.replace(/\.pdf$/, `-${String(i + 1).padStart(digits, '0')}.pdf`) : name, data }));
  },
});
