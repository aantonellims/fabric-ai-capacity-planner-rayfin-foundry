import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CAPACITY, DEFAULT_MODEL, MIN_CAPACITY } from '../scripts/lib/model.mjs';
import { helpText } from '../scripts/deploy.mjs';
import { SOURCE } from '../scripts/build-deploy-notebook.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (file) => readFileSync(join(root, file), 'utf8').replace(/\r\n/g, '\n');
const DOCS = ['README.md', 'agent/README.md', 'demo-model/README.md', ...readdirSync(join(root, 'docs')).filter((name) => name.endsWith('.md')).map((name) => `docs/${name}`)];
const packageScripts = JSON.parse(read('package.json')).scripts;

const withoutFences = (markdown) => markdown.replace(/^```[\s\S]*?^```/gm, '');

// The anchors that GitHub makes from the headings of a Markdown file: lower case, punctuation removed, spaces as hyphens, a number added to a repeated one.
function anchorsOf(markdown) {
  const seen = new Map();
  const anchors = new Set();
  for (const [, heading] of withoutFences(markdown).matchAll(/^#{1,6}\s+(.+?)\s*#*\s*$/gm)) {
    const slug = heading.replace(/`/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').trim().replace(/\s/g, '-');
    const count = seen.get(slug) ?? 0;
    seen.set(slug, count + 1);
    anchors.add(count ? `${slug}-${count}` : slug);
  }
  return anchors;
}

test('every link of the documentation points at a file that exists and, when it names a heading, at a heading that exists', () => {
  const problems = [];
  let checked = 0;
  for (const doc of DOCS) {
    const text = withoutFences(read(doc));
    for (const [, target] of text.matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
      checked += 1;
      const [file, anchor] = target.split('#');
      const path = file ? resolve(root, dirname(doc), decodeURIComponent(file)) : join(root, doc);
      if (!existsSync(path)) { problems.push(`${doc}: ${target} does not exist`); continue; }
      if (anchor && path.endsWith('.md') && !anchorsOf(readFileSync(path, 'utf8').replace(/\r\n/g, '\n')).has(anchor)) problems.push(`${doc}: ${target} names a heading that is not in ${relative(root, path).replace(/\\/g, '/')}`);
    }
  }
  assert.ok(checked > 80, `only ${checked} links were checked`);
  assert.deepEqual(problems, []);
});

test('every script and npm command that the documentation tells you to run exists', () => {
  const problems = [];
  for (const doc of DOCS) {
    const text = read(doc);
    // A command in the guide of the agent is run from the agent folder, as that guide says.
    for (const [, file] of text.matchAll(/\bnode (?:\.\/)?((?:scripts|agent\/scripts|demo-model)\/[\w./-]+\.mjs)/g)) {
      if (!existsSync(join(root, file)) && !existsSync(join(root, dirname(doc), file))) problems.push(`${doc}: node ${file} does not exist`);
    }
    for (const [, name] of text.matchAll(/\bnpm run (?!-)([\w:-]+)/g)) {
      if (!packageScripts[name]) problems.push(`${doc}: npm run ${name} is not a script of package.json`);
    }
  }
  assert.deepEqual(problems, []);
});

test('every option that a deployment script accepts is described in the deployment guide, and every parameter of the notebook in its guide', () => {
  const guide = read('docs/deployment.md');
  const options = new Set(['model-version', 'skip-rayfin', 'yes', 'delete-workspace', 'skip-azure', 'skip-entra', 'skip-fabric', 'keep-state']);
  for (const phase of ['all', 'provision', 'rayfin']) for (const [, option] of helpText(phase).matchAll(/^ {2}--([a-z-]+)/gm)) options.add(option);
  assert.ok(options.size > 30);
  const missing = [...options].filter((option) => !guide.includes(`--${option}`));
  assert.deepEqual(missing, [], 'options that docs/deployment.md does not mention');

  const notebookGuide = read('docs/deploy-from-notebook.md');
  const source = readFileSync(SOURCE, 'utf8').replace(/\r\n/g, '\n');
  const parametersCell = source.split(/^# %% tags=\["parameters"\]$/m)[1].split(/^# %%/m)[0];
  const parameters = [...parametersCell.matchAll(/^([a-z_]+) = /gm)].map((match) => match[1]);
  assert.ok(parameters.length > 20, `read only ${parameters.length} parameters`);
  assert.deepEqual(parameters.filter((name) => !notebookGuide.includes(`\`${name}\``)), [], 'parameters that docs/deploy-from-notebook.md does not describe');
});

test('the README, the guides and the notebook say the same defaults as the scripts: the model, its quota, the environment, the region and the workspace', () => {
  const readme = read('README.md');
  const deployment = read('docs/deployment.md');
  const notebook = read('docs/deploy-from-notebook.md');
  assert.ok(readme.includes(`\`${DEFAULT_MODEL}\``));
  assert.ok(readme.includes(`**About ${DEFAULT_CAPACITY}**`), 'the README says the default quota');
  assert.ok(readme.includes(`**${MIN_CAPACITY} at least**`), 'the README says the least quota');
  assert.ok(deployment.includes(`Default ${DEFAULT_CAPACITY}`) && deployment.includes(`(${MIN_CAPACITY} at least)`), 'the guide says them in the options');
  assert.ok(notebook.includes(`Blank means ${DEFAULT_CAPACITY}`) && notebook.includes(`${MIN_CAPACITY} at least`), 'the notebook guide says them');
  for (const [name, text] of [['deployment', deployment], ['notebook', notebook]]) {
    assert.ok(text.includes('cuplanner'), `${name}: the default environment`);
    assert.ok(text.includes('swedencentral'), `${name}: the default region`);
    assert.ok(text.includes('AI Capacity Planner'), `${name}: the default workspace`);
  }
  assert.ok(deployment.includes('`ai-capacity-planner`'), 'the default app item');
});

test('the documentation does not promise what has not been done: no deployment is called tested end to end, and the status is said where the deployment is described', () => {
  const readme = read('README.md');
  const notebook = read('docs/deploy-from-notebook.md');
  assert.match(readme, /has not been run end to end yet/);
  assert.match(notebook, /^> \*\*Status\.\*\* The notebook has not been run in a Fabric workspace yet/m);
  assert.match(notebook, /\*\*Not tried yet\*\*/);
  for (const doc of DOCS) assert.doesNotMatch(read(doc), /\b(100 ?%|perfectly|fully) (tested|verified|validated)\b/i, doc);
});
