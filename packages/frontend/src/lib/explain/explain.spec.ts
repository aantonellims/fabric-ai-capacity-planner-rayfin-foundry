import { afterEach, describe, expect, it, vi } from 'vitest';

import { calibrationFor, scopeHistory } from '@/lib/flow/history';
import { getSku } from '@/lib/planner/constants';
import { defaultScenario } from '@/lib/planner/scenario';
import type { SkuMetrics } from '@/lib/planner/types';
import { SALES, historyFromFuamRows, historyOf, historyWithBurst, historyWithHeavy } from '@/test/fake-flow';

import {
  explainAge,
  explainCoverage,
  explainDays,
  explainDaysToRead,
  explainExistingLoad,
  explainHourlyAverage,
  explainHourlyBusyDay,
  explainSku,
  explainSpikes,
  explainThrottled,
} from './capacity';
import {
  MEASURE_ADVICE,
  TOKEN_BASIS_WARNING,
  atMeteringFloor,
  basisLine,
  basisName,
  explainAgentBasis,
  explainAgentCost,
  explainAgentToken,
  explainBases,
  explainBurst,
  explainByHandQueryCost,
  explainCounting,
  explainCostDays,
  explainDaysBehind,
  explainEventsDelay,
  explainHeavy,
  explainHistoryWindow,
  explainMetricsDelay,
  explainOutcomes,
  explainProbeAverage,
  explainQueriesPerQuestion,
  explainQueryCost,
  explainQuestionDax,
  explainRls,
  explainRlsApplies,
  explainRlsInHistory,
  explainWithoutUser,
  explainXmla,
  historyLine,
  overDays,
  p95Missing,
  seenIn,
  tokensArithmetic,
  utcMatch,
} from './cost';
import { explainConfidence, explainDayChart, explainSkuCell, explainSkuColumn, explainSmoothing, explainThrottleStages, explainThrottlingRisk } from './forecast';
import { explainDataSource, explainModelCount } from './models';
import { explainPolicyField, explainQuestionsPerDay, explainUsageField } from './usage';
import { KIND_LABEL, type Explanation } from './types';

const sales = (history = historyOf(205, 899_830)) => calibrationFor(history, SALES.id);

const metrics: SkuMetrics = {
  sku: 'F16',
  cus: 16,
  peaksPct: [40, 50, 60],
  planningPeakPct: 58.4,
  medianPeakPct: 50,
  avgUtilPct: 30,
  baselineAvgPct: 25,
  baselinePeakPct: 44,
  pDelay: 0.02,
  pRejection: 0,
  maxDebtMinutesP95: 3,
  minutesOverCapacity: 5,
  verdict: 'tight',
};

/** Every explanation says what it is, what kind it is and where it comes from: that is what “mandatory” means. */
const complete = (tip: Explanation) => {
  expect(tip.what.trim()).not.toBe('');
  expect(tip.source.trim()).not.toBe('');
  expect(Object.keys(KIND_LABEL)).toContain(tip.kind);
};

/** A reading of 14 days on an admin's clock one hour ahead of UTC, with days to pick within it. */
const readingScope = { from: '2026-11-03T16:00:00.000Z', to: '2026-11-17T16:00:00.000Z', days: 14, offsetHours: 1, picked: true };

describe('the explanations of the capacity', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('says what the load of the capacity is for, and how several days and one day enter the forecast', () => {
    const tip = explainExistingLoad('capacity-metrics');
    complete(tip);
    expect(tip.how).toContain('adds the AI’s load to it hour by hour');
    expect(tip.how).toContain('the same on every simulated day');
    expect(tip.note).toContain('(Busy day, the one to size on)');
    expect(tip.note).toContain('or their average (Typical day, the expected case)');
    expect(tip.note).toContain('One day: that day as it was');
    expect(tip.note).toContain('read-only DAX under your sign-in');
    // The Capacity Metrics model is only read when the admin chooses it, and the words say Microsoft does not support that.
    expect(tip.note).toContain('only for the reports of the app itself, so this read is unsupported and can break on an app update');
  });

  it('says of FUAM, the default, that it is only as recent as its last refresh, and nothing of an unsupported read', () => {
    const tip = explainExistingLoad();
    complete(tip);
    expect(tip.source).toContain('FUAM');
    expect(tip.note).toContain('FUAM is only as recent as its last refresh');
    expect(tip.note).not.toContain('unsupported');
    expect(explainExistingLoad('fuam')).toEqual(tip);
  });

  it('names the source it was read from, in the words an explanation uses for it', () => {
    expect(explainHourlyAverage(14, 'F8').source).toContain('{Source}');
    expect(explainDaysToRead(14, 'fuam').source).toContain('as far back as it has been refreshed');
    expect(explainDaysToRead(14, 'capacity-metrics').source).toContain('about two weeks');
  });

  it('says what a size gives: its CU, and what a CU supplies', () => {
    const tip = explainSku(getSku('F8'), 'fabric');
    complete(tip);
    expect(tip.kind).toBe('measured');
    expect(tip.how).toContain('8 capacity units (CU)');
    expect(tip.how).toContain('691,200 CU-s a day');
    expect(explainSku(getSku('F8'), 'picked').kind).toBe('input');
  });

  it('says how the hourly bars and the busy-day line are made from the readings', () => {
    expect(explainHourlyAverage(14, 'F8').how).toContain('the mean of its 120 readings');
    expect(explainHourlyBusyDay(14, 'F8').how).toContain('95th percentile');
    expect(explainHourlyBusyDay(14, 'F8').note).toContain('close to the busiest day');
    expect(explainHourlyBusyDay(28, 'F8').note).toBeUndefined();
  });

  it('says that one day is taken as it was, not averaged, and which day it is', () => {
    const tip = explainHourlyAverage(1, 'F8', { label: 'Thu 12 Nov', windowDays: 14 });
    complete(tip);
    expect(tip.what).toBe('Utilization by hour');
    expect(tip.source).toContain('on Thu 12 Nov');
    expect(tip.how).toContain('Nothing is averaged across days');
  });

  it('writes the time of the newest reading the way a person does, never as an ISO string', () => {
    const quality = { newestTimepoint: '2026-11-14T12:00:00.000Z', ageHours: 26, stale: false, coveragePct: 97, outliersExcluded: 0, throttledMinutes: 0, samplingSkuCu: 8, flags: [] };
    const tip = explainAge(quality);
    complete(tip);
    expect(tip.how).toContain('Nov 14, 12:00 UTC');
    expect(tip.how).toContain('26 hours');
    expect(tip.how).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
    expect(explainAge({ ...quality, newestTimepoint: null, ageHours: null }).how).toContain('unknown');
  });

  it('says of FUAM whether it looks refreshed, that the planner cannot refresh it, and links to where it is refreshed', () => {
    vi.stubEnv('VITE_FUAM_WORKSPACE_ID', 'fab1c001-0000-4000-8000-000000000001');
    vi.stubEnv('VITE_FUAM_REFRESH_PIPELINE_ID', 'fab1c005-0000-4000-8000-000000000005');
    const quality = { newestTimepoint: '2026-11-14T12:00:00.000Z', ageHours: 2, stale: false, coveragePct: 97, outliersExcluded: 0, throttledMinutes: 0, samplingSkuCu: 8, flags: [] };

    const fresh = explainAge(quality, 'fuam');
    complete(fresh);
    expect(fresh.source).toContain('FUAM');
    expect(fresh.note).toContain('FUAM looks refreshed');
    expect(fresh.note).toContain('this planner cannot start them');
    expect(fresh.note).toContain('run Load_Capacity_Metrics_E2E');
    expect(fresh.action).toEqual({
      label: 'Refresh FUAM: open Load_Capacity_Metrics_E2E and press Run',
      href: 'https://app.fabric.microsoft.com/groups/fab1c001-0000-4000-8000-000000000001/pipelines/fab1c005-0000-4000-8000-000000000005',
    });

    expect(explainAge({ ...quality, ageHours: 30 }, 'fuam').note).toContain('FUAM was not refreshed since, or the capacity was quiet');
    expect(explainAge({ ...quality, ageHours: 77, stale: true }, 'fuam').note).toContain('FUAM has probably not been refreshed since');
    // Nothing is promised about the Capacity Metrics model's refresh, and no link goes with it.
    expect(explainAge(quality, 'capacity-metrics').action).toBeUndefined();
  });

  it('says that the hours a paused capacity did not run are left out of the averages, not counted as no use', () => {
    expect(explainHourlyAverage(14, 'F8').how).toContain('an hour it did not run is left out of the average, not counted as no use');
    expect(explainHourlyAverage(14, 'F8').how).toContain('an hour that has at least half of its readings counts as run');
    const selection = { label: '10 working days', windowDays: 14 };
    const tip = explainDays({ days: 10, selection, sku: 'F8', paused: { hours: 24, of: 240 } });
    complete(tip);
    expect(tip.how).toContain('The capacity did not run 24 hours of the 240 these days hold');
    expect(explainDays({ days: 10, selection, sku: 'F8' }).how).not.toContain('did not run');
    expect(explainDays({ days: 10, selection, sku: 'F8', paused: { hours: 0, of: 240 } }).how).not.toContain('did not run');
  });

  it('gives the minutes requests were delayed and, when there were any, rejected, and says what a rejected operation costs the history', () => {
    const quality = { newestTimepoint: '2026-11-14T12:00:00.000Z', ageHours: 2, stale: false, coveragePct: 59, outliersExcluded: 0, throttledMinutes: 781, rejectedMinutes: 667, samplingSkuCu: 8, flags: ['throttled' as const] };
    const tip = explainThrottled(quality, readingScope);
    complete(tip);
    expect(tip.how).toContain('781 minutes in these 14 days');
    expect(tip.how).toContain('667 minutes');
    expect(tip.note).toContain('never started, so they are left out of the cost of a query');
    expect(explainThrottled({ ...quality, rejectedMinutes: 0 }, readingScope).how).not.toContain('rejection');
  });

  it('says that coverage, spikes and the minutes throttled are counted over all the days read, whichever days are picked, and gives the dates', () => {
    const quality = { newestTimepoint: '2026-11-16T23:37:30.000Z', ageHours: 17, stale: false, coveragePct: 60.1, outliersExcluded: 16, throttledMinutes: 884, rejectedMinutes: 744, samplingSkuCu: 8, flags: ['throttled' as const] };
    for (const tip of [explainCoverage(quality, readingScope), explainSpikes(quality, readingScope), explainThrottled(quality, readingScope)]) {
      complete(tip);
      expect(tip.source).toContain('Counted over all 14 days read, from 3 Nov 2026, 17:00 to 17 Nov 2026, 17:00 (UTC+1), whichever days you pick below.');
    }
    expect(explainThrottled(quality, readingScope).note).toContain('a quiet day picked does not hide that the capacity was throttled on others');
    expect(explainCoverage(quality, readingScope).note).toContain('The days you pick below have their own count');

    // With no days to pick, nothing is said about picking.
    const fixed = { ...readingScope, picked: false };
    for (const tip of [explainCoverage(quality, fixed), explainSpikes(quality, fixed), explainThrottled(quality, fixed)]) {
      expect(tip.source).toContain('Counted over all 14 days read, from 3 Nov 2026, 17:00 to 17 Nov 2026, 17:00 (UTC+1).');
      expect(`${tip.source}${tip.how}${tip.note ?? ''}`).not.toContain('pick');
    }
    // Dates that do not parse are left out rather than shown as nonsense.
    expect(explainSpikes(quality, { ...fixed, from: 'a week ago', to: 'now' }).source).toContain('Counted over all 14 days read.');
  });

  it('counts the hours after the newest reading as missing in coverage, and says so only when there are some', () => {
    const quality = { newestTimepoint: '2026-11-16T23:37:30.000Z', ageHours: 17, stale: false, coveragePct: 60.1, outliersExcluded: 0, throttledMinutes: 0, samplingSkuCu: 8, flags: [] };
    // The window ends at 17 Nov, 16:00 UTC, 16 hours and 22 minutes after the newest reading.
    expect(explainCoverage(quality, readingScope).note).toContain('The last 16 hours of the window come after the newest reading, so they count as missing too');
    expect(explainCoverage(quality, readingScope).note).toContain('every hour {source} holds nothing newer');
    expect(explainCoverage({ ...quality, newestTimepoint: '2026-11-17T15:40:00.000Z' }, readingScope).note).not.toContain('after the newest reading');
    expect(explainCoverage({ ...quality, newestTimepoint: null }, readingScope).note).not.toContain('after the newest reading');
    expect(explainCoverage({ ...quality, newestTimepoint: '2026-11-18T01:00:00.000Z' }, readingScope).note).not.toContain('after the newest reading');
  });
});

describe('the explanations of the verdict', () => {
  it('says how the confidence was rated, factor by factor, and never raises it with the admin’s own estimates', () => {
    const tip = explainConfidence(
      {
        level: 'low',
        next: null,
        splitNote: null,
        evidence: 40,
        input: { load: { kind: 'manual' }, agent: { kind: 'none' }, dax: { kind: 'none' } },
        factors: [
          { key: 'load', label: 'Existing load', state: 'good', score: 80, text: 'Read from the capacity.' },
          { key: 'agent', label: 'Data agent cost per question', state: 'weak', score: 15, text: 'Not set.' },
        ],
      },
      'low'
    );
    complete(tip);
    expect(tip.how).toContain('Rated low');
    expect(tip.how).toContain('Existing load: strong (80 of 100)');
    expect(tip.how).toContain('Data agent cost per question: weak (15 of 100)');
    expect(tip.source).toContain('Your estimates of people and questions never raise it');
  });

  it('gives the score, the strength of the evidence and the margin discount when the forecast has them', () => {
    const tip = explainConfidence(
      { level: 'medium', next: null, splitNote: null, evidence: 80, input: { load: { kind: 'new' }, agent: { kind: 'excluded' }, dax: { kind: 'none' } }, factors: [] },
      'medium',
      { score: 62, level: 'medium', evidence: 80, marginFactor: 0.78, marginScale: 1.25, aiMarginPct: 0 }
    );
    expect(tip.how).toContain('Score 62 of 100, rated medium');
    expect(tip.how).toContain('worth 80 of 100');
    expect(tip.how).toContain('1.25 times the estimated AI load before it stops fitting');
    expect(tip.how).not.toContain('margin, which is part of that room');
  });

  it('says that the margin chosen is part of the room the recommended capacity has, and that it never lifts the score past the evidence', () => {
    const tip = explainConfidence(
      { level: 'medium', next: null, splitNote: null, evidence: 80, input: { load: { kind: 'new' }, agent: { kind: 'excluded' }, dax: { kind: 'none' } }, factors: [] },
      'medium',
      { score: 70, level: 'medium', evidence: 80, marginFactor: 0.9, marginScale: 1.6, aiMarginPct: 25 }
    );
    expect(tip.how).toContain('sized for the estimate plus your 25% margin');
    expect(tip.note).toContain('does not make the estimate more accurate');
  });

  it('gives both smoothing windows: DAX over 5 minutes, the data agent over 24 hours', () => {
    const tip = explainSmoothing();
    expect(tip.kind).toBe('published');
    expect(tip.note).toContain('5 minutes');
    expect(tip.note).toContain('24 hours');
  });

  it('says that throttling starts when the capacity of the next 10 minutes is used up, which smoothing already scheduled counts toward, and that the planner’s reading is an estimate', () => {
    const stages = explainThrottleStages();
    complete(stages);
    expect(stages.how).toContain('when the capacity of the next 10 minutes is used up');
    expect(stages.how).toContain('rejects them when the next 60 minutes are');
    expect(stages.how).toContain('What smoothing has already scheduled counts as used');
    expect(stages.note).toContain('its own reading of the rule');
    const risk = explainThrottlingRisk({ sku: 'F8', pDelay: 0.03, runs: 100 });
    complete(risk);
    expect(risk.how).toContain('3.0% of the simulated days had at least one moment in which the capacity of the next 10 minutes was already used up');
    expect(risk.how).not.toContain('used more than 10 minutes of future capacity');
  });

  it('gives, for a size, the share of days with a delayed moment, the minutes of an average day, and the rejected share', () => {
    const scenario = defaultScenario();
    const metrics = { sku: 'F8', cus: 8, pDelay: 0.12, pRejection: 0.04, minutesDelayed: 42.4, minutesRejecting: 10, verdict: 'insufficient' } as SkuMetrics;
    const how = explainSkuCell('days', metrics, scenario).how;
    expect(how).toContain('12.0% of the simulated days had a moment in which the next 10 minutes of capacity were already used up');
    expect(how).toContain('on an average simulated day, requests were delayed for about 42 minutes');
    expect(how).toContain('4.0% had one in which the next 60 minutes were used up, and requests were rejected');
    const calm = explainSkuCell('days', { ...metrics, pDelay: 0, pRejection: 0, minutesDelayed: 0, minutesRejecting: 0 }, scenario).how;
    expect(calm).not.toContain('on an average simulated day');
    expect(calm).not.toContain('rejected');
  });

  it('describes the day chart with the data agent’s band only when the plan counts it', () => {
    const scenario = defaultScenario();
    const counted = explainDayChart(scenario, 'F16', true);
    complete(counted);
    expect(counted.how).toContain('Data agent: the median of its background load');
    expect(counted.how).toContain('of the three');
    expect(counted.note).toBeUndefined();

    const without = explainDayChart(scenario, 'F16', false);
    complete(without);
    expect(without.how).not.toContain('Data agent');
    expect(without.how).toContain('of the two');
    expect(without.note).toContain('not counted');
  });
});

describe('the explanations of the usage', () => {
  it('works out the questions a day from the two estimates', () => {
    const tip = explainQuestionsPerDay(200, 8);
    complete(tip);
    expect(tip.kind).toBe('calculated');
    expect(tip.how).toContain('200 people × 8 questions each = 1,600 questions a day');
  });

  it('calls a setting an assumption while it is the planner’s default, and the admin’s input once it is changed', () => {
    expect(explainUsageField('thinkTimeSeconds', 45).kind).toBe('assumed');
    expect(explainUsageField('thinkTimeSeconds', 30).kind).toBe('input');
    expect(explainPolicyField('ceilingPct', 80).kind).toBe('assumed');
    expect(explainPolicyField('ceilingPct', 80).how).toContain('keeps 20% of it free');
    expect(explainPolicyField('ceilingPct', 80).note).toContain('margin on the AI’s CU-seconds covers the AI’s cost alone');
    expect(explainPolicyField('ceilingPct', 70).kind).toBe('input');
    expect(explainPolicyField('percentile', 0.95).how).toContain('1 busy day in 20');
    expect(explainPolicyField('percentile', 0.95).what).toBe('Busy day of the AI traffic');
    expect(explainPolicyField('growthPct', 10).how).toContain('multiplied by 1.10');
  });

  it('explains the margin on the AI’s CU-seconds: an assumption at the default, an input once changed, and what it does not cover', () => {
    const margin = explainPolicyField('aiMarginPct', 25);
    complete(margin);
    expect(margin.kind).toBe('assumed');
    expect(margin.source).toContain('default of 25%');
    expect(margin.how).toContain('multiplied by 1.25 (1 + 25%)');
    expect(margin.note).toContain('does not make the estimate more accurate');
    expect(explainPolicyField('aiMarginPct', 40).kind).toBe('input');
    expect(explainPolicyField('aiMarginPct', 0).how).toContain('No margin');
  });
});

describe('the explanations of the cost of a query', () => {
  it('shows the division behind the average, with the numbers of the history', () => {
    const calibration = sales();
    const tip = explainQueryCost({ kind: 'history', dax: calibration.dax, days: 14 });
    complete(tip);
    expect(tip.kind).toBe('measured');
    expect(tip.how).toBe('93.6 CU-s ÷ 156 queries = 0.6 CU-s.');
    expect(tip.source).toContain('last 14 days');
  });

  it('explains each figure the plan can be counted with, from its own numbers', () => {
    const { dax } = sales(historyWithHeavy());
    // The hours say what each query would cost at the average of its hour: an estimate, and it says so.
    const estimate = explainQueryCost({ kind: 'history', dax, days: 14, basis: 'p95' }).how;
    expect(estimate).toContain('An estimate');
    expect(estimate).toContain('at or under 1.2 CU-s');
    expect(explainQueryCost({ kind: 'history', dax: { ...dax, p95Exact: true }, days: 14, basis: 'p95' }).how).toContain('read off the costly queries the app lists one by one');
    expect(explainQueryCost({ kind: 'history', dax, days: 14, basis: 'heaviest' }).how).toContain('costliest single query');
    const bases = explainBases(dax, 14);
    expect(bases.source).toContain('Every day counts here, not only the days picked in step 2, which set the existing load.');
    expect(bases.how).not.toContain('burst');
    expect(bases.how).toContain('P95: 95 in 100 queries cost this or less (an estimate)');
    expect(bases.how).toContain('Heaviest: the costliest single query');
    expect(bases.note).toContain('expected load');
    expect(bases.note).toContain('they differ');
    expect(bases.note).not.toContain('burst');
    // P95 and Heaviest are cautious cases, not the expectation: the forecast already plans for the busiest day in 20.
    expect(bases.note).toContain('already plans for the busiest day in 20');
    expect(bases.note).toContain('not what to expect');
    // The cache: reports can reuse a result and the app cannot say which queries did, but a repeat is not free (measured).
    expect(bases.note).toContain('a repeated query is not free');
    expect(bases.note).toContain('does not say which queries came from a cache');
    expect(bases.note).not.toContain('costs next to nothing');
  });

  it('says what counts as an operation in the history: queries under one metering step are not counted, and loads are', () => {
    const { dax } = sales();
    const tip = explainCounting({ ...dax, mean: 0.6, cuSeconds: 93.6, queries: 156 }, 14);
    complete(tip);
    expect(tip.what).toBe('What counts as an operation in the history');
    expect(tip.how).toBe('93.6 CU-s ÷ 156 operations = 0.6 CU-s.');
    expect(tip.note).toContain('records only those that last at least one step');
    expect(tip.note).toContain('total CU seconds is right');
    expect(tip.note).toContain('a ceiling for what a typical query costs');
    expect(tip.note).toContain('at least 0.26 CU-s');
    expect(tip.note).toContain('“Power BI Service”');
    expect(tip.note).toContain('not the time it waits');
    // Only an average at the smallest cost recorded says that most queries are lighter than it.
    expect(tip.how).not.toContain('smallest cost recorded');
    const floor = explainCounting({ ...dax, mean: 0.27, cuSeconds: 27, queries: 100 }, 14);
    expect(floor.how).toContain('close to the smallest cost recorded for one operation (about 0.26 CU-s)');
    expect(explainCounting({ ...dax, mean: null, cuSeconds: 0, queries: 0 }, 14).how).toBe('Nothing to divide yet.');
    expect(atMeteringFloor(0.256)).toBe(true);
    expect(atMeteringFloor(0.345)).toBe(true);
    expect(atMeteringFloor(0.4)).toBe(false);
    expect(atMeteringFloor(0)).toBe(false);
    expect(atMeteringFloor(null)).toBe(false);
  });

  it('says in a line what each figure of the history is, and whether the 95th percentile is exact or above the average', () => {
    const { dax } = sales(historyWithHeavy());
    expect(basisLine('average', dax)).toMatch(/^The expected cost: .* CU-s ÷ 980 queries that ran\.$/);
    expect(basisLine('p95', dax)).toBe('About 95 in 100 queries cost this or less: an estimate, as Fabric reports each hour and not each query. Above the average: a cautious plan.');
    expect(basisLine('p95', { ...dax, p95Exact: true })).toBe('95 in 100 queries cost this or less. Above the average: a cautious plan.');
    // A few very costly queries can pull the average above the 95th percentile: it is no cautious plan then, and the line does not call it one.
    expect(basisLine('p95', { ...dax, p95: 0.1 })).toContain('Below the average, which a few costly queries pull up.');
    expect(basisLine('heaviest', dax)).toContain('The costliest query seen (Nov 14, 18:32 UTC). A worst case');
    expect(basisLine('heaviest', { ...dax, heaviest: null })).toBe('');
  });

  it('says under the cost field where the figure the plan holds comes from, whichever figure it is', () => {
    const { dax } = sales(historyWithHeavy());
    const from = 'capacity-metrics';
    expect(historyLine('average', dax, 14, from)).toMatch(/^.* CU-s ÷ 980 queries that ran on this model, from the Capacity Metrics app \(last 14 days\)\.$/);
    expect(historyLine('p95', dax, 14, from)).toBe('About 95 in 100 of the 980 queries on this model, from the Capacity Metrics app (last 14 days) cost this or less (an estimate).');
    expect(historyLine('p95', { ...dax, p95Exact: true }, 14, from)).toContain('95 in 100 of the 980 queries on this model');
    expect(historyLine('heaviest', dax, 14, from)).toBe('The costliest query seen on this model, from the Capacity Metrics app (last 14 days).');
    expect(historyLine('heaviest', { ...dax, heaviest: { cuSeconds: 4, atUtc: '2026-11-14T18:00:00.000Z', single: false } }, 14, from)).toContain('The costliest hour of this model, per query');
    // FUAM is the default source.
    expect(historyLine('average', dax, 14)).toMatch(/^.* CU-s ÷ 980 queries that ran on this model, from FUAM \(last 14 days\)\.$/);
  });

  it('says of FUAM that every Query operation that ran counts, whoever sent it, and that it keeps a total per day', () => {
    const { dax } = sales();
    const tip = explainQueryCost({ kind: 'history', dax, days: 14, source: 'fuam' });
    complete(tip);
    expect(tip.how).toBe('93.6 CU-s ÷ 156 queries = 0.6 CU-s.');
    expect(tip.source).toContain('FUAM');
    expect(tip.source).toContain('as a total for each day');
    expect(tip.source).toContain('reports, applications, people, tests and AI alike');
    expect(tip.note).toContain('Every operation of the kind that ran counts, whoever sent it');
    expect(tip.note).toContain('Reports, REST calls, people and a data agent’s DAX are Query operations');
    expect(tip.note).toContain('Excel, SSMS, DAX Studio, notebooks and other tools that use the XMLA endpoint leave XMLA Read Operation');
    // FUAM adds the days up: it cannot take the service's loads out, and a repeat is not free (measured), so the old cache claim is gone.
    expect(tip.note).toContain('nor take out the service’s load of an idle model');
    expect(tip.note).toContain('a repeated query is not free');
    expect(tip.note).not.toContain('costs next to nothing');
    // Test queries cannot be measured with FUAM, so the note does not send the admin to them.
    expect(tip.note).toContain('Your own questions measure that better');
    expect(tip.note).not.toContain('Test queries');
    expect(explainQueryCost({ kind: 'history', dax, days: 14, source: 'capacity-metrics' }).source).toContain('from its hourly table');
  });

  it('says what the queries that never started are, and that failed ones stay in', () => {
    const { dax } = sales();
    const outcomes = { requested: 838, executed: 151, failed: 0, cancelled: 0, rejected: 692, invalid: 0 };
    const tip = explainOutcomes({ ...dax, mean: 1.5005, cuSeconds: 226.576, queries: 151, outcomes }, 14);
    complete(tip);
    expect(tip.how).toContain('838 operations: 151 ran (0 failed, 0 cancelled), 692 rejected, 0 invalid.');
    expect(tip.how).toContain('227 CU-s ÷ 151 = 1.5 CU-s');
    expect(tip.note).toContain('never started');
    expect(tip.note).toContain('failed ones count when Fabric decides whether the capacity is overloaded');
    expect(explainQueryCost({ kind: 'history', dax: { ...dax, outcomes }, days: 14, source: 'fuam' }).how).toContain('The 692 operations that never started (rejected by the capacity, or invalid) are not counted.');
  });

  it('says what the XMLA reads are, and how the plan can count them', () => {
    const { dax } = sales();
    const withXmla = { ...dax, xmla: { operations: 3047, cuSeconds: 2132.24, mean: 0.6998, usersPerDay: 1 }, reads: { operations: 3198, cuSeconds: 2358.8, mean: 0.7376 } };
    const tip = explainXmla(withXmla, 14);
    complete(tip);
    expect(tip.how).toBe('2,132 CU-s ÷ 3,047 reads = 0.7 CU-s, by at most 1 user a day.');
    expect(tip.note).toContain('XMLA read as an operation of its own, interactive like Query');
    // Excel is one of the clients of the XMLA endpoint, and a read can be a metadata call: it is not always a DAX query.
    expect(tip.note).toContain('Excel (Analyze in Excel and live connections)');
    expect(tip.note).toContain('a read is not always a DAX query');
    // What an AI tool leaves depends on how it connects: measured for a data agent, documented the other way, so the tip says to check.
    expect(tip.note).toContain('a Fabric data agent’s DAX were Query operations');
    expect(tip.note).toContain('so check what yours leaves');
    expect(tip.note).toContain('“XMLA reads” or “All interactive reads”');
    expect(basisLine('xmla', withXmla)).toContain('XMLA endpoint');
    expect(basisLine('xmla', withXmla)).toContain('Excel');
    expect(basisLine('reads', withXmla)).toContain('Queries and XMLA reads together');
    expect(historyLine('xmla', withXmla, 14)).toContain('3,047 XMLA reads on this model, from FUAM');
    expect(historyLine('reads', withXmla, 14)).toContain('3,198 interactive reads on this model, from FUAM');
    const bases = explainBases(withXmla, 14);
    expect(bases.how).toContain('XMLA reads: 2,132 CU-s ÷ 3,047 reads');
    expect(bases.how).toContain('All interactive reads');
    expect(bases.note).toContain('Excel, SSMS, DAX Studio, notebooks and other XMLA clients leave XMLA Read Operation');
    // The long explanations ask for a wider box, so they take fewer lines.
    expect(bases.wide).toBe(true);
    expect(explainXmla(withXmla, 14).wide).toBe(true);
    expect(explainCounting(withXmla, 14).wide).toBe(true);
    expect(explainQueryCost({ kind: 'history', basis: 'xmla', dax: withXmla, days: 14, source: 'fuam' }).what).toBe('Cost of an XMLA read');
    expect(explainQueryCost({ kind: 'history', basis: 'reads', dax: withXmla, days: 14, source: 'fuam' }).what).toBe('Cost of an interactive read');
  });

  it('says of FUAM where the average comes from, with the days it is added up from, and that its P95 is by day', () => {
    const { dax } = sales();
    // A test model on a test capacity, 4 to 17 November 2026: 1,045 Query operations, 692 of them rejected, 358 that ran.
    const days = [
      { day: '2026-11-04', operations: 6, neverStarted: 0, cuSeconds: 9.02 },
      { day: '2026-11-12', operations: 34, neverStarted: 692, cuSeconds: 63.12 },
      { day: '2026-11-17', operations: 117, neverStarted: 0, cuSeconds: 45.55 },
    ];
    const outcomes = { requested: 1045, executed: 358, failed: 4, cancelled: 0, rejected: 692, invalid: 0 };
    const fuam = { ...dax, grain: 'day' as const, days, mean: 1.0463, cuSeconds: 374.59, queries: 358, p95: 2.264, heaviest: null, heavy: null, burst: null, outcomes };
    const bases = explainBases(fuam, 14);
    complete(bases);
    expect(bases.source).toContain('its daily table of operations');
    expect(bases.source).toContain('this model’s Query rows');
    expect(bases.source).toContain('3 days, Nov 4 to Nov 17');
    // Every day of the history is read, not only the days picked in step 2, which set the existing load.
    expect(bases.source).toContain('Every day counts here, not only the days picked in step 2, which set the existing load.');
    expect(bases.note).not.toContain('Days used');
    expect(bases.how).toContain('Average: 375 CU-s ÷ 358 queries that ran = 1.05 CU-s');
    expect(bases.how).toContain('It holds every Query operation that ran, whoever sent it, the failed ones and the service’s loads of the model after an idle spell');
    expect(bases.how).toContain('the 692 operations the capacity rejected never started and are left out');
    expect(bases.how).toContain('P95 by day: 2.26 CU-s. 95 in 100 queries ran on a day whose average was this or less');
    // The old words are gone: FUAM has no Heaviest, and P95 is not the 95th-percentile query.
    expect(bases.how).not.toContain('Heaviest');
    expect(bases.note).toContain('FUAM adds each day up (see “Day by day”, below), so it cannot take the loads out, nor tell AI-written queries from the others');
    expect(bases.note).toContain('P95 by day is a cautious case');
    expect(bases.note).not.toContain('Heaviest');
    expect(bases.note).toContain('\n\n');
    // The cache: a repeat is not free (measured).
    expect(bases.note).toContain('a repeated query is not free');
    expect(bases.note).toContain('does not say which queries came from a cache');
    // Without a P95 (too few days) it says why it is not there, and does not call the average a cautious case.
    const few = explainBases({ ...fuam, p95: null }, 14);
    expect(few.how).toContain('P95 by day is not offered: it is the 95th percentile of the days’ averages and needs at least 5 days with queries, and the history has queries on 3 days.');
    expect(few.note).not.toContain('P95');
    expect(few.note).not.toContain('cautious case');

    expect(basisName('p95', fuam)).toBe('P95 by day');
    expect(basisName('p95', dax)).toBe('P95');
    expect(basisName('reads', fuam)).toBe('All interactive reads');
    expect(basisLine('p95', fuam)).toBe('95 in 100 queries ran on a day that averaged this or less: an estimate, as FUAM keeps a total per day and not each query. Above the average: a cautious plan.');
    expect(historyLine('p95', fuam, 14)).toBe('About 95 in 100 of the 358 queries on this model, from FUAM (last 14 days) ran on a day that averaged this or less (an estimate by day).');
    const cost = explainQueryCost({ kind: 'history', dax: fuam, days: 14, basis: 'p95', source: 'fuam' });
    expect(cost.what).toBe('Cost of a query, “P95 by day”');
    expect(cost.how).toContain('Taking every query at the average of its day, 95% of the queries ran on days that averaged 2.26 CU-s or less');
    expect(cost.how).toContain('A single query can cost far more than its day’s average');
  });

  it('lists the days a FUAM figure is added up from, and says when the P95 by day has too few of them', () => {
    const { dax } = sales();
    const days = [
      { day: '2026-11-11', operations: 33, neverStarted: 0, cuSeconds: 29.81 },
      { day: '2026-11-12', operations: 34, neverStarted: 692, cuSeconds: 63.12 },
    ];
    const fuam = { ...dax, grain: 'day' as const, days, mean: 1.3857, cuSeconds: 92.93, queries: 67, p95: null };
    const tip = explainDaysBehind(fuam, 'average', 14);
    complete(tip);
    expect(tip.what).toBe('The days behind this figure');
    expect(tip.source).toContain('this model’s Query rows over the last 14 days');
    expect(tip.how).toContain('2 days with operations: 67 operations ran and 692 never started.');
    expect(tip.how).toContain('92.9 CU-s ÷ 67 that ran = 1.39 CU-s.');
    expect(tip.how).toContain('P95 by day needs at least 5 days');
    expect(tip.note).toContain('FUAM only holds the days its pipeline loaded');
    // The XMLA reads and all the reads have their own days.
    const withXmla = { ...fuam, xmla: { operations: 10, cuSeconds: 7, mean: 0.7, days: [days[0]] }, reads: { operations: 77, cuSeconds: 100, mean: 1.3, days } };
    expect(explainDaysBehind(withXmla, 'xmla', 14).how).toContain('1 day with operations: 33 operations ran');
    expect(explainDaysBehind(withXmla, 'xmla', 14).source).toContain('this model’s XMLA Read Operation rows');
    expect(explainDaysBehind(withXmla, 'reads', 14).source).toContain('this model’s Query and XMLA Read Operation rows');
  });

  it('says where the days of history come from in FUAM, and that it only holds what its last refresh loaded', () => {
    const fuam = explainHistoryWindow(14, 'fuam');
    complete(fuam);
    expect(fuam.source).toContain('totals per item, operation and day');
    expect(fuam.how).toContain('daily counts');
    expect(fuam.note).toContain('only holds what its last refresh loaded');
    expect(explainHistoryWindow(14, 'capacity-metrics').how).toContain('hourly counts');
    // Limited to the days picked, it says so, and where to read every day instead.
    expect(fuam.how).not.toContain('step 2');
    expect(explainHistoryWindow(14, 'fuam', { label: 'Thu 12 Nov', picked: 1, offsetHours: 1 }).how).toContain(
      'The cost of a query uses the day you picked in step 2 (Thu 12 Nov), not all of them: choose below to read every day instead.'
    );
  });

  describe('when the cost of a query is limited to the days picked in step 2', () => {
    // A test model on a test capacity, 11 to 16 November 2026, as FUAM keeps them: queries that ran and their CU-s by UTC day.
    const rows = [
      ['2026-11-11', 33, 29.808],
      ['2026-11-12', 34, 63.12],
      ['2026-11-13', 16, 19.04],
      ['2026-11-14', 62, 53.968],
      ['2026-11-15', 26, 45.92],
      ['2026-11-16', 24, 27.872],
    ] as const;
    const limited = (dates: string[], label: string, offsetHours = 1) => calibrationFor(scopeHistory(historyFromFuamRows(rows), { dates, label, offsetHours }), SALES.id).dax;
    const oneDay = () => limited(['2026-11-12'], 'Thu 12 Nov');
    const twoDays = () => limited(['2026-11-11', '2026-11-12'], 'Wed 11 Nov and Thu 12 Nov');
    const fiveDays = () => limited(['2026-11-11', '2026-11-12', '2026-11-13', '2026-11-14', '2026-11-15'], '5 days picked (Wed 11 Nov to Sun 15 Nov)');

    it('says which days a line is made from, for one day and for two, and how many of them had queries', () => {
      expect(historyLine('average', oneDay(), 14, 'fuam')).toBe('63.1 CU-s ÷ 34 queries that ran on this model, from FUAM, on the day you picked in step 2: Thu 12 Nov.');
      expect(historyLine('average', twoDays(), 14, 'fuam')).toBe('92.9 CU-s ÷ 67 queries that ran on this model, from FUAM, on the days you picked in step 2: Wed 11 Nov and Thu 12 Nov.');
      // A picked day with no query adds nothing, and the line says so.
      const quiet = limited(['2026-11-11', '2026-11-20'], 'Wed 11 Nov and Fri 20 Nov');
      expect(historyLine('average', quiet, 14, 'fuam')).toBe('29.8 CU-s ÷ 33 queries that ran on this model, from FUAM, on the days you picked in step 2: Wed 11 Nov and Fri 20 Nov, 1 with queries.');
      // The same figure over every day keeps the words it had.
      expect(historyLine('average', sales().dax, 14, 'fuam')).toContain('from FUAM (last 14 days)');
    });

    it('says which days the P95 by day is made from, as a sentence of its own', () => {
      expect(historyLine('p95', fiveDays(), 14, 'fuam')).toBe(
        'About 95 in 100 of the 171 queries on this model ran on a day that averaged this or less (an estimate by day), from FUAM, on the days you picked in step 2: 5 days picked (Wed 11 Nov to Sun 15 Nov).'
      );
    });

    it('says how the average is made from one day and from two, and why there is no P95 by day', () => {
      const one = explainBases(oneDay(), 14);
      complete(one);
      expect(one.source).toBe('{Source}: its daily table of operations: this model’s Query rows on the day you picked in step 2 (Thu 12 Nov); 1 day, Nov 12 with operations.');
      expect(one.how).toContain('Average: 63.1 CU-s ÷ 34 queries that ran = 1.86 CU-s');
      expect(one.how).toContain('P95 by day is not offered: it is the 95th percentile of the days’ averages and needs at least 5 days with queries, and the days you picked have queries on 1 day.');
      expect(one.how).toContain('With so few days it would be hardly more than the costliest of them.');
      expect(one.note).toContain('Days used: the day you picked in step 2 (Thu 12 Nov, with queries), so the cost of a query describes the same days as the load.');
      expect(one.note).toContain('With one day the average is that day’s CU-s ÷ its queries; with several days it is all their CU-s ÷ all their queries, so a busier day weighs more. A day without queries adds nothing.');
      expect(one.note).toContain('Only whole days can be picked, so today so far is not in them: read all days to include it.');
      expect(one.note).not.toContain('cautious case');

      const two = explainBases(twoDays(), 14);
      expect(two.source).toContain('on the days you picked in step 2 (Wed 11 Nov and Thu 12 Nov); 2 days, Nov 11 to Nov 12 with operations.');
      expect(two.how).toContain('Average: 92.9 CU-s ÷ 67 queries that ran = 1.39 CU-s');
      expect(two.how).toContain('the days you picked have queries on 2 days');
      expect(two.note).toContain('Days used: the days you picked in step 2 (Wed 11 Nov and Thu 12 Nov, all with queries)');

      // Five days with queries are enough for a P95 by day, made from those days alone.
      const five = explainBases(fiveDays(), 14);
      expect(five.how).toContain('P95 by day: ');
      expect(five.how).not.toContain('not offered');
    });

    it('says the same of the days in the tip of the cost, the days behind the figure and the notes under it', () => {
      const cost = explainQueryCost({ kind: 'history', dax: oneDay(), days: 14, basis: 'average', source: 'fuam' });
      expect(cost.source).toContain('that ran on the day you picked in step 2 (Thu 12 Nov), as a total for each day');
      expect(cost.note?.startsWith('Days used: the day you picked in step 2 (Thu 12 Nov, with queries)')).toBe(true);
      expect(explainQueryCost({ kind: 'history', dax: oneDay(), days: 14, basis: 'average', source: 'fuam', thin: true }).note).toContain('Pick more days in step 2, or read all the days, for a larger sample.');
      // Every day of the history keeps its words, and the tip says nothing of days picked.
      const every = explainQueryCost({ kind: 'history', dax: sales().dax, days: 14, basis: 'average', source: 'fuam' });
      expect(every.source).toContain('that ran over the last 14 days');
      expect(every.note).not.toContain('Days used');

      const behind = explainDaysBehind(oneDay(), 'average', 14);
      expect(behind.source).toContain('rows on the day you picked in step 2 (Thu 12 Nov).');
      expect(behind.how).toContain('P95 by day needs at least 5 days with queries');
      expect(behind.note).toContain('Only the days you picked in step 2 are listed: the other days FUAM holds are not in the figure.');
      expect(behind.note).toContain('the two share 23 of their 24 hours');

      expect(explainOutcomes(oneDay(), 14).source).toContain('for this model on the day you picked in step 2 (Thu 12 Nov): how many Query operations');
      expect(explainCounting(oneDay(), 14).source).toBe('{Source}: the Query operations of this model on the day you picked in step 2 (Thu 12 Nov) and the CU seconds they cost.');
      expect(explainXmla(oneDay(), 14).source).toContain('for this model on the day you picked in step 2 (Thu 12 Nov): its XMLA Read Operation rows.');
      const burst = { unit: 'day' as const, hours: 1, queries: 60, share: 0.6, fromUtc: '2026-11-14T00:00:00.000Z', meanInside: 0.5, meanOutside: 2, outsideQueries: 40 };
      expect(explainBurst(burst, 14, twoDays().scope).source).toBe('FUAM’s total per day for this model on the days you picked in step 2 (Wed 11 Nov and Thu 12 Nov).');
      expect(explainBurst(burst, 14).source).toBe('FUAM’s total per day for this model over the last 14 days.');
    });

    it('matches the days picked, on the admin’s clock, to FUAM’s UTC days, and says how far they share the hours', () => {
      expect(utcMatch(0)).toBe('Your clock is UTC, so a day you picked is the UTC day with the same date.');
      expect(utcMatch(1)).toBe('FUAM keeps its totals by UTC day and your clock is UTC+1, so a day you picked is matched to the UTC day with the same date: the two share 23 of their 24 hours.');
      expect(utcMatch(-8)).toContain('your clock is UTC-8');
      expect(utcMatch(-8)).toContain('the two share 16 of their 24 hours');
      expect(utcMatch(5.5)).toContain('the two share 18.5 of their 24 hours');
    });

    it('says where queries were seen, and why there is no P95 by day, in the words of the days read', () => {
      expect(seenIn(oneDay(), 14)).toBe('on the day you picked in step 2 (Thu 12 Nov)');
      expect(seenIn(twoDays(), 14)).toBe('on the days you picked in step 2 (Wed 11 Nov and Thu 12 Nov)');
      expect(seenIn(sales().dax, 14)).toBe('in the last 14 days');
      expect(overDays(oneDay(), 14)).toBe('on the day you picked in step 2 (Thu 12 Nov)');
      expect(overDays(undefined, 14)).toBe('over the last 14 days');

      expect(p95Missing(oneDay())).toContain('the days you picked have queries on 1 day');
      // Over every day, FUAM's own days are what it counts.
      expect(p95Missing({ ...sales().dax, grain: 'day', p95: null, days: [{ day: '2026-11-12', operations: 5, neverStarted: 0, cuSeconds: 3 }] })).toContain('the history has queries on 1 day');
      expect(p95Missing(fiveDays())).toBeNull();
      // Nothing to say for the Capacity Metrics app (hourly), or when there were no queries at all.
      expect(p95Missing(sales().dax)).toBeNull();
      expect(p95Missing(limited(['2026-11-20'], 'Fri 20 Nov'))).toBeNull();
    });

    it('explains the choice between the days picked and every day', () => {
      const tip = explainCostDays({ days: 14, label: '10 working days (Mon 2 Nov to Fri 13 Nov)', offsetHours: 1 });
      complete(tip);
      expect(tip.kind).toBe('input');
      expect(tip.how).toContain('The days you picked in step 2 (10 working days (Mon 2 Nov to Fri 13 Nov)): the cost is those days’ CU-s over those days’ queries');
      expect(tip.how).toContain('Or every day read: all their CU-s over all their queries.');
      expect(tip.note).toContain('read every day when the days you picked hold few queries');
      expect(tip.note).toContain('the two share 23 of their 24 hours');
      expect(tip.note).toContain('The data agent’s cost below always uses every day');
      expect(tip.wide).toBe(true);
    });
  });

  it('says what each data source is, and that the Capacity Metrics app is not supported by Microsoft', () => {
    const fuam = explainDataSource('fuam');
    complete(fuam);
    expect(fuam.kind).toBe('input');
    expect(fuam.how).toContain('every Query operation on the model that ran, whoever sent it');
    expect(fuam.how).toContain('rejected never started and are left out');
    expect(fuam.note).toContain('only as recent as its last refresh');
    expect(fuam.note).toContain('cannot measure test queries by itself');
    expect(fuam.note).toContain('connected to the Capacity Events accelerator');
    expect(fuam.note).not.toContain('unsupported');

    const metrics = explainDataSource('capacity-metrics');
    complete(metrics);
    expect(metrics.note).toContain('Not supported by Microsoft');
    expect(metrics.note).toContain('only for the reports of the app itself, so this read is unsupported and can break on an app update');
    expect(metrics.how).toContain('read back what test queries cost');

    expect(explainModelCount({ listed: 10, matching: 10, shown: 10 }).source).toContain('FUAM');
    expect(explainModelCount({ listed: 10, matching: 10, shown: 10 }, 'capacity-metrics').source).toContain('{Source}');
    // With an allow-list the count is of the models the app may read, and the tip says how many the list names.
    expect(explainModelCount({ listed: 10, matching: 10, shown: 10 }).source).not.toContain('allow-list');
    expect(explainModelCount({ listed: 2, matching: 2, shown: 2, allowed: 3 }).source).toContain('Only the ones this app may read are kept: its allow-list names 3.');
  });

  it('says when the sample is too thin to rely on', () => {
    const { dax } = sales(historyOf(205, 899_830, 12));
    expect(explainQueryCost({ kind: 'history', dax, days: 14, thin: true }).note).toContain('too few to rely on');
  });

  it('says an unmeasured cost is not measured and not guessed, and one the admin typed their own', () => {
    const none = explainQueryCost({ kind: 'none', days: 14 });
    complete(none);
    expect(none.kind).toBe('input');
    expect(none.source).toContain('the planner does not guess it');
    expect(none.how).toContain('the forecast stays a preview');
    expect(none.note).toContain('cannot be derived from CPU time');
    expect(JSON.stringify(none)).not.toMatch(/assum|about what typical models cost/i);
    expect(explainQueryCost({ kind: 'own', days: 14 }).kind).toBe('input');
    expect(explainQueryCost({ kind: 'probes', days: 14 }).source).toContain('the capacity events of the accelerator');
    expect(explainQueryCost({ kind: 'probes', days: 14 }).source).toContain('from the Capacity Metrics app');
  });

  it('says that the by-hand cost is typed, and not read from Fabric', () => {
    const tip = explainByHandQueryCost();
    complete(tip);
    expect(tip.kind).toBe('input');
    expect(tip.source).toContain('the planner does not guess it');
  });

  it('says where the cost of test queries is read from, and how long each source takes to hold it', () => {
    const costs = { averageCuSeconds: 0.5, medianCuSeconds: 0.4, p95CuSeconds: 1.2, queries: 20 };
    const fromMetrics = explainProbeAverage({ ...costs, source: 'capacity-metrics' });
    complete(fromMetrics);
    expect(fromMetrics.source).toContain('read back from the Capacity Metrics app');
    expect(fromMetrics.how).not.toContain('each with its own cost');
    expect(explainProbeAverage(costs).source).toContain('read back from the Capacity Metrics app');

    const fromEvents = explainProbeAverage({ ...costs, source: 'events' });
    complete(fromEvents);
    expect(fromEvents.source).toContain('matched one by one to the operation the capacity recorded');
    expect(fromEvents.how).toContain('The median and the 95th percentile are those of the queries themselves');
    expect(fromEvents.note).toContain('load the model');

    const delay = explainEventsDelay();
    complete(delay);
    expect(delay.what).toBe('10 to 20 seconds');
    expect(delay.source).toContain('714 DAX queries');
    expect(delay.how).toContain('reads the cost by itself');
    expect(delay.note).toContain('“Check again”');
    expect(explainMetricsDelay().what).toBe('15 to 60 minutes');
  });

  it('describes the costly queries and the queries that ran together with the shares the page shows, and says it is not Fabric’s bursting', () => {
    const { dax } = sales(historyWithHeavy());
    expect(dax.heavy).not.toBeNull();
    complete(explainHeavy(dax));
    expect(explainHeavy(dax).how).toMatch(/1 listed query ÷ 980 queries on the model = <1%/);
    expect(dax.burst).not.toBeNull();
    const together = explainBurst(dax.burst!, 14);
    complete(together);
    expect(together.how).toContain('4 hours');
    expect(together.what).toBe('Queries that ran together');
    expect(together.note).toContain('has nothing to do with Fabric’s “bursting”');
  });

  it('explains a burst read by the day from FUAM, with days where the Capacity Metrics app has hours', () => {
    const live = { unit: 'day' as const, hours: 1, queries: 721, share: 721 / 838, fromUtc: '2026-11-12T00:00:00.000Z', meanInside: 0.0875, meanOutside: 1.397, outsideQueries: 117 };
    const one = explainBurst(live, 14);
    complete(one);
    expect(one.what).toBe('Queries that ran on few days');
    expect(one.source).toBe('FUAM’s total per day for this model over the last 14 days.');
    expect(one.how).toBe('A day counts when it has at least 50 queries and 5 times those of a usual day. Here Nov 12 alone holds 721 queries, 86% of all of them, at 0.088 CU-s each; the other 117 cost 1.4 CU-s each.');
    expect(one.note).toContain('FUAM keeps a total per day, so it cannot say what ran or when in the day');
    expect(one.note).toContain('has nothing to do with Fabric’s “bursting”');
    expect(explainBurst({ ...live, hours: 2 }, 14).how).toContain('Here 2 days from Nov 12 hold 721 queries');
  });

  it('works out a question’s DAX cost, with the extra of row-level security when it applies', () => {
    expect(explainQuestionDax({ queries: 3, mean: 0.6 }).how).toBe('3 queries × 0.6 CU-s = about 1.8 CU-s.');
    expect(explainQuestionDax({ queries: 3, mean: 0.6, rlsExtraPct: 25 }).how).toBe('3 queries × 0.6 CU-s × 1.25 for row-level security = about 2.25 CU-s.');
    expect(explainQueriesPerQuestion(3).kind).toBe('assumed');
    expect(explainQueriesPerQuestion(4).kind).toBe('input');
    expect(explainRls(25).kind).toBe('assumed');
    expect(explainRls(40).kind).toBe('input');
    expect(explainRls(25).source).toContain('No figure is published');
  });

  it('says that the history adds nothing for row-level security, and what it cannot say about the roles', () => {
    const history = explainRlsInHistory('capacity-metrics');
    complete(history);
    expect(history.source).toContain('who ran it, but not under which role');
    expect(history.how).toBe('Nothing is added: the queries that report viewers ran had their roles applied, so their cost has them in it.');
    expect(history.note).toContain('not to workspace admins, members and contributors');
    expect(history.note).toContain('cannot tell which kind ran a query');
    expect(explainRlsInHistory().source).toContain('FUAM records the queries of a model as a count and a total per day');
    expect(explainRlsApplies(true).source).toContain('defines roles');
    expect(explainRlsApplies(true).source).toContain('The box starts ticked for a cost that no real user’s queries measured');
    expect(explainRlsApplies(false).source).not.toContain('starts ticked');
    expect(explainRlsApplies(null).kind).toBe('input');
    expect(explainRlsApplies(false).note).not.toContain('needs no such extra');
  });

  it('explains the operations with no user that are left out, with the numbers the note shows', () => {
    // A test model on 2026-11-15: 966 operations and 388 CU seconds, 692 of them with no user.
    const dax = { ...sales().dax, queries: 274, cuSeconds: 388, mean: 388 / 274, withoutUser: { operations: 692, cuSeconds: 0 } };
    const tip = explainWithoutUser(dax, 14);
    complete(tip);
    expect(tip.kind).toBe('measured');
    expect(tip.what).toBe('Operations with no user');
    expect(tip.source).toContain('daily item history');
    expect(tip.source).toContain('last 14 days');
    expect(tip.how).toBe('692 operations with no user, 0 CU-s in all, are not counted. The figures are over the other 274 queries and their 388 CU-s.');
    expect(tip.note).toContain('carry no user name');
    // It does not claim to know why they have no user, and says a cached answer that has a user stays in the average.
    expect(tip.note).toContain('may be answers from a cache or work the service started');
    expect(tip.note).toContain('has no cache flag');
    expect(tip.note).toContain('A cached answer that the app attributes to a user is still counted');
    expect(tip.note).toContain('part-day at the start is not deducted');
    expect(explainWithoutUser({ ...dax, withoutUser: null }, 14).how).toBe('None.');
    // The tip of the average says they are not counted, too.
    expect(explainQueryCost({ kind: 'history', dax, days: 14 }).how).toBe('388 CU-s ÷ 274 queries = 1.42 CU-s. The 692 operations with no user are not counted.');
  });
});

describe('the explanations of the data agent’s cost', () => {
  const typed = { input: 50_000, cachedPct: 50, output: 2_000 };
  const empty = { input: 0, cachedPct: 0, output: 0 };

  it('spells out the tokens at the published rates, says the token counts are the admin’s, and warns that they understate the cost', () => {
    const tip = explainAgentCost({ basis: 'tokens', cuSeconds: 3_550, tokens: typed });
    complete(tip);
    expect(tip.kind).toBe('input');
    expect(tip.source).toContain('100 CU-s per 1,000 input tokens, 10 per 1,000 cached input tokens, 400 per 1,000 output tokens');
    expect(tip.source).toContain('which you typed');
    expect(tip.how).toBe('25,000 × 100 ÷ 1,000 + 25,000 × 10 ÷ 1,000 + 2,000 × 400 ÷ 1,000 = 2,500 + 250 + 800 = about 3,550 CU-s.');
    expect(tip.note).toContain('the token counts are yours');
    expect(tip.note).toContain(TOKEN_BASIS_WARNING);
    expect(tip.note).toContain('scripts/measure-data-agent.mjs');
    expect(tip.note).toContain('docs/measuring-data-agents.md');
    expect(tokensArithmetic(typed).total).toBe(3_550);
  });

  it('does not guess the tokens: when none are given it says so, and warns instead of giving a figure to lean on', () => {
    const tip = explainAgentCost({ basis: 'tokens', cuSeconds: 0, tokens: empty });
    complete(tip);
    expect(tip.kind).toBe('input');
    expect(tip.source).toContain('Not set, and the planner does not guess it');
    expect(tip.how).toContain('the forecast stays a preview');
    expect(tip.note).toContain(TOKEN_BASIS_WARNING);
    expect(tip.note).toContain('about a tenth of the billed CU-s');
    // No figure from any capacity stands in for the tokens of a question.
    expect(tip.note).not.toMatch(/sense of scale|294 requests|3,504|tens of thousands/);
  });

  it('says the same on every token field and on the choice of basis, whatever is typed', () => {
    for (const tokens of [empty, typed]) {
      for (const field of ['input', 'cached', 'output'] as const) {
        const tip = explainAgentToken(field, tokens);
        expect(tip.note, field).toContain(TOKEN_BASIS_WARNING);
        expect(tip.note, field).toContain(MEASURE_ADVICE);
      }
    }
    const basis = explainAgentBasis({ tokensCuSeconds: 3_550, summary: sales().agent, days: 14 });
    expect(basis.how).toContain(TOKEN_BASIS_WARNING);
    expect(basis.note).toContain(MEASURE_ADVICE);
  });

  it('does not say a figure for a question’s queries that nothing supports: no “may be low”, and it says what was checked and what varies', () => {
    for (const value of [3, 5]) {
      const tip = explainQueriesPerQuestion(value);
      const text = [tip.source, tip.how, tip.note].join(' ');
      expect(text).not.toMatch(/may be low|1,251|144 requests|5 to 9/);
      expect(tip.note).toContain('scripts/measure-data-agent.mjs');
    }
    expect(explainQueriesPerQuestion(3).source).toContain('a question made one call to its tool, and that call ran a few DAX queries');
    expect(explainQueriesPerQuestion(3).source).toContain('varies from agent to agent');
  });

  it('says the capacity’s agents give the cost of a billing row, not of a question, and a typed number is the admin’s own', () => {
    const { agent } = sales();
    const unset = explainAgentCost({ basis: 'agents', cuSeconds: 0, tokens: typed, summary: agent, days: 14 });
    expect(unset.kind).toBe('input');
    expect(unset.source).toContain('not of a question');
    expect(unset.how).toContain('Type how many billing rows a question');
    const worked = explainAgentCost({ basis: 'agents', cuSeconds: 9_656, tokens: typed, summary: agent, days: 14, rowsPerQuestion: 2.2 });
    expect(worked.how).toContain('205 billing rows of 1 data agent');
    expect(worked.how).toContain('CU-s a billing row');
    expect(worked.how).toContain('2.2 billing rows');
    expect(worked.note).toContain('not the cost of a question');
    expect(worked.note).toContain('twice or half');
    expect(explainAgentCost({ basis: null, cuSeconds: 2_000, tokens: typed }).kind).toBe('input');
  });

  it('says which token count was typed, and that an empty one is not guessed', () => {
    expect(explainAgentToken('input', typed).source).toContain('You typed it.');
    expect(explainAgentToken('input', empty).source).toContain('Not set: the planner does not guess it.');
    expect(explainAgentToken('output', { ...typed, output: 4_000 }).kind).toBe('input');
    expect(explainAgentToken('cached', empty).source).toContain('none of the input counts as cached');
    expect(explainAgentToken('cached', typed).how).toContain('10 CU-s per 1,000 instead of 100');
  });
});

describe('the explanations of the table of capacity options', () => {
  it('describes every column, so the keyboard reaches what the pointer sees', () => {
    const scenario = defaultScenario();
    for (const column of ['cu', 'existing', 'peak', 'days', 'verdict'] as const) complete(explainSkuColumn(column, scenario));
  });

  it('gives a cell the numbers of its own size', () => {
    const scenario = defaultScenario();
    expect(explainSkuCell('cu', metrics, scenario).how).toContain('16 CU × 30 seconds = 480 CU-s in a timepoint');
    expect(explainSkuCell('peak', metrics, scenario).how).toContain('58.4%');
    expect(explainSkuCell('peak', metrics, scenario).how).toContain('your ceiling is 80%');
    expect(explainSkuCell('days', metrics, scenario).how).toContain('2.0% of the simulated days');
    expect(explainSkuCell('verdict', metrics, scenario).how).toContain('Tight: not within policy, but at most 5% of simulated days are delayed.');
    expect(explainSkuCell('existing', metrics, scenario).how).toContain('44.0%');
  });
});

describe('a burst of history', () => {
  it('is only explained when the history has one', () => {
    expect(sales(historyOf(205, 899_830)).dax.burst).toBeNull();
    expect(sales(historyWithBurst()).dax.burst).not.toBeNull();
  });
});
