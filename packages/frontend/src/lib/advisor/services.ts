/**
 * What the advisor needs from the parts of the app it does not own: reading a capacity's load,
 * finding and inspecting semantic models, running approved probe queries and reading what they cost.
 * The tools talk to this interface only, so the real implementations (baseline reader, Fabric IQ
 * client, probe runner) are wired in one place (`services-live.ts`) and the tools can be tested
 * with the deterministic fakes below.
 */
import type { Baseline } from '@/lib/planner/types';

import type {
  BaselineToolResult,
  CapacityBaseline,
  ComplexityMix,
  FindModelsRequest,
  FindModelsResult,
  FindValuesRequest,
  FindValuesResult,
  InspectModelRequest,
  InspectModelResult,
  MeasuredQuestion,
  ModelOutline,
  ModelProfile,
  ModelSignals,
  ProbeCostResult,
  ProbePlanRequest,
  QueryTier,
} from './contracts';
import { shapeOf } from './dax-shape';
import { catalogFromOutline, type CatalogIndex, type ModelCatalog } from './model-catalog';
import { PROFILE_NEXT_STEP } from './model-profile';
import { allocateExecutions, analyzeDax, buildProbePlan as buildRealProbePlan, type ProbePlan } from './probes';

/** An admin-approved set of probe queries. */
export type ProbePlanView = ProbePlan;

export interface ProbeExecutionView {
  patternId: string;
  tier: QueryTier;
  startedAt: string;
  endedAt: string | null;
  ok: boolean | null;
}

/** What a probe run did: every query that was tried, with its time window, and the totals. */
export interface ProbeRunSummary {
  executions: ProbeExecutionView[];
  /** Queries that ran. */
  executed: number;
  /** Queries that were tried and failed. */
  failed: number;
  /** Planned queries that never ran, for example because the admin stopped the run. */
  skipped: number;
  /** The first few problems, in words the admin can read. */
  errors: string[];
  startedAt: string | null;
  endedAt: string | null;
}

export interface ProbeRunProgress {
  done: number;
  total: number;
  /** The query pattern being run. */
  label: string;
}

export interface ProbeRunHooks {
  onProgress(progress: ProbeRunProgress): void;
  /** Aborted when the admin presses Stop: the run returns what it did so far. */
  signal: AbortSignal;
}

/** A plan of probe queries the admin can approve, or the reasons there is none. */
export type ProbePlanBuild = { ok: true; plan: ProbePlanView } | { ok: false; issues: string[] };

/** What a plan is built against: the model's names, what the admin chose, and how often the advisor was already sent back. */
export interface ProbePlanContext {
  catalog: CatalogIndex | null;
  /** What the admin chose in step 4; null when nothing was chosen, and the request says how many queries run. */
  settings: { queries: number; mix: ComplexityMix } | null;
  attempt: number;
  /** The admin's own questions, for a plan with origin "questions". */
  questions?: MeasuredQuestion[] | null;
}

export interface AdvisorServices {
  loadBaseline(args: {
    capacityName?: string;
    days?: number;
  }): Promise<{ result: BaselineToolResult; baseline: CapacityBaseline | null }>;
  /** The planner's existing-load shape for a baseline that was read. */
  baselineToPlanner(baseline: CapacityBaseline): Baseline;
  findModels(request: FindModelsRequest): Promise<FindModelsResult>;
  inspectModel(
    request: InspectModelRequest
  ): Promise<{ result: InspectModelResult; profile: ModelProfile | null; outline: ModelOutline | null; catalog?: ModelCatalog | null }>;
  findFilterValues(request: FindValuesRequest): Promise<FindValuesResult>;
  /** The plan of probe queries, or why there is none. Asks the app where the cost can be read back from, so it can wait. */
  buildProbePlan(request: ProbePlanRequest, context?: ProbePlanContext): ProbePlanBuild | Promise<ProbePlanBuild>;
  /** Runs an approved plan one query at a time. Must not throw; failures are part of the summary. */
  runProbePlan(plan: ProbePlanView, hooks: ProbeRunHooks): Promise<ProbeRunSummary>;
  readProbeCosts(plan: ProbePlanView, run: ProbeRunSummary): Promise<ProbeCostResult>;
}

/* ----------------------------------------------------------------------------------------- *
 * Deterministic fakes for tests and local development. They never touch Fabric.
 * ----------------------------------------------------------------------------------------- */

export const STUB_MODEL_ID = '11111111-2222-3333-4444-555555555555';
/** Models with this id are refused by the fakes, to exercise the failure paths. */
export const STUB_DENIED_MODEL_ID = '00000000-0000-0000-0000-000000000000';

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/** A fresh, business-hours shaped load on an F64 with a peak of 72%. */
export function stubCapacityBaseline(overrides: Partial<CapacityBaseline> = {}): CapacityBaseline {
  const hourlyAvgPct = Array.from({ length: 24 }, (_, hour) =>
    hour >= 8 && hour < 18 ? round1(35 + 10 * Math.sin(((hour - 8) / 9) * Math.PI)) : 18
  );
  const hourlyP95Pct = hourlyAvgPct.map((value) => round1(value * 1.6));
  return {
    version: 1,
    source: 'capacity-metrics',
    capacityId: '00000000-0000-0000-0000-000000000001',
    capacityName: 'Stub capacity',
    window: { from: '2026-10-30T00:00:00Z', to: '2026-11-13T00:00:00Z', days: 14 },
    utcOffsetHours: 0,
    currentSku: 'F64',
    hourlyAvgPct,
    hourlyP95Pct,
    summary: {
      avgPct: round1(hourlyAvgPct.reduce((sum, value) => sum + value, 0) / 24),
      peakPct: Math.max(...hourlyP95Pct),
    },
    quality: {
      newestTimepoint: '2026-11-12T23:59:30Z',
      ageHours: 1,
      stale: false,
      coveragePct: 99,
      outliersExcluded: 0,
      throttledMinutes: 0,
      samplingSkuCu: 64,
      flags: [],
    },
    ...overrides,
  };
}

function toolResultOf(baseline: CapacityBaseline): BaselineToolResult {
  const busiestHour = baseline.hourlyP95Pct.indexOf(Math.max(...baseline.hourlyP95Pct));
  return {
    ok: true,
    source: baseline.source,
    capacityName: baseline.capacityName,
    currentSku: baseline.currentSku,
    windowFrom: baseline.window.from,
    windowTo: baseline.window.to,
    avgPct: baseline.summary.avgPct,
    peakPct: baseline.summary.peakPct,
    busiestHour,
    quality: baseline.quality,
    caveat: baseline.quality.stale ? 'The data is older than 48 hours.' : null,
  };
}

/** Planner shape of a baseline: the busy (P95) day, as a custom hourly curve. */
export function stubBaselineToPlanner(baseline: CapacityBaseline): Baseline {
  const hourlyPct = baseline.hourlyP95Pct.map(round1);
  return {
    currentSku: baseline.currentSku,
    preset: 'custom',
    avgPct: round1(hourlyPct.reduce((sum, value) => sum + value, 0) / 24),
    peakPct: Math.max(...hourlyPct),
    hourlyPct,
    growthPct: 0,
  };
}

export function stubModelSignals(artifactId: string, modelName = 'Sales model'): ModelSignals {
  return {
    artifactId,
    modelName,
    workspaceName: 'Sales',
    storage: { import: 8, directQuery: 0, dual: 0, directLake: 0 },
    tables: { total: 8, facts: 2, calculatedTables: 0 },
    columns: { total: 80, calculated: 2 },
    largestTableRows: null,
    totalRows: null,
    modelSizeMb: null,
    relationships: { total: 7, manyToMany: 0, bidirectional: 1 },
    measures: { total: 24 },
    measureLogic: null,
    calculationGroups: 0,
    security: { rls: false, ols: false },
    aiReadiness: { hasCustomInstructions: true, verifiedAnswers: 3 },
    notes: [],
  };
}

export function stubModelOutline(modelName = 'Sales model'): ModelOutline {
  return {
    modelName,
    workspaceName: 'Sales',
    tables: [
      {
        name: 'Sales',
        kind: 'fact',
        storageMode: 'Import',
        columnCount: 12,
        columns: [
          { name: 'ProductKey', type: 'Int64' },
          { name: 'OrderDate', type: 'DateTime' },
          { name: 'Amount', type: 'Decimal' },
        ],
        measureCount: 2,
      },
      {
        name: 'Product',
        kind: 'dimension',
        storageMode: 'Import',
        columnCount: 6,
        columns: [
          { name: 'ProductKey', type: 'Int64' },
          { name: 'Category', type: 'String' },
        ],
        measureCount: 0,
      },
      {
        name: 'Date',
        kind: 'dimension',
        storageMode: 'Import',
        columnCount: 5,
        columns: [
          { name: 'Date', type: 'DateTime' },
          { name: 'Month', type: 'String' },
        ],
        measureCount: 0,
      },
    ],
    measures: [
      { name: 'Total Sales', table: 'Sales', format: '#,0' },
      { name: 'Order Count', table: 'Sales', format: null },
    ],
    relationships: [
      'Sales[ProductKey] -> Product[ProductKey] (many to one)',
      'Sales[OrderDate] -> Date[Date] (many to one)',
    ],
    hasCustomInstructions: true,
    verifiedAnswers: 3,
    truncated: false,
  };
}

function stubProfile(signals: ModelSignals): ModelProfile {
  const storage = signals.storage;
  const score = Math.min(
    100,
    Math.round(
      10 +
        storage.directQuery * 12 +
        signals.relationships.bidirectional * 6 +
        signals.relationships.manyToMany * 10 +
        signals.measures.total / 8 +
        (signals.largestTableRows ?? 0) / 5_000_000
    )
  );
  const unknowns: string[] = [];
  const whyUnknown: Record<string, string> = {};
  if (signals.measureLogic === null) {
    unknowns.push('measure logic');
    whyUnknown['measure logic'] = 'Stub: the expressions were not read.';
  }
  if (signals.largestTableRows === null) {
    unknowns.push('table sizes');
    whyUnknown['table sizes'] = 'Stub: no row counts.';
  }
  return {
    version: 1,
    artifactId: signals.artifactId,
    modelName: signals.modelName,
    complexityScore: score,
    confidence: unknowns.length > 1 ? 'low' : unknowns.length === 1 ? 'medium' : 'high',
    facts: [`${signals.tables.total} tables, ${signals.columns.total} columns, ${signals.measures.total} measures, ${signals.relationships.total} relationships.`],
    unknowns,
    whyUnknown,
    riskFlags:
      signals.relationships.bidirectional > 0
        ? [
            {
              code: 'bidirectional',
              severity: 'warn',
              message: 'Bidirectional relationships make filters slower.',
              evidence: `${signals.relationships.bidirectional} bidirectional relationships`,
            },
          ]
        : [],
    rationale: [`Score from structure only (${signals.tables.total} tables, ${signals.measures.total} measures).`],
    evidenceLevel: 'L1',
    signals,
  };
}

function withoutSignals(profile: ModelProfile): Omit<ModelProfile, 'signals'> {
  return {
    version: profile.version,
    artifactId: profile.artifactId,
    modelName: profile.modelName,
    complexityScore: profile.complexityScore,
    confidence: profile.confidence,
    facts: profile.facts,
    unknowns: profile.unknowns,
    whyUnknown: profile.whyUnknown,
    riskFlags: profile.riskFlags,
    rationale: profile.rationale,
    evidenceLevel: profile.evidenceLevel,
  };
}

const denied = (what: string) => ({
  ok: false as const,
  code: 'no-permission',
  message: `The app is not allowed to ${what}.`,
  remedy: 'Ask the model owner to give the app owner access.',
});

export function createStubServices(overrides: Partial<AdvisorServices> = {}): AdvisorServices {
  const services: AdvisorServices = {
    async loadBaseline(args) {
      if (args.capacityName === 'missing') {
        return {
          result: {
            ok: false,
            code: 'no-data',
            message: 'No capacity with that name was found.',
            remedy: 'Check the capacity name in the Fabric admin portal.',
          },
          baseline: null,
        };
      }
      const baseline = stubCapacityBaseline({ capacityName: args.capacityName ?? 'Stub capacity' });
      return { result: toolResultOf(baseline), baseline };
    },
    baselineToPlanner: stubBaselineToPlanner,
    async findModels({ query }) {
      if (/forbidden/i.test(query)) return denied('search for models');
      if (/nothing|none/i.test(query)) {
        return { ok: true, models: [], note: 'No semantic model matched that search.' };
      }
      return {
        ok: true,
        models: [
          { artifactId: STUB_MODEL_ID, name: 'Sales model', workspaceName: 'Sales', type: 'Semantic Model' },
          { artifactId: '22222222-3333-4444-5555-666666666666', name: 'Finance model', workspaceName: null, type: 'Semantic Model' },
        ],
        note: null,
      };
    },
    async inspectModel({ artifactId }) {
      if (artifactId === STUB_DENIED_MODEL_ID) {
        return { result: denied('read this model'), profile: null, outline: null };
      }
      const profile = stubProfile(stubModelSignals(artifactId));
      const outline = stubModelOutline(profile.modelName);
      return {
        result: {
          ok: true,
          profile: withoutSignals(profile),
          outline,
          nextStep: PROFILE_NEXT_STEP,
        },
        profile,
        outline,
        catalog: catalogFromOutline(outline),
      };
    },
    async findFilterValues({ artifactId, terms }) {
      if (artifactId === STUB_DENIED_MODEL_ID) return denied('search this model');
      return {
        ok: true,
        matches: terms.slice(0, 10).map((term, index) => ({
          term,
          table: 'Product',
          column: 'Category',
          value: term.charAt(0).toUpperCase() + term.slice(1),
          score: round1(1 - index * 0.05),
        })),
      };
    },
    buildProbePlan(request, context) {
      // The admin's own questions are checked against their list: the real builder does that, and touches nothing outside.
      if (request.origin === 'questions') return buildRealProbePlan(request, new Date(), context ?? {});
      const issues: string[] = [];
      for (const pattern of request.patterns) {
        if (!/\bEVALUATE\b/i.test(pattern.dax)) issues.push(`${pattern.id}: the query needs an EVALUATE statement.`);
      }
      if (issues.length > 0) return { ok: false, issues };
      const total = request.patterns.reduce((sum, p) => sum + p.weight, 0) || 1;
      const totalExecutions = context?.settings?.queries ?? request.targetQueries ?? request.patterns.length * (request.repeats ?? 2);
      const executions = allocateExecutions(
        request.patterns.map((p) => p.weight),
        totalExecutions
      );
      const index = context?.catalog ?? null;
      return {
        ok: true,
        plan: {
          id: `plan-${request.patterns.length}x${Math.max(1, Math.round(totalExecutions / request.patterns.length))}`,
          modelArtifactId: request.modelArtifactId,
          modelName: request.modelName,
          repeats: Math.max(1, Math.round(totalExecutions / request.patterns.length)),
          patterns: request.patterns.map((p, i) => {
            const shape = shapeOf(p.dax, index);
            return {
              id: p.id,
              tier: p.tier,
              description: p.description,
              dax: p.dax,
              weight: p.weight / total,
              executions: executions[i],
              reach: analyzeDax(p.dax).reach,
              complexity: shape.complexity,
              shapes: shape.shapes,
              calcs: shape.calcs,
              why: shape.why,
              tables: shape.tables,
              measures: shape.measures,
            };
          }),
          totalExecutions,
          warnings: [],
        },
      };
    },
    async runProbePlan(plan, { onProgress, signal }) {
      const executions: ProbeExecutionView[] = [];
      const startedAt = new Date().toISOString();
      const queue = plan.patterns.flatMap((pattern) => Array.from({ length: pattern.executions }, () => pattern));
      for (const pattern of queue) {
        if (signal.aborted) break;
        onProgress({ done: executions.length, total: plan.totalExecutions, label: pattern.description || pattern.id });
        // A turn of the event loop, so a Stop that arrives meanwhile is seen before the next query.
        await Promise.resolve();
        const begin = new Date().toISOString();
        executions.push({ patternId: pattern.id, tier: pattern.tier, startedAt: begin, endedAt: new Date().toISOString(), ok: true });
      }
      onProgress({ done: executions.length, total: plan.totalExecutions, label: '' });
      return {
        executions,
        executed: executions.length,
        failed: 0,
        skipped: Math.max(0, plan.totalExecutions - executions.length),
        errors: [],
        startedAt,
        endedAt: new Date().toISOString(),
      };
    },
    async readProbeCosts(plan, run) {
      const done = run.executions.filter((e) => e.endedAt !== null && e.ok === true);
      if (done.length === 0) {
        return {
          ok: false,
          code: 'pending-refresh',
          message: 'The capacity metrics have not caught up with the probe queries yet.',
          remedy: 'Wait a few minutes and read the probe costs again.',
        };
      }
      const tiers = [...new Set(done.map((e) => e.tier))].map((tier) => ({
        tier,
        executions: done.filter((e) => e.tier === tier).length,
        meanCuSeconds: 3,
        lowCuSeconds: 1.5,
        highCuSeconds: 6,
        basis: 'item-operation' as const,
      }));
      return {
        ok: true,
        planId: plan.id,
        tiers,
        mixtureMeanCuSeconds: 4,
        mixtureMedianCuSeconds: 2.5,
        mixtureP95CuSeconds: 14,
        queries: done.length,
        caveats: ['Stub values for tests.'],
      };
    },
  };
  return { ...services, ...overrides };
}
