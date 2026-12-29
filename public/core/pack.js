// Shared UI for ops that pack files and folders into one archive (zip, tar).
// The files are every file in the list on the left of the page (the shell
// passes them with setFiles); the right shows only a name box, one option
// checkbox, [ Create ], and the archives made so far (core/products.js).
//
//   import { packOp } from '../../core/pack.js';
//   export const mount = packOp({
//     verb: 'Create zip',
//     option: { name: 'compress', label: 'Compress', checked: true },   // optional: no checkbox without it
//     fixName: (name, option) => …,       // the archive's file name, e.g. adds .zip
//     save: (option) => ({ mime }),      // the download's content type
//     make: (items, { name, option, options, onProgress }) => Blob or ReadableStream, or [{ name, data }] for several files,
//     note: (options) => 'ustar',        // optional: said after the size in "Created …"
//     defaultName: 'archive',            // the name box's own name
//     choice: { option: 'to', label: 'As', options: [[value, text], …] },  // optional: a select that sets a registry option (the first is the default)
//     inspect: async (sources) => found, // optional: looks at the files when the list changes; make() gets it as `found`
//     describe: (found, options) => ({ text } or { error }),  // with inspect: the line above the name; an error stops [ Create ]
//   });
//
// fixName, save and note get the registry options too, as their last argument.
//
// items are [{ name, file }] with `/`-separated paths. onProgress(done, total).
//
// Registry options (ops/registry.js, core/options.js): the name box is the
// `name` option ('' = the default name) and the checkbox the bool option
// `option.name`, whose registry default should match `checked`. They come in
// as mount(root, { options, openOptions }) and api.setOptions(values), and
// api.getOptions() reports them. Other options (tar --format) have no field
// in the panel: they're kept as set and passed to make() as `options`.
// With `openOptions` the row gets [options].
import { el, button, row, fmtBytes, task } from './ui.js';
import { streamToBlob } from './streams.js';
import { products } from './products.js';

export function packOp({ verb, option, fixName: named, save, make, note, defaultName = 'archive', choice, inspect, describe }) {
  return function mount(root, { options = {}, openOptions } = {}) {
    let sources = []; // [{ path, file }]
    let busy = false;
    let found = null, looking = 0; // what inspect() said of `sources` (null: not yet), and which look is the latest
    const extra = { ...options }; // every option; name and option.name are read from the fields
    if (option) extra[option.name] ??= !!option.checked;
    if (choice) extra[choice.option] ??= choice.options[0][0];
    const fixName = (name, on) => named(name, on, extra);
    const t = task();
    const summary = el('div', { className: 'muted' });
    const opt = el('input', { type: 'checkbox', checked: option && options[option.name] != null ? !!options[option.name] : !!option?.checked });
    const nameInput = el('input', { value: fixName(options.name || defaultName, opt.checked), spellcheck: false });
    opt.onchange = () => {
      extra[option.name] = opt.checked;
      nameInput.value = fixName(nameInput.value, opt.checked);
      render();
    };
    const pick = choice && el('select', {}, ...choice.options.map(([value, text]) => el('option', { value }, text)));
    if (pick) {
      pick.value = extra[choice.option];
      pick.onchange = () => {
        extra[choice.option] = pick.value;
        nameInput.value = fixName(nameInput.value, opt.checked);
        render();
      };
    }
    const go = button(verb, create, { primary: true, disabled: true });
    const made = products();
    const optionsBtn = openOptions && button('options', () => openOptions(), { link: true });

    root.append(
      summary,
      row(...(pick ? [el('label', {}, `${choice.label} `, pick)] : []), el('label', {}, 'Name ', nameInput), ...(option ? [el('label', {}, opt, ` ${option.label}`)] : []), go, optionsBtn),
      t.el,
      made.el,
    );

    render();
    return {
      /** { name, [option.name] }: name is '' while the box has the default name. */
      getOptions() {
        const name = nameInput.value.trim();
        return { ...extra, name: name === fixName(defaultName, opt.checked) ? '' : name, ...(option ? { [option.name]: opt.checked } : {}) };
      },
      setOptions(values) {
        Object.assign(extra, values);
        if (pick && values[choice.option] != null) pick.value = values[choice.option];
        if (option && values[option.name] != null) opt.checked = !!values[option.name];
        const name = values.name != null ? values.name || defaultName : nameInput.value;
        nameInput.value = fixName(name, opt.checked);
        render();
      },
      /** Replace the files to pack (the shell sends the whole list on the left). */
      setFiles(files) {
        sources = [...files];
        return look();
      },
      /** Add files to pack (same path replaces). */
      addFiles(files) {
        const byPath = new Map(sources.map((f) => [f.path, f]));
        for (const f of files) byPath.set(f.path, f);
        sources = [...byPath.values()];
        return look();
      },
      products: made,
    };

    /** The list changed: inspect it (the latest list wins), then show what was found. */
    async function look() {
      const mine = ++looking;
      found = null;
      render();
      if (!inspect || !sources.length) return;
      const f = await inspect(sources);
      if (mine !== looking) return;
      found = f;
      render();
    }

    function render() {
      if (inspect && sources.length) {
        const { text, error } = found ? describe(found, extra) : { text: 'looking at the files…' };
        summary.textContent = error || text;
        go.disabled = busy || !found || !!error;
        return;
      }
      const total = sources.reduce((n, f) => n + f.file.size, 0);
      summary.textContent = sources.length
        ? `packs the ${sources.length} file${sources.length === 1 ? '' : 's'} on the list (${fmtBytes(total)})`
        : 'no files yet: drop some, or choose files';
      go.disabled = busy || sources.length === 0;
    }

    async function create() {
      const on = opt.checked;
      const name = fixName(nameInput.value, on);
      nameInput.value = name;
      busy = true;
      render();
      t.status('Creating…');
      try {
        const items = sources.map(({ path, file }) => ({ name: path, file }));
        const data = await make(items, { name, option: on, options: { ...extra }, found, onProgress: (done, total) => t.progress(done, total) });
        const files = Array.isArray(data) ? data : [{ name, data }];
        const type = save(on, { ...extra });
        let size = 0;
        for (const f of files) {
          const blob = f.data instanceof Blob ? f.data : await streamToBlob(f.data);
          made.add(f.name, blob, type);
          size += blob.size;
        }
        const said = note?.(extra);
        t.status(`Created ${files.length > 1 ? `${files[0].name} to ${files[files.length - 1].name}` : files[0].name} (${fmtBytes(size)}${said ? `, ${said}` : ''})`);
      } catch (e) {
        t.fail(e);
      } finally {
        t.progress(null);
        busy = false;
        render();
      }
    }
  };
}
