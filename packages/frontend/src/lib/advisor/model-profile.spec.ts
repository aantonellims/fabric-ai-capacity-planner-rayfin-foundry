import { describe, expect, it } from 'vitest';

import { createUniform } from '@/lib/planner/rng';

import { ModelProfileSchema, ModelSignalsSchema, type ModelSignals } from './contracts';
import { profileFromSignals, scoreSignals, UNKNOWN_LOGIC, UNKNOWN_RLS, UNKNOWN_SIZES } from './model-profile';

const zeroLogic = {
  iteratorsOverLargeTables: 0,
  distinctCounts: 0,
  nestedCalculate: 0,
  timeIntelligence: 0,
  topNOrRank: 0,
  dynamicSegmentation: 0,
};

/** A small Import model where everything is known and nothing adds a point. */
const quiet = {
  artifactId: '11111111-2222-3333-4444-555555555555',
  modelName: 'Sales',
  storage: { import: 10, directQuery: 0, dual: 0, directLake: 0 },
  tables: { total: 10, facts: 2, calculatedTables: 0 },
  columns: { total: 100, calculated: 0 },
  largestTableRows: 500_000,
  totalRows: 800_000,
  modelSizeMb: 20,
  relationships: { total: 9, manyToMany: 0, bidirectional: 0 },
  measures: { total: 20 },
  measureLogic: zeroLogic,
  calculationGroups: 0,
  security: { rls: false, ols: false },
  aiReadiness: { hasCustomInstructions: true, verifiedAnswers: 3 },
  notes: [],
} satisfies ModelSignals;

type Sections = 'storage' | 'tables' | 'columns' | 'relationships' | 'measures' | 'security' | 'aiReadiness';
type Patch = { [K in Sections]?: Partial<ModelSignals[K]> } & Partial<Omit<ModelSignals, Sections>>;

/** Builds signals from the quiet model and checks them against the contract. */
function make(patch: Patch = {}): ModelSignals {
  return ModelSignalsSchema.parse({
    ...quiet,
    ...patch,
    storage: { ...quiet.storage, ...patch.storage },
    tables: { ...quiet.tables, ...patch.tables },
    columns: { ...quiet.columns, ...patch.columns },
    relationships: { ...quiet.relationships, ...patch.relationships },
    measures: { ...quiet.measures, ...patch.measures },
    security: { ...quiet.security, ...patch.security },
    aiReadiness: { ...quiet.aiReadiness, ...patch.aiReadiness },
  });
}

const logic = (patch: Partial<typeof zeroLogic>) => ({ ...zeroLogic, ...patch });

/** Profile of the signals, checked against the contract. */
function profile(patch: Patch = {}) {
  return ModelProfileSchema.parse(profileFromSignals(make(patch)));
}

const partPoints = (patch: Patch, key: string) => scoreSignals(make(patch)).parts.find((p) => p.key === key)?.points;

describe('quiet model', () => {
  it('scores zero, is fully confident and sets no cost', () => {
    const result = profile();
    expect(result.complexityScore).toBe(0);
    expect(result).not.toHaveProperty('suggestedPreset');
    expect(result.confidence).toBe('high');
    expect(result.unknowns).toEqual([]);
    expect(result.whyUnknown).toEqual({});
    expect(result.riskFlags).toEqual([]);
    expect(result.evidenceLevel).toBe('L1');
    expect(result.version).toBe(1);
    expect(result.rationale).toHaveLength(2);
  });

  it('says what was read, in plain sentences', () => {
    expect(profile().facts).toEqual([
      '10 tables, 100 columns, 20 measures, 9 relationships.',
      'Every table is in Import mode.',
      'The largest table has 500,000 rows, 800,000 rows in all.',
      'The model takes about 20 MB in memory.',
      'Measure expressions were read: no costly pattern found.',
      'Power BI reports no row-level security for this model.',
      'Custom AI instructions are defined, with 3 verified answers.',
    ]);
  });

  it('echoes the identity and the signals', () => {
    const signals = make({ workspaceName: 'Finance' });
    const result = profileFromSignals(signals);
    expect(result.artifactId).toBe(quiet.artifactId);
    expect(result.modelName).toBe('Sales');
    expect(result.signals).toBe(signals);
  });
});

describe('facts', () => {
  const facts = (patch: Patch) => profile(patch).facts.join(' ');

  it('names the storage modes of a mixed model', () => {
    expect(facts({ storage: { import: 4, directQuery: 3, dual: 2, directLake: 1 }, tables: { total: 10 } })).toContain(
      'Storage modes: 3 DirectQuery, 1 Direct Lake, 2 Dual, 4 Import.'
    );
  });

  it('says how many tables the row counts cover, when not all of them', () => {
    expect(facts({ largestTableRows: 40_000_000, totalRows: 90_000_000, tablesCounted: 7, largestTableName: 'Sales' })).toContain(
      'The largest of the 7 counted tables (Sales) has about 40M rows, about 90M rows in all.'
    );
    expect(facts({ largestTableRows: 214_865, totalRows: 214_865, tablesCounted: 10, largestTableName: 'Sales' })).toContain(
      'The largest table (Sales) has 214,865 rows.'
    );
  });

  it('leaves out what was not read', () => {
    const text = facts({ largestTableRows: null, modelSizeMb: null, measureLogic: null, security: { rls: null, ols: null }, aiReadiness: { hasCustomInstructions: null, verifiedAnswers: null } });
    expect(text).not.toMatch(/largest table|in memory|expressions|security|AI instructions/);
  });

  it('reports the measure patterns that were found, the three most frequent at most', () => {
    expect(facts({ measureLogic: logic({ iteratorsOverLargeTables: 3, distinctCounts: 2 }) })).toContain(
      'Measure expressions were read: 3 iterators over large tables and 2 distinct counts.'
    );
  });

  it('says whether security is defined', () => {
    expect(facts({ security: { rls: true, ols: false } })).toContain('Row-level security is defined.');
    expect(facts({ security: { rls: true, ols: true } })).toContain('Row-level and object-level security are defined.');
  });

  it('says there are no custom instructions when it is known', () => {
    expect(facts({ aiReadiness: { hasCustomInstructions: false, verifiedAnswers: 0 } })).toContain('No custom AI instructions are defined.');
  });
});

describe('storage part (cap 30)', () => {
  const storage = (imp: number, dq: number, dual = 0, dl = 0): Patch => ({
    storage: { import: imp, directQuery: dq, dual, directLake: dl },
    tables: { total: imp + dq + dual + dl },
  });

  it.each([
    ['one DirectQuery table of 10', storage(9, 1), 12],
    ['4 of 10 tables on DirectQuery stays under half', storage(6, 4), 12],
    ['5 of 10 tables on DirectQuery reaches half', storage(5, 5), 20],
    ['all tables on DirectQuery', storage(0, 10), 20],
    ['one Direct Lake table', storage(9, 0, 0, 1), 4],
    ['one Dual table', storage(9, 0, 1), 2],
    ['Direct Lake and Dual together', storage(8, 0, 1, 1), 6],
    ['every storage penalty at once', storage(1, 5, 2, 2), 26],
  ] as const)('%s', (_name, patch, points) => {
    expect(partPoints(patch, 'storage')).toBe(points);
    expect(profile(patch).complexityScore).toBe(points);
  });

  it('measures the DirectQuery share against the larger of total and the storage counts', () => {
    const patch: Patch = { storage: { import: 0, directQuery: 3 }, tables: { total: 10 } };
    expect(partPoints(patch, 'storage')).toBe(12);
    const inconsistent: Patch = { storage: { import: 0, directQuery: 3 }, tables: { total: 0 } };
    expect(partPoints(inconsistent, 'storage')).toBe(20);
  });
});

describe('size part (cap 20)', () => {
  it.each([
    [0, 0],
    [999_999, 0],
    [1_000_000, 4],
    [9_999_999, 4],
    [10_000_000, 9],
    [99_999_999, 9],
    [100_000_000, 14],
    [999_999_999, 14],
    [1_000_000_000, 20],
    [5_000_000_000, 20],
  ])('largest table of %i rows adds %i points', (rows, points) => {
    expect(partPoints({ largestTableRows: rows }, 'size')).toBe(points);
  });

  it.each([
    [0, 0],
    [99, 0],
    [100, 4],
    [999, 4],
    [1_000, 9],
    [9_999, 9],
    [10_000, 14],
    [49_999, 14],
    [50_000, 20],
  ])('model of %i MB adds %i points when no row count is known', (mb, points) => {
    expect(partPoints({ largestTableRows: null, modelSizeMb: mb }, 'size')).toBe(points);
  });

  it('prefers the row count over the model size', () => {
    expect(partPoints({ largestTableRows: 500_000, modelSizeMb: 60_000 }, 'size')).toBe(0);
  });

  it('assumes 6 points and records the unknown when neither is known', () => {
    const patch: Patch = { largestTableRows: null, modelSizeMb: null };
    const breakdown = scoreSignals(make(patch));
    const part = breakdown.parts.find((p) => p.key === 'size');
    expect(part?.points).toBe(6);
    expect(part?.assumed).toBe(6);
    expect(breakdown.unknowns).toEqual(['table sizes']);
    expect(breakdown.sizeUnknown).toBe(true);
  });

  it.each([
    ['999 columns is not wide', { columns: { total: 999 } }, 0],
    ['1000 columns is wide', { columns: { total: 1_000 } }, 4],
    ['wide adds to a known size', { columns: { total: 1_500 }, largestTableRows: 100_000_000 }, 18],
    ['wide stays under the cap', { columns: { total: 1_500 }, largestTableRows: 2_000_000_000 }, 20],
    ['wide adds to the assumed size', { columns: { total: 1_500 }, largestTableRows: null, modelSizeMb: null }, 10],
  ] as const)('%s', (_name, patch, points) => {
    expect(partPoints(patch as Patch, 'size')).toBe(points);
  });

  it('does not count a wide model as an assumption', () => {
    const part = scoreSignals(make({ columns: { total: 1_500 }, largestTableRows: null, modelSizeMb: null })).parts[1];
    expect(part.assumed).toBe(6);
  });
});

describe('relationships part (cap 18)', () => {
  it.each([
    [{ manyToMany: 1 }, 3],
    [{ manyToMany: 3 }, 9],
    [{ manyToMany: 4 }, 10],
    [{ manyToMany: 20 }, 10],
    [{ bidirectional: 1 }, 2],
    [{ bidirectional: 2 }, 4],
    [{ bidirectional: 3 }, 5],
    [{ bidirectional: 40 }, 5],
    [{ total: 29 }, 0],
    [{ total: 30 }, 3],
    [{ total: 30, manyToMany: 4, bidirectional: 3 }, 18],
    [{ total: 99, manyToMany: 99, bidirectional: 99 }, 18],
  ])('relationships %j add %i points', (relationships, points) => {
    expect(partPoints({ relationships }, 'relationships')).toBe(points);
  });
});

describe('measures part (cap 22)', () => {
  it.each([
    [0, 0],
    [49, 0],
    [50, 3],
    [149, 3],
    [150, 6],
    [299, 6],
    [300, 9],
    [5_000, 9],
  ])('%i measures add %i points of breadth', (total, points) => {
    expect(partPoints({ measures: { total } }, 'measures')).toBe(points);
  });

  it.each([
    ['iteratorsOverLargeTables', 1, 2],
    ['iteratorsOverLargeTables', 3, 6],
    ['iteratorsOverLargeTables', 4, 6],
    ['distinctCounts', 1, 0.5],
    ['distinctCounts', 6, 3],
    ['distinctCounts', 7, 3],
    ['nestedCalculate', 1, 0.2],
    ['nestedCalculate', 10, 2],
    ['nestedCalculate', 11, 2],
    ['timeIntelligence', 1, 0.25],
    ['timeIntelligence', 8, 2],
    ['timeIntelligence', 9, 2],
    ['topNOrRank', 1, 0.5],
    ['topNOrRank', 2, 1],
    ['topNOrRank', 3, 1],
    ['dynamicSegmentation', 1, 1],
    ['dynamicSegmentation', 2, 2],
    ['dynamicSegmentation', 3, 2],
  ] as const)('%s = %i adds %d points', (key, count, points) => {
    expect(partPoints({ measureLogic: logic({ [key]: count }) }, 'measures')).toBeCloseTo(points, 6);
  });

  it('caps the logic at 13 points and the part at 22', () => {
    const maxed = logic({
      iteratorsOverLargeTables: 9,
      distinctCounts: 99,
      nestedCalculate: 99,
      timeIntelligence: 99,
      topNOrRank: 99,
      dynamicSegmentation: 99,
    });
    expect(partPoints({ measureLogic: maxed }, 'measures')).toBe(13);
    expect(partPoints({ measureLogic: maxed, measures: { total: 400 } }, 'measures')).toBe(22);
  });

  it('assumes 4 points and records the unknown when the logic cannot be read', () => {
    const breakdown = scoreSignals(make({ measureLogic: null }));
    const part = breakdown.parts.find((p) => p.key === 'measures');
    expect(part?.points).toBe(4);
    expect(part?.assumed).toBe(4);
    expect(breakdown.unknowns).toEqual(['measure logic']);
    expect(partPoints({ measureLogic: null, measures: { total: 300 } }, 'measures')).toBe(13);
  });
});

describe('calculated objects part (cap 6)', () => {
  it.each([
    [{ columns: { total: 100, calculated: 1 } }, 2],
    [{ columns: { total: 100, calculated: 19 } }, 2],
    [{ columns: { total: 100, calculated: 20 } }, 3],
    [{ tables: { total: 10, calculatedTables: 1 } }, 1],
    [{ tables: { total: 10, calculatedTables: 5 } }, 1],
    [{ calculationGroups: 1 }, 2],
    [{ calculationGroups: 4 }, 2],
    [{ columns: { total: 100, calculated: 50 }, tables: { total: 10, calculatedTables: 2 }, calculationGroups: 1 }, 6],
    [{ columns: { total: 100, calculated: null }, tables: { total: 10, calculatedTables: null }, calculationGroups: null }, 0],
  ] as const)('%j adds %i points', (patch, points) => {
    expect(partPoints(patch as Patch, 'calculated')).toBe(points);
  });
});

describe('security part (cap 5)', () => {
  it.each([
    [{ rls: true, ols: false }, 4],
    [{ rls: false, ols: true }, 1],
    [{ rls: true, ols: true }, 5],
    [{ rls: null, ols: null }, 0],
    [{ rls: null, ols: true }, 1],
  ])('%j adds %i points', (security, points) => {
    expect(partPoints({ security }, 'security')).toBe(points);
  });

  it('records an unknown row-level security without adding points', () => {
    const breakdown = scoreSignals(make({ security: { rls: null, ols: null } }));
    expect(breakdown.unknowns).toEqual(['row-level security']);
    expect(breakdown.score).toBe(0);
  });
});

describe('score', () => {
  it('rounds the sum of the parts, not each part', () => {
    expect(profile({ measureLogic: logic({ distinctCounts: 1, topNOrRank: 1 }) }).complexityScore).toBe(1);
    expect(profile({ measureLogic: logic({ distinctCounts: 1 }) }).complexityScore).toBe(1);
    expect(profile({ measureLogic: logic({ nestedCalculate: 1, timeIntelligence: 1 }) }).complexityScore).toBe(0);
  });

  it('rounds an exact half up', () => {
    const noisy = make({ measureLogic: logic({ nestedCalculate: 3, distinctCounts: 1 }), security: { rls: false, ols: false } });
    const breakdown = scoreSignals(noisy);
    const logicPoints = breakdown.parts.find((p) => p.key === 'measures')?.points ?? 0;
    expect(logicPoints).toBeCloseTo(1.1, 6);
    expect(breakdown.score).toBe(1);
    const half = make({ measureLogic: logic({ nestedCalculate: 5, distinctCounts: 1 }) });
    expect(scoreSignals(half).score).toBe(2);
  });

  it('reaches 97 at most, since the storage penalties sum to 26 of 30', () => {
    const worst = make({
      storage: { import: 0, directQuery: 5, dual: 2, directLake: 2 },
      tables: { total: 9, calculatedTables: 3 },
      columns: { total: 2_000, calculated: 80 },
      largestTableRows: 3_000_000_000,
      relationships: { total: 80, manyToMany: 9, bidirectional: 9 },
      measures: { total: 900 },
      measureLogic: logic({
        iteratorsOverLargeTables: 9,
        distinctCounts: 99,
        nestedCalculate: 99,
        timeIntelligence: 99,
        topNOrRank: 99,
        dynamicSegmentation: 99,
      }),
      calculationGroups: 2,
      security: { rls: true, ols: true },
    });
    expect(profile(worst).complexityScore).toBe(97);
  });
});

describe('confidence and unknowns', () => {
  it.each([
    ['nothing unknown', {}, 'high', []],
    ['table sizes unknown', { largestTableRows: null, modelSizeMb: null }, 'medium', ['table sizes']],
    ['measure logic unknown', { measureLogic: null }, 'medium', ['measure logic']],
    ['row-level security unknown', { security: { rls: null, ols: false } }, 'medium', ['row-level security']],
    ['sizes and logic unknown', { largestTableRows: null, modelSizeMb: null, measureLogic: null }, 'low', ['table sizes', 'measure logic']],
    ['logic and rls unknown', { measureLogic: null, security: { rls: null, ols: null } }, 'low', ['measure logic', 'row-level security']],
    [
      'all three unknown',
      { largestTableRows: null, modelSizeMb: null, measureLogic: null, security: { rls: null, ols: null } },
      'low',
      ['table sizes', 'measure logic', 'row-level security'],
    ],
  ] as const)('%s gives %s confidence', (_name, patch, confidence, unknowns) => {
    const result = profile(patch as Patch);
    expect(result.confidence).toBe(confidence);
    expect(result.unknowns).toEqual(unknowns);
  });

  it('does not count a model size as a row count, but accepts it as a known size', () => {
    expect(profile({ largestTableRows: null, modelSizeMb: 300 }).unknowns).toEqual([]);
  });

  it('is low when no tables were reported, whatever else is known', () => {
    const result = profile({ storage: { import: 0 }, tables: { total: 0, facts: null, calculatedTables: null } });
    expect(result.confidence).toBe('low');
    expect(result.unknowns).toEqual([]);
    expect(result.rationale[0]).toMatch(/No tables were reported/);
  });

  it('says why a signal is unknown: the reason the reading gave, or the usual one', () => {
    const unread = make({ largestTableRows: null, modelSizeMb: null, measureLogic: null, security: { rls: null, ols: null } });
    const result = ModelProfileSchema.parse(profileFromSignals(unread, { [UNKNOWN_SIZES]: 'Every table is DirectQuery.', [UNKNOWN_RLS]: 'Power BI said no.' }));
    expect(result.whyUnknown).toEqual({
      [UNKNOWN_SIZES]: 'Every table is DirectQuery.',
      [UNKNOWN_LOGIC]: expect.stringMatching(/measure expressions/),
      [UNKNOWN_RLS]: 'Power BI said no.',
    });
    expect(Object.keys(profile({}).whyUnknown)).toEqual([]);
  });

  it('gives a reason only for the signals that are unknown', () => {
    const result = profileFromSignals(make({ measureLogic: null }), { [UNKNOWN_SIZES]: 'Ignored: the size is known.' });
    expect(Object.keys(result.whyUnknown)).toEqual([UNKNOWN_LOGIC]);
  });
});

describe('risk flags', () => {
  const codes = (patch: Patch) => profile(patch).riskFlags.map((f) => f.code);
  const flag = (patch: Patch, code: string) => profile(patch).riskFlags.find((f) => f.code === code);

  it('is empty for the quiet model', () => {
    expect(codes({})).toEqual([]);
  });

  it('flags DirectQuery as a warning, and as high from half of the tables', () => {
    expect(flag({ storage: { import: 9, directQuery: 1 } }, 'directquery')?.severity).toBe('warn');
    expect(flag({ storage: { import: 6, directQuery: 4 } }, 'directquery')?.severity).toBe('warn');
    const half = flag({ storage: { import: 5, directQuery: 5 } }, 'directquery');
    expect(half?.severity).toBe('high');
    expect(half?.evidence).toContain('5 of 10');
  });

  it('flags Direct Lake as info', () => {
    expect(flag({ storage: { import: 9, directLake: 1 } }, 'direct-lake-fallback')?.severity).toBe('info');
    expect(codes({ storage: { import: 9, dual: 1 } })).toEqual([]);
  });

  it('flags many-to-many as a warning', () => {
    expect(flag({ relationships: { total: 9, manyToMany: 1, bidirectional: 0 } }, 'many-to-many')?.severity).toBe('warn');
  });

  it.each([
    [1, 'info'],
    [2, 'info'],
    [3, 'warn'],
    [8, 'warn'],
  ] as const)('flags %i bidirectional relationships as %s', (count, severity) => {
    expect(flag({ relationships: { total: 20, manyToMany: 0, bidirectional: count } }, 'bidirectional')?.severity).toBe(severity);
  });

  it('flags wide models from 1000 columns', () => {
    expect(codes({ columns: { total: 999 } })).not.toContain('wide-model');
    expect(flag({ columns: { total: 1_000 } }, 'wide-model')?.severity).toBe('info');
  });

  it('flags many measures from 150', () => {
    expect(codes({ measures: { total: 149 } })).not.toContain('many-measures');
    expect(flag({ measures: { total: 150 } }, 'many-measures')?.severity).toBe('info');
  });

  it('flags row-level security only when it is on', () => {
    expect(flag({ security: { rls: true, ols: false } }, 'rls')?.message).toMatch(/cache sharing/);
    expect(codes({ security: { rls: false, ols: true } })).not.toContain('rls');
    expect(codes({ security: { rls: null, ols: null } })).not.toContain('rls');
  });

  it('flags unknown sizes and unknown logic as info, and says probes would measure the logic', () => {
    expect(flag({ largestTableRows: null, modelSizeMb: null }, 'size-unknown')?.severity).toBe('info');
    const unknownLogic = flag({ measureLogic: null }, 'logic-unknown');
    expect(unknownLogic?.severity).toBe('info');
    expect(unknownLogic?.message).toBe(
      'Measure logic could not be inspected, so complexity may be underestimated; probe queries would measure it.'
    );
    expect(codes({ largestTableRows: null, modelSizeMb: 10 })).not.toContain('size-unknown');
  });

  it('flags missing custom instructions only when it is known that there are none', () => {
    expect(flag({ aiReadiness: { hasCustomInstructions: false, verifiedAnswers: 0 } }, 'no-ai-instructions')?.severity).toBe('info');
    expect(codes({ aiReadiness: { hasCustomInstructions: null, verifiedAnswers: null } })).not.toContain('no-ai-instructions');
    expect(codes({ aiReadiness: { hasCustomInstructions: true, verifiedAnswers: null } })).not.toContain('no-ai-instructions');
  });

  it('flags iterators over large tables as a warning', () => {
    expect(codes({ measureLogic: logic({ iteratorsOverLargeTables: 0 }) })).not.toContain('iterators');
    expect(flag({ measureLogic: logic({ iteratorsOverLargeTables: 1 }) }, 'iterators')?.severity).toBe('warn');
  });

  it('lists the most severe flags first and gives every flag evidence', () => {
    const result = profile({
      storage: { import: 4, directQuery: 5, directLake: 1 },
      tables: { total: 10 },
      relationships: { total: 40, manyToMany: 2, bidirectional: 1 },
      measureLogic: null,
      largestTableRows: null,
      modelSizeMb: null,
      aiReadiness: { hasCustomInstructions: false, verifiedAnswers: null },
    });
    const rank = { high: 0, warn: 1, info: 2 } as const;
    const ranks = result.riskFlags.map((f) => rank[f.severity]);
    expect(ranks).toEqual([...ranks].sort((a, b) => a - b));
    expect(result.riskFlags[0].code).toBe('directquery');
    for (const f of result.riskFlags) {
      expect(f.message.length).toBeGreaterThan(0);
      expect(f.evidence.length).toBeGreaterThan(0);
    }
    expect(new Set(result.riskFlags.map((f) => f.code)).size).toBe(result.riskFlags.length);
  });
});

describe('rationale', () => {
  it('names the three biggest contributors first, in order of points', () => {
    const result = profile({
      storage: { import: 5, directQuery: 5 }, // 20
      largestTableRows: 100_000_000, // 14
      relationships: { total: 9, manyToMany: 4, bidirectional: 0 }, // 10
      calculationGroups: 1, // 2
      security: { rls: true, ols: false }, // 4
    });
    const text = result.rationale;
    expect(text).toHaveLength(4);
    expect(text[0]).toMatch(/^Storage mode adds 20 points/);
    expect(text[1]).toMatch(/^Table size adds 14 points/);
    expect(text[2]).toMatch(/^Relationships add 10 points/);
    expect(result.rationale.join(' ')).not.toMatch(/Security adds|Calculated objects add/);
    expect(text[3]).toBe(`Score ${result.complexityScore} of 100. It ranks models; what a query costs is measured, not read from this score.`);
  });

  it('explains the assumptions behind unknown signals and the confidence', () => {
    const result = profile({ largestTableRows: null, modelSizeMb: null, measureLogic: null });
    const text = result.rationale.join(' ');
    expect(text).toMatch(/Table sizes and measure logic could not be read, so the score assumes moderate values and confidence is low\./);
  });

  it('does not claim assumed values for an unknown row-level security', () => {
    const result = profile({ security: { rls: null, ols: null } });
    expect(result.rationale.join(' ')).toMatch(/Row-level security could not be read, so confidence is medium\./);
  });

  it('says so when nothing adds points', () => {
    expect(profile().rationale[0]).toMatch(/No storage, size, relationship, measure or security factor adds points\./);
  });

  it('gives short plain sentences', () => {
    const result = profile({ storage: { import: 5, directQuery: 5 }, measureLogic: null, largestTableRows: null, modelSizeMb: null });
    for (const sentence of result.rationale) {
      expect(sentence).toMatch(/^[A-Z0-9].*\.$/);
      expect(sentence.length).toBeLessThan(220);
    }
  });
});

describe('contract and size', () => {
  it('stays small even for the worst case, notes and names included', () => {
    const long = (n: number) => 'x'.repeat(n);
    const result = profile({
      modelName: long(200),
      workspaceName: long(200),
      notes: Array.from({ length: 8 }, () => long(240)),
      storage: { import: 0, directQuery: 6, directLake: 2, dual: 2 },
      tables: { total: 10 },
      columns: { total: 3_000, calculated: 100 },
      largestTableRows: null,
      modelSizeMb: null,
      relationships: { total: 80, manyToMany: 5, bidirectional: 5 },
      measures: { total: 500 },
      measureLogic: logic({ iteratorsOverLargeTables: 4, distinctCounts: 9 }),
      calculationGroups: 2,
      security: { rls: true, ols: true },
      aiReadiness: { hasCustomInstructions: false, verifiedAnswers: 0 },
    });
    expect(JSON.stringify(result).length).toBeLessThan(8 * 1024);
  });

  it('satisfies the contract and its invariants for random signals', () => {
    const uniform = createUniform(20260101);
    const int = (max: number) => Math.floor(uniform() * (max + 1));
    const orNull = <T>(value: T): T | null => (uniform() < 0.3 ? null : value);
    const bool = () => uniform() < 0.5;

    for (let i = 0; i < 400; i++) {
      const storage = { import: int(30), directQuery: int(12), dual: int(4), directLake: int(6) };
      const sum = storage.import + storage.directQuery + storage.dual + storage.directLake;
      const rowChoices = [0, 50_000, 3_000_000, 40_000_000, 400_000_000, 3_000_000_000];
      const signals = ModelSignalsSchema.parse({
        ...quiet,
        storage,
        tables: { total: uniform() < 0.1 ? 0 : sum + int(3), facts: orNull(int(6)), calculatedTables: orNull(int(3)) },
        columns: { total: int(2_500), calculated: orNull(int(60)) },
        largestTableRows: orNull(rowChoices[int(rowChoices.length - 1)]),
        totalRows: null,
        modelSizeMb: orNull([5, 150, 4_000, 20_000, 80_000][int(4)]),
        relationships: { total: int(60), manyToMany: int(8), bidirectional: int(8) },
        measures: { total: int(600) },
        measureLogic: orNull(logic({
          iteratorsOverLargeTables: int(6),
          distinctCounts: int(12),
          nestedCalculate: int(30),
          timeIntelligence: int(20),
          topNOrRank: int(4),
          dynamicSegmentation: int(4),
        })),
        calculationGroups: orNull(int(3)),
        security: { rls: orNull(bool()), ols: orNull(bool()) },
        aiReadiness: { hasCustomInstructions: orNull(bool()), verifiedAnswers: orNull(int(20)) },
      });

      const result = ModelProfileSchema.parse(profileFromSignals(signals));

      expect(Number.isInteger(result.complexityScore)).toBe(true);
      expect(result.complexityScore).toBeGreaterThanOrEqual(0);
      expect(result.complexityScore).toBeLessThanOrEqual(100);
      expect(result.rationale.length).toBeGreaterThanOrEqual(2);
      expect(result.rationale.length).toBeLessThanOrEqual(6);
      expect(result.facts.length).toBeGreaterThanOrEqual(1);
      expect(result.facts.length).toBeLessThanOrEqual(8);
      expect(result.unknowns.length).toBe(
        (signals.largestTableRows === null && signals.modelSizeMb === null ? 1 : 0) +
          (signals.measureLogic === null ? 1 : 0) +
          (signals.security.rls === null ? 1 : 0)
      );
      expect(Object.keys(result.whyUnknown).sort()).toEqual([...result.unknowns].sort());
      expect(JSON.stringify(result).length).toBeLessThan(8 * 1024);
    }
  });
});
