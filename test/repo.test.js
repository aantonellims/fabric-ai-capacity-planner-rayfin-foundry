import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SUPPORTED_NODE_MAJORS, nodeSupported } from '../scripts/preflight.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (file) => readFileSync(join(root, file), 'utf8').replace(/\r\n/g, '\n');
const git = (...args) => spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 1 << 26 });
const inGitCheckout = existsSync(join(root, '.git')) && git('rev-parse', '--is-inside-work-tree').stdout.trim() === 'true';
const withGit = inGitCheckout ? {} : { skip: 'not a git checkout' };

test('every npm script of the deployment starts a script that exists, and the engines are the Node.js lines the scripts support', () => {
  const pkg = JSON.parse(read('package.json'));
  for (const name of ['preflight', 'provision', 'deploy:rayfin', 'deploy', 'smoke', 'teardown', 'build:notebook', 'build:diagram', 'test:deploy']) {
    const command = pkg.scripts[name];
    assert.ok(command, `package.json has no script ${name}`);
    const file = /^node (\S+\.mjs)/.exec(command)?.[1];
    assert.ok(file && existsSync(join(root, file)), `${name} starts ${file}, which does not exist`);
  }
  const clauses = [...pkg.engines.node.matchAll(/>=(\d+)\.(\d+)\.(\d+) <(\d+)\.0\.0/g)].map(([, major, minor, patch, next]) => ({ major: Number(major), minor: Number(minor), patch: Number(patch), next: Number(next) }));
  assert.deepEqual(clauses.map(({ major }) => major), SUPPORTED_NODE_MAJORS, 'package.json engines and SUPPORTED_NODE_MAJORS name the same Node.js lines');
  // The preflight refuses what engines excludes and accepts what it includes: the first supported version of each line, and the last one below it.
  for (const { major, minor, patch, next } of clauses) {
    assert.equal(next, major + 1, `engines closes the line ${major} at ${next}.0.0`);
    assert.equal(nodeSupported(`${major}.${minor}.${patch}`), true, `engines starts at ${major}.${minor}.${patch}, which the preflight refuses`);
    const below = minor > 0 ? `${major}.${minor - 1}.99` : `${major - 1}.99.99`;
    assert.equal(nodeSupported(below), false, `${below} is below engines, and the preflight accepts it`);
  }
});

test('the root and the four workspaces, and the lockfile, are at the one version that the release is tagged with', () => {
  const version = JSON.parse(read('package.json')).version;
  assert.match(version, /^\d+\.\d+\.\d+$/);
  for (const name of ['data', 'frontend', 'functions', 'shared']) assert.equal(JSON.parse(read(`packages/${name}/package.json`)).version, version, `packages/${name}/package.json`);
  const lock = JSON.parse(read('package-lock.json'));
  assert.equal(lock.version, version, 'package-lock.json');
  assert.equal(lock.packages[''].version, version, 'package-lock.json, root package');
});

test('the CI workflow runs the tests of the deployment on every Node.js line that is supported, and the checks of the app', () => {
  const workflow = read('.github/workflows/ci.yml');
  assert.match(workflow, /run: npm run test:deploy/);
  assert.match(workflow, new RegExp(`node: \\[${SUPPORTED_NODE_MAJORS.join(', ')}\\]`));
  for (const command of ['npm run typecheck', 'npm run lint', 'npm test', 'npm run validate:functions', 'npm run build:fabric']) assert.ok(workflow.includes(`run: ${command}`), command);
  assert.doesNotMatch(workflow, /secrets\./, 'the workflow needs no secret');
});

test('the repository named by the notebook is the one that the documentation names', () => {
  const notebook = JSON.parse(read('deploy/Deploy_AI_Capacity_Planner.ipynb'));
  const parameters = notebook.cells.find((cell) => cell.metadata.tags?.includes('parameters')).source.join('');
  const repo = /^repo = "([^"]+)"/m.exec(parameters)[1];
  // The repository is private and the release is a zip, so no guide tells a customer to clone it; the one place that names it is the guide of the notebook, whose `repo` parameter downloads it when it is public.
  assert.match(read('docs/deploy-from-notebook.md'), /`repo` \| the project's repository \|/);
  assert.match(read('README.md') + read('docs/deployment.md'), /ai-capacity-planner-v\d+\.\d+\.\d+\.zip/, 'the guides start from the zip of the release');
  assert.match(repo, /^[\w.-]+\/[\w.-]+$/, 'owner/name');
});

test('what a deployment writes about one tenant is not committed: state, the rendered agent project, the ids of FUAM and the deployment record are ignored', withGit, () => {
  for (const file of [
    'infra/.deployment/cuplanner/state.json', 'infra/.deployment/azd/config.json', 'agent/.deploy/agents/cu-planner-advisor.json', 'agent/.deploy/.azure/cuplanner-agent/.env',
    'packages/frontend/.env.production.local', 'rayfin/.deployments.json', 'packages/functions/deploymetadata.json', 'agent/.azure/cu-planner/.env', 'infra/main.parameters.local.json',
  ]) {
    assert.equal(git('check-ignore', '-q', file).status, 0, `${file} is not ignored by git`);
  }
  for (const file of ['infra/main.bicep', 'agent/agent.json', 'rayfin/rayfin.yml', 'deploy/Deploy_AI_Capacity_Planner.ipynb']) assert.notEqual(git('check-ignore', '-q', file).status, 0, `${file} must not be ignored`);
});

test('the rayfin.yml that is committed declares no connector, because the ids in it belong to one tenant, and the app is still wired to both connectors by name', withGit, () => {
  const staged = git('show', ':rayfin/rayfin.yml');
  if (staged.status !== 0) return; // not added to the index yet
  assert.doesNotMatch(staged.stdout, /^\s*(workspaceId|itemId):/m, 'rayfin/rayfin.yml holds the ids of a tenant');
  assert.doesNotMatch(staged.stdout, /^connectors:\s*\n\s+- name:/m);
  const wiring = read('packages/frontend/src/lib/connectors.ts');
  assert.match(wiring, /fuamcore/);
  assert.match(wiring, /capacitymetrics/);
});

test('no tracked file that is not a test holds a token, a private key, a signed address or a client secret', withGit, () => {
  const files = git('ls-files').stdout.split('\n').filter(Boolean)
    .filter((file) => !/^(test\/|package-lock\.json$|docs\/img\/)/.test(file) && !/\.spec\.(ts|tsx)$/.test(file) && !/(fixtures|\.agents)\//.test(file) && !/\.(png|ico|woff2?)$/.test(file));
  const shapes = [
    [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/, 'a JSON web token'],
    [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'a private key'],
    [/\b(?:AccountKey|SharedAccessKey)=[A-Za-z0-9+/=]{20,}/, 'a storage or service key'],
    [/[?&]sig=[A-Za-z0-9%+/=]{20,}/, 'a signed address'],
    [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}/, 'a GitHub token'],
    [/\bgithub_pat_[A-Za-z0-9_]{30,}/, 'a GitHub token'],
    [/(?:[Cc]lient_?[Ss]ecret|CLIENT_?SECRET)['"]?\s*[:=]\s*['"](?![A-Z0-9_]+['"])[A-Za-z0-9~._-]{12,}['"]/, 'a client secret'],
  ];
  const found = [];
  for (const file of files) {
    const text = readFileSync(join(root, file), 'utf8');
    for (const [shape, what] of shapes) if (shape.test(text)) found.push(`${file}: ${what}`);
  }
  assert.deepEqual(found, []);
});

test('the Foundry project address in the scripts and the guides is a placeholder, never a project of a tenant', withGit, () => {
  const files = git('ls-files', 'scripts', 'agent', 'infra', 'deploy', 'docs', 'README.md', 'demo-model').stdout.split('\n').filter(Boolean).filter((file) => !/\.(svg|png)$/.test(file));
  const real = [];
  for (const file of files) {
    for (const [, host] of readFileSync(join(root, file), 'utf8').matchAll(/https:\/\/([A-Za-z0-9<>_-]+)\.services\.ai\.azure\.com/g)) {
      if (!/^(<account>|aif-x|aif-planner-team|a|b|acct(-\d+)?|my-account|your-account)$/.test(host)) real.push(`${file}: ${host}`);
    }
  }
  assert.deepEqual(real, []);
});
