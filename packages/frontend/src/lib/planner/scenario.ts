import { presetHourly } from './baseline';
import { AI_MARGIN, LIMITS, SKUS } from './constants';
import { DAX_TAIL, MAX_RLS_EXTRA_PCT, daxFromMean } from './dax-cost';
import { UNMEASURED_NAME, tokenCuSeconds } from './profiles';
import type {
  AgentMode,
  Baseline,
  BaselinePreset,
  CostProfile,
  EmpiricalProfile,
  ParametricProfile,
  Policy,
  QuestionSample,
  Scenario,
  SimulationRequest,
  SimWorkload,
  UsagePattern,
  Workload,
} from './types';

let counter = 0;

export function newId(prefix: string): string {
  counter += 1;
  return `${prefix}-${Math.random().toString(36).slice(2, 8)}${counter}`;
}

export const STARTER_PROFILE_ID = 'starter';

/** How many DAX queries a question runs until the model's history, a test, a pilot or the admin says otherwise. */
export const DEFAULT_QUERIES_PER_QUESTION = 3;

/**
 * What a cost profile starts as: nothing. What a query costs and what the data agent's own tokens cost are zero until
 * the model's history, test queries, a pilot or the admin gives them (a zero shows as an empty field, and the forecast
 * waits for it): the planner has no figure of its own for them. Only how many queries a question runs starts from an
 * assumption, which the admin can change.
 */
export function unmeasuredProfile(): ParametricProfile {
  return {
    kind: 'parametric',
    id: STARTER_PROFILE_ID,
    name: UNMEASURED_NAME,
    queriesPerQuestion: DEFAULT_QUERIES_PER_QUESTION,
    ...daxFromMean(0),
    agentCuSeconds: 0,
  };
}

/** What a query costs is known: a pilot measured questions, or the history, test queries or the admin gave a figure. */
export function daxCostKnown(profile: CostProfile | undefined): boolean {
  if (!profile) return false;
  if (profile.kind === 'empirical') return profile.samples.length > 0;
  return profile.daxCuMedian > 0;
}

/** What the data agent's own tokens cost is known: a pilot measured it, or the admin or the capacity's agents gave a figure. */
export function agentCostKnown(profile: CostProfile | undefined): boolean {
  if (!profile) return false;
  if (profile.kind === 'empirical') return profile.samples.some((s) => s.aiCuSeconds > 0);
  return profile.agentCuSeconds > 0;
}

/** What stops a forecast from being a recommendation: a cost that counts and that nobody measured or typed. */
export function costIssues(scenario: Pick<Scenario, 'workloads' | 'profiles'>): string[] {
  const issues: string[] = [];
  for (const w of scenario.workloads) {
    const profile = scenario.profiles.find((p) => p.id === w.profileId);
    if (w.daxOnThisCapacity && !daxCostKnown(profile)) issues.push(`The cost of a query on "${w.name}" is not measured yet.`);
    else if (w.mode === 'data-agent' && w.agentOnThisCapacity && !agentCostKnown(profile)) {
      issues.push(`The data agent's own cost on "${w.name}" is counted but not set.`);
    }
  }
  return issues;
}

export function defaultBaseline(): Baseline {
  return {
    currentSku: 'F64',
    preset: 'business',
    avgPct: 35,
    peakPct: 60,
    hourlyPct: presetHourly('business', 35, 60),
    growthPct: 0,
  };
}

export function defaultUsage(): UsagePattern {
  return {
    startHour: 8,
    endHour: 18,
    peakHour: 10,
    peakSharePct: 18,
    questionsPerSession: 4,
    thinkTimeSeconds: 45,
    dailyVolumeCvPct: 15,
  };
}

export function defaultWorkload(profileId: string = STARTER_PROFILE_ID): Workload {
  return {
    id: newId('wl'),
    name: 'Data agent on a semantic model',
    mode: 'data-agent',
    dailyActiveUsers: 200,
    questionsPerUserPerDay: 8,
    profileId,
    daxOnThisCapacity: true,
    agentOnThisCapacity: true,
  };
}

export function defaultPolicy(): Policy {
  return { ceilingPct: 80, percentile: 0.95, aiMarginPct: AI_MARGIN.defaultPct, runs: 100, seed: 2026 };
}

export function defaultScenario(): Scenario {
  return {
    version: 1,
    baseline: defaultBaseline(),
    profiles: [unmeasuredProfile()],
    workloads: [defaultWorkload()],
    usage: defaultUsage(),
    policy: defaultPolicy(),
  };
}

export function dailyQuestions(scenario: Pick<Scenario, 'workloads'>): number {
  return scenario.workloads.reduce(
    (sum, w) => sum + w.dailyActiveUsers * w.questionsPerUserPerDay,
    0
  );
}

/**
 * Adds pilot measurements. Used for every workload, they replace the typed or measured averages. A pilot that measured
 * the data agent's own cost counts it: the admin measured it on purpose.
 */
export function withMeasuredProfile(
  scenario: Scenario,
  profile: EmpiricalProfile,
  assignToAll: boolean
): Scenario {
  if (!assignToAll) return { ...scenario, profiles: [...scenario.profiles, profile] };
  const measuredAgent = profile.samples.some((s) => s.aiCuSeconds > 0);
  return {
    ...scenario,
    profiles: [...scenario.profiles.filter((p) => p.kind !== 'parametric'), profile],
    workloads: scenario.workloads.map((w) => ({
      ...w,
      profileId: profile.id,
      ...(measuredAgent ? { mode: 'data-agent' as const, agentOnThisCapacity: true } : {}),
    })),
  };
}

/** Human-readable problems that prevent a forecast. Empty means the scenario can be simulated. */
export function scenarioIssues(scenario: Pick<Scenario, 'workloads' | 'profiles'>): string[] {
  const issues: string[] = [];
  if (scenario.workloads.length === 0) issues.push('Add at least one AI workload.');
  if (dailyQuestions(scenario) > LIMITS.maxDailyQuestions) {
    issues.push(
      `More than ${LIMITS.maxDailyQuestions.toLocaleString('en-US')} questions a day. Reduce users or questions per user.`
    );
  }
  for (const w of scenario.workloads) {
    if (!scenario.profiles.some((p) => p.id === w.profileId)) {
      issues.push(`"${w.name}" uses a cost profile that no longer exists.`);
    }
  }
  return issues;
}

export interface SimulationInputs {
  workloads: Workload[];
  profiles: CostProfile[];
  usage: UsagePattern;
  runs: number;
  seed: number;
}

export function simulationRequestFrom(inputs: SimulationInputs): SimulationRequest {
  const profiles = new Map<string, CostProfile>(inputs.profiles.map((p) => [p.id, p]));
  const workloads: SimWorkload[] = inputs.workloads
    .filter((w) => w.dailyActiveUsers > 0 && w.questionsPerUserPerDay > 0)
    .map((w) => ({
      mode: w.mode,
      dailyActiveUsers: w.dailyActiveUsers,
      questionsPerUserPerDay: w.questionsPerUserPerDay,
      countDax: w.daxOnThisCapacity,
      countTokens: w.mode === 'data-agent' && w.agentOnThisCapacity,
      profile: profiles.get(w.profileId) ?? inputs.profiles[0],
    }));

  return {
    workloads,
    usage: inputs.usage,
    scales: [1],
    runs: inputs.runs,
    seed: inputs.seed,
  };
}

export function buildSimulationRequest(scenario: Scenario): SimulationRequest {
  return simulationRequestFrom({
    workloads: scenario.workloads,
    profiles: scenario.profiles,
    usage: scenario.usage,
    runs: scenario.policy.runs,
    seed: scenario.policy.seed,
  });
}

// ---------------------------------------------------------------------------
// JSON import and export
// ---------------------------------------------------------------------------

export function serializeScenario(scenario: Scenario): string {
  return JSON.stringify({ app: 'fabric-ai-cu-planner', ...scenario }, null, 2);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function num(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

function str(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim().slice(0, 80) : fallback;
}

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

/**
 * The planner used to start every plan from one of three made-up costs per question, named Light, Typical and Heavy
 * after their size. A file saved then holds one of them as the profile's numbers (named after it while they were
 * unchanged), or names the starter in a `preset` field. They were never a measurement, so a plan that still carries one
 * counts as having no cost: it is read as "not measured yet" and the admin is told.
 */
const RETIRED_STARTER_NAMES = ['Light questions', 'Typical questions', 'Heavy questions'] as const;
/** Queries per question, DAX median, DAX P95 and agent CU-seconds of each retired starter, in the order of the names. */
const RETIRED_STARTER_NUMBERS = [
  [2, 1, 10, 1_500],
  [3, 2, 30, 3_550],
  [5, 5, 100, 8_050],
] as const;
const RETIRED_STARTER_IDS = ['light', 'typical', 'heavy'];

/** The data agent's CU-seconds per question a file gives: the number, or, in files saved before it was one number, what the token counts come to. */
function agentCuSecondsOf(value: Record<string, unknown>): number {
  if ('agentCuSeconds' in value) return num(value.agentCuSeconds, 0, 0, 1e7);
  return tokenCuSeconds(num(value.inputTokens, 0, 0, 5e6), num(value.cachedInputSharePct, 0, 0, 100) / 100, num(value.outputTokens, 0, 0, 5e6));
}

function isRetiredStarter(value: Record<string, unknown>, name: string): boolean {
  const named = [value.preset, value.presetId].some((id) => typeof id === 'string' && RETIRED_STARTER_IDS.includes(id.trim().toLowerCase()));
  if (named) return true;
  const at = RETIRED_STARTER_NAMES.indexOf(name as (typeof RETIRED_STARTER_NAMES)[number]);
  if (at < 0) return false;
  const [queries, median, p95, agent] = RETIRED_STARTER_NUMBERS[at];
  return value.queriesPerQuestion === queries && value.daxCuMedian === median && value.daxCuP95 === p95 && Math.abs(agentCuSecondsOf(value) - agent) < 1e-6;
}

/** What a file said, and what the planner could not take from it: the notes are for the admin, once, when it is loaded. */
interface ProfileNotes {
  retiredStarter: boolean;
}

function normalizeProfile(value: unknown, notes: ProfileNotes): CostProfile | null {
  if (!isRecord(value)) return null;
  const id = str(value.id, newId('pr'));
  const name = str(value.name, 'Cost profile');

  if (value.kind === 'empirical' && Array.isArray(value.samples)) {
    const samples: QuestionSample[] = [];
    for (const raw of value.samples.slice(0, LIMITS.maxProfileSamples)) {
      if (!isRecord(raw)) continue;
      samples.push({
        queries: num(raw.queries, 0, 0, 1000),
        daxCuSeconds: num(raw.daxCuSeconds, 0, 0, 1e9),
        aiCuSeconds: num(raw.aiCuSeconds, 0, 0, 1e9),
      });
    }
    return samples.length > 0 ? { kind: 'empirical', id, name, samples } : null;
  }

  if (value.kind === 'parametric') {
    if (isRetiredStarter(value, name)) {
      notes.retiredStarter = true;
      // The queries per question of a starter were part of it, like its costs: it goes back to where a plan starts.
      return { ...unmeasuredProfile(), id };
    }
    // A cost the file does not give stays empty (zero): the planner does not fill it in.
    const median = num(value.daxCuMedian, 0, 0, 1e6);
    const rlsExtraPct = typeof value.rlsExtraPct === 'number' ? num(value.rlsExtraPct, 0, 0, MAX_RLS_EXTRA_PCT) : undefined;
    return {
      kind: 'parametric',
      id,
      name,
      queriesPerQuestion: num(value.queriesPerQuestion, DEFAULT_QUERIES_PER_QUESTION, 1, 100),
      daxCuMedian: median,
      daxCuP95: Math.max(median, num(value.daxCuP95, median * DAX_TAIL, 0, 1e7)),
      ...(rlsExtraPct !== undefined ? { rlsExtraPct } : {}),
      agentCuSeconds: agentCuSecondsOf(value),
    };
  }
  return null;
}

/** Said once, when a file that still carries one of the retired starter costs is loaded. */
export const RETIRED_STARTER_NOTE = `This file used one of the planner’s former starter costs (Light, Typical or Heavy). They were never measurements and are not offered any more, so what a query costs and what the data agent costs are not set, and the queries per question is back to ${DEFAULT_QUERIES_PER_QUESTION}: measure them or type them in step 4.`;

export type ScenarioParseResult =
  | { ok: true; scenario: Scenario; /** What the admin should be told about the file, if anything. */ notes: string[] }
  | { ok: false; error: string };

/** Validates untrusted JSON and returns a safe scenario, clamping out-of-range numbers. */
export function parseScenario(text: string): ScenarioParseResult {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, error: 'The file is not valid JSON.' };
  }
  if (!isRecord(raw) || raw.version !== 1) {
    return { ok: false, error: 'This is not a planner scenario file (version 1).' };
  }

  const defaults = defaultScenario();

  const notes: ProfileNotes = { retiredStarter: false };
  const profiles: CostProfile[] = [];
  if (Array.isArray(raw.profiles)) {
    for (const item of raw.profiles) {
      const profile = normalizeProfile(item, notes);
      if (profile && !profiles.some((p) => p.id === profile.id)) profiles.push(profile);
    }
  }
  if (profiles.length === 0) profiles.push(unmeasuredProfile());

  const workloads: Workload[] = [];
  if (Array.isArray(raw.workloads)) {
    for (const item of raw.workloads.slice(0, LIMITS.maxWorkloads)) {
      if (!isRecord(item)) continue;
      const mode: AgentMode = item.mode === 'external-skill' ? 'external-skill' : 'data-agent';
      const requestedProfile = str(item.profileId, profiles[0].id);
      workloads.push({
        id: str(item.id, newId('wl')),
        name: str(item.name, 'AI workload'),
        mode,
        dailyActiveUsers: Math.round(num(item.dailyActiveUsers, 0, 0, LIMITS.maxUsers)),
        questionsPerUserPerDay: num(item.questionsPerUserPerDay, 0, 0, 1000),
        profileId: profiles.some((p) => p.id === requestedProfile) ? requestedProfile : profiles[0].id,
        daxOnThisCapacity: bool(item.daxOnThisCapacity, true),
        agentOnThisCapacity: bool(item.agentOnThisCapacity, true),
      });
    }
  }

  const b = isRecord(raw.baseline) ? raw.baseline : {};
  const presets: BaselinePreset[] = ['business', 'flat', 'night', 'none', 'custom'];
  const preset = presets.includes(b.preset as BaselinePreset)
    ? (b.preset as BaselinePreset)
    : defaults.baseline.preset;
  const avgPct = num(b.avgPct, defaults.baseline.avgPct, 0, 1000);
  const peakPct = num(b.peakPct, defaults.baseline.peakPct, 0, 1000);
  const hourlyPct =
    Array.isArray(b.hourlyPct) && b.hourlyPct.length === 24
      ? b.hourlyPct.map((v) => num(v, 0, 0, 1000))
      : presetHourly(preset, avgPct, peakPct);
  const requestedSku = str(b.currentSku, defaults.baseline.currentSku);

  const u = isRecord(raw.usage) ? raw.usage : {};
  const usage: UsagePattern = {
    startHour: Math.round(num(u.startHour, defaults.usage.startHour, 0, 23)),
    endHour: Math.round(num(u.endHour, defaults.usage.endHour, 0, 24)),
    peakHour: Math.round(num(u.peakHour, defaults.usage.peakHour, 0, 23)),
    peakSharePct: num(u.peakSharePct, defaults.usage.peakSharePct, 1, 90),
    questionsPerSession: num(u.questionsPerSession, defaults.usage.questionsPerSession, 1, 50),
    thinkTimeSeconds: num(u.thinkTimeSeconds, defaults.usage.thinkTimeSeconds, 1, 3600),
    dailyVolumeCvPct: num(u.dailyVolumeCvPct, defaults.usage.dailyVolumeCvPct, 0, 100),
  };

  const p = isRecord(raw.policy) ? raw.policy : {};
  const policy: Policy = {
    ceilingPct: num(p.ceilingPct, defaults.policy.ceilingPct, 30, 100),
    percentile: num(p.percentile, defaults.policy.percentile, 0.5, 0.999),
    // A plan saved before the margin existed was sized without one: it keeps that, instead of changing its numbers.
    aiMarginPct: Math.round(num(p.aiMarginPct, 0, AI_MARGIN.minPct, AI_MARGIN.maxPct)),
    runs: Math.round(num(p.runs, defaults.policy.runs, 30, 400)),
    seed: Math.round(num(p.seed, defaults.policy.seed, 0, 2 ** 31)),
  };

  return {
    ok: true,
    notes: notes.retiredStarter ? [RETIRED_STARTER_NOTE] : [],
    scenario: {
      version: 1,
      baseline: {
        currentSku: SKUS.some((s) => s.name === requestedSku) ? requestedSku : defaults.baseline.currentSku,
        preset,
        avgPct,
        peakPct,
        hourlyPct,
        growthPct: num(b.growthPct, 0, -90, 1000),
      },
      profiles,
      workloads,
      usage,
      policy,
    },
  };
}
