import { presetHourly } from './baseline';
import { AI_MARGIN, LIMITS, MATERIAL_SPIKE_SHARE_PCT, SKUS } from './constants';
import { DAX_TAIL, MAX_RLS_EXTRA_PCT, daxFromMean } from './dax-cost';
import { DEFAULT_PRESET, UNMEASURED_NAME, getPreset, matchPreset, presetName, type PresetId } from './presets';
import { tokenCuSeconds } from './profiles';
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
  SpikeReport,
  UsagePattern,
  Workload,
} from './types';

let counter = 0;

export function newId(prefix: string): string {
  counter += 1;
  return `${prefix}-${Math.random().toString(36).slice(2, 8)}${counter}`;
}

export const STARTER_PROFILE_ID = 'starter';

/** Starter cost per question. Real values come from a pilot, see the Calibrate tab. */
export function starterProfile(preset: PresetId = DEFAULT_PRESET): ParametricProfile {
  return {
    kind: 'parametric',
    id: STARTER_PROFILE_ID,
    name: presetName(preset),
    ...getPreset(preset).values,
  };
}

/**
 * What a model's cost profile starts as: nothing. What a query costs and what the data agent's own tokens cost are
 * zero until the model's history, test queries, a pilot or the admin gives them (a zero shows as an empty field, and the
 * forecast waits for it): the planner does not guess them. A question runs as many queries as a typical one until the
 * admin or a pilot says otherwise.
 */
export function unmeasuredProfile(): ParametricProfile {
  return {
    ...starterProfile(DEFAULT_PRESET),
    name: UNMEASURED_NAME,
    ...daxFromMean(0),
    agentCuSeconds: 0,
  };
}

/** The placeholder cost the planner starts with, which nobody chose: it stands for a preview, never for a measurement. */
const isPlaceholder = (profile: ParametricProfile): boolean => profile.id === STARTER_PROFILE_ID && matchPreset(profile) !== null;

/** What a query costs is known: a pilot measured questions, or the history, test queries or the admin gave a figure. */
export function daxCostKnown(profile: CostProfile | undefined): boolean {
  if (!profile) return false;
  if (profile.kind === 'empirical') return profile.samples.length > 0;
  return profile.daxCuMedian > 0 && !isPlaceholder(profile);
}

/** What the data agent's own tokens cost is known: a pilot measured it, or the admin or the capacity's agents gave a figure. */
export function agentCostKnown(profile: CostProfile | undefined): boolean {
  if (!profile) return false;
  if (profile.kind === 'empirical') return profile.samples.some((s) => s.aiCuSeconds > 0);
  return profile.agentCuSeconds > 0 && !isPlaceholder(profile);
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
    profiles: [starterProfile()],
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
  // Only a number, or a number written as text, is read as one. Anything else is not converted: turning an object into a
  // number runs a `toString` the file supplies, and turning a list into one recurses as deep as the file nests.
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

function str(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim().slice(0, 80) : fallback;
}

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

/** The note on the readings above 500% that a load carries: kept only when it can be one, and held to what it may say. */
function normalizeSpikes(value: unknown): SpikeReport | undefined {
  if (!isRecord(value) || (value.mode !== 'kept' && value.mode !== 'left-out')) return undefined;
  const count = Math.round(num(value.count, 0, 0, 1_000_000));
  if (count < 1) return undefined;
  const sharePct = num(value.sharePct, 0, 0, 100);
  return { mode: value.mode, count, sharePct, material: Math.round(sharePct * 10) / 10 >= MATERIAL_SPIKE_SHARE_PCT, addedPct: num(value.addedPct, 0, 0, 1000) };
}

function normalizeProfile(value: unknown): CostProfile | null {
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
    // A cost the file does not give stays empty (zero): the planner does not fill it in.
    const median = num(value.daxCuMedian, 0, 0, 1e6);
    // Files saved before the agent cost became one number carry token counts instead.
    const fromTokens = tokenCuSeconds(
      num(value.inputTokens, 0, 0, 5e6),
      num(value.cachedInputSharePct, 0, 0, 100) / 100,
      num(value.outputTokens, 0, 0, 5e6)
    );
    const rlsExtraPct = typeof value.rlsExtraPct === 'number' ? num(value.rlsExtraPct, 0, 0, MAX_RLS_EXTRA_PCT) : undefined;
    return {
      kind: 'parametric',
      id,
      name,
      queriesPerQuestion: num(value.queriesPerQuestion, 3, 1, 100),
      daxCuMedian: median,
      daxCuP95: Math.max(median, num(value.daxCuP95, median * DAX_TAIL, 0, 1e7)),
      ...(rlsExtraPct !== undefined ? { rlsExtraPct } : {}),
      agentCuSeconds: 'agentCuSeconds' in value ? num(value.agentCuSeconds, 0, 0, 1e7) : fromTokens,
    };
  }
  return null;
}

export type ScenarioParseResult =
  | { ok: true; scenario: Scenario }
  | { ok: false; error: string };

const MB = 1_000_000;
const SCENARIO_TOO_LARGE = `That file is too large to be a scenario: the planner reads files of up to ${LIMITS.maxScenarioFileBytes / MB} MB.`;

/** Why a file is refused before it is read, from its size alone; null when its size is fine. */
export function checkScenarioFile(file: { size: number }): string | null {
  return file.size > LIMITS.maxScenarioFileBytes ? SCENARIO_TOO_LARGE : null;
}

/** Why the cost profiles of a file are more than the planner reads, said before any of them is read; null when they are within the limits. */
function profileLimitError(profiles: readonly unknown[]): string | null {
  if (profiles.length > LIMITS.maxProfiles) {
    return `This file holds more than ${LIMITS.maxProfiles} cost profiles, which is more than the planner reads. A scenario made by this planner holds a few.`;
  }
  let measured = 0;
  for (const item of profiles) {
    if (!isRecord(item) || !Array.isArray(item.samples)) continue;
    if (item.samples.length > LIMITS.maxProfileSamples) {
      return `A cost profile in this file holds more than ${LIMITS.maxProfileSamples.toLocaleString('en-US')} measured questions, which is more than the planner reads.`;
    }
    measured += item.samples.length;
    if (measured > LIMITS.maxScenarioSamples) {
      return `The cost profiles in this file hold more than ${LIMITS.maxScenarioSamples.toLocaleString('en-US')} measured questions in all, which is more than the planner reads.`;
    }
  }
  return null;
}

/**
 * Validates untrusted JSON and returns a safe scenario, clamping out-of-range numbers. A file over a bound of `LIMITS`
 * (its size, its cost profiles, their measured questions, its workloads) is refused with a message, and every part is read
 * once. It never throws: a file the planner cannot read is a refusal with a message.
 */
export function parseScenario(text: string): ScenarioParseResult {
  if (text.length > LIMITS.maxScenarioFileBytes) return { ok: false, error: SCENARIO_TOO_LARGE };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, error: 'The file is not valid JSON.' };
  }
  if (!isRecord(raw) || raw.version !== 1) {
    return { ok: false, error: 'This is not a planner scenario file (version 1).' };
  }
  try {
    return readScenarioFile(raw);
  } catch {
    return { ok: false, error: 'This file could not be read as a planner scenario.' };
  }
}

function readScenarioFile(raw: Record<string, unknown>): ScenarioParseResult {
  const defaults = defaultScenario();

  const profiles: CostProfile[] = [];
  if (Array.isArray(raw.profiles)) {
    const tooMany = profileLimitError(raw.profiles);
    if (tooMany !== null) return { ok: false, error: tooMany };
    const taken = new Set<string>();
    for (const item of raw.profiles) {
      const profile = normalizeProfile(item);
      if (profile && !taken.has(profile.id)) {
        taken.add(profile.id);
        profiles.push(profile);
      }
    }
  }
  if (profiles.length === 0) profiles.push(starterProfile());

  const workloads: Workload[] = [];
  if (Array.isArray(raw.workloads)) {
    if (raw.workloads.length > LIMITS.maxWorkloads) {
      return { ok: false, error: `This file holds more than ${LIMITS.maxWorkloads} workloads, which is more than the planner reads.` };
    }
    for (const item of raw.workloads) {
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
  const backgroundSharePct =
    Array.isArray(b.backgroundSharePct) && b.backgroundSharePct.length === 24 ? b.backgroundSharePct.map((v) => num(v, 0, 0, 100)) : undefined;
  const spikes = normalizeSpikes(b.spikes);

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
    scenario: {
      version: 1,
      baseline: {
        currentSku: SKUS.some((s) => s.name === requestedSku) ? requestedSku : defaults.baseline.currentSku,
        preset,
        avgPct,
        peakPct,
        hourlyPct,
        ...(backgroundSharePct ? { backgroundSharePct } : {}),
        ...(spikes ? { spikes } : {}),
        growthPct: num(b.growthPct, 0, -90, 1000),
      },
      profiles,
      workloads,
      usage,
      policy,
    },
  };
}
