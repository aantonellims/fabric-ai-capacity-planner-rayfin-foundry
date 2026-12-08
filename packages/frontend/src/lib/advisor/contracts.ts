/**
 * Contracts between the Foundry advisor agent, the app's tool executors, the capacity baseline
 * module and the UI.
 *
 * Everything the model sends (tool arguments) is parsed with these schemas before it touches the
 * scenario. Everything the app returns to the model is small, plain JSON that the app computed
 * deterministically. The model never produces CU figures itself.
 */
import { z } from 'zod';

/* ----------------------------------------------------------------------------------------- *
 * Evidence ladder
 * ----------------------------------------------------------------------------------------- */

/**
 * L0 nothing about the model was measured (no DAX cost per query is held yet, or the admin typed one: the planner never
 * guesses it), L1 the model was profiled (its structure, which says how risky it is but gives no cost), L2 the DAX cost
 * was measured on this model (its own history, or approved test queries), L3 measured in a pilot with real users.
 */
export const EvidenceLevelSchema = z.enum(['L0', 'L1', 'L2', 'L3']);
export type EvidenceLevel = z.infer<typeof EvidenceLevelSchema>;

/* ----------------------------------------------------------------------------------------- *
 * Capacity baseline (existing load of the capacity being planned)
 * ----------------------------------------------------------------------------------------- */

export const BaselineSourceSchema = z.enum(['capacity-metrics', 'fuam', 'csv', 'manual']);
export type BaselineSource = z.infer<typeof BaselineSourceSchema>;

export const BaselineQualitySchema = z.object({
  /** ISO 8601 UTC time of the newest timepoint that was read. Null when nothing was read. */
  newestTimepoint: z.string().nullable(),
  /** Hours between the newest timepoint and now. */
  ageHours: z.number().nullable(),
  /** True when the newest timepoint is older than 48 hours: the data is history, not current load. */
  stale: z.boolean(),
  /** Share of the window's 30-second timepoints that exist. A paused capacity writes none: those hours are left out of the averages. */
  coveragePct: z.number().min(0).max(100),
  /** Readings above 500% that were left out of the averages: what a paused capacity is billed for the consumption it still held, booked at one timepoint (real consumption, counted separately in `hourlyCells.spikes`). */
  outliersExcluded: z.number().int().min(0),
  /** Minutes in the window with interactive delay or rejection. */
  throttledMinutes: z.number().min(0),
  /** Of those, the minutes in which new interactive requests were rejected. Absent when the source does not say. */
  rejectedMinutes: z.number().min(0).optional(),
  /** CU of the capacity SKU when the data was sampled, if known. */
  samplingSkuCu: z.number().nullable(),
  /** Machine-readable codes: stale, sparse, sku-changed, outliers, throttled, no-data, offset-assumed. */
  flags: z.array(z.string()),
});
export type BaselineQuality = z.infer<typeof BaselineQualitySchema>;

/**
 * Existing load, already converted to a share of the CURRENT SKU:
 * share = absolute CU / current SKU CU, where absolute CU = share at sampling time x CU at sampling time.
 */
export const CapacityBaselineSchema = z.object({
  version: z.literal(1),
  source: BaselineSourceSchema,
  capacityId: z.string().nullable(),
  capacityName: z.string().nullable(),
  window: z.object({ from: z.string(), to: z.string(), days: z.number().min(0) }),
  /** Hours added to UTC to get the local hour used for the 24 values below. */
  utcOffsetHours: z.number().min(-12).max(14),
  /** SKU the percentages are relative to, for example "F64". */
  currentSku: z.string(),
  /** Mean utilization per local hour of day, 24 values. */
  hourlyAvgPct: z.array(z.number().min(0)).length(24),
  /** 95th percentile across days of the hourly utilization, 24 values. A busy day. */
  hourlyP95Pct: z.array(z.number().min(0)).length(24),
  summary: z.object({
    avgPct: z.number().min(0),
    /** Highest hourly P95 value. */
    peakPct: z.number().min(0),
  }),
  /**
   * The utilization of every hour of the window, oldest first, as a share of the current SKU: `values[k]` is the
   * hour that starts `k` hours after `startMs` (UTC milliseconds). The 24 hourly values above are made from it, so
   * the days to plan for can be chosen without reading again. Absent when the source gave only the 24.
   */
  hourlyCells: z
    .object({
      startMs: z.number(),
      values: z.array(z.number().min(0)).max(28 * 24),
      /** The background part of each value, on the same scale: it is smoothed over 24 hours, so it throttles earlier than interactive use does. */
      background: z.array(z.number().min(0)).max(28 * 24).optional(),
      /** The share (0 to 1) of the 120 timepoints of each hour that have a reading: a paused capacity writes none, and its hours are not load. */
      coverage: z.array(z.number().min(0).max(1)).max(28 * 24).optional(),
      /**
       * What the readings above 500% of the capacity that fall in each hour (what a capacity is billed for the consumption
       * it still held when it was paused, booked at one timepoint) would add to the hour's average, on the same scale as
       * `values`, which leaves them out. A paused capacity's real consumption is mostly here, so the planner counts it
       * (the share of the days' consumption they hold, and a baseline that keeps it) rather than losing it.
       */
      spikes: z.array(z.number().min(0)).max(28 * 24).optional(),
      /** How many such readings each hour had. */
      spikeCount: z.array(z.number().int().min(0)).max(28 * 24).optional(),
    })
    .optional(),
  quality: BaselineQualitySchema,
});
export type CapacityBaseline = z.infer<typeof CapacityBaselineSchema>;

/** What the agent receives from get_capacity_baseline. No hourly arrays: only the summary. */
export const BaselineToolResultSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    source: BaselineSourceSchema,
    capacityName: z.string().nullable(),
    currentSku: z.string(),
    windowFrom: z.string(),
    windowTo: z.string(),
    avgPct: z.number(),
    peakPct: z.number(),
    busiestHour: z.number().int().min(0).max(23),
    /** Which days of the history the figures above are of, for example "10 working days (Mon 2 Nov to Fri 13 Nov)" or "Thu 12 Nov". Absent when the reading has no hour-by-hour detail. */
    daysUsed: z.string().optional(),
    /**
     * Present when the days the figures above are of hold readings above 500% of the capacity: what a capacity is billed
     * for the consumption it still held when it was paused, booked at one timepoint. The hourly figures leave them out
     * (`baseline: 'left-out'`) unless the admin chose, on step 2, the baseline that keeps their consumption (`'kept'`).
     * `sharePct` is the share of those days' consumption they hold, to a tenth of a point; when `material`, the load above is understated by
     * about that much while they are left out, and the admin can keep it. `addedPct` is what their consumption adds to
     * an average hour, in points of the current size: counted in `avgPct` and `peakPct` only when `baseline` is `'kept'`.
     */
    spikes: z
      .object({
        count: z.number().int().min(1),
        sharePct: z.number().min(0).max(100),
        material: z.boolean(),
        baseline: z.enum(['left-out', 'kept']),
        addedPct: z.number().min(0),
      })
      .optional(),
    quality: BaselineQualitySchema,
    /** Plain sentence the agent can repeat, for example "Data is 175 days old". */
    caveat: z.string().nullable(),
  }),
  z.object({
    ok: z.literal(false),
    code: z.enum(['unavailable', 'no-permission', 'stale', 'no-data', 'error']),
    message: z.string(),
    /** What the admin can do next, one sentence. */
    remedy: z.string().nullable(),
  }),
]);
export type BaselineToolResult = z.infer<typeof BaselineToolResultSchema>;

/* ----------------------------------------------------------------------------------------- *
 * Semantic model profile
 * ----------------------------------------------------------------------------------------- */

const count = z.number().int().min(0).max(100_000);
const unknownable = count.nullable();

/**
 * Facts the agent extracts from the model (schema overview plus INFO.VIEW.* metadata queries) and
 * passes to the app. The app turns them into a profile. Anything that could not be read is null:
 * measure expressions in particular are hidden from INFO.VIEW.MEASURES() for most callers.
 */
export const ModelSignalsSchema = z.object({
  artifactId: z.string().min(1).max(64),
  modelName: z.string().min(1).max(200),
  workspaceName: z.string().max(200).optional(),
  /** Number of tables per storage mode (INFO.VIEW.TABLES()[StorageMode]). */
  storage: z.object({ import: count, directQuery: count, dual: count, directLake: count }),
  tables: z.object({
    total: count,
    /** Tables on the many side of a relationship with many columns: the large ones. */
    facts: unknownable,
    /** Tables defined by a DAX expression, calculation groups excluded. */
    calculatedTables: unknownable,
  }),
  columns: z.object({ total: count, calculated: unknownable }),
  /** Row counts when known (COUNTROWS of each table). Null when unknown. */
  largestTableRows: z.number().min(0).nullable(),
  /** The table that has them, for the profile to name. */
  largestTableName: z.string().max(200).nullable().optional(),
  totalRows: z.number().min(0).nullable(),
  /** How many tables the row counts cover: all of them unless some are DirectQuery or did not answer. */
  tablesCounted: count.nullable().optional(),
  modelSizeMb: z.number().min(0).nullable(),
  relationships: z.object({ total: count, manyToMany: count, bidirectional: count }),
  measures: z.object({ total: count }),
  /**
   * Counts from reading measure expressions. Null when the expressions are not readable, which is
   * the usual case: the profile then relies on structure only and says so.
   */
  measureLogic: z
    .object({
      iteratorsOverLargeTables: count,
      distinctCounts: count,
      nestedCalculate: count,
      timeIntelligence: count,
      topNOrRank: count,
      dynamicSegmentation: count,
    })
    .nullable(),
  calculationGroups: unknownable,
  security: z.object({ rls: z.boolean().nullable(), ols: z.boolean().nullable() }),
  /** From GetSemanticModelSchema: the author's custom instructions and verified answers. */
  aiReadiness: z.object({
    hasCustomInstructions: z.boolean().nullable(),
    verifiedAnswers: unknownable,
  }),
  /** Short observations from the agent, at most 8. */
  notes: z.array(z.string().max(240)).max(8),
});
export type ModelSignals = z.infer<typeof ModelSignalsSchema>;

export const RiskFlagSchema = z.object({
  code: z.string(),
  severity: z.enum(['info', 'warn', 'high']),
  message: z.string(),
  evidence: z.string(),
});
export type RiskFlag = z.infer<typeof RiskFlagSchema>;

export const ModelProfileSchema = z.object({
  version: z.literal(1),
  artifactId: z.string(),
  modelName: z.string(),
  /** 0 to 100. Higher means a query costs more capacity on average. A ranking aid, not a CU figure. */
  complexityScore: z.number().min(0).max(100),
  /** How much of the score rests on facts versus assumptions for unknown signals. */
  confidence: z.enum(['low', 'medium', 'high']),
  /** What the app could read about the model, in short plain sentences. */
  facts: z.array(z.string()).default([]),
  /** Signals that were unknown, in plain words. */
  unknowns: z.array(z.string()),
  /** Why a signal could not be read, by the words used in `unknowns`. */
  whyUnknown: z.record(z.string(), z.string()).default({}),
  riskFlags: z.array(RiskFlagSchema),
  rationale: z.array(z.string()),
  evidenceLevel: z.literal('L1'),
  signals: ModelSignalsSchema,
});
export type ModelProfile = z.infer<typeof ModelProfileSchema>;

/* ----------------------------------------------------------------------------------------- *
 * Scenario patch: the only way the agent changes the plan, always approved by the admin
 * ----------------------------------------------------------------------------------------- */

const pct = z.number().min(0).max(1000);

export const ScenarioPatchSchema = z
  .object({
    title: z.string().min(1).max(120).describe('Short title shown to the admin.'),
    rationale: z.string().min(1).max(600).describe('Why, in one or two sentences, and what evidence supports it.'),
    evidenceLevel: EvidenceLevelSchema.describe('L2 when the values were measured (test queries or the model’s history), L1 when they rest on the model profile only, L0 for a figure the admin gave you in their own words. Never L3.'),
    baseline: z
      .object({
        /** Apply the load the last get_capacity_baseline call read (hourly curve, average, peak and SKU). Excludes the other fields. */
        useImportedLoad: z
          .boolean()
          .optional()
          .describe('Apply the load the last get_capacity_baseline call read (hourly curve, average, peak, SKU). Do not combine with other baseline fields.'),
        currentSku: z
          .string()
          .regex(/^F(2|4|8|16|32|64|128|256|512|1024|2048)$/)
          .optional()
          .describe('The capacity SKU the load is relative to, for example F8.'),
        avgPct: pct.optional().describe('Average existing utilization of the current SKU, percent.'),
        peakPct: pct.optional().describe('Busy-hour utilization of the current SKU, percent.'),
        hourlyPct: z
          .array(z.number().min(0).max(1000))
          .length(24)
          .optional()
          .describe('Existing utilization of the current SKU for local hours 0 to 23, percent. Prefer useImportedLoad.'),
        growthPct: z.number().min(-90).max(1000).optional().describe('Growth of the existing load over the planning horizon, percent.'),
      })
      .strict()
      .optional(),
    /** Targets the workload with this id, or the first workload when omitted. */
    workload: z
      .object({
        id: z.string().max(64).optional().describe('Workload id from get_scenario. Omit for the first workload.'),
        name: z.string().max(120).optional(),
        mode: z.enum(['data-agent', 'external-skill']).optional(),
        dailyActiveUsers: z.number().int().min(0).max(1_000_000).optional(),
        questionsPerUserPerDay: z.number().min(0).max(1000).optional(),
        daxOnThisCapacity: z.boolean().optional().describe('DAX queries are billed to the planned capacity.'),
        agentOnThisCapacity: z.boolean().optional().describe('The data agent token usage is billed to the planned capacity.'),
      })
      .strict()
      .optional(),
    /** Cost per question of the targeted workload. */
    cost: z
      .object({
        daxCuAverage: z
          .number()
          .min(0)
          .max(1_000_000)
          .optional()
          .describe('Average CU-seconds of one DAX query: the mean the probes measured, or a figure the admin gave you. Never one of your own.'),
        queriesPerQuestion: z.number().min(1).max(100).optional().describe('DAX queries one question triggers.'),
        agentCuSeconds: z
          .number()
          .min(0)
          .max(10_000_000)
          .optional()
          .describe('Data agent token cost per question in CU-seconds. Leave unchanged unless it was measured or the admin gave it.'),
      })
      .strict()
      .optional(),
    usage: z
      .object({
        startHour: z.number().int().min(0).max(23).optional(),
        endHour: z.number().int().min(1).max(24).optional(),
        peakHour: z.number().int().min(0).max(23).optional().describe('Peak hour of questions: the hour, inside the window, in which peakSharePct of the day’s sessions start. Not the busiest hour of the capacity.'),
        peakSharePct: z.number().min(1).max(90).optional().describe('Share of daily sessions that start in the peak hour of questions, percent.'),
        questionsPerSession: z.number().min(1).max(50).optional(),
        thinkTimeSeconds: z.number().min(1).max(3600).optional(),
        dailyVolumeCvPct: z.number().min(0).max(100).optional().describe('Day-to-day variation of volume, percent.'),
      })
      .strict()
      .optional(),
    policy: z
      .object({
        ceilingPct: z.number().min(30).max(100).optional().describe('Maximum planned peak utilization, percent.'),
        percentile: z.number().min(0.5).max(0.999).optional().describe('Planning percentile of the daily peak, 0.5 to 0.999.'),
        aiMarginPct: z
          .number()
          .min(0)
          .max(200)
          .optional()
          .describe('Margin added to the CU-seconds of every AI question, DAX and data agent, percent. Set it only when the admin asks for a margin or gives one: never raise or lower it on your own.'),
      })
      .strict()
      .optional(),
  })
  .strict();
export type ScenarioPatch = z.infer<typeof ScenarioPatchSchema>;

export const PatchDecisionSchema = z.object({
  /** `unchanged`: the plan already had what the patch asked for. Nothing was changed and nothing is wrong. */
  decision: z.enum(['applied', 'rejected', 'invalid', 'unchanged']),
  /** Human readable list of what changed, or why it was refused or not needed. */
  detail: z.string(),
});
export type PatchDecision = z.infer<typeof PatchDecisionSchema>;

/* ----------------------------------------------------------------------------------------- *
 * Forecast summary returned to the agent
 * ----------------------------------------------------------------------------------------- */

export const ForecastSummarySchema = z.object({
  verdict: z.enum(['ok', 'tight', 'insufficient', 'beyond']),
  currentSku: z.string(),
  recommendedSku: z.string().nullable(),
  headline: z.string(),
  ceilingPct: z.number(),
  /** The margin on the AI's CU-seconds every figure below includes, percent. 0 when none was added. */
  aiMarginPct: z.number(),
  planningPeakPctOnCurrent: z.number(),
  pDelayOnCurrentPct: z.number(),
  addedAverageCu: z.number(),
  addedPeakCu: z.number(),
  dailyQuestions: z.number(),
  /** Share of the added average load that comes from the data agent (background). 0 when the agent is billed on demand: its CU-s are not on the capacity. */
  agentSharePct: z.number(),
  /**
   * Present only when the data agent is billed on demand (preview): its CU seconds a day, which are NOT on the capacity and
   * are in none of the figures above. Say them apart, as on-demand CU-s, never as load on the capacity.
   */
  onDemandCuSecondsPerDay: z.number().optional(),
  /** Largest sensitivities of the planning peak, in percentage points for a 25% change. */
  drivers: z.array(z.object({ label: z.string(), lowDelta: z.number(), highDelta: z.number() })).max(6),
  skus: z
    .array(z.object({ sku: z.string(), planningPeakPct: z.number(), pDelayPct: z.number(), verdict: z.string() }))
    .max(12),
  evidenceLevel: EvidenceLevelSchema,
  /**
   * Present when the recommended capacity's planning peak is within twice the forecast's own error of the ceiling:
   * another forecast of the same plan, from other random days, could need the next size up. Say so with the
   * recommendation and name `saferSku` as the safer choice. Absent when the recommendation has room, or when no
   * capacity fits. The `headline` and the `caveats` already carry it in words.
   */
  borderline: z
    .object({
      /** The recommended capacity and its planning peak, in percent of it. */
      sku: z.string(),
      planningPeakPct: z.number(),
      ceilingPct: z.number(),
      /** One standard deviation of the planning peak, in points of the capacity, at this ceiling and for the days simulated. */
      errorPts: z.number(),
      /** The next size up, the safer choice. Null when the recommendation is the largest capacity. */
      saferSku: z.string().nullable(),
      saferPeakPct: z.number().nullable(),
    })
    .optional(),
  /**
   * Present when the existing load holds readings above 500% of the capacity (see `spikes` of get_capacity_baseline):
   * which baseline this forecast was made with (`'left-out'`, as read, or `'kept'`, with their consumption counted),
   * and how much of the consumption of the days it was made from they hold. When `material` and `'left-out'`, the
   * existing load, and so every peak above, is understated by about `spikeSharePct`: say so, and that the baseline that
   * keeps it is offered when the load is read in step 2. The `caveats` already carry it in words.
   */
  baseline: z
    .object({
      spikes: z.enum(['left-out', 'kept']),
      spikeCount: z.number().int().min(1),
      spikeSharePct: z.number().min(0).max(100),
      material: z.boolean(),
    })
    .optional(),
  /**
   * How far the CU estimate and the sizing can be leaned on, from the evidence behind them and the margin the
   * recommended capacity has: a judgement, not a statistical guarantee. Absent when the app has not rated the evidence yet.
   */
  confidence: z
    .object({
      score: z.number().min(0).max(100),
      level: z.enum(['low', 'medium', 'high']),
      /** The strength of the evidence behind the forecast, before the margin. */
      evidence: z.number().min(0).max(100),
      /** How many times the estimated AI load (without the margin) the recommended capacity absorbs; null when no capacity fits. */
      marginScale: z.number().nullable(),
      /** What would raise the score, most useful first. */
      raise: z.array(z.string()).max(3),
    })
    .optional(),
  /** Always present: what the estimate rests on, in plain words. */
  caveats: z.array(z.string()),
});
export type ForecastSummary = z.infer<typeof ForecastSummarySchema>;

/* ----------------------------------------------------------------------------------------- *
 * Probes: planned, approved queries that measure cost on the real model
 * ----------------------------------------------------------------------------------------- */

export const QueryTierSchema = z.enum([
  'aggregate',
  'slice',
  'time-intelligence',
  'ratio',
  'distinct-or-many-to-many',
  'multi-dimension',
  'directquery',
]);
export type QueryTier = z.infer<typeof QueryTierSchema>;

/** How heavy a test query is by its own shape: the app reads it from the DAX, whatever tier the advisor gave it. */
export const ComplexitySchema = z.enum(['simple', 'medium', 'complex']);
export type Complexity = z.infer<typeof ComplexitySchema>;
export const COMPLEXITIES = ComplexitySchema.options;

/** The share of each class in a set of test queries, in percent. The app normalizes it to 100. */
export const ComplexityMixSchema = z
  .object({
    simple: z.number().min(0).max(100),
    medium: z.number().min(0).max(100),
    complex: z.number().min(0).max(100),
  })
  .strict();
export type ComplexityMix = z.infer<typeof ComplexityMixSchema>;

/** The most test queries one plan runs. */
export const MAX_TEST_QUERIES = 100;

/** The most distinct queries one plan holds, and so the most questions one measurement takes. */
export const MAX_PATTERNS = 24;
/** The longest question the admin can give, in characters. */
export const MAX_QUESTION_CHARS = 200;

/** What a plan measures: test queries the advisor invented, or the admin's own questions (one query each). */
export const ProbeOriginSchema = z.enum(['test-queries', 'questions']);
export type ProbeOrigin = z.infer<typeof ProbeOriginSchema>;

/** One question the admin gave, with the id the plan refers to it by. */
export interface MeasuredQuestion {
  id: string;
  text: string;
}

export const ProbePatternSchema = z.object({
  id: z.string().min(1).max(40).describe('Short unique id, for example slice-region.'),
  tier: QueryTierSchema,
  description: z.string().max(240).describe('One line: the business question this query stands for, in the words a user would use.'),
  /** A single DAX query with one EVALUATE and no DEFINE-ed side effects. Validated by the app. */
  dax: z
    .string()
    .min(8)
    .max(4000)
    .describe(
      'One read-only DAX query with exactly one EVALUATE, written the way the Fabric IQ skill writes DAX for AI agents: SUMMARIZECOLUMNS (group columns, then filters, then measures) for summaries, ORDER BY on every multi-row result, TOPN only for a ranking, ROW with CALCULATETABLE for time intelligence, VALUES or SUMMARIZE for distinct values. The app reads at most 100 rows of the result and a longer result is cut, so do not wrap a query in TOPN to limit rows. Use the table, column and measure names of the outline. The outline of a large model is a cut: when a name you need is not in it, write the usual name from the table and the question. The app checks every name against the whole model and, when one is wrong, refuses with the model\'s real names for you to use.'
    ),
  /** Share of real questions this pattern represents, 0 to 1. The app normalizes the weights. */
  weight: z.number().min(0).max(1).describe('Share of real questions this pattern stands for, 0 to 1. Weights should sum to about 1. The app re-weights the patterns to the complexity mix the admin chose.'),
});
export type ProbePattern = z.infer<typeof ProbePatternSchema>;

export const ProbePlanRequestSchema = z.object({
  modelArtifactId: z.string().min(1).max(64).describe('artifactId of the semantic model.'),
  modelName: z.string().min(1).max(200),
  patterns: z
    .array(ProbePatternSchema)
    .min(1)
    .max(MAX_PATTERNS)
    .describe('The distinct business questions to run, one DAX query each: about half as many as test queries (the admin chose the number in step 4), never more. Together they must spread over the model: its main fact tables, many dimensions, many measures, and every kind of question (a total, a slice, a cross-slice, a trend, a time comparison, a ranking, a ratio, a filtered value) and calculation (sum, average, count, distinct count, minimum or maximum). With origin "questions" it is instead one pattern per question of the admin, with the id they were given (q1, q2 …).'),
  origin: ProbeOriginSchema.optional().describe(
    'Leave it out for test queries. Set it to "questions" only when the admin gave you their own questions to measure (the Calibrate tab): the app then checks that every one of their questions has exactly one pattern with its id, or is listed in unanswered, keeps the admin’s own words as the description and runs each query once.'
  ),
  unanswered: z
    .array(
      z.object({
        id: z.string().min(1).max(40).describe('The id of the question, for example q3.'),
        reason: z.string().min(1).max(240).describe('Why the model cannot answer it, in a few words: for example it has no table of returns.'),
      })
    )
    .max(MAX_PATTERNS)
    .optional()
    .describe('With origin "questions" only: the questions the model cannot answer, so no query is written for them. The admin sees them with the reason. Never use it for a question you could answer with other names of the model.'),
  /** Used only when the admin chose no number of test queries. */
  repeats: z.number().int().min(1).max(5).optional().describe('Runs per pattern on average. Leave it out: the admin chose how many test queries run, and the app shares them out over the patterns.'),
  targetQueries: z
    .number()
    .int()
    .min(1)
    .max(MAX_TEST_QUERIES)
    .optional()
    .describe('How many test queries run in total, as the admin set in step 4 or asked for. The app uses the admin’s number when there is one.'),
  complexityMix: ComplexityMixSchema.optional().describe('The share of simple, medium and complex queries, in percent, as the admin set in step 4 or asked for. The app uses the admin’s mix when there is one, and classifies each query itself from its DAX.'),
});
export type ProbePlanRequest = z.infer<typeof ProbePlanRequestSchema>;

export const ProbePlanResultSchema = z.object({
  planId: z.string(),
  approved: z.boolean(),
  approvedPatternIds: z.array(z.string()),
  /** Number of query executions the admin approved. The app refuses any beyond this. */
  approvedExecutions: z.number().int().min(0),
  detail: z.string(),
});
export type ProbePlanResult = z.infer<typeof ProbePlanResultSchema>;

export const TierCostSchema = z.object({
  tier: QueryTierSchema,
  executions: z.number().int().min(0),
  meanCuSeconds: z.number().min(0),
  lowCuSeconds: z.number().min(0),
  highCuSeconds: z.number().min(0),
  /** How the figure was derived. Item level means CU of the model item over the probe window minus the control windows. */
  basis: z.enum(['item-hour', 'item-operation']),
});
export type TierCost = z.infer<typeof TierCostSchema>;

/** What the test queries of one complexity class cost, so the admin sees how much the heavy ones weigh. */
export const ClassCostSchema = z.object({
  complexity: ComplexitySchema,
  executions: z.number().int().min(0),
  meanCuSeconds: z.number().min(0),
  lowCuSeconds: z.number().min(0),
  highCuSeconds: z.number().min(0),
});
export type ClassCost = z.infer<typeof ClassCostSchema>;

/** What one query of the plan cost: for the admin's own questions, what each question cost. */
export const PatternCostSchema = z.object({
  id: z.string(),
  executions: z.number().int().min(1),
  meanCuSeconds: z.number().min(0),
  lowCuSeconds: z.number().min(0),
  highCuSeconds: z.number().min(0),
});
export type PatternCost = z.infer<typeof PatternCostSchema>;

/** Where the cost of the probes was read back from: the capacity events of the accelerator, or the Capacity Metrics app. */
export const ProbeCostSourceSchema = z.enum(['events', 'capacity-metrics']);
export type ProbeCostSource = z.infer<typeof ProbeCostSourceSchema>;

export const ProbeCostResultSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    planId: z.string(),
    tiers: z.array(TierCostSchema),
    /** The same queries by complexity class. */
    classes: z.array(ClassCostSchema).optional(),
    /** What each query of the plan cost, for the ones that were measured. */
    patterns: z.array(PatternCostSchema).optional(),
    /** What the weighted mixture of the probes costs per query, on average: the value the plan takes. */
    mixtureMeanCuSeconds: z.number().min(0),
    /** Median and P95 of the weighted mixture, for the spread. */
    mixtureMedianCuSeconds: z.number().min(0),
    mixtureP95CuSeconds: z.number().min(0),
    /**
     * How far the average can be from what these queries cost on any other run: the standard error of the mean, in
     * percent of the mean, from the spread of the measured queries. Null when too few were measured to tell.
     */
    precisionPct: z.number().min(0).nullable().optional(),
    /** How many probe queries the figures rest on. */
    queries: z.number().int().min(0),
    caveats: z.array(z.string()),
    /** Where the figures were read from. */
    source: ProbeCostSourceSchema.optional(),
  }),
  z.object({
    ok: z.literal(false),
    code: z.enum(['pending-refresh', 'unavailable', 'inconclusive', 'no-plan', 'error']),
    message: z.string(),
    remedy: z.string().nullable(),
    /** Which source this answer is about: what the admin waits for, or fixes. */
    source: ProbeCostSourceSchema.optional(),
  }),
]);
export type ProbeCostResult = z.infer<typeof ProbeCostResultSchema>;

/* ----------------------------------------------------------------------------------------- *
 * Fabric IQ tools: find a model, inspect it, look up filter values, run an approved probe plan.
 * The app calls the Fabric IQ MCP server (through the `fabricIq` function); the agent only sees these results.
 * ----------------------------------------------------------------------------------------- */

const GUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

export const ToolFailureSchema = z.object({
  ok: z.literal(false),
  code: z.string(),
  message: z.string(),
  /** One sentence on what the admin can do next. */
  remedy: z.string().nullable(),
});
export type ToolFailure = z.infer<typeof ToolFailureSchema>;

/** A name, or a pasted portal link (they can be long, with the tenant and other parameters). */
export const FindModelsRequestSchema = z.object({ query: z.string().min(1).max(600) });
export type FindModelsRequest = z.infer<typeof FindModelsRequestSchema>;

export const FoundModelSchema = z.object({
  artifactId: z.string(),
  name: z.string(),
  workspaceName: z.string().nullable(),
  /** "Semantic Model" or "Report". */
  type: z.string(),
});
export const FindModelsResultSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), models: z.array(FoundModelSchema).max(8), note: z.string().nullable() }),
  ToolFailureSchema,
]);
export type FindModelsResult = z.infer<typeof FindModelsResultSchema>;

export const InspectModelRequestSchema = z.object({ artifactId: z.string().regex(GUID_PATTERN) });
export type InspectModelRequest = z.infer<typeof InspectModelRequestSchema>;

/** What the agent needs to write probe DAX: real table, column and measure names. Always trimmed. */
export const ModelOutlineSchema = z.object({
  modelName: z.string(),
  workspaceName: z.string().nullable(),
  tables: z
    .array(
      z.object({
        name: z.string(),
        /** Guessed from relationships: the many side is a fact, the one side a dimension. */
        kind: z.enum(['fact', 'dimension', 'other']),
        storageMode: z.string().nullable(),
        columnCount: z.number().int().min(0),
        /** At most 14 columns per table, key and date-like columns first. */
        columns: z.array(z.object({ name: z.string(), type: z.string() })).max(14),
        measureCount: z.number().int().min(0),
      })
    )
    .max(30),
  /** At most 60 measures, with the table that holds them. */
  measures: z.array(z.object({ name: z.string(), table: z.string(), format: z.string().nullable() })).max(60),
  /** Like "Sales[ProductKey] -> Product[ProductKey] (many to one)". At most 40. */
  relationships: z.array(z.string().max(200)).max(40),
  hasCustomInstructions: z.boolean().nullable(),
  verifiedAnswers: z.number().int().min(0).nullable(),
  /** True when tables, measures or relationships were cut to fit. */
  truncated: z.boolean(),
});
export type ModelOutline = z.infer<typeof ModelOutlineSchema>;

export const InspectModelResultSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    profile: ModelProfileSchema.omit({ signals: true }),
    outline: ModelOutlineSchema,
    nextStep: z.string(),
  }),
  ToolFailureSchema,
]);
export type InspectModelResult = z.infer<typeof InspectModelResultSchema>;

export const FindValuesRequestSchema = z.object({
  artifactId: z.string().regex(GUID_PATTERN),
  terms: z.array(z.string().min(1).max(100)).min(1).max(10),
});
export type FindValuesRequest = z.infer<typeof FindValuesRequestSchema>;

export const FindValuesResultSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    matches: z
      .array(z.object({ term: z.string(), table: z.string(), column: z.string(), value: z.string(), score: z.number() }))
      .max(30),
  }),
  ToolFailureSchema,
]);
export type FindValuesResult = z.infer<typeof FindValuesResultSchema>;

/** What the agent gets back from plan_probes: the admin's decision and, when approved, the outcome of the run the app performed. */
export const ProbeRunResultSchema = ProbePlanResultSchema.extend({
  executed: z.number().int().min(0),
  failed: z.number().int().min(0),
  skipped: z.number().int().min(0),
  errors: z.array(z.string().max(200)).max(5),
  startedAt: z.string().nullable(),
  endedAt: z.string().nullable(),
});
export type ProbeRunResult = z.infer<typeof ProbeRunResultSchema>;

/** Names of the function tools the app runs for the agent. Keep in sync with agent/scripts/build-azure-yaml.mjs. */
export const APP_TOOL_NAMES = [
  'get_scenario',
  'get_capacity_baseline',
  'find_semantic_models',
  'inspect_semantic_model',
  'find_filter_values',
  'propose_scenario_patch',
  'run_forecast',
  'plan_probes',
  'read_probe_costs',
] as const;
export type AppToolName = (typeof APP_TOOL_NAMES)[number];
