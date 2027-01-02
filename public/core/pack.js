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
//     password: { option: 'encrypt', label: 'Encrypt', note: (password) => 'text' },  // optional: a checkbox for a bool registry option, with
//                                        // two password fields while it's on. make() gets { password }. note: a line under the fields
//     make: (items, { name, option, options, password, onProgress }) => Blob or ReadableStream, or [{ name, data }] for several files,
//     note: (options) => 'ustar',        // optional: said after the size in "Created …"
//     defaultName: 'archive',            // the name box's own name
//     choice: { option: 'to', label: 'As', options: [[value, text], …] },  // optional: a select that sets a registry option (the first is the default)
//     field: { option: 'pages', label: 'Pages', placeholder: 'all' },      // optional: a text box that sets a registry option
//     inspect: async (sources) => found, // optional: looks at the files when the list changes; make() gets it as `found`
//                                        // `found.locked`: a file needs a password. One field for it is shown, and Enter runs inspect(sources, { password })
//                                        // again. `locked.next`: that one was right, and another file needs its own
//     describe: (found, options) => ({ text } or { error }),  // with inspect: the line above the name; an error stops [ Create ]
//     preview: async (found, options, { onProgress, stale }) => ({ blob, text }),  // with describe: an image of what will be made, shown
//                                        // under the panel and drawn again on a change. stale() is true once it's out of date: give up (return null)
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

const PREVIEW_WAIT = 250; // ms without a change before a preview is drawn

export function packOp({ verb, option, fixName: named, save, make, note, defaultName = 'archive', choice, field: box, password: lock, inspect, describe, preview }) {
  return function mount(root, { options = {}, openOptions } = {}) {
    let sources = []; // [{ path, file }]
    let busy = false;
    let found = null, looking = 0; // what inspect() said of `sources` (null: not yet), and which look is the latest
    const extra = { ...options }; // every option; name and option.name are read from the fields
    if (option) extra[option.name] ??= !!option.checked;
    if (lock) extra[lock.option] = !!extra[lock.option];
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
    const text = box && el('input', { value: extra[box.option] ?? '', placeholder: box.placeholder || '', spellcheck: false, autocomplete: 'off', size: 16 });
    if (text) text.oninput = () => { extra[box.option] = text.value.trim(); render(); };
    // For files that are encrypted already (`found.locked`).
    const key = el('input', { type: 'password', autocomplete: 'off', spellcheck: false, size: 20 });
    const keyRow = el('div', { hidden: true }, row(el('label', {}, 'Password ', key), button('open', () => look())));
    key.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); look(); } });
    // The password is kept in these fields only (not an option): never in the URL, the history or storage.
    const field = () => el('input', { type: 'password', autocomplete: 'off', spellcheck: false, size: 20 });
    const lockBox = lock && el('input', { type: 'checkbox', checked: extra[lock.option] });
    const pw = lock && field(), again = lock && field();
    const lockNote = el('div', { className: 'muted' });
    const lockRow = lock && el('div', { hidden: true }, row(el('label', {}, 'Password ', pw), el('label', {}, 'Again ', again)), lockNote);
    if (lock) {
      lockBox.onchange = () => {
        extra[lock.option] = lockBox.checked;
        render();
        if (lockBox.checked) pw.focus();
      };
      pw.oninput = render;
      for (const f of [pw, again]) {
        f.addEventListener('keydown', (e) => {
          if (e.key !== 'Enter') return;
          e.preventDefault();
          if (f === pw && !again.value) again.focus();
          else if (!go.disabled) create();
        });
      }
    }
    const go = button(verb, create, { primary: true, disabled: true });
    const made = products();
    const shown = preview && previewPane();
    const optionsBtn = openOptions && button('options', () => openOptions(), { link: true });

    root.append(
      summary,
      ...(inspect ? [keyRow] : []),
      row(...(text ? [el('label', {}, `${box.label} `, text)] : []), ...(pick ? [el('label', {}, `${choice.label} `, pick)] : []), el('label', {}, 'Name ', nameInput), ...(option ? [el('label', {}, opt, ` ${option.label}`)] : []),
        ...(lock ? [el('label', {}, lockBox, ` ${lock.label}`)] : []), go, optionsBtn),
      ...(lock ? [lockRow] : []),
      t.el,
      made.el,
      ...(shown ? [shown.el] : []),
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
        if (text && values[box.option] != null && values[box.option] !== text.value.trim()) text.value = values[box.option];
        if (option && values[option.name] != null) opt.checked = !!values[option.name];
        if (lock) lockBox.checked = extra[lock.option] = !!extra[lock.option];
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
      if (!sources.length) keyRow.hidden = true;
      if (!inspect || !sources.length) return;
      const f = await inspect(sources, { password: key.value });
      if (mine !== looking) return;
      found = f;
      keyRow.hidden = !f.locked;
      if (!f.locked || f.locked.next) key.value = '';
      render();
    }

    function render() {
      if (lock) {
        lockRow.hidden = !lockBox.checked;
        lockNote.textContent = lock.note?.(pw.value) ?? '';
      }
      if (inspect && sources.length) {
        const { text, error } = found ? describe(found, extra) : { text: 'looking at the files…' };
        summary.textContent = error || text;
        go.disabled = busy || !found || !!error;
        if (found) shown?.want(error ? null : found);
        return;
      }
      shown?.want(null);
      const total = sources.reduce((n, f) => n + f.file.size, 0);
      summary.textContent = sources.length
        ? `packs the ${sources.length} file${sources.length === 1 ? '' : 's'} on the list (${fmtBytes(total)})`
        : 'no files yet: drop some, or choose files';
      go.disabled = busy || sources.length === 0;
    }

    /**
     * The preview: want(found) asks for one of `found` with the options as they
     * are (null: none). One is drawn at a time, and only while the panel can be
     * seen: the shell sends the list to panels that aren't on the page too.
     */
    function previewPane() {
      const note = el('div', { className: 'muted' });
      const img = el('img', { alt: 'preview' });
      const box = el('div', { className: 'pack-preview', hidden: true }, note, el('div', { className: 'sheet' }, img));
      let wanted = null, key = '', version = 0, drawn = 0; // versions: what's asked for, what's on show
      let seen = false, drawing = false, timer = 0, url = '';

      const clear = () => {
        URL.revokeObjectURL(url);
        url = '';
        img.removeAttribute('src');
        img.hidden = true;
      };
      clear();
      new IntersectionObserver((entries) => {
        seen = entries[entries.length - 1].isIntersecting;
        if (seen) soon();
      }).observe(root);

      function soon() {
        clearTimeout(timer);
        if (wanted && seen && drawn !== version) timer = setTimeout(draw, PREVIEW_WAIT);
      }

      async function draw() {
        if (drawing || !wanted || drawn === version) return; // one being drawn calls soon() when it ends
        drawing = true;
        const mine = version;
        const stale = () => mine !== version;
        note.textContent = 'drawing the preview…';
        try {
          const onProgress = (done, total) => { if (!stale()) note.textContent = `drawing the preview… ${done} of ${total}`; };
          const got = await preview(wanted, { ...extra }, { onProgress, stale });
          if (got && !stale()) {
            clear();
            img.src = url = URL.createObjectURL(got.blob);
            img.hidden = false;
            note.textContent = ['preview', got.text].filter(Boolean).join(': ');
          }
        } catch (e) {
          if (!stale()) {
            clear();
            note.textContent = `no preview: ${e.message}`;
          }
        }
        if (!stale()) drawn = mine;
        drawing = false;
        soon();
      }

      return {
        el: box,
        want(next) {
          const k = JSON.stringify({ ...extra, name: '' });
          if (next === wanted && k === key) return;
          wanted = next;
          key = k;
          version++;
          box.hidden = !next;
          if (!next) clear();
          soon();
        },
      };
    }

    /** What's wrong with the password fields, said and pointed at; true if something is. */
    function badPassword() {
      const [f, text] = !pw.value ? [pw, `Type a password first, or turn ${lock.label} off`]
        : pw.value !== again.value ? [again, again.value ? "The two passwords aren't the same" : 'Type the password again, to be sure of it'] : [];
      if (!f) return false;
      t.status(text, true);
      f.focus();
      f.select();
      return true;
    }

    async function create() {
      if (lock && lockBox.checked && badPassword()) return;
      const on = opt.checked;
      const name = fixName(nameInput.value, on);
      nameInput.value = name;
      busy = true;
      render();
      t.status('Creating…');
      try {
        const items = sources.map(({ path, file }) => ({ name: path, file }));
        const data = await make(items, { name, option: on, options: { ...extra }, found, ...(lock && lockBox.checked ? { password: pw.value } : {}), onProgress: (done, total) => t.progress(done, total) });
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
