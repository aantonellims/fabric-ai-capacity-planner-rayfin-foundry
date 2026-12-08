import { describe, expect, it } from 'vitest';

import { INTERACTIVE_SMOOTHING_TIMEPOINTS, INTERACTIVE_TAIL_TIMEPOINTS } from '@/lib/planner/constants';
import { defaultScenario } from '@/lib/planner/scenario';

import { explainBorderline, explainInteractiveTail, explainThrottleStages, explainThrottlingRisk } from './forecast';
import { KIND_LABEL, type Explanation } from './types';
import { explainPolicyField } from './usage';

const complete = (tip: Explanation) => {
  expect(tip.what.trim()).not.toBe('');
  expect(tip.source.trim()).not.toBe('');
  expect(Object.keys(KIND_LABEL)).toContain(tip.kind);
};

const edge = { sku: 'F64', planningPeakPct: 78, ceilingPct: 80, errorPts: 3.1, withinPts: 6.2, saferSku: 'F128', saferPeakPct: 39 };

describe('the explanation of a borderline recommendation', () => {
  const scenario = defaultScenario();

  it('says where the error comes from: the random days of the forecast, and how many were drawn', () => {
    const tip = explainBorderline(edge, 100, scenario);
    complete(tip);
    expect(tip.kind).toBe('calculated');
    expect(tip.source).toContain('100 random days');
    expect(tip.source).toContain('the forecast’s own error');
  });

  it('works out the distance to the ceiling, the error, twice the error, and what that means for another forecast', () => {
    const how = explainBorderline(edge, 100, scenario).how ?? '';
    expect(how).toContain('The P95 peak on F64, 78.0%, is 2.0 points under your 80% ceiling');
    expect(how).toContain('known to about 3.1 points');
    expect(how).toContain('4% of the AI’s own peak at 100 days and P95');
    expect(how).toContain('the existing load adds none of it');
    expect(how).toContain('Two forecasts of the same plan differ by about 1.4 times that');
    expect(how).toContain('Within twice that (6.2 points)');
    expect(how).toContain('1 time in 13');
    expect(how).toContain('F128, the next size up, is the safer choice (P95 peak 39.0%)');
    expect(how).not.toContain('times the one at P95');
  });

  it('says that the error is wider at a higher percentile than P95, which is where it is measured', () => {
    const p99 = { policy: { ...scenario.policy, percentile: 0.99 } };
    expect(explainBorderline({ ...edge, errorPts: 5.5 }, 100, p99).how).toContain('at P99 the error is 1.8 times the one at P95');
  });

  it('says that the inputs are more uncertain than the simulation, and does not call it a guarantee', () => {
    const note = explainBorderline(edge, 100, scenario).note ?? '';
    expect(note).toContain('What moves the peak');
    expect(note).toContain('not a measure of how wrong your inputs can be');
  });

  it('has no size to name for the largest capacity', () => {
    const how = explainBorderline({ ...edge, sku: 'F2048', saferSku: null, saferPeakPct: null }, 100, scenario).how ?? '';
    expect(how).toContain('There is no larger capacity to name than F2048');
    expect(how).not.toContain('safer choice');
  });
});

describe('the forecast precision control states the same error', () => {
  it('about 3, 2 and 1 points at 40, 100 and 300 days, one standard deviation, and says it is a share of the AI’s own peak', () => {
    for (const [runs, points] of [
      [40, 3],
      [100, 2],
      [300, 1],
    ] as const) {
      const how = explainPolicyField('runs', runs).how ?? '';
      expect(how).toContain(`${runs} simulated days`);
      expect(how).toContain(`about ±${points} point`);
      expect(how).toContain('one standard deviation');
      expect(how).toContain('4% of the AI’s own peak at 100 days and the default P95');
      expect(how).toContain('the existing load adds none of it');
      expect(how).toContain('at a higher percentile than P95 (about 1.8 times at P99)');
    }
  });
});

describe('the interactive tail', () => {
  it('is 5.5 timepoints: a load smoothed over the 10 timepoints of 5 minutes, the first tenth of an operation landing in the next timepoint, has (10 + 1) / 2 of its use still to come', () => {
    expect(INTERACTIVE_SMOOTHING_TIMEPOINTS).toBe(10);
    expect(INTERACTIVE_TAIL_TIMEPOINTS).toBe(5.5);
  });

  it('is stated with its figure, the fit it comes from, what Microsoft Learn does not say, and the reading that fitted worse', () => {
    const tip = explainInteractiveTail();
    complete(tip);
    const all = `${tip.source}\n${tip.how}\n${tip.note}`;
    expect(all).toContain('5.5 timepoints');
    expect(all).toContain('(10 + 1) ÷ 2 = 5.5');
    expect(all).toContain('(10 − 1) ÷ 2 = 4.5');
    expect(all).toContain('5.5 ÷ 20 = 0.275');
    expect(all).toContain('5.5 ÷ 120 = 0.0458');
    expect(all).toContain('minimum of five minutes');
    expect(all).toContain('does not say whether the first tenth');
    expect(all).toContain('InteractiveDelayPercentage');
    expect(all).toContain('InteractiveRejectionPercentage');
    expect(all).toContain('two capacities of different size');
    expect(all).toContain('at least 3 hours after the capacity last went over 100%');
    expect(all).toContain('R² 0.99 or more');
    expect(all).toContain('The other candidate, 4.5 (0.225 and 0.0375), fits worse');
    expect(all).toContain('cannot tell the tail from the debt (R² 0.45 to 0.80)');
    expect(all).not.toContain('keeps 4.5');
    expect(all).not.toContain('one capacity it was run on');
  });

  it('is part of what the throttling explanation says about how the planner counts, and of where the risk figure comes from', () => {
    const stages = explainThrottleStages();
    complete(stages);
    expect(stages.note).toContain('5.5 timepoints');
    expect(stages.note).toContain('its own reading of the rule, fitted on the delay and rejection levels FUAM records for two capacities');
    expect(stages.note).not.toContain('4.5 timepoints');
    // A background operation's use repeats in each timepoint of the window: the sentence says that, not that all of it lands in the next hour.
    expect(stages.note).not.toContain('what it uses now is already scheduled into the next hour');
    const risk = explainThrottlingRisk({ sku: 'F64', pDelay: 0.02, runs: 100 });
    expect(risk.note).toContain('fitted on the throttling levels that FUAM records for two capacities');
    expect(risk.note).not.toContain('the one capacity it was checked against');
  });
});
