import { describe, expect, it } from 'vitest';

import { ProbeCostResultSchema, type ProbeCostResult, type QueryTier } from './contracts';
import {
  buildHeavyQuery,
  buildHourQuery,
  buildNoUserQuery,
  buildOperationsQuery,
  computeProbeCosts,
  firstWholeDay,
  HEAVY_ROW_LIMIT,
  parseHeavyRows,
  parseHourRows,
  parseNoUserRows,
  parseOperationRows,
  probeWindow,
  weightedQuantile,
  type HourRow,
  type OperationRow,
} from './probe-costs';
import { analyzeDax, buildProbePlan, type ProbeExecution, type ProbePlan } from './probes';

/* ----------------------------------------------------------------------------------------- *
 * Fixtures
 * ----------------------------------------------------------------------------------------- */

const MODEL_ID = '5d1f0c2e-aaaa-4bbb-8ccc-0123456789ab';
const MODEL_NAME = 'Sales model';
const CAPACITY_ID = 'fab1c015-0000-4000-8000-000000000015';

function planOf(specs: { id: string; tier: QueryTier; weight: number }[], repeats = 2): ProbePlan {
  const built = buildProbePlan(
    {
      modelArtifactId: MODEL_ID,
      modelName: MODEL_NAME,
      repeats,
      patterns: specs.map((s, i) => ({
        id: s.id,
        tier: s.tier,
        description: s.id,
        dax: `EVALUATE ROW("p${i}", SUM(Sales[Amount]) + ${i})`,
        weight: s.weight,
      })),
    },
    new Date('2026-11-13T18:00:00Z')
  );
  if (!built.ok) throw new Error(built.issues.join('; '));
  return built.plan;
}

/** Three tiers with the weights 0.5, 0.3 and 0.2, two executions each. */
const PLAN = planOf([
  { id: 'agg', tier: 'aggregate', weight: 0.5 },
  { id: 'year', tier: 'slice', weight: 0.3 },
  { id: 'share', tier: 'ratio', weight: 0.2 },
]);

const T0 = Date.UTC(2026, 10, 13, 18, 5, 0);
const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString();

function run(patternId: string, start: number, end: number | null = start + 10, ok: boolean | null = true, plan = PLAN): ProbeExecution {
  const pattern = plan.patterns.find((p) => p.id === patternId);
  if (!pattern) throw new Error(`no pattern ${patternId}`);
  return { patternId, tier: pattern.tier, startedAt: at(start), endedAt: end === null ? null : at(end), ok };
}

function runAt(patternId: string, startIso: string, seconds = 10, plan = PLAN): ProbeExecution {
  const pattern = plan.patterns.find((p) => p.id === patternId);
  if (!pattern) throw new Error(`no pattern ${patternId}`);
  return {
    patternId,
    tier: pattern.tier,
    startedAt: startIso,
    endedAt: new Date(Date.parse(startIso) + seconds * 1000).toISOString(),
    ok: true,
  };
}

const op = (start: number, cuSeconds: number, patch: Partial<OperationRow> = {}): OperationRow => ({
  itemName: MODEL_NAME,
  operation: 'Query',
  start: at(start),
  end: at(start + 5),
  cuSeconds,
  status: 'Success',
  ...patch,
});

const SIX = [run('agg', 0), run('agg', 20), run('year', 40), run('year', 60), run('share', 80), run('share', 100)];
const SIX_OPS = [op(1, 2), op(21, 4), op(41, 6), op(61, 10), op(81, 20), op(101, 40)];

/** Hour row `offset` hours after 18:00 UTC on the probe day. */
const hour = (offset: number, patch: Partial<HourRow> = {}): HourRow => ({
  itemId: MODEL_ID.toUpperCase(),
  itemName: MODEL_NAME,
  operation: 'Query',
  hourStartUtc: new Date(Date.UTC(2026, 10, 13, 18 + offset, 0, 0)).toISOString(),
  cuSeconds: 100,
  operations: 6,
  durationSeconds: 60,
  p50DurationMs: 500,
  p90DurationMs: 2000,
  avgDurationMs: 1000,
  ...patch,
});

function success(result: ProbeCostResult) {
  const parsed = ProbeCostResultSchema.parse(result);
  if (!parsed.ok) throw new Error(`expected a cost, got ${parsed.code}: ${parsed.message}`);
  return parsed;
}

function pending(result: ProbeCostResult) {
  const parsed = ProbeCostResultSchema.parse(result);
  if (parsed.ok) throw new Error('expected no cost yet');
  return parsed;
}

const caveats = (result: ProbeCostResult) => success(result).caveats.join('\n');

/* ----------------------------------------------------------------------------------------- *
 * Queries and rows
 * ----------------------------------------------------------------------------------------- */

describe('buildHourQuery', () => {
  const from = new Date('2026-11-13T17:00:00Z');
  const to = new Date('2026-11-13T20:30:15.750Z');

  it('asks one capacity for the hour rows of one window', () => {
    const dax = buildHourQuery({ capacityId: CAPACITY_ID, fromUtc: from, toUtc: to });
    expect(dax).toContain(`MPARAMETER 'CapacitiesList' = { "${CAPACITY_ID}" }`);
    expect(dax.match(/MPARAMETER/g)).toHaveLength(1);
    expect(dax).toContain(`'Metrics By Item Operation And Hour'[Datetime] >= DATE(2026, 11, 13) + TIME(17, 0, 0)`);
    expect(dax).toContain(`'Metrics By Item Operation And Hour'[Datetime] < DATE(2026, 11, 13) + TIME(20, 30, 15)`);
    expect(dax).not.toContain('[Item Id] = ');
    expect(dax).toMatch(/ORDER BY \[hourStartUtc\], \[itemId\], \[operation\]$/);
  });

  it('returns the columns HourRow needs, from the verified column names', () => {
    const dax = buildHourQuery({ capacityId: CAPACITY_ID, fromUtc: from, toUtc: to });
    for (const alias of ['itemId', 'itemName', 'operation', 'hourStartUtc', 'cuSeconds', 'operations', 'durationSeconds', 'p50DurationMs', 'p90DurationMs', 'avgDurationMs']) {
      expect(dax).toContain(`"${alias}", `);
    }
    for (const column of ['Item Id', 'Operation name', 'Datetime', 'CU (s)', 'Operations', 'Duration (s)', 'Percentile duration (ms) 50', 'Percentile duration (ms) 90', 'Avg duration (ms)']) {
      expect(dax).toContain(`'Metrics By Item Operation And Hour'[${column}]`);
    }
    expect(dax).toContain('LOOKUPVALUE(Items[Item name], Items[Unique key]');
  });

  it('filters one item when asked to', () => {
    const dax = buildHourQuery({ capacityId: CAPACITY_ID, fromUtc: from, toUtc: to, itemId: MODEL_ID.toUpperCase() });
    expect(dax).toContain(`&& 'Metrics By Item Operation And Hour'[Item Id] = "${MODEL_ID.toUpperCase()}"`);
  });

  it('filters several items in one query, asking for each id in both letter cases because the table compares them exactly', () => {
    const other = 'fab1c00d-0000-4000-8000-00000000000d';
    const dax = buildHourQuery({ capacityId: CAPACITY_ID, fromUtc: from, toUtc: to, itemIds: [MODEL_ID, other] });
    expect(dax).toContain(
      `&& 'Metrics By Item Operation And Hour'[Item Id] IN { "${MODEL_ID.toUpperCase()}", "${MODEL_ID.toLowerCase()}", "${other.toUpperCase()}", "${other.toLowerCase()}" }`
    );
    expect(analyzeDax(dax).reason).toBeNull();
    // An id with no letters has one spelling only, and the same id twice is asked once.
    expect(buildHourQuery({ capacityId: CAPACITY_ID, fromUtc: from, toUtc: to, itemIds: ['123', '123'] })).toContain(`[Item Id] IN { "123" }`);
    expect(() => buildHourQuery({ capacityId: CAPACITY_ID, fromUtc: from, toUtc: to, itemIds: [] })).toThrow(RangeError);
    const hostile = buildHourQuery({ capacityId: CAPACITY_ID, fromUtc: from, toUtc: to, itemIds: ['a" }; EVALUATE ROW("x", 1) //'] });
    expect(hostile).toContain(`""`);
    expect(analyzeDax(hostile).reason).toBeNull();
  });

  it('filters the operations it is asked for, quoted so that a name cannot change the query', () => {
    const dax = buildHourQuery({ capacityId: CAPACITY_ID, fromUtc: from, toUtc: to, operations: ['AI Query', 'Query'] });
    expect(dax).toContain(`&& 'Metrics By Item Operation And Hour'[Operation name] IN { "AI Query", "Query" }`);
    expect(analyzeDax(dax).reason).toBeNull();
    const hostile = buildHourQuery({ capacityId: CAPACITY_ID, fromUtc: from, toUtc: to, operations: ['a" }; EVALUATE ROW("x", 1) //'] });
    expect(hostile).toContain(`IN { "a"" }; EVALUATE ROW(""x"", 1) //" }`);
    expect(() => buildHourQuery({ capacityId: CAPACITY_ID, fromUtc: from, toUtc: to, operations: [] })).toThrow(RangeError);
  });

  it('asks a model on another clock for the same window on that clock', () => {
    const ahead = buildHourQuery({ capacityId: CAPACITY_ID, fromUtc: from, toUtc: to, modelOffsetHours: 2 });
    expect(ahead).toContain(`[Datetime] >= DATE(2026, 11, 13) + TIME(19, 0, 0)`);
    expect(ahead).toContain(`[Datetime] < DATE(2026, 11, 13) + TIME(22, 30, 15)`);
    const behind = buildHourQuery({ capacityId: CAPACITY_ID, fromUtc: from, toUtc: to, modelOffsetHours: -5.5 });
    expect(behind).toContain(`[Datetime] >= DATE(2026, 11, 13) + TIME(11, 30, 0)`);
    expect(behind).toContain(`[Datetime] < DATE(2026, 11, 13) + TIME(15, 0, 15)`);
    const overMidnight = buildHourQuery({
      capacityId: CAPACITY_ID,
      fromUtc: new Date('2026-11-13T23:00:00Z'),
      toUtc: new Date('2026-11-14T01:00:00Z'),
      modelOffsetHours: 2,
    });
    expect(overMidnight).toContain(`[Datetime] >= DATE(2026, 11, 14) + TIME(1, 0, 0)`);
    expect(overMidnight).toContain(`[Datetime] < DATE(2026, 11, 14) + TIME(3, 0, 0)`);
    expect(buildHourQuery({ capacityId: CAPACITY_ID, fromUtc: from, toUtc: to, modelOffsetHours: 0 })).toBe(
      buildHourQuery({ capacityId: CAPACITY_ID, fromUtc: from, toUtc: to })
    );
  });

  it('is one well-formed query', () => {
    for (const itemId of [undefined, MODEL_ID]) {
      const analysis = analyzeDax(buildHourQuery({ capacityId: CAPACITY_ID, fromUtc: from, toUtc: to, itemId }));
      expect(analysis.reason).toBeNull();
      expect(analysis.kind).toBe('probe');
    }
  });

  it('takes any id, which is quoted so that it cannot change the query', () => {
    const hostile = 'abc" }; EVALUATE ROW("x", 1) //';
    const dax = buildHourQuery({ capacityId: hostile, fromUtc: from, toUtc: to, itemId: hostile });
    expect(dax).toContain(`{ "abc"" }; EVALUATE ROW(""x"", 1) //" }`);
    expect(dax).toContain(`[Item Id] = "abc"" }; EVALUATE ROW(""x"", 1) //"`);
    expect(analyzeDax(dax).reason).toBeNull();
    expect(dax.match(/EVALUATE/g)).toHaveLength(3); // the real one, and the two inside string literals
    expect(buildHourQuery({ capacityId: 'cap-1', fromUtc: from, toUtc: to })).toContain(`{ "cap-1" }`);
  });

  it('puts exactly one capacity in the list, whatever the id contains', () => {
    const dax = buildHourQuery({ capacityId: `${CAPACITY_ID}", "${CAPACITY_ID}`, fromUtc: from, toUtc: to });
    expect(/MPARAMETER 'CapacitiesList' = \{ ("(?:[^"]|"")*") \}/.test(dax)).toBe(true);
  });

  it('allows an empty window', () => {
    expect(() => buildHourQuery({ capacityId: CAPACITY_ID, fromUtc: from, toUtc: from })).not.toThrow();
  });

  it.each([
    ['an empty capacity id', { capacityId: '' }],
    ['a blank capacity id', { capacityId: '   ' }],
    ['a capacity id with a line break', { capacityId: 'abc\nEVALUATE' }],
    ['a capacity id with a control character', { capacityId: 'abc\u0007' }],
    ['a capacity id that is too long', { capacityId: 'a'.repeat(201) }],
    ['an empty item id', { itemId: '' }],
    ['an item id with a line break', { itemId: 'abc\r\ndef' }],
    ['an invalid start', { fromUtc: new Date(Number.NaN) }],
    ['an invalid end', { toUtc: new Date(Number.NaN) }],
    ['a window that ends before it starts', { toUtc: new Date(from.getTime() - 1) }],
  ])('refuses %s', (_name, patch) => {
    expect(() => buildHourQuery({ capacityId: CAPACITY_ID, fromUtc: from, toUtc: to, ...patch })).toThrow(RangeError);
  });
});

describe('buildOperationsQuery', () => {
  const from = new Date('2026-11-13T17:00:00Z');
  const to = new Date('2026-11-13T19:00:00Z');

  it('asks one capacity for the interactive operations of one window', () => {
    const dax = buildOperationsQuery({ capacityId: CAPACITY_ID, fromUtc: from, toUtc: to });
    expect(dax).toContain(`MPARAMETER 'CapacitiesList' = { "${CAPACITY_ID}" }`);
    expect(dax).toContain(`'Timepoint Interactive Detail'[Operation start time] >= DATE(2026, 11, 13) + TIME(17, 0, 0)`);
    expect(dax).toContain(`'Timepoint Interactive Detail'[Operation start time] < DATE(2026, 11, 13) + TIME(19, 0, 0)`);
    for (const [alias, column] of [
      ['itemName', 'Item'],
      ['operation', 'Operation'],
      ['start', 'Operation start time'],
      ['end', 'Operation end time'],
      ['cuSeconds', 'Total CU (s)'],
      ['status', 'Status'],
    ]) {
      expect(dax).toContain(`"${alias}", 'Timepoint Interactive Detail'[${column}]`);
    }
    expect(analyzeDax(dax).reason).toBeNull();
  });

  it('refuses what the hour query refuses', () => {
    expect(() => buildOperationsQuery({ capacityId: '', fromUtc: from, toUtc: to })).toThrow(RangeError);
    expect(() => buildOperationsQuery({ capacityId: CAPACITY_ID, fromUtc: to, toUtc: from })).toThrow(RangeError);
  });

  it('asks a model on another clock for the same window on that clock', () => {
    const dax = buildOperationsQuery({ capacityId: CAPACITY_ID, fromUtc: from, toUtc: to, modelOffsetHours: -1 });
    expect(dax).toContain(`'Timepoint Interactive Detail'[Operation start time] >= DATE(2026, 11, 13) + TIME(16, 0, 0)`);
    expect(dax).toContain(`'Timepoint Interactive Detail'[Operation start time] < DATE(2026, 11, 13) + TIME(18, 0, 0)`);
  });

  it('quotes the capacity id as well', () => {
    const dax = buildOperationsQuery({ capacityId: 'abc" EVALUATE ROW("x", 1)', fromUtc: from, toUtc: to });
    expect(dax).toContain(`{ "abc"" EVALUATE ROW(""x"", 1)" }`);
    expect(analyzeDax(dax).reason).toBeNull();
  });
});

describe('buildHeavyQuery', () => {
  const from = new Date('2026-11-01T13:00:00Z');
  const to = new Date('2026-11-15T13:00:00Z');
  const ITEM = 'fab1c003-0000-4000-8000-000000000003';

  it('asks one capacity for the costliest operations of the items in a window, as one well-formed query', () => {
    const dax = buildHeavyQuery({ capacityId: CAPACITY_ID, itemIds: [ITEM], fromUtc: from, toUtc: to });
    expect(dax).toContain(`MPARAMETER 'CapacitiesList' = { "${CAPACITY_ID}" }`);
    expect(dax).toContain(`'Item History Operation Detail'[OperationStartTime] >= DATE(2026, 11, 1) + TIME(13, 0, 0)`);
    expect(dax).toContain(`'Item History Operation Detail'[OperationStartTime] < DATE(2026, 11, 15) + TIME(13, 0, 0)`);
    expect(dax).toContain(`SEARCH("${ITEM.toUpperCase()}", 'Item History Operation Detail'[ItemHistoryUniquKey], 1, 0) > 0`);
    expect(dax).toContain(`SEARCH("${ITEM}", 'Item History Operation Detail'[ItemHistoryUniquKey], 1, 0) > 0`);
    expect(dax).toContain(`TOPN(${HEAVY_ROW_LIMIT},`);
    for (const [alias, column] of [
      ['key', 'ItemHistoryUniquKey'],
      ['startUtc', 'OperationStartTime'],
      ['cuSeconds', 'CU (s)'],
      ['durationSeconds', 'Duration (s)'],
      ['status', 'Status'],
    ]) {
      expect(dax).toContain(`"${alias}", 'Item History Operation Detail'[${column}]`);
    }
    expect(analyzeDax(dax).reason).toBeNull();
  });

  it('asks for several items at once, each in both letter cases and only once', () => {
    const other = 'FFFFFFFF-0000-0000-0000-000000000000';
    const dax = buildHeavyQuery({ capacityId: CAPACITY_ID, itemIds: [ITEM, other, ITEM.toUpperCase()], fromUtc: from, toUtc: to });
    expect(dax.match(/SEARCH\(/g)).toHaveLength(4);
    expect(dax).toContain(`SEARCH("${other.toLowerCase()}"`);
    expect(dax).toContain(`SEARCH("${other}"`);
    expect(dax).toContain(' || ');
    expect(analyzeDax(dax).reason).toBeNull();
  });

  it('asks a model on another clock for the same window on that clock', () => {
    const dax = buildHeavyQuery({ capacityId: CAPACITY_ID, itemIds: [ITEM], fromUtc: from, toUtc: to, modelOffsetHours: 1 });
    expect(dax).toContain(`[OperationStartTime] >= DATE(2026, 11, 1) + TIME(14, 0, 0)`);
  });

  it('refuses what the other queries refuse, and an id that could end the string', () => {
    expect(() => buildHeavyQuery({ capacityId: '', itemIds: [ITEM], fromUtc: from, toUtc: to })).toThrow(RangeError);
    expect(() => buildHeavyQuery({ capacityId: CAPACITY_ID, itemIds: [], fromUtc: from, toUtc: to })).toThrow(RangeError);
    expect(() => buildHeavyQuery({ capacityId: CAPACITY_ID, itemIds: [ITEM], fromUtc: to, toUtc: from })).toThrow(RangeError);
    const dax = buildHeavyQuery({ capacityId: CAPACITY_ID, itemIds: ['x") > 0 || TRUE() || SEARCH("y'], fromUtc: from, toUtc: to });
    expect(dax).toContain(`SEARCH("x"") > 0 || true() || search(""y"`);
    expect(analyzeDax(dax).reason).toBeNull();
  });
});

describe('parseHeavyRows', () => {
  const WS = 'FAB1C011-0000-4000-8000-000000000011';
  const ITEM = 'FAB1C003-0000-4000-8000-000000000003';
  const row = (key: string, over: Record<string, unknown> = {}) => ({
    '[key]': key,
    '[startUtc]': '2026-11-14T18:32:13',
    '[cuSeconds]': 15.008,
    '[durationSeconds]': 1,
    '[status]': 'Success',
    ...over,
  });
  const key = (operation: string, user: string, utilization = 'Interactive', kind = 'Dataset') =>
    `${CAPACITY_ID.toUpperCase()}${WS}${ITEM}${kind}${operation}${user}${utilization}`;

  it('reads the item of the key and keeps only the DAX queries of a semantic model', () => {
    const rows = parseHeavyRows([
      row(key('Query', 'Power BI Service')),
      row(key('Query', 'admin@contoso.com'), { '[cuSeconds]': 4.2, '[startUtc]': '2026-11-02T13:19:23', '[status]': 'Failure' }),
      row(key('Query', ''), { '[cuSeconds]': 3 }),
      row(key('XMLA Read Operation', 'admin@contoso.com')),
      row(key('Web Modeling Read Operation', 'admin@contoso.com')),
      row(key('Query', 'admin@contoso.com', 'Background')),
      row(key('AI Query', 'admin@contoso.com', 'Background', 'DataAgent')),
    ]);
    expect(rows.map((r) => r.cuSeconds)).toEqual([15.008, 4.2, 3]);
    expect(rows[0]).toEqual({ itemId: ITEM.toLowerCase(), startUtc: '2026-11-14T18:32:13.000Z', cuSeconds: 15.008, durationSeconds: 1, status: 'Success', user: 'Power BI Service' });
    expect(rows[1]).toMatchObject({ startUtc: '2026-11-02T13:19:23.000Z', status: 'Failure', user: 'admin@contoso.com' });
    expect(rows[2].user).toBe('');
  });

  it('takes the model’s clock off the start time, like the hour rows do', () => {
    expect(parseHeavyRows([row(key('Query', 'admin@contoso.com'))], 1)[0].startUtc).toBe('2026-11-14T17:32:13.000Z');
  });

  it('leaves out rows it cannot read: an unreadable key, time or cost', () => {
    expect(
      parseHeavyRows([
        row('not a key'),
        row(key('Query', 'a'), { '[startUtc]': 'soon' }),
        row(key('Query', 'a'), { '[cuSeconds]': 'x' }),
        row(key('Query', 'a'), { '[cuSeconds]': -1 }),
        row(key('Query', 'a'), { '[durationSeconds]': null }),
      ])
    ).toHaveLength(1);
  });
});

describe('firstWholeDay', () => {
  it('is the next day when the window starts part-way through a day, the same day at midnight', () => {
    expect(firstWholeDay(new Date('2026-11-01T13:00:00Z'))).toBe('2026-11-02');
    expect(firstWholeDay(new Date('2026-11-01T00:00:00Z'))).toBe('2026-11-01');
  });

  it('reads the start on the model’s clock', () => {
    // 23:00 UTC is midnight on a clock one hour ahead, and 00:00 on one three hours behind is 03:00 UTC.
    expect(firstWholeDay(new Date('2026-11-01T23:00:00Z'), 1)).toBe('2026-11-02');
    expect(firstWholeDay(new Date('2026-11-02T03:00:00Z'), -3)).toBe('2026-11-02');
    // 01:00 that day on a clock three hours behind: the window enters it part-way, so the next day is the first whole one.
    expect(firstWholeDay(new Date('2026-11-02T04:00:00Z'), -3)).toBe('2026-11-03');
    // 22:00 the evening before: the day that follows is whole.
    expect(firstWholeDay(new Date('2026-11-02T01:00:00Z'), -3)).toBe('2026-11-02');
  });

  it('refuses a start that is not a date', () => {
    expect(() => firstWholeDay(new Date('nope'))).toThrow(RangeError);
  });
});

describe('buildNoUserQuery', () => {
  const ITEM = 'fab1c003-0000-4000-8000-000000000003';

  it('asks one capacity for the days of the items whose queries have no user, as one well-formed query', () => {
    const dax = buildNoUserQuery({ capacityId: CAPACITY_ID, itemIds: [ITEM], fromDay: '2026-11-02' });
    expect(dax).toContain(`MPARAMETER 'CapacitiesList' = { "${CAPACITY_ID}" }`);
    expect(dax).toContain(`'Item History Operation'[Day] >= DATE(2026, 11, 2)`);
    expect(dax).toContain(`RIGHT('Item History Operation'[ItemHistoryUniquKey], 23) = "DatasetQueryInteractive"`);
    expect(dax).toContain(`RIGHT('Item History Operation'[ItemHistoryUniquKey], 22) = "DatasetQueryBackground"`);
    expect(dax).toContain(`SEARCH("${ITEM.toUpperCase()}", 'Item History Operation'[ItemHistoryUniquKey], 1, 0) > 0`);
    expect(dax).toContain(`SEARCH("${ITEM}", 'Item History Operation'[ItemHistoryUniquKey], 1, 0) > 0`);
    for (const [alias, column] of [
      ['key', 'ItemHistoryUniquKey'],
      ['day', 'Day'],
      ['operations', 'Operations'],
      ['cuSeconds', 'CU (s)'],
    ]) {
      expect(dax).toContain(`"${alias}", 'Item History Operation'[${column}]`);
    }
    expect(analyzeDax(dax).reason).toBeNull();
  });

  it('asks for several items at once, each in both letter cases and only once', () => {
    const other = 'FFFFFFFF-0000-0000-0000-000000000000';
    const dax = buildNoUserQuery({ capacityId: CAPACITY_ID, itemIds: [ITEM, other, ITEM.toUpperCase()], fromDay: '2026-11-02' });
    expect(dax.match(/SEARCH\(/g)).toHaveLength(4);
    expect(analyzeDax(dax).reason).toBeNull();
  });

  it('refuses what the other queries refuse, a day that is not a day, and an id that could end the string', () => {
    expect(() => buildNoUserQuery({ capacityId: '', itemIds: [ITEM], fromDay: '2026-11-02' })).toThrow(RangeError);
    expect(() => buildNoUserQuery({ capacityId: CAPACITY_ID, itemIds: [], fromDay: '2026-11-02' })).toThrow(RangeError);
    expect(() => buildNoUserQuery({ capacityId: CAPACITY_ID, itemIds: [ITEM], fromDay: '2 Nov' })).toThrow(RangeError);
    const dax = buildNoUserQuery({ capacityId: CAPACITY_ID, itemIds: ['x") > 0 || TRUE() || SEARCH("y'], fromDay: '2026-11-02' });
    expect(dax).toContain(`SEARCH("x"") > 0 || true() || search(""y"`);
    expect(analyzeDax(dax).reason).toBeNull();
  });
});

describe('parseNoUserRows', () => {
  const WS = 'FAB1C011-0000-4000-8000-000000000011';
  const ITEM = 'FAB1C003-0000-4000-8000-000000000003';
  const row = (key: string, over: Record<string, unknown> = {}) => ({
    '[key]': key,
    '[day]': '2026-11-12T00:00:00',
    '[operations]': 692,
    '[cuSeconds]': 0,
    ...over,
  });
  const key = (operation: string, user: string, utilization = 'Interactive', kind = 'Dataset') =>
    `${CAPACITY_ID.toUpperCase()}${WS}${ITEM}${kind}${operation}${user}${utilization}`;

  it('keeps only the DAX queries with no user, and reads the item and the day', () => {
    const rows = parseNoUserRows([
      row(key('Query', '')),
      row(key('Query', ''), { '[day]': '2026-11-13T00:00:00', '[operations]': 3, '[cuSeconds]': 34.75 }),
      row(key('Query', '', 'Background'), { '[operations]': 2 }),
      row(key('Query', 'admin@contoso.com')),
      row(key('Query', 'Power BI Service')),
      row(key('XMLA Read Operation', '')),
      row(key('AI Query', '', 'Background', 'DataAgent')),
    ]);
    expect(rows).toEqual([
      { itemId: ITEM.toLowerCase(), day: '2026-11-12', operations: 692, cuSeconds: 0 },
      { itemId: ITEM.toLowerCase(), day: '2026-11-13', operations: 3, cuSeconds: 34.75 },
      { itemId: ITEM.toLowerCase(), day: '2026-11-12', operations: 2, cuSeconds: 0 },
    ]);
  });

  it('leaves out rows it cannot read: an unreadable key, day, count or cost', () => {
    expect(
      parseNoUserRows([
        row('not a key'),
        row(key('Query', ''), { '[day]': 'soon' }),
        row(key('Query', ''), { '[operations]': 'x' }),
        row(key('Query', ''), { '[operations]': 0 }),
        row(key('Query', ''), { '[cuSeconds]': -1 }),
        row(key('Query', ''), { '[cuSeconds]': null }),
      ])
    ).toHaveLength(0);
  });
});

describe('parseHourRows', () => {
  it('reads rows with bracketed or plain aliases and normalizes the time to UTC', () => {
    const rows = parseHourRows([
      {
        '[itemId]': MODEL_ID,
        '[itemName]': MODEL_NAME,
        '[operation]': 'Query',
        '[hourStartUtc]': '2026-11-13T18:00:00',
        '[cuSeconds]': 12.5,
        '[operations]': 3,
        '[durationSeconds]': 9,
        '[p50DurationMs]': 100,
        '[p90DurationMs]': 400,
        '[avgDurationMs]': 200,
      },
      { itemId: MODEL_ID, operation: 'Query', hourStartUtc: '2026-11-13 19:00:00', cuSeconds: '7', operations: '2' },
    ]);
    expect(rows).toEqual([
      {
        itemId: MODEL_ID,
        itemName: MODEL_NAME,
        operation: 'Query',
        hourStartUtc: '2026-11-13T18:00:00.000Z',
        cuSeconds: 12.5,
        operations: 3,
        durationSeconds: 9,
        p50DurationMs: 100,
        p90DurationMs: 400,
        avgDurationMs: 200,
      },
      {
        itemId: MODEL_ID,
        operation: 'Query',
        hourStartUtc: '2026-11-13T19:00:00.000Z',
        cuSeconds: 7,
        operations: 2,
        durationSeconds: 0,
        p50DurationMs: 0,
        p90DurationMs: 0,
        avgDurationMs: 0,
      },
    ]);
  });

  it('leaves out rows it cannot read', () => {
    const good = { itemId: MODEL_ID, operation: 'Query', hourStartUtc: '2026-11-13T18:00:00Z', cuSeconds: 1 };
    const rows = parseHourRows([
      good,
      { ...good, itemId: '' },
      { ...good, operation: undefined },
      { ...good, hourStartUtc: 'yesterday' },
      { ...good, cuSeconds: -1 },
      { ...good, cuSeconds: null },
      { ...good, cuSeconds: 'abc' },
    ]);
    expect(rows).toHaveLength(1);
  });

  it('takes the clock of the model off the hour, so it is UTC again', () => {
    const row = { itemId: MODEL_ID, operation: 'Query', hourStartUtc: '2026-11-13T21:00:00', cuSeconds: 1 };
    expect(parseHourRows([row], 2)[0].hourStartUtc).toBe('2026-11-13T19:00:00.000Z');
    expect(parseHourRows([row], -5.5)[0].hourStartUtc).toBe('2026-11-14T02:30:00.000Z');
    expect(parseHourRows([row])[0].hourStartUtc).toBe('2026-11-13T21:00:00.000Z');
  });
});

describe('parseOperationRows', () => {
  it('reads rows and normalizes the times to UTC', () => {
    expect(
      parseOperationRows([
        { '[itemName]': MODEL_NAME, '[operation]': 'Query', '[start]': '2026-11-13T18:05:01.5', '[end]': '2026-11-13T18:05:03+01:00', '[cuSeconds]': 2.5, '[status]': 'Success' },
      ])
    ).toEqual([
      {
        itemName: MODEL_NAME,
        operation: 'Query',
        start: '2026-11-13T18:05:01.500Z',
        end: '2026-11-13T17:05:03.000Z',
        cuSeconds: 2.5,
        status: 'Success',
      },
    ]);
  });

  it('takes the clock of the model off the times of an operation', () => {
    const row = { itemName: MODEL_NAME, operation: 'Query', start: '2026-11-13T20:05:01', end: '2026-11-13T20:05:03', cuSeconds: 2.5 };
    expect(parseOperationRows([row], 2)).toEqual([
      {
        itemName: MODEL_NAME,
        operation: 'Query',
        start: '2026-11-13T18:05:01.000Z',
        end: '2026-11-13T18:05:03.000Z',
        cuSeconds: 2.5,
        status: '',
      },
    ]);
  });

  it('leaves out rows it cannot read and defaults a missing end and status', () => {
    const rows = parseOperationRows([
      { itemName: MODEL_NAME, operation: 'Query', start: '2026-11-13T18:05:01Z', cuSeconds: 1 },
      { itemName: '', operation: 'Query', start: '2026-11-13T18:05:01Z', cuSeconds: 1 },
      { itemName: MODEL_NAME, operation: 'Query', start: 'soon', cuSeconds: 1 },
      { itemName: MODEL_NAME, operation: 'Query', start: '2026-11-13T18:05:01Z', cuSeconds: -3 },
    ]);
    expect(rows).toEqual([
      { itemName: MODEL_NAME, operation: 'Query', start: '2026-11-13T18:05:01.000Z', end: '2026-11-13T18:05:01.000Z', cuSeconds: 1, status: '' },
    ]);
  });
});

/* ----------------------------------------------------------------------------------------- *
 * Weighted quantile
 * ----------------------------------------------------------------------------------------- */

describe('weightedQuantile', () => {
  const equal = (values: number[]) => values.map((value) => ({ value, weight: 1 }));

  it('interpolates between plotting positions with equal weights', () => {
    expect(weightedQuantile(equal([1, 2, 3, 4, 5]), 0.5)).toBe(3);
    expect(weightedQuantile(equal([1, 3]), 0.5)).toBe(2);
    expect(weightedQuantile(equal([5, 1, 3, 2, 4]), 0.5)).toBe(3);
    expect(weightedQuantile(equal(Array.from({ length: 20 }, (_, i) => i + 1)), 0.95)).toBeCloseTo(19.5, 10);
  });

  it('holds the P95 of fewer than 20 samples at the largest', () => {
    expect(weightedQuantile(equal([1, 2, 3, 4, 5]), 0.95)).toBe(5);
    expect(weightedQuantile(equal(Array.from({ length: 10 }, (_, i) => i)), 0.95)).toBe(9);
  });

  it('weights samples', () => {
    // Positions are 0.45 and 0.95: the median sits a tenth of the way from the first sample to the second.
    expect(weightedQuantile([{ value: 1, weight: 9 }, { value: 100, weight: 1 }], 0.5)).toBeCloseTo(10.9, 9);
    expect(weightedQuantile([{ value: 1, weight: 1 }, { value: 100, weight: 9 }], 0.5)).toBeCloseTo(90.1, 9);
    expect(weightedQuantile([{ value: 1, weight: 9 }, { value: 100, weight: 1 }], 0.3)).toBe(1);
  });

  it('handles the edges', () => {
    expect(weightedQuantile([], 0.5)).toBe(0);
    expect(weightedQuantile(equal([7]), 0.1)).toBe(7);
    expect(weightedQuantile(equal([7]), 0.99)).toBe(7);
    expect(weightedQuantile(equal([1, 2, 3]), -1)).toBe(1);
    expect(weightedQuantile(equal([1, 2, 3]), 2)).toBe(3);
    expect(weightedQuantile(equal([4, 4, 4]), 0.5)).toBe(4);
  });

  it('falls back to equal weights when none is positive, and skips samples that are not numbers', () => {
    expect(weightedQuantile([{ value: 1, weight: 0 }, { value: 3, weight: 0 }], 0.5)).toBe(2);
    expect(weightedQuantile([{ value: 1, weight: 1 }, { value: Number.NaN, weight: 1 }, { value: 3, weight: 1 }], 0.5)).toBe(2);
  });
});

describe('probeWindow', () => {
  const bounds = (executions: ProbeExecution[], before?: number) => {
    const w = probeWindow(executions, before);
    return w && [w.fromUtc.toISOString(), w.toUtc.toISOString()];
  };

  it('covers the probe hour and six hours before it', () => {
    expect(bounds(SIX)).toEqual(['2026-11-13T12:00:00.000Z', '2026-11-13T19:00:00.000Z']);
  });

  it('reaches as many hours back as asked, within 0 and 72', () => {
    expect(bounds(SIX, 3)?.[0]).toBe('2026-11-13T15:00:00.000Z');
    expect(bounds(SIX, 0)?.[0]).toBe('2026-11-13T18:00:00.000Z');
    expect(bounds(SIX, -5)?.[0]).toBe('2026-11-13T18:00:00.000Z');
    expect(bounds(SIX, 1_000)?.[0]).toBe('2026-11-10T18:00:00.000Z');
  });

  it('covers every hour the executions started or ended in', () => {
    const runs = [runAt('agg', '2026-11-13T17:59:58Z', 5), runAt('year', '2026-11-13T20:30:00Z', 5)];
    expect(bounds(runs, 1)).toEqual(['2026-11-13T16:00:00.000Z', '2026-11-13T21:00:00.000Z']);
    expect(bounds([runAt('agg', '2026-11-13T20:59:58Z', 5)], 0)).toEqual(['2026-11-13T20:00:00.000Z', '2026-11-13T22:00:00.000Z']);
  });

  it('uses the start of an execution that has no end, and skips times it cannot read', () => {
    const open = { ...run('agg', 0), endedAt: null, ok: null };
    expect(bounds([open], 0)).toEqual(['2026-11-13T18:00:00.000Z', '2026-11-13T19:00:00.000Z']);
    expect(bounds([{ ...open, startedAt: 'never' }, run('agg', 0)], 0)).toEqual(['2026-11-13T18:00:00.000Z', '2026-11-13T19:00:00.000Z']);
  });

  it('is null when no execution has a time', () => {
    expect(probeWindow([])).toBeNull();
    expect(probeWindow([{ ...run('agg', 0), startedAt: 'never', endedAt: null }])).toBeNull();
  });

  it('is what buildHourQuery takes', () => {
    const w = probeWindow(SIX);
    expect(w).not.toBeNull();
    if (w) expect(buildHourQuery({ capacityId: CAPACITY_ID, ...w, itemId: MODEL_ID })).toContain('TIME(12, 0, 0)');
  });
});

/* ----------------------------------------------------------------------------------------- *
 * Operation rows
 * ----------------------------------------------------------------------------------------- */

describe('computeProbeCosts from operation rows', () => {
  it('measures each tier and the weighted mixture', () => {
    const result = success(computeProbeCosts(PLAN, SIX, { operations: SIX_OPS }));
    expect(result.planId).toBe(PLAN.id);
    expect(result.tiers).toEqual([
      { tier: 'aggregate', executions: 2, meanCuSeconds: 3, lowCuSeconds: 2, highCuSeconds: 4, basis: 'item-operation' },
      { tier: 'slice', executions: 2, meanCuSeconds: 8, lowCuSeconds: 6, highCuSeconds: 10, basis: 'item-operation' },
      { tier: 'ratio', executions: 2, meanCuSeconds: 30, lowCuSeconds: 20, highCuSeconds: 40, basis: 'item-operation' },
    ]);
    // Samples 2, 4 (weight 0.25 each), 6, 10 (0.15 each), 20, 40 (0.1 each) sit at 0.125, 0.375, 0.575,
    // 0.725, 0.85 and 0.95: the median is 5/8 of the way from 4 to 6, the P95 is the largest sample.
    expect(result.mixtureMedianCuSeconds).toBeCloseTo(5.25, 10);
    expect(result.mixtureP95CuSeconds).toBeCloseTo(40, 10);
    expect(result.caveats.join('\n')).not.toMatch(/could not be matched/);
  });

  it('orders the tiers like the contract, whatever order the executions came in', () => {
    const result = success(computeProbeCosts(PLAN, [...SIX].reverse(), { operations: SIX_OPS }));
    expect(result.tiers.map((t) => t.tier)).toEqual(['aggregate', 'slice', 'ratio']);
  });

  it('always carries the standard caveats', () => {
    const text = caveats(computeProbeCosts(PLAN, SIX, { operations: SIX_OPS }));
    expect(text).toMatch(/Capacity Metrics app lags/);
    expect(text).toMatch(/one user \(the app owner\)/);
    expect(text).toMatch(/Cold and warm cache/);
    expect(text).toMatch(/not the data agent's own token cost/);
    expect(text).toMatch(/DirectQuery data source is not included/);
  });

  describe('which operations count', () => {
    const only = (rows: OperationRow[]) => computeProbeCosts(PLAN, SIX, { operations: rows });

    it('compares the item name without regard to letter case or padding', () => {
      const rows = SIX_OPS.map((o) => ({ ...o, itemName: ` ${MODEL_NAME.toUpperCase()} ` }));
      expect(success(only(rows)).tiers).toHaveLength(3);
    });

    it('ignores other items, refreshes and operations that are not queries', () => {
      expect(pending(only(SIX_OPS.map((o) => ({ ...o, itemName: 'Another model' })))).code).toBe('pending-refresh');
      expect(pending(only(SIX_OPS.map((o) => ({ ...o, operation: 'Refresh' })))).code).toBe('pending-refresh');
      expect(pending(only(SIX_OPS.map((o) => ({ ...o, operation: 'Scheduled refresh of query' })))).code).toBe('pending-refresh');
      expect(pending(only(SIX_OPS.map((o) => ({ ...o, operation: 'Open connection' })))).code).toBe('pending-refresh');
    });

    it.each(['Query', 'query', 'DAX Query', 'Dataset Query'])('accepts the operation "%s"', (operation) => {
      expect(success(only(SIX_OPS.map((o) => ({ ...o, operation }))))).toBeDefined();
    });

    it('ignores rows with a CU that is negative or not a number, and with an unreadable start', () => {
      const bad = [op(1, -4), op(21, Number.NaN), { ...op(41, 6), start: 'whenever' }];
      expect(pending(only(bad)).code).toBe('pending-refresh');
      const mixed = success(only([...SIX_OPS.slice(0, 4), ...bad]));
      expect(mixed.tiers.map((t) => t.executions)).toEqual([2, 2]);
    });

    it('reads a time without a zone as UTC', () => {
      const rows = SIX_OPS.map((o) => ({ ...o, start: o.start.replace('Z', ''), end: o.end.replace('Z', '') }));
      expect(success(only(rows)).tiers).toHaveLength(3);
    });

    it('reads a time with an offset', () => {
      const rows = SIX_OPS.map((o) => ({ ...o, start: new Date(Date.parse(o.start)).toISOString().replace('Z', '+00:00') }));
      expect(success(only(rows)).tiers).toHaveLength(3);
    });
  });

  describe('matching an execution to an operation', () => {
    const one = PLAN.patterns[0].id;
    const single = planOf([{ id: one, tier: 'aggregate', weight: 1 }], 1);
    const cuOf = (execution: ProbeExecution, rows: OperationRow[]) => {
      const result = computeProbeCosts(single, [execution], { operations: rows });
      return result.ok ? result.tiers[0].meanCuSeconds : null;
    };

    it('accepts an operation that starts 5 seconds before the execution or 5 seconds after its end', () => {
      const e = run(one, 100, 110, true, single);
      expect(cuOf(e, [op(95, 7)])).toBe(7);
      expect(cuOf(e, [op(115, 8)])).toBe(8);
      expect(cuOf(e, [op(100, 9)])).toBe(9);
    });

    it('refuses an operation just outside that window', () => {
      const e = run(one, 100, 110, true, single);
      expect(cuOf(e, [op(94.999, 7)])).toBeNull();
      expect(cuOf(e, [op(115.001, 8)])).toBeNull();
    });

    it('gives an execution without an end time 120 seconds', () => {
      const e = run(one, 100, null, null, single);
      expect(cuOf(e, [op(225, 4)])).toBe(4);
      expect(cuOf(e, [op(225.001, 4)])).toBeNull();
    });

    it('takes the operation whose start is closest to the execution start', () => {
      const e = run(one, 100, 120, true, single);
      expect(cuOf(e, [op(97, 1), op(102, 2), op(110, 3)])).toBe(2);
      expect(cuOf(e, [op(110, 3), op(97, 1)])).toBe(1);
      expect(cuOf(e, [op(110, 3), op(97, 1), op(101.5, 2)])).toBe(2);
    });

    it('breaks a tie towards the earlier operation', () => {
      const e = run(one, 100, 120, true, single);
      expect(cuOf(e, [op(102, 20), op(98, 10)])).toBe(10);
    });

    it('uses an operation once: the next execution takes the next closest one', () => {
      const plan = planOf([{ id: 'a', tier: 'aggregate', weight: 1 }], 2);
      const runs = [run('a', 0, 10, true, plan), run('a', 3, 13, true, plan)];
      const result = success(computeProbeCosts(plan, runs, { operations: [op(1, 10), op(4, 20)] }));
      expect(result.tiers[0]).toMatchObject({ executions: 2, meanCuSeconds: 15, lowCuSeconds: 10, highCuSeconds: 20 });
    });

    it('does not match one operation to two executions', () => {
      const plan = planOf([{ id: 'a', tier: 'aggregate', weight: 1 }], 2);
      const runs = [run('a', 0, 10, true, plan), run('a', 3, 13, true, plan)];
      expect(pending(computeProbeCosts(plan, runs, { operations: [op(1, 10)] })).message).toMatch(/Only 1 of 2/);
    });

    it('matches executions in time order whatever the order of the input', () => {
      const shuffled = success(computeProbeCosts(PLAN, [SIX[3], SIX[0], SIX[5], SIX[1], SIX[4], SIX[2]], { operations: [SIX_OPS[4], SIX_OPS[1], SIX_OPS[5], SIX_OPS[0], SIX_OPS[3], SIX_OPS[2]] }));
      expect(shuffled).toEqual(success(computeProbeCosts(PLAN, SIX, { operations: SIX_OPS })));
    });

    it('matches queries of one call, which share their start time, one to one', () => {
      const call = [run('agg', 0), run('year', 0), run('share', 0), run('agg', 0)];
      const rows = [op(0.5, 1), op(0.5, 2), op(0.5, 3), op(0.5, 4)];
      const result = success(computeProbeCosts(PLAN, call, { operations: rows }));
      expect(result.tiers).toEqual([
        { tier: 'aggregate', executions: 2, meanCuSeconds: 2.5, lowCuSeconds: 1, highCuSeconds: 4, basis: 'item-operation' },
        { tier: 'slice', executions: 1, meanCuSeconds: 2, lowCuSeconds: 2, highCuSeconds: 2, basis: 'item-operation' },
        { tier: 'ratio', executions: 1, meanCuSeconds: 3, lowCuSeconds: 3, highCuSeconds: 3, basis: 'item-operation' },
      ]);
      expect(result.caveats.join('\n')).toMatch(/Queries sent in one call start together/);
    });

    it('does not warn about one call when it holds a single tier', () => {
      const call = [run('agg', 0), run('agg', 0)];
      const result = success(computeProbeCosts(PLAN, call, { operations: [op(0.5, 1), op(0.5, 2)] }));
      expect(result.caveats.join('\n')).not.toMatch(/start together/);
    });

    it('counts zero-CU operations as matches', () => {
      const rows = SIX_OPS.map((o, i) => (i === 0 ? { ...o, cuSeconds: 0 } : o));
      const result = success(computeProbeCosts(PLAN, SIX, { operations: rows }));
      expect(result.tiers[0]).toMatchObject({ executions: 2, meanCuSeconds: 2, lowCuSeconds: 0, highCuSeconds: 4 });
    });

    it('accepts an all-zero measurement', () => {
      const result = success(computeProbeCosts(PLAN, SIX, { operations: SIX_OPS.map((o) => ({ ...o, cuSeconds: 0 })) }));
      expect(result.mixtureMedianCuSeconds).toBe(0);
      expect(result.mixtureP95CuSeconds).toBe(0);
    });
  });

  describe('how much has to match', () => {
    it('accepts 4 of 6 executions and says what is left out', () => {
      const result = success(computeProbeCosts(PLAN, SIX, { operations: SIX_OPS.slice(0, 4) }));
      expect(result.tiers.map((t) => t.tier)).toEqual(['aggregate', 'slice']);
      const text = result.caveats.join('\n');
      expect(text).toMatch(/2 of 6 executions could not be matched to an operation and are left out/);
      expect(text).toMatch(/No measured query for pattern "share"/);
      // Samples 2, 4 (0.25 each) and 6, 10 (0.15 each) sit at 0.15625, 0.46875, 0.71875 and 0.90625.
      expect(result.mixtureMedianCuSeconds).toBeCloseTo(4.25, 10);
      expect(result.mixtureP95CuSeconds).toBeCloseTo(10, 10);
    });

    it('is pending with 3 of 6 executions, and says how many it saw', () => {
      const result = pending(computeProbeCosts(PLAN, SIX, { operations: SIX_OPS.slice(0, 3) }));
      expect(result.code).toBe('pending-refresh');
      expect(result.message).toMatch(/Only 3 of 6 probe executions/);
      expect(result.remedy).toMatch(/15 to 60 minutes/);
    });

    it('is pending without any operation, and tells the admin what to do', () => {
      for (const data of [{}, { operations: [] }, { operations: [], hours: [] }, undefined]) {
        const result = pending(computeProbeCosts(PLAN, SIX, data));
        expect(result.code).toBe('pending-refresh');
        expect(result.message).toMatch(/no data for the probe queries yet/);
        expect(result.remedy).toMatch(/Wait 15 to 60 minutes/);
        expect(result.remedy).toMatch(/may not be readable/);
      }
    });

    it('needs more than the share of the executions that are usable, not of all of them', () => {
      const withFailures = [SIX[0], SIX[1], SIX[2], run('year', 60, 70, false), run('share', 80, 90, false), run('share', 100, 110, false)];
      const result = success(computeProbeCosts(PLAN, withFailures, { operations: SIX_OPS.slice(0, 3) }));
      expect(result.tiers.map((t) => t.executions)).toEqual([2, 1]);
    });
  });

  describe('executions that cannot be measured', () => {
    it('skips failed executions and still matches the others', () => {
      const runs = SIX.map((r, i) => (i === 2 ? { ...r, ok: false } : r));
      const result = success(computeProbeCosts(PLAN, runs, { operations: SIX_OPS }));
      expect(result.tiers.find((t) => t.tier === 'slice')).toMatchObject({ executions: 1, meanCuSeconds: 10 });
    });

    it('treats an execution without a verdict as usable', () => {
      const runs = SIX.map((r) => ({ ...r, endedAt: null, ok: null }));
      expect(success(computeProbeCosts(PLAN, runs, { operations: SIX_OPS })).tiers).toHaveLength(3);
    });

    it('reports an error when every execution failed', () => {
      const failed = SIX.map((r) => ({ ...r, ok: false }));
      const result = pending(computeProbeCosts(PLAN, failed, { operations: SIX_OPS }));
      expect(result.code).toBe('error');
      expect(result.message).toMatch(/Every probe execution failed/);
    });

    it('reports an error when no execution belongs to the plan', () => {
      const foreign = SIX.map((r) => ({ ...r, patternId: 'someone-else' }));
      expect(pending(computeProbeCosts(PLAN, foreign, { operations: SIX_OPS })).code).toBe('error');
    });

    it('reports no plan when nothing was executed', () => {
      const result = pending(computeProbeCosts(PLAN, [], { operations: SIX_OPS }));
      expect(result.code).toBe('no-plan');
      expect(result.message).toMatch(/nothing to measure/);
      expect(result.remedy).toMatch(/approve a probe plan/);
    });

    it('skips an execution with an unreadable start', () => {
      const runs = [...SIX.slice(0, 5), { ...SIX[5], startedAt: 'never' }];
      const result = success(computeProbeCosts(PLAN, runs, { operations: SIX_OPS }));
      expect(result.tiers.find((t) => t.tier === 'ratio')?.executions).toBe(1);
    });

    it('never lets an end before the start shrink the window', () => {
      const e = run('agg', 100, 90);
      const plan = planOf([{ id: 'agg', tier: 'aggregate', weight: 1 }], 1);
      const single = { ...e, patternId: 'agg' };
      expect(success(computeProbeCosts(plan, [single], { operations: [op(100, 3)] })).tiers[0].meanCuSeconds).toBe(3);
    });
  });

  it('still accepts the older call with operation rows as the third argument', () => {
    expect(success(computeProbeCosts(PLAN, SIX, SIX_OPS))).toEqual(success(computeProbeCosts(PLAN, SIX, { operations: SIX_OPS })));
  });
});

/* ----------------------------------------------------------------------------------------- *
 * Hour rows
 * ----------------------------------------------------------------------------------------- */

describe('computeProbeCosts from hour rows', () => {
  // All six executions ran between 18:05 and 18:07 UTC.
  const probeHour = hour(0, { cuSeconds: 100, operations: 8, p50DurationMs: 800, p90DurationMs: 3000, avgDurationMs: 1500 });
  const control = [hour(-3, { cuSeconds: 10 }), hour(-2, { cuSeconds: 20 }), hour(-1, { cuSeconds: 30 })];

  it('subtracts what the other queries of the probe hour usually cost and divides by the probe queries', () => {
    const result = success(computeProbeCosts(PLAN, SIX, { hours: [probeHour], controlHours: control }));
    // 8 queries in the probe hour, 6 of them probes: the 2 others cost the usual 60 CU seconds / 18 queries each.
    const mean = (100 - 2 * (60 / 18)) / 6;
    expect(result.mixtureMedianCuSeconds).toBeCloseTo(mean * (800 / 1500), 9);
    expect(result.mixtureP95CuSeconds).toBeCloseTo(mean * (3000 / 1500) * 1.25, 9);
    const text = result.caveats.join('\n');
    expect(text).toMatch(/The other queries of the probe hour \(2\) were counted at the usual 3\.33 CU seconds per query of 3 control hours without probes, and subtracted/);
    expect(text).toMatch(/Tiers ran in the same hour, only the mixture is measured/);
    expect(text).toMatch(/Median and P95 are estimated from the duration percentiles .* 1\.25 tail factor/);
    expect(text).not.toMatch(/can inflate the result/);
    expect(text).toMatch(/every execution counts equally instead of by its weight/);
    expect(text).toMatch(/Capacity Metrics app lags/);
  });

  it('returns no tiers when they share an hour', () => {
    expect(success(computeProbeCosts(PLAN, SIX, { hours: [probeHour], controlHours: control })).tiers).toEqual([]);
  });

  it('does not subtract anything without control hours, and says so', () => {
    const result = success(computeProbeCosts(PLAN, SIX, { hours: [probeHour] }));
    expect(result.mixtureMedianCuSeconds).toBeCloseTo((100 / 6) * (800 / 1500), 9);
    expect(result.caveats.join('\n')).toMatch(/No control hours were available/);
    expect(result.caveats.join('\n')).toMatch(/about 2 other queries/);
    for (const controlHours of [[], undefined]) {
      expect(success(computeProbeCosts(PLAN, SIX, { hours: [probeHour], controlHours }))).toEqual(result);
    }
  });

  it('uses basis item-hour only where the hours separate the tiers', () => {
    const plan = PLAN;
    const runs = [
      runAt('agg', '2026-11-13T17:30:00Z'),
      runAt('agg', '2026-11-13T17:31:00Z'),
      runAt('year', '2026-11-13T18:30:00Z'),
      runAt('year', '2026-11-13T18:31:00Z'),
      runAt('share', '2026-11-13T19:30:00Z'),
      runAt('share', '2026-11-13T19:31:00Z'),
    ];
    // The slice hour holds one query that is not a probe. The usual cost of a query is 20 CU seconds / 12 queries.
    const hours = [hour(-1, { cuSeconds: 30, operations: 2 }), hour(0, { cuSeconds: 60, operations: 3 }), hour(1, { cuSeconds: 120, operations: 2 })];
    const controlHours = [hour(-3, { cuSeconds: 10 }), hour(-2, { cuSeconds: 10 })];
    const result = success(computeProbeCosts(plan, runs, { hours, controlHours }));
    const usual = 20 / 12;

    expect(result.tiers.map((t) => [t.tier, t.executions, t.basis])).toEqual([
      ['aggregate', 2, 'item-hour'],
      ['slice', 2, 'item-hour'],
      ['ratio', 2, 'item-hour'],
    ]);
    const means = [30 / 2, (60 - usual) / 2, 120 / 2];
    result.tiers.forEach((tier, i) => {
      expect(tier.meanCuSeconds).toBeCloseTo(means[i], 9);
      // Durations: median 0.5 x mean, P90 2 x mean, times the 1.25 tail factor.
      expect(tier.lowCuSeconds).toBeCloseTo(means[i] * 0.5, 9);
      expect(tier.highCuSeconds).toBeCloseTo(means[i] * 2.5, 9);
    });
    const mixtureMean = (210 - usual) / 6;
    expect(result.mixtureMedianCuSeconds).toBeCloseTo(mixtureMean * 0.5, 9);
    expect(result.mixtureP95CuSeconds).toBeCloseTo(mixtureMean * 2.5, 9);
    const text = result.caveats.join('\n');
    expect(text).not.toMatch(/same hour/);
    expect(text).toMatch(/Low and high of a tier are estimated/);
    expect(text).toMatch(/The other queries of the probe hour \(1\) were counted/);
  });

  it('measures the mixture only when a tier hour was no busier than the usual traffic', () => {
    const runs = [
      runAt('agg', '2026-11-13T17:30:00Z'),
      runAt('agg', '2026-11-13T17:31:00Z'),
      runAt('year', '2026-11-13T18:30:00Z'),
      runAt('year', '2026-11-13T18:31:00Z'),
      runAt('share', '2026-11-13T19:30:00Z'),
      runAt('share', '2026-11-13T19:31:00Z'),
    ];
    // Usual cost: 10 CU seconds a query. The ratio hour holds 3 other queries, which would use 30 of its 20.
    const hours = [hour(-1, { cuSeconds: 40, operations: 2 }), hour(0, { cuSeconds: 60, operations: 2 }), hour(1, { cuSeconds: 20, operations: 5 })];
    const result = success(computeProbeCosts(PLAN, runs, { hours, controlHours: [hour(-3, { cuSeconds: 60, operations: 6 })] }));
    expect(result.tiers).toEqual([]);
    expect(result.mixtureMedianCuSeconds).toBeGreaterThan(0);
    expect(result.caveats.join('\n')).toMatch(/at least one tier was no busier than the usual traffic/);
  });

  it('reports a single tier even when all its executions share one hour', () => {
    const plan = planOf([
      { id: 'a', tier: 'slice', weight: 0.5 },
      { id: 'b', tier: 'slice', weight: 0.5 },
    ]);
    const runs = [run('a', 0, 10, true, plan), run('a', 20, 30, true, plan), run('b', 40, 50, true, plan), run('b', 60, 70, true, plan)];
    const result = success(computeProbeCosts(plan, runs, { hours: [hour(0, { cuSeconds: 80, operations: 4 })] }));
    expect(result.tiers).toEqual([{ tier: 'slice', executions: 4, meanCuSeconds: 20, lowCuSeconds: 10, highCuSeconds: 50, basis: 'item-hour' }]);
    expect(result.caveats.join('\n')).not.toMatch(/every execution counts equally/);
  });

  it('returns no tiers when two tiers share only some of their hours', () => {
    const runs = [
      runAt('agg', '2026-11-13T18:10:00Z'),
      runAt('agg', '2026-11-13T18:20:00Z'),
      runAt('year', '2026-11-13T18:30:00Z'),
      runAt('year', '2026-11-13T18:40:00Z'),
      runAt('share', '2026-11-13T19:10:00Z'),
      runAt('share', '2026-11-13T19:20:00Z'),
    ];
    const result = success(computeProbeCosts(PLAN, runs, { hours: [hour(0, { operations: 4 }), hour(1, { operations: 2 })] }));
    expect(result.tiers).toEqual([]);
    expect(result.caveats.join('\n')).toMatch(/same hour/);
  });

  it('counts the hours an execution touches when it crosses an hour boundary', () => {
    const plan = planOf([{ id: 'a', tier: 'aggregate', weight: 1 }], 1);
    const crossing = { ...runAt('a', '2026-11-13T17:59:58Z', 5, plan) };
    const withBoth = success(computeProbeCosts(plan, [crossing], { hours: [hour(-1, { cuSeconds: 3, operations: 1 }), hour(0, { cuSeconds: 7, operations: 1 })] }));
    expect(withBoth.tiers[0]).toMatchObject({ executions: 1, meanCuSeconds: 10 });
    const withOne = success(computeProbeCosts(plan, [crossing], { hours: [hour(0, { cuSeconds: 7, operations: 1 })] }));
    expect(withOne.tiers[0]).toMatchObject({ executions: 1, meanCuSeconds: 7 });
  });

  describe('control hours', () => {
    const run6 = (controlHours: HourRow[]) => success(computeProbeCosts(PLAN, SIX, { hours: [probeHour], controlHours }));
    // The probe hour holds 8 queries, 6 of them probes, so 2 others.
    const median = (cu: number) => (cu / 6) * (800 / 1500);

    it('add the CU and the operations of the query rows of an hour, whatever their operation name', () => {
      const result = run6([
        hour(-2, { cuSeconds: 10, operations: 4 }),
        hour(-2, { cuSeconds: 6, operations: 2, operation: 'DAX query' }),
        hour(-1, { cuSeconds: 2, operations: 2 }),
      ]);
      // 18 CU seconds over 8 queries: 2.25 each, so the 2 other queries cost 4.5.
      expect(result.mixtureMedianCuSeconds).toBeCloseTo(median(100 - 4.5), 9);
    });

    it('ignore hours that hold probes, other items and operations that are not queries', () => {
      const result = run6([
        hour(-1, { cuSeconds: 20, operations: 5 }),
        hour(0, { cuSeconds: 1_000, operations: 1_000 }),
        hour(-2, { cuSeconds: 1_000, operations: 1, itemId: '11111111-2222-3333-4444-555555555555', itemName: 'Another model' }),
        hour(-3, { cuSeconds: 1_000, operations: 1, operation: 'Refresh' }),
      ]);
      expect(result.mixtureMedianCuSeconds).toBeCloseTo(median(100 - 2 * 4), 9);
    });

    it('count the other queries of the probe hour, not the hours', () => {
      // An hour without queries in between changes nothing: only the cost per query counts.
      const usual = [hour(-3, { cuSeconds: 30, operations: 10 })];
      const withIdleHours = [...usual, hour(-2, { cuSeconds: 0, operations: 0 }), hour(-1, { cuSeconds: 0, operations: 0 })];
      expect(run6(withIdleHours)).toEqual(run6(usual));
    });

    it('does not report a zero when the probe hour was no busier than the other queries usually are', () => {
      const result = pending(computeProbeCosts(PLAN, SIX, { hours: [probeHour], controlHours: [hour(-1, { cuSeconds: 500, operations: 5 })] }));
      expect(result.code).toBe('inconclusive');
      expect(result.message).toMatch(/used no more CU \(100\.0 CU seconds for 8 queries\) than the other queries of the model usually use \(200\.0 CU seconds\)/);
      expect(result.remedy).toMatch(/few other people use the model/);
      expect(result.remedy).toMatch(/model’s own history/);
    });

    it('measures a busy model whose hours differ a lot, which the usual CU of an hour could not (read live on 2026-11-14)', () => {
      // Probe hour: 43.57 CU seconds and 19 queries. The hours before used 96 to 1,411 CU seconds each, 630 on average.
      const probes = hour(0, { cuSeconds: 43.57, operations: 19, p50DurationMs: 0, p90DurationMs: 0, avgDurationMs: 0 });
      const before = [
        hour(-6, { cuSeconds: 95.84, operations: 236 }),
        hour(-5, { cuSeconds: 94.51, operations: 220 }),
        hour(-4, { cuSeconds: 330.7, operations: 662 }),
        hour(-3, { cuSeconds: 1195.82, operations: 1040 }),
        hour(-2, { cuSeconds: 655.15, operations: 819 }),
        hour(-1, { cuSeconds: 1410.78, operations: 1215 }),
      ];
      const result = success(computeProbeCosts(PLAN, SIX, { hours: [probes], controlHours: before }));
      const usual = 3782.8 / 4192;
      // 13 of the 19 queries are not probes.
      expect(result.mixtureMedianCuSeconds).toBeCloseTo((43.57 - 13 * usual) / 6, 2);
      expect(result.mixtureMedianCuSeconds).toBeGreaterThan(1);
    });

    it('subtract the other queries of every probe hour', () => {
      const plan = planOf([{ id: 'a', tier: 'aggregate', weight: 1 }], 2);
      const runs = [runAt('a', '2026-11-13T17:10:00Z', 10, plan), runAt('a', '2026-11-13T18:10:00Z', 10, plan)];
      const result = success(
        computeProbeCosts(plan, runs, {
          hours: [hour(-1, { cuSeconds: 30, operations: 3 }), hour(0, { cuSeconds: 50, operations: 3 })],
          controlHours: [hour(-3, { cuSeconds: 10, operations: 5 })],
        })
      );
      // 6 queries, 2 of them probes: the 4 others cost 2 CU seconds each.
      expect(result.tiers[0]).toMatchObject({ executions: 2, meanCuSeconds: (80 - 4 * 2) / 2 });
    });
  });

  describe('which hour rows count', () => {
    const cost = (hours: HourRow[]) => success(computeProbeCosts(PLAN, SIX, { hours }));

    it('match the item by id in any letter case, with or without braces', () => {
      const base = cost([probeHour]).mixtureMedianCuSeconds;
      for (const itemId of [MODEL_ID, MODEL_ID.toUpperCase(), `{${MODEL_ID}}`, ` ${MODEL_ID} `]) {
        expect(cost([{ ...probeHour, itemId }]).mixtureMedianCuSeconds).toBe(base);
      }
    });

    it('match by name only when the row has no id', () => {
      expect(cost([{ ...probeHour, itemId: '', itemName: MODEL_NAME.toLowerCase() }]).mixtureP95CuSeconds).toBeGreaterThan(0);
      expect(pending(computeProbeCosts(PLAN, SIX, { hours: [{ ...probeHour, itemId: '', itemName: 'Another model' }] })).code).toBe('pending-refresh');
    });

    it('do not take an item with the same name but another id', () => {
      const other = { ...probeHour, itemId: '11111111-2222-3333-4444-555555555555' };
      expect(pending(computeProbeCosts(PLAN, SIX, { hours: [other] })).code).toBe('pending-refresh');
    });

    it('add the query operations of the hour, and leave out the others', () => {
      const result = cost([probeHour, { ...probeHour, operation: 'DAX query', cuSeconds: 20, operations: 1 }, { ...probeHour, operation: 'Refresh', cuSeconds: 500 }]);
      expect(result.mixtureMedianCuSeconds).toBeLessThan(cost([probeHour]).mixtureMedianCuSeconds + 20);
      expect(result.mixtureMedianCuSeconds).toBeGreaterThan(cost([probeHour]).mixtureMedianCuSeconds);
    });

    it('count an hour that was fetched twice once', () => {
      expect(cost([probeHour, { ...probeHour }, { ...probeHour, operations: 3 }])).toEqual(cost([probeHour]));
    });

    it('ignore rows with a CU that is negative or not a number, or a time that cannot be read', () => {
      const bad = [{ ...probeHour, cuSeconds: -5 }, { ...probeHour, cuSeconds: Number.NaN }, { ...probeHour, hourStartUtc: 'later' }];
      expect(pending(computeProbeCosts(PLAN, SIX, { hours: bad })).code).toBe('pending-refresh');
    });

    it('read an hour start without a zone as UTC, and floor it to the hour', () => {
      const result = cost([{ ...probeHour, hourStartUtc: '2026-11-13T18:00:00' }, { ...probeHour, operation: 'Query ', hourStartUtc: '2026-11-13T18:30:00Z', cuSeconds: 4, operations: 0 }]);
      expect(result.mixtureMedianCuSeconds).toBeGreaterThan(0);
    });
  });

  describe('the estimate of the spread', () => {
    const mean = 100 / 6;
    const spreadOf = (patch: Partial<HourRow>) => success(computeProbeCosts(PLAN, SIX, { hours: [hour(0, { cuSeconds: 100, operations: 6, ...patch })] }));

    it('uses the duration percentiles and a 1.25 tail factor', () => {
      const result = spreadOf({ p50DurationMs: 400, p90DurationMs: 1600, avgDurationMs: 800 });
      expect(result.mixtureMedianCuSeconds).toBeCloseTo(mean * 0.5, 9);
      expect(result.mixtureP95CuSeconds).toBeCloseTo(mean * 2 * 1.25, 9);
    });

    it('never puts the median above the mean or the P95 below it', () => {
      const result = spreadOf({ p50DurationMs: 3000, p90DurationMs: 200, avgDurationMs: 1000 });
      expect(result.mixtureMedianCuSeconds).toBeCloseTo(mean, 9);
      expect(result.mixtureP95CuSeconds).toBeCloseTo(mean, 9);
    });

    it('rests on the tail factor alone when the durations are missing, and says so', () => {
      const result = spreadOf({ p50DurationMs: 0, p90DurationMs: 0, avgDurationMs: 0 });
      expect(result.mixtureMedianCuSeconds).toBeCloseTo(mean, 9);
      expect(result.mixtureP95CuSeconds).toBeCloseTo(mean * 1.25, 9);
      expect(result.caveats.join('\n')).toMatch(/duration percentiles were missing/);
    });

    it('weights the durations of each hour by its operations', () => {
      const result = success(
        computeProbeCosts(PLAN, SIX, {
          hours: [
            hour(0, { cuSeconds: 60, operations: 4, p50DurationMs: 100, p90DurationMs: 200, avgDurationMs: 200 }),
            hour(0, { operation: 'DAX query', cuSeconds: 40, operations: 2, p50DurationMs: 400, p90DurationMs: 800, avgDurationMs: 400 }),
          ],
        })
      );
      // Median 100/200 x 4 + 400/400 x 2 is not what is used: the percentiles are averaged first.
      const p50 = (100 * 4 + 400 * 2) / 6;
      const avg = (200 * 4 + 400 * 2) / 6;
      expect(result.mixtureMedianCuSeconds).toBeCloseTo(mean * (p50 / avg), 9);
    });

    it('averages the rows of an hour that counts no operation', () => {
      const runs = [
        runAt('agg', '2026-11-13T17:30:00Z'),
        runAt('agg', '2026-11-13T17:31:00Z'),
        runAt('year', '2026-11-13T18:30:00Z'),
        runAt('year', '2026-11-13T18:31:00Z'),
        runAt('share', '2026-11-13T19:30:00Z'),
        runAt('share', '2026-11-13T19:31:00Z'),
      ];
      const result = success(
        computeProbeCosts(PLAN, runs, {
          hours: [
            hour(-1, { cuSeconds: 20, operations: 0, p50DurationMs: 400, p90DurationMs: 1600, avgDurationMs: 800 }),
            hour(0, { cuSeconds: 40, operations: 3 }),
            hour(1, { cuSeconds: 60, operations: 3 }),
          ],
        })
      );
      expect(result.tiers[0]).toMatchObject({ tier: 'aggregate', meanCuSeconds: 10, lowCuSeconds: 5, highCuSeconds: 25 });
    });
  });

  describe('when the Capacity Metrics model has not caught up', () => {
    // The probes ended about 18:07 UTC: ten minutes later the data may still be on its way.
    const FRESH = { now: T0 + 10 * 60_000 };
    // An hour and a half later what is not there was never recorded.
    const SETTLED = { now: T0 + 90 * 60_000 };

    it.each([
      ['no hour rows at all', { hours: [] as HourRow[] }],
      ['only an hour without probes', { hours: [hour(-2)] }],
      ['only refreshes in the probe hour', { hours: [hour(0, { operation: 'Refresh' })] }],
      ['only another item in the probe hour', { hours: [hour(0, { itemId: '11111111-2222-3333-4444-555555555555' })] }],
      ['a probe hour with fewer than 60% of the probe queries', { hours: [hour(0, { operations: 3 })] }],
    ])('is pending with %s', (_name, data) => {
      const result = pending(computeProbeCosts(PLAN, SIX, data, FRESH));
      expect(result.code).toBe('pending-refresh');
      expect(result.remedy).toMatch(/15 to 60 minutes/);
    });

    it('says how many probe queries it saw, and that very light queries are not all recorded', () => {
      const message = pending(computeProbeCosts(PLAN, SIX, { hours: [hour(0, { operations: 3 })] }, FRESH)).message;
      expect(message).toMatch(/Only 3 of 6 probe queries/);
      expect(message).toMatch(/only queries that last about 16 ms or more/);
    });

    it('accepts 60% of the probe queries, since 4 of 6 is enough', () => {
      expect(success(computeProbeCosts(PLAN, SIX, { hours: [hour(0, { operations: 4 })] }, FRESH)).ok).toBe(true);
    });

    it('takes a low share as it is once the data has had an hour, and says what that means', () => {
      const result = success(computeProbeCosts(PLAN, SIX, { hours: [hour(0, { cuSeconds: 12, operations: 3 })] }, SETTLED));
      // 12 CU seconds over the 6 probes sent, not over the 3 that were recorded.
      expect(result.mixtureMeanCuSeconds).toBeCloseTo(2, 9);
      expect(result.caveats.join('\n')).toMatch(/Only 3 of 6 probe queries are recorded as operations: Fabric records only queries that last about 16 ms or more/);
    });

    it('stays pending when nothing at all was recorded, however old the probes are', () => {
      expect(pending(computeProbeCosts(PLAN, SIX, { hours: [hour(0, { cuSeconds: 0, operations: 0 })] }, SETTLED)).code).toBe('pending-refresh');
    });

    it('takes the service’s load of an idle model out of the probe hour, and says so', () => {
      const probeHour = hour(0, { cuSeconds: 18, operations: 7 });
      const load = { itemId: MODEL_ID, startUtc: at(-2), cuSeconds: 6, durationSeconds: 1, status: 'Success', user: 'Power BI Service' };
      const own = { itemId: MODEL_ID, startUtc: at(30), cuSeconds: 3, durationSeconds: 1, status: 'Success', user: 'admin@contoso.com' };
      const withLoad = success(computeProbeCosts(PLAN, SIX, { hours: [probeHour], heavy: [load, own] }, FRESH));
      // 18 CU seconds minus the 6 of the load, over the 6 probes; the heavy probe of the user stays in.
      expect(withLoad.mixtureMeanCuSeconds).toBeCloseTo(2, 9);
      expect(withLoad.caveats.join('\n')).toMatch(/The service loaded the model in the probe hour \(one operation, 6\.0 CU seconds\)/);
      expect(success(computeProbeCosts(PLAN, SIX, { hours: [probeHour] }, FRESH)).mixtureMeanCuSeconds).toBeCloseTo(3, 9);
    });

    it('leaves out the executions that ran in an hour without data, and says so', () => {
      const runs = [
        runAt('agg', '2026-11-13T17:30:00Z'),
        runAt('agg', '2026-11-13T18:30:00Z'),
        runAt('year', '2026-11-13T18:31:00Z'),
        runAt('year', '2026-11-13T18:32:00Z'),
      ];
      const result = success(computeProbeCosts(PLAN, runs, { hours: [hour(0, { cuSeconds: 90, operations: 3 })] }));
      expect(result.caveats.join('\n')).toMatch(/1 of 4 executions ran in an hour with no data yet and are left out/);
      expect(result.mixtureMedianCuSeconds).toBeLessThanOrEqual(30);
    });
  });

  describe('which source wins', () => {
    const hours = [probeHour];

    it('uses the operations when they match at least 60% of the executions', () => {
      const result = success(computeProbeCosts(PLAN, SIX, { operations: SIX_OPS.slice(0, 4), hours }));
      expect(result.tiers.every((t) => t.basis === 'item-operation')).toBe(true);
    });

    it('falls back to the hours when fewer operations match', () => {
      const result = success(computeProbeCosts(PLAN, SIX, { operations: SIX_OPS.slice(0, 3), hours, controlHours: control }));
      expect(result.tiers).toEqual([]);
      expect(result.caveats.join('\n')).toMatch(/hourly totals/);
    });

    it('falls back to the hours when there are no operations, for example because the detail table is empty', () => {
      expect(success(computeProbeCosts(PLAN, SIX, { operations: [], hours })).caveats.join('\n')).toMatch(/hourly totals/);
    });

    it('is pending when neither source has enough', () => {
      expect(pending(computeProbeCosts(PLAN, SIX, { operations: SIX_OPS.slice(0, 3), hours: [] })).message).toMatch(/Only 3 of 6/);
    });
  });
});

describe('size of the results', () => {
  it('stays small for the result with the most caveats of each source', () => {
    const everything = success(
      computeProbeCosts(PLAN, SIX, {
        hours: [hour(0, { cuSeconds: 100, operations: 40, p50DurationMs: 0, p90DurationMs: 0, avgDurationMs: 0 })],
        controlHours: [hour(-1, { cuSeconds: 6, operations: 6 })],
      })
    );
    expect(everything.caveats.length).toBeGreaterThan(8);
    expect(JSON.stringify(everything).length).toBeLessThan(8 * 1024);

    const call = [run('agg', 0), run('year', 0), run('share', 0), run('agg', 0), run('year', 90), run('share', 90)];
    const operations = success(computeProbeCosts(PLAN, call, { operations: [op(0.5, 1), op(0.5, 2), op(0.5, 3), op(0.5, 4)] }));
    expect(operations.caveats.length).toBeGreaterThan(6);
    expect(JSON.stringify(operations).length).toBeLessThan(8 * 1024);
  });
});
