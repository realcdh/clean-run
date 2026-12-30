# Clean Run

See whether a Jupyter notebook runs from top to bottom in a new Python, before you hand it in.
Drop the notebook and its data files on the page. The code cells run in order inside the browser.

Live page: https://realcdh.github.io/clean-run/ · Repository: https://github.com/realcdh/clean-run · [Idea PDF](idea.pdf)

[![test](https://github.com/realcdh/clean-run/actions/workflows/test.yml/badge.svg)](https://github.com/realcdh/clean-run/actions/workflows/test.yml)

Nothing to install and no account. Six sample notebooks on the page give a verdict in one click, so you can see what it does before you use your own file.

![A notebook that stops at cell 1 because it reads a file from a Desktop](screenshot.png)

## Run

    python3 -m http.server

Open the address it prints. There is no build step. The first run downloads Python from the jsDelivr CDN.

## Test

    node --test tests/
    pip install playwright && playwright install chromium
    python3 tests/browser.py

`node --test tests/` runs 24 cases over the verdict rules and needs no package; GitHub Actions runs it on every push (badge above).
`tests/browser.py` drives the real page in headless Chromium with 36 checks: the six samples, the Stop button, the 60-second limit, a keyboard-only pass, the blocked requests to other hosts and the second run. It needs network access and takes a few minutes; one case waits for the 60-second limit.

## Verdicts

- **Ran to the end**: every code cell finished. The files the notebook opened are listed. It does not say the results are right.
- **Stopped at cell N of M**: a cell failed. The page shows the cell, the reason and, where one is known, the change to make.
- **Not judged**: the browser cannot decide (downloads, typed input, a missing package, a name only Jupyter has such as `get_ipython`, browser limits, the 60-second limit). This is not a pass.

Cell numbers count non-empty code cells, starting at 1.

When a cell stops for a reason other than a missing file, an undefined name or a syntax error, the page runs the notebook a second time on Pyodide 0.29.5 (pandas 2.3.3) and reports the outcome under the reason. The second run differs in Python, NumPy and pandas together, so it does not show that pandas is the cause.

## Result on 165 public notebooks

Measured on 2026-12-23 with the finished page in headless Chromium 148.0.7778.96, Pyodide 314.0.8 (Python 3.14.2).
The notebooks are public GitHub notebooks that import only NumPy, pandas and Matplotlib, found with GitHub code search, one per repository. Some searches used words such as homework, assignment and lab.
A data file was added when the repository had it at the path the code asks for (34 notebooks).
Some repositories hold copies of the same notebook. The 165 are 158 different ones: 59 ran, 74 stopped and 25 were not judged in the first run.

| Verdict | pandas 3.0.2 (this page) | pandas 2.3.3 (second run) |
|---|---|---|
| Ran to the end | 63 | 72 |
| Stopped | 76 | 68 |
| Not judged | 26 | 25 |

The second run used Pyodide 0.29.5 (Python 3.13.2, NumPy 2.2.5), so more than pandas differs. Everything below is about the first run.
In 50 of the 76 stopped notebooks, the saved copy shows the stopped cell run without error.

| Why it stopped | Notebooks |
|---|---|
| File path that works only on the author's system | 10 |
| Data file at another path in the repository | 10 |
| Data file not in the repository | 20 |
| File missing for another reason | 1 |
| Undefined variable or function | 8 |
| Syntax error | 5 |
| Other error | 22 |

In the second row, a file of the same name is in another folder or differs only in capital letters. With the file put at the path the code asks for, eight of the ten notebooks ran to the end.

Nine of the 22 other errors (seven different notebooks) did not occur in the second run. The pattern of each, repeated with only pandas changed, fails on 3.0.2 and works on 2.3.3.
Five more use an option or function removed before the older set. Two are lesson cells that raise an error on purpose.

Notebooks stored in `.ipynb_checkpoints` folders were chosen as single files, because the page skips those folders. Two of the ten in the second row are such copies, with the data file one folder up. One of the two is among the eight.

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
