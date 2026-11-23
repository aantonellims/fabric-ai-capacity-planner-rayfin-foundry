import { describe, expect, it } from 'vitest';

import { capacityPatterns } from './patterns';

const hours = (fill: (hour: number) => number) => Array.from({ length: 24 }, (_, hour) => fill(hour));

const input = (hourlyPct: number[], over: { cus?: number; ceilingPct?: number; startHour?: number; endHour?: number } = {}) => ({
  baseline: { hourlyPct, currentSku: 'F64' },
  cus: over.cus ?? 64,
  policy: { ceilingPct: over.ceilingPct ?? 80 },
  usage: { startHour: over.startHour ?? 8, endHour: over.endHour ?? 18 },
});

/** A business-hours capacity: quiet at night, busiest around 10:00. */
const OFFICE = hours((h) => (h >= 22 || h < 6 ? 5 : h >= 8 && h <= 12 ? 60 : 30));

describe('capacityPatterns', () => {
  it('finds when the capacity is busy and quiet, and what room is left', () => {
    const p = capacityPatterns(input(OFFICE));
    expect(p.peakPct).toBe(60);
    expect(p.avgPct).toBeCloseTo(OFFICE.reduce((a, b) => a + b, 0) / 24, 6);
    expect(p.busy).toEqual({ from: 8, to: 12 });
    expect(p.quiet).toEqual({ from: 22, to: 5 });
    expect(p.freeCuAtPeak).toBeCloseTo(12.8, 6);
    expect(p.sentences[0]).toBe('Busiest 08:00 to 13:00, peaking at 60% at 08:00.');
    expect(p.sentences).toContain('Quietest 22:00 to 06:00.');
    expect(p.sentences).toContain('At its busiest hour F64 has 13 CU free under your 80% ceiling.');
  });

  it('says whether people will ask when the capacity is already busiest', () => {
    expect(capacityPatterns(input(OFFICE)).peakInAskingHours).toBe(true);
    expect(capacityPatterns(input(OFFICE)).sentences.at(-1)).toBe(
      'People will ask from 08:00 to 18:00, when the capacity is already at its busiest.'
    );
    const night = capacityPatterns(input(hours((h) => (h === 2 ? 70 : 10))));
    expect(night.peakInAskingHours).toBe(false);
    expect(night.sentences.at(-1)).toContain("which does not include the capacity's busiest hour (02:00)");
  });

  it('takes the room for the hours people ask in separately from the busiest hour of the day', () => {
    const p = capacityPatterns(input(hours((h) => (h === 2 ? 70 : 20))));
    expect(p.freeCuAtPeak).toBeCloseTo(6.4, 6);
    expect(p.askingPeakPct).toBe(20);
    expect(p.freeCuWhenAsking).toBeCloseTo(38.4, 6);
  });

  it('wraps ranges past midnight, in the hours people ask in as well', () => {
    const p = capacityPatterns(input(hours((h) => (h >= 22 || h <= 1 ? 50 : 10)), { startHour: 22, endHour: 2 }));
    expect(p.busy).toEqual({ from: 22, to: 1 });
    expect(p.peakInAskingHours).toBe(true);
    expect(p.sentences.at(-1)).toContain('from 22:00 to 02:00');
  });

  it('calls a flat load busy all day, with no busy window', () => {
    const p = capacityPatterns(input(hours(() => 40)));
    expect(p.busy).toBeNull();
    expect(p.quiet).toBeNull();
    expect(p.sentences[0]).toBe('Busy all day, peaking at 40% at 00:00.');
  });

  it('counts the asking hours as busiest when they tie with the busiest hour of a flat load', () => {
    const flat = capacityPatterns(input(hours(() => 40)));
    expect(flat.peakHour).toBe(0);
    expect(flat.peakInAskingHours).toBe(true);
    expect(flat.sentences.at(-1)).toBe('People will ask from 08:00 to 18:00, when the capacity is already at its busiest.');
  });

  it('says so when the capacity is already above the ceiling', () => {
    const p = capacityPatterns(input(hours((h) => (h === 10 ? 117 : 30)), { cus: 8 }));
    expect(p.freeCuAtPeak).toBeCloseTo(-2.96, 6);
    expect(p.sentences).toContain('At its busiest hour F64 is already 3.0 CU over your 80% ceiling.');
  });

  it('copes with a capacity that shows no load, and with hours that are not 24 values', () => {
    expect(capacityPatterns(input(hours(() => 0))).sentences[0]).toBe('The capacity shows no load in the hours read.');
    expect(capacityPatterns(input([10, 20])).peakPct).toBe(0);
  });
});
