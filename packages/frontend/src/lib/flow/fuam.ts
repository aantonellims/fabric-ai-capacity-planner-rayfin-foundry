/**
 * FUAM is refreshed by its own pipelines, so what the app reads from it is only as recent as their last run. The
 * app cannot start them (its functions run as the app owner, and nobody who opens the app should be able to start a
 * job as the owner), so it links to the pipeline in the Fabric portal, where the person who presses Run does it as
 * themselves.
 *
 * Where the pipeline is comes from the build: `VITE_FUAM_WORKSPACE_ID` and `VITE_FUAM_REFRESH_PIPELINE_ID` (the
 * workspace of FUAM and its `Load_Capacity_Metrics_E2E` pipeline, which loads the 30-second readings and the totals
 * per item and day this app reads). Without them there is no link, and the explanations only say what to run.
 */

/** The FUAM pipeline that loads the capacity readings. */
export const FUAM_PIPELINE = 'Load_Capacity_Metrics_E2E';

const PORTAL = 'https://app.fabric.microsoft.com';
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface FuamRefreshEnv {
  portalUrl?: string;
  workspaceId?: string;
  pipelineId?: string;
}

export interface FuamRefreshLink {
  label: string;
  href: string;
}

/** The link that opens the refresh in the Fabric portal, or null when the build does not say where FUAM is. */
export function fuamRefreshLink(env: FuamRefreshEnv = defaultEnv()): FuamRefreshLink | null {
  const workspace = env.workspaceId?.trim() ?? '';
  if (!GUID.test(workspace)) return null;
  const portal = (env.portalUrl?.trim() || PORTAL).replace(/\/+$/, '');
  if (!/^https:\/\//i.test(portal)) return null;
  const pipeline = env.pipelineId?.trim() ?? '';
  if (GUID.test(pipeline)) {
    return { label: `Refresh FUAM: open ${FUAM_PIPELINE} and press Run`, href: `${portal}/groups/${workspace}/pipelines/${pipeline}` };
  }
  return { label: `Refresh FUAM: open its workspace and run ${FUAM_PIPELINE}`, href: `${portal}/groups/${workspace}/list` };
}

function defaultEnv(): FuamRefreshEnv {
  return {
    portalUrl: import.meta.env.VITE_FABRIC_PORTAL_URL,
    workspaceId: import.meta.env.VITE_FUAM_WORKSPACE_ID,
    pipelineId: import.meta.env.VITE_FUAM_REFRESH_PIPELINE_ID,
  };
}

/** How recent FUAM's newest reading of a capacity is, for what the screen says about it. */
export type FuamState = 'fresh' | 'recent' | 'stale';

/** Up to date within 6 hours (as the chip has always said), stale beyond the 48 hours after which the window ends at the newest reading. */
export function fuamState(input: { ageHours: number | null; stale: boolean }): FuamState {
  if (input.stale) return 'stale';
  return input.ageHours !== null && input.ageHours <= 6 ? 'fresh' : 'recent';
}
