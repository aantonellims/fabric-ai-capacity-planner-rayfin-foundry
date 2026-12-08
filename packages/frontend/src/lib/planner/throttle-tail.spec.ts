import { describe, expect, it } from 'vitest';

import { DELAY_WINDOW_TIMEPOINTS, INTERACTIVE_TAIL_TIMEPOINTS, REJECTION_WINDOW_TIMEPOINTS, TIMEPOINT_SECONDS, TIMEPOINTS_PER_DAY, getSku } from './constants';
import { evaluateSku } from './evaluate';
import { defaultScenario } from './scenario';
import type { Simulation } from './types';

/**
 * What FUAM records for each 30-second reading: InteractiveDelayPercentage, the share of the capacity of the next 10 minutes
 * that is already spoken for, and InteractiveRejectionPercentage, the same for the next 60. Fitted on the readings of two
 * capacities of different size taken at least 3 hours after the last overload (so with no carry-forward left), the readings
 * above 500% left out:
 *
 *   delay level     = 1.000 x background + 0.276 x interactive   (R2 1.000; 0.275 on each window, R2 at least 0.99)
 *   rejection level = 1.000 x background + 0.046 x interactive
 *
 * which is a tail of 5.5 timepoints of interactive use (0.275 = 5.5 / 20, 0.0458 = 5.5 / 120), not the 4.5 (0.225 and 0.0375)
 * of the other reading of Microsoft's smoothing. The engine throttles when the level reaches 100%. A level of 100% cannot be
 * reached by a capacity within its size, so the relation is tested on a burst of one timepoint after an idle capacity: the
 * level then adds the burst's own overage (the carry-forward) to what the fit says.
 */
const policy = defaultScenario().policy;
const sku = getSku('F64');
const capacity = sku.cus * TIMEPOINT_SECONDS;
const BURST_AT = 100;

const idleDay = (): Simulation => ({
  scale: 1,
  runs: 1,
  interactive: [new Float64Array(TIMEPOINTS_PER_DAY)],
  backgroundPerTimepoint: new Float64Array(1),
  interactiveTotal: new Float64Array(1),
  backgroundTotal: new Float64Array(1),
  questions: new Float64Array(1),
});

/** An idle capacity but for one timepoint of `burst` times its capacity, of which `backgroundShare` is background use. */
function throttledBy(burst: number, backgroundShare: number) {
  const baseline = new Float64Array(TIMEPOINTS_PER_DAY);
  baseline[BURST_AT] = burst * capacity;
  const baselineBackground = baseline.map((value) => value * backgroundShare);
  const result = evaluateSku({ simulation: idleDay(), baseline, baselineBackground, skuName: sku.name, cus: sku.cus, policy });
  return { delayed: result.pDelay === 1, rejected: result.pRejection === 1 };
}

/** The level of the fit, in shares of the capacity of the window, for such a burst: the overage that is carried forward, plus the fitted use. */
const fittedLevel = (window: number, burst: number, backgroundShare: number, tail: number) => {
  const carryForward = Math.max(burst - 1, 0);
  return (carryForward + tail * (1 - backgroundShare) * burst + window * backgroundShare * burst) / window;
};

describe('the throttling levels, as FUAM records them', () => {
  it('count an interactive timepoint 5.5 times, in the 10-minute level (0.275 of it) and in the 60-minute level (0.0458 of it)', () => {
    expect(INTERACTIVE_TAIL_TIMEPOINTS).toBe(5.5);
    expect(INTERACTIVE_TAIL_TIMEPOINTS / DELAY_WINDOW_TIMEPOINTS).toBeCloseTo(0.275, 12);
    expect(INTERACTIVE_TAIL_TIMEPOINTS / REJECTION_WINDOW_TIMEPOINTS).toBeCloseTo(0.0458, 4);
  });

  it('delay interactive requests when the 10-minute level reaches 100%: interactive use 0.275 times, the carry-forward over 20 timepoints', () => {
    // A burst of 3.2 capacities leaves a level of 99%; 3.3 takes it over: with 4.5 timepoints it would take 3.9.
    for (const burst of [1.2, 2, 3, 3.2, 3.3, 4, 8, 15]) {
      expect(throttledBy(burst, 0).delayed, `${burst} capacities in one timepoint`).toBe(fittedLevel(DELAY_WINDOW_TIMEPOINTS, burst, 0, 5.5) >= 1);
    }
    expect(throttledBy(3.2, 0).delayed).toBe(false);
    expect(throttledBy(3.3, 0).delayed).toBe(true);
    expect(fittedLevel(DELAY_WINDOW_TIMEPOINTS, 3.3, 0, 4.5)).toBeLessThan(1);
  });

  it('reject interactive requests when the 60-minute level reaches 100%: interactive use 0.0458 times, the carry-forward over 120 timepoints', () => {
    for (const burst of [3.3, 10, 18, 18.5, 18.7, 19, 25]) {
      expect(throttledBy(burst, 0).rejected, `${burst} capacities in one timepoint`).toBe(fittedLevel(REJECTION_WINDOW_TIMEPOINTS, burst, 0, 5.5) >= 1);
    }
    expect(throttledBy(18.5, 0).rejected).toBe(false);
    expect(throttledBy(18.7, 0).rejected).toBe(true);
    expect(fittedLevel(REJECTION_WINDOW_TIMEPOINTS, 18.7, 0, 4.5)).toBeLessThan(1);
  });

  it('count a background timepoint once, in both levels: a capacity that is full of background use is at 100%', () => {
    for (const burst of [0.5, 0.9, 0.99, 1, 1.01, 2]) {
      const throttled = throttledBy(burst, 1);
      expect(throttled.delayed, `${burst} capacities of background use`).toBe(burst >= 1);
      expect(throttled.rejected, `${burst} capacities of background use`).toBe(burst >= 1);
    }
  });

  it('add up what is background and what is interactive in one timepoint, each at its own weight', () => {
    // Half and half, the 10-minute level is (carry-forward + 5.5 x interactive + 20 x background) over 20 capacities: 98% at 1.5
    // capacities in the timepoint and 102% at 1.55 (with 4.5 timepoints it would take 1.59 to go over).
    expect(throttledBy(1.5, 0.5).delayed).toBe(false);
    expect(throttledBy(1.55, 0.5).delayed).toBe(true);
    // The background use fills the next hour as well, at 120 timepoints: the 60-minute level is 97% at 1.85 and 103% at 1.95.
    expect(throttledBy(1.85, 0.5).rejected).toBe(false);
    expect(throttledBy(1.95, 0.5).rejected).toBe(true);
    for (const burst of [1.5, 1.55]) expect(throttledBy(burst, 0.5).delayed).toBe(fittedLevel(DELAY_WINDOW_TIMEPOINTS, burst, 0.5, 5.5) >= 1);
    expect(fittedLevel(DELAY_WINDOW_TIMEPOINTS, 1.55, 0.5, 4.5)).toBeLessThan(1);
  });
});
