import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readNotebook, prepare, classify, normalize } from '../judge.js';

const nb = (sources, extra = {}) => JSON.stringify({ nbformat: 4, cells: sources.map(source => ({ cell_type: 'code', source, execution_count: 1, outputs: [], metadata: {} })), ...extra });
const cellsOf = (...s) => readNotebook(nb(s)).cells;
const err = (types, msg, more = {}) => ({ types: [...types, 'Exception', 'BaseException', 'object'], msg, last: `${types[0]}: ${msg}`, filename: '', name: null, errno: null, lineno: 1, traceback: '', ...more });
const judge = (error, sources = ['x'], files = [], more = {}) =>
  classify({ status: 'error', cell: 1, error, cwd: '', versions: 'numpy 0', ...more }, cellsOf(...sources), files);

test('source may be a string or an array; markdown and empty cells are not counted', () => {
  const text = JSON.stringify({ nbformat: 4, cells: [{ cell_type: 'markdown', source: 'a' }, { cell_type: 'code', source: ['a=1\n', 'b=2'] }, { cell_type: 'code', source: '  ' }, { cell_type: 'code', source: 'c=3' }] });
  assert.deepEqual(readNotebook(text).cells.map(c => c.source), ['a=1\nb=2', 'c=3']);
});

test('nbformat 3, broken JSON and another language are not read', () => {
  for (const text of [JSON.stringify({ nbformat: 3, worksheets: [] }), '{"cells": [', 'null']) assert.equal(readNotebook(text).error, 'This file is not a notebook this page can read');
  assert.ok(readNotebook(nb(['1'], { metadata: { kernelspec: { language: 'R' } } })).error);
});

test('preparation: magics and shell lines are skipped', () => {
  assert.equal(prepare('%matplotlib inline\n!pip install x\na = 1'), '\n\na = 1');
  assert.equal(prepare('files = !ls'), '');
  assert.equal(prepare('!pip install a \\\n  b\nc = 1'), '\n\nc = 1');
});
test('preparation: %%time and %%capture run the rest, other cell magics skip the cell', () => {
  assert.equal(prepare('%%time\na = 1'), '\na = 1');
  assert.equal(prepare('%%capture out\n%matplotlib inline\na = 1'), '\n\na = 1');
  for (const s of ['%%bash\nls', '%%writefile a.py\nx', '%%timeit\nx']) assert.equal(prepare(s), null);
});
test('preparation: pip install and help lines are skipped', () => {
  for (const s of ['pip install numpy', 'pip3 install numpy', '?print', 'np.mean?', 'str??']) assert.equal(prepare(s), '');
});
test('preparation: indented magics become pass', () => {
  assert.equal(prepare('if True:\n    !ls\n    %time'), 'if True:\n    pass\n    pass');
});
test('preparation: a % or ! inside brackets or a string is left alone', () => {
  for (const s of ['x = ("%d items"\n     % 3)', 's = """\n%s\n!\n"""', 'y = a \\\n % 2', 'z = 1 != 2']) assert.equal(prepare(s), s);
});

test('network error', () => {
  for (const e of [err(['URLError', 'OSError'], '<urlopen error unknown url type: https>'), err(['ConnectionError', 'OSError'], 'x'), err(['JsException'], 'NetworkError: Failed to execute send')])
    assert.equal(judge(e).reason, 'This cell downloads data. The browser blocks this kind of request.');
});
test('input()', () => {
  const text = 'This cell waits for typed input.';
  assert.equal(judge(err(['StdinNotImplementedError'], '')).reason, text);
  for (const e of [err(['OSError'], '[Errno 29] I/O error', { errno: 29 }), err(['EOFError'], 'EOF')])
    assert.equal(judge({ ...e, traceback: 'x = input()' }).reason, text);
  assert.equal(judge(err(['EOFError'], 'Ran out of input', { traceback: 'pickle.load(f)' })).state, 'stopped');
  assert.equal(judge(err(['ValueError'], 'bad input')).state, 'stopped');
});
test('missing module and missing optional package', () => {
  assert.equal(judge(err(['ModuleNotFoundError', 'ImportError'], "No module named 'yfinance'", { name: 'yfinance' })).reason, 'The browser Python does not have yfinance.');
  assert.equal(judge(err(['ImportError'], "Missing optional dependency 'tabulate'.")).reason, 'The browser Python does not have tabulate.');
  assert.equal(judge(err(['ImportError'], '`Import tabulate` failed.  Use pip')).reason, 'The browser Python does not have tabulate.');
  assert.equal(judge(err(['ModuleNotFoundError', 'ImportError'], "No module named 'helpers'", { name: 'helpers' }), ['x'], ['lib/helpers.py']).state, 'stopped');
});
test('browser limits', () => {
  const text = 'This cell uses something the browser Python cannot do.';
  for (const e of [err(['OSError'], '[Errno 138] emscripten does not support processes.'), err(['RuntimeError'], "can't start new thread"),
    err(['ModuleNotFoundError', 'ImportError'], "No module named '_tkinter'", { name: '_tkinter' }), err(['OverflowError'], 'value out of bounds for int32'), err(['MemoryError'], '')])
    assert.equal(judge(e).reason, text);
  assert.equal(judge(err(['TypeError'], "'<' not supported between instances of 'str' and 'int'")).state, 'stopped');
});
test('timeout and crash', () => {
  for (const [status, reason] of [['timeout', 'Stopped after 60 seconds in cell 2.'], ['crash', 'The run stopped unexpectedly in cell 2.']]) {
    const v = classify({ status, cell: 2 }, cellsOf('a', 'b'), []);
    assert.deepEqual([v.state, v.title, v.reason], ['notjudged', 'Not judged', reason]);
  }
});
test('preparation: %time, %pylab and %run are carried out', () => {
  assert.equal(prepare('x = %time f(\n  %s)\n%time y = 1'), 'x = f(\n  %s)\ny = 1');
  assert.match(prepare('%pylab inline'), /^from pylab import \*/);
  assert.equal(prepare('%run -i "a b.ipynb" 3'), '__cleanrun__("a b.ipynb")');
  assert.equal(prepare('%run -m mod\n%timeit f()'), '\n');
});

const fnf = p => err(['FileNotFoundError', 'OSError'], `[Errno 44] No such file or directory: '${p}'`, { filename: p, errno: 44 });
test('absolute path, file not dropped and dropped', () => {
  for (const p of ['/Users/a/Desktop/g.csv', '/home/a/g.csv', '/content/g.csv', 'C:\\d\\g.csv', 'C:/d/g.csv', '~/g.csv', '/kaggle/input/g.csv']) {
    const v = judge(fnf(p));
    assert.equal(v.reason, 'This path exists only on the computer where the notebook was written.', p);
    assert.equal(v.change, 'Put g.csv next to the notebook and use the relative path.', p);
  }
  const v = judge(fnf('/Users/a/grades.csv'), ['x'], ['grades.csv']);
  assert.deepEqual([v.state, v.change], ['stopped', "grades.csv is here. Change the path to 'grades.csv'."]);
});
test('relative path: backslashes, other folder, not dropped', () => {
  assert.equal(judge(fnf('data\\g.csv')).reason, 'Use / instead of \\ in this path.');
  const other = judge(fnf('data/g.csv'), ['x'], ['raw/g.csv']);
  assert.match(other.reason, /data\/g\.csv.*raw\/g\.csv/);
  const gone = judge(fnf('../data/g.csv'), ['x'], [], { cwd: 'src' });
  assert.deepEqual([gone.change, gone.addFile], ['Add ../data/g.csv and run again.', 'data/g.csv']);
  const capitals = judge(fnf('Data.csv'), ['x'], ['data.csv']);
  assert.match(capitals.reason, /asks for Data\.csv, but your file is data\.csv/);
  assert.deepEqual([capitals.change, capitals.addFile], ["Change the path to 'data.csv', or rename the file.", undefined]);
  assert.match(judge(fnf('g.csv'), ['x'], ['G.csv', 'raw/g.csv']).reason, /g\.csv is at raw\/g\.csv/);
  // saving into a folder that is not there
  const pandas = d => err(['OSError'], `Cannot save file into a non-existent directory: '${d}'`);
  for (const e of [{ ...fnf('out/x.png'), write: true }, pandas('out'), { ...fnf('/work/drop/out/x.png'), write: true }]) {
    const v = judge(e);
    assert.deepEqual([v.state, v.change, v.addFile, v.again], ['stopped', "Create the folder first, for example with os.makedirs('out', exist_ok=True).", undefined, false]);
  }
  for (const e of [{ ...fnf('/Users/a/Desktop/x.png'), write: true }, pandas('C:\\d')])
    assert.equal(judge(e).change, 'Save next to the notebook with a relative path.');
  for (const s of ['!mkdir out', '%mkdir out', '!mkdir -p out', '%%bash\nmkdir out']) {
    assert.equal(judge(pandas('out'), [s, 'x'], [], { cell: 2 }).state, 'notjudged', s);
    assert.equal(judge(fnf('g.csv'), [s, 'x'], [], { cell: 2 }).state, 'stopped', s);
  }
});
test('a skipped download makes a later missing file Not judged', () => {
  for (const s of ['!wget http://x/g.csv', '!curl -O x', '!unzip a.zip', '!gdown 1', '%%bash\nwget x']) {
    const v = judge(fnf('g.csv'), [s, 'x'], [], { cell: 2 });
    assert.deepEqual([v.state, v.reason], ['notjudged', 'A shell command that may create this file does not run in the browser']);
  }
});

const nameError = n => err(['NameError'], `name '${n}' is not defined`, { name: n });
test('NameError: later cell, no cell', () => {
  const later = judge(nameError('df'), ['print(df)', 'a=1', 'df = 1']);
  assert.deepEqual([later.reason, later.change], ['`df` is used here but first created in cell 3.', 'Move cell 3 above this one.']);
  for (const s of ['a, df = f()', 'import df', 'from m import a, df', 'def df():\n  pass', 'for i, df in x:\n  pass']) assert.match(judge(nameError('df'), ['df', s]).reason, /cell 2/, s);
  const nowhere = judge(nameError('df'), ['print(df)', 'print(df == 1)']);
  assert.deepEqual([nowhere.reason, nowhere.change], ['`df` is used here and no cell creates it.', 'Add the missing cell back, or correct the name.']);
  for (const n of ['get_ipython', 'Out', 'In', '_', '_3', '_i']) {
    const v = judge(nameError(n));
    assert.deepEqual([v.state, v.reason, v.change], ['notjudged', `This cell uses ${n}, which exists only inside Jupyter.`, undefined]);
  }
  for (const n of ['Output', '_x', 'i3', '__name']) assert.equal(judge(nameError(n)).state, 'stopped', n);
});
test('syntax and indentation errors', () => {
  for (const t of [['SyntaxError'], ['IndentationError', 'SyntaxError']]) {
    const v = judge(err(t, 'bad', { lineno: 3 }));
    assert.deepEqual([v.line, v.change], [3, 'Fix this line.']);
    assert.match(v.reason, /line 3/);
  }
});
test('other errors keep Python\'s line; library version hint', () => {
  const v = judge(err(['ValueError'], 'bad value'));
  assert.deepEqual([v.reason, v.change], ['ValueError: bad value', undefined]);
  assert.match(judge(err(['TypeError'], "f() got an unexpected keyword argument 'x'")).change, /newer library version.*numpy 0/);
});
test('ran to the end lists only dropped files that were opened, and claims nothing more', () => {
  const v = classify({ status: 'ok', opened: ['b.csv', 'made.txt'] }, cellsOf('a', 'b'), ['a.ipynb', 'b.csv']);
  assert.deepEqual([v.title, v.reason, v.opened], ['Ran to the end', 'All 2 cells ran in a new Python.', ['b.csv']]);
  assert.doesNotMatch(v.title + v.reason, /correct|reproducib|safe/i);
});
test('saved copy note only when the saved cell ran without an error', () => {
  assert.equal(judge(err(['ValueError'], 'x')).note, 'The saved copy shows no error here.');
  const cells = [{ source: 'x', savedRun: null, savedError: false, tags: [] }];
  assert.equal(classify({ status: 'error', cell: 1, error: err(['ValueError'], 'x') }, cells, []).note, undefined);
});
test('markup in a cell source and a file name stays plain text', () => {
  const evil = '<img src=x onerror=alert(1)>';
  assert.equal(cellsOf(evil)[0].source, evil);
  assert.equal(prepare(evil), evil);
  const v = classify({ status: 'ok', opened: [evil] }, cellsOf(evil), [evil]);
  assert.deepEqual(v.opened, [evil]);
  assert.match(judge(fnf(evil + '.csv')).reason, /<img/);
  for (const f of ['../app.js', '../judge.js']) assert.doesNotMatch(readFileSync(new URL(f, import.meta.url), 'utf8'), /innerHTML|insertAdjacentHTML|outerHTML/);
});
test('normalize', () => assert.equal(normalize('a/./b/../c//d'), 'a/c/d'));

test('a second run is asked for only when a stop is not a missing file, an undefined name or a syntax error', () => {
  assert.equal(judge(err(['KeyError', 'LookupError'], '-1')).again, true);
  for (const e of [err(['FileNotFoundError', 'OSError'], 'x'), err(['NameError'], "name 'a' is not defined", { name: 'a' }), err(['IndentationError', 'SyntaxError'], 'x')])
    assert.ok(!judge(e).again);
  assert.ok(!judge(err(['EOFError'], 'x', { traceback: 'input()' })).again);
});
