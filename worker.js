// Runs one notebook in one new Pyodide. app.js creates a new worker per run and terminates it afterwards.
const quiet = { messageCallback: () => {}, errorCallback: () => {} };

// The runner lives in its own namespace: a notebook may rebind json, os, start or opened.
const RUNNER = `
import sys, os, json, linecache, traceback, warnings, builtins, __main__
from pyodide.code import eval_code_async
warnings.filterwarnings('ignore')
os.environ['MPLBACKEND'] = 'AGG'
__main__.__dict__['display'] = lambda *a, **k: None
ROOT = '/work/drop/'
opened, writes = set(), {}  # writes: path as given -> was it last opened to write
def _audit(event, args):
    if event == 'open' and isinstance(args[0], str):
        writes[args[0]] = bool(set(args[1]) & set('wax') if isinstance(args[1], str) else args[1] is None and args[2] & os.O_WRONLY)
        p = os.path.abspath(args[0])
        if p.startswith(ROOT) and not writes[args[0]]: opened.add(p[len(ROOT):])
_runs = {}
def _cleanrun(path):  # %run. ponytail: runs in the notebook's own namespace, no top-level await
    if not os.path.exists(path) and os.path.exists(path + '.py'): path += '.py'
    with open(path, encoding='utf-8', errors='replace') as f: text = f.read()
    for code in _runs.get(os.path.abspath(path), [text]):
        if code is not None: exec(compile(code, path, 'exec'), __main__.__dict__)
def start(cwd, runs):
    os.chdir(cwd); sys.path.insert(0, cwd); sys.addaudithook(_audit)
    _runs.update(json.loads(runs)); __main__.__dict__['__cleanrun__'] = _cleanrun
async def run(src, name):
    linecache.cache[name] = (len(src), None, src.splitlines(True), name)
    try:
        await eval_code_async(src, __main__.__dict__, filename=name)
    except BaseException as e:
        tb = e.__traceback__.tb_next
        line = None
        t = tb
        while t:
            if t.tb_frame.f_code.co_filename == name: line = t.tb_lineno
            t = t.tb_next
        if isinstance(e, SyntaxError) and e.filename == name: line = e.lineno
        fn = getattr(e, 'filename', None) if isinstance(e, OSError) else None
        fn = os.fsdecode(fn) if isinstance(fn, (str, bytes)) else ''
        missing = getattr(e, 'name', None)
        return json.dumps(dict(
            types=[c.__name__ for c in type(e).__mro__], msg=str(e)[:2000],
            last=(traceback.format_exception_only(type(e), e)[-1].strip() if isinstance(e, SyntaxError)
                  else type(e).__name__ + ': ' + str(e).split('\\n')[0])[:500],
            filename=fn, write=writes.get(fn, False),
            name=missing if isinstance(missing, str) else None,
            errno=getattr(e, 'errno', None), lineno=line,
            traceback=''.join(traceback.format_exception(type(e), e, tb))[-20000:]))
def opened_files():
    return json.dumps(sorted(opened))
def versions():
    import numpy, pandas, matplotlib, platform
    return f'Python {platform.python_version()}, numpy {numpy.__version__}, pandas {pandas.__version__}, matplotlib {matplotlib.__version__}'
`;

onmessage = async ({ data: { release, codes, tagged, cwd, files, runs } }) => {
  const PYODIDE = `https://cdn.jsdelivr.net/pyodide/v${release}/full/`;
  let py, run, openedFiles, versions, targets = [];
  try {
    const { loadPyodide } = await import(PYODIDE + 'pyodide.mjs');
    py = await loadPyodide({ indexURL: PYODIDE, stdout: () => {}, stderr: () => {} });
    py.setStdin({ error: true }); // input() raises OSError 29 instead of calling prompt()
    await py.loadPackage(['numpy', 'pandas', 'matplotlib', 'jinja2'], quiet);
    py.FS.mkdirTree('/work/drop/' + cwd);
    for (const { path, file } of files) {
      if (path.endsWith('.py') && codes.some(c => c?.includes('__cleanrun__('))) targets.push(await file.text());
      const full = '/work/drop/' + path;
      py.FS.mkdirTree(full.slice(0, full.lastIndexOf('/')));
      py.FS.writeFile(full, new Uint8Array(await file.arrayBuffer()));
    }
    const runner = py.toPy({});
    py.runPython(RUNNER, { globals: runner });
    targets.push(...Object.values(runs).flat().filter(Boolean));
    runner.get('start')('/work/drop/' + cwd, JSON.stringify(runs));
    run = runner.get('run');
    openedFiles = runner.get('opened_files');
    versions = runner.get('versions')() + `, Pyodide ${py.version}`;
  } catch (x) {
    return postMessage({ type: 'done', status: 'load_error', msg: String(x?.message || x).slice(0, 300) });
  }
  let result = { status: 'ok' };
  for (let k = 0; k < codes.length; k++) {
    postMessage({ type: 'cell', cell: k + 1, versions });
    if (codes[k] === null) continue;
    const sources = codes[k].includes('__cleanrun__(') ? [codes[k], ...targets] : [codes[k]];
    for (const s of sources) try { await py.loadPackagesFromImports(s, quiet); } catch { /* the import itself then reports it */ }
    let error;
    try { error = await run(codes[k], `cell_${k + 1}.py`); }
    catch (x) { return postMessage({ type: 'done', status: 'crash', cell: k + 1, versions }); }
    if (error && !tagged[k]) { result = { status: 'error', cell: k + 1, error: JSON.parse(error) }; break; }
  }
  postMessage({ type: 'done', ...result, versions, opened: JSON.parse(openedFiles()) });
};
