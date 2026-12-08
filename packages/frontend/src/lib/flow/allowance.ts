/**
 * Which semantic models the app may read, as its `allowedModels` function says (it reads the `ALLOWED_MODEL_IDS` secret
 * of the deployment). Step 1 lists only those models; the functions refuse every other one whatever this page shows, so
 * this is what the admin is told, not what keeps a model unread.
 *
 * - `list`: the models whose ids are named;
 * - `all`: every model the app owner can read, which the deployment says on purpose;
 * - `not-configured`: the deployment never said, so the app reads none.
 */
import type { BaselineFailure } from '@/lib/advisor/baseline';
import type { AppClient } from '@/lib/rayfin-client';

export type ModelAllowance = { mode: 'all' } | { mode: 'list'; ids: ReadonlySet<string> } | { mode: 'not-configured' };

export const EVERY_MODEL: ModelAllowance = { mode: 'all' };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** What the function answered as an allowance, or null when it is not an answer the app knows how to read. */
export function allowanceOf(answer: unknown): ModelAllowance | null {
  if (!isRecord(answer)) return null;
  if (answer.mode === 'all') return EVERY_MODEL;
  if (answer.mode === 'not-configured') return { mode: 'not-configured' };
  if (answer.mode === 'list' && Array.isArray(answer.ids)) {
    const ids = answer.ids.flatMap((id: unknown) => (typeof id === 'string' && id.trim() !== '' ? [id.trim().toLowerCase()] : []));
    return { mode: 'list', ids: new Set(ids) };
  }
  return null;
}

/** Whether the app may read the model. */
export function isAllowed(allowance: ModelAllowance, modelId: string): boolean {
  return allowance.mode === 'all' || (allowance.mode === 'list' && allowance.ids.has(modelId.trim().toLowerCase()));
}

/** The catalog with only the models the app may read (the capacities, which hold no model, stay as they are). */
export function restrictToAllowed<C extends { models: { id: string }[]; allowance: ModelAllowance }>(catalog: C): C {
  const { allowance } = catalog;
  if (allowance.mode === 'all') return catalog;
  return { ...catalog, models: catalog.models.filter((model) => isAllowed(allowance, model.id)) };
}

const TIMEOUT_MS = 30_000;

const UNREADABLE: BaselineFailure = {
  ok: false,
  code: 'unavailable',
  message: 'The app could not read which semantic models it may use.',
  remedy: 'Check the connection and try again. If it keeps failing, ask the person who deployed the app.',
};

let loading: Promise<AppClient> | null = null;
// Loaded on the first call, so rendering the app never touches the Rayfin client; a load that failed is tried again.
const client = (): Promise<AppClient> =>
  (loading ??= import('@/lib/rayfin-client')
    .then((module) => module.getRayfinClient())
    .catch((error: unknown) => {
      loading = null;
      throw error;
    }));

const invokeFunction = async (timeoutMs: number): Promise<unknown> => (await client()).functions.allowedModels.invoke(undefined, { timeoutMs });

/** Asks the app which models it may read. Never throws: what cannot be read is a failure to show, with no detail of the error. */
export async function readAllowance(invoke: (timeoutMs: number) => Promise<unknown> = invokeFunction): Promise<{ ok: true; allowance: ModelAllowance } | BaselineFailure> {
  try {
    const allowance = allowanceOf(await invoke(TIMEOUT_MS));
    return allowance === null ? UNREADABLE : { ok: true, allowance };
  } catch {
    return UNREADABLE;
  }
}
