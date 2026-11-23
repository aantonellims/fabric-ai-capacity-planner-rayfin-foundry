/**
 * The semantic models an admin can choose from, read from the item list of the source.
 *
 * - FUAM: `active_items` (type `SemanticModel`) carries the model's workspace and the capacity it runs on, and the
 *   workspace's name is looked up in `workspaces`. Read live on 2026-11-16: 111 semantic models, each with its capacity.
 * - Capacity Metrics app (not supported by Microsoft): `Items` is an Import table with one row per item, its workspace
 *   and the capacity it runs on, so the list loads even when the model's live (DirectQuery) tables cannot be read.
 *   Run against the live model on 2026-11-14: 104 semantic models (`Item kind` = `Dataset`) on two capacities.
 *
 * Either way the capacity of a model comes with the list. A model that has never been used is missing, as are items
 * the source has not seen yet.
 */
import {
  classifyError,
  fieldsOf,
  toTimeMs,
  type BaselineFailure,
  type BaselineSourceId,
  type DaxExecutor,
  type DaxTable,
} from '@/lib/advisor/baseline';

export interface ModelChoice {
  /** The artifact id, in lower case. */
  id: string;
  name: string;
  workspaceId: string;
  workspaceName: string;
  /** The capacity the model runs on, in lower case. */
  capacityId: string;
}

/** One row per semantic model; the same model can appear again after it moved, with a newer timestamp. */
export function modelsQuery(source: BaselineSourceId): string {
  if (source === 'fuam') {
    return [
      'EVALUATE',
      'SELECTCOLUMNS(',
      '  FILTER(active_items, active_items[type] = "SemanticModel" && NOT(active_items[fuam_deleted] = TRUE())),',
      '  "itemId", active_items[id],',
      '  "itemName", active_items[name],',
      '  "workspaceId", active_items[workspaceId],',
      '  "workspaceName", LOOKUPVALUE(workspaces[WorkspaceName], workspaces[WorkspaceId], active_items[workspaceId]),',
      '  "capacityId", active_items[capacityId],',
      '  "timestamp", active_items[fuam_modified_at]',
      ')',
    ].join('\n');
  }
  return [
    'EVALUATE',
    'SELECTCOLUMNS(',
    '  FILTER(Items, Items[Item kind] IN { "Dataset", "SemanticModel" }),',
    '  "itemId", Items[Item Id],',
    '  "itemName", Items[Item name],',
    '  "workspaceId", Items[Workspace Id],',
    '  "workspaceName", Items[Workspace name],',
    '  "capacityId", Items[Capacity Id],',
    '  "timestamp", Items[Timestamp]',
    ')',
  ].join('\n');
}

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/** The models of a `modelsQuery` answer: one per id (the newest row wins), sorted by name. Rows without an id or a capacity are dropped. */
export function parseModels(table: DaxTable): ModelChoice[] {
  const newest = new Map<string, { at: number; model: ModelChoice }>();
  for (const row of table.rows) {
    const fields = fieldsOf(row);
    const id = text(fields.get('itemid')).toLowerCase();
    const capacityId = text(fields.get('capacityid')).toLowerCase();
    if (id === '' || capacityId === '') continue;
    const at = toTimeMs(fields.get('timestamp')) ?? 0;
    const known = newest.get(id);
    if (known && known.at > at) continue;
    newest.set(id, {
      at,
      model: {
        id,
        name: text(fields.get('itemname')) || id,
        workspaceId: text(fields.get('workspaceid')).toLowerCase(),
        workspaceName: text(fields.get('workspacename')) || 'Unknown workspace',
        capacityId,
      },
    });
  }
  return [...newest.values()]
    .map((entry) => entry.model)
    .sort(
      (a, b) =>
        a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }) ||
        a.workspaceName.localeCompare(b.workspaceName, 'en', { sensitivity: 'base' })
    );
}

export async function listModels(
  execute: DaxExecutor,
  signal: AbortSignal | undefined,
  source: BaselineSourceId
): Promise<{ ok: true; models: ModelChoice[] } | BaselineFailure> {
  try {
    return { ok: true, models: parseModels(await execute(modelsQuery(source), signal)) };
  } catch (error) {
    return classifyError(error, source);
  }
}
