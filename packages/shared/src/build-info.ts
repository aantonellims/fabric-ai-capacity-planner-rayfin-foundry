/**
 * Which build this is: the version of the app and the short hash of the commit it was built from.
 *
 * The version is the one of the package.json files (a test fails when they differ). In a clone the commit is a
 * `Format` placeholder; `git archive` (so GitHub's "Download ZIP" and a release archive) fills in the real short hash,
 * because `.gitattributes` marks this file `export-subst`. A build may give the commit another way (the frontend
 * takes `APP_COMMIT` when the deployment sets it), so a placeholder is simply not shown.
 *
 * `export-subst` expands every `Format` placeholder of the file, up to the next dollar sign after it: the one in
 * `BUILD_INFO` is the only one this file may hold, and the code that spots a placeholder must not spell it out.
 */
export interface BuildInfo {
  readonly version: string;
  readonly commit: string;
}

export const BUILD_INFO = { version: '1.0.0', commit: '$Format:%h$' } as const;

const PLACEHOLDER_START = `${'$'}Format`;

/** The commit is known: it is a value, not the placeholder that git leaves in a clone, and not empty. */
export function isKnownCommit(commit: string): boolean {
  const trimmed = commit.trim();
  return trimmed !== '' && !trimmed.startsWith(PLACEHOLDER_START);
}

/** `v1.0.0 · abc1234`, or `v1.0.0` while the commit is not known. */
export function describeBuild(info: BuildInfo = BUILD_INFO): string {
  return isKnownCommit(info.commit) ? `v${info.version} · ${info.commit.trim()}` : `v${info.version}`;
}
