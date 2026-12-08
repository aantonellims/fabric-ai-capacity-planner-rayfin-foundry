import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { BUILD_INFO, describeBuild } from '@rayfin-app/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

/** The module as a build leaves it: `__APP_COMMIT__` is what Vite's `define` puts there from APP_COMMIT. */
async function buildWith(commit: unknown) {
  vi.resetModules();
  if (commit !== undefined) vi.stubGlobal('__APP_COMMIT__', commit);
  return import('./build');
}

describe('which build this is, for the whole UI', () => {
  it('is the version and the commit of the source when the build is given nothing', async () => {
    const { APP_BUILD, APP_BUILD_TEXT } = await buildWith(undefined);
    expect(APP_BUILD).toEqual({ version: BUILD_INFO.version, commit: BUILD_INFO.commit });
    expect(APP_BUILD_TEXT).toBe(describeBuild(BUILD_INFO));
    expect(APP_BUILD_TEXT.startsWith(`v${BUILD_INFO.version}`)).toBe(true);
  });

  it('shows the short commit a deployment gives the build, in lower case, and keeps the version of the package', async () => {
    const short = await buildWith('ABC1234');
    expect(short.APP_BUILD).toEqual({ version: BUILD_INFO.version, commit: 'abc1234' });
    expect(short.APP_BUILD_TEXT).toBe(`v${BUILD_INFO.version} · abc1234`);
    const full = await buildWith('0123456789abcdef0123456789abcdef01234567');
    expect(full.APP_BUILD_TEXT).toBe(`v${BUILD_INFO.version} · 0123456`);
  });

  it('ignores a commit that is not a hash, so the placeholder of a clone and a stray value show nothing', async () => {
    for (const value of ['', '   ', 'unknown', 'abc', 'abc1234; alert(1)', '$' + 'Format:%h$', 42, null]) {
      const { APP_BUILD } = await buildWith(value);
      expect(APP_BUILD.commit, JSON.stringify(value)).toBe(BUILD_INFO.commit);
    }
  });

  it('is given the commit by the Vite build from APP_COMMIT, and by nothing else', () => {
    const config = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'vite.config.ts'), 'utf8');
    expect(config).toMatch(/define:\s*\{[^}]*__APP_COMMIT__:\s*JSON\.stringify\(process\.env\.APP_COMMIT \?\? ''\)/);
  });

  it('puts the build on a line of its own at the end of the copied summary, so that a figure in a ticket can be traced to a version', async () => {
    const { withBuildLine, APP_BUILD_TEXT } = await buildWith(undefined);
    expect(withBuildLine('# Plan\n- a')).toBe(`# Plan\n- a\n\nMade with the AI Capacity Planner ${APP_BUILD_TEXT}.`);
    expect(withBuildLine('# Plan', 'v9.9.9 · abc1234')).toBe('# Plan\n\nMade with the AI Capacity Planner v9.9.9 · abc1234.');
  });
});
