import { describe, expect, it } from 'vitest';

import { modelWorkloadId } from '@/lib/flow/workloads';
import { withMeasurementFile, withTypedMeasurement } from '@/lib/planner/agent-cost';
import { daxFromMean } from '@/lib/planner/dax-cost';
import { defaultScenario, defaultWorkload } from '@/lib/planner/scenario';
import type { EmpiricalProfile, Scenario } from '@/lib/planner/types';

import {
  FindModelsResultSchema,
  FindValuesResultSchema,
  ForecastSummarySchema,
  InspectModelResultSchema,
  ProbeCostResultSchema,
  ProbeRunResultSchema,
  type InspectModelResult,
  type ModelOutline,
  type ProbePlanRequest,
} from './contracts';
import {
  STUB_DENIED_MODEL_ID,
  STUB_MODEL_ID,
  createStubServices,
  stubCapacityBaseline,
  stubModelOutline,
  type AdvisorServices,
  type ProbePlanView,
  type ProbeRunProgress,
  type ProbeRunSummary,
} from './services';
import { PROFILE_NEXT_STEP } from './model-profile';
import {
  MAX_TOOL_OUTPUT_CHARS,
  capToolOutput,
  costSignature,
  createToolState,
  describeLoad,
  effectiveEvidence,
  fitInspectResult,
  runTool,
  type AppliedPatch,
  type PatchApprovalCard,
  type ProbeCostsCard,
  type ProfileView,
  type ScenarioMarks,
  type ToolContext,
} from './tools';

const probeRequest: ProbePlanRequest = {
  modelArtifactId: STUB_MODEL_ID,
  modelName: 'Sales model',
  repeats: 2,
  patterns: [
    { id: 'p1', tier: 'aggregate', description: 'Total sales', dax: 'EVALUATE ROW("Total", [Total Sales])', weight: 0.6 },
    {
      id: 'p2',
      tier: 'slice',
      description: 'Sales by month',
      dax: "EVALUATE SUMMARIZECOLUMNS('Date'[Month], \"Sales\", [Total Sales])",
      weight: 0.4,
    },
  ],
};

function smallScenario(): Scenario {
  const scenario = defaultScenario();
  scenario.policy = { ...scenario.policy, runs: 30 };
  // The planner never guesses a cost: this plan holds one the admin typed, so that it can be forecast.
  scenario.profiles = scenario.profiles.map((p) => (p.kind === 'parametric' ? { ...p, name: 'Typed', ...daxFromMean(2), agentCuSeconds: 2800 } : p));
  return scenario;
}

type Card = ({ kind: 'patch' } & PatchApprovalCard) | { kind: 'probe-plan'; plan: ProbePlanView };

interface Setup {
  scenario?: Scenario;
  services?: Partial<AdvisorServices>;
  /** What the admin answers on a card. A function lets a test act while the card is open. */
  answer?: boolean | ((card: Card, resolve: (accepted: boolean) => void) => void);
  signal?: AbortSignal;
}

function setup(options: Setup = {}) {
  let scenario = options.scenario ?? smallScenario();
  let marks: ScenarioMarks = { evidence: null, load: null };
  const services = createStubServices(options.services);
  const cards: Card[] = [];
  /** Proposals that changed nothing: shown to the admin as a card that asks nothing. */
  const unchangedCards: PatchApprovalCard[] = [];
  const settles: { outcome: string; detail?: string }[] = [];
  const applied: AppliedPatch[] = [];
  const profiles: { profile: ProfileView; outline: ModelOutline | null }[] = [];
  const costs: ProbeCostsCard[] = [];
  const run = {
    started: 0,
    stopCard: new AbortController(),
    progress: [] as ProbeRunProgress[],
    finished: [] as ProbeRunSummary[],
  };

  const ask = (card: Card) => {
    cards.push(card);
    return new Promise<boolean>((resolve) => {
      if (typeof options.answer === 'function') options.answer(card, resolve);
      else resolve(options.answer ?? true);
    });
  };

  const ctx: ToolContext = {
    services,
    state: createToolState(),
    signal: options.signal,
    ui: {
      showProfile: (profile, outline) => profiles.push({ profile, outline }),
      showProbeCosts: (card) => costs.push(card),
      showUnchangedPatch: (card) => unchangedCards.push(card),
      askPatchApproval: (card) => ({
        answer: ask({ kind: 'patch', ...card }),
        settle: (outcome, detail) => settles.push({ outcome, detail }),
      }),
      askProbeApproval: (plan) => ({
        answer: ask({ kind: 'probe-plan', plan }),
        settle: (outcome, detail) => settles.push({ outcome, detail }),
        startRun: () => {
          run.started += 1;
          return {
            signal: run.stopCard.signal,
            progress: (p) => run.progress.push(p),
            finish: (summary) => run.finished.push(summary),
          };
        },
      }),
    },
    getScenario: () => scenario,
    applyScenario: (next, info) => {
      scenario = next;
      applied.push(info);
    },
    getMarks: () => marks,
    setMarks: (next) => {
      marks = next;
    },
  };
  return {
    ctx,
    cards,
    unchanged: unchangedCards,
    settles,
    applied,
    profiles,
    costs,
    run,
    scenario: () => scenario,
    setScenario: (next: Scenario) => {
      scenario = next;
    },
    marks: () => marks,
  };
}

const call = async (name: string, args: unknown, ctx: ToolContext) =>
  JSON.parse(await runTool(name, typeof args === 'string' ? args : JSON.stringify(args), ctx)) as Record<string, unknown>;

const patch = (partial: Record<string, unknown>) => ({
  title: 'Change',
  rationale: 'Because.',
  evidenceLevel: 'L0',
  ...partial,
});

describe('runTool', () => {
  it('answers an unknown tool with an error instead of throwing', async () => {
    const { ctx } = setup();
    expect(await call('delete_everything', {}, ctx)).toEqual({ ok: false, error: 'Unknown tool "delete_everything".' });
  });

  it('no longer offers the tool that took model signals from the agent', async () => {
    const { ctx } = setup();
    expect(await call('submit_model_signals', {}, ctx)).toEqual({ ok: false, error: 'Unknown tool "submit_model_signals".' });
  });

  it('lists at most three problems of invalid arguments, with their field', async () => {
    const { ctx } = setup();
    const result = await call('find_filter_values', { artifactId: 5, terms: 'x', extra: 1 }, ctx);
    expect(result.ok).toBe(false);
    const issues = String(result.error).split('; ');
    expect(issues.length).toBeLessThanOrEqual(3);
    expect(issues[0]).toMatch(/^artifactId: /);
  });

  it('reports arguments that are not JSON, and keys the contract does not know', async () => {
    const { ctx } = setup();
    expect(await call('propose_scenario_patch', '{not json', ctx)).toEqual({
      decision: 'invalid',
      detail: 'arguments: not valid JSON.',
    });
    const strict = await call('propose_scenario_patch', patch({ extra: 1 }), ctx);
    expect(strict.decision).toBe('invalid');
    expect(String(strict.detail)).toMatch(/Unrecognized key/);
    expect(await call('get_capacity_baseline', { days: 90 }, ctx)).toMatchObject({ ok: false });
    expect(await call('read_probe_costs', {}, ctx)).toMatchObject({ ok: false });
    expect(await call('plan_probes', { patterns: [] }, ctx)).toMatchObject({ ok: false });
    expect(await call('find_semantic_models', { query: '' }, ctx)).toMatchObject({ ok: false });
    expect(await call('inspect_semantic_model', { artifactId: 'not-a-guid' }, ctx)).toMatchObject({ ok: false });
  });

  it('never throws when a service does', async () => {
    const { ctx } = setup({
      services: {
        loadBaseline: () => Promise.reject(new Error('secret token abc')),
        findModels: () => Promise.reject(new Error('secret token abc')),
        inspectModel: () => {
          throw new Error('secret token abc');
        },
        findFilterValues: () => Promise.reject(new Error('secret token abc')),
      },
    });
    expect(await call('get_capacity_baseline', {}, ctx)).toEqual({ ok: false, error: 'The capacity load could not be read.' });
    expect(await call('find_semantic_models', { query: 'sales' }, ctx)).toEqual({
      ok: false,
      error: 'The search for semantic models failed.',
    });
    expect(await call('inspect_semantic_model', { artifactId: STUB_MODEL_ID }, ctx)).toEqual({
      ok: false,
      error: 'The model could not be inspected.',
    });
    expect(await call('find_filter_values', { artifactId: STUB_MODEL_ID, terms: ['x'] }, ctx)).toEqual({
      ok: false,
      error: 'The filter values could not be looked up.',
    });
  });

  it('cuts a result that is too long and says so, still as JSON', async () => {
    const { ctx } = setup({
      services: {
        loadBaseline: async () => ({
          result: { ok: false, code: 'error', message: 'x"'.repeat(20_000), remedy: null },
          baseline: null,
        }),
      },
    });
    const text = await runTool('get_capacity_baseline', '{}', ctx);
    expect(text.length).toBeLessThanOrEqual(MAX_TOOL_OUTPUT_CHARS);
    expect(JSON.parse(text)).toMatchObject({ ok: false, truncated: true });
    expect(capToolOutput('{"ok":true}')).toBe('{"ok":true}');
  });
});

describe('get_scenario', () => {
  it('describes the plan compactly', async () => {
    const { ctx } = setup();
    const text = await runTool('get_scenario', '', ctx);
    expect(text.length).toBeLessThan(3000);
    const result = JSON.parse(text);
    expect(result).toMatchObject({
      capacity: {
        currentSku: 'F64',
        newDedicatedCapacity: false,
        existingLoad: { peakPct: 60, source: 'manual', stale: false },
        growthPct: 0,
      },
      workloads: [
        {
          name: 'Data agent on a semantic model',
          mode: 'data-agent',
          dailyActiveUsers: 200,
          questionsPerUserPerDay: 8,
          daxOnThisCapacity: true,
          agentOnThisCapacity: true,
          cost: { kind: 'set', queriesPerQuestion: 3, averageCuSecondsPerQuery: 2, agentCuSeconds: 2800 },
        },
      ],
      usage: { startHour: 8, endHour: 18, peakHour: 10 },
      policy: { ceilingPct: 80, percentile: 0.95 },
      evidenceLevel: 'L0',
      modelProfile: null,
      lastForecast: null,
    });
    expect(result.capacity.existingLoad.avgPct).toBeGreaterThan(30);
    expect(result.workloads[0].id).toEqual(expect.any(String));
    expect(result.workloads[0].cost).not.toHaveProperty('preset');
  });

  it('shows no existing load for a new dedicated capacity', async () => {
    const scenario = smallScenario();
    scenario.baseline = { ...scenario.baseline, preset: 'none', hourlyPct: Array<number>(24).fill(0) };
    const { ctx } = setup({ scenario });
    const result = await call('get_scenario', {}, ctx);
    expect(result.capacity).toMatchObject({ newDedicatedCapacity: true, existingLoad: { avgPct: 0, peakPct: 0 } });
  });

  it('gives the id of the model a workload stands for, so the model is reached without a search by name', async () => {
    const scenario = smallScenario();
    scenario.workloads = [
      { ...scenario.workloads[0], id: modelWorkloadId('FAB1C003-0000-4000-8000-000000000003'), name: 'Reference model' },
      scenario.workloads[0],
    ];
    const { ctx } = setup({ scenario });
    const result = (await call('get_scenario', {}, ctx)) as { workloads: { name: string; modelArtifactId: string | null }[] };
    expect(result.workloads.map((w) => w.modelArtifactId)).toEqual(['fab1c003-0000-4000-8000-000000000003', null]);
  });

  it('says that a cost nobody measured or typed is not measured, with nothing in it: the placeholders of the preview are not a cost', async () => {
    const { ctx } = setup({ scenario: { ...defaultScenario() } });
    const result = (await call('get_scenario', {}, ctx)) as { workloads: { cost: Record<string, unknown> }[] };
    expect(result.workloads[0].cost).toEqual({ kind: 'unmeasured', queriesPerQuestion: 3, averageCuSecondsPerQuery: 0, agentCuSeconds: 0 });
  });

  it('says how much extra cost the plan assumes for row-level security, and nothing when the admin did not say it applies', async () => {
    const scenario = smallScenario();
    const [first] = scenario.profiles;
    if (first.kind !== 'parametric') throw new Error('The typed profile is parametric.');
    const costOf = async (profile: typeof first) => {
      const { ctx } = setup({ scenario: { ...scenario, profiles: [profile] } });
      return ((await call('get_scenario', {}, ctx)) as { workloads: { cost: Record<string, unknown> }[] }).workloads[0].cost;
    };
    expect(await costOf({ ...first, rlsExtraPct: 25 })).toMatchObject({ kind: 'set', rlsExtraPct: 25 });
    expect(await costOf({ ...first, rlsExtraPct: 0 })).toMatchObject({ rlsExtraPct: 0 });
    expect(await costOf(first)).not.toHaveProperty('rlsExtraPct');
  });

  it('says when the data agent’s cost is a measurement: of how many questions, when, with what and of which agent, and that the DAX is the measurement’s too', async () => {
    const scenario = smallScenario();
    const measured = withMeasurementFile(scenario, {
      questions: 10,
      measuredOn: '2026-12-08',
      agentName: 'Contoso orders agent',
      agentCuSeconds: 909,
      agentSamples: [400, 1000, 1250, 60, 1300, 900, 1100, 880, 1500, 700],
      precisionPct: 11.6,
      meanBillingRows: 2,
      meanDaxQueries: 1.4,
      daxQueries: 14,
      daxCuSecondsTotal: 10,
      daxCuPerQuery: 10 / 14,
    }).scenario;
    const costOf = async (plan: Scenario) => ((await call('get_scenario', {}, setup({ scenario: plan }).ctx)) as { workloads: { cost: Record<string, unknown> }[] }).workloads[0].cost;
    expect(await costOf(measured)).toMatchObject({
      kind: 'set',
      queriesPerQuestion: 1.4,
      agentCuSeconds: 909,
      agentMeasurement: { entry: 'file', questions: 10, measuredOn: '2026-12-08', method: 'script', agentName: 'Contoso orders agent', precisionPct: 15.1, billingRows: 2, daxFromMeasurement: true },
    });
    // A figure typed with its basis has no agent and no spread to give.
    const typed = withTypedMeasurement(scenario, { cuSeconds: 1200, questions: 12, measuredOn: '2026-12-01', method: 'capacity-metrics' });
    const typedCost = await costOf(typed);
    expect(typedCost).toMatchObject({ agentCuSeconds: 1200, agentMeasurement: { entry: 'typed', questions: 12, method: 'capacity-metrics', daxFromMeasurement: false } });
    expect(typedCost.agentMeasurement).not.toHaveProperty('agentName');
    // Once the figure is another number, nothing of it is said.
    const edited = { ...measured, profiles: measured.profiles.map((p) => (p.kind === 'parametric' ? { ...p, agentCuSeconds: 2000 } : p)) };
    expect(await costOf(edited)).not.toHaveProperty('agentMeasurement');
    expect(await costOf(scenario)).not.toHaveProperty('agentMeasurement');
  });

  it('says how a figure worked out from other agents’ billing rows or from tokens was found, and never calls it a measurement', async () => {
    const scenario = smallScenario();
    const rows = { kind: 'rows' as const, cuSeconds: 1500, rowsPerQuestion: 2.2, perRowCuSeconds: 681.82, rows: 205, agents: 4, days: 14 };
    const withBasis = (agentBasis: unknown, agentCuSeconds: number): Scenario => ({
      ...scenario,
      profiles: scenario.profiles.map((p) => (p.kind === 'parametric' ? { ...p, agentCuSeconds, agentBasis: agentBasis as typeof rows } : p)),
    });
    const costOf = async (plan: Scenario) => ((await call('get_scenario', {}, setup({ scenario: plan }).ctx)) as { workloads: { cost: Record<string, unknown> }[] }).workloads[0].cost;
    const fromRows = await costOf(withBasis(rows, 1500));
    expect(fromRows).toMatchObject({ agentCuSeconds: 1500, agentBasis: { kind: 'rows', rowsPerQuestion: 2.2, cuSecondsPerBillingRow: 681.82, billingRows: 205, agents: 4, days: 14 } });
    expect(fromRows).not.toHaveProperty('agentMeasurement');
    expect(JSON.stringify(fromRows.agentBasis)).toMatch(/Not a measurement of the agent planned/);
    const fromTokens = await costOf(withBasis({ kind: 'tokens', cuSeconds: 900, inputTokens: 8000, cachedSharePct: 50, outputTokens: 500 }, 900));
    expect(fromTokens).toMatchObject({ agentBasis: { kind: 'tokens' } });
    expect(JSON.stringify(fromTokens.agentBasis)).toMatch(/understates the cost/);
    // The figure moved on: the basis is not said of another number.
    expect(await costOf(withBasis(rows, 1800))).not.toHaveProperty('agentBasis');
  });

  it('says where the data agent is billed, only when it is counted: on this capacity or on demand', async () => {
    const scenario = smallScenario();
    const billing = async (workload: Partial<Scenario['workloads'][number]>) => {
      const plan: Scenario = { ...scenario, workloads: [{ ...scenario.workloads[0], ...workload }] };
      return ((await call('get_scenario', {}, setup({ scenario: plan }).ctx)) as { workloads: Record<string, unknown>[] }).workloads[0];
    };
    expect(await billing({ mode: 'data-agent', agentOnThisCapacity: true })).toMatchObject({ agentBilling: 'capacity' });
    expect(await billing({ mode: 'data-agent', agentOnThisCapacity: true, agentOnDemand: true })).toMatchObject({ agentBilling: 'on-demand' });
    expect(await billing({ mode: 'data-agent', agentOnThisCapacity: false })).not.toHaveProperty('agentBilling');
  });

  it('summarises measured pilot data per query', async () => {
    const scenario = smallScenario();
    const pilot: EmpiricalProfile = {
      kind: 'empirical',
      id: 'pilot',
      name: 'Pilot',
      samples: Array.from({ length: 20 }, () => ({ queries: 4, daxCuSeconds: 8, aiCuSeconds: 600 })),
    };
    scenario.profiles = [pilot];
    scenario.workloads = [{ ...scenario.workloads[0], profileId: 'pilot' }];
    const { ctx } = setup({ scenario });
    const result = (await call('get_scenario', {}, ctx)) as { workloads: { cost: Record<string, unknown> }[]; evidenceLevel: string };
    expect(result.workloads[0].cost).toEqual({
      kind: 'measured',
      samples: 20,
      queriesPerQuestion: 4,
      averageCuSecondsPerQuery: 2,
      agentCuSeconds: 600,
    });
    expect(result.evidenceLevel).toBe('L3');
  });

  it('returns the last forecast only while the plan has not changed', async () => {
    const harness = setup();
    await call('run_forecast', {}, harness.ctx);
    const fresh = await call('get_scenario', {}, harness.ctx);
    expect(ForecastSummarySchema.safeParse(fresh.lastForecast).success).toBe(true);

    harness.setScenario({ ...harness.scenario(), policy: { ...harness.scenario().policy, ceilingPct: 70 } });
    expect((await call('get_scenario', {}, harness.ctx)).lastForecast).toBeNull();
  });

  it('includes the profile of the model that was inspected', async () => {
    const harness = setup();
    await call('inspect_semantic_model', { artifactId: STUB_MODEL_ID }, harness.ctx);
    const result = (await call('get_scenario', {}, harness.ctx)) as { modelProfile: Record<string, unknown> };
    expect(result.modelProfile).toMatchObject({ modelName: 'Sales model', confidence: expect.any(String) });
    expect(Object.keys(result.modelProfile).sort()).toEqual(['complexityScore', 'confidence', 'modelName']);
  });
});

describe('get_capacity_baseline', () => {
  it('returns the summary and keeps the baseline for the patch', async () => {
    const harness = setup();
    const result = await call('get_capacity_baseline', { capacityName: 'Prod', days: 14 }, harness.ctx);
    expect(result).toMatchObject({ ok: true, capacityName: 'Prod', currentSku: 'F64', source: 'capacity-metrics' });
    expect(harness.ctx.state.lastBaseline?.capacityName).toBe('Prod');
    expect(harness.ctx.state.baselineInfo?.avgPct).toBe(harness.ctx.state.lastBaseline?.summary.avgPct);
  });

  it('forgets an earlier read when a new read fails', async () => {
    const harness = setup();
    await call('get_capacity_baseline', {}, harness.ctx);
    expect(harness.ctx.state.lastBaseline).not.toBeNull();
    const failed = await call('get_capacity_baseline', { capacityName: 'missing' }, harness.ctx);
    expect(failed).toMatchObject({ ok: false, code: 'no-data' });
    expect(harness.ctx.state.lastBaseline).toBeNull();
    expect(harness.ctx.state.baselineInfo).toBeNull();
  });
});

describe('find_semantic_models', () => {
  it('returns the models the service found', async () => {
    const { ctx } = setup();
    const result = await call('find_semantic_models', { query: 'sales' }, ctx);
    expect(FindModelsResultSchema.safeParse(result).success).toBe(true);
    expect(result).toMatchObject({
      ok: true,
      models: [expect.objectContaining({ artifactId: STUB_MODEL_ID, name: 'Sales model', type: 'Semantic Model' }), expect.anything()],
      note: null,
    });
  });

  it('passes on a failure with what the admin can do about it', async () => {
    const { ctx } = setup();
    expect(await call('find_semantic_models', { query: 'forbidden' }, ctx)).toMatchObject({
      ok: false,
      code: 'no-permission',
      remedy: expect.any(String),
    });
    expect(await call('find_semantic_models', { query: 'nothing' }, ctx)).toMatchObject({ ok: true, models: [], note: expect.any(String) });
  });

  it('does not pass on an answer that breaks the contract', async () => {
    const { ctx } = setup({ services: { findModels: async () => ({ ok: true, models: 'many' }) as never } });
    expect(await call('find_semantic_models', { query: 'sales' }, ctx)).toEqual({
      ok: false,
      code: 'error',
      message: 'The search for models returned something the app could not read.',
      remedy: null,
    });
  });
});

describe('inspect_semantic_model', () => {
  it('returns the profile and the outline with the next step, and shows the profile', async () => {
    const harness = setup();
    const text = await runTool('inspect_semantic_model', JSON.stringify({ artifactId: STUB_MODEL_ID }), harness.ctx);
    const result = JSON.parse(text) as InspectModelResult;
    expect(text.length).toBeLessThan(MAX_TOOL_OUTPUT_CHARS);
    expect(InspectModelResultSchema.safeParse(result).success).toBe(true);
    expect(result).toMatchObject({
      ok: true,
      profile: { modelName: 'Sales model', evidenceLevel: 'L1' },
      outline: { modelName: 'Sales model', truncated: false },
    });
    expect(result).not.toHaveProperty('profile.signals');
    if (!result.ok) throw new Error('expected ok');
    expect(result.nextStep).toBe(PROFILE_NEXT_STEP);
    expect(result.outline.tables.map((t) => t.name)).toEqual(['Sales', 'Product', 'Date']);

    expect(harness.profiles).toHaveLength(1);
    expect(harness.profiles[0].profile.modelName).toBe('Sales model');
    expect(harness.profiles[0].outline?.measures[0].name).toBe('Total Sales');
    expect(harness.ctx.state.modelProfile?.modelName).toBe('Sales model');
    expect(harness.ctx.state.modelOutline?.tables).toHaveLength(3);
  });

  it('passes on a failure and keeps nothing', async () => {
    const harness = setup();
    const result = await call('inspect_semantic_model', { artifactId: STUB_DENIED_MODEL_ID }, harness.ctx);
    expect(result).toMatchObject({ ok: false, code: 'no-permission', remedy: expect.any(String) });
    expect(harness.profiles).toEqual([]);
    expect(harness.ctx.state.modelProfile).toBeNull();
  });

  it('adds the next step when the service left it empty, and drops the raw signals', async () => {
    const stub = createStubServices();
    const harness = setup({
      services: {
        inspectModel: async (request) => {
          const inspected = await stub.inspectModel(request);
          if (!inspected.result.ok) return inspected;
          return {
            ...inspected,
            result: { ...inspected.result, nextStep: ' ', profile: { ...inspected.result.profile, signals: { big: 'x'.repeat(5000) } } as never },
          };
        },
      },
    });
    const text = await runTool('inspect_semantic_model', JSON.stringify({ artifactId: STUB_MODEL_ID }), harness.ctx);
    const result = JSON.parse(text) as InspectModelResult;
    if (!result.ok) throw new Error('expected ok');
    expect(result.nextStep).toBe(PROFILE_NEXT_STEP);
    expect(text).not.toContain('xxxxx');
  });

  it('does not pass on an answer that breaks the contract', async () => {
    const { ctx } = setup({
      services: { inspectModel: async () => ({ result: { ok: true, profile: {} }, profile: null, outline: null }) as never },
    });
    expect(await call('inspect_semantic_model', { artifactId: STUB_MODEL_ID }, ctx)).toMatchObject({
      ok: false,
      code: 'error',
    });
  });

  describe('a large outline', () => {
    const big = (): ModelOutline => ({
      modelName: 'Warehouse',
      workspaceName: 'Ops',
      tables: Array.from({ length: 30 }, (_, t) => ({
        name: `Table_${String(t).padStart(2, '0')}_with_a_longish_name`,
        kind: t >= 25 ? ('fact' as const) : t >= 10 ? ('dimension' as const) : ('other' as const),
        storageMode: 'Import',
        columnCount: 40,
        columns: Array.from({ length: 14 }, (_, c) => ({ name: `Column_${t}_${String(c).padStart(2, '0')}_name`, type: 'String' })),
        measureCount: 2,
      })),
      measures: Array.from({ length: 60 }, (_, i) => ({ name: `Measure number ${i} with a long name`, table: `Table_${i % 30}`, format: '#,0.00' })),
      relationships: Array.from({ length: 40 }, (_, i) => `Table_${i % 30}[Key_${i}] -> Table_${(i + 1) % 30}[Key_${i}] (many to one)`),
      hasCustomInstructions: true,
      verifiedAnswers: 4,
      truncated: false,
    });

    const withBig = async () => {
      const stub = createStubServices();
      const harness = setup({
        services: {
          inspectModel: async (request) => {
            const inspected = await stub.inspectModel(request);
            if (!inspected.result.ok) return inspected;
            return { ...inspected, outline: big(), result: { ...inspected.result, outline: big() } };
          },
        },
      });
      const text = await runTool('inspect_semantic_model', JSON.stringify({ artifactId: STUB_MODEL_ID }), harness.ctx);
      return { text, harness, result: JSON.parse(text) as InspectModelResult };
    };

    it('is cut down until the result fits, and says so', async () => {
      const { text, result } = await withBig();
      expect(JSON.stringify(big()).length).toBeGreaterThan(MAX_TOOL_OUTPUT_CHARS);
      expect(text.length).toBeLessThanOrEqual(7_000);
      expect(InspectModelResultSchema.safeParse(result).success).toBe(true);
      if (!result.ok) throw new Error('expected ok');
      expect(result.outline.truncated).toBe(true);
      expect(result.outline.tables.length).toBeGreaterThan(5);
      expect(result.outline.tables[0].columns.length).toBeGreaterThan(0);
    });

    it('keeps the fact tables when tables have to go', async () => {
      const { result } = await withBig();
      if (!result.ok) throw new Error('expected ok');
      const names = result.outline.tables.map((t) => t.name);
      for (let t = 25; t < 30; t += 1) expect(names).toContain(`Table_${t}_with_a_longish_name`);
      expect(result.outline.tables.slice(0, 5).every((t) => t.kind === 'fact')).toBe(true);
    });

    it('still shows the whole outline in the panel', async () => {
      const { harness } = await withBig();
      expect(harness.profiles[0].outline?.tables).toHaveLength(30);
    });

    it('leaves a small outline alone', () => {
      const small = stubModelOutline();
      const fitted = fitInspectResult({
        ok: true,
        profile: {
          version: 1,
          artifactId: STUB_MODEL_ID,
          modelName: 'Sales model',
          complexityScore: 30,
          confidence: 'medium',
          facts: [],
          unknowns: [],
          whyUnknown: {},
          riskFlags: [],
          rationale: [],
          evidenceLevel: 'L1',
        },
        outline: small,
        nextStep: 'x',
      });
      expect(fitted.outline).toEqual(small);
    });
  });
});

describe('find_filter_values', () => {
  it('returns the matches the service found', async () => {
    const { ctx } = setup();
    const result = await call('find_filter_values', { artifactId: STUB_MODEL_ID, terms: ['bikes', 'helmets'] }, ctx);
    expect(FindValuesResultSchema.safeParse(result).success).toBe(true);
    expect(result).toMatchObject({
      ok: true,
      matches: [
        { term: 'bikes', table: 'Product', column: 'Category', value: 'Bikes' },
        { term: 'helmets', value: 'Helmets' },
      ],
    });
  });

  it('passes on a failure, and refuses an answer that breaks the contract', async () => {
    const { ctx } = setup();
    expect(await call('find_filter_values', { artifactId: STUB_DENIED_MODEL_ID, terms: ['x'] }, ctx)).toMatchObject({
      ok: false,
      code: 'no-permission',
    });
    const broken = setup({ services: { findFilterValues: async () => ({ ok: true, matches: [{ term: 1 }] }) as never } });
    expect(await call('find_filter_values', { artifactId: STUB_MODEL_ID, terms: ['x'] }, broken.ctx)).toMatchObject({
      ok: false,
      code: 'error',
    });
  });
});

describe('propose_scenario_patch', () => {
  it('shows the changes, waits, applies after approval and says what changed', async () => {
    const harness = setup();
    const result = await call('propose_scenario_patch', patch({ title: 'More users', workload: { dailyActiveUsers: 500 } }), harness.ctx);

    expect(harness.cards).toEqual([
      {
        kind: 'patch',
        title: 'More users',
        rationale: 'Because.',
        evidenceLevel: 'L0',
        changes: ['Daily active users: 200 → 500'],
      },
    ]);
    expect(result).toEqual({ decision: 'applied', detail: 'Daily active users: 200 → 500' });
    expect(harness.scenario().workloads[0].dailyActiveUsers).toBe(500);
    expect(harness.applied).toEqual([{ title: 'More users', changes: ['Daily active users: 200 → 500'], skuChanged: false }]);
    expect(harness.settles).toEqual([{ outcome: 'accepted', detail: undefined }]);
  });

  it('leaves the plan alone when the admin skips', async () => {
    const harness = setup({ answer: false });
    const before = harness.scenario();
    const result = await call('propose_scenario_patch', patch({ workload: { dailyActiveUsers: 500 } }), harness.ctx);
    expect(result).toEqual({ decision: 'rejected', detail: 'The admin did not apply this change.' });
    expect(harness.scenario()).toBe(before);
    expect(harness.applied).toEqual([]);
    expect(harness.settles[0].outcome).toBe('declined');
  });

  it('refuses a patch that cannot apply without showing a card', async () => {
    const harness = setup();
    const result = await call('propose_scenario_patch', patch({ baseline: { useImportedLoad: true } }), harness.ctx);
    expect(result).toEqual({
      decision: 'invalid',
      detail: 'No capacity load has been read yet. Call get_capacity_baseline first.',
    });
    expect(harness.cards).toEqual([]);
    expect(harness.unchanged).toEqual([]);
  });

  describe('a patch that changes nothing', () => {
    it('is not an error: the agent is told the plan already has it, a neutral card is shown and nothing is asked of the admin', async () => {
      const harness = setup();
      const before = harness.scenario();
      const result = await call('propose_scenario_patch', patch({ title: 'Same users', workload: { dailyActiveUsers: 200 } }), harness.ctx);

      expect(result).toEqual({ decision: 'unchanged', detail: expect.stringMatching(/already has these values/) });
      expect(String(result.detail)).toMatch(/not an error/i);
      expect(harness.unchanged).toEqual([{ title: 'Same users', rationale: 'Because.', evidenceLevel: 'L0', changes: [] }]);
      expect(harness.cards).toEqual([]);
      expect(harness.settles).toEqual([]);
      expect(harness.applied).toEqual([]);
      expect(harness.scenario()).toBe(before);
      expect(harness.marks()).toEqual({ evidence: null, load: null });
    });

    it('is the same for a patch that holds no change at all, and for the load the plan already has', async () => {
      const harness = setup();
      expect(await call('propose_scenario_patch', patch({}), harness.ctx)).toMatchObject({ decision: 'unchanged' });

      await call('get_capacity_baseline', {}, harness.ctx);
      expect(await call('propose_scenario_patch', patch({ baseline: { useImportedLoad: true } }), harness.ctx)).toMatchObject({ decision: 'applied' });
      expect(await call('propose_scenario_patch', patch({ baseline: { useImportedLoad: true } }), harness.ctx)).toMatchObject({ decision: 'unchanged' });
      expect(harness.unchanged).toHaveLength(2);
      expect(harness.cards).toHaveLength(1);
    });

    it('settles the card as no change needed when the admin already made the change by hand while it was open', async () => {
      let resolve: (accepted: boolean) => void = () => undefined;
      const harness = setup({ answer: (_card, r) => (resolve = r) });
      const pending = call('propose_scenario_patch', patch({ workload: { dailyActiveUsers: 500 } }), harness.ctx);
      await Promise.resolve();

      const edited = harness.scenario();
      harness.setScenario({ ...edited, workloads: edited.workloads.map((w) => ({ ...w, dailyActiveUsers: 500 })) });
      resolve(true);

      expect(await pending).toMatchObject({ decision: 'unchanged' });
      expect(harness.settles).toEqual([{ outcome: 'unchanged', detail: undefined }]);
      expect(harness.applied).toEqual([]);
      expect(harness.marks()).toEqual({ evidence: null, load: null });
    });
  });

  it('applies to the plan as it is when the admin decides, not as it was when the card opened', async () => {
    let resolve: (accepted: boolean) => void = () => undefined;
    const harness = setup({ answer: (_card, r) => (resolve = r) });
    const pending = call('propose_scenario_patch', patch({ workload: { dailyActiveUsers: 500 } }), harness.ctx);
    await Promise.resolve();

    harness.setScenario({ ...harness.scenario(), policy: { ...harness.scenario().policy, ceilingPct: 70 } });
    resolve(true);
    expect(await pending).toMatchObject({ decision: 'applied' });
    expect(harness.scenario().policy.ceilingPct).toBe(70);
    expect(harness.scenario().workloads[0].dailyActiveUsers).toBe(500);
  });

  it('reports a patch that stopped being valid while the card was open', async () => {
    let resolve: (accepted: boolean) => void = () => undefined;
    const harness = setup({ answer: (_card, r) => (resolve = r) });
    const pending = call('propose_scenario_patch', patch({ workload: { dailyActiveUsers: 500 } }), harness.ctx);
    await Promise.resolve();

    harness.setScenario({ ...harness.scenario(), workloads: [] });
    resolve(true);
    expect(await pending).toEqual({ decision: 'invalid', detail: 'The plan has no workload to change.' });
    expect(harness.settles).toEqual([{ outcome: 'failed', detail: 'The plan has no workload to change.' }]);
  });

  it('tells the plan view when the capacity size changed', async () => {
    const harness = setup();
    await call('propose_scenario_patch', patch({ baseline: { currentSku: 'F128' } }), harness.ctx);
    expect(harness.applied[0].skuChanged).toBe(true);
  });

  it('applies the load that was read and then reports it as read from the capacity', async () => {
    const harness = setup();
    await call('get_capacity_baseline', {}, harness.ctx);
    const result = await call('propose_scenario_patch', patch({ baseline: { useImportedLoad: true } }), harness.ctx);
    expect(result.decision).toBe('applied');
    expect(harness.scenario().baseline.preset).toBe('custom');

    const scenario = await call('get_scenario', {}, harness.ctx);
    expect((scenario.capacity as { existingLoad: unknown }).existingLoad).toMatchObject({ source: 'capacity-metrics', stale: false });

    // A hand edit afterwards makes it manual again.
    const edited = harness.scenario();
    harness.setScenario({ ...edited, baseline: { ...edited.baseline, hourlyPct: edited.baseline.hourlyPct.map((v) => v + 5) } });
    expect(describeLoad(harness.scenario(), harness.marks().load)).toEqual({ source: 'manual', stale: false });
  });

  it('does not apply a load that moved while its card was open: the days chosen on screen are part of what the admin approved', async () => {
    let resolve: (accepted: boolean) => void = () => undefined;
    let asked = 0;
    const stub = createStubServices();
    const harness = setup({
      answer: (_card, r) => (resolve = r),
      services: {
        baselineToPlanner: (baseline) => {
          const load = stub.baselineToPlanner(baseline);
          // The admin picks another day on screen after the card was shown.
          return asked++ === 0 ? load : { ...load, hourlyPct: load.hourlyPct.map((value) => value + 10) };
        },
      },
    });
    await call('get_capacity_baseline', {}, harness.ctx);
    const pending = call('propose_scenario_patch', patch({ baseline: { useImportedLoad: true } }), harness.ctx);
    await Promise.resolve();
    resolve(true);

    const result = await pending;
    expect(result).toMatchObject({ decision: 'invalid' });
    expect(result.detail).toContain('changed while this card was open');
    expect(harness.applied).toEqual([]);
    expect(harness.settles[0].outcome).toBe('failed');
  });

  it('remembers that the load it applied was stale', async () => {
    const stale = stubCapacityBaseline({
      quality: { ...stubCapacityBaseline().quality, stale: true, ageHours: 4200, flags: ['stale'] },
    });
    const harness = setup({
      services: { loadBaseline: async () => ({ result: { ...(await createStubServices().loadBaseline({})).result }, baseline: stale }) },
    });
    await call('get_capacity_baseline', {}, harness.ctx);
    await call('propose_scenario_patch', patch({ baseline: { useImportedLoad: true } }), harness.ctx);
    const forecast = (await call('run_forecast', {}, harness.ctx)) as { caveats: string[] };
    expect(forecast.caveats.join(' ')).toMatch(/read from the Capacity Metrics app .* the data is stale/);
  });
});

describe('evidence level', () => {
  const costPatch = (level: string, cost: Record<string, unknown>) => patch({ evidenceLevel: level, cost });
  const level = async (harness: ReturnType<typeof setup>) =>
    (await call('get_scenario', {}, harness.ctx)).evidenceLevel;

  it('rises with the evidence behind the cost per question and never falls on its own', async () => {
    const harness = setup();
    expect(await level(harness)).toBe('L0');

    await call('propose_scenario_patch', costPatch('L1', { daxCuAverage: 12 }), harness.ctx);
    expect(await level(harness)).toBe('L1');

    await call('propose_scenario_patch', costPatch('L2', { daxCuAverage: 3.5 }), harness.ctx);
    expect(await level(harness)).toBe('L2');

    // A later patch that does not touch the cost, with a lower level, keeps L2.
    await call('propose_scenario_patch', patch({ evidenceLevel: 'L1', workload: { dailyActiveUsers: 90 } }), harness.ctx);
    expect(await level(harness)).toBe('L2');
  });

  it('follows a new cost per question that has less evidence', async () => {
    const harness = setup();
    await call('propose_scenario_patch', costPatch('L2', { daxCuAverage: 3.5 }), harness.ctx);
    await call('propose_scenario_patch', costPatch('L1', { daxCuAverage: 0.5 }), harness.ctx);
    expect(await level(harness)).toBe('L1');
    await call('propose_scenario_patch', costPatch('L0', { daxCuAverage: 12 }), harness.ctx);
    expect(await level(harness)).toBe('L0');
  });

  it('falls back when the cost is edited by hand afterwards', async () => {
    const harness = setup();
    await call('propose_scenario_patch', costPatch('L2', { daxCuAverage: 3.5 }), harness.ctx);
    const scenario = harness.scenario();
    harness.setScenario({
      ...scenario,
      profiles: scenario.profiles.map((p) => (p.kind === 'parametric' ? { ...p, daxCuMedian: 9, daxCuP95: 60 } : p)),
    });
    expect(effectiveEvidence(harness.scenario(), harness.marks().evidence)).toBe('L0');
  });

  it('is L3 only when the plan uses pilot data, never because a patch says so', async () => {
    const harness = setup();
    await call('propose_scenario_patch', costPatch('L3', { daxCuAverage: 12 }), harness.ctx);
    expect(await level(harness)).toBe('L0');
    await call('propose_scenario_patch', patch({ evidenceLevel: 'L3', workload: { dailyActiveUsers: 80 } }), harness.ctx);
    expect(await level(harness)).toBe('L0');

    const scenario = harness.scenario();
    const pilot: EmpiricalProfile = {
      kind: 'empirical',
      id: 'pilot',
      name: 'Pilot',
      samples: [{ queries: 3, daxCuSeconds: 6, aiCuSeconds: 400 }],
    };
    harness.setScenario({ ...scenario, profiles: [pilot], workloads: scenario.workloads.map((w) => ({ ...w, profileId: 'pilot' })) });
    expect(await level(harness)).toBe('L3');
  });

  it('identifies the cost of every workload', () => {
    const scenario = smallScenario();
    const second = { ...defaultWorkload(), profileId: 'missing' };
    expect(costSignature({ ...scenario, workloads: [...scenario.workloads, second] })).toMatch(/\|missing$/);
  });
});

describe('run_forecast', () => {
  it('returns the summary of the engine for the current plan', async () => {
    const harness = setup();
    const result = await call('run_forecast', {}, harness.ctx);
    expect(ForecastSummarySchema.safeParse(result).success).toBe(true);
    expect(result).toMatchObject({ currentSku: 'F64', evidenceLevel: 'L0', dailyQuestions: 1600 });
    expect((result.caveats as string[])[0]).toMatch(/nothing about the model was measured; the cost per question is a number the admin typed/);
    expect((result.caveats as string[]).join(' ')).toMatch(/entered by hand/);
    expect(harness.ctx.state.lastForecast?.scenario).toBe(harness.scenario());
  });

  it('refuses while a cost that counts was not measured or typed, and says how to get it instead of making one up', async () => {
    const harness = setup({ scenario: defaultScenario() });
    const result = await call('run_forecast', {}, harness.ctx);
    expect(result.ok).toBe(false);
    expect(result.error).toContain('The cost of a query on "Data agent on a semantic model" is not measured yet.');
    expect(result.error).toContain('The planner does not guess a cost');
    expect(result.error).toContain('plan_probes');
    expect(result.error).toContain('Do not set a cost of your own.');
    expect(harness.ctx.state.lastForecast).toBeNull();
  });

  it('refuses while the data agent’s own cost is counted but not set', async () => {
    const scenario = smallScenario();
    const harness = setup({ scenario: { ...scenario, profiles: scenario.profiles.map((p) => (p.kind === 'parametric' ? { ...p, agentCuSeconds: 0 } : p)) } });
    const result = await call('run_forecast', {}, harness.ctx);
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('The data agent\'s own cost on "Data agent on a semantic model" is counted but not set.') });
  });

  it('mentions the model profile it was given', async () => {
    const harness = setup();
    await call('inspect_semantic_model', { artifactId: STUB_MODEL_ID }, harness.ctx);
    const result = (await call('run_forecast', {}, harness.ctx)) as { caveats: string[] };
    expect(result.caveats.join(' ')).toMatch(/Model profile "Sales model"/);
  });

  it('explains what prevents a forecast', async () => {
    const harness = setup({ scenario: { ...smallScenario(), workloads: [] } });
    expect(await call('run_forecast', {}, harness.ctx)).toEqual({ ok: false, error: 'Add at least one AI workload.' });
  });
});

describe('plan_probes', () => {
  it('shows the plan, runs the approved queries with progress, and reports what happened', async () => {
    const harness = setup();
    const result = await call('plan_probes', probeRequest, harness.ctx);

    expect(harness.cards).toHaveLength(1);
    expect(harness.cards[0]).toMatchObject({ kind: 'probe-plan', plan: { id: 'plan-2x2', totalExecutions: 4 } });
    expect(ProbeRunResultSchema.safeParse(result).success).toBe(true);
    expect(result).toEqual({
      planId: 'plan-2x2',
      approved: true,
      approvedPatternIds: ['p1', 'p2'],
      approvedExecutions: 4,
      detail: expect.stringMatching(/^The app ran the approved plan: 4 of 4 queries ran, 0 failed, 0 were skipped\. What each query cost shows up by itself in the probe card and in step 4: .* do not offer to read it for them\. Call read_probe_costs only if the admin asks you to read or explain the result\.$/),
      executed: 4,
      failed: 0,
      skipped: 0,
      errors: [],
      startedAt: expect.any(String),
      endedAt: expect.any(String),
    });

    expect(harness.run.started).toBe(1);
    expect(harness.run.progress[0]).toEqual({ done: 0, total: 4, label: 'Total sales' });
    expect(harness.run.progress.at(-1)).toMatchObject({ done: 4, total: 4 });
    expect(harness.run.finished).toHaveLength(1);
    expect(harness.run.finished[0].executions.map((e) => e.patternId)).toEqual(['p1', 'p1', 'p2', 'p2']);
    expect(harness.ctx.state.approvedPlan?.id).toBe('plan-2x2');
    expect(harness.ctx.state.probeRun).toBe(harness.run.finished[0]);
    expect(harness.settles).toEqual([{ outcome: 'accepted', detail: undefined }]);
  });

  it('runs nothing when the admin declines', async () => {
    const harness = setup({ answer: false });
    const result = await call('plan_probes', probeRequest, harness.ctx);
    expect(ProbeRunResultSchema.safeParse(result).success).toBe(true);
    expect(result).toEqual({
      planId: 'plan-2x2',
      approved: false,
      approvedPatternIds: [],
      approvedExecutions: 0,
      detail: 'The admin declined this probe plan. Nothing was run.',
      executed: 0,
      failed: 0,
      skipped: 0,
      errors: [],
      startedAt: null,
      endedAt: null,
    });
    expect(harness.run.started).toBe(0);
    expect(harness.ctx.state.approvedPlan).toBeNull();
    expect(harness.ctx.state.probeRun).toBeNull();
    expect(harness.settles[0].outcome).toBe('declined');
  });

  it('returns what ran so far when the admin stops the run on the card', async () => {
    const harness = setup({
      services: {
        runProbePlan: async (plan, { onProgress, signal }) => {
          onProgress({ done: 0, total: plan.totalExecutions, label: 'Total sales' });
          await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
          return {
            executions: [{ patternId: 'p1', tier: 'aggregate', startedAt: '2026-11-13T10:00:00.000Z', endedAt: '2026-11-13T10:00:02.000Z', ok: true }],
            executed: 1,
            failed: 0,
            skipped: 3,
            errors: [],
            startedAt: '2026-11-13T10:00:00.000Z',
            endedAt: '2026-11-13T10:00:03.000Z',
          };
        },
      },
    });
    const pending = call('plan_probes', probeRequest, harness.ctx);
    await waitUntil(() => harness.run.progress.length > 0);
    harness.run.stopCard.abort();
    const result = await pending;

    expect(ProbeRunResultSchema.safeParse(result).success).toBe(true);
    expect(result).toMatchObject({
      approved: true,
      executed: 1,
      skipped: 3,
      detail: expect.stringMatching(/^The admin stopped the run early: 1 of 4 planned queries ran\. What each query cost shows up by itself in the probe card and in step 4: /),
    });
    expect(harness.ctx.state.probeRun?.executed).toBe(1);
  });

  it('stops the run when the conversation is stopped', async () => {
    const controller = new AbortController();
    const harness = setup({
      signal: controller.signal,
      services: {
        runProbePlan: async (plan, { onProgress, signal }) => {
          onProgress({ done: 0, total: plan.totalExecutions, label: 'x' });
          await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
          return { executions: [], executed: 0, failed: 0, skipped: plan.totalExecutions, errors: [], startedAt: null, endedAt: null };
        },
      },
    });
    const pending = call('plan_probes', probeRequest, harness.ctx);
    await waitUntil(() => harness.run.progress.length > 0);
    controller.abort();
    expect(await pending).toMatchObject({ approved: true, executed: 0, skipped: 4, detail: expect.stringMatching(/stopped the run early/) });
  });

  it('does not start when the conversation was already stopped', async () => {
    const controller = new AbortController();
    controller.abort();
    let signalSeen: boolean | null = null;
    const harness = setup({
      signal: controller.signal,
      services: {
        runProbePlan: async (plan, { signal }) => {
          signalSeen = signal.aborted;
          return { executions: [], executed: 0, failed: 0, skipped: plan.totalExecutions, errors: [], startedAt: null, endedAt: null };
        },
      },
    });
    await call('plan_probes', probeRequest, harness.ctx);
    expect(signalSeen).toBe(true);
  });

  it('reports failures and keeps their messages short and few', async () => {
    const harness = setup({
      services: {
        runProbePlan: async () => ({
          executions: [{ patternId: 'p1', tier: 'aggregate', startedAt: '2026-11-13T10:00:00.000Z', endedAt: '2026-11-13T10:00:01.000Z', ok: false }],
          executed: 0,
          failed: 4,
          skipped: 0,
          errors: Array.from({ length: 8 }, (_, i) => `Query ${i} failed: ${'x'.repeat(400)}`),
          startedAt: '2026-11-13T10:00:00.000Z',
          endedAt: '2026-11-13T10:00:04.000Z',
        }),
      },
    });
    const result = (await call('plan_probes', probeRequest, harness.ctx)) as { errors: string[]; detail: string };
    expect(ProbeRunResultSchema.safeParse(result).success).toBe(true);
    expect(result.errors).toHaveLength(5);
    expect(result.errors.every((e) => e.length <= 200)).toBe(true);
    expect(result.detail).toBe('The app ran the approved plan: 0 of 4 queries ran, 4 failed, 0 were skipped.');
  });

  it('survives a runner that throws', async () => {
    const harness = setup({ services: { runProbePlan: () => Promise.reject(new Error('secret token abc')) } });
    const result = await call('plan_probes', probeRequest, harness.ctx);
    expect(ProbeRunResultSchema.safeParse(result).success).toBe(true);
    expect(result).toMatchObject({ approved: true, executed: 0, skipped: 4, errors: ['The probe run stopped unexpectedly.'] });
    expect(JSON.stringify(result)).not.toMatch(/secret/);
    expect(harness.run.finished).toHaveLength(1);
  });

  it('reports queries the plan builder refuses, without a card', async () => {
    const harness = setup();
    const result = await call(
      'plan_probes',
      { ...probeRequest, patterns: [{ ...probeRequest.patterns[0], dax: 'SELECT 1 FROM x' }] },
      harness.ctx
    );
    expect(result).toEqual({ ok: false, error: 'p1: the query needs an EVALUATE statement.' });
    expect(harness.cards).toEqual([]);
  });

  describe('with what the admin chose in step 4', () => {
    const settings = { queries: 36, preset: 'only-complex' as const, custom: { simple: 40, medium: 40, complex: 20 } };

    it('hands the model’s names, the admin’s number and mix, and how often it was sent back, to the service', async () => {
      const seen: { catalog: boolean; settings: unknown; attempt: number }[] = [];
      const harness = setup({
        services: {
          buildProbePlan: (request, context) => {
            seen.push({ catalog: context?.catalog !== null, settings: context?.settings, attempt: context?.attempt ?? -1 });
            return createStubServices().buildProbePlan(request, context);
          },
        },
      });
      harness.ctx.getProbeSettings = () => settings;
      await call('inspect_semantic_model', { artifactId: STUB_MODEL_ID }, harness.ctx);
      await call('plan_probes', probeRequest, harness.ctx);
      expect(seen).toEqual([{ catalog: true, settings: { queries: 36, mix: { simple: 0, medium: 0, complex: 100 } }, attempt: 0 }]);
    });

    it('tells the advisor, when it inspects a model, how many test queries and which mix the admin chose', async () => {
      const harness = setup();
      harness.ctx.getProbeSettings = () => settings;
      const result = await call('inspect_semantic_model', { artifactId: STUB_MODEL_ID }, harness.ctx);
      expect(result.testQueries).toEqual({ count: 36, complexityMix: { simple: 0, medium: 0, complex: 100 } });
      // Without settings the result is what it was.
      expect(await call('inspect_semantic_model', { artifactId: STUB_MODEL_ID }, setup().ctx)).not.toHaveProperty('testQueries');
    });

    it('counts the refusals of a model, says what the admin chose, and starts again after a plan is accepted', async () => {
      let refused = 2;
      const attempts: number[] = [];
      const harness = setup({
        services: {
          buildProbePlan: (request, context) => {
            attempts.push(context?.attempt ?? -1);
            if (refused > 0) {
              refused -= 1;
              return { ok: false, issues: ['The plan does not spread over the model yet.'] };
            }
            return createStubServices().buildProbePlan(request, context);
          },
        },
      });
      harness.ctx.getProbeSettings = () => settings;
      const first = await call('plan_probes', probeRequest, harness.ctx);
      expect(first).toEqual({ ok: false, error: 'The plan does not spread over the model yet. The admin chose 36 test queries with this mix: 100% complex.' });
      await call('plan_probes', probeRequest, harness.ctx);
      await call('plan_probes', probeRequest, harness.ctx);
      await call('plan_probes', probeRequest, harness.ctx);
      expect(attempts).toEqual([0, 1, 2, 0]);
    });

    it('does not use the names of another model', async () => {
      const seen: boolean[] = [];
      const harness = setup({
        services: {
          buildProbePlan: (request, context) => {
            seen.push(context?.catalog !== null);
            return createStubServices().buildProbePlan(request, context);
          },
        },
      });
      await call('inspect_semantic_model', { artifactId: STUB_MODEL_ID }, harness.ctx);
      await call('plan_probes', { ...probeRequest, modelArtifactId: '99999999-2222-3333-4444-555555555555' }, harness.ctx);
      expect(seen).toEqual([false]);
    });
  });
});

describe('plan_probes for the admin’s own questions', () => {
  const questions = [
    { id: 'q1', text: 'What are our total sales?' },
    { id: 'q2', text: 'Sales by month?' },
    { id: 'q3', text: 'How many refunds did we have?' },
  ];
  const own: ProbePlanRequest = {
    modelArtifactId: STUB_MODEL_ID,
    modelName: 'Sales model',
    origin: 'questions',
    patterns: [
      { id: 'q1', tier: 'aggregate', description: 'rewritten by the advisor', dax: 'EVALUATE ROW("Total", [Total Sales])', weight: 1 },
      { id: 'q2', tier: 'slice', description: 'also rewritten', dax: "EVALUATE SUMMARIZECOLUMNS('Date'[Month], \"Sales\", [Total Sales]) ORDER BY 'Date'[Month]", weight: 1 },
    ],
    unanswered: [{ id: 'q3', reason: 'The model has no table of refunds.' }],
  };
  const withQuestions = (harness: ReturnType<typeof setup>) => {
    harness.ctx.getQuestions = () => questions;
    return harness;
  };

  it('plans one query for each question in the admin’s words, and runs each once', async () => {
    const harness = withQuestions(setup());
    const result = await call('plan_probes', own, harness.ctx);
    expect(ProbeRunResultSchema.safeParse(result).success).toBe(true);
    expect(result).toMatchObject({ approved: true, approvedPatternIds: ['q1', 'q2'], approvedExecutions: 2, executed: 2 });
    expect(String(result.detail)).toContain('Calibrate tab');

    const card = harness.cards[0];
    if (card.kind !== 'probe-plan') throw new Error('expected a plan card');
    expect(card.plan.origin).toBe('questions');
    expect(card.plan.patterns.map((p) => p.description)).toEqual(['What are our total sales?', 'Sales by month?']);
    expect(card.plan.questions?.unanswered).toEqual([{ id: 'q3', text: 'How many refunds did we have?', reason: 'The model has no table of refunds.' }]);
  });

  it('hands the service the admin’s questions and none of the step 4 settings', async () => {
    const seen: { settings: unknown; questions: unknown }[] = [];
    const harness = withQuestions(
      setup({
        services: {
          buildProbePlan: (request, context) => {
            seen.push({ settings: context?.settings, questions: context?.questions });
            return createStubServices().buildProbePlan(request, context);
          },
        },
      })
    );
    harness.ctx.getProbeSettings = () => ({ queries: 36, preset: 'only-complex', custom: { simple: 40, medium: 40, complex: 20 } });
    await call('plan_probes', own, harness.ctx);
    expect(seen).toEqual([{ settings: null, questions: questions }]);
  });

  it('does not mention the test queries the admin chose when it sends the advisor back', async () => {
    const harness = withQuestions(setup());
    harness.ctx.getProbeSettings = () => ({ queries: 36, preset: 'only-complex', custom: { simple: 40, medium: 40, complex: 20 } });
    const result = await call('plan_probes', { ...own, unanswered: [] }, harness.ctx);
    expect(result.ok).toBe(false);
    expect(String(result.error)).toContain('"q3" (How many refunds did we have?)');
    expect(String(result.error)).not.toContain('test queries');
    expect(harness.cards).toHaveLength(0);
  });

  it('refuses when the admin gave no question', async () => {
    const result = await call('plan_probes', own, setup().ctx);
    expect(result).toMatchObject({ ok: false });
    expect(String(result.error)).toContain('has not given any question');
  });

  it('puts what each question cost, and how many of them the model could not answer, on the card of the costs', async () => {
    const harness = withQuestions(
      setup({
        services: {
          readProbeCosts: async (plan) => ({
            ok: true,
            planId: plan.id,
            tiers: [],
            patterns: [
              { id: 'q1', executions: 1, meanCuSeconds: 0.9, lowCuSeconds: 0.9, highCuSeconds: 0.9 },
              { id: 'q2', executions: 1, meanCuSeconds: 2.4, lowCuSeconds: 2.4, highCuSeconds: 2.4 },
            ],
            mixtureMeanCuSeconds: 1.65,
            mixtureMedianCuSeconds: 1.65,
            mixtureP95CuSeconds: 2.4,
            queries: 2,
            caveats: [],
          }),
        },
      })
    );
    const ran = (await call('plan_probes', own, harness.ctx)) as { planId: string };
    const result = await call('read_probe_costs', { planId: ran.planId }, harness.ctx);
    expect(ProbeCostResultSchema.safeParse(result).success).toBe(true);
    expect(harness.costs[0].patterns?.map((p) => [p.id, p.meanCuSeconds])).toEqual([['q1', 0.9], ['q2', 2.4]]);
    expect(harness.costs[0].plan).toMatchObject({ executions: 2, patterns: 2, questions: { asked: 3, unanswered: 1 } });
  });
});

describe('read_probe_costs', () => {
  const noPlan = { ok: false, code: 'no-plan', message: 'No approved probe plan with that id.', remedy: null };

  it('needs a plan that was approved and run, with that id', async () => {
    const harness = setup();
    expect(await call('read_probe_costs', { planId: 'plan-2x2' }, harness.ctx)).toEqual(noPlan);

    await call('plan_probes', probeRequest, harness.ctx);
    expect(await call('read_probe_costs', { planId: 'other' }, harness.ctx)).toEqual(noPlan);

    const declined = setup({ answer: false });
    await call('plan_probes', probeRequest, declined.ctx);
    expect(await call('read_probe_costs', { planId: 'plan-2x2' }, declined.ctx)).toEqual(noPlan);
  });

  it('returns the measured costs of the run and shows them, without changing the plan', async () => {
    const harness = setup();
    await call('plan_probes', probeRequest, harness.ctx);
    const before = harness.scenario();

    const result = await call('read_probe_costs', { planId: 'plan-2x2' }, harness.ctx);
    expect(ProbeCostResultSchema.safeParse(result).success).toBe(true);
    expect(result).toMatchObject({
      ok: true,
      planId: 'plan-2x2',
      mixtureMeanCuSeconds: 4,
      mixtureMedianCuSeconds: 2.5,
      mixtureP95CuSeconds: 14,
      queries: 4,
    });
    expect(harness.costs).toEqual([
      expect.objectContaining({
        planId: 'plan-2x2',
        modelArtifactId: STUB_MODEL_ID,
        modelName: 'Sales model',
        averageCuSeconds: 4,
        medianCuSeconds: 2.5,
        p95CuSeconds: 14,
        queries: 4,
      }),
    ]);
    expect(harness.scenario()).toBe(before);
  });

  it('hands the stored plan and run to the service', async () => {
    let seen: { plan: ProbePlanView; run: ProbeRunSummary } | null = null;
    const stub = createStubServices();
    const harness = setup({
      services: {
        readProbeCosts: async (plan, run) => {
          seen = { plan, run };
          return stub.readProbeCosts(plan, run);
        },
      },
    });
    await call('plan_probes', probeRequest, harness.ctx);
    await call('read_probe_costs', { planId: 'plan-2x2' }, harness.ctx);
    const received = seen as { plan: ProbePlanView; run: ProbeRunSummary } | null;
    expect(received?.plan).toBe(harness.ctx.state.approvedPlan);
    expect(received?.run).toBe(harness.ctx.state.probeRun);
  });

  it('passes on what the service says when the metrics are not ready, and shows nothing', async () => {
    const harness = setup({
      services: {
        runProbePlan: async (plan) => ({ executions: [], executed: 0, failed: 0, skipped: plan.totalExecutions, errors: [], startedAt: null, endedAt: null }),
      },
    });
    await call('plan_probes', probeRequest, harness.ctx);
    const result = await call('read_probe_costs', { planId: 'plan-2x2' }, harness.ctx);
    expect(result).toMatchObject({ ok: false, code: 'pending-refresh' });
    expect(harness.costs).toEqual([]);
  });

  it('does not pass on a result that breaks the contract', async () => {
    const harness = setup({ services: { readProbeCosts: async () => ({ ok: true, planId: 5 }) as never } });
    await call('plan_probes', probeRequest, harness.ctx);
    expect(await call('read_probe_costs', { planId: 'plan-2x2' }, harness.ctx)).toEqual({
      ok: false,
      code: 'error',
      message: 'The probe costs could not be read.',
      remedy: null,
    });
  });
});

async function waitUntil(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for the condition.');
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}
