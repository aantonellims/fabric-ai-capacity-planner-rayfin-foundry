export type AgentMode = 'data-agent' | 'external-skill';

/** Parametric (starter) cost per question. Replace with a calibrated profile when available. */
export interface ParametricProfile {
  kind: 'parametric';
  id: string;
  name: string;
  /** Mean DAX and metadata queries executed per question (>= 1). */
  queriesPerQuestion: number;
  /** CU seconds for the median query. */
  daxCuMedian: number;
  /** CU seconds for the 95th percentile query: 19 in 20 queries cost less. */
  daxCuP95: number;
  /**
   * Extra DAX cost, in percent, because row-level security applies to the people who ask: a planning assumption,
   * since nothing the app can read measures it. Test queries run as the app owner, who usually bypasses the roles,
   * and the Capacity Metrics app records a cost per user, not per role. Present (0 included) when the admin said
   * roles apply; absent when they do not.
   */
  rlsExtraPct?: number;
  /**
   * Mean data agent CU seconds per question: the tokens of every LLM call at the published
   * rates, or what a measurement of the agent gave. It is billed as a background operation, so only this total matters.
   */
  agentCuSeconds: number;
  /**
   * What each question of a measurement cost in the agent's own rows, in CU seconds, when the plan was made from a
   * file of measured questions: the forecast draws the agent's cost from them, question by question, so the dear
   * questions are not averaged away. Their mean is `agentCuSeconds`, and they are used only while it still is.
   */
  agentSamples?: number[];
  /**
   * Where `agentCuSeconds` comes from, when it is a measurement: what it was made of, so the plan can say so. It counts
   * only while the figure still is the one it gave; a number the admin or the advisor typed after it is their own.
   * Absent for a number nobody says how it was found.
   */
  agentBasis?: AgentBasis;
}

/**
 * A measurement of what the data agent's own rows cost for a question: the file `scripts/measure-data-agent.mjs` writes
 * (`entry: 'file'`), or a figure the admin typed with how many questions it is the mean of, the day and what measured it
 * (`entry: 'typed'`). Without those a figure is only a number typed.
 */
export interface AgentMeasured {
  kind: 'measured';
  entry: 'file' | 'typed';
  /** The mean CU seconds of the agent's own rows per question that it gave. */
  cuSeconds: number;
  /** How many questions that is the mean of. */
  questions: number;
  /** The day it was measured (UTC), `YYYY-MM-DD`. */
  measuredOn: string;
  /** What measured it. */
  method: 'script' | 'capacity-metrics' | 'other';
  /** The agent's name, as a file gives it: a label for the admin, kept with the plan. Never sent to a log. */
  agentName?: string;
  /** How far the mean can be from another run's, in percent of it (the standard error), when the questions of a file show it. */
  precisionPct?: number;
  /** The agent's billing rows per question, on average, from a file. */
  billingRows?: number;
  /**
   * The DAX figures the file set on the profile (queries per question and the cost of a query, as the profile holds
   * them): measured too, for as long as the profile still holds them. `meanQueriesPerQuestion` is what the questions
   * ran: below 1 when some ran none, which the planner counts as one.
   */
  dax?: { meanQueriesPerQuestion: number; queriesPerQuestion: number; daxCuMedian: number; daxCuP95: number };
}

export type AgentBasis = AgentMeasured | AgentRows | AgentTokens;

/**
 * The cost of a question taken from the data agents this capacity already runs: what a billing row of theirs cost on average
 * (the source counts rows of 60 seconds of an `AI Query`, not questions) times the billing rows the admin says a question
 * of the agent they plan leaves. Those are other agents than the one planned.
 */
export interface AgentRows {
  kind: 'rows';
  /** The figure it gave: the rows per question times the cost of a row. */
  cuSeconds: number;
  /** The billing rows a question leaves, as the admin typed them (or worked out from the questions those rows were for). */
  rowsPerQuestion: number;
  /** The mean CU seconds of one billing row of those agents, over the days read. */
  perRowCuSeconds: number;
  /** The billing rows, and the agents they are from, over `days` days: what the mean is over. */
  rows: number;
  agents: number;
  days: number;
}

/** The cost of a question worked out from the tokens it uses at the published rates: a basis that understates the cost. */
export interface AgentTokens {
  kind: 'tokens';
  cuSeconds: number;
  inputTokens: number;
  cachedSharePct: number;
  outputTokens: number;
}

/** One measured question from a pilot run. */
export interface QuestionSample {
  queries: number;
  daxCuSeconds: number;
  aiCuSeconds: number;
}

export interface EmpiricalProfile {
  kind: 'empirical';
  id: string;
  name: string;
  samples: QuestionSample[];
}

export type CostProfile = ParametricProfile | EmpiricalProfile;

export interface Workload {
  id: string;
  name: string;
  mode: AgentMode;
  dailyActiveUsers: number;
  questionsPerUserPerDay: number;
  profileId: string;
  /** DAX execution is billed to the capacity being planned. */
  daxOnThisCapacity: boolean;
  /** Data agent token usage is billed to the capacity being planned. */
  agentOnThisCapacity: boolean;
  /**
   * The data agent is billed on demand (preview): its CU-s do not load the capacity, they are shown apart as on-demand CU-s. Its
   * DAX queries still run on the model's capacity. Absent or false: the agent is billed to the capacity.
   */
  agentOnDemand?: boolean;
}

export interface UsagePattern {
  startHour: number;
  endHour: number;
  peakHour: number;
  /** Share of daily sessions that start in the peak hour of questions (not the capacity's busiest hour). */
  peakSharePct: number;
  questionsPerSession: number;
  thinkTimeSeconds: number;
  /** Day-to-day variation of total volume (coefficient of variation). */
  dailyVolumeCvPct: number;
}

export type BaselinePreset = 'business' | 'flat' | 'night' | 'none' | 'custom';

/**
 * Which baseline the existing load is made as when the reading holds readings above 500% of the capacity: the one that
 * leaves them out of the hours (as read), or the one that keeps the consumption they stand for, spread over the 24 hours
 * of the day each was read in.
 */
export type SpikeMode = 'left-out' | 'kept';

/**
 * The readings above 500% of the capacity in the days the existing load is made from, and what they hold. They are what
 * Microsoft bills when a capacity is paused for the consumption it still held, booked at one timepoint: real consumption,
 * used earlier, not load that is not there.
 */
export interface SpikeReport {
  /** The baseline the load is made as. */
  mode: SpikeMode;
  /** How many readings above 500% the days hold. */
  count: number;
  /** The share of the days' consumption (CU-seconds) that those readings hold, in percent to a tenth of a point: the figure shown, and the one `material` is judged on. */
  sharePct: number;
  /** The share reaches `MATERIAL_SPIKE_SHARE_PCT`: the baseline that leaves them out is too low by a quarter or more. */
  material: boolean;
  /**
   * What their consumption adds to an average hour of the days, in points of the current size. In the load only when
   * `mode` is 'kept'; said in both so that the choice shows what it would do.
   */
  addedPct: number;
}

export interface Baseline {
  currentSku: string;
  preset: BaselinePreset;
  avgPct: number;
  peakPct: number;
  /** Utilization of the current capacity per hour of day, 24 values. */
  hourlyPct: number[];
  /**
   * The share of each hour's utilization that is background use, in percent, 24 values. Background use is smoothed
   * over 24 hours, so it is already scheduled into the next hour and throttles sooner than interactive use does. Absent
   * when the load was entered by hand: `DEFAULT_BACKGROUND_SHARE_PCT` is assumed.
   */
  backgroundSharePct?: number[];
  /**
   * Set when the days the load was read from hold readings above 500%: which baseline `hourlyPct` is (they are left out of
   * it, or their consumption is kept in it) and how much of those days' consumption they hold. The forecast, the charts and
   * the copied summary say it. Absent for a load typed in by hand, and for days without any.
   */
  spikes?: SpikeReport;
  /** Growth of existing load over the planning horizon. */
  growthPct: number;
}

export interface Policy {
  /** Maximum planned peak utilization. */
  ceilingPct: number;
  /** Planning percentile of the daily peak, 0 to 1. */
  percentile: number;
  /**
   * Margin added to the CU-seconds of every AI question, DAX and data agent, in percent: it covers what the estimate of
   * the cost does not know (sampling noise, a query heavier than the ones measured). 0 plans with the estimate as it is.
   * It makes the sizing safer; it does not make the estimate more accurate.
   */
  aiMarginPct: number;
  runs: number;
  /**
   * The seed of the random days of the forecast: 2026 to start, and saved with the scenario, so the same scenario file
   * is the same forecast on any day, on any machine (nothing in the simulation reads the clock or chance). Another
   * number draws other days, which is how a forecast is checked against the noise of its own random days.
   */
  seed: number;
}

export interface Scenario {
  version: 1;
  baseline: Baseline;
  profiles: CostProfile[];
  workloads: Workload[];
  usage: UsagePattern;
  policy: Policy;
}

/** A workload resolved against its profile, ready to simulate. */
export interface SimWorkload {
  mode: AgentMode;
  dailyActiveUsers: number;
  questionsPerUserPerDay: number;
  countDax: boolean;
  countTokens: boolean;
  /** The agent's CU-s are billed on demand: they are counted apart from the capacity's load. */
  onDemand?: boolean;
  profile: CostProfile;
}

export interface SimulationRequest {
  workloads: SimWorkload[];
  usage: UsagePattern;
  /** Multipliers applied to every workload's users, one simulation per entry. */
  scales: number[];
  runs: number;
  seed: number;
}

/** Simulated days for one adoption scale. All series are AI-only, in CU seconds per timepoint. */
export interface Simulation {
  scale: number;
  runs: number;
  /** Per run, interactive CU seconds per timepoint after smoothing. */
  interactive: Float64Array[];
  /** Per run, flat background CU seconds per timepoint after 24 h smoothing. */
  backgroundPerTimepoint: Float64Array;
  /** Per run, raw (unsmoothed) daily totals, in CU seconds. */
  interactiveTotal: Float64Array;
  backgroundTotal: Float64Array;
  /** Per run, the daily CU seconds of data agents billed on demand: not on the capacity, so in none of the series above. Absent when no agent is. */
  onDemandTotal?: Float64Array;
  questions: Float64Array;
}

export type Verdict = 'ok' | 'tight' | 'insufficient';

export interface SkuMetrics {
  sku: string;
  cus: number;
  /** Daily peak utilization (percent of this SKU), sorted ascending across runs. */
  peaksPct: number[];
  planningPeakPct: number;
  medianPeakPct: number;
  avgUtilPct: number;
  baselineAvgPct: number;
  baselinePeakPct: number;
  pDelay: number;
  pRejection: number;
  maxDebtMinutesP95: number;
  minutesOverCapacity: number;
  /** Average minutes a simulated day spends in each throttling stage: the next 10 minutes (or 60) are already used up. */
  minutesDelayed?: number;
  minutesRejecting?: number;
  verdict: Verdict;
}

export interface SensitivityRow {
  id: string;
  label: string;
  /** Change of planning peak (percentage points) when the input drops by the swing. */
  lowDelta: number;
  /** Change of planning peak (percentage points) when the input rises by the swing. */
  highDelta: number;
}

export interface CurveData {
  /** Bucket start, hours of day. */
  hours: number[];
  baselineCu: number[];
  interactiveCu: number[];
  backgroundCu: number[];
  /** Planning percentile of the bucket peak across runs (baseline + AI), in CUs. */
  totalPlanningCu: number[];
}

export interface AddedLoad {
  dailyQuestions: number;
  interactiveCuSecondsPerDay: number;
  backgroundCuSecondsPerDay: number;
  averageCu: number;
  interactiveAverageCu: number;
  backgroundAverageCu: number;
  /** CU seconds a day of the data agents billed on demand: not on the capacity, so not in the averages and the peak above. Absent when no agent is. */
  onDemandCuSecondsPerDay?: number;
  /** Planning percentile of the AI-only peak, in CUs. */
  peakCu: number;
}
