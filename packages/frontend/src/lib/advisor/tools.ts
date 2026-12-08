/**
 * The nine function tools the advisor agent calls. They run in the browser, validate everything
 * the model sends, and answer with small JSON strings. A tool never throws: problems come back as
 * `{ "ok": false, "error": "..." }` so the model can recover.
 *
 * What changes the plan or touches the model is always the admin's decision: `propose_scenario_patch`
 * and `plan_probes` show a card and wait for it, and `plan_probes` runs the approved queries itself.
 */
import { z } from 'zod';

import { modelIdOfWorkload } from '@/lib/flow/workloads';
import type { Confidence } from '@/lib/flow/confidence';
import { agentBasisOf, measuredAgentOf, measuredDaxOf } from '@/lib/planner/agent-basis';
import { averagePct } from '@/lib/planner/baseline';
import { daxMean } from '@/lib/planner/dax-cost';
import { agentCostKnown, costIssues, daxCostKnown, scenarioIssues } from '@/lib/planner/scenario';
import type { Baseline, CostProfile, Scenario } from '@/lib/planner/types';

import {
  APP_TOOL_NAMES,
  FindModelsRequestSchema,
  FindModelsResultSchema,
  FindValuesRequestSchema,
  FindValuesResultSchema,
  InspectModelRequestSchema,
  InspectModelResultSchema,
  ProbeCostResultSchema,
  ProbePlanRequestSchema,
  ScenarioPatchSchema,
  type BaselineSource,
  type BaselineToolResult,
  type CapacityBaseline,
  type ClassCost,
  type ComplexityMix,
  type EvidenceLevel,
  type ForecastSummary,
  type InspectModelResult,
  type MeasuredQuestion,
  type ModelOutline,
  type ModelProfile,
  type PatchDecision,
  type PatternCost,
  type ProbeCostResult,
  type ProbeCostSource,
  type ProbeRunResult,
  type TierCost,
} from './contracts';
import { computePlan, EVIDENCE_RANK, isAbortError, summarizePlan } from './forecast';
import { PROFILE_NEXT_STEP } from './model-profile';
import { catalogFromOutline, indexCatalog, type ModelCatalog } from './model-catalog';
import { applyScenarioPatch } from './patch';
import { mixText, achievedMix, requestOf, type ProbeSettings } from './probe-settings';
import type { AdvisorServices, ProbePlanView, ProbeRunProgress, ProbeRunSummary } from './services';

/* ----------------------------------------------------------------------------------------- *
 * State the tools keep
 * ----------------------------------------------------------------------------------------- */

export type BaselineInfo = Extract<BaselineToolResult, { ok: true }>;

/** A model profile without the raw signals: all the panel and the forecast notes need. */
export type ProfileView = Omit<ModelProfile, 'signals'>;

/** Per conversation: what the agent has read or been told so far. */
export interface AdvisorToolState {
  /** The load the last `get_capacity_baseline` call read, needed by `useImportedLoad`. */
  lastBaseline: CapacityBaseline | null;
  baselineInfo: BaselineInfo | null;
  /** From the last `inspect_semantic_model` call. */
  modelProfile: ProfileView | null;
  modelOutline: ModelOutline | null;
  /** Every name of that model, to check test queries against: the outline the agent reads is a cut. */
  modelCatalog: { artifactId: string; catalog: ModelCatalog } | null;
  /** How many plans of test queries the app sent back for a model since the last one it accepted. */
  planRefusals: { artifactId: string; count: number } | null;
  /** The probe plan the admin approved, and what running it did. */
  approvedPlan: ProbePlanView | null;
  probeRun: ProbeRunSummary | null;
  /** Valid only while the scenario object is the one it was computed for. */
  lastForecast: { summary: ForecastSummary; scenario: Scenario } | null;
}

export function createToolState(): AdvisorToolState {
  return {
    lastBaseline: null,
    baselineInfo: null,
    modelProfile: null,
    modelOutline: null,
    modelCatalog: null,
    planRefusals: null,
    approvedPlan: null,
    probeRun: null,
    lastForecast: null,
  };
}

/** Where the evidence level of the cost per question stands, tied to the cost values it applies to. */
export interface EvidenceMark {
  level: 'L1' | 'L2';
  signature: string;
}

export interface AppliedLoad {
  source: BaselineSource;
  stale: boolean;
  /** The baseline as it was applied; the load counts as read only while the plan still has it. */
  snapshot: Baseline;
}

/** Facts about the scenario that outlive a conversation. */
export interface ScenarioMarks {
  evidence: EvidenceMark | null;
  load: AppliedLoad | null;
}

export const EMPTY_MARKS: ScenarioMarks = { evidence: null, load: null };

function profileOf(scenario: Scenario, profileId: string): CostProfile | undefined {
  return scenario.profiles.find((p) => p.id === profileId);
}

/** Identifies the cost per question of every workload, so edits after a patch are noticed. */
export function costSignature(scenario: Scenario): string {
  return scenario.workloads
    .map((w) => {
      const p = profileOf(scenario, w.profileId);
      if (!p) return 'missing';
      if (p.kind === 'empirical') return `measured:${p.id}:${p.samples.length}`;
      return `starter:${p.queriesPerQuestion}:${p.daxCuMedian}:${p.daxCuP95}:${p.agentCuSeconds}`;
    })
    .join('|');
}

export function effectiveEvidence(scenario: Scenario, mark: EvidenceMark | null): EvidenceLevel {
  const used = scenario.workloads.map((w) => profileOf(scenario, w.profileId));
  if (used.length > 0 && used.every((p) => p?.kind === 'empirical')) return 'L3';
  if (mark && mark.signature === costSignature(scenario)) return mark.level;
  return 'L0';
}

function sameCurve(a: number[], b: number[]): boolean {
  return a.length === b.length && a.every((value, index) => Math.abs(value - b[index]) < 0.05);
}

export interface LoadSource {
  source: BaselineSource;
  stale: boolean;
}

/** `manual` unless the plan still carries the load the advisor applied from a capacity read. */
export function describeLoad(scenario: Scenario, applied: AppliedLoad | null): LoadSource {
  const { baseline } = scenario;
  if (
    applied &&
    baseline.preset !== 'none' &&
    baseline.currentSku === applied.snapshot.currentSku &&
    sameCurve(baseline.hourlyPct, applied.snapshot.hourlyPct)
  ) {
    return { source: applied.source, stale: applied.stale };
  }
  return { source: 'manual', stale: false };
}

const SOURCE_NAME: Record<BaselineSource, string> = {
  'capacity-metrics': 'the Capacity Metrics app',
  fuam: 'FUAM',
  csv: 'a CSV file',
  manual: 'manual entry',
};

function loadNote(load: LoadSource, applied: AppliedLoad | null, scenario: Scenario): string | null {
  if (load.source === 'manual') {
    return scenario.baseline.preset === 'none'
      ? 'Sized as a new dedicated capacity: no existing load is assumed.'
      : 'Existing load was entered by hand, not read from the capacity.';
  }
  const sku = applied?.snapshot.currentSku ?? scenario.baseline.currentSku;
  return `Existing load was read from ${SOURCE_NAME[load.source]} (relative to ${sku})${
    load.stale ? ' and the data is stale: it is history, not current load' : ''
  }.`;
}

function profileNote(profile: ProfileView | null): string | null {
  if (!profile) return null;
  return `Model profile "${profile.modelName}": complexity ${Math.round(profile.complexityScore)} of 100 (a ranking, not a cost), confidence ${profile.confidence}.`;
}

/** The mark of the evidence level after a patch: what a patch that changes the cost per question stands for. */
export function nextEvidenceMark(
  before: Scenario,
  after: Scenario,
  mark: EvidenceMark | null,
  patchLevel: EvidenceLevel
): EvidenceMark | null {
  const level = patchLevel === 'L1' || patchLevel === 'L2' ? patchLevel : null;
  const signature = costSignature(after);
  // A patch that changed the cost per question replaces what the earlier level stood for.
  if (costSignature(before) !== signature) return level ? { level, signature } : null;
  if (level && EVIDENCE_RANK[level] > EVIDENCE_RANK[effectiveEvidence(after, mark)]) return { level, signature };
  return mark;
}

/* ----------------------------------------------------------------------------------------- *
 * Context
 * ----------------------------------------------------------------------------------------- */

export type CardOutcome = 'accepted' | 'declined' | 'failed';
/** A change the advisor proposed can also end because the plan already had it: nothing to apply, nothing wrong. */
export type PatchOutcome = CardOutcome | 'unchanged';

export interface PatchApprovalCard {
  title: string;
  rationale: string;
  evidenceLevel: EvidenceLevel;
  changes: string[];
}

export interface ApprovalHandle {
  /** True when the admin accepts. False when they decline or the conversation is reset. */
  answer: Promise<boolean>;
  /** Records what finally happened, for example that a patch could no longer be applied. */
  settle(outcome: CardOutcome, detail?: string): void;
}

export interface PatchApprovalHandle extends Omit<ApprovalHandle, 'settle'> {
  settle(outcome: PatchOutcome, detail?: string): void;
}

/** What the probe card shows while the approved queries run. */
export interface ProbeRunUi {
  /** Aborted when the admin presses Stop on the card. */
  signal: AbortSignal;
  progress(progress: ProbeRunProgress): void;
  finish(summary: ProbeRunSummary): void;
}

export interface ProbeApprovalHandle extends ApprovalHandle {
  /** After approval: switches the card to its progress state. */
  startRun(): ProbeRunUi;
}

export interface ProbeCostsCard {
  planId: string;
  modelArtifactId: string;
  modelName: string;
  /** What one query costs on average: the figure the plan takes. */
  averageCuSeconds: number;
  medianCuSeconds: number;
  p95CuSeconds: number;
  /** How many test queries the figures rest on. */
  queries: number;
  tiers: TierCost[];
  /** The same queries by the complexity the app read from their DAX. */
  classes?: ClassCost[];
  /** What each query of the plan cost, for the ones that were measured: for the admin's own questions, what each question cost. */
  patterns?: PatternCost[];
  /** How far the average can be from what these queries cost on another run (standard error, percent of the average). Null when too few were measured to tell. */
  precisionPct?: number | null;
  /** How the plan that was run was built: what the admin asked for and how it spreads over the model. */
  plan?: ProbePlanQuality;
  caveats: string[];
  /** Where the cost was read back from; the Capacity Metrics app when it does not say. */
  source?: ProbeCostSource;
}

/** What the plan of test queries was: the numbers the confidence in its measurement rests on. */
export interface ProbePlanQuality {
  /** Test queries planned, and distinct questions they came from. */
  executions: number;
  patterns: number;
  /** The complexity mix the admin asked for, and the one planned by executions. */
  asked: ComplexityMix | null;
  planned: ComplexityMix | null;
  /** How the queries spread over the model, 0 to 100; null when the model's names were not checked. */
  coverageScore: number | null;
  /** What the spread still lacked. */
  gaps: number;
  /** The admin's own questions, when the plan measured them: how many they gave, and how many have no query. */
  questions?: { asked: number; unanswered: number };
}

/** What the tools show in the chat. */
export interface ToolUi {
  showProfile(profile: ProfileView, outline: ModelOutline | null): void;
  showProbeCosts(card: ProbeCostsCard): void;
  /** A proposal that changes nothing: a neutral card that says the plan already has it and waits for no one. */
  showUnchangedPatch(card: PatchApprovalCard): void;
  askPatchApproval(card: PatchApprovalCard): PatchApprovalHandle;
  askProbeApproval(plan: ProbePlanView): ProbeApprovalHandle;
}

export interface AppliedPatch {
  title: string;
  changes: string[];
  skuChanged: boolean;
  /** Who chose it: the advisor proposed it (the default), or the admin pressed a button that applies a measurement. */
  by?: 'advisor' | 'admin';
}

export interface ToolContext {
  services: AdvisorServices;
  state: AdvisorToolState;
  ui: ToolUi;
  getScenario(): Scenario;
  applyScenario(next: Scenario, applied: AppliedPatch): void;
  getMarks(): ScenarioMarks;
  setMarks(marks: ScenarioMarks): void;
  /** What the admin chose in step 4 for a run of test queries: how many, and how heavy. The defaults when absent. */
  getProbeSettings?: () => ProbeSettings;
  /** The questions the admin gave on the Calibrate tab for the advisor to measure; what a plan with origin "questions" has to cover. */
  getQuestions?: () => MeasuredQuestion[];
  /** What the app rated the evidence behind the forecast at, so the forecast summary can carry the score. */
  getConfidence?: () => Confidence | null;
  /** Called after the state changed, so the UI can show the profile or the load that was read. */
  changed?: () => void;
  /** Aborted when the admin stops the conversation. */
  signal?: AbortSignal;
}

/* ----------------------------------------------------------------------------------------- *
 * Helpers
 * ----------------------------------------------------------------------------------------- */

export const MAX_TOOL_OUTPUT_CHARS = 8 * 1024;

/** Keeps a tool result under the limit; a result that is too big is cut and says so. */
export function capToolOutput(text: string): string {
  if (text.length <= MAX_TOOL_OUTPUT_CHARS) return text;
  let keep = MAX_TOOL_OUTPUT_CHARS - 300;
  for (;;) {
    const wrapped = JSON.stringify({
      ok: false,
      truncated: true,
      note: `The result was longer than ${MAX_TOOL_OUTPUT_CHARS} characters and was cut.`,
      partial: text.slice(0, keep),
    });
    if (wrapped.length <= MAX_TOOL_OUTPUT_CHARS || keep <= 100) return wrapped;
    keep = Math.floor(keep * 0.8);
  }
}

type ArgsResult<T> = { ok: true; value: T } | { ok: false; error: string };

function parseArgs<S extends z.ZodType>(schema: S, argsJson: string): ArgsResult<z.output<S>> {
  let raw: unknown = {};
  if (argsJson.trim().length > 0) {
    try {
      raw = JSON.parse(argsJson);
    } catch {
      return { ok: false, error: 'arguments: not valid JSON.' };
    }
  }
  const parsed = schema.safeParse(raw);
  if (parsed.success) return { ok: true, value: parsed.data };
  const issues = parsed.error.issues
    .slice(0, 3)
    .map((issue) => `${issue.path.length > 0 ? issue.path.join('.') : 'arguments'}: ${issue.message}`);
  return { ok: false, error: issues.join('; ') };
}

const errorJson = (error: string) => ({ ok: false as const, error });

const BaselineArgsSchema = z.object({
  capacityName: z.string().min(1).max(200).optional(),
  days: z.number().min(1).max(28).optional(),
});

const ProbeCostsArgsSchema = z.object({ planId: z.string().min(1).max(200) });

/* ----------------------------------------------------------------------------------------- *
 * The tools
 * ----------------------------------------------------------------------------------------- */

const round2 = (value: number) => Math.round(value * 100) / 100;
/** CU seconds for a person: more decimals below 1, since cheap queries are the usual case. */
const roundCu = (value: number) => (value >= 1 ? round2(value) : Math.round(value * 10_000) / 10_000);

/** What a measurement of the data agent says about the plan's cost, for the advisor: nothing unless the plan still rests on one. */
function measurementOf(profile: CostProfile) {
  const measured = measuredAgentOf(profile);
  if (!measured) return {};
  return {
    agentMeasurement: {
      entry: measured.entry,
      questions: measured.questions,
      measuredOn: measured.measuredOn,
      method: measured.method,
      ...(measured.agentName ? { agentName: measured.agentName } : {}),
      ...(measured.precisionPct !== undefined ? { precisionPct: measured.precisionPct } : {}),
      ...(measured.billingRows !== undefined ? { billingRows: measured.billingRows } : {}),
      daxFromMeasurement: measuredDaxOf(profile) !== null,
    },
  };
}

/** What the plan's agent figure rests on besides a measurement, for the advisor: how the figure was worked out, never "measured" for a number nobody measured. */
function basisOf(profile: CostProfile) {
  const basis = agentBasisOf(profile);
  if (basis?.kind === 'rows') {
    return {
      agentBasis: {
        kind: 'rows' as const,
        rowsPerQuestion: round2(basis.rowsPerQuestion),
        cuSecondsPerBillingRow: round2(basis.perRowCuSeconds),
        billingRows: basis.rows,
        agents: basis.agents,
        days: basis.days,
        note: 'The cost of a billing row (one AI Query operation) of other data agents on the capacity, times the billing rows a question leaves as the admin said. Not a measurement of the agent planned.',
      },
    };
  }
  if (basis?.kind === 'tokens') {
    return { agentBasis: { kind: 'tokens' as const, note: 'Worked out from the tokens a question uses at the published rates: a basis that understates the cost.' } };
  }
  return {};
}

function costOf(profile: CostProfile | undefined) {
  if (!profile) {
    return { kind: 'unmeasured' as const, queriesPerQuestion: 0, averageCuSecondsPerQuery: 0, agentCuSeconds: 0 };
  }
  if (profile.kind === 'parametric') {
    // A cost nobody gave shows as 0, never as the placeholder values of the preview.
    const dax = daxCostKnown(profile);
    return {
      // `unmeasured`: nobody measured or typed what a query costs, so it is 0 and no forecast can run. `set`: a figure
      // the model's history, test queries or the admin gave. Either way it is not a pilot's measured questions.
      kind: dax ? ('set' as const) : ('unmeasured' as const),
      queriesPerQuestion: profile.queriesPerQuestion,
      averageCuSecondsPerQuery: dax ? roundCu(daxMean(profile.daxCuMedian, profile.daxCuP95)) : 0,
      // Row-level security the admin said applies: an assumption on top of the measured average, never a measurement.
      ...(profile.rlsExtraPct !== undefined ? { rlsExtraPct: profile.rlsExtraPct } : {}),
      agentCuSeconds: agentCostKnown(profile) ? profile.agentCuSeconds : 0,
      // Present only while the plan still holds the figure a measurement of the data agent gave: how many questions it is the
      // mean of, when, with what, and of which agent. `daxFromMeasurement`: the queries per question and the cost of a query are the measurement's too.
      ...measurementOf(profile),
      ...basisOf(profile),
    };
  }
  // Measured questions: DAX per query over all samples, and the mean agent cost per question.
  const n = profile.samples.length || 1;
  const queries = profile.samples.reduce((sum, s) => sum + Math.max(1, s.queries), 0);
  const dax = profile.samples.reduce((sum, s) => sum + s.daxCuSeconds, 0);
  return {
    kind: 'measured' as const,
    samples: profile.samples.length,
    queriesPerQuestion: round2(profile.samples.reduce((sum, s) => sum + s.queries, 0) / n),
    averageCuSecondsPerQuery: roundCu(queries > 0 ? dax / queries : 0),
    agentCuSeconds: round2(profile.samples.reduce((sum, s) => sum + s.aiCuSeconds, 0) / n),
  };
}

function toolGetScenario(ctx: ToolContext) {
  const scenario = ctx.getScenario();
  const marks = ctx.getMarks();
  const { baseline } = scenario;
  const dedicated = baseline.preset === 'none';
  const load = describeLoad(scenario, marks.load);
  const profile = ctx.state.modelProfile;
  const forecast = ctx.state.lastForecast;
  const round1 = (v: number) => Math.round(v * 10) / 10;

  return {
    capacity: {
      currentSku: baseline.currentSku,
      newDedicatedCapacity: dedicated,
      existingLoad: {
        avgPct: dedicated ? 0 : round1(averagePct(baseline.hourlyPct)),
        peakPct: dedicated ? 0 : round1(Math.max(...baseline.hourlyPct)),
        source: load.source,
        stale: load.stale,
      },
      growthPct: baseline.growthPct,
    },
    workloads: scenario.workloads.map((w) => ({
      id: w.id,
      name: w.name,
      // The semantic model the admin chose in step 1. A search by name finds only the models the app owner has opened, so this id is the sure way to reach the model.
      modelArtifactId: modelIdOfWorkload(w),
      mode: w.mode,
      dailyActiveUsers: w.dailyActiveUsers,
      questionsPerUserPerDay: w.questionsPerUserPerDay,
      daxOnThisCapacity: w.daxOnThisCapacity,
      agentOnThisCapacity: w.agentOnThisCapacity,
      // Where the agent's CU-s are billed: `on-demand` (preview) means they are not on the capacity, `capacity` that they are. Only when the agent is counted.
      ...(w.mode === 'data-agent' && w.agentOnThisCapacity ? { agentBilling: w.agentOnDemand === true ? ('on-demand' as const) : ('capacity' as const) } : {}),
      cost: costOf(profileOf(scenario, w.profileId)),
    })),
    usage: scenario.usage,
    policy: { ceilingPct: scenario.policy.ceilingPct, percentile: scenario.policy.percentile, aiMarginPct: scenario.policy.aiMarginPct },
    evidenceLevel: effectiveEvidence(scenario, marks.evidence),
    modelProfile: profile
      ? {
          modelName: profile.modelName,
          complexityScore: profile.complexityScore,
          confidence: profile.confidence,
        }
      : null,
    lastForecast: forecast && forecast.scenario === scenario ? forecast.summary : null,
  };
}

async function toolGetCapacityBaseline(argsJson: string, ctx: ToolContext): Promise<BaselineToolResult | ReturnType<typeof errorJson>> {
  const args = parseArgs(BaselineArgsSchema, argsJson);
  if (!args.ok) return errorJson(args.error);

  // A new read replaces the earlier one, so a failed read cannot leave an older load to apply.
  ctx.state.lastBaseline = null;
  ctx.state.baselineInfo = null;
  ctx.changed?.();

  const { capacityName, days } = args.value;
  const { result, baseline } = await ctx.services.loadBaseline({
    ...(capacityName !== undefined ? { capacityName } : {}),
    ...(days !== undefined ? { days: Math.round(days) } : {}),
  });
  if (result.ok && baseline) {
    ctx.state.lastBaseline = baseline;
    ctx.state.baselineInfo = result;
    ctx.changed?.();
  }
  return result;
}

const invalidResult = (what: string) => ({
  ok: false as const,
  code: 'error',
  message: `${what} returned something the app could not read.`,
  remedy: null,
});

async function toolFindModels(argsJson: string, ctx: ToolContext) {
  const args = parseArgs(FindModelsRequestSchema, argsJson);
  if (!args.ok) return errorJson(args.error);
  const parsed = FindModelsResultSchema.safeParse(await ctx.services.findModels(args.value));
  return parsed.success ? parsed.data : invalidResult('The search for models');
}

async function toolFindFilterValues(argsJson: string, ctx: ToolContext) {
  const args = parseArgs(FindValuesRequestSchema, argsJson);
  if (!args.ok) return errorJson(args.error);
  const parsed = FindValuesResultSchema.safeParse(await ctx.services.findFilterValues(args.value));
  return parsed.success ? parsed.data : invalidResult('The value search');
}

type InspectOk = Extract<InspectModelResult, { ok: true }>;

/** How much of a model outline stays, from everything down to a few names, until the result fits. */
const OUTLINE_LEVELS = [
  { columns: 14, tables: 30, measures: 60, relationships: 40 },
  { columns: 10, tables: 30, measures: 45, relationships: 30 },
  { columns: 8, tables: 24, measures: 35, relationships: 24 },
  { columns: 6, tables: 20, measures: 25, relationships: 16 },
  { columns: 4, tables: 16, measures: 18, relationships: 12 },
  { columns: 3, tables: 12, measures: 12, relationships: 8 },
  { columns: 2, tables: 8, measures: 8, relationships: 6 },
  { columns: 0, tables: 6, measures: 5, relationships: 4 },
] as const;

const KIND_RANK = { fact: 0, dimension: 1, other: 2 } as const;
/** Leaves room under the 8 KB limit for the rest of the result. */
const INSPECT_BUDGET_CHARS = 7_000;

function trimOutline(outline: ModelOutline, level: (typeof OUTLINE_LEVELS)[number]): ModelOutline {
  // When tables must go, facts stay: they are what a probe query is about.
  const tables =
    outline.tables.length > level.tables
      ? [...outline.tables].sort((a, b) => KIND_RANK[a.kind] - KIND_RANK[b.kind]).slice(0, level.tables)
      : outline.tables;
  const columnsCut = tables.some((t) => t.columns.length > level.columns);
  return {
    ...outline,
    tables: tables.map((t) => (t.columns.length > level.columns ? { ...t, columns: t.columns.slice(0, level.columns) } : t)),
    measures: outline.measures.slice(0, level.measures),
    relationships: outline.relationships.slice(0, level.relationships),
    truncated:
      outline.truncated ||
      tables.length < outline.tables.length ||
      columnsCut ||
      outline.measures.length > level.measures ||
      outline.relationships.length > level.relationships,
  };
}

/** The inspect result with the outline cut down until it fits what the agent can take. */
export function fitInspectResult(result: InspectOk, budget = INSPECT_BUDGET_CHARS): InspectOk {
  let fitted = result;
  for (const level of OUTLINE_LEVELS) {
    fitted = { ...result, outline: trimOutline(result.outline, level) };
    if (JSON.stringify(fitted).length <= budget) break;
  }
  return fitted;
}

async function toolInspectModel(argsJson: string, ctx: ToolContext) {
  const args = parseArgs(InspectModelRequestSchema, argsJson);
  if (!args.ok) return errorJson(args.error);

  const { result, profile, outline, catalog } = await ctx.services.inspectModel(args.value);
  const parsed = InspectModelResultSchema.safeParse(result);
  if (!parsed.success) return invalidResult('The model inspection');
  if (!parsed.data.ok) return parsed.data;

  const checked = parsed.data;
  const shown: ProfileView = profile ?? checked.profile;
  ctx.state.modelProfile = shown;
  ctx.state.modelOutline = outline ?? checked.outline;
  ctx.state.modelCatalog = { artifactId: args.value.artifactId, catalog: catalog ?? catalogFromOutline(ctx.state.modelOutline) };
  ctx.state.planRefusals = null;
  ctx.changed?.();
  ctx.ui.showProfile(shown, ctx.state.modelOutline);

  // The admin chose how many test queries to run and how heavy: the plan is built to match it.
  const settings = ctx.getProbeSettings?.() ?? null;
  const asked = settings ? requestOf(settings) : null;
  const fitted = fitInspectResult({
    ...checked,
    nextStep: checked.nextStep.trim().length > 0 ? checked.nextStep : PROFILE_NEXT_STEP,
  });
  return asked ? { ...fitted, testQueries: { count: asked.targetQueries, complexityMix: asked.complexityMix } } : fitted;
}

const sameLoad = (a: Baseline | null, b: Baseline | null): boolean =>
  a === b ||
  (a !== null && b !== null && a.currentSku === b.currentSku && a.hourlyPct.length === b.hourlyPct.length && a.hourlyPct.every((value, hour) => value === b.hourlyPct[hour]));

/** What the agent is told when a proposal asks for what the plan already has: not an error, and no reason to try again. */
const NO_CHANGE_DETAIL =
  'The plan already has these values, or they would have no effect on it, so nothing was changed. This is not an error: do not propose it again, say in one line that the plan already holds it, and go on.';

async function toolProposePatch(argsJson: string, ctx: ToolContext): Promise<PatchDecision> {
  const args = parseArgs(ScenarioPatchSchema, argsJson);
  if (!args.ok) return { decision: 'invalid', detail: args.error };
  const patch = args.value;

  const importedLoad = (): Baseline | null =>
    ctx.state.lastBaseline ? ctx.services.baselineToPlanner(ctx.state.lastBaseline) : null;

  const proposedLoad = importedLoad();
  const preview = applyScenarioPatch(ctx.getScenario(), patch, { importedLoad: proposedLoad });
  if (!preview.ok) return { decision: 'invalid', detail: preview.reason };
  if (preview.unchanged) {
    ctx.ui.showUnchangedPatch({ title: patch.title, rationale: patch.rationale, evidenceLevel: patch.evidenceLevel, changes: [] });
    return { decision: 'unchanged', detail: NO_CHANGE_DETAIL };
  }

  const handle = ctx.ui.askPatchApproval({
    title: patch.title,
    rationale: patch.rationale,
    evidenceLevel: patch.evidenceLevel,
    changes: preview.changes,
  });
  if (!(await handle.answer)) {
    handle.settle('declined');
    return { decision: 'rejected', detail: 'The admin did not apply this change.' };
  }

  // The plan may have been edited while the card was open, so apply to what it is now. The load is the exception:
  // it depends on the days chosen in step 2, and a load that moved while the card was open is not the one approved.
  const before = ctx.getScenario();
  const currentLoad = importedLoad();
  if (patch.baseline?.useImportedLoad === true && !sameLoad(proposedLoad, currentLoad)) {
    const reason = 'The days chosen in step 2 changed while this card was open, so the load it showed no longer holds. Read the load again to propose it for the days now chosen.';
    handle.settle('failed', reason);
    return { decision: 'invalid', detail: reason };
  }
  const result = applyScenarioPatch(before, patch, { importedLoad: currentLoad });
  if (!result.ok) {
    handle.settle('failed', result.reason);
    return { decision: 'invalid', detail: result.reason };
  }
  if (result.unchanged) {
    // The admin made the same change by hand while the card was open: there is nothing left to apply.
    handle.settle('unchanged');
    return { decision: 'unchanged', detail: NO_CHANGE_DETAIL };
  }

  const marks = ctx.getMarks();
  const lastBaseline = ctx.state.lastBaseline;
  ctx.applyScenario(result.scenario, {
    title: patch.title,
    changes: result.changes,
    skuChanged: before.baseline.currentSku !== result.scenario.baseline.currentSku,
  });
  ctx.setMarks({
    evidence: nextEvidenceMark(before, result.scenario, marks.evidence, patch.evidenceLevel),
    load:
      patch.baseline?.useImportedLoad === true && lastBaseline
        ? { source: lastBaseline.source, stale: lastBaseline.quality.stale, snapshot: result.scenario.baseline }
        : marks.load,
  });
  handle.settle('accepted');
  return { decision: 'applied', detail: result.changes.join('; ') };
}

async function toolRunForecast(ctx: ToolContext): Promise<ForecastSummary | ReturnType<typeof errorJson>> {
  const scenario = ctx.getScenario();
  const issues = scenarioIssues(scenario);
  if (issues.length > 0) return errorJson(issues.join(' '));
  // The planner never guesses a cost: a forecast on a cost nobody measured or typed would be a made-up number.
  const unmeasured = costIssues(scenario);
  if (unmeasured.length > 0) {
    return errorJson(
      `${unmeasured.join(' ')} The planner does not guess a cost, so there is nothing to forecast yet. The app reads a model's history by itself once the admin has chosen it in step 1; otherwise run plan_probes to measure it with test queries, or ask the admin to type the cost in step 4. Do not set a cost of your own.`
    );
  }
  const plan = await computePlan(scenario, ctx.signal);
  const marks = ctx.getMarks();
  const load = describeLoad(scenario, marks.load);
  const summary = summarizePlan(scenario, plan, {
    level: effectiveEvidence(scenario, marks.evidence),
    baselineNote: loadNote(load, marks.load, scenario),
    profileNote: profileNote(ctx.state.modelProfile),
    confidence: ctx.getConfidence?.() ?? null,
  });
  ctx.state.lastForecast = { summary, scenario };
  return summary;
}

const wholeCount = (value: number) => (Number.isFinite(value) && value > 0 ? Math.floor(value) : 0);

/** What the agent is told after a run: the app follows the costs itself, so the agent has nothing to ask for. */
const COSTS_FOLLOW =
  'What each query cost shows up by itself in the probe card and in step 4: the app reads it from the capacity events within a minute; with the Capacity Metrics app it is there 15 to 60 minutes later and the admin presses “Check the cost now”. Tell the admin that and stop: do not offer to read it for them. Call read_probe_costs only if the admin asks you to read or explain the result.';

const COSTS_FOLLOW_QUESTIONS =
  'What each question cost shows up by itself on the Calibrate tab, and the app puts the average in the plan as the cost of a query: it reads it from the capacity events within a minute; with the Capacity Metrics app it is there 15 to 60 minutes later and the admin presses “Check the cost now”. Tell the admin that and stop: do not offer to read it for them. Call read_probe_costs only if the admin asks you to read or explain the result.';

/** One signal that aborts when any of the given ones does. */
function combineSignals(signals: (AbortSignal | undefined)[]): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController();
  const cleanups: (() => void)[] = [];
  for (const source of signals) {
    if (!source) continue;
    if (source.aborted) {
      controller.abort();
      break;
    }
    const onAbort = () => controller.abort();
    source.addEventListener('abort', onAbort, { once: true });
    cleanups.push(() => source.removeEventListener('abort', onAbort));
  }
  return { signal: controller.signal, dispose: () => cleanups.forEach((cleanup) => cleanup()) };
}

function declinedProbes(plan: ProbePlanView): ProbeRunResult {
  return {
    planId: plan.id,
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
  };
}

function probeRunResult(plan: ProbePlanView, run: ProbeRunSummary, stopped: boolean): ProbeRunResult {
  const total = plan.totalExecutions;
  const executed = wholeCount(run.executed);
  const failed = wholeCount(run.failed);
  const skipped = wholeCount(run.skipped);
  const outcome = stopped
    ? `The admin stopped the run early: ${executed} of ${total} planned queries ran.`
    : `The app ran the approved plan: ${executed} of ${total} queries ran, ${failed} failed, ${skipped} were skipped.`;
  return {
    planId: plan.id,
    approved: true,
    approvedPatternIds: plan.patterns.map((p) => p.id),
    approvedExecutions: total,
    detail: executed > 0 ? `${outcome} ${plan.origin === 'questions' ? COSTS_FOLLOW_QUESTIONS : COSTS_FOLLOW}` : outcome,
    executed,
    failed,
    skipped,
    errors: run.errors.slice(0, 5).map((error) => error.slice(0, 200)),
    startedAt: run.startedAt,
    endedAt: run.endedAt,
  };
}

/** Plans the probe queries, waits for the admin, then runs the approved ones and reports what happened. */
async function toolPlanProbes(argsJson: string, ctx: ToolContext): Promise<ProbeRunResult | ReturnType<typeof errorJson>> {
  const args = parseArgs(ProbePlanRequestSchema, argsJson);
  if (!args.ok) return errorJson(args.error);

  // The admin's own questions are what they are: the number and the mix of test queries chosen in step 4 do not apply to them.
  const questionsMode = args.value.origin === 'questions';
  const settings = questionsMode ? null : (ctx.getProbeSettings?.() ?? null);
  const asked = settings ? requestOf(settings) : null;
  const modelId = args.value.modelArtifactId.trim().toLowerCase();
  const known = ctx.state.modelCatalog;
  const catalog = known && known.artifactId.trim().toLowerCase() === modelId ? indexCatalog(known.catalog) : null;
  const refusals = ctx.state.planRefusals?.artifactId === modelId ? ctx.state.planRefusals.count : 0;

  const built = await ctx.services.buildProbePlan(args.value, {
    catalog,
    settings: asked ? { queries: asked.targetQueries, mix: asked.complexityMix } : null,
    attempt: refusals,
    ...(questionsMode ? { questions: ctx.getQuestions?.() ?? [] } : {}),
  });
  if (!built.ok) {
    ctx.state.planRefusals = { artifactId: modelId, count: refusals + 1 };
    const reasons = built.issues.slice(0, 3).join('; ') || 'The probe plan is not valid.';
    return errorJson(asked ? `${reasons} The admin chose ${asked.targetQueries} test queries with this mix: ${mixText(asked.complexityMix)}.` : reasons);
  }
  ctx.state.planRefusals = null;
  const { plan } = built;

  const handle = ctx.ui.askProbeApproval(plan);
  if (!(await handle.answer)) {
    handle.settle('declined');
    return declinedProbes(plan);
  }

  ctx.state.approvedPlan = plan;
  ctx.state.probeRun = null;
  const card = handle.startRun();
  const stop = combineSignals([ctx.signal, card.signal]);

  let run: ProbeRunSummary;
  try {
    run = await ctx.services.runProbePlan(plan, { onProgress: card.progress, signal: stop.signal });
  } catch {
    run = {
      executions: [],
      executed: 0,
      failed: 0,
      skipped: plan.totalExecutions,
      errors: ['The probe run stopped unexpectedly.'],
      startedAt: null,
      endedAt: null,
    };
  } finally {
    stop.dispose();
  }

  ctx.state.probeRun = run;
  card.finish(run);
  handle.settle('accepted');
  return probeRunResult(plan, run, stop.signal.aborted);
}

/** What the card shows for the probe costs that were read, from the plan that ran and the result. */
export function probeCostsCard(plan: ProbePlanView, result: Extract<ProbeCostResult, { ok: true }>): ProbeCostsCard {
  return {
    planId: result.planId,
    modelArtifactId: plan.modelArtifactId,
    modelName: plan.modelName,
    averageCuSeconds: result.mixtureMeanCuSeconds,
    medianCuSeconds: result.mixtureMedianCuSeconds,
    p95CuSeconds: result.mixtureP95CuSeconds,
    queries: result.queries,
    tiers: result.tiers,
    ...(result.classes ? { classes: result.classes } : {}),
    ...(result.patterns ? { patterns: result.patterns } : {}),
    precisionPct: result.precisionPct ?? null,
    plan: {
      executions: plan.totalExecutions,
      patterns: plan.patterns.length,
      asked: plan.asked?.mix ?? null,
      planned: achievedMix(plan.patterns),
      coverageScore: plan.coverage?.checked ? plan.coverage.score : null,
      gaps: plan.coverage?.gaps.length ?? 0,
      ...(plan.questions ? { questions: { asked: plan.questions.asked, unanswered: plan.questions.unanswered.length } } : {}),
    },
    caveats: result.caveats,
    source: result.source ?? 'capacity-metrics',
  };
}

async function toolReadProbeCosts(argsJson: string, ctx: ToolContext): Promise<ProbeCostResult | ReturnType<typeof errorJson>> {
  const args = parseArgs(ProbeCostsArgsSchema, argsJson);
  if (!args.ok) return errorJson(args.error);

  const { approvedPlan: plan, probeRun: run } = ctx.state;
  if (!plan || !run || plan.id !== args.value.planId) {
    return { ok: false, code: 'no-plan', message: 'No approved probe plan with that id.', remedy: null };
  }

  const parsed = ProbeCostResultSchema.safeParse(await ctx.services.readProbeCosts(plan, run));
  if (!parsed.success) {
    return { ok: false, code: 'error', message: 'The probe costs could not be read.', remedy: null };
  }
  const result = parsed.data;
  if (result.ok) ctx.ui.showProbeCosts(probeCostsCard(plan, result));
  return result;
}

/* ----------------------------------------------------------------------------------------- *
 * Entry point
 * ----------------------------------------------------------------------------------------- */

const isAppTool = (name: string): name is (typeof APP_TOOL_NAMES)[number] =>
  (APP_TOOL_NAMES as readonly string[]).includes(name);

async function dispatch(name: (typeof APP_TOOL_NAMES)[number], argsJson: string, ctx: ToolContext): Promise<unknown> {
  switch (name) {
    case 'get_scenario':
      return toolGetScenario(ctx);
    case 'get_capacity_baseline':
      return toolGetCapacityBaseline(argsJson, ctx);
    case 'find_semantic_models':
      return toolFindModels(argsJson, ctx);
    case 'inspect_semantic_model':
      return toolInspectModel(argsJson, ctx);
    case 'find_filter_values':
      return toolFindFilterValues(argsJson, ctx);
    case 'propose_scenario_patch':
      return toolProposePatch(argsJson, ctx);
    case 'run_forecast':
      return toolRunForecast(ctx);
    case 'plan_probes':
      return toolPlanProbes(argsJson, ctx);
    case 'read_probe_costs':
      return toolReadProbeCosts(argsJson, ctx);
  }
}

const FAILURE_TEXT: Record<(typeof APP_TOOL_NAMES)[number], string> = {
  get_scenario: 'The plan could not be read.',
  get_capacity_baseline: 'The capacity load could not be read.',
  find_semantic_models: 'The search for semantic models failed.',
  inspect_semantic_model: 'The model could not be inspected.',
  find_filter_values: 'The filter values could not be looked up.',
  propose_scenario_patch: 'The change could not be proposed.',
  run_forecast: 'The forecast could not run.',
  plan_probes: 'The probe plan could not be run.',
  read_probe_costs: 'The probe costs could not be read.',
};

/** Runs one tool and returns its result as a JSON string of at most 8 KB. Never throws. */
export async function runTool(name: string, argsJson: string, ctx: ToolContext): Promise<string> {
  if (!isAppTool(name)) return JSON.stringify(errorJson(`Unknown tool "${name.slice(0, 60)}".`));
  try {
    return capToolOutput(JSON.stringify(await dispatch(name, argsJson, ctx)));
  } catch (error) {
    if (isAbortError(error)) return JSON.stringify(errorJson('The request was cancelled.'));
    // The message of an unexpected error may carry internals, so only a fixed text goes to the model.
    return JSON.stringify(errorJson(FAILURE_TEXT[name]));
  }
}
