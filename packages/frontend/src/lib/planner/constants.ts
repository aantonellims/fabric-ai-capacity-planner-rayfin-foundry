/**
 * Fabric capacity facts the planner relies on.
 * Sources (Microsoft Learn):
 *  - Timepoints, smoothing and throttling: /fabric/enterprise/throttling
 *  - Operation types (Data agent "AI query" = Background, DAX = Interactive): /fabric/enterprise/fabric-operations
 *  - Token consumption rates: /fabric/fundamentals/copilot-fabric-consumption
 */

export const TIMEPOINT_SECONDS = 30;
export const TIMEPOINTS_PER_HOUR = 120;
export const TIMEPOINTS_PER_DAY = 2880;

/** Interactive operations are smoothed over a minimum of 5 minutes (10 timepoints). */
export const INTERACTIVE_SMOOTHING_TIMEPOINTS = 10;
/** Background operations are smoothed over 24 hours (2,880 timepoints). */
export const BACKGROUND_SMOOTHING_TIMEPOINTS = TIMEPOINTS_PER_DAY;

/** CU seconds consumed per 1,000 tokens. */
export const TOKEN_CU_SECONDS_PER_1K = {
  input: 100,
  cachedInput: 10,
  output: 400,
} as const;

/** Minutes of future capacity that must be consumed before each throttling stage. */
export const THROTTLE_MINUTES = {
  interactiveDelay: 10,
  interactiveRejection: 60,
  backgroundRejection: 1440,
} as const;

/** The windows the throttling stages look at, in timepoints: the next 10 minutes (delay) and the next 60 (rejection). */
export const DELAY_WINDOW_TIMEPOINTS = (THROTTLE_MINUTES.interactiveDelay * 60) / TIMEPOINT_SECONDS;
export const REJECTION_WINDOW_TIMEPOINTS = (THROTTLE_MINUTES.interactiveRejection * 60) / TIMEPOINT_SECONDS;

/**
 * What an interactive operation has still to spread into the future, as a multiple of what it uses in the timepoint
 * now: smoothed over `n` timepoints, a steady flow has `(n - 1) / 2 x n` of the load still to come, so
 * `(n - 1) / 2` times the use of a timepoint (4.5 for the five minutes) when the first slice of an operation lands in its
 * own timepoint. Microsoft Learn gives the five minutes ("a minimum of five minutes") and the windows (the next 10 and 60
 * minutes), not where the first slice falls; if it falls in the next timepoint the figure is `(n + 1) / 2`, 5.5, which the
 * delay and rejection levels FUAM records (InteractiveDelayPercentage, InteractiveRejectionPercentage) fitted better on the
 * one capacity they were checked on. The smaller figure is kept until that is checked on more capacities (see
 * `explainInteractiveTail`). A background operation is smoothed over 24 hours, so what it uses in a timepoint repeats in
 * each of the next ones: the use of the current timepoint counts for the whole window.
 */
export const INTERACTIVE_TAIL_TIMEPOINTS = (INTERACTIVE_SMOOTHING_TIMEPOINTS - 1) / 2;

/** The share of an existing load taken to be background when the load is entered by hand and nothing says: half. */
export const DEFAULT_BACKGROUND_SHARE_PCT = 50;

export interface Sku {
  name: string;
  cus: number;
  /** Power BI Premium SKU with the same capacity units, shown as a hint. */
  premium?: string;
}

export const SKUS: readonly Sku[] = [
  { name: 'F2', cus: 2 },
  { name: 'F4', cus: 4 },
  { name: 'F8', cus: 8 },
  { name: 'F16', cus: 16 },
  { name: 'F32', cus: 32 },
  { name: 'F64', cus: 64, premium: 'P1' },
  { name: 'F128', cus: 128, premium: 'P2' },
  { name: 'F256', cus: 256, premium: 'P3' },
  { name: 'F512', cus: 512, premium: 'P4' },
  { name: 'F1024', cus: 1024, premium: 'P5' },
  { name: 'F2048', cus: 2048 },
];

export function getSku(name: string): Sku {
  return SKUS.find((s) => s.name === name) ?? SKUS[5];
}

export function skuLabel(sku: Sku): string {
  return sku.premium ? `${sku.name} (${sku.premium})` : sku.name;
}

/**
 * Hard bounds that keep a runaway input from freezing the browser. The last four are the bounds of a scenario file,
 * which comes from outside: a file the planner wrote holds a few cost profiles (one for each model) and, with a pilot,
 * some hundreds of measured questions. A file over a bound is refused with a message, not read in part.
 */
export const LIMITS = {
  maxDailyQuestions: 2_000_000,
  maxUsers: 1_000_000,
  maxWorkloads: 12,
  /** Measured questions one cost profile may hold. */
  maxProfileSamples: 50_000,
  /** Cost profiles one scenario file may hold. */
  maxProfiles: 100,
  /** Measured questions all the cost profiles of one scenario file may hold together. */
  maxScenarioSamples: 100_000,
  /** The size of a scenario file, in bytes. */
  maxScenarioFileBytes: 10_000_000,
} as const;

/**
 * The margin on the AI's CU-seconds, in percent. The default is a judgement: the precision of the averages that live
 * measurements stated was between 10% and 40% (one standard error, 13.5% in the middle), so 25% is about twice a typical
 * one, enough to absorb sampling noise and not a cost that is several times off.
 */
export const AI_MARGIN = { defaultPct: 25, minPct: 0, maxPct: 200 } as const;

/**
 * How far the what-if rows move an input, as a share of it: the sensitivities of the planning peak are measured for
 * the input 25% lower and 25% higher. It is also the size of the error the app calls material in the existing load:
 * a baseline that holds a fifth too little of what a capacity consumed is 25% too low (see `MATERIAL_SPIKE_SHARE_PCT`).
 */
export const SENSITIVITY_SWING = 0.25;

/**
 * The share of the picked days' consumption that the readings above 500% may hold before the app speaks up. A baseline
 * that leaves out a share s of what a capacity consumed holds 1 - s of it, so it is too low by s / (1 - s). The planner
 * already treats an existing load that is 25% off as worth showing (its what-if rows move the existing load by
 * `SENSITIVITY_SWING`), and s / (1 - s) is 25% at s = 20%: from there on, leaving the consumption out moves the plan as
 * much as a what-if the app itself puts on screen. Below it, the count of the readings is still said.
 */
export const MATERIAL_SPIKE_SHARE_PCT = (100 * SENSITIVITY_SWING) / (1 + SENSITIVITY_SWING);

/** Total simulated questions a single request may draw before the run count is reduced. */
export const SIMULATION_QUESTION_BUDGET = 3_000_000;
export const MIN_RUNS = 30;

/**
 * How far the planning peak of one forecast can be from another's, made from other random days: one standard
 * deviation, as a share of the AI's own planning peak (the AI alone, as a share of the capacity), at 100 simulated days
 * and the default P95. The random days are the AI's: the existing load is the same on every one of them and adds nothing
 * to the noise, so the same days give the same noise in points with a load under them or without (`stability.spec.ts`
 * shows it). Measured on the planner's own simulation, with 48 other sets of days, for 250 to 2,000 users on a capacity
 * made for them and 40, 100 and 300 days, it came to between 3% and 6% of the AI's peak (4% in the middle): a small group
 * of users is the noisiest. It falls with the square root of the days simulated.
 */
export const PEAK_NOISE_PCT_AT_100_DAYS = 4;

/**
 * The AI's peak for which that is the "about 2 points at 100 days" that the Forecast precision control, its tip and the
 * Method tab state: half the capacity.
 */
export const NOISE_REFERENCE_AI_PEAK_PCT = 50;

/** One standard deviation of the planning peak, in points of the capacity, when `runs` days are simulated and the AI's own planning peak is `aiPeakPct` of it. */
export function peakNoisePts(runs: number, aiPeakPct: number = NOISE_REFERENCE_AI_PEAK_PCT): number {
  return (PEAK_NOISE_PCT_AT_100_DAYS / 100) * aiPeakPct * Math.sqrt(100 / Math.max(1, runs));
}

/**
 * A plan is borderline when its planning peak is within this many of those errors of the ceiling (the error of the
 * recommended size, in points). Another forecast of the same plan differs from this one by the square root of two times the error,
 * so with the peak 2 errors under the ceiling it reaches the other side about 1 time in 13 (8%), and with the peak 1 error
 * under it 1 time in 4 (24%): the smallest size within policy then depends on the random days, and the next size up is
 * the safer choice.
 */
export const BORDERLINE_ERRORS = 2;
