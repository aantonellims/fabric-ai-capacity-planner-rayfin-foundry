#!/usr/bin/env node
// Builds the files of a release into dist/ from one commit: the zip of the repository (git archive, so the commit is written into the build information of the app),
// the notebook, the release notes (the section of CHANGELOG.md for this version) and SHA256SUMS.txt for the zip and the notebook. It publishes nothing:
// .github/workflows/release.yml does that when a tag is pushed, and builds the same files as a workflow artifact when it is run by hand (a release candidate).
//
//   node scripts/build-release.mjs [--ref <commit-ish>] [--tag vX.Y.Z] [--out <folder>]
//
// --tag is the tag being released: it must be v<version in package.json>. CHANGELOG.md must hold a section for that version, with something in it.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isMain, root } from './lib/cli.mjs';

export const NOTEBOOK = 'deploy/Deploy_AI_Capacity_Planner.ipynb';
export const BUILD_INFO = 'packages/shared/src/build-info.ts';
export const zipName = (version) => `ai-capacity-planner-v${version}.zip`;
export const NOTEBOOK_NAME = path.posix.basename(NOTEBOOK);

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// The section of a Keep a Changelog file for one version: from the line "## [1.0.0] - date" (the brackets, the "v" and the date are optional) to the next "## " line.
export function changelogSection(text, version) {
  const lines = String(text).replace(/\r\n/g, '\n').split('\n');
  const heading = new RegExp(`^##\\s+\\[?v?${escapeRegExp(version)}\\]?(\\s|$)`);
  const start = lines.findIndex((line) => heading.test(line));
  if (start < 0) return null;
  const end = lines.findIndex((line, index) => index > start && /^##\s/.test(line));
  const body = lines.slice(start + 1, end < 0 ? lines.length : end).join('\n').trim();
  return body || null;
}

// SHA256SUMS.txt in the format of `sha256sum`, one line per file, sorted by name (by code unit, so that the order does not depend on the language of the machine).
export function sumsText(files) {
  return `${[...files].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)).map(({ name, bytes }) => `${createHash('sha256').update(bytes).digest('hex')}  ${name}`).join('\n')}\n`;
}

// The regular files of a tar stream, by name (git archive starts with a pax header that carries the commit, which is skipped).
export function tarFiles(buffer) {
  const files = new Map();
  let offset = 0;
  while (offset + 512 <= buffer.length) {
    const header = buffer.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const field = (from, to) => header.subarray(from, to).toString('utf8').replace(/\0.*$/s, '');
    const size = parseInt(field(124, 136).trim() || '0', 8);
    const type = String.fromCharCode(header[156] || 48);
    const start = offset + 512;
    if (type === '0') files.set(field(0, 100), Buffer.from(buffer.subarray(start, start + size)));
    offset = start + Math.ceil(size / 512) * 512;
  }
  return files;
}

// What is wrong with the build information of a release, as a list of messages: the commit has to be written into it, and the version has to be the one being released.
export function buildInfoProblems(text, { version, commit }) {
  const problems = [];
  if (/\$Format:/.test(text)) problems.push(`${BUILD_INFO} still holds the placeholder $Format:...$: .gitattributes must mark it export-subst, so that git archive writes the commit into it`);
  else if (!new RegExp(`['"\`]${escapeRegExp(commit.slice(0, 7))}[0-9a-f]*['"\`]`).test(text)) problems.push(`${BUILD_INFO} does not hold the commit ${commit.slice(0, 7)}`);
  if (!new RegExp(`['"\`]${escapeRegExp(version)}['"\`]`).test(text)) problems.push(`${BUILD_INFO} does not name the version ${version}`);
  return problems;
}

function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, maxBuffer: 1 << 30 });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${String(result.stderr ?? '').trim() || result.error?.message || `exit ${result.status}`}`);
  return result.stdout;
}

export function buildRelease({ rootDir = root, ref = 'HEAD', tag = null, out = path.join(rootDir, 'dist') } = {}) {
  const version = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8')).version;
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`the version in package.json is ${JSON.stringify(version)}, not x.y.z`);
  if (tag && tag !== `v${version}`) throw new Error(`the tag is ${tag}, but package.json is at version ${version}: a release is tagged v${version}`);
  const full = String(git(rootDir, ['rev-parse', '--verify', `${ref}^{commit}`])).trim();
  const commit = full.slice(0, 7);

  const changelogPath = path.join(rootDir, 'CHANGELOG.md');
  const notes = fs.existsSync(changelogPath) ? changelogSection(fs.readFileSync(changelogPath, 'utf8'), version) : null;
  if (!notes) throw new Error(`CHANGELOG.md has no section for version ${version} (a heading like "## [${version}] - yyyy-mm-dd" with the changes under it)`);

  const buildInfo = tarFiles(git(rootDir, ['archive', '--format=tar', full, '--', BUILD_INFO])).get(BUILD_INFO);
  if (!buildInfo) throw new Error(`${BUILD_INFO} is not in commit ${commit}`);
  const problems = buildInfoProblems(buildInfo.toString('utf8'), { version, commit });
  if (problems.length) throw new Error(problems.join('\n'));

  fs.mkdirSync(out, { recursive: true });
  const zipPath = path.join(out, zipName(version));
  git(rootDir, ['archive', '--format=zip', `--prefix=ai-capacity-planner-v${version}/`, '-o', zipPath, full]);
  const notebook = git(rootDir, ['show', `${full}:${NOTEBOOK}`]);
  fs.writeFileSync(path.join(out, NOTEBOOK_NAME), notebook);
  const files = [{ name: zipName(version), bytes: fs.readFileSync(zipPath) }, { name: NOTEBOOK_NAME, bytes: notebook }];
  fs.writeFileSync(path.join(out, 'SHA256SUMS.txt'), sumsText(files));
  fs.writeFileSync(path.join(out, 'release-notes.md'), `${notes}\n\n## Files\n\n${files.map(({ name }) => `- \`${name}\``).join('\n')}\n- \`SHA256SUMS.txt\`: the SHA-256 of the two files above (\`sha256sum -c SHA256SUMS.txt\`, or \`Get-FileHash\` on Windows).\n`);
  return { version, commit, full, out, files: files.map(({ name, bytes }) => ({ name, size: bytes.length })) };
}

if (isMain(import.meta.url)) {
  const argv = process.argv.slice(2);
  const option = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
  try {
    const result = buildRelease({ ref: option('--ref'), tag: option('--tag'), out: option('--out') && path.resolve(option('--out')) });
    console.log(`Release ${result.version} from commit ${result.commit}, written to ${result.out}:`);
    for (const file of [...result.files, { name: 'SHA256SUMS.txt' }, { name: 'release-notes.md' }]) console.log(`  ${file.name}${file.size ? ` (${(file.size / 1e6).toFixed(2)} MB)` : ''}`);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
