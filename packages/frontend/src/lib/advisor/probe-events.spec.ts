import { describe, expect, it } from 'vitest';

import { MAX_OPERATIONS_SPAN_MS, operationsWindowProblem } from '@rayfin-app/shared';

import { EVENTS_AUTO_CHECKS_MS } from '@/hooks/use-advisor';
import type { EventOperation } from '@/lib/flow/events-source';

import { ProbeCostResultSchema, type QueryTier } from './contracts';
import { usableRuns } from './probe-costs';
import { EVENTS_SETTLED_MS, computeProbeCostsFromEvents, eventsProbeWindow, matchEventOperations } from './probe-events';
import { buildProbePlan, type ProbeExecution, type ProbePlan } from './probes';

const MODEL_ID = '5d1f0c2e-aaaa-4bbb-8ccc-0123456789ab';

function planOf(specs: { id: string; tier: QueryTier; weight: number }[], repeats = 2): ProbePlan {
  const built = buildProbePlan(
    {
      modelArtifactId: MODEL_ID,
      modelName: 'Sales model',
      repeats,
      patterns: specs.map((s, i) => ({ id: s.id, tier: s.tier, description: s.id, dax: `EVALUATE ROW("p${i}", SUM(Sales[Amount]) + ${i})`, weight: s.weight })),
    },
    new Date('2026-11-18T13:00:00Z')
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

const T0 = Date.UTC(2026, 10, 18, 13, 21, 0);
const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString();

/** A probe that was sent at `start` seconds and answered `seconds` later. */
function run(patternId: string, start: number, seconds = 1.5, ok: boolean | null = true): ProbeExecution {
  const pattern = PLAN.patterns.find((p) => p.id === patternId);
  if (!pattern) throw new Error(`no pattern ${patternId}`);
  return { patternId, tier: pattern.tier, startedAt: at(start), endedAt: at(start + seconds), ok };
}

/** The operation the capacity recorded for a query that started `start` seconds after T0. */
const op = (start: number, cuSeconds: number): EventOperation => ({ startMs: T0 + start * 1000, durationMs: 16, cuSeconds, delayMs: 0 });

// Six probes, one every 3 seconds, as the runner sends them: the first takes the model's load before its query.
const SIX = [run('agg', 0, 2), run('agg', 3), run('year', 6), run('year', 9), run('share', 12), run('share', 15)];
const SIX_OPS = [op(0.2, 8.256), op(1.3, 0.256), op(3.4, 0.496), op(6.2, 0.256), op(9.3, 0.752), op(12.2, 0.256), op(15.3, 0.496)];

const SETTLED = T0 + 16_500 + EVENTS_SETTLED_MS + 1_000;
const SOON = T0 + 16_500 + 25_000;

// Six probes that return many rows, ten seconds apart. In a test a result of 5,000 rows made two operations in every run:
// a small one as the call started and a bigger one about three seconds later. The first run also takes the model's load.
const LARGE = [run('agg', 0, 7), run('agg', 10, 7), run('year', 20, 7), run('year', 30, 7), run('share', 40, 7), run('share', 50, 7)];
const LARGE_OPS = [op(0.2, 8.256), op(1.3, 0.256), ...[10, 20, 30, 40, 50].flatMap((start) => [op(start - 0.4, 0.256), op(start + 2.9, 1.248)])];
const LARGE_SETTLED = T0 + 57_000 + EVENTS_SETTLED_MS + 1_000;

function success(result: unknown) {
  const parsed = ProbeCostResultSchema.parse(result);
  if (!parsed.ok) throw new Error(`expected a cost, got ${parsed.code}: ${parsed.message}`);
  return parsed;
}

describe('eventsProbeWindow', () => {
  it('reads from a little before the first query was sent to a little after the last one answered', () => {
    const window = eventsProbeWindow(SIX);
    expect(window).toEqual({ fromUtc: at(-15), toUtc: new Date(T0 + 16_500 + 15_000 + 1).toISOString() });
  });

  it('is null with no usable time, and for runs that span more than the function reads at once', () => {
    expect(eventsProbeWindow([])).toBeNull();
    expect(eventsProbeWindow([{ startedAt: 'not a time', endedAt: null }])).toBeNull();
    expect(eventsProbeWindow([{ startedAt: at(0), endedAt: at(7 * 3600) }])).toBeNull();
  });

  it('takes the start as the end of a query that has not answered', () => {
    expect(eventsProbeWindow([{ startedAt: at(0), endedAt: null }])).toEqual({ fromUtc: at(-15), toUtc: new Date(T0 + 15_001).toISOString() });
  });

  it('is a window the function reads, for the longest run it takes, at the last of the reads the app makes by itself', () => {
    // The function refuses a window that starts more than 24 hours before its clock or ends more than 5 minutes after it.
    const longest = MAX_OPERATIONS_SPAN_MS / 1000 - 31;
    const window = eventsProbeWindow([{ startedAt: at(0), endedAt: at(longest) }]);
    if (window === null) throw new Error('the longest run the function takes must have a window');
    const lastRead = T0 + longest * 1000 + Math.max(...EVENTS_AUTO_CHECKS_MS);
    expect(operationsWindowProblem(window, lastRead)).toBeNull();
  });
});

describe('matchEventOperations', () => {
  const runs = usableRuns(PLAN, SIX);

  it('gives each run the operation that started in its call, and takes the model load out of the first', () => {
    const match = matchEventOperations(runs, SIX_OPS);
    expect(match.cus).toEqual([0.256, 0.496, 0.256, 0.752, 0.256, 0.496]);
    expect(match.loads.map((load) => load.cuSeconds)).toEqual([8.256]);
    expect(match.others).toBe(0);
    expect(match.multiple).toBe(0);
  });

  it('keeps every operation of a run after the first, because only the first can follow an idle spell: a query that returns many rows makes two', () => {
    const match = matchEventOperations(usableRuns(PLAN, LARGE), LARGE_OPS);
    expect(match.cus).toEqual([0.256, 1.504, 1.504, 1.504, 1.504, 1.504]);
    expect(match.loads.map((load) => load.cuSeconds)).toEqual([8.256]);
    expect(match.multiple).toBe(5);
    expect(match.others).toBe(0);
  });

  it('takes the runs in the order they started, whatever the order they are given in, for the one that can follow the load', () => {
    const shuffled = [...LARGE].reverse();
    const match = matchEventOperations(usableRuns(PLAN, shuffled), LARGE_OPS);
    expect(match.loads.map((load) => load.cuSeconds)).toEqual([8.256]);
    expect([...match.cus].sort()).toEqual([0.256, 1.504, 1.504, 1.504, 1.504, 1.504]);
  });

  it('leaves a run with no operation null, and counts the operations of other people', () => {
    const match = matchEventOperations(runs, [op(1.3, 0.256), op(60, 3), op(61, 4)]);
    expect(match.cus).toEqual([0.256, null, null, null, null, null]);
    expect(match.others).toBe(2);
  });

  it('puts an operation that started a little before its call on the nearest run, within the clocks’ tolerance', () => {
    const match = matchEventOperations(runs, [op(-3, 1), op(3 - 2, 2)]);
    expect(match.cus[0]).toBe(2);
    expect(match.loads.map((load) => load.cuSeconds)).toEqual([1]);
    expect(matchEventOperations(runs, [op(-9, 1)]).others).toBe(1);
  });
});

describe('computeProbeCostsFromEvents', () => {
  it('measures each query on its own operation: the mean at the weights of the plan, the median and P95 from the queries', () => {
    const result = success(computeProbeCostsFromEvents(PLAN, SIX, SIX_OPS, { now: SETTLED }));
    expect(result.source).toBe('events');
    expect(result.queries).toBe(6);
    const mean = (0.256 + 0.496) / 2 * 0.5 + (0.256 + 0.752) / 2 * 0.3 + (0.256 + 0.496) / 2 * 0.2;
    expect(result.mixtureMeanCuSeconds).toBeCloseTo(mean, 6);
    expect(result.tiers.map((t) => [t.tier, t.executions, t.basis])).toEqual([
      ['aggregate', 2, 'item-operation'],
      ['slice', 2, 'item-operation'],
      ['ratio', 2, 'item-operation'],
    ]);
    expect(result.tiers.find((t) => t.tier === 'slice')).toMatchObject({ meanCuSeconds: 0.504, lowCuSeconds: 0.256, highCuSeconds: 0.752 });
    expect(result.mixtureP95CuSeconds).toBeGreaterThanOrEqual(result.mixtureMedianCuSeconds);
  });

  it('says the model load was taken out, that the events need no refresh, and keeps the caveats that hold for any source', () => {
    const { caveats } = success(computeProbeCostsFromEvents(PLAN, SIX, SIX_OPS, { now: SETTLED }));
    expect(caveats[0]).toContain('there is no refresh to wait for');
    expect(caveats.some((c) => c.includes('loaded the model before the first probe (1 operation, 8.256 CU seconds)'))).toBe(true);
    expect(caveats.some((c) => c.includes('The probes ran as one user'))).toBe(true);
    expect(caveats.join(' ')).not.toContain('Capacity Metrics app lags');
    expect(caveats.join(' ')).not.toContain('more than one operation');
  });

  it('adds up the operations of a query that made several, and says how many did, so that a result of many rows is not counted short', () => {
    const result = success(computeProbeCostsFromEvents(PLAN, LARGE, LARGE_OPS, { now: LARGE_SETTLED }));
    expect(result.queries).toBe(6);
    expect(result.tiers.find((t) => t.tier === 'slice')).toMatchObject({ meanCuSeconds: 1.504, lowCuSeconds: 1.504, highCuSeconds: 1.504 });
    expect(result.tiers.find((t) => t.tier === 'aggregate')).toMatchObject({ meanCuSeconds: 0.88, lowCuSeconds: 0.256, highCuSeconds: 1.504 });
    expect(result.caveats.some((c) => c.includes('5 probe queries made more than one operation') && c.includes('their CU seconds are added up'))).toBe(true);
    expect(result.caveats.some((c) => c.includes('loaded the model before the first probe (1 operation, 8.256 CU seconds)'))).toBe(true);
  });

  it('is pending while the events have not all arrived, and asks again by itself', () => {
    const result = computeProbeCostsFromEvents(PLAN, SIX, [op(1.3, 0.256), op(3.4, 0.496)], { now: SOON });
    expect(result).toMatchObject({ ok: false, code: 'pending-refresh', source: 'events' });
    expect(result.ok === false && result.message).toContain('2 of 6 probe queries show in the capacity events so far');
    expect(computeProbeCostsFromEvents(PLAN, SIX, [], { now: SOON })).toMatchObject({ ok: false, code: 'pending-refresh' });
  });

  it('takes what is there once a minute and a half has passed, and says the lighter queries are not recorded', () => {
    const some = SIX_OPS.slice(0, 3);
    const result = success(computeProbeCostsFromEvents(PLAN, SIX, some, { now: SETTLED }));
    expect(result.queries).toBe(2);
    expect(result.caveats.some((c) => c.includes('4 probe queries of 6 are not recorded as an operation'))).toBe(true);
    expect(result.caveats.some((c) => c.includes('could not be matched to an operation and are left out'))).toBe(true);
  });

  it('is inconclusive when nothing of the model was recorded long after the run, and points to the accelerator', () => {
    const result = computeProbeCostsFromEvents(PLAN, SIX, [], { now: SETTLED });
    expect(result).toMatchObject({ ok: false, code: 'inconclusive', source: 'events' });
    expect(result.ok === false && result.remedy).toContain('collecting events');
    expect(result.ok === false && result.remedy).toContain('catches up');
  });

  it('counts the other queries of the model and a cut-short read, and never counts a query that failed', () => {
    const result = success(computeProbeCostsFromEvents(PLAN, SIX, [...SIX_OPS, op(40, 9)], { now: SETTLED, truncated: true }));
    expect(result.caveats.some((c) => c.includes('1 other query on the model ran in the same minutes and is not counted'))).toBe(true);
    expect(result.caveats.some((c) => c.includes('only the oldest were read'))).toBe(true);

    const failed = [run('agg', 0, 2, false), run('agg', 3, 1.5, false)];
    expect(computeProbeCostsFromEvents(PLAN, failed, SIX_OPS, { now: SETTLED })).toMatchObject({ ok: false, code: 'error' });
    expect(computeProbeCostsFromEvents(PLAN, [], SIX_OPS)).toMatchObject({ ok: false, code: 'no-plan' });
  });

  it('says, when the clock of the browser is a noticeable way from Azure’s, by how much the times were moved, and is silent when it is not', () => {
    const ahead = success(computeProbeCostsFromEvents(PLAN, SIX, SIX_OPS, { now: SETTLED, clockOffsetMs: 1_060 }));
    expect(ahead.caveats.some((c) => c.includes('The clock of this browser is 1.1 s ahead of Azure’s'))).toBe(true);
    const behind = success(computeProbeCostsFromEvents(PLAN, SIX, SIX_OPS, { now: SETTLED, clockOffsetMs: -2_000 }));
    expect(behind.caveats.some((c) => c.includes('The clock of this browser is 2 s behind Azure’s'))).toBe(true);
    for (const offset of [0, 300, -499]) {
      const quiet = success(computeProbeCostsFromEvents(PLAN, SIX, SIX_OPS, { now: SETTLED, clockOffsetMs: offset }));
      expect(quiet.caveats.join(' ')).not.toContain('The clock of this browser');
    }
    expect(success(computeProbeCostsFromEvents(PLAN, SIX, SIX_OPS, { now: SETTLED })).caveats.join(' ')).not.toContain('The clock of this browser');
  });
});
