// Op: open a zip, list its contents, save single files or extract everything.
// Encrypted entries (ZipCrypto, WinZip AES) take the password typed in the panel.
import { archiveOp } from '../../core/archive.js';
import { readZip, openEntry, peekEntry } from '../../lib/zip.js';

export const mount = archiveOp({
  noun: 'zip',
  async open(file) {
    const entries = await readZip(file);
    const locked = entries.filter((e) => e.encrypted && !e.dir);
    const kinds = [...new Set(locked.map((e) => e.encryption === 'strong' ? "PKWARE strong encryption, which isn't supported" : e.encryption))];
    const all = locked.length === entries.filter((e) => !e.dir).length;
    return {
      entries,
      encrypted: locked.length,
      note: locked.length ? `${all ? 'All' : locked.length} encrypted (${kinds.join(', ')})` : '',
      open: (entry, opts) => openEntry(file, entry, undefined, opts),
      peek: (entry, n, opts) => peekEntry(file, entry, n, opts), // stops inflating early
    };
  },
});
