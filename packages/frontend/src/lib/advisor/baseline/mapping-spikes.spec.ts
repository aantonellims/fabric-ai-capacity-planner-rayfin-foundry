import { describe, expect, it } from 'vitest';

import { BaselineToolResultSchema, type BaselineQuality } from '@/lib/advisor/contracts';
import { baselineSeries } from '@/lib/planner/baseline';

import { DEFAULT_DAY_CHOICE, type DayChoice } from './days';
import { spikyReading } from './fixtures/spiky';
import { baselineCaveat, toBaselineToolResult, toPlannerBaseline } from './mapping';

/**
 * A capacity paused every night: each day ends with one reading far above 500% of the capacity, a settlement of what the
 * day consumed, and the day's own readings are light. The spikes are about 63% of its consumption.
 */
const kept: DayChoice = { ...DEFAULT_DAY_CHOICE, spikes: 'kept' };
const reading = spikyReading();
/** The 10 working days of the two weeks, which hold 10 of its 14 spikes. */
const WORKING_SPIKES = 10;
/** What one day's spike adds to each hour of it: 40,000% over the 120 timepoints of an hour, over 24 hours. */
const ADDED = 40_000 / 120 / 24;

const cleanQuality: BaselineQuality = {
  newestTimepoint: '2025-12-18T11:59:30.000Z',
  ageHours: 0.5,
  stale: false,
  coveragePct: 96.5,
  outliersExcluded: 0,
  throttledMinutes: 0,
  samplingSkuCu: 8,
  flags: [],
};

describe('the planner baseline of a reading that holds spikes', () => {
  it('leaves them out, as it always did, and says how many there are and what they hold', () => {
    const planner = toPlannerBaseline(reading, 'busy', DEFAULT_DAY_CHOICE);
    expect(planner.hourlyPct).toEqual(Array<number>(24).fill(8));
    expect(planner.spikes).toMatchObject({ mode: 'left-out', count: WORKING_SPIKES, material: true });
    expect(planner.spikes?.sharePct).toBeCloseTo(63.46, 1);
    expect(planner.spikes?.addedPct).toBeCloseTo(ADDED, 1);
  });

  it('keeps their consumption when the choice says so: every hour holds what the days’ spikes add, and the share of background use follows', () => {
    const planner = toPlannerBaseline(reading, 'busy', kept);
    expect(planner.hourlyPct).toEqual(Array<number>(24).fill(Math.round((8 + ADDED) * 10) / 10));
    expect(planner.avgPct).toBeCloseTo(8 + ADDED, 1);
    expect(planner.peakPct).toBeCloseTo(8 + ADDED, 1);
    expect(planner.spikes).toMatchObject({ mode: 'kept', count: WORKING_SPIKES, material: true });
    // 60% of 8 points is background use, and the whole spread is.
    const share = planner.backgroundSharePct!;
    expect(share[10]).toBeCloseTo(((0.6 * 8 + ADDED) / (8 + ADDED)) * 100, 1);
    expect(share[10]).toBeGreaterThan(toPlannerBaseline(reading, 'busy', DEFAULT_DAY_CHOICE).backgroundSharePct![10]);
  });

  it('is about 2.7 times the load of the baseline that leaves them out, which is how much of the capacity’s consumption it was missing', () => {
    const left = toPlannerBaseline(reading, 'typical', DEFAULT_DAY_CHOICE);
    const whole = toPlannerBaseline(reading, 'typical', kept);
    expect(whole.avgPct / left.avgPct).toBeGreaterThan(2.6);
    expect(whole.avgPct / left.avgPct).toBeLessThan(2.8);
    expect(Math.max(...baselineSeries(whole))).toBeGreaterThan(Math.max(...baselineSeries(left)) * 2.5);
  });

  it('is the same for the typical day and the busy one when every day is alike', () => {
    expect(toPlannerBaseline(reading, 'typical', kept).hourlyPct).toEqual(toPlannerBaseline(reading, 'busy', kept).hourlyPct);
  });

  it('says it of the whole reading, and leaves them out, when no days were chosen', () => {
    const planner = toPlannerBaseline(reading, 'typical');
    expect(planner.hourlyPct).toEqual(Array<number>(24).fill(8));
    expect(planner.spikes).toMatchObject({ mode: 'left-out', count: 14 });
  });

  it('says nothing when there is nothing to say: no spike in the days chosen, or a reading that does not record them', () => {
    const quiet = spikyReading({ spikeDays: [12, 13] });
    expect(toPlannerBaseline(quiet, 'busy', DEFAULT_DAY_CHOICE)).not.toHaveProperty('spikes');
    expect(toPlannerBaseline(quiet, 'busy', kept)).not.toHaveProperty('spikes');
    const old = { ...reading, hourlyCells: { startMs: reading.hourlyCells!.startMs, values: reading.hourlyCells!.values } };
    expect(toPlannerBaseline(old, 'busy', kept)).not.toHaveProperty('spikes');
    expect(toPlannerBaseline(spikyReading({ spikeDays: [] }), 'busy', DEFAULT_DAY_CHOICE)).not.toHaveProperty('spikes');
  });

  it('is the one baseline for the same reading and choice, every time', () => {
    expect(toPlannerBaseline(spikyReading(), 'busy', kept)).toEqual(toPlannerBaseline(reading, 'busy', kept));
  });
});

describe('the baseline tool result of a reading that holds spikes', () => {
  it('carries what they hold, which baseline its figures are of, and what keeping them would add', () => {
    const result = toBaselineToolResult({ ok: true, baseline: reading }, DEFAULT_DAY_CHOICE);
    expect(BaselineToolResultSchema.safeParse(result).success).toBe(true);
    expect(result.ok && result.spikes).toMatchObject({ count: WORKING_SPIKES, material: true, baseline: 'left-out' });
    expect(result.ok && result.spikes?.sharePct).toBeCloseTo(63.46, 1);
    expect(result.ok && result.spikes?.addedPct).toBeCloseTo(ADDED, 1);
    expect(result.ok && result.avgPct).toBe(8);
  });

  it('has the figures of the baseline that keeps them when that is the one used, and says so', () => {
    const result = toBaselineToolResult({ ok: true, baseline: reading }, kept);
    expect(BaselineToolResultSchema.safeParse(result).success).toBe(true);
    expect(result.ok && result.spikes?.baseline).toBe('kept');
    expect(result.ok && result.avgPct).toBeCloseTo(8 + ADDED, 1);
    expect(result.ok && result.peakPct).toBeCloseTo(8 + ADDED, 1);
  });

  it('says it of the whole reading when no days were chosen', () => {
    const result = toBaselineToolResult({ ok: true, baseline: reading });
    expect(result.ok && result.spikes).toMatchObject({ count: 14, baseline: 'left-out' });
  });

  it('has no spikes field when there are none to say, so a clean reading is the result it always was', () => {
    const clean = toBaselineToolResult({ ok: true, baseline: spikyReading({ spikeDays: [] }) }, DEFAULT_DAY_CHOICE);
    expect(clean).not.toHaveProperty('spikes');
    expect(clean.ok && clean.caveat).toBeNull();
  });

  it('puts it in the sentence the agent repeats: what they hold, and what the baseline does with them', () => {
    const left = toBaselineToolResult({ ok: true, baseline: reading }, DEFAULT_DAY_CHOICE);
    expect(left.ok && left.caveat).toBe(
      '10 pause or resume spikes, holding 63.5% of the consumption of the days these figures are of, were left out, so the existing load is understated (a baseline that keeps that consumption is offered when the load is read in step 2).'
    );
    const counted = toBaselineToolResult({ ok: true, baseline: reading }, kept);
    expect(counted.ok && counted.caveat).toBe(
      '10 pause or resume spikes, holding 63.5% of the consumption of the days these figures are of, are counted: spread over the 24 hours of the day each was read in.'
    );
  });

  it('is short enough to repeat', () => {
    expect(JSON.stringify(toBaselineToolResult({ ok: true, baseline: reading }, kept)).length).toBeLessThan(1500);
  });
});

describe('the sentence about the limits of a reading, with spikes', () => {
  const spikes = (over: Partial<NonNullable<Parameters<typeof baselineCaveat>[2]>> = {}) => ({ mode: 'left-out' as const, count: 3, sharePct: 4.25, material: false, addedPct: 0.5, ...over });
  const quality = { ...cleanQuality, outliersExcluded: 3, flags: ['outliers'] };

  it('is the one it always was without the days’ spikes: the count of the reading', () => {
    expect(baselineCaveat(quality, 'F8')).toBe('3 pause or resume spikes were left out.');
    expect(baselineCaveat(quality, 'F8', null)).toBe('3 pause or resume spikes were left out.');
  });

  it('gives the share when it is small, without calling it a problem', () => {
    expect(baselineCaveat(quality, 'F8', spikes())).toBe('3 pause or resume spikes, holding 4.3% of the consumption of the days these figures are of, were left out.');
    expect(baselineCaveat({ ...quality, outliersExcluded: 1 }, 'F8', spikes({ count: 1, sharePct: 12.4 }))).toBe(
      '1 pause or resume spike, holding 12.4% of the consumption of the days these figures are of, was left out.'
    );
  });

  it('says the load is understated when the share is material', () => {
    expect(baselineCaveat(quality, 'F8', spikes({ sharePct: 63.46, material: true }))).toBe(
      '3 pause or resume spikes, holding 63.5% of the consumption of the days these figures are of, were left out, so the existing load is understated (a baseline that keeps that consumption is offered when the load is read in step 2).'
    );
  });

  it('says they are counted when the baseline keeps them', () => {
    expect(baselineCaveat(quality, 'F8', spikes({ mode: 'kept', sharePct: 63.46, material: true }))).toBe(
      '3 pause or resume spikes, holding 63.5% of the consumption of the days these figures are of, are counted: spread over the 24 hours of the day each was read in.'
    );
    expect(baselineCaveat({ ...quality, outliersExcluded: 1 }, 'F8', spikes({ mode: 'kept', count: 1, sharePct: 30, material: true }))).toBe(
      '1 pause or resume spike, holding 30.0% of the consumption of the days these figures are of, is counted: spread over the 24 hours of the day each was read in.'
    );
  });

  it('says that none of them is in the days chosen, when the reading holds some elsewhere', () => {
    expect(baselineCaveat(quality, 'F8', spikes({ count: 0, sharePct: 0 }))).toBe('3 pause or resume spikes in the reading were left out, none of them in the days these figures are of.');
    expect(baselineCaveat({ ...quality, outliersExcluded: 1 }, 'F8', spikes({ count: 0, sharePct: 0 }))).toBe(
      '1 pause or resume spike in the reading was left out, none of them in the days these figures are of.'
    );
    expect(baselineCaveat(cleanQuality, 'F8', spikes({ count: 0, sharePct: 0 }))).toBeNull();
  });
});
