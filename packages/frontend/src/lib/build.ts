import { BUILD_INFO, describeBuild, type BuildInfo } from '@rayfin-app/shared';

/** The commit a build was given from outside (`APP_COMMIT` in the environment of the build, through Vite), or empty. */
declare const __APP_COMMIT__: string | undefined;

const SHORT_COMMIT = /^[0-9a-f]{4,40}$/i;

/** The first seven characters of a commit that was given as a hash, or null for anything else. */
const shortCommit = (value: unknown): string | null => (typeof value === 'string' && SHORT_COMMIT.test(value.trim()) ? value.trim().slice(0, 7).toLowerCase() : null);

/** Which build this is, for the whole UI: the version of the package and the short commit, which a deployment can give as `APP_COMMIT`. */
export const APP_BUILD: BuildInfo = {
  version: BUILD_INFO.version,
  commit: shortCommit(typeof __APP_COMMIT__ === 'string' ? __APP_COMMIT__ : undefined) ?? BUILD_INFO.commit,
};

/** `v1.0.0 · abc1234`, or `v1.0.0` while the commit is not known: what the Method tab and the copied summary say. */
export const APP_BUILD_TEXT = describeBuild(APP_BUILD);

/** The copied summary says which build made it, so that a figure in a ticket can be traced to a version of the planner. */
export const withBuildLine = (summary: string, build: string = APP_BUILD_TEXT): string => `${summary}\n\nMade with the AI Capacity Planner ${build}.`;
