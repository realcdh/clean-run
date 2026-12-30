// Pure functions, no DOM. Cell numbers count non-empty code cells from 1.

const join = s => Array.isArray(s) ? s.join('') : typeof s === 'string' ? s : '';
const BAD_FILE = 'This file is not a notebook this page can read';

export function readNotebook(text) {
  let nb;
  try { nb = JSON.parse(text); } catch { return { error: BAD_FILE }; }
  if (!nb || !(nb.nbformat >= 4) || !Array.isArray(nb.cells)) return { error: BAD_FILE };
  const lang = nb.metadata?.kernelspec?.language || nb.metadata?.language_info?.name;
  if (lang && !/^i?python/i.test(lang)) return { error: 'This page runs Python notebooks only.' };
  const cells = nb.cells.filter(c => c?.cell_type === 'code' && join(c.source).trim()).map(c => ({
    source: join(c.source),
    savedRun: Number.isInteger(c.execution_count) ? c.execution_count : null,
    savedError: Array.isArray(c.outputs) && c.outputs.some(o => o?.output_type === 'error'),
    tags: Array.isArray(c.metadata?.tags) ? c.metadata.tags : [],
  }));
  return { cells };
}

// Bracket depth and open triple quote after a line, so a line starting with % inside an expression is left alone.
function scan(line, st) {
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (st.q) {
      if (c === '\\') i++;
      else if (line.startsWith(st.q, i)) { i += st.q.length - 1; st.q = ''; }
    } else if (c === '#') break;
    else if (c === '"' || c === "'") { st.q = line.startsWith(c + c + c, i) ? c + c + c : c; i += st.q.length - 1; }
    else if ('([{'.includes(c)) st.depth++;
    else if (')]}'.includes(c)) st.depth--;
  }
  if (st.q.length === 1) st.q = '';
}

// %time, %pylab and %run bind names in Jupyter, so skipping them would cause a false stop.
function magic(line) {
  const m = line.match(/^(\s*)((?:[A-Za-z_][\w, ]*=\s*)?)%(time|pylab|run)\b[ \t]*(.*)$/);
  if (!m) return null;
  const [, indent, assign, name, rest] = m;
  if (name === 'time') return rest && !rest.startsWith('-') ? indent + assign + rest : null;
  if (name === 'pylab') return indent + 'from pylab import *; import numpy as np, matplotlib.pyplot as plt';
  const args = rest.match(/"[^"]*"|'[^']*'|[^\s"']+/g) || [];
  const target = args.includes('-m') ? null : args.find(a => !a.startsWith('-'));
  return target ? `${indent}__cleanrun__(${JSON.stringify(target.replace(/^(["'])(.*)\1$/, '$2'))})` : null;
}

/** Code to run for one cell, or null to skip the cell. Line numbers are kept. */
export function prepare(source) {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const first = lines.findIndex(l => l.trim());
  if (first >= 0 && lines[first].trim().startsWith('%%')) {
    if (!/^\s*%%(time|capture)\b/.test(lines[first])) return null;
    lines[first] = '';
  }
  const st = { depth: 0, q: '' };
  let cont = false, skipping = false;
  return lines.map(raw => {
    let line = raw;
    if (skipping) { skipping = line.endsWith('\\'); return ''; }
    const top = st.depth <= 0 && !st.q && !cont;
    if (top && (/^\s*(?:[A-Za-z_][\w, ]*=\s*)?[%!](?!=)/.test(line)
      || /^\s*(?:pip3? install\b.*|\?+[\w.]+|[\w.]+\?+)\s*$/.test(line))) {
      const code = magic(line);
      if (code === null) {
        skipping = line.endsWith('\\');
        const indent = line.match(/^\s*/)[0];
        return indent ? indent + 'pass' : '';
      }
      line = code;
    }
    scan(line, st);
    cont = line.endsWith('\\');
    return line;
  }).join('\n');
}

export function normalize(path) {
  const out = [];
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..' && out.length && out.at(-1) !== '..') out.pop();
    else out.push(part);
  }
  return out.join('/');
}
const dirname = p => p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '';
const relative = (from, to) => {
  const a = from ? from.split('/') : [], b = to.split('/');
  let i = 0;
  while (i < a.length && i < b.length - 1 && a[i] === b[i]) i++;
  return [...Array(a.length - i).fill('..'), ...b.slice(i)].join('/');
};

const assigns = name => {
  const n = name.replace(/\W/g, '\\$&');
  return new RegExp([
    `^\\s*(?:async\\s+)?(?:def|class)\\s+${n}\\b`,
    `^\\s*\\(?\\s*(?:\\*?[\\w.\\[\\]]+\\s*,\\s*)*\\*?${n}\\s*(?:,\\s*\\*?[\\w.\\[\\]]+\\s*)*\\)?\\s*(?::[^=\\n]+)?=(?!=)`,
    `\\bas\\s+${n}\\b`,
    `^\\s*for\\s+[\\w ,()]*\\b${n}\\b[\\w ,()]*\\bin\\b`,
    `^\\s*import\\s+(?:[\\w.]+\\s*,\\s*)*${n}\\b`,
    `^\\s*from\\s+\\S+\\s+import\\s+[^\\n]*\\b${n}\\b`,
    `\\b${n}\\s*:=`,
  ].join('|'), 'm');
};

// Shell lines are skipped, so a file or folder they would have made is not proof of a broken notebook.
const shellRuns = words => {
  const line = new RegExp(`^\\s*(?:[\\w, ]+=\\s*)?(?:!.*|%)\\b(?:${words})\\b`, 'm'), word = new RegExp(`\\b(?:${words})\\b`);
  return src => line.test(src) || (/^\s*%%(?:bash|sh|shell|script|system)\b/.test(src) && word.test(src));
};
const shellMayCreate = shellRuns('wget|curl|unzip|gdown'), shellMayMakeFolder = shellRuns('wget|curl|unzip|gdown|mkdir');

// Names that Jupyter itself puts in every notebook.
const JUPYTER = /^(?:get_ipython|In|Out|_{1,3}|_i{1,3}|_i?\d+)$/;

function notJudgedReason(e, fileNames) {
  const is = (...t) => t.some(x => e.types.includes(x));
  const msg = e.msg || '';
  if (is('URLError', 'HTTPError', 'ConnectionError', 'gaierror', 'SSLError', 'ContentTooShortError')
    || (is('JsException', 'JsError', 'OSError', 'ValueError', 'RuntimeError', 'ImportError')
      && /NetworkError|Failed to fetch|Failed to load '|TLS not supported|unknown url type|\bsocket\b/i.test(msg))
    || /^https?:\/\//i.test(e.filename || ''))
    return 'This cell downloads data. The browser blocks this kind of request.';
  if (is('StdinNotImplementedError')
    || ((is('EOFError') || (is('OSError') && e.errno === 29)) && /\b(?:input|getpass)\s*\(/.test(e.traceback || '')))
    return 'This cell waits for typed input.';
  if (is('NameError') && JUPYTER.test(e.name || '') && /is not defined/.test(msg))
    return `This cell uses ${e.name}, which exists only inside Jupyter.`;
  const limit = 'This cell uses something the browser Python cannot do.';
  if (is('ImportError')) {
    const mod = (e.name || msg.match(/No module named '([^']+)'/)?.[1] || '').split('.')[0];
    if (/^_?tkinter$/.test(mod) || /tkinter/.test(msg)) return limit;
    const optional = msg.match(/Missing optional dependency '([^']+)'|Import (\w+)`? failed|requires (jinja2|tabulate)/);
    const missing = is('ModuleNotFoundError') ? mod : optional?.slice(1).find(Boolean);
    const local = missing && fileNames.some(f => f.split('/').includes(missing) || f.split('/').at(-1) === missing + '.py');
    if (missing && !local) return `The browser Python does not have ${missing}.`;
  }
  if (is('MemoryError')
    || (is('OSError', 'RuntimeError', 'NotImplementedError', 'ImportError') && /emscripten|not supported|can.t start new thread|_tkinter/i.test(msg))
    || /out of bounds for int32/.test(msg))
    return limit;
  return null;
}

const ABSOLUTE = /^(?:\/|~|[A-Za-z]:[\\/]|\\)/;
const ELSEWHERE = 'This path exists only on the computer where the notebook was written.';
const asTyped = (p, cwd) => p.startsWith('/work/drop/') ? relative(cwd, normalize(p.slice('/work/drop/'.length))) : p;

// Saving into a folder that is not there. pandas checks the folder itself and raises a plain OSError.
function missingFolder(e, cwd) {
  const named = e.msg.match(/^Cannot save file into a non-existent directory: '(.+)'$/)?.[1];
  const dir = named ? asTyped(named, cwd) : e.write && e.filename ? dirname(asTyped(e.filename, cwd)) : '';
  if (!dir) return null;
  if (ABSOLUTE.test(dir)) return { reason: ELSEWHERE, change: 'Save next to the notebook with a relative path.' };
  return {
    reason: `This cell saves a file into ${dir}, a folder that does not exist in a new run.`,
    change: `Create the folder first, for example with os.makedirs('${dir}', exist_ok=True).`,
  };
}

function missingFile(e, cwd, fileNames) {
  let p = e.filename || e.msg.match(/['"]([^'"]+)['"]\s*$/)?.[1] || e.msg.match(/^(\S+\.\w+) not found/)?.[1];
  if (!p) return null;
  p = asTyped(p, cwd);
  const slashed = p.replaceAll('\\', '/');
  const base = slashed.split('/').filter(Boolean).at(-1) || p;
  const nameOf = f => f.split('/').at(-1), nearest = (a, b) => (dirname(b) === cwd) - (dirname(a) === cwd);
  const here = fileNames.filter(f => nameOf(f) === base).sort(nearest)[0]
    || fileNames.filter(f => nameOf(f).toLowerCase() === base.toLowerCase()).sort(nearest)[0];
  if (ABSOLUTE.test(p)) return {
    reason: ELSEWHERE,
    change: here ? `${nameOf(here)} is here. Change the path to '${relative(cwd, here)}'.`
      : `Put ${base} next to the notebook and use the relative path.`,
  };
  const full = normalize(cwd + '/' + slashed);
  if (p.includes('\\')) return fileNames.includes(full)
    ? { reason: 'Use / instead of \\ in this path.', change: `Change the path to '${slashed}'.` }
    : { reason: 'Use / instead of \\ in this path.', change: `Add ${slashed} and run again.`, addFile: full };
  if (here && nameOf(here) !== base) return {
    reason: `The notebook asks for ${p}, but your file is ${relative(cwd, here)}. Capital letters count in a file name.`,
    change: `Change the path to '${relative(cwd, here)}', or rename the file.`,
  };
  if (here && here !== full) return {
    reason: `The notebook asks for ${p}, but ${base} is at ${relative(cwd, here)}.`,
    change: `Change the path to '${relative(cwd, here)}', or move the file to ${p}.`,
  };
  return { reason: `${p} was not among your files.`, change: `Add ${p} and run again.`, addFile: full };
}

/**
 * result: {status:'ok'|'error'|'timeout'|'crash'|'load_error', cell, error, opened, versions, cwd, msg}
 * cells: from readNotebook. fileNames: paths of the dropped files.
 */
export function classify(result, cells, fileNames) {
  const total = cells.length, cell = result.cell;
  const nj = reason => ({ state: 'notjudged', title: 'Not judged', reason, cell, total });
  if (result.status === 'ok') return {
    state: 'ran', title: 'Ran to the end', total, reason: `All ${total} cells ran in a new Python.`,
    opened: (result.opened || []).filter(f => fileNames.includes(f)).sort(),
  };
  if (result.status === 'load_error') return nj(`Python could not be loaded. ${result.msg || ''}`.trim());
  if (result.status === 'timeout') return nj(`Stopped after 60 seconds in cell ${cell}.`);
  if (result.status === 'crash') return nj(`The run stopped unexpectedly in cell ${cell}.`);

  const e = result.error, cwd = result.cwd || '';
  const blocked = notJudgedReason(e, fileNames);
  if (blocked) return { ...nj(blocked), line: e.lineno };

  const here = cells[cell - 1];
  const out = { state: 'stopped', title: `Stopped at cell ${cell} of ${total}`, cell, total, line: e.lineno };
  if (here.savedRun !== null && !here.savedError) out.note = 'The saved copy shows no error here.';
  const other = () => {
    out.reason = e.last;
    if (/unexpected keyword argument|has no attribute/.test(e.msg))
      out.change = `This may come from a newer library version. Used here: ${result.versions || 'unknown'}`;
    return out;
  };

  // A second run on the older library set, but not for a missing file, an undefined name or a syntax error.
  out.again = !['FileNotFoundError', 'NameError', 'SyntaxError'].some(t => e.types.includes(t));

  const folder = e.types.includes('OSError') && missingFolder(e, cwd);
  if (folder) {
    if (cells.slice(0, cell).some(c => shellMayMakeFolder(c.source)))
      return { ...nj('A shell command that may create this folder does not run in the browser'), line: e.lineno };
    return Object.assign(out, folder, { again: false });
  }
  if (e.types.includes('FileNotFoundError')) {
    if (cells.slice(0, cell).some(c => shellMayCreate(c.source)))
      return { ...nj('A shell command that may create this file does not run in the browser'), line: e.lineno };
    const found = missingFile(e, cwd, fileNames);
    return found ? Object.assign(out, found) : other();
  }
  if (e.types.includes('NameError') && e.name && /is not defined/.test(e.msg)) {
    const re = assigns(e.name);
    const later = cells.findIndex((c, i) => i >= cell && re.test(c.source));
    if (later >= 0) return Object.assign(out, {
      names: true, reason: `\`${e.name}\` is used here but first created in cell ${later + 1}.`,
      change: `Move cell ${later + 1} above this one.`,
    });
    if (e.lineno && re.test(here.source.split('\n').slice(e.lineno).join('\n'))) return Object.assign(out, {
      names: true, reason: `\`${e.name}\` is used here but first created further down in this cell.`,
      change: 'Move that line above this one.',
    });
    if (cells.slice(0, cell).some(c => re.test(c.source))) return other();
    return Object.assign(out, {
      names: true, reason: `\`${e.name}\` is used here and no cell creates it.`,
      change: 'Add the missing cell back, or correct the name.',
    });
  }
  if (e.types.includes('SyntaxError')) {
    out.reason = e.lineno ? `${e.last} (line ${e.lineno})` : e.last;
    out.change = 'Fix this line.';
    return out;
  }
  return other();
}
