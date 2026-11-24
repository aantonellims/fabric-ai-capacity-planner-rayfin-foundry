// How much longer than on a developer machine a spec may wait. The specs render the whole planner and the advisor, and a hosted CI runner (GitHub-hosted: two cores, slower than a
// laptop) takes several times what a laptop does: the heaviest specs took 20 to 40 seconds on a laptop that was busy, against the 15 seconds that a spec is given. CI=true is what
// GitHub Actions sets. A spec that is wrong still fails there, only later; the waits and time limits below are multiplied, nothing else changes.
const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;

export const SLOWNESS = env?.CI ? 3 : 1;

/** A wait or a time limit, in milliseconds, made longer on CI. */
export const scaled = (milliseconds: number): number => milliseconds * SLOWNESS;
