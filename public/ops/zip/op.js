// Op: pack files and folders into a zip.
import { packOp } from '../../core/pack.js';
import { createZip } from '../../lib/zip.js';

export const mount = packOp({
  verb: 'Create zip',
  option: { name: 'compress', label: 'Compress', checked: true },
  fixName: (name) => {
    name = name.trim() || 'archive.zip';
    return /\.zip$/i.test(name) ? name : `${name}.zip`;
  },
  save: () => ({ description: 'Zip archive', mime: 'application/zip', ext: '.zip' }),
  password: {
    option: 'encrypt',
    label: 'Encrypt',
    note: (password) => "AES-256. The files' names and sizes stay readable, and there's no way in without the password. "
      + "Opens in unzip here, 7-Zip and WinZip, but not in Windows' own zip folders or the Linux unzip command."
      + (/[^\x00-\x7f]/.test(password) ? " This password isn't all ASCII: some programs, on Windows above all, may not take it." : ''),
  },
  note: (options) => (options.encrypt ? 'encrypted' : ''),
  make: (items, { option, password, onProgress }) => createZip(items, { compress: option, password, onProgress }),
});
