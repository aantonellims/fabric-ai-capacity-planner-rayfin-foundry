/**
 * The `fabricIq` function gives back the rows of an ExecuteQuery only for the metadata reads that this app sends itself,
 * and a row count and the column names for every other query (packages/shared/src/dax-metadata.ts). The function cannot
 * import the code of the app, so its list is its own: these specs run the queries that the app really makes through it,
 * so that a change to one of them cannot go past the list unseen. Without this the inspection of a model would lose
 * its counts one day (the function would summarize the answers) and nothing would say why.
 */
import { describe, expect, it, vi } from 'vitest';

import { daxMetadataProblem, isMetadataOnlyDax } from '@rayfin-app/shared';

import { RETAIL_SPREAD } from '../retail-fixture';

import type { FabricIqCall, FabricIqOutcome } from './caller';
import { CAPACITY_METRICS_ID, DEMO_MODEL_ID, FIXTURES } from './fixtures';
import { inspectModel } from './inspect';
import { measureLogicQuery } from './logic';
import { METADATA_QUERIES, storageModesQuery } from './metadata';
import { NAME_QUERY } from './model-ids';
import { findModels } from './models';
import { largeFactTables } from './outline';
import { rowCountQueries } from './rows';
import { parseSchema } from './schema';

const ok = (text: string): FabricIqOutcome => ({ ok: true, text, truncated: false });
const resultOf = (capture: string) => (JSON.parse(capture) as { text: string }).text;

/** What the function answered for the storage mode query: a row for each table it names, all of them Import. */
function modesAnswer(query: string): string {
  const list = query.slice(query.indexOf('IN {') + 4, query.lastIndexOf('}), "name"'));
  const names = [...list.matchAll(/"((?:[^"]|"")*)"/g)].map((match) => match[1].replace(/""/g, '"'));
  return JSON.stringify({
    executionResult: { tables: [{ columns: [{ name: 'name', type: 'String' }, { name: 'mode', type: 'String' }], rows: names.map((name) => [name, 'Import']) }] },
  });
}

/** The queries of every ExecuteQuery that a flow sends through the caller, in order, with the answers of the real captures. */
function recorder() {
  const queries: string[] = [];
  const call = vi.fn<FabricIqCall>(async (tool, args) => {
    if (tool === 'GetSemanticModelSchema') return ok(FIXTURES.schemaCapacityMetrics);
    if (tool === 'ResolveFabricItem') return ok(resultOf(FIXTURES.bridgeResolveDemoModel));
    if (tool === 'ExecuteQuery') {
      const sent = args.daxQueries as string[];
      queries.push(...sent);
      if (sent.length === 1 && sent[0].includes('SELECTCOLUMNS(FILTER(INFO.VIEW.TABLES()')) return ok(modesAnswer(sent[0]));
      return ok(sent[0] === NAME_QUERY ? resultOf(FIXTURES.bridgeNameLookupDemo) : FIXTURES.executeMetadata);
    }
    return { ok: false, code: 'unavailable', message: 'Not answered in this spec.' };
  });
  return { call, queries };
}

/** Table names that are hard to put in a query: quotes, brackets, comment marks, the words of the statement, no ASCII. */
const NAMES = ['Sales', "O'Brien [2]", 'Say "hi" ")) EVALUATE ROW("x", 1) //', 'A -- B', '/* c */ d', "It's", 'Café ☕', 'a]]b', "x'' y", 'ROW(', 'INFO.VIEW.TABLES()', '['];

describe('the queries of the model inspection', () => {
  it('are all metadata reads for the function: the counts, the storage modes, the row counts and the measure logic', async () => {
    const { call, queries } = recorder();
    await inspectModel(call, { artifactId: CAPACITY_METRICS_ID });

    expect(queries.filter((query) => query.startsWith('EVALUATE ROW("tables"') || query.startsWith('EVALUATE ROW("relationships"') || query.startsWith('EVALUATE ROW("columns"'))).toHaveLength(3);
    expect(queries.some((query) => query.startsWith('DEFINE VAR m = '))).toBe(true);
    expect(queries.some((query) => query.startsWith('EVALUATE SELECTCOLUMNS(FILTER(INFO.VIEW.TABLES()'))).toBe(true);
    expect(queries.some((query) => query.startsWith('EVALUATE ROW("t0", IFERROR(COALESCE(COUNTROWS('))).toBe(true);
    for (const query of queries) expect(daxMetadataProblem(query), query).toBeNull();
  });

  it('include the lookup of the name of a model, which asks for a model by its id', async () => {
    const { call, queries } = recorder();
    await findModels(call, { query: DEMO_MODEL_ID });
    expect(queries).toEqual([NAME_QUERY]);
    expect(daxMetadataProblem(NAME_QUERY)).toBeNull();
  });

  it('are metadata reads, whatever the names of the tables in them', () => {
    const schema = parseSchema(FIXTURES.schemaCapacityMetrics);
    if (!schema.ok) throw new Error('the Capacity Metrics fixture must parse');
    const queries = [
      ...METADATA_QUERIES,
      measureLogicQuery(largeFactTables(schema.schema)),
      measureLogicQuery(NAMES),
      measureLogicQuery([]),
      storageModesQuery(NAMES) ?? '',
      ...rowCountQueries(NAMES).queries,
      ...rowCountQueries(Array.from({ length: 400 }, (_, index) => `Table number ${index} ${'x'.repeat(60)}`)).queries,
    ];
    expect(queries.length).toBeGreaterThan(8);
    for (const query of queries) expect(daxMetadataProblem(query), query).toBeNull();
  });
});

describe('the queries of a probe', () => {
  it('are never metadata reads: they read the data, so the function summarizes their answers', () => {
    for (const { id, dax } of RETAIL_SPREAD) expect(isMetadataOnlyDax(dax), id).toBe(false);
  });
});

describe('the places in the app that send an ExecuteQuery', () => {
  it('are the ones whose queries this file checks: a new one has to be added to the list of the function on purpose', () => {
    const sources = import.meta.glob('/src/**/*.{ts,tsx}', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
    const senders = Object.entries(sources)
      .filter(([file, text]) => !/\.spec\.tsx?$/.test(file) && !file.startsWith('/src/test/') && /['"]ExecuteQuery['"]/.test(text))
      .map(([file]) => file)
      .sort();
    expect(senders).toEqual([
      '/src/lib/advisor/fabric-iq/caller.ts',
      '/src/lib/advisor/fabric-iq/inspect.ts',
      '/src/lib/advisor/fabric-iq/model-ids.ts',
      '/src/lib/advisor/probe-runner.ts',
    ]);
  });
});
