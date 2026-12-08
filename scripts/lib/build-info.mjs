// What the deployment says about the code it deploys: its version, from the root package.json, and the commit it was made from. `git archive` writes the commit into
// packages/shared/src/build-info.ts (the .gitattributes line `export-subst` replaces the placeholder `$Format:%h$`), so the GitHub "Download ZIP" and the release zip carry it; a
// `git clone` keeps the placeholder, and the commit is then read from git. A project whose commit nothing tells says so instead of guessing: `commitKnown` is false.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const PRODUCT = 'AI Capacity Planner';
export const BUILD_INFO_FILE = path.join('packages', 'shared', 'src', 'build-info.ts');

const COMMIT = /^[0-9a-f]{7,40}$/;
const SHORTEST_COMPARED = 7;

// The commit of a repository that is the project's own: its top-level folder has to be `root`, or a clone that only contains the unzipped project would lend it its commit.
function gitOf(root) {
  const asked = spawnSync('git', ['rev-parse', '--show-toplevel', '--short=7', 'HEAD'], { cwd: root, encoding: 'utf8', timeout: 15_000 });
  if (asked.error || asked.status !== 0) return undefined;
  const [toplevel, hash] = String(asked.stdout).split(/\r?\n/).map((line) => line.trim());
  return toplevel && hash ? { toplevel, hash } : undefined;
}

const canonical = (folder) => {
  let real;
  try { real = fs.realpathSync.native(folder); } catch { real = path.resolve(folder); }
  return process.platform === 'win32' || process.platform === 'darwin' ? real.toLowerCase() : real;
};

// The commit that the build-info file holds: undefined when it is a placeholder, a value that is not a commit, or there is no file.
function commitOfFile(root) {
  let source;
  try { source = fs.readFileSync(path.join(root, BUILD_INFO_FILE), 'utf8'); } catch { return undefined; }
  const value = /\bcommit\s*:\s*(['"`])([^'"`\r\n]*)\1/.exec(source)?.[2]?.trim().toLowerCase();
  return value && COMMIT.test(value) ? value : undefined;
}

export function readBuildInfo(root, { git = gitOf } = {}) {
  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')); } catch { throw new Error(`The version of the project could not be read: ${path.join(root, 'package.json')} is missing or is not JSON.`); }
  if (typeof manifest.version !== 'string' || !manifest.version.trim()) throw new Error(`The root package.json has no version (${path.join(root, 'package.json')}).`);
  const version = manifest.version.trim();
  const archived = commitOfFile(root);
  if (archived) return { version, commit: archived, commitKnown: true, commitFromGit: false };
  const found = git(root);
  const hash = String(found?.hash ?? '').trim().toLowerCase();
  if (found && COMMIT.test(hash) && canonical(found.toplevel) === canonical(root)) return { version, commit: hash, commitKnown: true, commitFromGit: true };
  return { version, commit: '', commitKnown: false, commitFromGit: false };
}

// "AI Capacity Planner v1.0.0 (abc1234)", the first line of a deployment and of the notebook's summary.
export const buildInfoLine = (info) => `${PRODUCT} v${info.version}${info.commitKnown && info.commit ? ` (${info.commit})` : ''}`;

// The environment that the processes building the app are given. A commit that only git knows (a clone: the placeholder of build-info.ts is not replaced) is handed over as APP_COMMIT,
// which the build of the web site reads; a project that was downloaded already holds its commit in build-info.ts, so nothing is added for it.
export const buildEnvironment = (info) => (info.commitFromGit && info.commitKnown && info.commit ? { APP_COMMIT: info.commit } : {});

// Abbreviations of a commit have different lengths (git lengthens them as a repository grows), so one that starts the other is the same commit. One that is too short to tell, or unknown, is nothing.
export function commitsMatch(left, right) {
  const a = String(left ?? '').trim().toLowerCase();
  const b = String(right ?? '').trim().toLowerCase();
  if (a.length < SHORTEST_COMPARED || b.length < SHORTEST_COMPARED) return false;
  return a.startsWith(b) || b.startsWith(a);
}
