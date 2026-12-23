# Clean Run

See whether a Jupyter notebook runs from top to bottom in a new Python, before you hand it in.
Drop the notebook and its data files on the page. The code cells run in order inside the browser.

Live page: https://realcdh.github.io/clean-run/ · Repository: https://github.com/realcdh/clean-run

![A notebook that stops at cell 1 because it reads a file from a Desktop](screenshot.png)

## Run

    python3 -m http.server

Open the address it prints. There is no build step. The first run downloads Python from the jsDelivr CDN.

## Test

    node --test tests/
    pip install playwright && playwright install chromium
    python3 tests/browser.py

The browser test needs network access and takes a few minutes; one case waits for the 60-second limit.

## Verdicts

- **Ran to the end**: every code cell finished. The files the notebook opened are listed. It does not say the results are right.
- **Stopped at cell N of M**: a cell failed. The page shows the cell, the reason and, where one is known, the change to make.
- **Not judged**: the browser cannot decide (downloads, typed input, a missing package, browser limits, the 60-second limit). This is not a pass.

Cell numbers count non-empty code cells, starting at 1.

## Result on 165 public notebooks

Measured on 2026-12-23 with the finished page in headless Chromium 148.0.7778.96, Pyodide 314.0.8 (Python 3.14.2).
The notebooks are public GitHub notebooks that import only NumPy, pandas and Matplotlib, found with GitHub code search, one per repository.
Some searches used words such as homework, assignment and lab.
Data files found in the same repository were added when the page asked for them (34 notebooks).

| Verdict | Notebooks |
|---|---|
| Ran to the end | 63 |
| Stopped | 76 |
| Not judged | 26 |

In 50 of the 76 stopped notebooks, the saved copy shows the stopped cell run without error.

| Why it stopped | Notebooks |
|---|---|
| File path that works only on the author's system | 10 |
| Data file not in the repository | 30 |
| File missing for another reason | 1 |
| Undefined variable or function | 8 |
| Syntax error | 5 |
| Other error | 22 |

Six of the other errors come from an option or function that newer library versions removed.
Two are lesson cells that raise an error on purpose.

Notebooks stored in `.ipynb_checkpoints` folders were chosen as single files, because the page skips those folders.

## Libraries

NumPy 2.4.6, pandas 3.0.2, Matplotlib 3.10.8 and Jinja2 are loaded first.
Other packages that ship with Pyodide are loaded when a cell imports them. Anything else is "Not judged".

## Your files

Files stay in the browser; the page has no server and no analytics.
A Content-Security-Policy limits network requests to this site and cdn.jsdelivr.net, so a notebook's requests to other hosts are blocked.
Each run uses a new worker that is thrown away afterwards.
Limits: 200 MB of files, 60 seconds of running time. Zip files are not opened.

## AI use

The code was written with an AI coding assistant.

## Licence

MIT, see LICENSE.
