import { describe, expect, it } from 'vitest';

import { ModelSignalsSchema } from '../contracts';

import { FIXTURES, CAPACITY_METRICS_ID } from './fixtures';
import { MODEL_ID, metadataText, schemaText, summaryText, wideModel, type SyntheticSchema } from './fixtures/synthetic';
import { parseMetadata, type ModelMetadata } from './metadata';
import { parseSchema, type ParsedSchema } from './schema';
import { buildSignals, uniformStorageMode } from './signals';

function schemaOf(input: string | SyntheticSchema): ParsedSchema {
  const result = parseSchema(typeof input === 'string' ? input : schemaText(input));
  if (!result.ok) throw new Error(`expected a schema, got ${result.reason}`);
  return result.schema;
}

const NO_METADATA: ModelMetadata = { storage: null, relationships: null, objects: null, logic: null, summaryOnly: false };
const metrics = schemaOf(FIXTURES.schemaCapacityMetrics);
const ops = schemaOf(FIXTURES.schemaWithInstructions);

describe('buildSignals from the real Capacity Metrics captures', () => {
  const metadata = parseMetadata(FIXTURES.executeMetadata);
  const { signals, unread } = buildSignals(CAPACITY_METRICS_ID, metrics, metadata);

  it('has the exact counts of the metadata queries', () => {
    expect(signals).toEqual({
      artifactId: CAPACITY_METRICS_ID,
      modelName: 'Fabric Capacity Metrics',
      storage: { import: 37, directQuery: 65, dual: 0, directLake: 0 },
      tables: { total: 102, facts: 34, calculatedTables: 0 },
      columns: { total: 1011, calculated: 0 },
      largestTableRows: null,
      largestTableName: null,
      totalRows: null,
      tablesCounted: null,
      modelSizeMb: null,
      relationships: { total: 82, manyToMany: 4, bidirectional: 1 },
      measures: { total: 286 },
      measureLogic: null,
      calculationGroups: 0,
      security: { rls: null, ols: null },
      aiReadiness: { hasCustomInstructions: false, verifiedAnswers: 0 },
      notes: [
        'The outline covers the visible objects the schema lists: 77 of 102 tables, 271 of 286 measures.',
        'The measure expressions cannot be read with the access the app has: measure logic stays unknown.',
      ],
    });
  });

  it('is valid for the contract', () => {
    expect(ModelSignalsSchema.safeParse(signals).success).toBe(true);
  });

  it('reads everything, so nothing is unread and no one storage mode is claimed for a mixed model', () => {
    expect(unread).toEqual([]);
    expect(uniformStorageMode(metadata)).toBeNull();
  });
});

describe('what is never guessed', () => {
  it('leaves row counts, size, measure logic and security unknown when nothing says them', () => {
    const { signals } = buildSignals(MODEL_ID, metrics, parseMetadata(FIXTURES.executeMetadata));
    expect(signals).toMatchObject({
      largestTableRows: null,
      totalRows: null,
      modelSizeMb: null,
      measureLogic: null,
      security: { rls: null, ols: null },
    });
  });

  it('keeps the answers about the author as null when the schema is an overview', () => {
    const schema = schemaOf(schemaText({ tables: [{ name: 'T', columns: ['A'] }], topExtras: { Overview: true } }));
    const { signals } = buildSignals(MODEL_ID, schema, NO_METADATA);
    expect(signals.aiReadiness).toEqual({ hasCustomInstructions: null, verifiedAnswers: null });
    expect(signals.notes).toContain('The schema came back as an overview: table and column lists may be incomplete.');
  });
});

describe('row counts and security that were read', () => {
  const metadata = parseMetadata(FIXTURES.executeMetadata);

  it('become the size signals of the model', () => {
    const rows = { largest: { name: 'Sales', rows: 214_865 }, total: 240_000, counted: 102 };
    const { signals } = buildSignals(MODEL_ID, metrics, metadata, rows, false);
    expect(signals).toMatchObject({
      largestTableRows: 214_865,
      largestTableName: 'Sales',
      totalRows: 240_000,
      tablesCounted: 102,
      security: { rls: false, ols: null },
    });
    expect(signals.notes.join(' ')).not.toMatch(/Rows were counted/);
    expect(ModelSignalsSchema.safeParse(signals).success).toBe(true);
  });

  it('say how many tables they cover when some were left out', () => {
    const rows = { largest: { name: 'Sales', rows: 10 }, total: 12, counted: 37 };
    const { signals } = buildSignals(MODEL_ID, metrics, metadata, rows, true);
    expect(signals.tablesCounted).toBe(37);
    expect(signals.security.rls).toBe(true);
    expect(signals.notes).toContain('Rows were counted for 37 of 102 tables: the others are DirectQuery, hold only measures or did not answer.');
  });
});

describe('the measure logic', () => {
  const metadata = parseMetadata(FIXTURES.executeMetadataDirectLake);
  const counted = {
    iteratorsOverLargeTables: 8,
    distinctCounts: 16,
    nestedCalculate: 1,
    timeIntelligence: 3,
    topNOrRank: 0,
    dynamicSegmentation: 0,
  };

  it('is the counts of the logic query when the expressions are readable, and says where they come from', () => {
    expect(metadata.logic).toMatchObject({ readableMeasures: 293, ...counted });
    const { signals, unread } = buildSignals(MODEL_ID, ops, metadata);
    expect(signals.measureLogic).toEqual(counted);
    expect(signals.notes).toContain('Measure logic was counted from all 293 measure expressions (counts only: no expression text leaves the model).');
    expect(unread).toEqual([]);
    expect(ModelSignalsSchema.safeParse(signals).success).toBe(true);
  });

  it('is unknown, with the reason, when the query found no readable expression: a model the caller does not own', () => {
    const { signals, unread } = buildSignals(MODEL_ID, metrics, parseMetadata(FIXTURES.executeMetadata));
    expect(signals.measureLogic).toBeNull();
    expect(signals.notes).toContain('The measure expressions cannot be read with the access the app has: measure logic stays unknown.');
    expect(unread).toEqual([]);
  });

  it('is unknown, and says the expressions are readable, when the logic query did not answer', () => {
    const { signals } = buildSignals(MODEL_ID, ops, { ...metadata, logic: null });
    expect(signals.measureLogic).toBeNull();
    expect(signals.notes).toContain('293 of 293 measure expressions are readable, but their logic could not be counted: measure logic stays unknown.');
  });

  it('is unknown, with nothing to say about expressions, when no query answered', () => {
    const { signals } = buildSignals(MODEL_ID, ops, NO_METADATA);
    expect(signals.measureLogic).toBeNull();
    expect(signals.notes.join(' ')).not.toContain('measure expressions');
  });

  it('is unknown when too few of the expressions are readable to stand for the model', () => {
    const logic = { ...(metadata.logic as NonNullable<ModelMetadata['logic']>), readableMeasures: 100 };
    const { signals, unread } = buildSignals(MODEL_ID, ops, { ...metadata, logic });
    expect(signals.measureLogic).toBeNull();
    expect(signals.notes).toContain('Only 100 of 293 measure expressions are readable, too few to count their logic: measure logic stays unknown.');
    expect(unread).toEqual([]);
  });

  it('is counted from the expressions that could be read when they are most of them, with the rest on the unread list', () => {
    const logic = { ...(metadata.logic as NonNullable<ModelMetadata['logic']>), readableMeasures: 200 };
    const { signals, unread } = buildSignals(MODEL_ID, ops, { ...metadata, logic });
    expect(signals.measureLogic).toEqual(counted);
    expect(signals.notes).toContain('Measure logic was counted from 200 of 293 measure expressions (counts only: no expression text leaves the model).');
    expect(unread).toEqual([
      { unknown: 'some measure logic', sentence: 'Only 200 of 293 measure expressions could be read, so the logic counts may be low.' },
    ]);
  });

  it('takes half of the measures as enough, and counts the measures of the schema when the object counts are missing', () => {
    const half = parseMetadata(
      metadataText({ objects: { columns: 4, measures: 10, measuresWithExpression: 5 }, logic: { readableMeasures: 5, distinctCounts: 1 } })
    );
    expect(buildSignals(MODEL_ID, ops, half).signals.measureLogic).toMatchObject({ distinctCounts: 1 });
    const schemaOnly = parseMetadata(metadataText({ logic: { readableMeasures: 28, distinctCounts: 2 } }));
    const { signals, unread } = buildSignals(MODEL_ID, ops, schemaOnly);
    expect(signals.measures.total).toBe(28);
    expect(signals.measureLogic).toMatchObject({ distinctCounts: 2 });
    expect(unread.map((fact) => fact.unknown)).not.toContain('some measure logic');
  });

  it('caps a count at 100,000, the most the contract accepts', () => {
    const huge = parseMetadata(metadataText({ logic: { readableMeasures: 28, iteratorsOverLargeTables: 5_000_000 } }));
    const { signals } = buildSignals(MODEL_ID, ops, huge);
    expect(signals.measureLogic?.iteratorsOverLargeTables).toBe(100_000);
    expect(ModelSignalsSchema.safeParse(signals).success).toBe(true);
  });

  it('is not read from a summary-only answer', () => {
    const summary = parseMetadata(summaryText(1, ['readableMeasures', 'iteratorsOverLargeTables']));
    expect(summary.logic).toBeNull();
    expect(buildSignals(MODEL_ID, ops, summary).signals.measureLogic).toBeNull();
  });
});

describe('when the metadata could not be read', () => {
  const { signals, unread } = buildSignals(CAPACITY_METRICS_ID, metrics, NO_METADATA);

  it('puts zero on the storage modes, which the contract wants as numbers, and says so instead of guessing Import', () => {
    expect(signals.storage).toEqual({ import: 0, directQuery: 0, dual: 0, directLake: 0 });
    expect(uniformStorageMode(NO_METADATA)).toBeNull();
    expect(signals.notes).toContain('Storage modes could not be read.');
    expect(unread.map((fact) => fact.unknown)).toEqual(['storage modes', 'many-to-many relationships']);
  });

  it('takes the counts the schema gives, which leave out hidden objects', () => {
    expect(signals.tables).toEqual({ total: 77, facts: 34, calculatedTables: null });
    expect(signals.columns).toEqual({ total: 736, calculated: null });
    expect(signals.measures).toEqual({ total: 271 });
    expect(signals.relationships).toEqual({ total: 64, manyToMany: 0, bidirectional: 1 });
    expect(signals.calculationGroups).toBeNull();
    expect(signals.notes).toContain('Column and measure counts come from the schema, which leaves out hidden objects.');
    expect(signals.notes).toContain('Relationship cardinality could not be read: many-to-many relationships are counted as zero.');
  });

  it('counts inactive and unreadable relationships in the relationship total', () => {
    const schema = schemaOf({
      tables: [{ name: 'A', columns: ['K'] }, { name: 'B', columns: ['K'] }],
      relationships: [{ many: ['A', 'K'], one: ['B', 'K'] }],
      inactiveRelationships: 2,
    });
    expect(buildSignals(MODEL_ID, schema, NO_METADATA).signals.relationships.total).toBe(3);
    const withJunk = schemaOf(
      JSON.stringify({ schema: { Tables: [{ Name: 'A', Columns: [] }], ActiveRelationships: [{ PK: 'x' }, { PK: 'y' }] } })
    );
    const { signals } = buildSignals(MODEL_ID, withJunk, NO_METADATA);
    expect(signals.relationships.total).toBe(2);
    expect(signals.notes).toContain('2 relationships in the schema could not be read.');
  });

  it('is valid for the contract', () => {
    expect(ModelSignalsSchema.safeParse(signals).success).toBe(true);
  });
});

describe('when only some of the metadata could be read', () => {
  it('knows the storage modes but not the cardinality', () => {
    const metadata = parseMetadata(metadataText({ storage: { tables: 5, import: 5 }, objects: { columns: 9, measures: 4 } }));
    const { signals, unread } = buildSignals(MODEL_ID, metrics, metadata);
    expect(unread.map((fact) => fact.unknown)).toEqual(['many-to-many relationships']);
    expect(signals.storage).toEqual({ import: 5, directQuery: 0, dual: 0, directLake: 0 });
    expect(signals.tables.total).toBe(5);
    expect(signals.columns.total).toBe(9);
    expect(uniformStorageMode(metadata)).toBe('Import');
  });

  it('knows the cardinality but not the storage modes', () => {
    const metadata = parseMetadata(metadataText({ relationships: { relationships: 10, manyToMany: 2, bidirectional: 3 } }));
    const { signals, unread } = buildSignals(MODEL_ID, metrics, metadata);
    expect(unread.map((fact) => fact.unknown)).toEqual(['storage modes']);
    expect(signals.relationships).toEqual({ total: 10, manyToMany: 2, bidirectional: 3 });
    expect(signals.tables.calculatedTables).toBeNull();
  });
});

describe('the one storage mode of a model', () => {
  const modeOf = (storage: Parameters<typeof metadataText>[0]['storage']) => uniformStorageMode(parseMetadata(metadataText({ storage })));

  it('is named when every table has it', () => {
    expect(modeOf({ tables: 4, import: 4 })).toBe('Import');
    expect(modeOf({ tables: 4, directQuery: 4 })).toBe('DirectQuery');
    expect(modeOf({ tables: 4, dual: 4 })).toBe('Dual');
    expect(modeOf({ tables: 4, directLake: 4 })).toBe('Direct Lake');
  });

  it('is not named for a mixed model, or a model without tables', () => {
    expect(modeOf({ tables: 4, import: 3, directQuery: 1 })).toBeNull();
    expect(modeOf({ tables: 0 })).toBeNull();
  });
});

describe('notes and counts stay within the contract', () => {
  it('keeps at most 8 notes of at most 240 characters', () => {
    const schema = schemaOf({
      tables: [{ name: 'A'.repeat(100), columns: ['K'] }],
      topExtras: { Overview: true },
    });
    const { signals } = buildSignals(MODEL_ID, schema, { ...NO_METADATA, summaryOnly: true });
    expect(signals.notes.length).toBeGreaterThan(3);
    expect(signals.notes.length).toBeLessThanOrEqual(8);
    for (const note of signals.notes) expect(note.length).toBeLessThanOrEqual(240);
    expect(ModelSignalsSchema.safeParse(signals).success).toBe(true);
  });

  it('says first when the answer was a summary: a summary-only caller reads no counts', () => {
    const { signals } = buildSignals(MODEL_ID, metrics, { ...NO_METADATA, summaryOnly: true });
    expect(signals.notes[0]).toBe('The metadata queries came back as row counts only (the Fabric IQ caller was summary-only), so no counts could be read.');
  });

  it('caps a count at 100,000, the most the contract accepts', () => {
    const metadata = parseMetadata(metadataText({ storage: { tables: 5_000_000, import: 5_000_000 }, objects: { columns: 900_000, measures: 1 } }));
    const { signals } = buildSignals(MODEL_ID, metrics, metadata);
    expect(signals.tables.total).toBe(100_000);
    expect(signals.storage.import).toBe(100_000);
    expect(signals.columns.total).toBe(100_000);
    expect(ModelSignalsSchema.safeParse(signals).success).toBe(true);
  });

  it('names a model that has no name, and clips nothing else', () => {
    const schema = schemaOf('{"schema":{"Tables":[{"Name":"T","Columns":[]}]}}');
    const { signals } = buildSignals(MODEL_ID, schema, NO_METADATA);
    expect(signals.modelName).toBe('Semantic model');
    expect(ModelSignalsSchema.safeParse(signals).success).toBe(true);
  });

  it('counts the large fact tables of a wide model', () => {
    const { signals } = buildSignals(MODEL_ID, schemaOf(wideModel(5, 10, 3)), NO_METADATA);
    expect(signals.tables.facts).toBe(5);
  });
});
