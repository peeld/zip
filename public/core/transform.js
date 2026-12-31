// Shared UI for ops that turn one file into one file (gzip, gunzip, base64, …):
// a file arrives (dropped, or its name clicked in the list on the left) -> what it is ->
// output name -> [ Verb ] -> the result is listed under "made" (core/products.js)
// (its name is the download link) and [view] [x].
//
//   import { transformOp } from '../../core/transform.js';
//   import { gzip } from '../../lib/gzip.js';
//   export const mount = transformOp({
//     verb: 'Compress',
//     outName: (file) => file.name + '.gz',
//     transform: ({ file, stream }) => gzip(stream(), { name: file.name }),
//     save: { description: 'Gzip file', mime: 'application/gzip', ext: '.gz' },
//   });
//
// Options:
//   verb        label of the main button.
//   transform   ({ file, info, stream, onBytes }) => ReadableStream of the output.
//               stream() is the file's bytes, already counted for the progress
//               bar. An op that reads the file another way (Blob.slice) reports
//               progress itself with onBytes(n). Or, for several files, an array
//               of { name, stream } (audio: a file a channel), made one after
//               another; or a promise of either. It's also given `name`, the name box's.
//   outName     (file, info) => suggested output file name.
//   inspect     optional async (file) => info: { text, size }. Runs when a file
//               arrives; `text` is shown under the file name. Throw to reject the file.
//   save        { mime, … }: the download's content type, or (choice, info) => { mime, … }.
//   panel       optional () => { el, show(info, options), hide(), options() }: an
//               op's own controls, between the file's text and the name (crop:
//               the preview). show runs after each inspect, and may throw to
//               reject the file; options() gives the registry options they set.
//   choice      optional { label, options: [[value, text], …] }: a select next to
//               the name (encode/decode: the format). Its value is passed on as
//               `choice` to transform, outName and inspect. Changing it re-runs
//               inspect(file, { choice, arrived: false }); when a file arrives
//               (arrived: true) inspect can return info.choice to set the select.
//               `option`: the registry option the select is (convert: 'to'),
//               so `convert webp` and the popup set it.
//
// Registry options (ops/registry.js `options`, core/options.js) come in as
// mount(root, { options, openOptions }) and api.setOptions(values); they're
// passed on as `options` to inspect, outName and transform, and a change
// re-runs inspect. api.getOptions() gives them back, the select included.
// With `openOptions`, the row gets an [options] button that opens the popup.
import { el, button, row, fmtBytes, task } from './ui.js';
import { countBytes, streamToBlob } from './streams.js';
import { products } from './products.js';

export function transformOp({ verb, transform, outName, inspect, save = {}, choice, panel: makePanel }) {
  return function mount(root, { options: given = {}, openOptions } = {}) {
    let opts = { ...given };
    let file = null;    // the file, once inspect accepted it
    let current = null; // the last file that arrived (accepted or not)
    let info = null;
    let busy = false;
    let changed = false; // options set while busy: look at the file again after
    let opened = 0; // bumps per file, so a slow inspect of an older file is ignored
    const t = task();
    const about = el('div', { className: 'muted' });
    const nameInput = el('input', { spellcheck: false, size: 40 });
    const go = button(verb, run, { primary: true, disabled: true });
    const made = products();
    const panel = makePanel?.();
    const pick = choice && el('select', {}, ...choice.options.map(([value, text]) => el('option', { value }, text)));
    if (pick) pick.onchange = () => { opts = optionsNow(); if (current && !busy) open(current, false); };
    if (pick && choice.option && opts[choice.option] != null) pick.value = opts[choice.option];
    const optionsBtn = openOptions && button('options', () => openOptions(), { link: true });

    root.append(
      t.el,
      about,
      ...(panel ? [panel.el] : []),
      row(...(pick ? [el('label', {}, `${choice.label} `, pick)] : []), el('label', {}, 'Name ', nameInput), go, optionsBtn),
      made.el,
    );
    t.status('no file yet: drop one, or click a file on the list');

    const ready = (ok) => { go.disabled = !ok || busy; if (pick) pick.disabled = busy; };

    /** The options now: those set, with what the panel's own controls say (once they show this file). */
    const optionsNow = () => ({ ...opts, ...(file && panel?.options()) });

    async function open(f, arrived = true) {
      const id = ++opened;
      current = f;
      file = null;
      info = null;
      ready(false);
      about.textContent = '';
      if (arrived) panel?.hide();
      t.progress(null);
      t.status(`${f.name}: ${fmtBytes(f.size)}`);
      try {
        const i = inspect ? await inspect(f, { choice: pick?.value, arrived, options: opts }) : {};
        if (id !== opened) return;
        info = i || {};
        if (pick && arrived && info.choice) pick.value = info.choice;
        panel?.show(info, opts);
      } catch (e) {
        if (id !== opened) return;
        panel?.hide();
        t.status(`${f.name}: ${e.message}`, true);
        return;
      }
      file = f;
      about.textContent = info.text || '';
      nameInput.value = outName(f, info, pick?.value, opts);
      ready(true);
    }

    async function run() {
      const src = file;
      const picked = pick?.value;
      const options = optionsNow();
      const name = nameInput.value.trim() || outName(src, info, picked, options);
      busy = true;
      ready(false);
      let read = 0;
      t.status(`${verb}: ${src.name}…`);
      try {
        const onBytes = (n) => t.progress(read += n, src.size);
        const stream = () => src.stream().pipeThrough(countBytes(onBytes));
        const result = await transform({ file: src, info, stream, onBytes, choice: picked, options, name });
        const several = Array.isArray(result);
        let size = 0;
        for (const one of several ? result : [{ name, stream: result }]) {
          const blob = await streamToBlob(one.stream);
          made.add(one.name, blob, typeof save === 'function' ? save(picked, info) : save);
          size += blob.size;
        }
        t.status(`${src.name} -> ${several && result.length !== 1 ? `${result.length} files` : several ? result[0].name : name} (${fmtBytes(size)})`);
      } catch (e) {
        t.fail(e);
      } finally {
        t.progress(null);
        busy = false;
        ready(file === src);
        if (changed) open(current, false);
        changed = false;
      }
    }

    const getOptions = () => ({ ...optionsNow(), ...(pick && choice.option ? { [choice.option]: pick.value } : {}) });
    function setOptions(values) {
      opts = { ...optionsNow(), ...values };
      if (pick && choice.option && values[choice.option] != null) pick.value = values[choice.option];
      if (busy) changed = true;
      else if (current) open(current, false);
    }

    return { addFiles([f]) { opts = optionsNow(); return open(f.file); }, products: made, getOptions, setOptions };
  };
}
