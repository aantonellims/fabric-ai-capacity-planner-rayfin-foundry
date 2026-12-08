import {
  INTERACTIVE_SMOOTHING_TIMEPOINTS,
  MIN_RUNS,
  SIMULATION_QUESTION_BUDGET,
  TIMEPOINT_SECONDS,
  TIMEPOINTS_PER_DAY,
  TIMEPOINTS_PER_HOUR,
} from './constants';
import { compileProfile, type QuestionDraw } from './profiles';
import { Sampler, createUniform, mixSeed } from './rng';
import type { Simulation, SimulationRequest, UsagePattern } from './types';

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/** The hours of the day in which a session can start. A window that wraps past midnight, or one that covers the day, is allowed. */
function windowHours(usage: UsagePattern): boolean[] {
  const start = clamp(Math.floor(usage.startHour), 0, 23);
  const end = clamp(Math.ceil(usage.endHour), 0, 24);
  return Array.from({ length: 24 }, (_, hour) => {
    if (start === end || (start === 0 && end === 24)) return true;
    return start < end ? hour >= start && hour < end : hour >= start || hour < end;
  });
}

/**
 * Whether the peak hour and its share are used: the peak hour has to be one of the hours people ask in, and those hours
 * more than one. Otherwise the sessions are spread evenly over the window, and the share is left unused.
 */
export function peakHourApplies(usage: UsagePattern): boolean {
  const inWindow = windowHours(usage);
  const peakHour = Math.floor(usage.peakHour);
  return inWindow.filter(Boolean).length > 1 && peakHour >= 0 && peakHour < 24 && inWindow[peakHour];
}

/** Cumulative probability that a session starts before each timepoint. */
export function sessionCumulative(usage: UsagePattern): Float64Array {
  const inWindow = windowHours(usage);
  const hours = inWindow.filter(Boolean).length;
  const peakHour = Math.floor(usage.peakHour);
  const peakInWindow = peakHourApplies(usage);
  const peakShare = peakInWindow
    ? clamp(usage.peakSharePct / 100, 1 / hours, 0.9)
    : 1 / hours;
  const otherShare = peakInWindow ? (1 - peakShare) / (hours - 1) : 1 / hours;

  const cumulative = new Float64Array(TIMEPOINTS_PER_DAY + 1);
  for (let t = 0; t < TIMEPOINTS_PER_DAY; t += 1) {
    const hour = Math.floor(t / TIMEPOINTS_PER_HOUR);
    let weight = 0;
    if (inWindow[hour]) weight = peakInWindow && hour === peakHour ? peakShare : otherShare;
    cumulative[t + 1] = cumulative[t] + weight / TIMEPOINTS_PER_HOUR;
  }
  return cumulative;
}

function pickTimepoint(cumulative: Float64Array, target: number): number {
  let low = 0;
  let high = TIMEPOINTS_PER_DAY - 1;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (cumulative[mid + 1] > target) high = mid;
    else low = mid + 1;
  }
  return low;
}

/** Circular moving average: every raw CU second is spread over the next `window` timepoints. */
export function smoothCircular(raw: Float64Array, window: number): Float64Array {
  const n = raw.length;
  const out = new Float64Array(n);
  let sum = 0;
  for (let k = 0; k < window; k += 1) sum += raw[(n - k) % n];
  out[0] = sum / window;
  for (let t = 1; t < n; t += 1) {
    sum += raw[t] - raw[(t - window + n) % n];
    out[t] = sum / window;
  }
  return out;
}

export function expectedDailyQuestions(request: SimulationRequest, scale: number): number {
  return (
    request.workloads.reduce(
      (total, w) => total + w.dailyActiveUsers * w.questionsPerUserPerDay,
      0
    ) * scale
  );
}

/** Fewer runs for very large scenarios so the forecast stays responsive. */
export function effectiveRuns(request: SimulationRequest, scale: number): number {
  const questions = Math.max(1, expectedDailyQuestions(request, scale));
  const affordable = Math.floor(SIMULATION_QUESTION_BUDGET / questions);
  return Math.max(MIN_RUNS, Math.min(request.runs, affordable));
}

/**
 * Simulates independent days of AI traffic. Each run treats the day as periodic, so
 * background usage smoothed over 24 hours is at its steady state.
 */
export function simulate(request: SimulationRequest, scale: number): Simulation {
  const runs = effectiveRuns(request, scale);
  const cumulative = sessionCumulative(request.usage);
  const total = cumulative[TIMEPOINTS_PER_DAY];
  const questionsPerSession = Math.max(1, request.usage.questionsPerSession);
  const thinkSeconds = Math.max(1, request.usage.thinkTimeSeconds);
  const cv = Math.max(0, request.usage.dailyVolumeCvPct / 100);
  const volumeSigma = Math.sqrt(Math.log(1 + cv * cv));

  const workloads = request.workloads.map((w) => ({
    expected: w.dailyActiveUsers * w.questionsPerUserPerDay * scale,
    onDemand: w.onDemand === true && w.countTokens && w.mode === 'data-agent',
    profile: compileProfile(w.profile, {
      countDax: w.countDax,
      countTokens: w.countTokens && w.mode === 'data-agent',
    }),
  }));
  const anyOnDemand = workloads.some((w) => w.onDemand);

  const interactive: Float64Array[] = [];
  const backgroundPerTimepoint = new Float64Array(runs);
  const interactiveTotal = new Float64Array(runs);
  const backgroundTotal = new Float64Array(runs);
  const onDemandTotal = anyOnDemand ? new Float64Array(runs) : undefined;
  const questions = new Float64Array(runs);
  const draw: QuestionDraw = { queries: 0, daxCu: 0, aiCu: 0 };

  for (let run = 0; run < runs; run += 1) {
    const sampler = new Sampler(createUniform(mixSeed(request.seed, run)));
    const volume = Math.exp(volumeSigma * sampler.normal() - 0.5 * volumeSigma * volumeSigma);
    const raw = new Float64Array(TIMEPOINTS_PER_DAY);
    let daxTotal = 0;
    let aiTotal = 0;
    let demandTotal = 0;
    let count = 0;

    for (const workload of workloads) {
      if (workload.expected <= 0) continue;
      let workloadQuestions = 0;
      const sessions = sampler.poisson((workload.expected * volume) / questionsPerSession);
      for (let s = 0; s < sessions; s += 1) {
        const startTimepoint = pickTimepoint(cumulative, sampler.uniform() * total);
        let seconds = (startTimepoint + sampler.uniform()) * TIMEPOINT_SECONDS;
        const inSession = 1 + sampler.poisson(questionsPerSession - 1);
        for (let q = 0; q < inSession; q += 1) {
          if (q > 0) seconds += sampler.exponential(thinkSeconds);
          const timepoint = Math.floor(seconds / TIMEPOINT_SECONDS) % TIMEPOINTS_PER_DAY;
          workload.profile.draw(sampler, draw);
          raw[timepoint] += draw.daxCu;
          daxTotal += draw.daxCu;
          // The same draws either way: where the agent is billed moves its CU-s, it does not change what it costs.
          if (workload.onDemand) demandTotal += draw.aiCu;
          else aiTotal += draw.aiCu;
          workloadQuestions += 1;
        }
      }
      const { dailyTokens } = workload.profile;
      if (dailyTokens && workloadQuestions > 0) {
        const mean = workloadQuestions * dailyTokens.mean;
        const spread = Math.sqrt(workloadQuestions) * dailyTokens.sd;
        const tokens = Math.max(0, mean + spread * sampler.normal());
        if (workload.onDemand) demandTotal += tokens;
        else aiTotal += tokens;
      }
      count += workloadQuestions;
    }

    interactive.push(smoothCircular(raw, INTERACTIVE_SMOOTHING_TIMEPOINTS));
    backgroundPerTimepoint[run] = aiTotal / TIMEPOINTS_PER_DAY;
    interactiveTotal[run] = daxTotal;
    backgroundTotal[run] = aiTotal;
    if (onDemandTotal) onDemandTotal[run] = demandTotal;
    questions[run] = count;
  }

  return {
    scale,
    runs,
    interactive,
    backgroundPerTimepoint,
    interactiveTotal,
    backgroundTotal,
    ...(onDemandTotal ? { onDemandTotal } : {}),
    questions,
  };
}

/** One simulation per distinct scale, in the order requested. */
export function simulateAll(request: SimulationRequest): Simulation[] {
  const seen = new Map<number, Simulation>();
  return request.scales.map((scale) => {
    const key = Math.round(scale * 1e6);
    const cached = seen.get(key);
    if (cached) return cached;
    const simulation = simulate(request, scale);
    seen.set(key, simulation);
    return simulation;
  });
}
