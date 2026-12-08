/**
 * Applies a scenario patch the advisor proposed. Pure: it returns a new scenario and the
 * human-readable list of changes shown on the approval card, or the reason it cannot apply.
 *
 * Numbers are clamped to the same limits `parseScenario` uses, and unchanged parts of the
 * scenario keep their identity so the planner does not simulate again for no reason.
 */
import { averagePct, presetHourly } from '@/lib/planner/baseline';
import { AI_MARGIN, LIMITS, SKUS } from '@/lib/planner/constants';
import { daxFromMean, daxMean } from '@/lib/planner/dax-cost';
import { formatHour, formatInt, formatPct } from '@/lib/planner/format';
import { applyValues, type ProfileValues } from '@/lib/planner/profiles';
import { newId, scenarioIssues } from '@/lib/planner/scenario';
import type {
  Baseline,
  BaselinePreset,
  CostProfile,
  ParametricProfile,
  Policy,
  Scenario,
  UsagePattern,
  Workload,
} from '@/lib/planner/types';

import type { ScenarioPatch } from './contracts';

export interface PatchContext {
  /** The planner shape of the load the last capacity read returned, if any. */
  importedLoad: Baseline | null;
}

export type PatchResult =
  | { ok: true; unchanged: false; scenario: Scenario; changes: string[] }
  /** The plan already has what the patch asks for: nothing to apply and nothing wrong. The plan comes back as it was. */
  | { ok: true; unchanged: true; scenario: Scenario; changes: [] }
  | { ok: false; reason: string };

interface Failure {
  ok: false;
  reason: string;
}

const fail = (reason: string): Failure => ({ ok: false, reason });

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function plain(value: number, digits = 2): string {
  return String(Number(value.toFixed(digits)));
}

function pct(value: number): string {
  return formatPct(round1(value), Number.isInteger(round1(value)) ? 0 : 1);
}

const SAME = 0.05;

const SHAPE_LABEL: Record<BaselinePreset, string> = {
  business: 'business hours',
  night: 'night batch',
  flat: 'always on',
  none: 'new capacity',
  custom: 'custom hours',
};

const MODE_LABEL: Record<Workload['mode'], string> = {
  'data-agent': 'Fabric data agent',
  'external-skill': 'Fabric IQ skill',
};

const yesNo = (value: boolean) => (value ? 'yes' : 'no');

/* ----------------------------------------------------------------------------------------- *
 * Existing load
 * ----------------------------------------------------------------------------------------- */

interface BaselineStep {
  baseline: Baseline;
  changes: string[];
}

function sameCurve(a: number[], b: number[]): boolean {
  return a.length === b.length && a.every((value, index) => Math.abs(value - b[index]) < SAME);
}

function describeBaseline(before: Baseline, after: Baseline, curveReplaced: boolean): string[] {
  const lines: string[] = [];
  if (before.currentSku !== after.currentSku) {
    lines.push(`Current capacity: ${before.currentSku} → ${after.currentSku}`);
  }
  const avgBefore = averagePct(before.hourlyPct);
  const avgAfter = averagePct(after.hourlyPct);
  if (Math.abs(avgBefore - avgAfter) >= SAME) {
    lines.push(`Existing load average: ${pct(avgBefore)} → ${pct(avgAfter)}`);
  }
  const peakBefore = Math.max(...before.hourlyPct);
  const peakAfter = Math.max(...after.hourlyPct);
  if (Math.abs(peakBefore - peakAfter) >= SAME) {
    lines.push(`Existing load peak: ${pct(peakBefore)} → ${pct(peakAfter)}`);
  }
  if (before.preset !== after.preset) {
    lines.push(`Existing load shape: ${SHAPE_LABEL[before.preset]} → ${SHAPE_LABEL[after.preset]}`);
  }
  if (curveReplaced && !sameCurve(before.hourlyPct, after.hourlyPct)) {
    lines.push('Hourly load curve: replaced (24 values)');
  }
  if (Math.abs(before.growthPct - after.growthPct) >= 1e-9) {
    lines.push(`Growth of existing load: ${pct(before.growthPct)} → ${pct(after.growthPct)}`);
  }
  return lines;
}

/**
 * What was said of the hours of a load that was read (the share of each that is background use, and what its spikes hold):
 * it no longer describes them once the hours are made again.
 */
function withoutNotes(baseline: Baseline): Baseline {
  return { ...baseline, spikes: undefined, backgroundSharePct: undefined };
}

/** Changes the average and/or peak like the Capacity section does, regenerating the hourly curve. */
function reshape(
  current: Baseline,
  avgPct: number | undefined,
  peakPct: number | undefined
): Baseline | Failure {
  if (avgPct !== undefined && peakPct !== undefined && avgPct > peakPct) {
    return fail(`avgPct (${plain(avgPct)}) is above peakPct (${plain(peakPct)}). The average cannot exceed the peak.`);
  }
  let avg = avgPct ?? current.avgPct;
  let peak = peakPct ?? current.peakPct;
  if (avgPct !== undefined && peakPct === undefined) peak = Math.max(peak, avg);
  if (peakPct !== undefined && avgPct === undefined) avg = Math.min(avg, peak);
  avg = round1(clamp(avg, 0, 1000));
  peak = round1(clamp(peak, 0, 1000));

  const { preset } = current;
  if (preset === 'business' || preset === 'night' || preset === 'flat') {
    return withoutNotes({ ...current, avgPct: avg, peakPct: peak, hourlyPct: presetHourly(preset, avg, peak) });
  }

  // A hand-made or imported curve keeps its shape when only one of the two values changes.
  if (preset === 'custom' && (avgPct === undefined) !== (peakPct === undefined)) {
    const reference = avgPct !== undefined ? averagePct(current.hourlyPct) : Math.max(...current.hourlyPct);
    if (reference > 0) {
      const factor = (avgPct ?? peakPct ?? 0) / reference;
      const hourlyPct = current.hourlyPct.map((value) => round1(clamp(value * factor, 0, 1000)));
      return withoutNotes({
        ...current,
        hourlyPct,
        avgPct: round1(averagePct(hourlyPct)),
        peakPct: Math.max(...hourlyPct),
      });
    }
  }
  return withoutNotes({ ...current, preset: 'business', avgPct: avg, peakPct: peak, hourlyPct: presetHourly('business', avg, peak) });
}

function patchBaseline(
  current: Baseline,
  patch: NonNullable<ScenarioPatch['baseline']>,
  ctx: PatchContext
): BaselineStep | Failure {
  const { useImportedLoad, currentSku, avgPct, peakPct, hourlyPct, growthPct } = patch;
  const explicit = [currentSku, avgPct, peakPct, hourlyPct, growthPct].some((value) => value !== undefined);

  if (useImportedLoad === true) {
    if (explicit) return fail('baseline.useImportedLoad cannot be combined with other baseline fields.');
    const imported = ctx.importedLoad;
    if (!imported) return fail('No capacity load has been read yet. Call get_capacity_baseline first.');
    if (!SKUS.some((sku) => sku.name === imported.currentSku) || imported.hourlyPct.length !== 24) {
      return fail('The capacity load that was read cannot be used in the plan.');
    }
    const next: Baseline = {
      ...imported,
      hourlyPct: imported.hourlyPct.map((value) => round1(clamp(value, 0, 1000))),
      growthPct: current.growthPct,
    };
    return { baseline: next, changes: describeBaseline(current, next, true) };
  }

  let next: Baseline = current;
  if (currentSku !== undefined) {
    if (!SKUS.some((sku) => sku.name === currentSku)) return fail(`Unknown capacity size "${currentSku}".`);
    next = { ...next, currentSku };
  }
  if (hourlyPct !== undefined) {
    const curve = hourlyPct.map((value) => round1(clamp(value, 0, 1000)));
    next = withoutNotes({
      ...next,
      preset: 'custom',
      hourlyPct: curve,
      avgPct: avgPct !== undefined ? round1(clamp(avgPct, 0, 1000)) : round1(averagePct(curve)),
      peakPct: peakPct !== undefined ? round1(clamp(peakPct, 0, 1000)) : Math.max(...curve),
    });
  } else if (avgPct !== undefined || peakPct !== undefined) {
    const shaped = reshape(next, avgPct, peakPct);
    if ('reason' in shaped) return shaped;
    next = shaped;
  }
  if (growthPct !== undefined) next = { ...next, growthPct: clamp(growthPct, -90, 1000) };

  return { baseline: next, changes: describeBaseline(current, next, hourlyPct !== undefined) };
}

/* ----------------------------------------------------------------------------------------- *
 * Workload and its cost per question
 * ----------------------------------------------------------------------------------------- */

interface WorkloadStep {
  workloads: Workload[];
  profiles: CostProfile[];
  changes: string[];
}

const COST_KEYS = ['queriesPerQuestion', 'daxCuAverage', 'agentCuSeconds'] as const;
const COST_LIMITS: Record<(typeof COST_KEYS)[number], [number, number]> = {
  queriesPerQuestion: [1, 100],
  daxCuAverage: [0, 1_000_000],
  agentCuSeconds: [0, 10_000_000],
};

function cuText(value: number): string {
  return value >= 100 ? formatInt(value) : plain(value, value < 0.1 ? 4 : 2);
}

function uniqueProfileName(name: string, profiles: CostProfile[], workloadName: string): string {
  if (!profiles.some((p) => p.name === name)) return name;
  const suffixed = `${name} (${workloadName})`.slice(0, 80);
  if (!profiles.some((p) => p.name === suffixed)) return suffixed;
  return `${suffixed.slice(0, 74)} ${profiles.length + 1}`;
}

function patchWorkload(
  scenario: Scenario,
  workloadPatch: ScenarioPatch['workload'],
  costPatch: ScenarioPatch['cost']
): WorkloadStep | Failure {
  const unchanged: WorkloadStep = { workloads: scenario.workloads, profiles: scenario.profiles, changes: [] };
  const requestedId = workloadPatch?.id?.trim() ? workloadPatch.id.trim() : undefined;
  const hasFields =
    workloadPatch !== undefined &&
    Object.entries(workloadPatch).some(([key, value]) => key !== 'id' && value !== undefined);
  const hasCost = costPatch !== undefined && COST_KEYS.some((key) => costPatch[key] !== undefined);
  if (requestedId === undefined && !hasFields && !hasCost) return unchanged;

  const target =
    requestedId !== undefined
      ? scenario.workloads.find((w) => w.id === requestedId)
      : scenario.workloads[0];
  if (!target) {
    return fail(
      requestedId !== undefined
        ? `No workload with id "${requestedId}". Use an id from get_scenario.`
        : 'The plan has no workload to change.'
    );
  }

  const prefix = scenario.workloads.length > 1 ? `${target.name}: ` : '';
  const changes: string[] = [];
  let workload: Workload = target;
  let profiles = scenario.profiles;

  if (workloadPatch && hasFields) {
    const { name, mode, dailyActiveUsers, questionsPerUserPerDay, daxOnThisCapacity, agentOnThisCapacity } =
      workloadPatch;
    if (name !== undefined) {
      const trimmed = name.trim().slice(0, 80);
      if (trimmed.length === 0) return fail('The workload name must not be empty.');
      if (trimmed !== workload.name) {
        changes.push(`Workload name: "${workload.name}" → "${trimmed}"`);
        workload = { ...workload, name: trimmed };
      }
    }
    if (mode !== undefined && mode !== workload.mode) {
      changes.push(`${prefix}Question answering through: ${MODE_LABEL[workload.mode]} → ${MODE_LABEL[mode]}`);
      workload = { ...workload, mode };
    }
    if (dailyActiveUsers !== undefined) {
      const users = Math.round(clamp(dailyActiveUsers, 0, LIMITS.maxUsers));
      if (users !== workload.dailyActiveUsers) {
        changes.push(`${prefix}Daily active users: ${formatInt(workload.dailyActiveUsers)} → ${formatInt(users)}`);
        workload = { ...workload, dailyActiveUsers: users };
      }
    }
    if (questionsPerUserPerDay !== undefined) {
      const questions = clamp(questionsPerUserPerDay, 0, 1000);
      if (Math.abs(questions - workload.questionsPerUserPerDay) >= 1e-9) {
        changes.push(
          `${prefix}Questions per user per day: ${plain(workload.questionsPerUserPerDay)} → ${plain(questions)}`
        );
        workload = { ...workload, questionsPerUserPerDay: questions };
      }
    }
    if (daxOnThisCapacity !== undefined && daxOnThisCapacity !== workload.daxOnThisCapacity) {
      changes.push(
        `${prefix}DAX counted on this capacity: ${yesNo(workload.daxOnThisCapacity)} → ${yesNo(daxOnThisCapacity)}`
      );
      workload = { ...workload, daxOnThisCapacity };
    }
    if (agentOnThisCapacity !== undefined && agentOnThisCapacity !== workload.agentOnThisCapacity) {
      changes.push(
        `${prefix}Data agent counted on this capacity: ${yesNo(workload.agentOnThisCapacity)} → ${yesNo(agentOnThisCapacity)}`
      );
      workload = { ...workload, agentOnThisCapacity };
      // An agent that is not counted is billed nowhere: where it was billed goes with it, so counting it again starts on the capacity.
      if (!agentOnThisCapacity) delete workload.agentOnDemand;
    }
  }

  if (costPatch && hasCost) {
    const profile = scenario.profiles.find((p) => p.id === target.profileId);
    if (!profile) return fail(`"${target.name}" uses a cost profile that no longer exists.`);
    if (profile.kind === 'empirical') {
      return fail(
        `"${target.name}" uses measured pilot data from a saved scenario; the advisor does not overwrite it. Ask the admin to press “Go back to the history” in step 4 first.`
      );
    }

    const change: Partial<ProfileValues> = {};
    const average = costPatch.daxCuAverage;
    if (average !== undefined) Object.assign(change, daxFromMean(clamp(average, ...COST_LIMITS.daxCuAverage)));
    const queries = costPatch.queriesPerQuestion;
    if (queries !== undefined) change.queriesPerQuestion = clamp(queries, ...COST_LIMITS.queriesPerQuestion);
    const agent = costPatch.agentCuSeconds;
    if (agent !== undefined) change.agentCuSeconds = clamp(agent, ...COST_LIMITS.agentCuSeconds);
    const updated: ParametricProfile = applyValues(profile, change);

    const costLines: string[] = [];
    const meanBefore = daxMean(profile.daxCuMedian, profile.daxCuP95);
    const meanAfter = daxMean(updated.daxCuMedian, updated.daxCuP95);
    if (average !== undefined && cuText(meanBefore) !== cuText(meanAfter)) {
      costLines.push(`${prefix}Cost of a query: ${cuText(meanBefore)} → ${cuText(meanAfter)} CU-s`);
    }
    if (Math.abs(profile.queriesPerQuestion - updated.queriesPerQuestion) >= 1e-9) {
      costLines.push(`${prefix}DAX queries per question: ${plain(profile.queriesPerQuestion, 1)} → ${plain(updated.queriesPerQuestion, 1)}`);
    }
    if (Math.abs(profile.agentCuSeconds - updated.agentCuSeconds) >= 1e-9) {
      costLines.push(`${prefix}Data agent per question: ${cuText(profile.agentCuSeconds)} CU-s → ${cuText(updated.agentCuSeconds)} CU-s`);
    }

    if (costLines.length > 0) {
      changes.push(...costLines);
      const shared = scenario.workloads.some((w) => w.id !== target.id && w.profileId === profile.id);
      if (shared) {
        // Other workloads keep the profile they use; this one gets its own copy.
        const copy: ParametricProfile = {
          ...updated,
          id: newId('pr'),
          name: uniqueProfileName(updated.name, scenario.profiles, workload.name),
        };
        profiles = [...scenario.profiles, copy];
        workload = { ...workload, profileId: copy.id };
      } else {
        profiles = scenario.profiles.map((p) => (p.id === profile.id ? updated : p));
      }
    }
  }

  if (changes.length === 0) return unchanged;
  return {
    workloads: scenario.workloads.map((w) => (w.id === target.id ? workload : w)),
    profiles,
    changes,
  };
}

/* ----------------------------------------------------------------------------------------- *
 * Usage pattern and policy
 * ----------------------------------------------------------------------------------------- */

interface UsageStep {
  usage: UsagePattern;
  changes: string[];
}

function inWindow(hour: number, start: number, end: number): boolean {
  if (start === end || (start === 0 && end === 24)) return true;
  return start < end ? hour >= start && hour < end : hour >= start || hour < end;
}

const USAGE_FIELDS: {
  key: keyof UsagePattern;
  label: string;
  min: number;
  max: number;
  integer: boolean;
  show: (value: number) => string;
}[] = [
  { key: 'startHour', label: 'First hour', min: 0, max: 23, integer: true, show: formatHour },
  { key: 'endHour', label: 'Last hour', min: 0, max: 24, integer: true, show: formatHour },
  { key: 'peakHour', label: 'Peak hour of questions', min: 0, max: 23, integer: true, show: formatHour },
  { key: 'peakSharePct', label: 'Share of sessions in the peak hour', min: 1, max: 90, integer: false, show: (v) => `${plain(v)}%` },
  { key: 'questionsPerSession', label: 'Questions per session', min: 1, max: 50, integer: false, show: plain },
  { key: 'thinkTimeSeconds', label: 'Time between questions', min: 1, max: 3600, integer: false, show: (v) => `${plain(v)} s` },
  { key: 'dailyVolumeCvPct', label: 'Day-to-day variation', min: 0, max: 100, integer: false, show: (v) => `${plain(v)}%` },
];

function patchUsage(
  current: UsagePattern,
  patch: NonNullable<ScenarioPatch['usage']>
): UsageStep | Failure {
  const next: UsagePattern = { ...current };
  const changes: string[] = [];
  for (const field of USAGE_FIELDS) {
    const value = patch[field.key];
    if (value === undefined) continue;
    const clamped = clamp(field.integer ? Math.round(value) : value, field.min, field.max);
    if (Math.abs(clamped - current[field.key]) >= 1e-9) {
      changes.push(`${field.label}: ${field.show(current[field.key])} → ${field.show(clamped)}`);
    }
    next[field.key] = clamped;
  }
  if (changes.length === 0) return { usage: current, changes };

  const movesWindow = patch.startHour !== undefined || patch.endHour !== undefined;
  if (movesWindow && next.endHour <= next.startHour) {
    return fail(
      `The last hour (${next.endHour}) must be after the first hour (${next.startHour}). Overnight usage windows are not supported.`
    );
  }
  if ((movesWindow || patch.peakHour !== undefined) && !inWindow(next.peakHour, next.startHour, next.endHour)) {
    return fail(
      `The peak hour of questions (${formatHour(next.peakHour)}) is outside the usage window ${formatHour(next.startHour)}–${formatHour(next.endHour)}. Send peakHour inside the window.`
    );
  }
  return { usage: next, changes };
}

function percentileText(value: number): string {
  return `P${plain(value * 100, 1)}`;
}

function patchPolicy(
  current: Policy,
  patch: NonNullable<ScenarioPatch['policy']>
): { policy: Policy; changes: string[] } {
  const changes: string[] = [];
  let next = current;
  if (patch.ceilingPct !== undefined) {
    const ceilingPct = clamp(patch.ceilingPct, 30, 100);
    if (Math.abs(ceilingPct - current.ceilingPct) >= 1e-9) {
      changes.push(`Peak utilization ceiling: ${plain(current.ceilingPct)}% → ${plain(ceilingPct)}%`);
      next = { ...next, ceilingPct };
    }
  }
  if (patch.percentile !== undefined) {
    const percentile = clamp(patch.percentile, 0.5, 0.999);
    if (Math.abs(percentile - current.percentile) >= 1e-9) {
      changes.push(`Busy day of the AI traffic: ${percentileText(current.percentile)} → ${percentileText(percentile)}`);
      next = { ...next, percentile };
    }
  }
  if (patch.aiMarginPct !== undefined) {
    const aiMarginPct = Math.round(clamp(patch.aiMarginPct, AI_MARGIN.minPct, AI_MARGIN.maxPct));
    if (Math.abs(aiMarginPct - current.aiMarginPct) >= 1e-9) {
      changes.push(`Margin on the AI’s CU-seconds: ${plain(current.aiMarginPct)}% → ${plain(aiMarginPct)}%`);
      next = { ...next, aiMarginPct };
    }
  }
  return { policy: next, changes };
}

/* ----------------------------------------------------------------------------------------- *
 * Entry point
 * ----------------------------------------------------------------------------------------- */

export function applyScenarioPatch(
  scenario: Scenario,
  patch: ScenarioPatch,
  ctx: PatchContext
): PatchResult {
  let baseline = scenario.baseline;
  let usage = scenario.usage;
  let policy = scenario.policy;
  const changes: string[] = [];

  if (patch.baseline) {
    const step = patchBaseline(scenario.baseline, patch.baseline, ctx);
    if ('reason' in step) return step;
    if (step.changes.length > 0) {
      baseline = step.baseline;
      changes.push(...step.changes);
    }
  }

  const workloadStep = patchWorkload(scenario, patch.workload, patch.cost);
  if ('reason' in workloadStep) return workloadStep;
  changes.push(...workloadStep.changes);

  if (patch.usage) {
    const step = patchUsage(scenario.usage, patch.usage);
    if ('reason' in step) return step;
    usage = step.usage;
    changes.push(...step.changes);
  }

  if (patch.policy) {
    const step = patchPolicy(scenario.policy, patch.policy);
    policy = step.policy;
    changes.push(...step.changes);
  }

  if (changes.length === 0) return { ok: true, unchanged: true, scenario, changes: [] };

  const next: Scenario = {
    ...scenario,
    baseline,
    workloads: workloadStep.workloads,
    profiles: workloadStep.profiles,
    usage,
    policy,
  };

  const existing = new Set(scenarioIssues(scenario));
  const introduced = scenarioIssues(next).filter((issue) => !existing.has(issue));
  if (introduced.length > 0) return fail(introduced.join(' '));

  return { ok: true, unchanged: false, scenario: next, changes };
}
