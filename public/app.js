// App shell: a drop zone and a command prompt, always at the top of the page.
// Typing an op's id ("zip", "unzip") runs it; its output appears below.
// `help` lists ops by registry group; `help <group>` and `help <cmd>` narrow it.
// An op's code is loaded only the first time it runs.
// Files dropped anywhere (or chosen) while no op runs bring up a list of the
// ops that can take them (chooseOp); the op picked there, or typed, gets them.
// With one running they go to it if it accepts them,
// otherwise to the first op in the registry that does (see pickOp); a single
// file is matched by its content first, its name second. While `open` runs,
// a file goes on to the op that reads it (openersFor), and `open <name>` does
// the same for a file on the list.
// The parts of a split file (a.7z.001, a.7z.002, … or a.part1.rar, …), and the cabs of a set, go to an op as the one file they make (joinSplit).
// The URL hash names the running op (#zip, #unzip), so ops can be linked.
// Source files on the left, results on the right: every file that arrives is
// listed under the drop zone for the rest of the visit. Ops that take many
// files (zip, tar, hash: `setFiles` in their API) always work on the whole
// list; ops that take one file get the one dropped, or the one whose name is
// clicked. Clicking a name also opens it in the text/hex viewer (and marks the
// row as picked); [x] forgets it. What an
// op makes is listed in its own panel on the right (core/products.js).
// Option settings and the command history are kept for the next visit, in
// this browser only (core/store.js); `reset` forgets them.
// Pasted files and pictures arrive like dropped ones, wherever the focus is
// (core/clipboard.js), and so does pasted text that isn't a command: it becomes
// a file. Pasted URLs go to the prompt, to be fetched on Enter.
// A URL is a source too: a line of URLs fetches each one (core/net.js, in a
// network frame shown above the file list, since the page itself can't
// connect) and opens it like a dropped file; `<cmd> <url>` hands it to that
// command, `open <url>` to the command that reads it.
import { OPS, GROUPS } from './ops/registry.js';
import { chooseFiles, filesFromDrop, acceptsFiles, pickOp, openerFor, openersFor, opsFor, splitSet, takesAnything, PART_NAMES } from './core/files.js';
import { button, fmtBytes } from './core/ui.js';
import { tokenize, quote, parseArgs, formatArgs, defaults, sameValue, optionHelp, completeArg, optionsForm } from './core/options.js';
import { loadSettings, saveSettings, loadHistory, saveHistory, clearAll } from './core/store.js';
import { isUrl, fetchUrl } from './core/net.js';
import { pastedFiles, pastedText, readClipboard, canRead } from './core/clipboard.js';
import { ABOUT, about } from './core/about.js';

const out = document.getElementById('out');
const form = document.getElementById('prompt');
const input = document.getElementById('cmd');
const hint = document.getElementById('hint');
const drop = document.getElementById('drop');
const fileList = document.getElementById('files');
const fileView = document.getElementById('file-view');
const net = document.getElementById('net');
const banner = document.getElementById('banner');
const folderBtn = document.getElementById('choose-folder');
const welcome = document.getElementById('welcome');
const uploaded = []; // { path, file }[] for this visit, in arrival order
const loaded = new Map(); // op id -> { panel, api } (kept, so op state survives)
let current = null; // id of the op on screen
let waiting = null; // { files, types }: files that came while no op ran, for the next one that does
let menu = null; // the list of ops for them (chooseOp); it may be off screen again
const settings = new Map(); // op id -> option values set (typed, in the popup, or kept from the last visit)
const past = loadHistory(); // command history, oldest first
let histPos = past.length;

const BUILTINS = [
  { id: 'help', description: 'list commands' },
  { id: 'clear', description: 'clear the screen' },
  { id: 'reset', description: 'forget saved options and history (reset <command>: its options)' },
  { id: 'info', description: 'what this is, and who made it' },
  { id: 'thanks', description: 'credits for the libraries, tools and help behind it' },
  { id: 'eula', description: 'the terms: be nice, use at your own risk' },
];
const ALIASES = { '?': 'help', ls: 'help', cls: 'clear' };
// An op's own aliases (registry `aliases`): name -> { op, pre: the words it stands for }.
const OP_ALIASES = new Map(OPS.flatMap((op) => Object.entries(op.aliases || {}).map(([a, words]) => [a, { op, pre: tokenize(words) }])));
const names = () => [...OPS.map((o) => o.id), ...OP_ALIASES.keys(), ...BUILTINS.map((b) => b.id)];

/** The op a command word names, with the words an alias adds first (sha256sum -> hash, ['sha256']), or null. */
function lookup(word = '') {
  const name = word.toLowerCase();
  const op = OPS.find((o) => o.id === name);
  return op ? { op, pre: [] } : OP_ALIASES.get(name) || null;
}
/** What Tab offers after a built-in: help takes commands and groups, reset the commands with options. */
const argWords = (cmd) => ({
  help: () => [...new Set([...names(), ...Object.keys(GROUPS)])], // 'encode' is both
  reset: () => OPS.filter((o) => o.options).map((o) => o.id),
})[cmd]?.();

const el = (tag, props = {}, ...kids) => {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids);
  return e;
};
const line = (text, className = '') => el('div', { className, textContent: text });
/** Give a help line a hanging indent: where it wraps, it carries on `n` columns in (style.css .help). */
const hang = (node, n) => { node.style.setProperty('--hang', `${n}ch`); return node; };
/** A help line hung from its last column: '  -q <n>  text' from the text, '  takes: .zip' from the list. */
const hung = (text, className) => hang(line(text, className), /^ *\S.*? {2,}(?=\S)|^ *(?:[a-z]+: +)?/.exec(text)[0].length);
const echo = (cmd) => el('div', { className: 'echo' }, el('span', { className: 'ps1', textContent: '>' }), ` ${cmd}`);

/** Replace the output area. Op panels are detached, not destroyed. */
function screen(cmd, ...nodes) {
  hint.textContent = '';
  out.replaceChildren(...(cmd ? [echo(cmd)] : []), ...nodes);
  // The output column and the rules around it are drawn only when there's something in it (style.css).
  document.body.classList.toggle('open', out.hasChildNodes());
}

/**
 * `clear`: take everything off the screen, the banner too, down to one line and the prompt.
 * The file list stays (it has its own [clear]), and so does a fetch that's still going.
 */
function clearScreen() {
  screen(null);
  waiting = null;
  banner.hidden = folderBtn.hidden = true;
  markPicked(null);
  closeView();
  net.querySelectorAll('.fetch:not(.busy)').forEach((f) => f.remove());
}

/** Close the frame the page opens with; the line at the top takes over. */
function hideWelcome() {
  if (welcome.hidden) return;
  const focused = welcome.contains(document.activeElement);
  welcome.hidden = true;
  if (focused) input.focus();
}

function setCurrent(id) {
  current = id;
  document.title = id ? `${id} · cmd.zip.media` : 'cmd.zip.media';
  updateLink();
}

// ---------------------------------------------------------------- links
// The URL names the running op and its settings: #convert?to=webp&quality=80
// (only options the shell would remember, so no names or hashes). Opening such
// a link runs it as the line `convert webp -q 80`, shown like a typed one;
// a link may give any option, by name or short flag (#hash?check=…, #hex?s=-64).

/** Option values as link text: bools 1 / 0, sets comma-separated. */
const linkValue = (v) => (v === true ? '1' : v === false ? '0' : Array.isArray(v) ? v.join(',') : String(v));
const enc = (s) => encodeURIComponent(s).replace(/%2C/gi, ',');

/** The hash for an op as it's set now. */
function linkFor(op) {
  const now = optionValues(op), dflt = defaults(op);
  const q = (op.options || []).filter((o) => o.remember !== false && now[o.name] !== undefined && !sameValue(now[o.name], dflt[o.name]))
    .map((o) => `${o.name}=${enc(linkValue(now[o.name]))}`);
  return `#${op.id}${q.length ? `?${q.join('&')}` : ''}`;
}

/** Point the URL at the running op (replaceState: no history entry, no hashchange). */
function updateLink() {
  const op = OPS.find((o) => o.id === current);
  const want = op ? linkFor(op) : '';
  if (location.hash !== want) history.replaceState(null, '', want || location.pathname + location.search);
}

/** The command line a hash stands for (`#tar?format=gnu&z=0` -> 'tar -H gnu --no-gzip'), or null. */
function linkLine(hash) {
  const text = hash.replace(/^#/, '');
  const cut = text.indexOf('?');
  const id = decodeURIComponent(cut < 0 ? text : text.slice(0, cut)).toLowerCase();
  const op = OPS.find((o) => o.id === id);
  if (!op) return null;
  const words = [];
  for (const [k, v] of new URLSearchParams(cut < 0 ? '' : text.slice(cut + 1))) {
    const flag = k.length === 1 ? `-${k}` : `--${k}`;
    words.push(v === '' ? flag : k.length === 1 ? `${flag}${v}` : `${flag}=${v}`);
  }
  const { values, errors } = parseArgs(op, words);
  // A bad link runs as given, so the error shows what was wrong; a good one as the line it means.
  const args = errors.length ? words.map(quote).join(' ') : formatArgs(op, values, {});
  return `${op.id}${args ? ` ${args}` : ''}`;
}

const cmdLink = (id) => el('button', { type: 'button', className: 'cmd', textContent: id, onclick: () => run(id) });

const NAME_WIDTH = Math.max(...names().map((n) => n.length)) + 2;
/** A command and what it does, on one line of `help` or the list of ops for a file. */
const cmdLine = ({ id, description }) => hang(el('div', {}, '  ', cmdLink(id), ' '.repeat(NAME_WIDTH - id.length) + description), NAME_WIDTH + 2);

/** `help`: all commands under group headings. `help <group>`: one group. `help <cmd>`: one command. */
function help(arg = '') {
  arg = arg.toLowerCase();
  const found = lookup(arg);
  if (found) return helpCmd(found.op);
  const builtin = BUILTINS.find((b) => b.id === (ALIASES[arg] || arg));
  if (builtin) return el('div', { className: 'help' }, line(`${builtin.id}: ${builtin.description}`));
  const groups = Object.keys(GROUPS).filter((g) => !arg || g === arg || GROUPS[g] === arg);
  if (arg && !groups.length) {
    return line(`help: no command or group '${arg}'. groups: ${Object.keys(GROUPS).join(', ')}`, 'error');
  }

  const lines = [];
  for (const g of groups) lines.push(line(`${GROUPS[g]}:`), ...OPS.filter((o) => o.group === g).map(cmdLine), line(' '));
  if (arg) return el('div', { className: 'help' }, ...lines);
  const other = OPS.filter((o) => !GROUPS[o.group]);
  if (other.length) lines.push(line('other:'), ...other.map(cmdLine), line(' '));
  return el('div', { className: 'help' },
    line('help <command> or help <group> for more.', 'muted'),
    line('drop files on the page to see the commands that can take them.', 'muted'),
    line('or paste them: a screenshot, a copied image, files copied in the file manager, or text (base64, hex, SVG, …), which becomes a file.', 'muted'),
    line('or paste a URL (https://…) at the prompt: it\'s fetched in a network frame, then treated the same way.', 'muted'),
    line('keys: tab completes, up/down recalls history', 'muted'),
    line('options you set and the history are kept in this browser for next time; reset forgets them.', 'muted'),
    line(' '),
    el('div', {}, el('a', {
      href: 'https://github.com/peeld/zip/issues', target: '_blank', rel: 'noopener',
      textContent: 'Log an issue or feature request',
    }), ...Object.keys(ABOUT).flatMap((id) => [' · ', cmdLink(id)])),
    line(' '),
    ...lines,
    line('shell:'),
    ...BUILTINS.filter((b) => !Object.hasOwn(ABOUT, b.id)).map(cmdLine)); // those are linked at the top
}

/** What a file-type `accept` list looks like to a person: ".zip, .gz" (mime types dropped). */
const takes = ({ accept = '', multiple, folders } = {}) => {
  const exts = accept.split(',').map((t) => t.trim()).filter((t) => t.startsWith('.'));
  const what = exts.length ? exts.join(' ') : multiple ? 'any files' : 'any file';
  return `${what}${multiple && exts.length ? ' (several)' : ''}${folders ? ', folders' : ''}`;
};

/** An op's options in two columns. A flag too long for the first has its text on the next line. */
function optionLines(op) {
  const rows = optionHelp(op).map((l) => {
    const n = /^ *\S.*? {2,}(?=\S)/.exec(l)[0].length;
    return [`    ${l.slice(0, n).trimEnd()}`, l.slice(n)];
  });
  const w = Math.max(...rows.map(([f]) => f.length).filter((n) => n <= 30), 8) + 2;
  return rows.flatMap(([f, text]) => (f.length + 2 > w ? [line(f), hang(line(' '.repeat(w) + text), w)] : [hang(line(f.padEnd(w) + text), w)]));
}

function helpCmd(op) {
  return el('div', { className: 'help' },
    el('div', {}, cmdLink(op.id), ` - ${op.title}`),
    hung(`  ${op.description}`),
    ...(op.aliases ? [hung(`  also:  ${Object.entries(op.aliases).map(([a, w]) => (w ? `${a} (${op.id} ${w})` : a)).join(', ')}`)] : []),
    ...(op.input ? [hung(`  takes: ${takes(op.input)}`)] : []),
    ...(op.options ? [hung('  options:'), ...optionLines(op)] : []),
    ...(op.options && formatArgs(op, optionValues(op)) ? [hung(`  set:   ${op.id} ${formatArgs(op, optionValues(op))}`), hung(`         ('reset ${op.id}' for the defaults)`, 'muted')] : []),
    hung(`  group: ${GROUPS[op.group] || 'other'}`),
    hung(`  link:  ${linkFor(op)}`, 'muted'));
}

/** An op's option values now: what its panel says if it's loaded, else what was set this visit, else the defaults. */
function optionValues(op) {
  return { ...defaults(op), ...settings.get(op.id), ...loaded.get(op.id)?.api?.getOptions?.() };
}

// ---------------------------------------------------------------- remembered settings

/** The flags that give an op's settings now, leaving out `remember: false` options ('' = all defaults). */
function keptFlags(op) {
  const now = optionValues(op);
  return formatArgs(op, Object.fromEntries((op.options || []).filter((o) => o.remember !== false).map((o) => [o.name, now[o.name]])));
}

/** Save every op's settings (on each run, a change in a panel, and when the page is hidden). */
function persist() {
  saveSettings(Object.fromEntries(OPS.filter((o) => o.options).map((o) => [o.id, keptFlags(o)])));
}

/** Settings from the last visit: parsed like a typed line, so a value that's no longer valid is dropped. */
function restore() {
  const saved = loadSettings();
  for (const op of OPS) {
    if (!op.options || !saved[op.id]) continue;
    const { values } = parseArgs(op, tokenize(saved[op.id]));
    for (const o of op.options) if (o.remember === false) delete values[o.name];
    if (Object.keys(values).length) settings.set(op.id, values);
  }
}

/** `reset`: forget saved settings and history. `reset <cmd>`: that op's options back to the defaults. */
function reset(arg = '') {
  const name = arg.toLowerCase();
  const ops = name ? OPS.filter((o) => o.id === name) : OPS;
  if (name && !ops.length) return line(`reset: no command '${arg}'`, 'error');
  if (name && !ops[0].options) return line(`reset: ${ops[0].id} has no options`, 'error');
  for (const op of ops.filter((o) => o.options)) {
    settings.delete(op.id);
    loaded.get(op.id)?.api?.setOptions?.(defaults(op));
  }
  if (name) {
    persist();
    return line(`${ops[0].id}: options back to the defaults.`);
  }
  clearAll();
  past.length = 0;
  histPos = 0;
  return line('forgot the saved options and the command history.');
}

restore();
addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') persist(); });
addEventListener('pagehide', persist);

/**
 * Show an op, loading its code on first use. `values`: options to set. `before`: lines to show
 * above its panel. Resolves to its API, or null if it failed to load.
 */
async function runOp(op, cmd, values = {}, before = []) {
  // Once the panel has the values: save them, and put them in the link.
  const settled = () => { if (op.options) persist(); updateLink(); };
  setCurrent(op.id);
  waiting = null;
  if (op.options) settings.set(op.id, { ...optionValues(op), ...values });
  const existing = loaded.get(op.id);
  if (existing && !existing.failed) {
    screen(cmd, ...before, existing.panel);
    if (Object.keys(values).length) existing.api?.setOptions?.(values);
    settled();
    return existing.api;
  }

  // First run: create the panel and load the op's code.
  const body = el('div', { textContent: 'loading…' });
  const panel = el('section', { id: `op-${op.id}` }, el('p', { className: 'desc', textContent: op.description }), body);
  const entry = { panel, api: null, failed: false };
  loaded.set(op.id, entry);
  screen(cmd, ...before, panel);
  try {
    const mod = await import(`./ops/${op.id}/op.js`);
    body.replaceChildren();
    // `open(path)` lets an op open a file on the list (file's "opens with" column);
    // `open(path, id)` in that command. `list(files)` adds files the op made to the list.
    const ctx = { list: remember, open: (path, id) => (id ? openInto(path, id) : run(`open ${quote(path)}`)), ...(op.options ? { options: settings.get(op.id), openOptions: () => editOptions(op) } : {}) };
    entry.api = mod.mount(body, ctx) || {};
    entry.api.setFiles?.([...uploaded]);
  } catch (e) {
    body.textContent = `${op.id}: couldn't load: ${e.message}`;
    body.className = 'error';
    entry.failed = true;
  }
  settled();
  return entry.api;
}

/** Run one command line. */
function run(cmd) {
  cmd = cmd.trim();
  if (!cmd) return;
  hideWelcome();
  if (past[past.length - 1] !== cmd) {
    past.push(cmd);
    if (past.length > 200) past.splice(0, past.length - 100);
    saveHistory(past);
  }
  histPos = past.length;
  hidePopup();
  const words = tokenize(cmd);
  if (words.length && words.every(isUrl)) return fetchLine(words, cmd);
  let [name = '', ...args] = words;
  name = name.toLowerCase();
  name = ALIASES[name] || name;

  const found = lookup(name);
  if (found) {
    const { op, pre } = found;
    // URLs are sources, not options: `gunzip https://…/a.gz`.
    const urls = args.filter(isUrl);
    const { values, errors } = parseArgs(op, [...pre, ...args.filter((a) => !isUrl(a))]);
    if (errors.length) {
      setCurrent(null);
      return screen(cmd, ...errors.map((e) => line(`${op.id}: ${e}`, 'error')),
        line(`type 'help ${op.id}' for its options${op.options ? `, or '${op.id} ' and pick them` : ''}.`, 'muted'));
    }
    if (op.id === 'open' && urls.length) return openUrls(urls, cmd, values.name);
    if (op.id === 'open' && values.name) return openNamed(values.name, cmd);
    if (urls.length) return fetchInto(op, urls, cmd, values);
    return waiting ? runWaiting(op, cmd, values) : runOp(op, cmd, values);
  }
  setCurrent(null);
  if (name === 'clear') clearScreen();
  else if (name === 'help') screen(cmd, help(args[0]));
  else if (name === 'reset') screen(cmd, reset(args[0]));
  else if (Object.hasOwn(ABOUT, name)) screen(cmd, about(name, cmdLink));
  else screen(cmd, line(`${name}: command not found. type 'help' for a list.`, 'error'));
}

/**
 * Content types for routing (see pickOp). Only a single file is sniffed: the
 * ops that sniff take one file, and a dropped folder shouldn't mean reading
 * every file in it. lib/magic.js loads on the first drop, not with the page.
 */
async function sniff(files) {
  if (files.length !== 1) return [];
  try {
    const { sniffFile } = await import('./lib/magic.js');
    return [await sniffFile(files[0].file)];
  } catch {
    return [];
  }
}

/**
 * If `files` are parts of one split file (a.7z.001, …, a.part1.rar, … or a.z01, …, a.zip), or cabs of one set, the file they make with the other parts on
 * the list: { file: { path, file }, types, count }. Or { why } if one is missing. Null when they're to be taken
 * as they are: not parts, no op reads what they make, or `op`, the one that gets them, takes any file (hash, zip).
 * A Blob of Blobs only points at them, so nothing is copied.
 */
async function joinSplit(files, op = null) {
  if (op && op.id !== 'open' && takesAnything(op.input)) return null;
  const set = splitSet(files, uploaded);
  if (!set) return joinCabs(files);
  const name = set.path.slice(set.path.lastIndexOf('/') + 1);
  let { parts, missing } = set;
  const type = async (p) => (await sniff([p]))[0];
  const zip = set.style === 'zip', rar = !zip && set.style !== 'numbers';
  // Every part of a RAR set is a RAR archive, and one that isn't only looks like a part by its name.
  if (rar && !(await type(parts[0]) === 'rar' && await type(parts[parts.length - 1]) === 'rar')) return null;
  // The first part of a zip set starts like a zip, and the last says how many parts there are.
  if (zip) {
    const first = set.byNumber.get(1), last = set.byNumber.get(0);
    if (first && await type(first) !== 'zip') return null;
    if (last) {
      const count = await (await import('./lib/zip.js')).zipParts(last.file);
      if (count < 2) return null; // a whole zip, or none
      const numbers = Array.from({ length: count - 1 }, (_, i) => i + 1);
      missing = numbers.filter((n) => !set.byNumber.has(n));
      parts = [...numbers.map((n) => set.byNumber.get(n)), last];
    }
  }
  if (missing.length) {
    if (!openerFor(OPS, [{ path: set.path, file: new File([], name) }])) return null;
    const few = missing.slice(0, 5).map(set.ext).join(', ') + (missing.length > 5 ? ', …' : '');
    return { why: `${set.path} is split, and not all of it is here: add ${few} too.` };
  }
  if (parts.length < 2) return null;
  const file = { path: set.path, file: new File(parts.map((p) => p.file), name, { lastModified: parts[0].file.lastModified }) };
  if (zip) file.file.partSizes = parts.map((p) => p.file.size); // for lib/zip.js: places in a split zip are counted from a part's start
  const types = await sniff([file]);
  // scan.tif.001 and scan.tif.002 may be two whole images: a part has no start of its own.
  if (set.style === 'numbers' && types[0] && (await sniff([parts[1]]))[0] === types[0]) return null;
  return openerFor(OPS, [file], types) ? { file, types, count: parts.length } : null;
}

/**
 * joinSplit for the cabs of a set. Each says in its header which comes next, so it's their contents that are looked at, not
 * their names. Those at hand are joined even if the set has more: a cab can be read without the others, but for the files cut at its ends.
 */
async function joinCabs(files) {
  if (!files.length || (await sniff([files[0]]))[0] !== 'cab') return null;
  const set = await (await import('./lib/cab.js')).cabSet(files, uploaded);
  if (!set) return null;
  if (set.missing) return { why: `${files.map((f) => f.path).join(', ')}: these are of one set, and not all of it is here: add ${set.missing} too.` };
  const { parts } = set;
  if (parts.length < 2) return null;
  const [{ path, file: first }] = parts;
  const file = new File(parts.map((p) => p.file), first.name, { lastModified: first.lastModified });
  file.partSizes = parts.map((p) => p.file.size); // for lib/cab.js
  return { file: { path, file }, types: ['cab'], count: parts.length };
}

// ---------------------------------------------------------------- uploaded files

const VIEW_BYTES = 64 * 1024; // how much of a file the viewer reads
let view = null; // core/viewer.js panel, loaded the first time a name is clicked
let viewing = null; // the entry on show in it
let picked = null; // the entry whose name was clicked last (marked in the list)

const small = (text, onclick, label) => {
  const b = el('button', { type: 'button', className: 'link', textContent: text, onclick });
  b.setAttribute('aria-label', label);
  return b;
};
const sameFile = (a, b) => a.path === b.path && a.file.size === b.file.size && a.file.lastModified === b.file.lastModified;

/** Add files to the list (a file dropped twice is listed once). Returns their entries on it. */
function remember(files) {
  for (const f of files) if (!uploaded.some((u) => sameFile(u, f))) uploaded.push(f);
  renderFiles();
  return files.map((f) => uploaded.find((u) => sameFile(u, f)));
}

/** Send the list to every loaded op that works on all of it. */
function syncSources() {
  for (const { api } of loaded.values()) api?.setFiles?.([...uploaded]);
}

function forget(f) {
  const i = uploaded.indexOf(f);
  if (i >= 0) uploaded.splice(i, 1);
  if (viewing === f) closeView();
  if (picked === f) picked = null;
  renderFiles();
  syncWaiting();
}

function forgetAll() {
  uploaded.length = 0;
  picked = null;
  closeView();
  renderFiles();
  syncWaiting();
}

/** A file's path as a button that keeps the file name visible: the folders part is what gets cut off. */
function fileName(path, onclick) {
  const cut = path.lastIndexOf('/') + 1;
  const b = el('button', { type: 'button', className: 'name', title: path, onclick },
    ...(cut ? [el('span', { className: 'dir', textContent: path.slice(0, cut) })] : []),
    el('span', { className: 'base', textContent: path.slice(cut) }));
  b.setAttribute('aria-label', `${path}: view it and open it with the running command`);
  return b;
}

/** Mark a file's row as the picked one (null: none). In place: re-rendering would take keyboard focus off the name. */
function markPicked(f) {
  picked = f;
  fileList.querySelectorAll('.file').forEach((row) => {
    const on = row.file === f;
    row.classList.toggle('picked', on);
    if (on) row.setAttribute('aria-current', 'true'); else row.removeAttribute('aria-current');
  });
}

/** A name in the list was clicked: show it in the viewer and hand it to the running op. */
function pick(f) {
  markPicked(f);
  viewFile(f);
  return route([f]);
}

function renderFiles() {
  syncSources();
  fileList.hidden = !uploaded.length;
  const rows = uploaded.map((f) => {
    const row = el('div', { className: f === picked ? 'file picked' : 'file', file: f },
      fileName(f.path, () => pick(f)),
      el('span', { className: 'num muted', textContent: fmtBytes(f.file.size) }),
      el('span', { className: 'actions' }, small('x', () => forget(f), `remove ${f.path} from the list`)));
    if (f === picked) row.setAttribute('aria-current', 'true');
    return row;
  });
  const head = el('div', { className: 'file muted' },
    el('span', { className: 'name', textContent: `${uploaded.length} file${uploaded.length === 1 ? '' : 's'}` }),
    el('span', { className: 'actions' }, small('clear', forgetAll, 'clear the file list')));
  fileList.replaceChildren(head, ...rows);
}

/** Show the start of an uploaded file in the viewer (text / hex, or the image). */
async function viewFile(f) {
  if (!view) {
    const { viewer } = await import('./core/viewer.js');
    view = viewer();
    fileView.append(view.el);
  }
  viewing = f;
  try {
    const bytes = new Uint8Array(await f.file.slice(0, VIEW_BYTES).arrayBuffer());
    if (viewing === f) await view.show(f.path, bytes, f.file.size, { blob: f.file });
  } catch (e) {
    if (viewing === f) view.error(f.path, e.message);
  }
  view.el.scrollIntoView({ block: 'nearest' });
}

function closeView() {
  viewing = null;
  view?.close();
}

/** New files from a drop, a chooser or a URL: list them, then open them. `cmd`: the line that brought them. */
function openFiles(files, cmd) {
  if (!files.length) return;
  hideWelcome();
  const listed = remember(files);
  // Files that come one after another, with no op picked yet, are all for the one that will be.
  if (!current) return chooseOp([...new Set([...(waiting?.files || []), ...listed])], cmd);
  return route(files, cmd);
}

/** Hand files ({ path, file }[]) to the right op, or ask which if none runs. `cmd`: the line to echo if a new op comes up. */
async function route(files, cmd) {
  if (!files.length) return;
  if (!current) return chooseOp(files, cmd);
  const split = await joinSplit(files, OPS.find((o) => o.id === current));
  if (split?.why) {
    const cur = loaded.get(current);
    return screen(cmd || current, line(split.why, 'error'), ...(cur && !cur.failed ? [cur.panel] : []));
  }
  if (split) files = [split.file];
  const types = split ? split.types : await sniff(files);
  const op = pickOp(OPS, files, current, types);
  if (op?.id === 'open') return openWith(files, types, cmd);
  if (!op) {
    screen(cmd, line(`no command takes ${files.length > 1 ? 'these files' : files[0].path}.`, 'error'));
    setCurrent(null);
    return;
  }
  const api = op.id === current && loaded.get(op.id)?.api || await runOp(op, cmd || op.id);
  if (!api?.setFiles) api?.addFiles?.(files); // setFiles ops already have the whole list
}

// ---------------------------------------------------------------- choosing an op
// Files that come while no op runs wait, and the ops that can take them are
// listed like `help`. Clicking one runs its command, as typing it does, and
// whichever op runs next gets the files (runWaiting).

/** What a file is, from its content: { text, several } (lib/fileinfo.js), or null if that can't be said. */
async function describe(file, types) {
  try {
    const { describeFile } = await import('./lib/fileinfo.js');
    return await describeFile(file, types.length ? types[0] : undefined);
  } catch {
    return null;
  }
}

/** The ops this browser can't run: brotli has no fallback for the browser's own (lib/brotli.js). */
async function unsupported() {
  const { canBrotli, canUnbrotli } = await import('./lib/brotli.js');
  return [!canBrotli() && 'brotli', !canUnbrotli() && 'unbrotli'].filter(Boolean);
}

/** List the ops that can take `files` (entries on the list). `cmd`: the line that brought them. */
async function chooseOp(files, cmd) {
  const mine = waiting = { files, types: [] };
  mine.types = await sniff(files);
  const one = files.length === 1;
  const split = await joinSplit(files);
  const whole = split?.file;
  const [d, without] = await Promise.all([whole ? describe(whole.file, split.types) : one ? describe(files[0].file, mine.types) : null, unsupported()]);
  if (waiting !== mine) return; // an op took them, or more files came, meanwhile
  // For a split file: what reads the whole, and what takes the parts as files.
  const forWhole = whole ? opsFor(OPS, [whole], split.types, { several: d?.several, without }).filter((o) => !takesAnything(o.input)) : [];
  const forFiles = opsFor(OPS, files, mine.types, { several: whole ? null : d?.several, all: uploaded, without })
    .filter((o) => !whole || takesAnything(o.input));
  const ops = OPS.filter((o) => forWhole.includes(o) || forFiles.includes(o));
  const best = (whole ? openersFor(OPS, [whole], split.types, d?.several) : one ? openersFor(OPS, files, mine.types, d?.several) : []).filter((o) => ops.includes(o));
  const section = (title, list) => (list.length ? [line(`${title}:`), ...list.map(cmdLine), line(' ')] : []);
  menu = el('div', { className: 'help' },
    line(whole ? `${whole.path}, in ${split.count} parts${d ? `: ${d.text}` : ''}` : one ? `${files[0].path}${d ? `: ${d.text}` : ''}` : `${files.length} files`),
    ...(split?.why ? [line(split.why, 'error')] : []),
    line('choose what to do, or type a command.', 'muted'),
    ...(uploaded.length > files.length ? [line('commands that take several files use the whole list on the left.', 'muted')] : []),
    line(' '),
    ...section('opens it', best),
    ...Object.keys(GROUPS).flatMap((g) => section(GROUPS[g], ops.filter((o) => o.group === g && !best.includes(o)))));
  screen(cmd, menu);
}

/** Run an op and give it the waiting files, if it takes them. */
async function runWaiting(op, cmd, values) {
  let { files, types } = waiting;
  waiting = null;
  const split = await joinSplit(files, op);
  if (split?.file) ({ files, types } = { files: [split.file], types: split.types });
  const takesThem = acceptsFiles(op.input, files, types, true);
  if (op.id === 'open' && takesThem) return openWith(files, types, cmd);
  const api = await runOp(op, cmd, values);
  if (takesThem && !api?.setFiles) api?.addFiles?.(files); // setFiles ops already have the whole list
}

/** Files were taken off the list: they no longer wait, and the ops shown may change. */
function syncWaiting() {
  if (!waiting) return;
  const left = waiting.files.map((f, i) => [f, waiting.types[i]]).filter(([f]) => uploaded.includes(f));
  waiting = left.length ? { files: left.map(([f]) => f), types: left.map(([, t]) => t) } : null;
  if (!menu?.isConnected) return;
  if (waiting) chooseOp(waiting.files);
  else screen(null);
}

// ---------------------------------------------------------------- open
// `open` keeps no files: one dropped or clicked while it runs, or named
// (`open backup.dat`), goes to the op that reads it, with a line saying what
// it is. Only a file no op reads stays in open's own panel. When a second op
// has something else to show (`frames` for an animated GIF, `convert` for a
// layered file's merged image), a line under that offers it.

/** Open files in the op that reads them. `types`: from sniff. `cmd`: the line to echo. */
async function openWith(files, types, cmd = 'open') {
  const d = await describe(files[0].file, types);
  const what = d ? `${d.text} ` : ''; // if it can't be said: only where it went
  const several = d?.several;
  const [target, other] = openersFor(OPS, files, types, several);
  if (!target) {
    const api = current === 'open' && loaded.get('open')?.api || await runOp(OPS.find((o) => o.id === 'open'), cmd);
    return api?.addFiles?.(files);
  }
  const said = [line(`${files[0].path}: ${what}-> ${target.id}`, 'muted')];
  if (other) {
    const why = other.id === 'frames' ? `its ${several} as separate images` : 'to another format';
    said.push(el('div', { className: 'muted' }, 'or: ', button(other.id, () => openInto(files[0], other.id), { link: true }), ` (${why})`));
  }
  const api = await runOp(target, cmd, {}, said);
  if (!api?.setFiles) api?.addFiles?.(files);
}

/** Open a file ({ path, file }, or the path of one on the list) in the op `id`. */
async function openInto(f, id) {
  if (typeof f === 'string') f = findUploaded(f);
  if (typeof f === 'string') return screen(id, line(`${id}: ${f}`, 'error'));
  const api = await runOp(OPS.find((o) => o.id === id), id);
  if (!api?.setFiles) api?.addFiles?.([f]);
}

/** A file on the list by its path, or by its name if only one has it; else a string saying why not. */
function findUploaded(name) {
  const exact = uploaded.filter((u) => u.path === name);
  if (exact.length) return exact[exact.length - 1]; // the newest, if one path was dropped twice
  const named = uploaded.filter((u) => u.path.slice(u.path.lastIndexOf('/') + 1) === name);
  if (named.length === 1) return named[0];
  if (named.length) return `${named.length} files are called '${name}': give the path (${named.slice(0, 3).map((u) => u.path).join(', ')}${named.length > 3 ? ', …' : ''})`;
  return `no file '${name}' on the list${uploaded.length ? '' : ': drop it on the page first'}`;
}

/** `open <name>`: open a file on the list. */
async function openNamed(name, cmd) {
  const f = findUploaded(name);
  if (typeof f === 'string') {
    setCurrent(null);
    return screen(cmd, line(`open: ${f}`, 'error'));
  }
  const split = await joinSplit([f]);
  if (split?.why) {
    setCurrent(null);
    return screen(cmd, line(split.why, 'error'));
  }
  return split ? openWith([split.file], split.types, cmd) : openWith([f], await sniff([f]), cmd);
}

// ---------------------------------------------------------------- URLs
// The page can't connect: each URL is fetched in a network frame
// (core/net.js) at the top of the left column, which shows the connection and
// stays until its [x]. A fetched file goes on the list like a dropped one.

/** Fetch each URL; `then(file)` gets each one that arrives. Says on `status` how it went. */
function fetchAll(urls, status, then) {
  let left = urls.length, failed = 0;
  const host = (u) => new URL(u).host;
  status.textContent = `fetching ${urls.length > 1 ? `${urls.length} files` : `from ${host(urls[0])}`}: the network frame on the left shows it.`;
  for (const url of urls) {
    fetchUrl(url, net).then(then, (e) => {
      failed++;
      if (e.name !== 'AbortError') status.after(line(e.message, 'error'));
    }).finally(() => {
      if (--left) return;
      status.textContent = urls.length === 1 ? (failed ? 'not fetched.' : 'fetched.')
        : failed ? `${urls.length - failed} of ${urls.length} fetched.` : `fetched ${urls.length} files.`;
    });
  }
}

/** A line of URLs: fetch them, then open each like a dropped file. The running op stays on screen meanwhile. */
function fetchLine(urls, cmd) {
  const status = line('', 'muted');
  const cur = loaded.get(current);
  screen(cmd, status, ...(cur && !cur.failed ? [cur.panel] : []));
  fetchAll(urls, status, (f) => openFiles([f], cmd));
}

/** `<cmd> <url> …`: run the op, then hand it each file as it arrives (setFiles ops get the whole list). */
async function fetchInto(op, urls, cmd, values) {
  const status = line('', 'muted');
  const api = await runOp(op, cmd, values, [status]);
  fetchAll(urls, status, async (f) => {
    remember([f]);
    if (api?.setFiles) return;
    const split = await joinSplit([f], op);
    if (!split?.why) api?.addFiles?.([split?.file || f]); // else the parts before it are on their way
  });
}

/** `open <url>`: fetch it, then open it in the op that reads it. */
function openUrls(urls, cmd, name) {
  if (name || urls.length > 1) {
    setCurrent(null);
    return screen(cmd, line('open: give one file or one URL', 'error'));
  }
  const status = line('', 'muted');
  screen(cmd, status);
  setCurrent(null);
  fetchAll(urls, status, async (f) => {
    remember([f]);
    return openWith([f], await sniff([f]), cmd);
  });
}

// ---------------------------------------------------------------- options popup
// Typing a command that has options, then a space, opens a panel of its
// options under the prompt, set to the op's current values plus what's typed.
// Changing a field rewrites the prompt (so it shows the flags); typing flags
// sets the fields. Enter runs the line either way.

const popup = el('div', { id: 'opts', className: 'popup', hidden: true, role: 'group' });
form.after(popup);
let popupOp = null; // the op the popup is showing
let popupForm = null;

function hidePopup() {
  popup.hidden = true;
  popupOp = popupForm = null;
}

/** The op (and an alias's words) named by the prompt's first word, once a space follows it. */
function typedCmd() {
  const m = /^\s*(\S+)\s/.exec(input.value);
  return m ? lookup(m[1]) : null;
}
const typedOp = () => typedCmd()?.op;
/** The words after the command, an alias's first (URLs left out: they're sources, not options). */
const typedArgs = () => [...(typedCmd()?.pre || []), ...tokenize(input.value).slice(1).filter((w) => !isUrl(w))];

/** Show or update the popup from what's typed at the prompt. */
function syncPopup() {
  const op = typedOp();
  if (!op?.options) return hidePopup();
  hideWelcome(); // it could cover the popup
  const { values, errors, bad } = parseArgs(op, typedArgs());
  const shown = { ...optionValues(op), ...values };
  if (popupOp !== op) {
    popupOp = op;
    popupForm = optionsForm(op, shown, fromPopup);
    popupForm.set(shown, bad);
    popup.setAttribute('aria-label', `${op.id} options`);
    popup.replaceChildren(
      el('div', { className: 'popup-head' }, el('strong', { textContent: op.id }), ' options',
        el('span', { className: 'spacer' }), el('button', { type: 'button', className: 'link', textContent: 'esc', onclick: closePopup })),
      popupForm.el,
      el('div', { className: 'popup-errors error' }),
      el('div', { className: 'muted', textContent: 'enter runs · tab moves between fields · esc closes' }));
  } else {
    popupForm.set(shown, bad);
  }
  popup.querySelector('.popup-errors').replaceChildren(...errors.map((e) => line(e)));
  popup.hidden = false;
}

/** A field changed: write the prompt line that gives these values. */
function fromPopup(vals) {
  const op = popupOp;
  const now = optionValues(op), dflt = defaults(op);
  // List what differs from the defaults (the whole setup), and anything changed back to a default.
  const base = Object.fromEntries(Object.keys(vals).map((k) => [k, sameValue(vals[k], dflt[k]) && sameValue(vals[k], now[k]) ? vals[k] : Symbol('show')]));
  // URLs typed on the line stay, after the flags.
  const rest = [formatArgs(op, vals, base), ...tokenize(input.value).slice(1).filter(isUrl).map(quote)].filter(Boolean).join(' ');
  input.value = `${op.id} ${rest}${rest ? ' ' : ''}`;
  const { errors, bad } = parseArgs(op, tokenize(input.value).slice(1).filter((w) => !isUrl(w)));
  popup.querySelector('.popup-errors').replaceChildren(...errors.map((e) => line(e)));
  popupForm.mark(bad);
}

function closePopup() {
  hidePopup();
  input.focus();
}

/** Open the popup for an op (its panel's [options] button): the prompt gets its current settings. */
function editOptions(op) {
  const args = formatArgs(op, optionValues(op));
  input.value = `${op.id} ${args}${args ? ' ' : ''}`;
  syncPopup();
  popupForm?.focus();
  popup.scrollIntoView({ block: 'nearest' });
}

popup.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { e.preventDefault(); closePopup(); }
  else if (e.key === 'Enter' && e.target.matches('input, select')) { e.preventDefault(); form.requestSubmit(); }
});

// ---------------------------------------------------------------- input

form.addEventListener('submit', (e) => {
  e.preventDefault();
  const cmd = input.value;
  input.value = '';
  run(cmd);
});

input.addEventListener('input', syncPopup);

input.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
    if (!past.length) return;
    e.preventDefault();
    histPos = Math.max(0, Math.min(past.length, histPos + (e.key === 'ArrowUp' ? -1 : 1)));
    input.value = past[histPos] ?? '';
    syncPopup();
  } else if (e.key === 'Escape' && !popup.hidden) {
    e.preventDefault();
    hidePopup();
  } else if (e.key === 'Tab' && !e.shiftKey && typedOp()?.options) {
    // After a command with options: complete the word being typed, or go into the popup.
    const op = typedOp();
    const words = typedArgs();
    const last = /\s$/.test(input.value) ? '' : words.pop() ?? '';
    let matches = last ? completeArg(op, words, last) : [];
    // `open <name>`: the files on the list.
    if (op.id === 'open' && !words.length && !last.startsWith('-')) {
      matches = [...new Set(uploaded.map((u) => u.path))].filter((p) => p.startsWith(last)).map(quote);
    }
    e.preventDefault();
    if (matches.length === 1) {
      input.value = `${input.value.slice(0, input.value.length - last.length)}${matches[0]} `;
      hint.textContent = '';
      syncPopup();
    } else if (matches.length) {
      hint.textContent = matches.join('  ');
    } else if (!popup.hidden) {
      popupForm.focus();
    }
  } else if (e.key === 'Tab' && input.value.trim() && !e.shiftKey) {
    // Only complete when there is something typed, so Tab still moves focus otherwise.
    // The first word is a command; after help / reset, a word from argWords.
    const typed = input.value.trimStart().toLowerCase();
    const m = /^(\S+)\s+(\S*)$/.exec(typed);
    const args = m && argWords(ALIASES[m[1]] || m[1]);
    if (m && !args) return;
    const word = m ? m[2] : typed;
    const matches = (args || names()).filter((n) => n.startsWith(word));
    if (!matches.length) return;
    e.preventDefault();
    const head = m ? input.value.slice(0, input.value.length - m[2].length) : '';
    if (matches.length === 1) { input.value = `${head}${matches[0]} `; hint.textContent = ''; syncPopup(); }
    else hint.textContent = matches.join('  ');
  }
});

const pickFiles = async () => {
  const op = OPS.find((o) => o.id === current);
  const { multiple = true, accept = '', split, programs } = op?.input || {};
  openFiles(await chooseFiles({ multiple: !!split || multiple, accept: [accept, split && PART_NAMES[split], programs && '.exe'].filter(Boolean).join() }));
};
const pickFolder = async () => openFiles(await chooseFiles({ folder: true }));
document.getElementById('choose-files').onclick = document.getElementById('welcome-files').onclick = pickFiles;
folderBtn.onclick = document.getElementById('welcome-folder').onclick = pickFolder;
document.getElementById('show-help').onclick = () => run('help');

// The frame closes on its [x], a click anywhere outside it, or Escape.
document.getElementById('welcome-close').onclick = hideWelcome;
addEventListener('click', (e) => {
  // chooseFiles clicks an input it adds to the page: that isn't the user clicking outside.
  if (!welcome.contains(e.target) && !e.target.matches?.('input[type=file]')) hideWelcome();
});
addEventListener('keydown', (e) => { if (e.key === 'Escape') hideWelcome(); });

// The whole page is a drop target; the zone at the top (or the frame, while it's open) lights up.
const lightUp = (on) => [drop, welcome].forEach((n) => n.classList.toggle('over', on));
addEventListener('dragover', (e) => {
  if (![...e.dataTransfer.types].includes('Files')) return;
  e.preventDefault();
  lightUp(true);
});
addEventListener('dragleave', (e) => { if (!e.relatedTarget) lightUp(false); });
addEventListener('drop', async (e) => {
  lightUp(false);
  if (![...e.dataTransfer.types].includes('Files')) return;
  e.preventDefault();
  openFiles(await filesFromDrop(e.dataTransfer));
});

/** Take what was pasted (core/clipboard.js): { files, note }, or { line } for the prompt. */
async function takePaste({ files, note, line: text, whole }) {
  if (files) {
    await openFiles(files);
    if (note) hint.textContent = note; // last: a new screen clears it
    return;
  }
  // Not run until Enter: a paste on its own never connects anywhere.
  hideWelcome();
  input.focus();
  if (whole) input.value = '';
  input.setRangeText(text, input.selectionStart, input.selectionEnd, 'end');
  input.dispatchEvent(new Event('input'));
}

// Typing goes on as usual in a text field: only files are taken from it, and at the prompt text that can't be a command.
const TEXT_FIELD = 'textarea, select, [contenteditable], input:not([type=checkbox], [type=radio], [type=range], [type=color], [type=button])';
addEventListener('paste', async (e) => {
  if (e.defaultPrevented || !e.clipboardData) return;
  const field = e.target.closest?.(TEXT_FIELD);
  let found = pastedFiles(e.clipboardData, !!field);
  if (!found && (!field || field === input)) found = pastedText(e.clipboardData.getData('text/plain'), field ? input.value : null);
  if (!found) return;
  e.preventDefault();
  takePaste(found.then ? await found : found);
});

// [paste]: for phones, which have no paste key. The browser may ask first.
for (const id of ['paste', 'welcome-paste']) {
  const b = document.getElementById(id);
  b.hidden = !canRead();
  b.onclick = async () => {
    try {
      await takePaste(await readClipboard());
    } catch (e) {
      hideWelcome(); // it could cover the line that says why
      hint.textContent = `paste: ${e.message}`;
    }
  };
}

// A link typed or followed in this tab (the page's own updates don't fire hashchange).
addEventListener('hashchange', () => {
  const cmd = linkLine(location.hash);
  if (cmd) run(cmd);
});

// A change in an op's panel (its select, a box) is saved and changes the link.
out.addEventListener('change', () => { persist(); updateLink(); });

const start = linkLine(location.hash);
if (start) run(start);
else welcome.hidden = false;
