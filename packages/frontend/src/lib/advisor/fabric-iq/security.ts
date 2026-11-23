/**
 * Row-level security of a model: whether it defines roles.
 *
 * No DAX function shows roles to anyone but a model admin (INFO.ROLES and the table permission views are refused,
 * the owner of the workspace included), so the bridge asks Power BI instead: its dataset record says whether row-level
 * security roles are defined (`isEffectiveIdentityRolesRequired`). The bridge returns that flag and nothing else of the
 * record. The app does not know which roles exist, which tables they filter, or who is in them.
 */
import { safeMessage, runTool, type FabricIqCall } from './caller';
import { isRecord, pick, tryParseJson } from './json';

export interface SecurityReading {
  /** True when the model defines row-level security roles, false when it defines none, null when Power BI did not say. */
  rls: boolean | null;
  /** Why `rls` is null, in one sentence. Null when it is known or the request was cancelled. */
  reason: string | null;
  aborted: boolean;
}

const unknown = (reason: string): SecurityReading => ({ rls: null, reason, aborted: false });

export async function readSecurity(
  call: FabricIqCall,
  artifactId: string,
  workspaceId: string | null,
  signal?: AbortSignal
): Promise<SecurityReading> {
  if (workspaceId === null) return unknown('The model’s portal link did not name its workspace, so Power BI could not be asked.');

  const outcome = await runTool(call, 'DatasetProperties', { artifactId, workspaceId }, signal);
  if (!outcome.ok) {
    if (outcome.code === 'aborted') return { rls: null, reason: null, aborted: true };
    return unknown(`Power BI did not give the app the model’s settings: ${safeMessage(outcome.message, 120) || outcome.code}`);
  }

  const parsed = tryParseJson(outcome.text);
  const flag = parsed.ok && isRecord(parsed.value) ? pick(parsed.value, 'isEffectiveIdentityRolesRequired') : undefined;
  if (typeof flag !== 'boolean') return unknown('Power BI did not say whether the model defines roles.');
  return { rls: flag, reason: null, aborted: false };
}
