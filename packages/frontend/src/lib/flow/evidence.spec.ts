import { describe, expect, it } from 'vitest';

import type { CapacityBaseline } from '@/lib/advisor/contracts';

import { daxSourceOf, evidenceFor, sameDax, type AgentCost, type CostValues, type EvidenceInput, type ModelCost } from './evidence';
import type { Burst, Calibration } from './history';

const BURST: Burst = { unit: 'hour', hours: 4, queries: 692, share: 0.7, fromUtc: '2026-11-12T20:00:00.000Z', meanInside: 0.01, meanOutside: 1.2, outsideQueries: 289 };

const calibration = (over: { agent?: Partial<Calibration['agent']>; dax?: Partial<Calibration['dax']> } = {}): Calibration => ({
  agent: { sufficiency: 'enough', cuSeconds: 4389.4, requests: 205, agents: 4, range: { min: 1677, max: 8817 }, ...over.agent },
  dax: { sufficiency: 'enough', mean: 0.61, queries: 156, cuSeconds: 95.2, p95: null, p95Exact: false, heaviest: null, heavy: null, burst: null, withoutUser: null, ...over.dax },
});

const baseline = (flags: string[] = [], days = 14) =>
  ({ window: { from: '', to: '', days }, quality: { flags } }) as unknown as CapacityBaseline;

const HISTORY: CostValues = { daxCuMedian: 0.229, daxCuP95: 2.29 };
/** What a model's cost holds when nobody gave it a number: nothing. */
const EMPTY: CostValues = { daxCuMedian: 0, daxCuP95: 0 };
/** A number the admin typed. */
const TYPED: CostValues = { daxCuMedian: 3, daxCuP95: 30 };

/** A model the flow wrote the history into, and nobody touched since. */
const model = (over: Partial<ModelCost> = {}): ModelCost => ({
  calibration: calibration(),
  applied: true,
  basis: 'average',
  reference: HISTORY,
  current: HISTORY,
  ...over,
});

/** The data agent's own cost: not counted, which is how a plan starts. */
const NOT_COUNTED: AgentCost = { counted: false, cuSeconds: 0, calibration: null };
const counted = (cuSeconds: number | null, over: Partial<AgentCost> = {}): AgentCost => ({
  counted: true,
  cuSeconds,
  calibration: calibration().agent,
  ...over,
});

const input = (over: Partial<EvidenceInput> = {}): EvidenceInput => ({
  baselinePreset: 'custom',
  load: { source: 'capacity-metrics', stale: false },
  loadBaseline: baseline(),
  imported: null,
  evidence: 'L2',
  advisorMark: false,
  acceptThin: false,
  models: [model()],
  agent: NOT_COUNTED,
  handCostTyped: false,
  pilot: null,
  ...over,
});

/** A model nothing was written for: its cost is empty, as it starts. */
const untouched = (over: Partial<ModelCost> = {}) => model({ applied: false, reference: EMPTY, current: EMPTY, ...over });

describe('sameDax', () => {
  it('compares to the precision the flow writes', () => {
    expect(sameDax(HISTORY, { ...HISTORY, daxCuMedian: 0.2290004 })).toBe(true);
    expect(sameDax(HISTORY, { ...HISTORY, daxCuMedian: 0.229001 })).toBe(false);
    expect(sameDax(HISTORY, { ...HISTORY, daxCuP95: 2.3 })).toBe(false);
  });
});

describe('evidenceFor: load', () => {
  it('reads the length and the gaps of the reading the flow made', () => {
    expect(evidenceFor(input()).load).toEqual({ kind: 'read', source: 'capacity-metrics', stale: false, sparse: false, windowDays: 14 });
    expect(evidenceFor(input({ loadBaseline: baseline(['sparse'], 9) })).load).toMatchObject({ sparse: true, windowDays: 9 });
    expect(evidenceFor(input({ loadBaseline: null, load: { source: 'fuam', stale: true } })).load).toEqual({ kind: 'read', source: 'fuam', stale: true, sparse: false, windowDays: 14 });
  });

  it('describes a load set in the import dialog by that import, not by the reading the flow made before', () => {
    const imported = { source: 'fuam', stale: false, sparse: true, windowDays: 7 } as const;
    expect(evidenceFor(input({ imported, load: { source: 'fuam', stale: false }, loadBaseline: baseline([], 14) })).load).toEqual({
      kind: 'read',
      source: 'fuam',
      stale: false,
      sparse: true,
      windowDays: 7,
    });
  });

  it('carries the days of the reading the plan is made from, for the flow’s own reading only', () => {
    const loadDays = { used: 1, label: 'Thu 12 Nov' };
    expect(evidenceFor(input({ loadDays })).load).toEqual({ kind: 'read', source: 'capacity-metrics', stale: false, sparse: false, windowDays: 14, days: loadDays });
    const imported = { source: 'fuam', stale: false, sparse: false, windowDays: 7 } as const;
    expect(evidenceFor(input({ loadDays, imported })).load).not.toHaveProperty('days');
  });

  it('knows a new capacity and a load typed in by hand', () => {
    expect(evidenceFor(input({ baselinePreset: 'none', load: { source: 'manual', stale: false } })).load).toEqual({ kind: 'new' });
    expect(evidenceFor(input({ load: { source: 'manual', stale: false } })).load).toEqual({ kind: 'manual' });
    expect(evidenceFor(input({ load: { source: 'manual', stale: false }, imported: { source: 'fuam', stale: false, sparse: false, windowDays: 14 } })).load).toEqual({ kind: 'manual' });
  });
});

describe('evidenceFor: the data agent', () => {
  it('is not counted unless the admin asked for it, whatever else is known about it', () => {
    expect(evidenceFor(input()).agent).toEqual({ kind: 'excluded' });
    expect(evidenceFor(input({ evidence: 'L3', pilot: { questions: 40, withAgent: true } })).agent).toEqual({ kind: 'excluded' });
    expect(evidenceFor(input({ agent: { ...NOT_COUNTED, calibration: calibration().agent } })).agent).toEqual({ kind: 'excluded' });
  });

  it('rests on the billing rows of the capacity’s agents only through the basis the plan holds', () => {
    const rows = { kind: 'rows', cuSeconds: 1500, rowsPerQuestion: 2.2, perRowCuSeconds: 682, rows: 205, agents: 4, days: 14 } as const;
    expect(evidenceFor(input({ agent: counted(1500, { basis: rows }) })).agent).toEqual({ kind: 'history', requests: 205, agents: 4, thin: false });
    expect(evidenceFor(input({ agent: counted(1500, { basis: { ...rows, rows: 7, agents: 1 } }) })).agent).toEqual({ kind: 'history', requests: 7, agents: 1, thin: true });
  });

  it('is not the capacity’s history when the number only equals the cost of a billing row: that is not the cost of a question', () => {
    expect(evidenceFor(input({ agent: counted(4389) })).agent).toEqual({ kind: 'own' });
    expect(evidenceFor(input({ agent: counted(4389, { calibration: calibration().agent }) })).agent).toEqual({ kind: 'own' });
  });

  it('says the tokens basis when the plan holds one', () => {
    const tokens = { kind: 'tokens', cuSeconds: 900, inputTokens: 8000, cachedSharePct: 50, outputTokens: 500 } as const;
    expect(evidenceFor(input({ agent: counted(900, { basis: tokens }) })).agent).toEqual({ kind: 'tokens' });
  });

  it('is the admin’s own number once it differs from the history', () => {
    expect(evidenceFor(input({ agent: counted(6000) })).agent).toEqual({ kind: 'own' });
    expect(evidenceFor(input({ agent: counted(4390.6) })).agent).toEqual({ kind: 'own' });
  });

  it('is not taken for the history when the history has nothing for it', () => {
    const none = calibration({ agent: { sufficiency: 'none', cuSeconds: null, requests: 0, agents: 0, range: null } }).agent;
    expect(evidenceFor(input({ agent: counted(4389, { calibration: none }) })).agent).toEqual({ kind: 'own' });
    expect(evidenceFor(input({ agent: counted(4389, { calibration: null }) })).agent).toEqual({ kind: 'own' });
  });

  it('is not set when it is counted but nobody gave a number: the planner does not guess one', () => {
    expect(evidenceFor(input({ agent: counted(0) })).agent).toEqual({ kind: 'none' });
    expect(evidenceFor(input({ agent: counted(0, { calibration: null }) })).agent).toEqual({ kind: 'none' });
  });

  it('is a pilot when the plan rests on measured questions', () => {
    expect(evidenceFor(input({ agent: counted(null), evidence: 'L3', pilot: { questions: 40, withAgent: true } })).agent).toEqual({ kind: 'pilot', questions: 40, withAgent: true });
    expect(evidenceFor(input({ agent: counted(null), evidence: 'L3' })).agent).toEqual({ kind: 'pilot', questions: 0, withAgent: false });
  });

  it('is the admin’s own when the cost has no number to compare, as with measured questions that are not a pilot’s plan', () => {
    expect(evidenceFor(input({ agent: counted(null), evidence: 'L0' })).agent).toEqual({ kind: 'own' });
  });
});

describe('daxSourceOf', () => {
  const context = { acceptThin: false, advisorMark: false };

  it('is the model’s own history while the plan holds the numbers the flow wrote', () => {
    expect(daxSourceOf(model(), context)).toEqual({ kind: 'history', queries: 156, thin: false, burst: false, basis: 'average', roles: false });
    expect(daxSourceOf(model({ calibration: calibration({ dax: { burst: BURST } }) }), context)).toMatchObject({ kind: 'history', burst: true });
  });

  it('is none when the history was too thin to use, even though the flow marked the plan as measured', () => {
    const thin = calibration({ dax: { sufficiency: 'thin', queries: 4 } });
    expect(daxSourceOf(model({ calibration: thin }), context)).toEqual({ kind: 'none' });
    expect(daxSourceOf(model({ calibration: thin }), { ...context, acceptThin: true })).toEqual({ kind: 'history', queries: 4, thin: true, burst: false, basis: 'average', roles: false });
  });

  it('counts probes when the advisor changed the DAX numbers and marked the plan as measured', () => {
    expect(daxSourceOf(model({ current: { ...HISTORY, daxCuMedian: 1.4 } }), { ...context, advisorMark: true })).toEqual({ kind: 'probes' });
    expect(daxSourceOf(untouched({ calibration: null, current: { ...EMPTY, daxCuMedian: 1.4, daxCuP95: 14 } }), { ...context, advisorMark: true })).toEqual({ kind: 'probes' });
  });

  it('does not call a number probed when it was the admin who changed it', () => {
    expect(daxSourceOf(model({ current: { ...HISTORY, daxCuMedian: 1.4 } }), context)).toEqual({ kind: 'own' });
    expect(daxSourceOf(model({ current: { ...HISTORY, daxCuP95: 12 } }), context)).toEqual({ kind: 'own' });
    expect(daxSourceOf(untouched({ current: TYPED }), context)).toEqual({ kind: 'own' });
  });

  it('does not take a history that was never written for the model for a measurement of it', () => {
    const none = calibration({ dax: { sufficiency: 'none', queries: 0, mean: null } });
    expect(daxSourceOf(untouched({ calibration: none }), { ...context, advisorMark: true })).toEqual({ kind: 'none' });
    expect(daxSourceOf(untouched(), context)).toEqual({ kind: 'none' });
  });

  it('is none when the admin cleared the cost, whatever it held before', () => {
    expect(daxSourceOf(model({ current: EMPTY }), context)).toEqual({ kind: 'none' });
    expect(daxSourceOf(model({ current: EMPTY }), { ...context, advisorMark: true })).toEqual({ kind: 'none' });
  });

  it('has no numbers of its own to compare when the model’s questions are a pilot’s', () => {
    expect(daxSourceOf(model({ current: null }), context)).toMatchObject({ kind: 'history' });
  });

  it('says which figure of the history the plan holds, and the average when the history cannot give it any more', () => {
    const calibrated = calibration({ dax: { burst: BURST, p95: 2, heaviest: { cuSeconds: 15, atUtc: '2026-11-14T18:32:13.000Z', single: true } } });
    // A plan on the heaviest query does not rest on the average that the queries which ran together drag away.
    expect(daxSourceOf(model({ calibration: calibrated, basis: 'heaviest' }), context)).toMatchObject({ kind: 'history', basis: 'heaviest', burst: false });
    // The model was read again and has no P95 now: the plan holds the average.
    expect(daxSourceOf(model({ basis: 'p95' }), context)).toMatchObject({ kind: 'history', basis: 'average' });
  });

  it('counts the queries that ran together only while the plan holds the average', () => {
    const calibrated = calibration({ dax: { burst: BURST, p95: 2 } });
    expect(daxSourceOf(model({ calibration: calibrated, basis: 'average' }), context)).toMatchObject({ basis: 'average', burst: true });
    expect(daxSourceOf(model({ calibration: calibrated, basis: 'p95' }), context)).toMatchObject({ basis: 'p95', burst: false });
  });

  it('says when the model defines roles and the plan adds nothing for them: the history has them only if viewers ran its queries', () => {
    expect(daxSourceOf(model({ roles: true }), context)).toMatchObject({ kind: 'history', roles: true });
    expect(daxSourceOf(model({ roles: true, rlsExtraPct: 25 }), context)).toMatchObject({ kind: 'history', roles: false });
    expect(daxSourceOf(model({ roles: false }), context)).toMatchObject({ kind: 'history', roles: false });
    expect(daxSourceOf(model(), context)).toMatchObject({ roles: false });
  });
});

describe('evidenceFor: the DAX query of one model', () => {
  it('rests on the model’s own history while the plan holds its numbers', () => {
    expect(evidenceFor(input()).dax).toEqual({ kind: 'history', queries: 156, thin: false, burst: false, basis: 'average', roles: false });
  });

  it('carries the burst, and the thin sample the admin accepted', () => {
    const burst = calibration({ dax: { burst: BURST, queries: 981 } });
    expect(evidenceFor(input({ models: [model({ calibration: burst })] })).dax).toEqual({ kind: 'history', queries: 981, thin: false, burst: true, basis: 'average', roles: false });
    const thin = calibration({ dax: { sufficiency: 'thin', queries: 4 } });
    expect(evidenceFor(input({ models: [model({ calibration: thin })], acceptThin: true })).dax).toEqual({ kind: 'history', queries: 4, thin: true, burst: false, basis: 'average', roles: false });
  });

  it('is a pilot on measured questions, the admin’s own after an edit, and none when nobody gave a number', () => {
    expect(evidenceFor(input({ evidence: 'L3', pilot: { questions: 40, withAgent: true } })).dax).toEqual({ kind: 'pilot', questions: 40 });
    expect(evidenceFor(input({ evidence: 'L0', models: [untouched({ current: TYPED })] })).dax).toEqual({ kind: 'own' });
    expect(evidenceFor(input({ evidence: 'L0', models: [untouched()] })).dax).toEqual({ kind: 'none' });
    expect(evidenceFor(input({ evidence: 'L0', models: [untouched({ calibration: null })] })).dax).toEqual({ kind: 'none' });
    expect(evidenceFor(input({ models: [] })).dax).toEqual({ kind: 'none' });
    expect(evidenceFor(input({ models: [], handCostTyped: true })).dax).toEqual({ kind: 'own' });
  });
});

describe('evidenceFor: the DAX query of several models', () => {
  it('counts the models that were measured, and does not let one stand for the others', () => {
    const none = calibration({ dax: { sufficiency: 'none', queries: 0, mean: null } });
    expect(evidenceFor(input({ models: [model(), model({ calibration: none })] })).dax).toEqual({ kind: 'models', measured: 1, total: 2, thin: false, burst: false, roles: false, cautious: false });
    expect(evidenceFor(input({ models: [model(), model()] })).dax).toEqual({ kind: 'models', measured: 2, total: 2, thin: false, burst: false, roles: false, cautious: false });
  });

  it('notes that some of the measured models rest on few queries, or on one burst', () => {
    const thin = calibration({ dax: { sufficiency: 'thin', queries: 4 } });
    expect(evidenceFor(input({ acceptThin: true, models: [model(), model({ calibration: thin })] })).dax).toEqual({ kind: 'models', measured: 2, total: 2, thin: true, burst: false, roles: false, cautious: false });
    const burst = calibration({ dax: { burst: BURST } });
    expect(evidenceFor(input({ models: [model(), model({ calibration: burst })] })).dax).toEqual({ kind: 'models', measured: 2, total: 2, thin: false, burst: true, roles: false, cautious: false });
  });

  it('says when the model defines roles and nothing was added for them', () => {
    expect(evidenceFor(input({ models: [model({ roles: true })] })).dax).toMatchObject({ kind: 'history', roles: true });
    expect(evidenceFor(input({ models: [model({ roles: true, rlsExtraPct: 25 })] })).dax).toMatchObject({ kind: 'history', roles: false });
    expect(evidenceFor(input({ models: [model(), model({ roles: true })] })).dax).toMatchObject({ kind: 'models', roles: true });
    expect(evidenceFor(input({ models: [model({ roles: true, rlsExtraPct: 25 }), model()] })).dax).toMatchObject({ kind: 'models', roles: false });
  });

  it('says when a model is planned with a cautious figure', () => {
    const calibrated = calibration({ dax: { p95: 2 } });
    expect(evidenceFor(input({ models: [model(), model({ calibration: calibrated, basis: 'p95' })] })).dax).toMatchObject({ kind: 'models', cautious: true });
  });

  it('falls back to none, or to own when every one of them was typed, when none was measured', () => {
    expect(evidenceFor(input({ evidence: 'L0', models: [untouched(), untouched()] })).dax).toEqual({ kind: 'none' });
    expect(evidenceFor(input({ evidence: 'L0', models: [untouched({ current: TYPED }), untouched({ current: TYPED })] })).dax).toEqual({ kind: 'own' });
    expect(evidenceFor(input({ evidence: 'L0', models: [untouched({ current: TYPED }), untouched()] })).dax).toEqual({ kind: 'none' });
  });
});
