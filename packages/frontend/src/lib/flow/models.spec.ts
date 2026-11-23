import { describe, expect, it } from 'vitest';

import { BaselineQueryError, CREDENTIAL_REMEDY, type DaxTable } from '@/lib/advisor/baseline';

import { listModels, modelsQuery, parseModels } from './models';

const table = (rows: Record<string, unknown>[]): DaxTable => ({ columns: Object.keys(rows[0] ?? {}), rows });

const row = (over: Record<string, unknown> = {}) => ({
  '[itemId]': 'FAB1C019-0000-4000-8000-000000000019',
  '[itemName]': 'Contoso Retail (AI CU demo)',
  '[workspaceId]': 'FAB1C007-0000-4000-8000-000000000007',
  '[workspaceName]': 'AI CU Planner',
  '[capacityId]': 'FAB1C015-0000-4000-8000-000000000015',
  '[timestamp]': '2026-11-14T10:00:00',
  ...over,
});

describe('modelsQuery', () => {
  it('lists the semantic models of the Capacity Metrics item table with their workspace and capacity', () => {
    const dax = modelsQuery('capacity-metrics');
    expect(dax).toContain('Items[Item kind] IN { "Dataset", "SemanticModel" }');
    for (const column of ['Item Id', 'Item name', 'Workspace Id', 'Workspace name', 'Capacity Id', 'Timestamp']) {
      expect(dax).toContain(`Items[${column}]`);
    }
    expect(dax).not.toContain('MPARAMETER');
  });

  it('lists the semantic models of FUAM that were not deleted, with the name of their workspace and their capacity', () => {
    const dax = modelsQuery('fuam');
    expect(dax).toContain('active_items[type] = "SemanticModel"');
    expect(dax).toContain('NOT(active_items[fuam_deleted] = TRUE())');
    expect(dax).toContain('LOOKUPVALUE(workspaces[WorkspaceName], workspaces[WorkspaceId], active_items[workspaceId])');
    for (const alias of ['itemId', 'itemName', 'workspaceId', 'workspaceName', 'capacityId', 'timestamp']) {
      expect(dax).toContain(`"${alias}"`);
    }
    expect(dax).not.toContain('Items[');
  });
});

describe('parseModels', () => {
  it('turns rows into models with ids in lower case, sorted by name', () => {
    const models = parseModels(
      table([
        row({ '[itemId]': 'B0000000-0000-0000-0000-000000000002', '[itemName]': 'sales' }),
        row({ '[itemId]': 'A0000000-0000-0000-0000-000000000001', '[itemName]': 'Finance' }),
        row({ '[itemId]': 'C0000000-0000-0000-0000-000000000003', '[itemName]': 'accounts' }),
      ])
    );
    expect(models.map((m) => m.name)).toEqual(['accounts', 'Finance', 'sales']);
    expect(models[1]).toEqual({
      id: 'a0000000-0000-0000-0000-000000000001',
      name: 'Finance',
      workspaceId: 'fab1c007-0000-4000-8000-000000000007',
      workspaceName: 'AI CU Planner',
      capacityId: 'fab1c015-0000-4000-8000-000000000015',
    });
  });

  it('reads keys with or without brackets', () => {
    const [model] = parseModels(table([{ itemId: 'ABC', itemName: 'Model', capacityId: 'CAP', workspaceName: 'WS' }]));
    expect(model).toMatchObject({ id: 'abc', name: 'Model', capacityId: 'cap', workspaceName: 'WS' });
  });

  it('keeps the newest row of a model that appears twice, such as one that moved capacity', () => {
    const models = parseModels(
      table([
        row({ '[capacityId]': 'OLD', '[timestamp]': '2026-11-01T00:00:00' }),
        row({ '[capacityId]': 'NEW', '[timestamp]': '2026-11-10T00:00:00' }),
        row({ '[capacityId]': 'OLDER', '[timestamp]': '2026-10-01T00:00:00' }),
      ])
    );
    expect(models).toHaveLength(1);
    expect(models[0].capacityId).toBe('new');
  });

  it('drops rows without an id or a capacity, and names what has no name', () => {
    const models = parseModels(
      table([
        row({ '[itemId]': '' }),
        row({ '[itemId]': 'x', '[capacityId]': null }),
        row({ '[itemId]': 'y', '[itemName]': null, '[workspaceName]': '' }),
      ])
    );
    expect(models).toEqual([
      { id: 'y', name: 'y', workspaceId: 'fab1c007-0000-4000-8000-000000000007', workspaceName: 'Unknown workspace', capacityId: 'fab1c015-0000-4000-8000-000000000015' },
    ]);
  });

  it('is empty for an empty answer', () => {
    expect(parseModels({ columns: [], rows: [] })).toEqual([]);
  });
});

describe('listModels', () => {
  it('returns the models the model answers with', async () => {
    const result = await listModels(async () => table([row()]), undefined, 'fuam');
    expect(result.ok).toBe(true);
    expect(result.ok && result.models).toHaveLength(1);
  });

  it('asks the source it was given', async () => {
    const asked: string[] = [];
    const execute = async (query: string) => {
      asked.push(query);
      return table([row()]);
    };
    await listModels(execute, undefined, 'fuam');
    await listModels(execute, undefined, 'capacity-metrics');
    expect(asked[0]).toBe(modelsQuery('fuam'));
    expect(asked[1]).toBe(modelsQuery('capacity-metrics'));
  });

  it('explains why the list could not be read, with what to do about it', async () => {
    const result = await listModels(
      async () => {
        throw new BaselineQueryError({ kind: 'unavailable', message: 'The sign-in has expired.', remedy: CREDENTIAL_REMEDY });
      },
      undefined,
      'fuam'
    );
    expect(result).toEqual({ ok: false, code: 'unavailable', message: 'The sign-in has expired.', remedy: CREDENTIAL_REMEDY });
  });

  it('passes the abort signal on', async () => {
    const controller = new AbortController();
    let seen: AbortSignal | undefined;
    await listModels(
      async (_query, signal) => {
        seen = signal;
        return table([row()]);
      },
      controller.signal,
      'fuam'
    );
    expect(seen).toBe(controller.signal);
  });
});
