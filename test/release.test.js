import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BUILD_INFO, NOTEBOOK, buildInfoProblems, buildRelease, changelogSection, sumsText, tarFiles, zipName } from '../scripts/build-release.mjs';

const CHANGELOG = `# Changelog

## [Unreleased]

Nothing yet.

## [1.2.3] - 2026-12-08

### Added
- The first thing.

### Fixed
- The second thing.

## [1.2.0] - 2026-11-01

- Older.
`;

test('the section of the changelog for one version is what the release says, up to the next version', () => {
  const section = changelogSection(CHANGELOG, '1.2.3');
  assert.match(section, /^### Added\n- The first thing\./);
  assert.match(section, /- The second thing\.$/);
  assert.doesNotMatch(section, /Older|Nothing yet/);
  assert.equal(changelogSection(CHANGELOG.replace('## [1.2.3] - 2026-12-08', '## v1.2.3'), '1.2.3')?.startsWith('### Added'), true);
  assert.equal(changelogSection(CHANGELOG, '1.2'), null, 'a version that is only the start of another one is not found');
  assert.equal(changelogSection(CHANGELOG.replace('## [1.2.3]', '## [1.2.30]'), '1.2.3'), null);
  assert.equal(changelogSection('## [1.0.0] - 2026-12-08\n\n## [0.9.0]\n- x\n', '1.0.0'), null, 'an empty section is not a release note');
  assert.equal(changelogSection('## [1.0.0] - 2026-12-08\r\n- a\r\n', '1.0.0'), '- a');
});

test('SHA256SUMS.txt is in the format of sha256sum, sorted by name', () => {
  const text = sumsText([{ name: 'b.zip', bytes: Buffer.from('bbb') }, { name: 'a.ipynb', bytes: Buffer.from('aaa') }]);
  const sha = (value) => createHash('sha256').update(value).digest('hex');
  assert.equal(text, `${sha('aaa')}  a.ipynb\n${sha('bbb')}  b.zip\n`);
});

// A tar stream as git archive writes it: a pax global header (the commit), then one entry per file.
function tarEntry(name, content, type = '0') {
  const header = Buffer.alloc(512);
  header.write(name, 0, 'utf8');
  header.write(`${content.length.toString(8).padStart(11, '0')}\0`, 124, 'ascii');
  header.write(type, 156, 'ascii');
  const body = Buffer.alloc(Math.ceil(content.length / 512) * 512);
  Buffer.from(content).copy(body);
  return Buffer.concat([header, body]);
}

test('the files of a tar stream are read by name, and the pax header is skipped', () => {
  const stream = Buffer.concat([tarEntry('pax_global_header', 'comment=0123456789abcdef\n', 'g'), tarEntry('packages/shared/src/build-info.ts', "export const BUILD_INFO = { commit: 'abc1234' };\n"), tarEntry('empty', ''), Buffer.alloc(1024)]);
  const files = tarFiles(stream);
  assert.deepEqual([...files.keys()], ['packages/shared/src/build-info.ts', 'empty']);
  assert.equal(files.get('packages/shared/src/build-info.ts').toString('utf8'), "export const BUILD_INFO = { commit: 'abc1234' };\n");
});

test('the build information of a release holds the commit and the version, never the placeholder', () => {
  const full = '0123456789abcdef0123456789abcdef01234567';
  assert.deepEqual(buildInfoProblems("export const BUILD_INFO = { version: '1.2.3', commit: '0123456' };", { version: '1.2.3', commit: full }), []);
  assert.deepEqual(buildInfoProblems('export const BUILD_INFO = { version: "1.2.3", commit: "01234567" };', { version: '1.2.3', commit: full }), [], 'a longer abbreviation is fine');
  assert.match(buildInfoProblems("export const BUILD_INFO = { version: '1.2.3', commit: '$Format:%h$' };", { version: '1.2.3', commit: full }).join('\n'), /placeholder.*export-subst/);
  assert.match(buildInfoProblems("export const BUILD_INFO = { version: '1.2.3', commit: 'fffffff' };", { version: '1.2.3', commit: full }).join('\n'), /does not hold the commit 0123456/);
  assert.match(buildInfoProblems("export const BUILD_INFO = { version: '1.2.2', commit: '0123456' };", { version: '1.2.3', commit: full }).join('\n'), /does not name the version 1\.2\.3/);
});

function repoWith({ version = '1.2.3', changelog = CHANGELOG, attributes = `${BUILD_INFO} export-subst\n` } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cup-release-'));
  const run = (...args) => {
    const result = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8' });
    assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
    return result.stdout.trim();
  };
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  };
  run('init', '-q');
  write('package.json', `${JSON.stringify({ name: 'x', version })}\n`);
  write('CHANGELOG.md', changelog);
  write('.gitattributes', attributes);
  write(BUILD_INFO, `export const BUILD_INFO = { version: '${version}', commit: '$Format:%h$' };\n`);
  write(NOTEBOOK, '{"cells":[]}\n');
  write('scripts/deploy.mjs', '// deploy\n');
  run('add', '-A');
  run('commit', '-q', '-m', 'release candidate');
  return { dir, full: run('rev-parse', 'HEAD') };
}

test('a release is built from one commit: the zip with the commit written into the build information, the notebook, the notes and the sums', () => {
  const { dir, full } = repoWith();
  const out = path.join(dir, 'dist');
  const result = buildRelease({ rootDir: dir, tag: 'v1.2.3', out });
  assert.equal(result.commit, full.slice(0, 7));
  assert.deepEqual(fs.readdirSync(out).sort(), ['Deploy_AI_Capacity_Planner.ipynb', 'SHA256SUMS.txt', 'ai-capacity-planner-v1.2.3.zip', 'release-notes.md']);
  const zip = fs.readFileSync(path.join(out, zipName('1.2.3')));
  assert.equal(zip.subarray(0, 2).toString('latin1'), 'PK');
  for (const name of ['ai-capacity-planner-v1.2.3/package.json', 'ai-capacity-planner-v1.2.3/scripts/deploy.mjs', `ai-capacity-planner-v1.2.3/${BUILD_INFO}`]) assert.ok(zip.includes(Buffer.from(name)), `${name} is in the zip`);
  const sums = fs.readFileSync(path.join(out, 'SHA256SUMS.txt'), 'utf8').trim().split('\n');
  assert.deepEqual(sums.map((line) => line.split('  ')[1]), ['Deploy_AI_Capacity_Planner.ipynb', 'ai-capacity-planner-v1.2.3.zip']);
  assert.equal(sums[1].split('  ')[0], createHash('sha256').update(zip).digest('hex'));
  const notes = fs.readFileSync(path.join(out, 'release-notes.md'), 'utf8');
  assert.match(notes, /^### Added\n- The first thing\./);
  assert.match(notes, /## Files\n\n- `ai-capacity-planner-v1\.2\.3\.zip`\n- `Deploy_AI_Capacity_Planner\.ipynb`\n- `SHA256SUMS\.txt`/);
});

test('a release is refused when the tag is not the version, the changelog has no section for it, or the commit is not written into the build information', () => {
  const ok = repoWith();
  assert.throws(() => buildRelease({ rootDir: ok.dir, tag: 'v1.2.4', out: path.join(ok.dir, 'dist') }), /tag is v1\.2\.4, but package\.json is at version 1\.2\.3/);
  const noNotes = repoWith({ changelog: '# Changelog\n\n## [Unreleased]\n- x\n' });
  assert.throws(() => buildRelease({ rootDir: noNotes.dir, out: path.join(noNotes.dir, 'dist') }), /no section for version 1\.2\.3/);
  const noSubst = repoWith({ attributes: '' });
  assert.throws(() => buildRelease({ rootDir: noSubst.dir, out: path.join(noSubst.dir, 'dist') }), /placeholder.*export-subst/);
  assert.equal(fs.existsSync(path.join(noSubst.dir, 'dist')), false, 'nothing is written for a refused release');
});
