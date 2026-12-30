"""Drives the real page in headless Chromium, served from a sub-path as GitHub Pages serves it.
usage: python3 tests/browser.py [--shots DIR]   (needs playwright; downloads Pyodide from the CDN)"""
import functools, http.server, json, pathlib, sys, tempfile, threading, time, urllib.parse
from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent
CDN = 'cdn.jsdelivr.net'


def serve(handler):
    srv = http.server.ThreadingHTTPServer(('127.0.0.1', 0), handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


class Site(http.server.SimpleHTTPRequestHandler):
    extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map, '.js': 'text/javascript'}

    def log_message(self, *a): pass

    def translate_path(self, path):
        if not path.startswith('/clean-run/'):
            return str(ROOT / 'no-such-file')
        return super().translate_path(path[len('/clean-run'):])


hits = []  # requests that reach the other origin


class Other(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass

    def do_GET(self):
        hits.append(self.path)
        self.send_response(200)
        self.send_header('access-control-allow-origin', '*')
        self.end_headers()


site = serve(functools.partial(Site, directory=str(ROOT)))
other = serve(Other)
URL = f'http://127.0.0.1:{site.server_port}/clean-run/'
OTHER = f'http://127.0.0.1:{other.server_port}/leak'
tmp = pathlib.Path(tempfile.mkdtemp())
shots = pathlib.Path(sys.argv[sys.argv.index('--shots') + 1]) if '--shots' in sys.argv else None
failures, console, requests, finished, blocked = [], [], [], [], []


def check(name, ok, detail=''):
    print(('PASS ' if ok else 'FAIL ') + name + (f'  [{detail}]' if detail else ''), flush=True)
    if not ok:
        failures.append(name)


def notebook(name, *cells):
    p = tmp / f'{name}.ipynb'
    p.write_text(json.dumps({'nbformat': 4, 'metadata': {}, 'cells': [
        {'cell_type': 'code', 'source': c, 'execution_count': None, 'outputs': [], 'metadata': {}} for c in cells]}))
    return str(p)


def verdict(page, timeout=150000):
    page.wait_for_selector('#result[data-state]', timeout=timeout)
    r = page.locator('#result')
    return r.get_attribute('data-state'), r.get_attribute('data-cell'), r.inner_text()


def run_files(page, *paths):
    page.evaluate("delete document.getElementById('result').dataset.state")
    page.set_input_files('#files-input', list(paths))
    return verdict(page)


EXPECT = {
    'desktop_path': ('stopped', '1', 'grades.csv is here'),
    'deleted_cell': ('stopped', '3', 'no cell creates it'),
    'out_of_order': ('stopped', '2', 'first created in cell 4'),
    'asks_input': ('notjudged', '2', 'waits for typed input'),
    'ok': ('ran', '', 'scores.csv'),
}

with sync_playwright() as p:
    browser = p.chromium.launch()
    context = browser.new_context()  # empty cache: a first visit
    page = context.new_page()
    page.on('console', lambda m: console.append(m.text) if m.type == 'error' else None)
    page.on('pageerror', lambda e: console.append(str(e)))
    context.on('request', lambda r: requests.append(r.url))
    context.on('requestfailed', lambda r: blocked.append(r.url) if r.failure == 'csp' else None)
    context.on('requestfinished', lambda r: finished.append(r))
    page.goto(URL)

    for i, (name, (state, cell, text)) in enumerate(EXPECT.items()):
        start = time.time()
        page.click(f'[data-sample={name}]')
        got = verdict(page)
        check(f'sample {name}', got[0] == state and got[1] == cell and text in got[2], f'{got[0]} cell {got[1] or "-"}')
        if i == 0:
            load_ms = int(page.evaluate('document.body.dataset.loadMs'))
            sizes = [(r.url, r.sizes()) for r in finished if CDN in r.url]
            wire = sum(s['responseBodySize'] + s['responseHeadersSize'] for _, s in sizes)
            print(f'FIRST VISIT ({browser.version}): run click to cell 1 {load_ms} ms, click to verdict '
                  f'{(time.time() - start) * 1000:.0f} ms, {wire} bytes from the CDN in {len(sizes)} requests', flush=True)
    console_samples = list(console)
    check('no console error on the sample runs', not console_samples, '; '.join(console_samples)[:300])

    got = run_files(page, notebook('first', 'leftover = 1'))
    got2 = run_files(page, notebook('second', 'print(leftover)'))
    check('two runs share no variable', got[0] == 'ran' and got2[0] == 'stopped' and 'leftover' in got2[2], f'{got[0]}, {got2[0]}')

    got = run_files(page, notebook('syntax', 'a = 1', 'b = 2\nfor x in range(3)\n    pass'))
    check('syntax error cell', got[:2] == ('stopped', '2') and 'Fix this line.' in got[2] and 'line 2' in got[2], got[2].split('\n')[1])

    got = run_files(page, notebook('magics', '%matplotlib inline\n!pip install x\npip install y\nlen?', '%%time\nimport inspect\ndef f():\n    return 1\nprint(inspect.getsource(f))', '%%bash\nexit 1', 'if True:\n    !ls\ndisplay(1)'))
    check('Jupyter lines cause no stop', got[0] == 'ran', got[2][:200])

    notebook('helper', '%matplotlib inline\nclass Base: pass')
    (tmp / 'mod.py').write_text('two = 2\n')
    page.set_input_files('#files-input', [notebook('runs', '%%capture\n%run helper.ipynb\n%run mod', '%pylab inline', 'x = %time Base()\nplot(np.arange(two))\ntitle("t")'),
                                          str(tmp / 'helper.ipynb'), str(tmp / 'mod.py')])
    page.click('#picker button:has-text("runs.ipynb")')
    got = verdict(page)
    check('%run, %pylab and %time are carried out', got[0] == 'ran' and 'helper.ipynb' in got[2], got[2][:200])

    xss = '<img src=x onerror="document.title=1">'
    got = run_files(page, notebook('xss', f'# {xss}\nraise ValueError({xss!r})'))
    check('markup is shown as text', got[0] == 'stopped' and xss in got[2] and page.locator('#result img').count() == 0 and page.title() == 'Clean Run')

    got = run_files(page, notebook('leak', f'from pyodide.http import open_url\nopen_url({OTHER!r}).read()'))
    got2 = run_files(page, notebook('leak2', f'from js import fetch\nawait fetch({OTHER!r})'))
    check('CSP blocks a notebook request to another host', not hits and got[0] == got2[0] == 'notjudged' and 'downloads data' in got[2],
          f'{got[0]}, {got2[0]}, hits {len(hits)}')

    nested = f'''import js, asyncio
from pyodide.ffi import to_js
code = "fetch('{OTHER}').catch(() => 0)"
js.Worker.new(js.URL.createObjectURL(js.Blob.new(to_js([code]))))
await asyncio.sleep(3)'''
    got = run_files(page, notebook('nested', nested))
    check('a worker started by a notebook is blocked too', not hits, f'{got[0]}, hits {len(hits)}')

    got = run_files(page, notebook('names', 'json = os = opened = traceback = linecache = run = 1', 'print(start)'))
    check("the runner's names do not leak into the notebook", got[:2] == ('stopped', '2') and 'no cell creates it' in got[2], got[0])

    missing = tmp / 'numbers.csv'
    missing.write_text('a\n1\n2\n')
    got = run_files(page, notebook('needs', "import pandas as pd\ndf = pd.read_csv('data/numbers.csv')"))
    ok1 = got[0] == 'stopped' and 'Add data/numbers.csv and run again.' in got[2]
    # the same check covers what the real libraries raise when the missing part is the folder to save into, and a name only Jupyter has
    for name, code in (('pandas', "import pandas as pd\npd.DataFrame({'a': [1]}).to_csv('out/x.csv')"), ('open', "open('out/x.txt', 'w')"),
                       ('pyplot', "import matplotlib.pyplot as plt\nplt.savefig('out/x.png')"), ('numpy', "import numpy as np\nnp.savetxt('out/x.txt', [1])")):
        got = run_files(page, notebook('save_' + name, code))
        ok1 = ok1 and got[0] == 'stopped' and "os.makedirs('out', exist_ok=True)" in got[2] and 'run again' not in got[2]
        if not ok1: print(name, got)
    got = run_files(page, notebook('jupyter_name', 'a = 1', "get_ipython().run_line_magic('matplotlib', 'inline')"))
    ok1 = ok1 and got[:2] == ('notjudged', '2') and 'only inside Jupyter' in got[2]
    got = run_files(page, notebook('needs', "import pandas as pd\ndf = pd.read_csv('data/numbers.csv')"))
    page.evaluate("delete document.getElementById('result').dataset.state")
    with page.expect_file_chooser() as fc:
        page.click('#add')
    fc.value.set_files(str(missing))
    got = verdict(page)
    check('missing relative file added through "Add file"', ok1 and got[0] == 'ran' and 'data/numbers.csv' in got[2], got[0])

    folder = tmp / 'project'
    (folder / 'nb').mkdir(parents=True)
    (folder / 'data').mkdir()
    (folder / 'data' / 'v.txt').write_text('5')
    (folder / 'nb' / 'a.ipynb').write_text(pathlib.Path(notebook('a', "print(open('../data/v.txt').read())")).read_text())
    (folder / 'b.ipynb').write_text(pathlib.Path(notebook('b', '1')).read_text())
    page.set_input_files('#folder-input', str(folder))
    page.wait_for_selector('#picker button')
    check('two notebooks give a list', page.locator('#picker button').count() == 2)
    page.click('#picker button:has-text("nb/a.ipynb")')
    got = verdict(page)
    check('folder keeps relative paths, working directory is the notebook folder', got[0] == 'ran' and 'data/v.txt' in got[2], got[0])

    only = tmp / 'only' / '.ipynb_checkpoints'
    only.mkdir(parents=True)
    (only / 'c.ipynb').write_text(pathlib.Path(notebook('c', '1')).read_text())
    page.evaluate("delete document.getElementById('result').dataset.state")
    page.set_input_files('#folder-input', str(only.parent))
    got = verdict(page)
    check('a folder with only a checkpoint copy says to add a notebook', 'Add a .ipynb file' in got[2])
    got = run_files(page, str(missing))
    check('no notebook', 'Add a .ipynb file' in got[2])

    loop = notebook('loop', 'a = 1', 'while True:\n    pass')
    start = time.time()
    got = run_files(page, loop)
    spent = time.time() - start
    check('endless loop is Not judged at 60 s', got[:2] == ('notjudged', '2') and 'Stopped after 60 seconds in cell 2.' in got[2] and 60 <= spent < 90, f'{spent:.1f} s')

    page.set_input_files('#files-input', loop)
    page.wait_for_selector('#progress:has-text("Running cell 2")', timeout=90000)
    page.click('#stop')
    check('Stop button ends the run', page.locator('#progress').inner_text().strip() == 'Stopped.' and page.locator('#result[data-state]').count() == 0)

    hosts = {urllib.parse.urlsplit(u).netloc for u in requests if u.startswith('http') and u not in blocked}
    local = f'127.0.0.1:{site.server_port}'
    check('no host other than local and the CDN', hosts == {local, CDN}, ', '.join(sorted(hosts)))
    check('CDN requests were captured by the log', any('.whl' in u for u in requests if CDN in u))

    # keyboard only: tab to the first sample, run it, reach the traceback and open it
    page.goto(URL)
    def tab_to(js):
        for _ in range(30):
            page.keyboard.press('Tab')
            if page.evaluate(js):
                return True
        return False
    a = tab_to("document.activeElement.dataset.sample === 'desktop_path'")
    ring = page.evaluate("getComputedStyle(document.activeElement).outlineStyle")
    page.keyboard.press('Enter')
    got = verdict(page)
    b = tab_to("document.activeElement.tagName === 'SUMMARY'")
    page.keyboard.press('Enter')
    check('keyboard-only pass', a and b and ring == 'solid' and got[0] == 'stopped'
          and page.locator('#result details[open] pre').is_visible(), f'focus outline {ring}')

    # second run on the older library set: only for a stop that is not a missing file, undefined name or syntax error
    page.goto(URL)
    workers = []
    page.on('worker', lambda w: workers.append(w.url))

    def second(path):
        workers.clear()
        got = run_files(page, path)
        if page.locator('#result[data-second]').count():
            page.wait_for_selector('#result[data-second=done]', timeout=150000)
        return page.locator('#result').inner_text(), got, len(workers)

    def second_sample(name):
        workers.clear()
        page.evaluate("delete document.getElementById('result').dataset.state")
        page.click(f'[data-sample={name}]')
        got = verdict(page)
        if page.locator('#result[data-second]').count():
            page.wait_for_selector('#result[data-second=done]', timeout=150000)
        return page.locator('#result').inner_text(), got, len(workers)

    text, got, n = second_sample('last_item')
    check('labelled column: stops, then runs to the end on pandas 2.3.3',
          got[:2] == ('stopped', '3') and 'KeyError: -1' in text and 'Stopped at cell 3 of 3' in text
          and 'On pandas 2.3.3 it ran to the end. Check which version your course uses.' in text
          and 'pandas 3.0.2' in text and 'numpy 2.2.5' in text and n == 2, f'{got[0]} cell {got[1]}, {n} workers')
    text, got, n = second(notebook('both', 'a = 1', "raise ValueError('x')"))
    check('second run stops too', 'On pandas 2.3.3 it stopped at cell 2.' in text and n == 2, f'{n} workers')
    text, got, n = second(notebook('needsfile', "import pandas as pd\nif pd.__version__ >= '3':\n    raise ValueError('x')", "print(open('later.txt').read())"))
    check('second run needs a file: says so and offers the button', 'stopped at cell 2 because later.txt is missing' in text and page.locator('#add').count() == 1)
    later = pathlib.Path(tempfile.mkdtemp()) / 'later.txt'
    later.write_text('hi')
    page.set_input_files('#add-input', str(later))
    page.wait_for_selector('#result[data-second=done]', timeout=150000)
    check('after adding it the second run reaches the end', 'On pandas 2.3.3 it ran to the end.' in page.locator('#result').inner_text())
    text, got, n = second(notebook('oldinput', 'import pandas as pd', "if pd.__version__ < '3':\n    input()\nraise ValueError('x')"))
    check('second run not judged', got[0] == 'stopped' and 'The second run was not judged.' in text and n == 2, f'{got[0]}, {n} workers')
    for name, cells in (('ran', ['a = 1']), ('no file', ["open('none.txt')"]), ('undefined name', ['print(nothing)']),
                        ('syntax error', ['for'])):
        text, got, n = second(notebook(name.replace(' ', '_'), *cells))
        check(f'no second worker: {name}', n == 1 and 'On pandas' not in text and 'second run' not in text, f'{got[0]}, {n} workers')
    workers.clear()
    run_files(page, notebook('stopsecond', 'import pandas as pd', "if pd.__version__ < '3':\n    while True:\n        pass\nraise ValueError('x')"))
    page.wait_for_selector('#progress:has-text("Running cell 2")', timeout=90000)
    page.click('#stop')
    text = page.locator('#result').inner_text()
    check('Stop during the second run keeps the first verdict', 'Stopped at cell 2 of 2' in text and 'The second run was not judged.' in text)

    for w, h in ((390, 844), (1280, 800)):
        small = browser.new_page(viewport={'width': w, 'height': h})
        small.on('pageerror', lambda e: console.append(str(e)))
        small.goto(URL)
        box = small.locator('#drop').bounding_box()
        check(f'drop zone on the first screen at {w}x{h}', box['y'] + box['height'] <= h, f'bottom {box["y"] + box["height"]:.0f} px')
        if shots:
            for name, state in (('ok', 'ran'), ('desktop_path', 'stopped'), ('asks_input', 'notjudged')):
                small.goto(URL)
                small.click(f'[data-sample={name}]')
                verdict(small)
                small.screenshot(path=str(shots / f'{state}_{w}.png'), full_page=True)
                wide = small.evaluate('document.documentElement.scrollWidth')
                check(f'no sideways scroll, {state} at {w}', wide <= w, f'{wide} px')
        small.close()
    browser.close()

print(f'{len(failures)} failed' if failures else 'all passed')
sys.exit(1 if failures else 0)
