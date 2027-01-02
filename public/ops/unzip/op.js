// Op: open a zip, list its contents, save single files or extract everything.
// The parts of a split zip (a.z01, …, a.zip) come as one file (joinSplit in app.js).
// Encrypted entries (ZipCrypto, WinZip AES) take the password typed in the panel.
// --names picks the code page of old file names, when the guess is wrong (lib/codepage.js). The password is tried in it too.
import { archiveOp } from '../../core/archive.js';
import { readZip, openEntry, peekEntry } from '../../lib/zip.js';

export const mount = archiveOp({
  noun: 'zip',
  program: 'zip', // self-extracting .exe files
  async open(file, { names = 'auto' } = {}) {
    const page = names === 'auto' ? undefined : names;
    const entries = await readZip(file, { names: page });
    const readAs = entries.find((e) => e.codePage)?.codePage;
    const locked = entries.filter((e) => e.encrypted && !e.dir);
    const kinds = [...new Set(locked.map((e) => e.encryption === 'strong' ? "PKWARE strong encryption, which isn't supported" : e.encryption))];
    const all = locked.length === entries.filter((e) => !e.dir).length;
    const notes = [
      file.partSizes && `In ${file.partSizes.length} parts`,
      locked.length && `${all ? 'All' : locked.length} encrypted (${kinds.join(', ')})`,
      readAs ? `Old file names, read as ${readAs}${page ? '' : ' (a guess: if they look wrong, pick another with -O)'}`
        : page && `${locked.length ? 'The code page is only used for the password' : "The code page isn't used"}: every name is plain ASCII or Unicode`,
    ];
    return {
      entries,
      encrypted: locked.length,
      note: notes.filter(Boolean).join('. '),
      open: (entry, opts) => openEntry(file, entry, undefined, { ...opts, page }),
      peek: (entry, n, opts) => peekEntry(file, entry, n, { ...opts, page }), // stops inflating early
    };
  },
});
