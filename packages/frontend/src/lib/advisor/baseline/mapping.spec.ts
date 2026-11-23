import { describe, expect, it } from 'vitest';

import {
  BaselineToolResultSchema,
  CapacityBaselineSchema,
  type BaselineQuality,
  type CapacityBaseline,
} from '@/lib/advisor/contracts';
import { baselineSeries } from '@/lib/planner/baseline';

import { DEFAULT_DAY_CHOICE, type DayChoice } from './days';
import { baselineCaveat, describeAge, toBaselineToolResult, toPlannerBaseline } from './mapping';

const avg = Array.from({ length: 24 }, (_, hour) => 10 + hour);
const p95 = avg.map((value, hour) => value + (hour === 14 ? 20.04 : 5.06));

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

function baseline(overrides: Partial<CapacityBaseline> = {}): CapacityBaseline {
  return {
    version: 1,
    source: 'fuam',
    capacityId: 'FAB1C015-0000-4000-8000-000000000015',
    capacityName: 'capacity001',
    window: { from: '2025-12-04T12:00:00.000Z', to: '2025-12-18T12:00:00.000Z', days: 14 },
    utcOffsetHours: 1,
    currentSku: 'F8',
    hourlyAvgPct: avg,
    hourlyP95Pct: p95,
    summary: { avgPct: 21.5, peakPct: 44.04 },
    quality: cleanQuality,
    ...overrides,
  };
}

describe('toPlannerBaseline', () => {
  it('uses the busy day by default: the hourly 95th percentile, to one decimal', () => {
    const planner = toPlannerBaseline(baseline());
    expect(planner.hourlyPct).toEqual(p95.map((value) => Math.round(value * 10) / 10));
    expect(planner.hourlyPct[14]).toBe(44);
    expect(planner.hourlyPct[0]).toBe(15.1);
    expect(planner.peakPct).toBe(44);
    expect(planner.preset).toBe('custom');
    expect(planner.currentSku).toBe('F8');
    expect(planner.growthPct).toBe(0);
    const mean = planner.hourlyPct.reduce((sum, value) => sum + value, 0) / 24;
    expect(planner.avgPct).toBe(Math.round(mean * 10) / 10);
  });

  it('uses the hourly average for a typical day', () => {
    const planner = toPlannerBaseline(baseline(), 'typical');
    expect(planner.hourlyPct).toEqual(avg);
    expect(planner.avgPct).toBe(21.5);
    expect(planner.peakPct).toBe(33);
  });

  it('keeps values inside what the planner accepts', () => {
    const wild = baseline({
      hourlyP95Pct: avg.map((_, hour) => (hour === 3 ? 1500.26 : 20)),
    });
    const planner = toPlannerBaseline(wild);
    expect(planner.hourlyPct[3]).toBe(1000);
    expect(planner.peakPct).toBe(1000);
    expect(planner.hourlyPct).toHaveLength(24);
  });

  it('can be simulated', () => {
    const series = baselineSeries(toPlannerBaseline(baseline()));
    expect(series).toHaveLength(2880);
    expect(Math.max(...series)).toBeGreaterThan(0);
  });
});

describe('baselineCaveat', () => {
  it('has nothing to say about a clean reading', () => {
    expect(baselineCaveat(cleanQuality, 'F8')).toBeNull();
  });

  it('says how old stale data is', () => {
    expect(baselineCaveat({ ...cleanQuality, stale: true, ageHours: 7920, flags: ['stale'] }, 'F8')).toBe('Data is 330 days old.');
    expect(baselineCaveat({ ...cleanQuality, stale: true, ageHours: 50, flags: ['stale'] }, 'F8')).toBe('Data is 50 hours old.');
    expect(describeAge(1.2)).toBe('1 hour');
    expect(describeAge(0.2)).toBe('0 hours');
  });

  it('puts every limit in one plain sentence', () => {
    const quality: BaselineQuality = {
      ...cleanQuality,
      stale: true,
      ageHours: 7920,
      coveragePct: 41.2,
      outliersExcluded: 3,
      throttledMinutes: 11,
      flags: ['stale', 'sparse', 'sku-changed', 'outliers', 'throttled'],
    };
    expect(baselineCaveat(quality, 'F8')).toBe(
      'Data is 330 days old, only 41% of the period has readings (a paused capacity writes none, and those hours are not counted as load), the capacity changed size, so readings were converted to F8, 3 pause or resume spikes were left out and requests were delayed for about 11 minutes.'
    );
    expect(baselineCaveat({ ...cleanQuality, outliersExcluded: 1, flags: ['outliers'] }, 'F8')).toBe(
      '1 pause or resume spike was left out.'
    );
    expect(baselineCaveat({ ...cleanQuality, throttledMinutes: 5, flags: ['throttled'] }, 'F8')).toBe(
      'Requests were delayed for about 5 minutes.'
    );
    expect(baselineCaveat({ ...cleanQuality, throttledMinutes: 781, rejectedMinutes: 667, flags: ['throttled'] }, 'F8')).toBe(
      'Requests were delayed for about 781 minutes, and new interactive requests were rejected for about 667 of them.'
    );
    expect(baselineCaveat({ ...cleanQuality, flags: ['offset-assumed'] }, 'F8')).toBe(
      "The model's UTC offset could not be read, so its times were taken as UTC."
    );
  });
});

describe('toBaselineToolResult', () => {
  it('gives the agent the summary and the busiest hour, never the hourly arrays', () => {
    const result = toBaselineToolResult({ ok: true, baseline: baseline() });
    expect(BaselineToolResultSchema.safeParse(result).success).toBe(true);
    expect(result).toEqual({
      ok: true,
      source: 'fuam',
      capacityName: 'capacity001',
      currentSku: 'F8',
      windowFrom: '2025-12-04T12:00:00.000Z',
      windowTo: '2025-12-18T12:00:00.000Z',
      avgPct: 21.5,
      peakPct: 44,
      busiestHour: 14,
      quality: cleanQuality,
      caveat: null,
    });
    expect(JSON.stringify(result).length).toBeLessThan(1500);
  });

  it('picks the first of equally busy hours', () => {
    const flat = baseline({ hourlyP95Pct: Array<number>(24).fill(12) });
    const result = toBaselineToolResult({ ok: true, baseline: flat });
    expect(result.ok && result.busiestHour).toBe(0);
  });

  it('carries the caveat of a stale reading', () => {
    const stale = baseline({
      quality: { ...cleanQuality, stale: true, ageHours: 7920, flags: ['stale'] },
    });
    const result = toBaselineToolResult({ ok: true, baseline: stale });
    expect(result.ok && result.caveat).toBe('Data is 330 days old.');
    expect(BaselineToolResultSchema.safeParse(result).success).toBe(true);
  });

  it('passes a failure through unchanged', () => {
    const failure = { ok: false as const, code: 'unavailable' as const, message: 'm', remedy: 'r' };
    expect(toBaselineToolResult(failure)).toEqual(failure);
    expect(BaselineToolResultSchema.safeParse(toBaselineToolResult({ ...failure, remedy: null })).success).toBe(true);
  });

  it('accepts what the aggregator produces', () => {
    expect(CapacityBaselineSchema.safeParse(baseline()).success).toBe(true);
  });
});

describe('the days of the history', () => {
  const START = Date.UTC(2026, 0, 5, 0, 0, 0);
  /** Fourteen days from a Monday, every hour of them: 10 + the hour on a working day, 2 + the hour on the weekend. */
  const withCells = (): CapacityBaseline =>
    baseline({
      utcOffsetHours: 0,
      hourlyCells: {
        startMs: START,
        values: Array.from({ length: 14 * 24 }, (_, index) => {
          const weekday = (1 + Math.floor(index / 24)) % 7;
          return (weekday === 0 || weekday === 6 ? 2 : 10) + (index % 24);
        }),
      },
    });
  const weekend: DayChoice = { ...DEFAULT_DAY_CHOICE, average: 'weekend' };
  const oneDay = (date: string): DayChoice => ({ mode: 'one', average: 'working', one: date });
  const sunday = Array.from({ length: 24 }, (_, hour) => 2 + hour);

  it('plans with the load of the chosen days, an hourly average or a busy day', () => {
    const b = withCells();
    expect(toPlannerBaseline(b, 'typical', DEFAULT_DAY_CHOICE).hourlyPct).toEqual(Array.from({ length: 24 }, (_, hour) => 10 + hour));
    expect(toPlannerBaseline(b, 'busy', weekend).hourlyPct).toEqual(sunday);
    // One day as it was gives its own hours, whichever of the two is asked for.
    expect(toPlannerBaseline(b, 'busy', oneDay('2026-01-11')).hourlyPct).toEqual(sunday);
    expect(toPlannerBaseline(b, 'typical', oneDay('2026-01-11')).hourlyPct).toEqual(sunday);
    // Without a choice, it is the reading as it came.
    expect(toPlannerBaseline(b, 'typical').hourlyPct).toEqual(b.hourlyAvgPct.map((value) => Math.round(value * 10) / 10));
  });

  it('tells the agent which days its summary is of', () => {
    const result = toBaselineToolResult({ ok: true, baseline: withCells() }, DEFAULT_DAY_CHOICE);
    expect(BaselineToolResultSchema.safeParse(result).success).toBe(true);
    expect(result).toMatchObject({ ok: true, avgPct: 21.5, peakPct: 33, busiestHour: 23, daysUsed: '10 working days (Mon 5 Jan to Fri 16 Jan)' });
    expect(toBaselineToolResult({ ok: true, baseline: withCells() }, oneDay('2026-01-11'))).toMatchObject({ avgPct: 13.5, daysUsed: 'Sun 11 Jan' });
  });

  it('says nothing of days when the reading has no hours to choose from, or no day was asked for', () => {
    const bare = toBaselineToolResult({ ok: true, baseline: baseline() }, DEFAULT_DAY_CHOICE);
    expect(bare).not.toHaveProperty('daysUsed');
    expect(bare).toMatchObject({ avgPct: 21.5, peakPct: 44 });
    expect(toBaselineToolResult({ ok: true, baseline: withCells() })).not.toHaveProperty('daysUsed');
  });

  it('says so when a day picked on screen is no longer in the reading, and which days the figures are of instead', () => {
    const gone = toBaselineToolResult({ ok: true, baseline: withCells() }, oneDay('2025-12-01'));
    expect(gone).toMatchObject({ ok: true, daysUsed: 'Fri 16 Jan', caveat: 'Mon 1 Dec is no longer in this reading, so the figures are of Fri 16 Jan.' });
    expect(toBaselineToolResult({ ok: true, baseline: withCells() }, oneDay('2026-01-11'))).toMatchObject({ caveat: null });
  });
});
