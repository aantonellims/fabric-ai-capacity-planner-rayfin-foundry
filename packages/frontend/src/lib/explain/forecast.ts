/**
 * The forecast: what each figure of the recommendation, the table and the charts is. Each builder follows the
 * code that makes the figure (`evaluateSku`, `addedLoad`, `buildCurve`, `monthOf`, `maxAdoptionScale`).
 */
import type { Confidence, ConfidenceLevel, ConfidenceScore, FactorState } from '@/lib/flow/confidence';
import type { Borderline } from '@/lib/planner/borderline';
import {
  DELAY_WINDOW_TIMEPOINTS,
  INTERACTIVE_SMOOTHING_TIMEPOINTS,
  INTERACTIVE_TAIL_TIMEPOINTS,
  PEAK_NOISE_PCT_AT_100_DAYS,
  REJECTION_WINDOW_TIMEPOINTS,
  THROTTLE_MINUTES,
  TIMEPOINT_SECONDS,
  TIMEPOINTS_PER_DAY,
  percentileNoiseFactor,
} from '@/lib/planner/constants';
import { formatCu, formatInt, formatPct } from '@/lib/planner/format';
import { MONTH_DAYS, type MonthView } from '@/lib/planner/month';
import type { AddedLoad, Scenario, SkuMetrics, Verdict } from '@/lib/planner/types';

import type { Explanation } from './types';

const DAY_SECONDS = TIMEPOINTS_PER_DAY * TIMEPOINT_SECONDS;
const pctile = (scenario: Pick<Scenario, 'policy'>) => Math.round(scenario.policy.percentile * 100);
/** The sentence that says the AI's figures carry the margin on its CU-seconds; empty when there is none. */
const marginSentence = (pct: number | undefined): string => (pct !== undefined && pct > 0 ? `The AI’s CU-seconds include your ${formatPct(pct)} margin.` : '');

/** The recommendation: what "smallest capacity within policy" means. */
export function explainRecommendation(input: { scenario: Scenario; currentSku: string; dedicated: boolean; runs: number }): Explanation {
  const { scenario, currentSku, dedicated, runs } = input;
  const ceiling = scenario.policy.ceilingPct;
  const margin = scenario.policy.aiMarginPct;
  return {
    kind: 'calculated',
    what: 'Recommended capacity',
    source: `The forecast: ${formatInt(runs)} simulated days of AI questions, built from your estimates of people and questions, the cost of a query and (when counted) the data agent${margin > 0 ? `, with your ${formatPct(margin)} margin on the AI’s CU-seconds` : ''}, added to the existing load of the capacity.`,
    how: `The smallest capacity${dedicated ? '' : ` from ${currentSku} upward`} that is within policy: the P${pctile(scenario)} daily peak at or under your ${ceiling}% ceiling, and at most 1% of simulated days with delayed interactive requests.`,
    note: 'Tight means up to 5% of days are delayed; beyond that throttling is likely. An estimate, not a guarantee. When the peak of the recommended capacity is within twice the forecast’s own error of the ceiling, the recommendation is marked borderline and the next size up is named as the safer choice.',
  };
}

/** The mark on a recommendation whose planning peak is within twice the forecast's own error of the ceiling. */
export function explainBorderline(b: Borderline, runs: number, scenario: Pick<Scenario, 'policy'>): Explanation {
  const p = pctile(scenario);
  return {
    kind: 'calculated',
    what: 'Borderline recommendation',
    source: `From the forecast’s own error: ${formatInt(runs)} random days were simulated, so another forecast of the same plan, drawn from other random days, would not give the same peak.`,
    how: [
      `The P${p} peak on ${b.sku}, ${formatPct(b.planningPeakPct, 1)}, is ${(b.ceilingPct - b.planningPeakPct).toFixed(1)} points under your ${b.ceilingPct}% ceiling.`,
      `The planning peak of a forecast is known to about ${b.errorPts.toFixed(1)} points (one standard deviation: ${PEAK_NOISE_PCT_AT_100_DAYS}% of the AI’s own peak at 100 days and P95, less with more days${
        Math.abs(percentileNoiseFactor(scenario.policy.percentile) - 1) < 0.05 ? '' : `; at P${p} the error is ${percentileNoiseFactor(scenario.policy.percentile).toFixed(1)} times the one at P95`
      }; the existing load adds none of it, since it is the same on every simulated day; the figure of Forecast precision in Fine-tune). Two forecasts of the same plan differ by about 1.4 times that.`,
      `Within twice that (${b.withinPts.toFixed(1)} points) of the ceiling, another forecast has more than 1 time in 13 a peak over it, and then the smallest size within policy is the next one up.`,
      b.saferSku === null
        ? `There is no larger capacity to name than ${b.sku}.`
        : `${b.saferSku}, the next size up, is the safer choice${b.saferPeakPct === null ? '' : ` (P${p} peak ${formatPct(b.saferPeakPct, 1)})`}.`,
    ].join('\n'),
    note: 'This is the noise of the simulation, not a measure of how wrong your inputs can be: What moves the peak shows those, and they are larger.',
  };
}

/** The sentence that says what the peak with AI reaches on the current size. */
export function explainPeakSentence(input: { scenario: Scenario; current: SkuMetrics; runs: number }): Explanation {
  const { scenario, current, runs } = input;
  const p = pctile(scenario);
  return {
    kind: 'calculated',
    what: `P${p} peak with AI on ${current.sku}`,
    source: `The forecast, over ${formatInt(runs)} simulated days, and the existing load read from the capacity.`,
    how: [
      `P${p} peak with AI, ${formatPct(current.planningPeakPct)}: across the simulated days, the ${p}th percentile of each day’s highest 30-second utilization of ${current.sku}, the existing load plus the AI.`,
      current.baselinePeakPct > 0 ? `Today, ${formatPct(current.baselinePeakPct)}: the highest point of the existing load alone.` : null,
      `Ceiling, ${scenario.policy.ceilingPct}%: your policy (Fine-tune).`,
      marginSentence(scenario.policy.aiMarginPct) || null,
    ]
      .filter((line): line is string => line !== null)
      .join('\n'),
  };
}

/** The CU left under the ceiling at the busiest hour. */
export function explainFreeToday(input: { cus: number; ceilingPct: number; baselinePeakPct: number; sku: string }): Explanation {
  const free = (input.cus * (input.ceilingPct - input.baselinePeakPct)) / 100;
  return {
    kind: 'calculated',
    what: free >= 0 ? 'CU free today' : 'CU over the ceiling today',
    source: `The capacity’s own load from {source}, your ${input.ceilingPct}% ceiling and the size of ${input.sku}.`,
    how: `${formatInt(input.cus)} CU × (${input.ceilingPct}% ceiling − ${formatPct(input.baselinePeakPct, 1)} existing peak) ÷ 100 = ${formatCu(free)} CU.`,
  };
}

/** The bar: existing peak, what AI raises it by, the ceiling and 100%. */
export function explainMeter(input: { scenario: Scenario; sku: string; baselinePeakPct: number; planningPeakPct: number }): Explanation {
  const { scenario, sku, baselinePeakPct, planningPeakPct } = input;
  const rise = Math.max(0, planningPeakPct - baselinePeakPct);
  return {
    kind: 'calculated',
    what: `${sku} at the P${pctile(scenario)} peak`,
    source: 'The forecast and the existing load read from the capacity.',
    how: [
      `Existing peak, ${formatPct(baselinePeakPct)}: the highest point of the existing load as a share of ${sku}.`,
      `AI raises it by ${formatInt(rise)} points: the P${pctile(scenario)} peak with AI (${formatPct(planningPeakPct)}) minus the existing peak.`,
      `${scenario.policy.ceilingPct}% ceiling: your policy. 100%: all of ${sku}.`,
    ].join('\n'),
    note: 'Past 100% the capacity borrows from the future (smoothing). Fabric starts to delay interactive requests when the capacity of the next 10 minutes is used up, which the background use already scheduled into those minutes can bring on before 10 minutes are borrowed.',
  };
}

/** Added average load: the AI's CU-seconds a day, as an average load. */
export function explainAddedAverage(input: { added: AddedLoad; cus: number; sku: string; questionsPlanned: number; aiMarginPct?: number }): Explanation {
  const { added, cus, sku } = input;
  return {
    kind: 'calculated',
    what: 'Added average load',
    source: 'The forecast: the mean of the simulated days, from your estimates of people and questions and the cost of a query (and of the data agent, when counted).',
    how: `(${formatInt(added.interactiveCuSecondsPerDay)} CU-s of DAX + ${formatInt(added.backgroundCuSecondsPerDay)} CU-s of data agent a day) ÷ ${formatInt(DAY_SECONDS)} seconds = ${formatCu(added.averageCu)} CU, ${formatPct((added.averageCu / cus) * 100, 1)} of ${sku}. For ${formatInt(input.questionsPlanned)} questions a day.`,
    note: [marginSentence(input.aiMarginPct), 'The simulated days vary a little around the planned number of questions, so the mean differs a little from the plan.'].filter(Boolean).join(' '),
  };
}

/** Added peak: the AI's busiest moment of a day. */
export function explainAddedPeak(input: { scenario: Scenario; added: AddedLoad; cus: number; sku: string }): Explanation {
  const { added, cus, sku, scenario } = input;
  return {
    kind: 'calculated',
    what: `Added peak (P${pctile(scenario)})`,
    source: 'The forecast over the simulated days.',
    how: `The ${pctile(scenario)}th percentile, across the simulated days, of the AI’s highest 30-second load of a day (DAX smoothed over 5 minutes plus the data agent’s load spread over 24 hours) = ${formatCu(added.peakCu)} CU, ${formatPct((added.peakCu / cus) * 100)} of ${sku}.`,
    note: [marginSentence(scenario.policy.aiMarginPct), 'The AI alone. The peak with the existing load is in the table below.'].filter(Boolean).join(' '),
  };
}

/** The split of the added load between the DAX queries and the data agent. */
export function explainAgentShare(input: { added: AddedLoad; splitNote: string | null }): Explanation {
  const { added } = input;
  const total = added.interactiveCuSecondsPerDay + added.backgroundCuSecondsPerDay;
  return {
    kind: 'calculated',
    what: 'Split of the added load',
    source: 'The forecast: the CU-seconds of a day from DAX queries (interactive) and from the data agent’s tokens (background).',
    how: `Data agent: ${formatInt(added.backgroundCuSecondsPerDay)} ÷ ${formatInt(total)} CU-s = ${formatPct(total > 0 ? (added.backgroundCuSecondsPerDay / total) * 100 : 0, 1)}. DAX: ${formatInt(added.interactiveCuSecondsPerDay)} ÷ ${formatInt(total)} = ${formatPct(total > 0 ? (added.interactiveCuSecondsPerDay / total) * 100 : 0, 1)}.`,
    note: input.splitNote ?? 'The data agent’s load is smoothed over 24 hours, so it adds a steady load, not a peak.',
  };
}

/** The throttling risk of the current size. */
export function explainThrottlingRisk(input: { sku: string; pDelay: number; runs: number }): Explanation {
  return {
    kind: 'calculated',
    what: `Throttling risk on ${input.sku}`,
    source: `The forecast, over ${formatInt(input.runs)} simulated days, and Microsoft’s throttling rule.`,
    how: `${formatPct(input.pDelay * 100, 1)} of the simulated days had at least one moment in which the capacity of the next ${THROTTLE_MINUTES.interactiveDelay} minutes was already used up, by the carry-forward and by what smoothing had already scheduled into those minutes: the point at which Fabric starts to delay interactive requests. They are rejected when the next ${THROTTLE_MINUTES.interactiveRejection} minutes are used up.`,
    note: 'Microsoft Learn: Understand capacity throttling and smoothing. How the planner counts what smoothing has scheduled is its own reading of that rule, fitted on the throttling levels that FUAM records for two capacities (see the interactive tail): an estimate.',
  };
}

const VERDICT_RULE: Record<Verdict, string> = {
  ok: 'Within policy: the planning peak is at or under the ceiling and at most 1% of simulated days are delayed.',
  tight: 'Tight: not within policy, but at most 5% of simulated days are delayed.',
  insufficient: 'Throttling likely: more than 5% of simulated days are delayed.',
};

/* ----------------------------------------------------------------------------------------- *
 * The table of capacity options
 * ----------------------------------------------------------------------------------------- */

export type SkuColumn = 'cu' | 'existing' | 'peak' | 'days' | 'verdict';

/** What a column of the table is, for its header. */
export function explainSkuColumn(column: SkuColumn, scenario: Scenario): Explanation {
  const p = pctile(scenario);
  switch (column) {
    case 'cu':
      return {
        kind: 'published',
        what: 'CU of a capacity size',
        source: 'Microsoft: an F SKU has as many capacity units (CU) as its number.',
        how: 'Each CU supplies 1 CU-second of compute every second, so F64 gives 64 CU-s a second, 1,920 in a 30-second timepoint.',
      };
    case 'existing':
      return {
        kind: 'calculated',
        what: 'Existing peak',
        source: 'The existing load read from the capacity (step 2) and your growth assumption (Fine-tune).',
        how: 'The highest point of the existing load, in CU-seconds per 30 seconds, divided by what this size holds in 30 seconds. A smaller size has a bigger share of the same load.',
      };
    case 'peak':
      return {
        kind: 'calculated',
        what: `P${p} peak with AI`,
        source: 'The forecast: the simulated days of AI questions added to the existing load.',
        how: `For each simulated day, the highest 30-second utilization of this size (existing load + DAX smoothed over 5 minutes + data agent over 24 hours). The ${p}th percentile across the days is shown against your ${scenario.policy.ceilingPct}% ceiling (the mark on the bar) and 100%.`,
      };
    case 'days':
      return {
        kind: 'calculated',
        what: 'Days throttled',
        source: 'The forecast over the simulated days and Microsoft’s throttling rule.',
        how: `The share of simulated days with at least one moment in which the capacity of the next ${THROTTLE_MINUTES.interactiveDelay} minutes was already used up (the carry-forward plus what smoothing had scheduled), when Fabric starts to delay interactive requests.`,
      };
    case 'verdict':
      return {
        kind: 'calculated',
        what: 'Verdict',
        source: 'Your policy (Fine-tune) applied to the forecast.',
        how: `${VERDICT_RULE.ok}\n${VERDICT_RULE.tight}\n${VERDICT_RULE.insufficient}`,
      };
  }
}

/** One cell of the table: the figure of this size, with its own numbers. */
export function explainSkuCell(column: SkuColumn, m: SkuMetrics, scenario: Scenario): Explanation {
  const head = explainSkuColumn(column, scenario);
  const ceiling = scenario.policy.ceilingPct;
  switch (column) {
    case 'cu':
      return { ...head, what: `${m.sku}: ${formatInt(m.cus)} CU`, how: `${formatInt(m.cus)} CU × ${TIMEPOINT_SECONDS} seconds = ${formatInt(m.cus * TIMEPOINT_SECONDS)} CU-s in a timepoint, ${formatInt(m.cus * DAY_SECONDS)} CU-s a day.` };
    case 'existing':
      return { ...head, what: `Existing peak on ${m.sku}`, how: `${formatPct(m.baselinePeakPct, 1)}: the highest point of the existing load ÷ (${formatInt(m.cus)} CU × ${TIMEPOINT_SECONDS} s).` };
    case 'peak':
      return {
        ...head,
        what: `P${pctile(scenario)} peak with AI on ${m.sku}`,
        how: `${formatPct(m.planningPeakPct, 1)}: the ${pctile(scenario)}th percentile of the simulated days’ highest utilization of ${m.sku}. Half of the days peak at or under ${formatPct(m.medianPeakPct, 1)}; your ceiling is ${ceiling}%.`,
      };
    case 'days':
      return {
        ...head,
        what: `Days throttled on ${m.sku}`,
        how: `${formatPct(m.pDelay * 100, 1)} of the simulated days had a moment in which the next ${THROTTLE_MINUTES.interactiveDelay} minutes of capacity were already used up${m.minutesDelayed ? `; on an average simulated day, requests were delayed for about ${formatInt(Math.round(m.minutesDelayed))} minutes` : ''}${m.pRejection > 0 ? `. ${formatPct(m.pRejection * 100, 1)} had one in which the next ${THROTTLE_MINUTES.interactiveRejection} minutes were used up, and requests were rejected` : ''}.`,
      };
    case 'verdict':
      return { ...head, what: `Verdict for ${m.sku}`, how: VERDICT_RULE[m.verdict] };
  }
}

/** The sentence under the table: how many people the capacity absorbs. */
export function explainHeadroom(input: { scenario: Scenario; focusSku: string; headroomScale: number; headroomUsers: number; plannedUsers: number }): Explanation {
  const { scenario, focusSku, headroomScale, headroomUsers, plannedUsers } = input;
  return {
    kind: 'calculated',
    what: `Headroom of ${focusSku}`,
    source: 'The forecast, run again with more and fewer people than planned.',
    how: `The largest multiple of the planned adoption at which ${focusSku} stays within policy (the P${pctile(scenario)} peak at or under ${scenario.policy.ceilingPct}%), found by trying multiples from 0 to 64: ${headroomScale.toFixed(2)} × ${formatInt(plannedUsers)} planned people = ${formatInt(headroomUsers)}.`,
    note: scenario.policy.aiMarginPct > 0 ? `The cost of each question includes your ${formatPct(scenario.policy.aiMarginPct)} margin, so this is the number of people the capacity absorbs if a question costs that much more than estimated.` : undefined,
  };
}

/* ----------------------------------------------------------------------------------------- *
 * The charts
 * ----------------------------------------------------------------------------------------- */

export function explainDayChart(scenario: Scenario, sku: string, withAgent: boolean): Explanation {
  const p = pctile(scenario);
  return {
    kind: 'calculated',
    what: `A day on ${sku}`,
    source: ['The forecast over the simulated days, drawn in 5-minute buckets, as a share of the size shown.', marginSentence(scenario.policy.aiMarginPct)].filter(Boolean).join(' '),
    how: [
      'Existing load: the hourly values read from the capacity.',
      'DAX queries: the median, across the simulated days, of the interactive load (smoothed over 5 minutes) in each bucket.',
      withAgent ? 'Data agent: the median of its background load, spread evenly over the 24 hours.' : null,
      `Planning day: in each bucket, the ${p}th percentile, across the days, of the highest total of the ${withAgent ? 'three' : 'two'}.`,
    ]
      .filter((line) => line !== null)
      .join('\n'),
    note: withAgent ? undefined : 'The data agent’s own cost is not counted in this plan, so it has no band here.',
  };
}

export function explainMonthChart(view: MonthView): Explanation {
  return {
    kind: 'calculated',
    what: `A month on ${view.sku}`,
    source: 'The same simulated days as the day chart.',
    how: `${MONTH_DAYS} bars, one per day, busiest first: the days sit at evenly spaced places of the distribution of the simulated days’ peaks. Days over the ceiling = ${MONTH_DAYS} × the share of simulated days above it (${view.overCeilingDays.toFixed(1)}); delayed = ${MONTH_DAYS} × the share delayed (${view.delayedDays.toFixed(1)}); rejected = ${MONTH_DAYS} × the share rejected (${view.rejectedDays.toFixed(1)}).`,
    note: 'The forecast does not know weekdays, so the bars are ranked, not dated.',
  };
}

/** The lines drawn across the charts, named in the key under them. */
export function explainChartLine(line: 'capacity' | 'ceiling' | 'existing' | 'planning', input: { sku: string; pct?: number }): Explanation {
  switch (line) {
    case 'capacity':
      return {
        kind: 'published',
        what: `100% of ${input.sku}`,
        source: `Microsoft Learn: Understand capacity throttling and smoothing. ${input.sku} supplies this much compute every second.`,
        how: `Past 100% the capacity borrows from the future (smoothing); Fabric starts to delay interactive requests when the capacity of the next ${THROTTLE_MINUTES.interactiveDelay} minutes is used up.`,
      };
    case 'ceiling':
      return {
        kind: 'assumed',
        what: 'Planning ceiling',
        source: 'Your policy (Fine-tune): the share of the capacity the planning peak may use, 80% unless you changed it. It is not a Microsoft limit.',
        how: `The line is drawn at ${input.pct === undefined ? 'your ceiling' : `${formatPct(input.pct)}`} of ${input.sku}. A day above it is above policy.`,
      };
    case 'existing':
      return {
        kind: 'calculated',
        what: 'Existing load alone',
        source: 'The existing load of the capacity you read in step 2, for the days you chose there, with the growth you set (Fine-tune).',
        how: `The highest point of that load as a share of ${input.sku}${input.pct === undefined ? '' : `, ${formatPct(input.pct, 1)}`}: the same on every day of the month, because the forecast adds the AI to one existing day.`,
      };
    case 'planning':
      return {
        kind: 'calculated',
        what: 'Planning day',
        source: 'The forecast over the simulated days.',
        how: 'In each 5-minute bucket, the percentile of the simulated days you plan with (Fine-tune) of the highest total of the existing load, the DAX queries and the data agent.',
      };
  }
}

export function explainSensitivity(input: { sku: string; swingPct: number; includesAgent: boolean }): Explanation {
  return {
    kind: 'calculated',
    what: 'What moves the peak',
    source: 'The forecast, recomputed for each input.',
    how: `For each input (question volume, DAX cost per question, existing load${input.includesAgent ? ', data agent cost' : ''}) the planning peak on ${input.sku} is recomputed with the input ${input.swingPct}% lower and ${input.swingPct}% higher. The bar spans the change in percentage points of capacity.`,
    note: 'The longest bars are the inputs worth measuring first.',
  };
}

/* ----------------------------------------------------------------------------------------- *
 * How much to trust this
 * ----------------------------------------------------------------------------------------- */

const LEVEL_TEXT: Record<ConfidenceLevel, string> = { high: 'high', medium: 'medium', low: 'low' };
const FACTOR_TEXT: Record<FactorState, string> = { good: 'strong', fair: 'fair', weak: 'weak' };

export function explainRaiseScore(): Explanation {
  return {
    kind: 'calculated',
    what: 'Points a step would add',
    source: 'The forecast, scored again with that better evidence in place of what it rests on now.',
    how: 'Each step is tried one at a time: the evidence behind the forecast is replaced by what the step would give (a measured cost, a fresher load, a counted data agent), and the score is worked out again from the same plan. The points are the difference.',
    note: 'Only steps worth at least two points are listed, and at most three. A step that needs a measurement (your own questions, test queries, a pilot) gives its points only if the measurement is as good as the one assumed.',
  };
}

export function explainConfidence(confidence: Confidence | undefined, planLevel: string, scored?: ConfidenceScore | null): Explanation {
  const margin = scored && scored.aiMarginPct > 0 ? ` (the capacity was sized for the estimate plus your ${scored.aiMarginPct}% margin, which is part of that room)` : '';
  const header = scored
    ? `Score ${scored.score} of 100, rated ${LEVEL_TEXT[scored.level]}: the evidence behind the forecast is worth ${scored.evidence} of 100${
        scored.marginScale === null
          ? '.'
          : `, taken to ${Math.round(scored.marginFactor * 100)}% of that because the recommended capacity absorbs ${scored.marginScale >= 64 ? 'more than 64' : scored.marginScale.toFixed(2)} times the estimated AI load${margin} before it stops fitting.`
      }`
    : confidence
      ? `Rated ${LEVEL_TEXT[confidence.level]} from what the forecast rests on:`
      : planLevel;
  return {
    kind: 'calculated',
    what: 'Confidence',
    source: 'How far the forecast can be trusted, from what it rests on: the existing load, the cost of a DAX query and the data agent’s cost. Your estimates of people and questions never raise it.',
    how: confidence ? `${header}\n${confidence.factors.map((factor) => `${factor.label}: ${FACTOR_TEXT[factor.state]} (${factor.score} of 100)`).join('\n')}` : planLevel,
    note: `The evidence weighs the existing load 30%, the DAX cost 45%, the data agent’s cost 15% and your estimates of users and questions 10% (always fair). The margin takes up to 35% off when the recommended capacity has no room to spare for an estimate that is too low; a margin on the AI’s CU-seconds (step 4) gives it that room. It makes the sizing safer and does not make the estimate more accurate, so it never lifts the score past what the evidence allows. High needs every factor strong; it is at most medium while the data agent’s cost is not counted. A judgement from the evidence, not a statistical guarantee.`,
  };
}

export function explainSimulatedDays(runs: number, requested: number): Explanation {
  return {
    kind: 'calculated',
    what: 'Simulated days',
    source: 'The forecast engine, in your browser.',
    how: `${formatInt(runs)} independent days of AI questions were simulated${runs < requested ? ` (${formatInt(requested)} were asked for; a large scenario simulates fewer to stay responsive)` : ''}. The planning peak is the percentile of their daily peaks.`,
    note: 'Forecast precision (Fine-tune) sets the number of days.',
  };
}

export const explainSmoothing = (): Explanation => ({
  kind: 'published',
  what: 'Smoothing',
  source: 'Microsoft Learn: Understand capacity throttling and smoothing.',
  how: 'An interactive operation, such as a DAX query, is spread over at least 5 minutes (up to 64 for a very large one). A background operation, such as a data agent’s tokens, is spread over 24 hours.',
  note: 'The planner smooths DAX queries over 5 minutes, the cautious choice for peaks, and the data agent’s tokens over 24 hours.',
});

export const explainThrottleStages = (): Explanation => ({
  kind: 'published',
  what: 'Throttling',
  source: 'Microsoft Learn: Understand capacity throttling and smoothing.',
  how: `Usage above 100% of the capacity is consumed from the future. Fabric delays new interactive requests when the capacity of the next ${THROTTLE_MINUTES.interactiveDelay} minutes is used up, rejects them when the next ${THROTTLE_MINUTES.interactiveRejection} minutes are, and rejects every request when the next 24 hours are. What smoothing has already scheduled counts as used.`,
  note: `A background operation is spread over 24 hours, so its use in a timepoint repeats in each of the next ones: the planner counts the background use of the current timepoint for the whole window (the next 10 minutes, the next 60). An interactive one is spread over at least 5 minutes, and the planner counts ${INTERACTIVE_TAIL_TIMEPOINTS} timepoints of its use as still to come (see the interactive tail). That is its own reading of the rule, fitted on the delay and rejection levels FUAM records for two capacities: an estimate, not a guarantee.`,
});

/**
 * The tail of the interactive smoothing: how much of the interactive use is still to be spread into the next 10 and 60
 * minutes. Microsoft Learn gives the five minutes, not where the first slice of an operation falls, so the figure is the
 * planner's reading, fitted on FUAM's own throttling columns, and the fit is said here.
 */
export const explainInteractiveTail = (): Explanation => ({
  kind: 'assumed',
  what: 'Interactive tail',
  source:
    'Microsoft Learn: Understand capacity throttling and smoothing says Fabric smooths interactive operations over a minimum of five minutes, and that throttling looks at the next 10 and the next 60 minutes. How much of an operation is still to come in those windows is the planner’s own reading, fitted on FUAM’s throttling columns.',
  how: `Five minutes are ${INTERACTIVE_SMOOTHING_TIMEPOINTS} timepoints of 30 seconds. For a steady interactive load, each timepoint’s use smoothed over those ${INTERACTIVE_SMOOTHING_TIMEPOINTS}: (${INTERACTIVE_SMOOTHING_TIMEPOINTS} + 1) ÷ 2 = ${(INTERACTIVE_SMOOTHING_TIMEPOINTS + 1) / 2} timepoints of use are still to be spread into the next 10 and 60 minutes when the first tenth of an operation lands in the next timepoint, and (${INTERACTIVE_SMOOTHING_TIMEPOINTS} − 1) ÷ 2 = ${(INTERACTIVE_SMOOTHING_TIMEPOINTS - 1) / 2} when it lands in its own. The planner counts ${INTERACTIVE_TAIL_TIMEPOINTS} timepoints: ${INTERACTIVE_TAIL_TIMEPOINTS} ÷ ${DELAY_WINDOW_TIMEPOINTS} = ${(INTERACTIVE_TAIL_TIMEPOINTS / DELAY_WINDOW_TIMEPOINTS).toFixed(3)} of an interactive timepoint’s use in the 10-minute level and ${INTERACTIVE_TAIL_TIMEPOINTS} ÷ ${REJECTION_WINDOW_TIMEPOINTS} = ${(INTERACTIVE_TAIL_TIMEPOINTS / REJECTION_WINDOW_TIMEPOINTS).toFixed(4)} in the 60-minute level, and the whole of a background timepoint’s use in both.`,
  note: `Microsoft Learn gives the five minutes but does not say whether the first tenth of an operation lands in its own timepoint or in the next one. FUAM’s own columns do: for each 30-second reading it records InteractiveDelayPercentage (the 10-minute level) and InteractiveRejectionPercentage (the 60-minute level), beside BackgroundPercentage and InteractivePercentage. On the readings of two capacities of different size (an F32 and an F64, 39,287 readings), taken at least 3 hours after the capacity last went over 100% so that no carry-forward is left, and with the readings above 500% left out, the 10-minute level follows 1.00 × background + 0.276 × interactive and the 60-minute level 1.00 × background + 0.046 × interactive (R² 0.99 or more on each of the three windows): a tail of ${INTERACTIVE_TAIL_TIMEPOINTS} timepoints (5.52 fitted). The other candidate, ${(INTERACTIVE_SMOOTHING_TIMEPOINTS - 1) / 2} (0.225 and 0.0375), fits worse. With carry-forward left, the same fit cannot tell the tail from the debt (R² 0.45 to 0.80), which is why only calm readings were used. It is the planner’s fitted reading of Fabric’s rule, not a figure from Microsoft, and it matters only when the next 10 minutes are almost used up.`,
});

/** The greyed-out forecast shown while the plan does not yet rest on the admin's own data. */
export const explainPreview = (): Explanation => ({
  kind: 'assumed',
  what: 'The greyed-out forecast',
  source: 'A placeholder: the forecast engine ran on the planner’s starting values and whatever you have entered so far, not on your own data.',
  how: 'It stays greyed out, and cannot be used, until the load, the usage and the cost of a query rest on your own data. The forecast is then worked out again from your numbers.',
  note: 'Do not rely on these figures or copy them.',
});
