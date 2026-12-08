import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { BUILD_INFO, describeBuild, isKnownCommit } from '@rayfin-app/shared';
import { describe, expect, it } from 'vitest';

const read = (relative: string) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');
const versionOf = (packageDir: string): string => (JSON.parse(read(`../../${packageDir}/package.json`)) as { version: string }).version;

describe('the build info', () => {
  it('has the version of every package of the app, so a release cannot ship with a version nobody bumped', () => {
    expect(BUILD_INFO.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect({
      frontend: versionOf('frontend'),
      functions: versionOf('functions'),
      shared: versionOf('shared'),
    }).toEqual({ frontend: BUILD_INFO.version, functions: BUILD_INFO.version, shared: BUILD_INFO.version });
  });

  it('holds one placeholder for git archive to fill in, and spells it nowhere else, because export-subst would expand it too', () => {
    const source = read('../../shared/src/build-info.ts');
    // A clone holds the placeholder; an archive (GitHub's "Download ZIP") holds the short hash that replaced it.
    expect(source.split(`${'$'}Format`).length - 1).toBeLessThanOrEqual(1);
    expect(source).toMatch(/export const BUILD_INFO = \{ version: '\d+\.\d+\.\d+', commit: '(\$Format:%h\$|[0-9a-f]{4,40})' \} as const;/);
  });

  it('writes the version and the short commit, or the version alone while the commit is not known', () => {
    expect(describeBuild({ version: '1.0.0', commit: 'abc1234' })).toBe('v1.0.0 · abc1234');
    expect(describeBuild({ version: '1.2.3', commit: ' abc1234\n' })).toBe('v1.2.3 · abc1234');
    for (const commit of [`${'$'}Format:%h$`, `${'$'}Format:`, '', '   ']) {
      expect(describeBuild({ version: '1.0.0', commit }), JSON.stringify(commit)).toBe('v1.0.0');
    }
  });

  it('describes BUILD_INFO when it is given nothing', () => {
    expect(describeBuild()).toBe(describeBuild(BUILD_INFO));
    expect(describeBuild().startsWith(`v${BUILD_INFO.version}`)).toBe(true);
  });

  it('knows a commit from the placeholder git leaves in a clone', () => {
    expect(isKnownCommit('abc1234')).toBe(true);
    expect(isKnownCommit('')).toBe(false);
    expect(isKnownCommit(`${'$'}Format:%h$`)).toBe(false);
  });
});
