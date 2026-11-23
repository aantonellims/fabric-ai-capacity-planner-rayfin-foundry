import { describe, expect, it } from 'vitest';

import { monthOf, monthSummary, MONTH_DAYS } from './month';
import type { SkuMetrics } from './types';

function metrics(over: Partial<SkuMetrics> = {}): SkuMetrics {
  // 100 simulated days with daily peaks from 1% to 100%.
  const peaksPct = Array.from({ length: 100 }, (_, i) => i + 1);
  return {
    sku: 'F8',
    cus: 8,
    peaksPct,
    planningPeakPct: 95,
    medianPeakPct: 50,
    avgUtilPct: 40,
    baselineAvgPct: 30,
    baselinePeakPct: 45,
    pDelay: 0,
    pRejection: 0,
    maxDebtMinutesP95: 0,
    minutesOverCapacity: 0,
    verdict: 'ok',
    ...over,
  };
}

describe('a typical month', () => {
  it('is 30 days spread evenly over the simulated days, busiest first', () => {
    const view = monthOf(metrics(), 80);
    expect(view.days).toHaveLength(MONTH_DAYS);
    expect(view.days.map((d) => d.rank)).toEqual(Array.from({ length: 30 }, (_, i) => i + 1));
    const peaks = view.days.map((d) => d.peakPct);
    expect([...peaks].sort((a, b) => b - a)).toEqual(peaks);
    // The busiest day sits near the top of the distribution and the quietest near the bottom, not at the extremes.
    expect(peaks[0]).toBeGreaterThan(95);
    expect(peaks[0]).toBeLessThan(100);
    expect(peaks[29]).toBeGreaterThan(1);
    expect(peaks[29]).toBeLessThan(6);
    expect(view.sku).toBe('F8');
    expect(view.existingPeakPct).toBe(45);
  });

  it('counts the days over the ceiling from the share of simulated days that are', () => {
    // 20 of the 100 days peak above 80%.
    expect(monthOf(metrics(), 80).overCeilingDays).toBeCloseTo(6, 6);
    expect(monthOf(metrics(), 100).overCeilingDays).toBe(0);
    expect(monthOf(metrics(), 0).overCeilingDays).toBe(30);
  });

  it('counts the days with delayed and rejected requests from their probabilities', () => {
    const view = monthOf(metrics({ pDelay: 0.2, pRejection: 0.05 }), 80);
    expect(view.delayedDays).toBeCloseTo(6, 6);
    expect(view.rejectedDays).toBeCloseTo(1.5, 6);
  });

  it('copes with a capacity that has no simulated days', () => {
    const view = monthOf(metrics({ peaksPct: [] }), 80);
    expect(view.days.every((d) => d.peakPct === 0)).toBe(true);
    expect(view.overCeilingDays).toBe(0);
  });
});

describe('what the month comes to', () => {
  it('says when no day goes over the ceiling', () => {
    expect(monthSummary(monthOf(metrics(), 100))).toBe('No day of a typical month goes over the 100% ceiling.');
  });

  it('gives the days over the ceiling, with those that see delayed or rejected requests', () => {
    expect(monthSummary(monthOf(metrics({ pDelay: 0.2, pRejection: 0.05 }), 80))).toBe(
      'About 6 of 30 days go over the 80% ceiling, and 6 days with delayed requests and 2 days with rejected requests.'
    );
  });

  it('never rounds a risk that exists down to nothing, nor says "1 days"', () => {
    // 1 simulated day of 100 peaks over the ceiling: 0.3 of a day a month.
    expect(monthSummary(monthOf(metrics({ pDelay: 0.01 }), 99))).toBe(
      'Fewer than 1 day of a typical month goes over the 99% ceiling, and fewer than 1 day with delayed requests.'
    );
    // 3 of 100 days: about 1 day a month.
    expect(monthSummary(monthOf(metrics(), 97))).toBe('About 1 of 30 days goes over the 97% ceiling.');
  });
});
