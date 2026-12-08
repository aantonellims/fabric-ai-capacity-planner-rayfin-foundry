import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CAPACITY, DEFAULT_MODEL, MIN_CAPACITY, MODELS } from '../scripts/lib/model.mjs';
import { ACCEPTED } from '../scripts/lib/validate.mjs';
import { helpText } from '../scripts/deploy.mjs';
import { deployAgent } from '../scripts/deploy-agents.mjs';
import { NODE_FLOORS, NODE_HELP } from '../scripts/preflight.mjs';
import { KEYTAR_PROBLEM, KEYTAR_REBUILD } from '../scripts/lib/rayfin.mjs';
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

test('every command that the documentation gives for step 2, or for both steps, names the workspace of FUAM or goes without it, and the models the app may read: the scripts refuse to start otherwise', () => {
  const problems = [];
  let checked = 0;
  for (const doc of DOCS) {
    for (const [command, args] of read(doc).matchAll(/\b(?:node (?:\.\/)?scripts\/deploy(?:-rayfin)?\.mjs|npm run deploy(?::rayfin)?(?![\w:-]))([^`\n]*)/g)) {
      checked += 1;
      if (!/--(?:help|fuam-workspace|skip-fuam)\b/.test(args)) problems.push(`${doc}: ${command.trim()} does not name FUAM`);
      if (!/--(?:help|allowed-models|allow-all-models)\b/.test(args)) problems.push(`${doc}: ${command.trim()} does not say which models the app may read`);
    }
  }
  assert.ok(checked >= 10, `only ${checked} commands were checked`);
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

test('the guide lists, for every option, what it accepts, in the words the scripts use, and says what reaches a shell', () => {
  const guide = read('docs/deployment.md');
  const rows = new Map([...guide.matchAll(/^\| `(--[a-z-]+)` \| (.+) \|$/gm)].map(([, flag, text]) => [flag, text.replace(/`/g, '')]));
  for (const { flag, accepts } of ACCEPTED) assert.equal(rows.get(flag), accepts, `${flag}: the row of "What each option accepts" says what the scripts check`);
  assert.match(guide, /\*\*What reaches a shell\.\*\*/);
  assert.match(guide, /refuse any argument for those two that holds a double quote/);
  assert.match(guide, /The folder of the project is checked the same way on Windows, in every run/);
  assert.match(guide, /\*\*Region\.\*\* The accelerator's Eventstream receives the operation events of capacities in the region of its own workspace only.*Cross-region is not supported for Microsoft\.Fabric\.CapacityOperationEvents.*the \*\*same region\*\* as the capacities it watches/s, 'the accelerator section says that it has to be in the region of the capacities');
  assert.match(guide, /\| The preflight, or the start of a run, says that the path of the project holds `&`, `\^` or `;`, or is on a network path \|/, 'and the troubleshooting says what to do about it');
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

test('the documentation does not promise more than has been done: what ran end to end is dated and limited to one tenant, what did not is listed, and nothing is called fully tested', () => {
  const readme = read('README.md');
  const notebook = read('docs/deploy-from-notebook.md');
  assert.match(readme, /run end to end on 23 November 2026 and again, for version 1\.0\.0, on 8 December 2026, in one tenant/);
  assert.match(readme, /what was not tried\]\(docs\/deploy-from-notebook\.md#what-was-tested\)/);
  assert.match(notebook, /^> \*\*Status\.\*\* The notebook of version 1\.0\.0 was run in a Fabric workspace on 8 December 2026, in one tenant/m);
  assert.match(notebook, /\*\*Run end to end against the tenant\*\*/);
  assert.match(notebook, /\*\*Not tried yet\*\*/);
  assert.match(notebook, /treat a first run in another tenant as a test/);
  for (const doc of DOCS) assert.doesNotMatch(read(doc), /\b(100 ?%|perfectly|fully) (tested|verified|validated)\b/i, doc);
});

test('the commands of the guides run in Windows PowerShell 5.1 as well as in PowerShell 7, bash and zsh: nothing chained with && or ||, no export, no $( ), no heredoc, no backslash continuation', () => {
  const problems = [];
  let blocks = 0;
  for (const doc of DOCS) {
    const text = read(doc);
    for (const [, language, body] of text.matchAll(/^[ \t]*```(\w*)\n([\s\S]*?)^[ \t]*```/gm)) {
      if (!['powershell', 'sh', 'bash', 'shell', ''].includes(language)) continue;
      blocks += 1;
      for (const line of body.split('\n')) {
        if (/&&|\|\||^\s*export\s|\$\(|<<|\\\s*$|\bsudo\b/.test(line.replace(/\s#.*$/, ''))) problems.push(`${doc}: ${line.trim()}`);
      }
    }
    for (const [, command] of text.matchAll(/`((?:node|npm|npx|az|azd|git) [^`]*)`/g)) if (/&&|\|\|/.test(command)) problems.push(`${doc}: ${command}`);
  }
  assert.ok(blocks >= 8, `only ${blocks} blocks of commands were looked at`);
  assert.deepEqual(problems, []);
});

test('the guides say how to get the Node.js the project supports, in the words of the preflight, name its floors, and no guide asks for Node 18', () => {
  const guide = read('docs/deployment.md');
  for (const snippet of ['winget install OpenJS.NodeJS.LTS', 'brew install node@24', 'nvm install 24', 'https://nodejs.org/en/download']) {
    assert.ok(NODE_HELP.includes(snippet), `the message of the preflight has ${snippet}`);
    assert.ok(guide.includes(snippet), `docs/deployment.md has ${snippet}`);
  }
  const floors = Object.values(NODE_FLOORS).map(([major, minor]) => (minor ? `${major}.${minor}` : String(major)));
  for (const doc of ['README.md', 'docs/deployment.md', 'docs/development.md']) for (const floor of floors) assert.ok(read(doc).includes(floor), `${doc} names the floor ${floor}`);
  for (const doc of DOCS) assert.doesNotMatch(read(doc), /\bNode(?:\.js)? 18\b/, `${doc} asks for Node 18 (QA section 9)`);
});

test('the npm packages come from registry.npmjs.org: the guides and the notebook name that address and say how a mirror is used, and nothing names the Azure DevOps feed or its redirect hosts any more', () => {
  const sources = { 'the cells of the notebook': readFileSync(SOURCE, 'utf8'), 'the generated notebook': read('deploy/Deploy_AI_Capacity_Planner.ipynb') };
  for (const [name, text] of Object.entries(sources)) assert.match(text, /\(\\?"npm packages of the app\\?", \\?"https:\/\/registry\.npmjs\.org\/\\?"\)/, `${name} tests that the packages can be reached at registry.npmjs.org`);
  for (const guide of ['docs/deployment.md', 'docs/deploy-from-notebook.md']) {
    const text = read(guide);
    assert.match(text, /registry\.npmjs\.org/, `${guide} names where the packages come from`);
    assert.match(text, /npm config set registry <url>/, `${guide} says how a registry or mirror is configured`);
  }
  for (const [name, text] of [...Object.entries(sources), ...DOCS.map((doc) => [doc, read(doc)])]) assert.doesNotMatch(text, /ms-feed|vsblob|vsassets|pkgs\.visualstudio/i, name);
});

test('the guides say that the deployment installs its dependencies without install scripts, which packages have them, what --rayfin-login and the check of the app need instead, and that github.com is not needed for keytar', () => {
  const guide = read('docs/deployment.md');
  const notebook = read('docs/deploy-from-notebook.md');
  assert.ok(guide.includes('`npm ci --ignore-scripts --no-audit --no-fund`'), 'the guide quotes the command that scripts/lib/rayfin.mjs runs');
  for (const name of ['@azure/msal-node-extensions', '@swc/core', 'esbuild', 'protobufjs', 'keytar']) assert.ok(guide.includes(`\`${name}\``), `the guide names ${name}`);
  assert.match(guide, /\*\*`github\.com` is not needed for `keytar`'s binary\*\*/);
  assert.match(guide, /With `--rayfin-login` the deployment installs with `npm ci --ignore-scripts=false`[^\n]*`keytar` does not load[^\n]*`npm rebuild keytar --ignore-scripts=false`/);
  assert.match(guide, /the smoke test does not ask the Rayfin CLI for a token, and the step is a warning that says so/);
  assert.ok(KEYTAR_PROBLEM.includes(KEYTAR_REBUILD) && guide.includes(`\`${KEYTAR_REBUILD}\``), 'the message of the script and the guide give the same command');
  assert.match(notebook, /`npm ci --ignore-scripts`[^\n]*neither `github\.com` for `keytar`'s binary nor a compiler/);
  assert.match(notebook, /The notebook never uses `--rayfin-login`/);
  assert.match(notebook, /the check of the app itself is a warning, because `npm ci --ignore-scripts` does not build `keytar`/, 'the deployments of 1.0.0 ran on such an install, and the guide says what it costs');
  const lockfile = JSON.parse(read('package-lock.json')).packages;
  const withScripts = Object.entries(lockfile).filter(([, entry]) => entry.hasInstallScript).map(([key]) => key.replace(/^.*node_modules\//, ''));
  for (const name of ['keytar', 'esbuild', '@swc/core', 'protobufjs', '@azure/msal-node-extensions']) assert.ok(withScripts.includes(name), `${name} has an install script in package-lock.json, which is why it is named`);
  assert.deepEqual(withScripts.filter((name) => !guide.includes(`\`${name}\``)), [], 'a package of the lockfile with an install script that the guide does not name');
});

test('every option of the agent script is described in the deployment guide', async () => {
  const guide = read('docs/deployment.md');
  const lines = [];
  const original = console.log;
  console.log = (...parts) => lines.push(parts.join(' '));
  try { await deployAgent(['--help']); } finally { console.log = original; }
  const options = [...new Set([...lines.join('\n').matchAll(/--([a-z][a-z-]+)/g)].map((match) => match[1]))];
  assert.ok(options.includes('republish') && options.includes('render-only') && options.includes('skip-skills'), `the help of deploy-agents.mjs lists ${options.join(', ')}`);
  assert.deepEqual(options.filter((option) => !guide.includes(`--${option}`)), [], 'options that docs/deployment.md does not describe (QA section 9: --republish and --render-only were not)');
});

test('the guides say which models the scripts deploy, which of them is validated and when each retires, as the list of the scripts does', () => {
  const guides = { 'docs/deployment.md': read('docs/deployment.md'), 'docs/deploy-from-notebook.md': read('docs/deploy-from-notebook.md') };
  const longDate = (date) => new Date(`${date}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
  for (const [guide, text] of Object.entries(guides)) {
    for (const [name, { version, validated, retires }] of Object.entries(MODELS)) {
      assert.ok(text.includes(`\`${name}\``), `${guide} names ${name}`);
      assert.ok(text.includes(`\`${version}\``), `${guide} gives the version of ${name}`);
      assert.ok(text.includes(validated ? '**validated**' : '**validation pending**') || text.includes(validated ? '**Yes**' : '**No: validation pending.**'), `${guide} says whether ${name} is validated`);
      if (retires) assert.ok(text.includes(longDate(retires)), `${guide} says when ${name} retires (${longDate(retires)})`);
    }
  }
  const deployment = guides['docs/deployment.md'];
  assert.match(deployment, /^### Model retirement$/m);
  assert.match(deployment, /410 Gone/, 'and what Azure answers after the date');
  assert.match(deployment, /run step 1 again with `--model <name>`/, 'and what to do before it');
  for (const model of Object.keys(MODELS)) assert.ok(read('README.md').includes(`\`${model}\``), `the README names ${model}`);
});
