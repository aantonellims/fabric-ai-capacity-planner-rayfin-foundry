import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PRODUCT, buildEnvironment, buildInfoLine, commitsMatch, readBuildInfo } from '../scripts/lib/build-info.mjs';

const BUILD_INFO_FILE = ['packages', 'shared', 'src', 'build-info.ts'];

// A folder that looks like the project: a root package.json and, when `commit` is given, the TypeScript file that holds the build info.
function project({ version = '1.0.0', commit } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'cup-build-'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'x', version }));
  if (commit !== undefined) {
    mkdirSync(join(dir, ...BUILD_INFO_FILE.slice(0, -1)), { recursive: true });
    writeFileSync(join(dir, ...BUILD_INFO_FILE), `export const BUILD_INFO = { version: '${version}', commit: '${commit}' } as const;\n`);
  }
  return dir;
}
const cleanUp = (dir) => rmSync(dir, { recursive: true, force: true });
const noGit = () => undefined;

test('a commit that git archive wrote into the file is the commit, and git is not asked', () => {
  const dir = project({ commit: 'abc1234' });
  try {
    const asked = [];
    const info = readBuildInfo(dir, { git: (...args) => { asked.push(args); return undefined; } });
    assert.deepEqual(info, { version: '1.0.0', commit: 'abc1234', commitKnown: true, commitFromGit: false });
    assert.deepEqual(asked, [], 'the archive already says what the source is');
  } finally { cleanUp(dir); }
});

test('a placeholder that is still there (a git clone) is replaced by the commit git reports, and says it came from git', () => {
  const dir = project({ commit: '$Format:%h$' });
  try {
    const info = readBuildInfo(dir, { git: (cwd) => ({ toplevel: realpathSync(cwd), hash: 'def5678' }) });
    assert.deepEqual(info, { version: '1.0.0', commit: 'def5678', commitKnown: true, commitFromGit: true });
  } finally { cleanUp(dir); }
});

test('with no commit anywhere the commit is unknown, never made up', () => {
  const dir = project({ commit: '$Format:%h$' });
  try {
    assert.deepEqual(readBuildInfo(dir, { git: noGit }), { version: '1.0.0', commit: '', commitKnown: false, commitFromGit: false });
  } finally { cleanUp(dir); }
  const bare = project();
  try {
    assert.deepEqual(readBuildInfo(bare, { git: noGit }), { version: '1.0.0', commit: '', commitKnown: false, commitFromGit: false }, 'no build-info file at all');
    assert.equal(readBuildInfo(bare, { git: (cwd) => ({ toplevel: realpathSync(cwd), hash: '0123abc' }) }).commit, '0123abc', 'git still answers without the file');
  } finally { cleanUp(bare); }
});

test('a repository that only contains the folder is not the project: its commit is not used', () => {
  const dir = project({ commit: '$Format:%h$' });
  try {
    const info = readBuildInfo(dir, { git: () => ({ toplevel: tmpdir(), hash: 'fff0000' }) });
    assert.equal(info.commitKnown, false, 'a project unzipped inside someone else\'s clone does not take that clone\'s commit');
  } finally { cleanUp(dir); }
});

test('a value that is neither a placeholder nor a commit is not trusted', () => {
  for (const commit of ['', 'not-a-commit', 'ABCDEFG', '$Format:%H$ extra', '12']) {
    const dir = project({ commit });
    try {
      assert.equal(readBuildInfo(dir, { git: noGit }).commitKnown, false, JSON.stringify(commit));
    } finally { cleanUp(dir); }
  }
  const dir = project({ commit: 'ABC1234' });
  try {
    assert.equal(readBuildInfo(dir, { git: noGit }).commit, 'abc1234', 'upper case is read as lower case');
  } finally { cleanUp(dir); }
});

test('the version is the one of the root package.json, and a project without one is refused', () => {
  const dir = project({ version: '2.3.4', commit: 'abc1234' });
  try {
    assert.equal(readBuildInfo(dir, { git: noGit }).version, '2.3.4');
  } finally { cleanUp(dir); }
  const empty = mkdtempSync(join(tmpdir(), 'cup-build-'));
  try {
    assert.throws(() => readBuildInfo(empty, { git: noGit }), /package\.json/);
    writeFileSync(join(empty, 'package.json'), '{}');
    assert.throws(() => readBuildInfo(empty, { git: noGit }), /no version/);
  } finally { cleanUp(empty); }
});

test('the line the deployment prints names the product, the version and, when it is known, the commit', () => {
  assert.equal(PRODUCT, 'AI Capacity Planner');
  assert.equal(buildInfoLine({ version: '1.0.0', commit: 'abc1234', commitKnown: true }), 'AI Capacity Planner v1.0.0 (abc1234)');
  assert.equal(buildInfoLine({ version: '1.0.0', commit: '', commitKnown: false }), 'AI Capacity Planner v1.0.0');
});

test('two commits are the same when one is the start of the other, as abbreviations of different lengths are, and unknown ones match nothing', () => {
  assert.equal(commitsMatch('abc1234', 'abc1234'), true);
  assert.equal(commitsMatch('abc1234', 'abc12345'), true);
  assert.equal(commitsMatch('ABC1234', 'abc12345f'), true);
  assert.equal(commitsMatch('abc1234', 'abc1235'), false);
  assert.equal(commitsMatch('abc12', 'abc1234'), false, 'too short to tell');
  assert.equal(commitsMatch('', 'abc1234'), false);
  assert.equal(commitsMatch(undefined, undefined), false);
});

test('a commit that only git knows is handed to the build of the app as APP_COMMIT, and one the project already holds is not', () => {
  assert.deepEqual(buildEnvironment({ version: '1.0.0', commit: 'abc1234', commitKnown: true, commitFromGit: true }), { APP_COMMIT: 'abc1234' });
  assert.deepEqual(buildEnvironment({ version: '1.0.0', commit: 'abc1234', commitKnown: true, commitFromGit: false }), {}, 'a download of the project holds its commit in build-info.ts');
  assert.deepEqual(buildEnvironment({ version: '1.0.0', commit: '', commitKnown: false, commitFromGit: false }), {}, 'a commit nobody knows is not made up');
});

const git = (cwd, ...args) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
const hasGit = spawnSync('git', ['--version'], { encoding: 'utf8' }).status === 0;

test('in a real clone the commit is the short hash of HEAD, and a folder below another repository is not taken for the project', { skip: hasGit ? false : 'git is not installed' }, () => {
  const dir = project({ commit: '$Format:%h$' });
  try {
    assert.equal(git(dir, 'init', '-q').status, 0);
    assert.equal(git(dir, 'add', '.').status, 0);
    assert.equal(git(dir, 'commit', '-q', '-m', 'one').status, 0);
    const head = git(dir, 'rev-parse', '--short=7', 'HEAD').stdout.trim();
    assert.match(head, /^[0-9a-f]{7}$/);
    const info = readBuildInfo(dir);
    assert.equal(info.commit, head);
    assert.equal(info.commitFromGit, true);

    // The same folder, one level down inside the repository: the repository is not the folder's own.
    const inner = join(dir, 'inner');
    mkdirSync(inner);
    writeFileSync(join(inner, 'package.json'), JSON.stringify({ version: '1.0.0' }));
    assert.equal(readBuildInfo(inner).commitKnown, false);
  } finally { cleanUp(dir); }
});
