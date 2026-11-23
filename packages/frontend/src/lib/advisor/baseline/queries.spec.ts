import { describe, expect, it } from 'vitest';

import {
  capacitiesQuery,
  dayKey,
  dayQuery,
  isCapacityId,
  modelCalendarQuery,
  modelOffsetQuery,
  newestTimepointQuery,
  utcDayOf,
} from './queries';

const ID = 'FAB1C015-0000-4000-8000-000000000015';

describe('queries', () => {
  it('reads the capacity dimension of either model', () => {
    expect(capacitiesQuery('capacity-metrics')).toBe('EVALUATE Capacities');
    expect(capacitiesQuery('fuam')).toBe('EVALUATE capacities');
  });

  it('asks FUAM for the newest timepoint of a capacity, in both spellings of the id', () => {
    expect(newestTimepointQuery(ID)).toBe(`EVALUATE
ROW(
  "newest",
  CALCULATE(MAX(capacity_metrics_by_timepoint[TimePoint]), capacity_metrics_by_timepoint[CapacityId] IN { "FAB1C015-0000-4000-8000-000000000015", "fab1c015-0000-4000-8000-000000000015" })
)`);
  });

  it('asks FUAM for one UTC day of timepoints', () => {
    expect(dayQuery('fuam', ID.toLowerCase(), { year: 2025, month: 12, day: 17 })).toBe(`EVALUATE
SELECTCOLUMNS(
  FILTER(
    capacity_metrics_by_timepoint,
    capacity_metrics_by_timepoint[CapacityId] IN { "FAB1C015-0000-4000-8000-000000000015", "fab1c015-0000-4000-8000-000000000015" }
      && capacity_metrics_by_timepoint[TimePoint] >= DATE(2025, 12, 17)
      && capacity_metrics_by_timepoint[TimePoint] < DATE(2025, 12, 18)
  ),
  "Timepoint", capacity_metrics_by_timepoint[TimePoint],
  "bg", capacity_metrics_by_timepoint[BackgroundPercentage],
  "int", capacity_metrics_by_timepoint[InteractivePercentage],
  "cu", capacity_metrics_by_timepoint[SKUCUByTimePoint],
  "delay", capacity_metrics_by_timepoint[InteractiveDelayPercentage],
  "rej", capacity_metrics_by_timepoint[InteractiveRejectionPercentage],
  "bgRej", capacity_metrics_by_timepoint[BackgroundRejectionPercentage]
)`);
  });

  it('rolls the end of the FUAM day over month and year ends', () => {
    expect(dayQuery('fuam', ID, { year: 2025, month: 12, day: 31 })).toContain('< DATE(2026, 1, 1)');
    expect(dayQuery('fuam', ID, { year: 2026, month: 2, day: 28 })).toContain('< DATE(2026, 3, 1)');
  });

  it('asks the Capacity Metrics model for one day through its capacity parameter', () => {
    expect(dayQuery('capacity-metrics', ID.toLowerCase(), { year: 2026, month: 11, day: 12 })).toBe(`DEFINE
  MPARAMETER 'CapacitiesList' = { "FAB1C015-0000-4000-8000-000000000015" }
EVALUATE
  SUMMARIZECOLUMNS(
    Timepoints[Timepoint],
    FILTER(Timepoints, Timepoints[Date] = DATE(2026, 11, 12)),
    "bg", [Background billable CU %],
    "int", [Interactive billable CU %],
    "cu", [SKU CU by timepoint],
    "delay", [Dynamic interactive delay %]
  )`);
  });

  it('probes the Capacity Metrics calendar, which is an Import table', () => {
    expect(modelCalendarQuery()).toBe(`EVALUATE
ROW(
  "lastDate", MAX(Dates[Date]),
  "lastTimepoint", MAX(Timepoints[Timepoint])
)`);
  });

  it('reads the offset the Capacity Metrics model was set up with from its Import table', () => {
    expect(modelOffsetQuery()).toBe("EVALUATE 'Selected UTC Offset'");
  });

  it('asks a Capacity Metrics model on another clock for the span of its clock that is the UTC day', () => {
    const at = (offset: number, day = { year: 2026, month: 11, day: 12 }) => dayQuery('capacity-metrics', ID, day, offset);
    expect(at(2)).toContain(
      'FILTER(Timepoints, Timepoints[Timepoint] >= DATE(2026, 11, 12) + TIME(2, 0, 0) && Timepoints[Timepoint] < DATE(2026, 11, 13) + TIME(2, 0, 0)),'
    );
    expect(at(-1)).toContain(
      'Timepoints[Timepoint] >= DATE(2026, 11, 11) + TIME(23, 0, 0) && Timepoints[Timepoint] < DATE(2026, 11, 12) + TIME(23, 0, 0)'
    );
    expect(at(5.5)).toContain(
      'Timepoints[Timepoint] >= DATE(2026, 11, 12) + TIME(5, 30, 0) && Timepoints[Timepoint] < DATE(2026, 11, 13) + TIME(5, 30, 0)'
    );
    expect(at(14, { year: 2025, month: 12, day: 31 })).toContain(
      'Timepoints[Timepoint] >= DATE(2025, 12, 31) + TIME(14, 0, 0) && Timepoints[Timepoint] < DATE(2026, 1, 1) + TIME(14, 0, 0)'
    );
    // On UTC the model's own date column does the job, so that query is the one that was verified live.
    expect(at(0)).toBe(dayQuery('capacity-metrics', ID, { year: 2026, month: 11, day: 12 }));
    expect(at(0)).toContain('Timepoints[Date] = DATE(2026, 11, 12)');
  });

  it('keeps FUAM on UTC whatever offset it is given', () => {
    const day = { year: 2026, month: 11, day: 12 };
    expect(dayQuery('fuam', ID, day, 2)).toBe(dayQuery('fuam', ID, day));
  });

  it('only lets ids that look like ids into a query', () => {
    expect(isCapacityId(ID)).toBe(true);
    expect(isCapacityId(ID.toLowerCase())).toBe(true);
    expect(isCapacityId('')).toBe(false);
    expect(isCapacityId('abc')).toBe(false);
    expect(isCapacityId('x" } EVALUATE ROW("a", 1) //')).toBe(false);
    expect(isCapacityId(`${ID}\n`)).toBe(false);
  });

  it('names days in UTC', () => {
    const day = utcDayOf(Date.UTC(2026, 0, 5, 23, 59, 59));
    expect(day).toEqual({ year: 2026, month: 1, day: 5 });
    expect(dayKey(day)).toBe('2026-01-05');
  });
});
