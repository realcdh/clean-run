import { readNotebook, prepare, classify, normalize } from './judge.js';

const LIMIT_MS = 60000, MAX_BYTES = 200 * 1024 * 1024;
const RELEASE = '314.0.8', OLDER = { release: '0.29.5', pandas: '2.3.3' }; // Pyodide releases
const SKIP = new Set(['.ipynb_checkpoints', '.git', 'node_modules', '__MACOSX', '.DS_Store']);
const SAMPLES = { desktop_path: ['grades.csv'], deleted_cell: [], out_of_order: [], asks_input: [], last_item: [], ok: ['scores.csv'] };
const $ = id => document.getElementById(id);

let files = new Map(); // relative path -> File
let notebook = '';
let worker = null, timer = 0, runId = 0;

function el(tag, text, attrs = {}) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  return node;
}
// Only our own NameError sentences: `name` becomes <code>. Python's messages are shown as they are.
function rich(tag, text, attrs) {
  const node = el(tag, undefined, attrs);
  text.split('`').forEach((part, i) => node.append(i % 2 ? el('code', part) : part));
  return node;
}

function stop() {
  runId++;
  worker?.terminate();
  worker = null;
  clearTimeout(timer);
  $('stop').hidden = true;
  $('progress').textContent = '';
}

function clear() {
  stop();
  const r = $('result');
  r.replaceChildren();
  delete r.dataset.state;
  delete r.dataset.cell;
  delete r.dataset.second;
  $('picker').replaceChildren();
}

/** entries: [{path, file}] */
function load(entries) {
  clear();
  entries = entries.filter(e => !e.path.split('/').some(part => SKIP.has(part)));
  if (!entries.length) return message('Add a .ipynb file');
  const top = entries[0].path.split('/')[0];
  if (entries.every(e => e.path.startsWith(top + '/'))) entries = entries.map(e => ({ path: e.path.slice(top.length + 1), file: e.file }));
  files = new Map();
  if (entries.reduce((n, e) => n + e.file.size, 0) > MAX_BYTES) return message('These files are larger than 200 MB. Add the notebook and only the data it reads.');
  for (const e of entries) files.set(normalize(e.path), e.file);
  const books = [...files.keys()].filter(p => p.toLowerCase().endsWith('.ipynb')).sort();
  if (!books.length) return message('Add a .ipynb file');
  if (books.length === 1) return run(books[0]);
  $('picker').append(el('p', 'Choose the notebook to run:'));
  const list = el('ul');
  for (const path of books) {
    const b = el('button', path, { type: 'button' });
    b.onclick = () => run(path);
    const li = el('li');
    li.append(b);
    list.append(li);
  }
  $('picker').append(list);
}

function message(text) { $('result').replaceChildren(el('p', text, { class: 'reason' })); $('result').dataset.state = 'message'; }

async function run(path) {
  notebook = path;
  stop();
  const id = runId;
  $('result').replaceChildren();
  delete $('result').dataset.state;
  delete $('result').dataset.second;
  const read = readNotebook(await files.get(path).text());
  if (id !== runId) return;
  if (read.error) return show({ state: 'notjudged', title: 'Not judged', reason: read.error }, [], {});
  const { cells } = read;
  if (!cells.length) return show({ state: 'notjudged', title: 'Not judged', reason: 'This notebook has no code cells.' }, [], {});
  const cwd = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
  const started = performance.now();
  const judge = result => {
    result.cwd = cwd;
    return classify(result, cells, [...files.keys()]);
  };

  // A blob worker inherits this page's Content-Security-Policy; a worker loaded by URL would not.
  let code;
  try {
    const response = await fetch('worker.js');
    if (!response.ok) throw new Error(response.status);
    code = await response.text();
  } catch { return id === runId && show(judge({ status: 'load_error' }), cells, {}); }
  if (id !== runId) return;
  const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
  const codes = cells.map(c => prepare(c.source));
  const runs = {}; // prepared cells of the notebooks that %run may call
  if (codes.some(c => c?.includes('__cleanrun__(')))
    for (const [p, file] of files) {
      if (!p.endsWith('.ipynb')) continue;
      const other = readNotebook(await file.text());
      if (other.cells) runs['/work/drop/' + p] = other.cells.map(c => prepare(c.source));
    }
  if (id !== runId) return;
  const job = {
    codes, runs,
    tagged: cells.map(c => c.tags.includes('raises-exception')),
    cwd,
    files: [...files].map(([p, file]) => ({ path: p, file })),
  };

  // One new worker on one Pyodide release. done() gets the result after the worker is gone.
  function execute(release, done) {
    const id = runId;
    let current = 1, versions = '';
    const finish = result => {
      if (id !== runId) return;
      stop();
      result.versions ||= versions;
      done(result);
    };
    $('progress').textContent = 'Downloading Python (first visit only)';
    $('stop').hidden = false;
    worker = new Worker(url, { type: 'module' });
    worker.onmessage = ({ data }) => {
      if (id !== runId) return;
      if (data.type === 'done') return finish(data);
      current = data.cell;
      versions = data.versions;
      if (current === 1) {
        document.body.dataset.loadMs ||= Math.round(performance.now() - started);
        timer = setTimeout(() => finish({ status: 'timeout', cell: current }), LIMIT_MS);
      }
      $('progress').textContent = `Running cell ${current} of ${cells.length}`;
    };
    worker.onerror = () => finish(versions ? { status: 'crash', cell: current } : { status: 'load_error' });
    worker.postMessage({ release, ...job });
  }

  delete document.body.dataset.loadMs;
  execute(RELEASE, result => {
    const v = judge(result);
    show(v, cells, result);
    if (!v.again) return;
    $('result').dataset.second = 'pending';
    execute(OLDER.release, second => {
      const w = judge(second);
      secondLine(w.state === 'ran' ? `On pandas ${OLDER.pandas} it ran to the end. Check which version your course uses.`
        : w.addFile ? `On pandas ${OLDER.pandas} it stopped at cell ${w.cell} because ${w.addFile.split('/').at(-1)} is missing. Add it to see if the notebook runs to the end.`
        : w.state === 'stopped' ? `On pandas ${OLDER.pandas} it stopped at cell ${w.cell}.`
        : 'The second run was not judged.');
      if (w.addFile) $('second').after(...addFile(w.addFile));
      if (second.versions) $('second').after(el('p', `First run: ${result.versions}. Second run: ${second.versions}.`, { class: 'note' }));
    });
  });
}

// The first verdict stays as it is; this only fills the line under the reason.
function secondLine(text) {
  $('second').textContent = text;
  $('result').dataset.second = 'done';
}

// The button that adds one missing file and runs the notebook again.
function addFile(path) {
  const input = el('input', undefined, { type: 'file', id: 'add-input', hidden: '' });
  const b = el('button', 'Add file', { type: 'button', id: 'add', 'data-path': path });
  b.onclick = () => input.click();
  input.onchange = () => {
    const file = input.files[0];
    if (!file) return;
    // Same name: it goes where the notebook looks. Other name: beside the notebook.
    const dir = notebook.includes('/') ? notebook.slice(0, notebook.lastIndexOf('/') + 1) : '';
    files.set(file.name === path.split('/').at(-1) ? path : dir + file.name, file);
    run(notebook);
  };
  return [b, input];
}

function show(v, cells, result) {
  const box = $('result');
  box.replaceChildren();
  box.append(el('p', notebook + (cells.length ? ` · ${cells.length} cells` : ''), { class: 'file' }));
  box.append(el('h2', v.title, { class: 'verdict ' + v.state }));
  const source = v.cell && cells[v.cell - 1]?.source;
  if (source) {
    if (v.state === 'notjudged') box.append(el('p', `Cell ${v.cell}`));
    const pre = el('pre', undefined, { tabindex: '0', 'aria-label': `Code of cell ${v.cell}` + (v.line ? `, line ${v.line} fails` : '') });
    source.split('\n').forEach((line, i) => {
      const bad = i + 1 === v.line;
      pre.append(el(bad ? 'mark' : 'span', (bad ? '> ' : '  ') + line + '\n'));
    });
    box.append(pre);
  }
  const block = (label, text, cls) => { box.append(el('h3', label), (v.names ? rich : el)('p', text, { class: cls })); };
  if (v.state === 'ran') box.append(el('p', v.reason, { class: 'reason' }));
  else block('Reason', v.reason, 'reason');
  if (v.again) box.append(el('p', '', { id: 'second' }));
  if (v.change) block('Change', v.change, 'change');
  if (v.addFile) box.append(...addFile(v.addFile));
  if (v.note) box.append(el('p', v.note, { class: 'note' }));
  if (v.opened?.length) {
    box.append(el('h3', 'Hand these in with the notebook'));
    const list = el('ul', undefined, { class: 'opened' });
    for (const f of v.opened) list.append(el('li', f));
    box.append(list);
  }
  if (result.versions) {
    const d = el('details');
    d.append(el('summary', 'Traceback and package versions'));
    if (result.error) d.append(el('pre', result.error.traceback, { tabindex: '0' }));
    d.append(el('p', result.versions));
    box.append(d);
  }
  box.dataset.state = v.state;
  box.dataset.cell = v.cell ?? '';
}

async function sample(name) {
  clear();
  const names = [`${name}.ipynb`, ...SAMPLES[name]];
  try {
    load(await Promise.all(names.map(async n => {
      const r = await fetch(`samples/${n}`);
      if (!r.ok) throw new Error(r.status);
      return { path: n, file: new File([await r.blob()], n) };
    })));
  } catch { message('The sample could not be loaded.'); }
}

// readEntries returns at most 100 entries per call.
async function walk(entry, prefix, out) {
  if (SKIP.has(entry.name)) return;
  if (entry.isFile) {
    const file = await new Promise((ok, no) => entry.file(ok, no));
    out.push({ path: prefix + entry.name, file });
    return;
  }
  const reader = entry.createReader();
  for (;;) {
    const batch = await new Promise((ok, no) => reader.readEntries(ok, no));
    if (!batch.length) break;
    for (const child of batch) await walk(child, prefix + entry.name + '/', out);
  }
}

const drop = $('drop');
for (const type of ['dragenter', 'dragover']) addEventListener(type, e => { e.preventDefault(); drop.classList.add('over'); });
addEventListener('dragleave', e => { if (!e.relatedTarget) drop.classList.remove('over'); });
addEventListener('drop', async e => {
  e.preventDefault();
  drop.classList.remove('over');
  const entries = [...e.dataTransfer.items].map(i => i.webkitGetAsEntry?.()).filter(Boolean);
  const loose = [...e.dataTransfer.files];
  const out = [];
  try {
    if (entries.length) for (const entry of entries) await walk(entry, '', out);
    else out.push(...loose.map(file => ({ path: file.name, file })));
  } catch { clear(); return message('These files could not be read. Use "Choose files" or "Choose folder".'); }
  load(out);
});
for (const kind of ['files', 'folder']) {
  const input = $(kind + '-input');
  $('choose-' + kind).onclick = () => input.click();
  input.onchange = () => {
    load([...input.files].map(file => ({ path: file.webkitRelativePath || file.name, file })));
    input.value = '';
  };
}
for (const b of document.querySelectorAll('[data-sample]')) b.onclick = () => sample(b.dataset.sample);
$('stop').onclick = () => {
  stop();
  $('progress').textContent = 'Stopped.';
  if ($('result').dataset.second === 'pending') secondLine('The second run was not judged.');
};
