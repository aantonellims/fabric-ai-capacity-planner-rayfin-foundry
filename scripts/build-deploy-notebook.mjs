#!/usr/bin/env node
// Builds deploy/Deploy_AI_Capacity_Planner.ipynb, the notebook that deploys this project from a Fabric workspace, from its readable source
// deploy/notebook/deploy.cells.py. The notebook is a generated file: change the source, build again, and commit both.
//   node scripts/build-deploy-notebook.mjs            writes the notebook
//   node scripts/build-deploy-notebook.mjs --check    writes nothing, and fails when the notebook on disk is not what the source produces (npm test runs this check)
// The source is Python in the "percent" format: a line "# %% [markdown]" starts a text cell (each of its lines is a comment), a line "# %%" starts a code
// cell, and '# %% tags=["parameters"]' marks the code cell whose values Fabric lets a pipeline, a schedule or a job override. Comment lines before the
// first marker belong to no cell. Cell ids are made from the content of the cell, so a change of one cell changes only that cell's id.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isMain, root } from './lib/cli.mjs';

export const SOURCE = path.join(root, 'deploy', 'notebook', 'deploy.cells.py');
export const OUTPUT = path.join(root, 'deploy', 'Deploy_AI_Capacity_Planner.ipynb');

const LANGUAGE = { language: 'python', language_group: 'jupyter_python' };

// The metadata of a Fabric Python notebook (the "jupyter_python" runtime, no default lakehouse, a session that is kept for 20 minutes), copied from
// FUAM's Deploy_FUAM.ipynb in microsoft/fabric-toolbox. Keys are in the alphabetical order that notebooks are saved in.
const NOTEBOOK_METADATA = {
  dependencies: { lakehouse: {} },
  kernel_info: { jupyter_kernel_name: 'python3.12', name: 'jupyter' },
  kernelspec: { display_name: 'Jupyter', language: 'Jupyter', name: 'jupyter' },
  language_info: { name: 'python' },
  microsoft: { language: 'python', language_group: 'jupyter_python', ms_spell_check: { ms_spell_check_language: 'en' } },
  nteract: { version: 'nteract-front-end@1.0.0' },
  spark_compute: { compute_id: '/trident/default', session_options: { conf: { 'spark.synapse.nbs.session.timeout': '1200000' } } },
};

const USAGE = `Usage: node scripts/build-deploy-notebook.mjs [--check]

Builds deploy/Deploy_AI_Capacity_Planner.ipynb from deploy/notebook/deploy.cells.py.
  --check   Write nothing; exit with an error when the notebook on disk is not what the source produces.
`;

// "# %% [markdown]", "# %%" or '# %% tags=["parameters"]'.
function parseHeader(header, lineNumber) {
  let rest = (header ?? '').trim();
  const cell = { type: 'code', tags: [] };
  if (rest.startsWith('[markdown]')) {
    cell.type = 'markdown';
    rest = rest.slice('[markdown]'.length).trim();
  }
  const tags = /^tags=(\[.*\])$/.exec(rest);
  if (tags) {
    try { cell.tags = JSON.parse(tags[1]); } catch { throw new Error(`Line ${lineNumber}: the tags of the cell are not a JSON list.`); }
    rest = '';
  }
  if (rest) throw new Error(`Line ${lineNumber}: "# %% ${header}" is not a cell header (use "# %%", "# %% [markdown]" or '# %% tags=["parameters"]').`);
  if (cell.type === 'markdown' && cell.tags.length) throw new Error(`Line ${lineNumber}: a text cell cannot have tags.`);
  return cell;
}

const trimBlankLines = (lines) => {
  let start = 0;
  let end = lines.length;
  while (start < end && !lines[start].trim()) start++;
  while (end > start && !lines[end - 1].trim()) end--;
  return lines.slice(start, end);
};

// The cells of a source text, as { type, tags, lines }: a text cell's lines have their leading "# " taken off.
export function parseCells(sourceText) {
  const cells = [];
  let current;
  for (const [index, line] of sourceText.replace(/\r\n/g, '\n').split('\n').entries()) {
    const marker = /^# %%(?:\s+(.*))?$/.exec(line);
    if (marker) {
      current = { ...parseHeader(marker[1], index + 1), lines: [], first: index + 2 };
      cells.push(current);
    } else if (current) {
      current.lines.push(line);
    } else if (line.trim() && !line.startsWith('#')) {
      throw new Error(`Line ${index + 1}: only comments may come before the first cell.`);
    }
  }
  const parsed = cells.map((cell) => {
    const lines = trimBlankLines(cell.lines).map((line, offset) => {
      if (cell.type !== 'markdown') return line;
      if (line === '#') return '';
      if (line.startsWith('# ')) return line.slice(2);
      throw new Error(`Line ${cell.first + offset}: a line of a text cell has to start with "# ".`);
    });
    if (!lines.length) throw new Error(`Line ${cell.first - 1}: the cell is empty.`);
    return { type: cell.type, tags: cell.tags, lines };
  });
  const withParameters = parsed.filter((cell) => cell.tags.includes('parameters'));
  if (withParameters.length !== 1 || withParameters[0].type !== 'code') throw new Error('Exactly one code cell has to be tagged "parameters".');
  return parsed;
}

// A notebook stores a source as a list of lines, each with its newline except the last.
const toSource = (lines) => lines.map((line, index) => (index < lines.length - 1 ? `${line}\n` : line));

function cellId(type, text, seen) {
  const key = `${type}\n${text}`;
  const count = seen.get(key) ?? 0;
  seen.set(key, count + 1);
  const hex = createHash('sha256').update(`${key}\n${count}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

// The notebook (nbformat 4.5) with the metadata and cell shapes of a Fabric notebook; keys are in alphabetical order, as notebooks are saved.
export function buildNotebook(sourceText) {
  const seen = new Map();
  const cells = parseCells(sourceText).map((cell) => {
    const id = cellId(cell.type, cell.lines.join('\n'), seen);
    const source = toSource(cell.lines);
    if (cell.type === 'markdown') return { cell_type: 'markdown', id, metadata: { microsoft: LANGUAGE, nteract: { transient: { deleting: false } } }, source };
    return { cell_type: 'code', execution_count: null, id, metadata: { microsoft: LANGUAGE, ...(cell.tags.length ? { tags: cell.tags } : {}) }, outputs: [], source };
  });
  return { cells, metadata: NOTEBOOK_METADATA, nbformat: 4, nbformat_minor: 5 };
}

// The text of the notebook file: one space of indentation and a final newline, as Jupyter writes it.
export const notebookText = (sourceText) => `${JSON.stringify(buildNotebook(sourceText), null, 1)}\n`;

const shown = (file) => path.relative(root, file).replace(/\\/g, '/');

function main(argv) {
  for (const arg of argv) if (!['--check', '--help'].includes(arg)) throw new Error(`Unknown option: ${arg}`);
  if (argv.includes('--help')) { console.log(USAGE); return; }
  const wanted = notebookText(fs.readFileSync(SOURCE, 'utf8'));
  if (argv.includes('--check')) {
    const actual = fs.existsSync(OUTPUT) ? fs.readFileSync(OUTPUT, 'utf8').replace(/\r\n/g, '\n') : undefined;
    if (actual !== wanted) {
      console.error(`${shown(OUTPUT)} is ${actual === undefined ? 'missing' : `not what ${shown(SOURCE)} produces`}. Run: node scripts/build-deploy-notebook.mjs`);
      process.exitCode = 1;
      return;
    }
    console.log(`${shown(OUTPUT)} is up to date.`);
    return;
  }
  fs.writeFileSync(OUTPUT, wanted);
  console.log(`Wrote ${shown(OUTPUT)} (${JSON.parse(wanted).cells.length} cells) from ${shown(SOURCE)}.`);
}

if (isMain(import.meta.url)) {
  try { main(process.argv.slice(2)); } catch (error) { console.error(error instanceof Error ? error.message : 'Building the notebook failed.'); process.exitCode = 1; }
}
