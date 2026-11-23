import { describe, expect, it } from 'vitest';

import {
  fieldName,
  parseCalendarEnd,
  parseCapacities,
  parseModelOffset,
  parseNewestTimepoint,
  parseTimepoints,
  toNumber,
  toTimeMs,
} from './parse';
import type { DaxTable } from './types';

const table = (rows: Record<string, unknown>[]): DaxTable => ({ columns: Object.keys(rows[0] ?? {}), rows });
const T = Date.UTC(2025, 11, 17, 8, 2, 30);

describe('column names', () => {
  it('reads Table[Column], [Column] and bare names the same way', () => {
    expect(fieldName('Capacities[Capacity name]')).toBe('capacity name');
    expect(fieldName('[Timepoint]')).toBe('timepoint');
    expect(fieldName('bg')).toBe('bg');
    expect(fieldName("'Metrics By Item'[Item Name]")).toBe('item name');
  });
});

describe('values', () => {
  it('reads numbers from numbers and numeric text, and nothing else', () => {
    expect(toNumber(0.5)).toBe(0.5);
    expect(toNumber('120')).toBe(120);
    expect(toNumber(' 1.5 ')).toBe(1.5);
    expect(toNumber(10n)).toBe(10);
    expect(toNumber(Number.NaN)).toBeNull();
    expect(toNumber('')).toBeNull();
    expect(toNumber('n/a')).toBeNull();
    expect(toNumber(null)).toBeNull();
    expect(toNumber(undefined)).toBeNull();
  });

  it('reads a date-time without a zone as UTC, however the connector wrote it', () => {
    expect(toTimeMs('2025-12-17T08:02:30')).toBe(T);
    expect(toTimeMs('2025-12-17T08:02:30.000')).toBe(T);
    expect(toTimeMs('2025-12-17T08:02:30.0000000')).toBe(T);
    expect(toTimeMs('2025-12-17T08:02:30Z')).toBe(T);
    expect(toTimeMs('2025-12-17 08:02:30')).toBe(T);
    expect(toTimeMs('2025-12-17T10:02:30+02:00')).toBe(T);
    expect(toTimeMs(new Date(T))).toBe(T);
    expect(toTimeMs(T)).toBe(T);
    expect(toTimeMs('2025-12-17')).toBe(Date.UTC(2025, 11, 17));
    expect(toTimeMs('not a date')).toBeNull();
    expect(toTimeMs('')).toBeNull();
    expect(toTimeMs(null)).toBeNull();
    expect(toTimeMs(42)).toBeNull();
  });
});

describe('timepoints', () => {
  it('reads the FUAM shape and turns fractions into percent', () => {
    const [point] = parseTimepoints(
      table([
        { '[Timepoint]': '2025-12-17T08:02:30', '[bg]': 0.25, '[int]': 0.125, '[cu]': 120, '[delay]': 0.5, '[rej]': 0.01, '[bgRej]': 0 },
      ])
    );
    expect(point.t).toBe(T);
    expect(point.backgroundPct).toBeCloseTo(25, 9);
    expect(point.interactivePct).toBeCloseTo(12.5, 9);
    expect(point.skuCuSeconds).toBe(120);
    expect(point.throttlePct).toBeCloseTo(50, 9);
  });

  it('reads the Capacity Metrics shape, where the timepoint keeps its table name', () => {
    const [point] = parseTimepoints(
      table([{ 'Timepoints[Timepoint]': '2026-11-12T10:00:30', '[bg]': 0.4, '[int]': 0.1, '[cu]': 240, '[delay]': 1.2 }])
    );
    expect(point.t).toBe(Date.UTC(2026, 10, 12, 10, 0, 30));
    expect(point.backgroundPct).toBeCloseTo(40, 9);
    expect(point.interactivePct).toBeCloseTo(10, 9);
    expect(point.skuCuSeconds).toBe(240);
    expect(point.throttlePct).toBeCloseTo(120, 9);
  });

  it('takes the clock of a Capacity Metrics model off, so a reading is in UTC', () => {
    const row = { 'Timepoints[Timepoint]': '2026-11-12T12:00:30', '[bg]': 0.4, '[int]': 0, '[cu]': 240, '[delay]': 0 };
    expect(parseTimepoints(table([row]), 2)[0].t).toBe(Date.UTC(2026, 10, 12, 10, 0, 30));
    expect(parseTimepoints(table([row]), -5.5)[0].t).toBe(Date.UTC(2026, 10, 12, 17, 30, 30));
    expect(parseTimepoints(table([row]))[0].t).toBe(Date.UTC(2026, 10, 12, 12, 0, 30));
  });

  it('takes the largest throttling indicator', () => {
    const [point] = parseTimepoints(
      table([{ '[Timepoint]': '2025-12-17T08:02:30', '[bg]': 0, '[int]': 0, '[cu]': 120, '[delay]': 0.2, '[rej]': 1.5, '[bgRej]': 0.3 }])
    );
    expect(point.throttlePct).toBeCloseTo(150, 9);
  });

  it('treats a blank value as no use and a blank SKU size as unknown', () => {
    const [point] = parseTimepoints(
      table([{ '[Timepoint]': '2025-12-17T08:02:30', '[bg]': null, '[int]': 0.1, '[cu]': null, '[delay]': null }])
    );
    expect(point.backgroundPct).toBe(0);
    expect(point.interactivePct).toBeCloseTo(10, 9);
    expect(point.skuCuSeconds).toBeNull();
    expect(point.throttlePct).toBe(0);
  });

  it('never goes below zero, and ignores a SKU size of zero', () => {
    const [point] = parseTimepoints(table([{ '[Timepoint]': '2025-12-17T08:02:30', '[bg]': -0.2, '[int]': 0, '[cu]': 0 }]));
    expect(point.backgroundPct).toBe(0);
    expect(point.skuCuSeconds).toBeNull();
  });

  it('puts a reading on the 30-second grid and drops rows without a readable time', () => {
    const points = parseTimepoints(
      table([
        { '[Timepoint]': '2025-12-17T08:02:41', '[bg]': 0.1 },
        { '[Timepoint]': null, '[bg]': 0.1 },
        { '[Timepoint]': 'x', '[bg]': 0.1 },
        { '[bg]': 0.1 },
      ])
    );
    expect(points).toHaveLength(1);
    expect(points[0].t).toBe(T);
  });
});

describe('capacities', () => {
  it('reads the Capacity Metrics Capacities table and prefers the region that is not "Default"', () => {
    const capacities = parseCapacities(
      table([
        {
          'Capacities[Capacity Id]': 'FAB1C015-0000-4000-8000-000000000015',
          'Capacities[State]': 'Active',
          'Capacities[Source]': 0,
          'Capacities[Region without default]': 'West US 3',
          'Capacities[Capacity name]': 'capacity001',
          'Capacities[SKU]': 'F64',
          'Capacities[Owners]': 'System Administrator',
          'Capacities[Region]': 'Default',
        },
        {
          'Capacities[Capacity Id]': 'FAB1C002-0000-4000-8000-000000000002',
          'Capacities[State]': 'Suspended',
          'Capacities[Capacity name]': 'Alpha',
          'Capacities[SKU]': 'F8',
          'Capacities[Region]': 'France Central',
        },
      ])
    );
    expect(capacities).toEqual([
      { id: 'FAB1C002-0000-4000-8000-000000000002', name: 'Alpha', sku: 'F8', region: 'France Central', state: 'Suspended' },
      { id: 'FAB1C015-0000-4000-8000-000000000015', name: 'capacity001', sku: 'F64', region: 'West US 3', state: 'Active' },
    ]);
  });

  it('reads the FUAM capacities table and skips the ones FUAM marks as deleted', () => {
    const capacities = parseCapacities(
      table([
        {
          'capacities[displayName]': 'capacity001',
          'capacities[CapacityId]': 'FAB1C015-0000-4000-8000-000000000015',
          'capacities[region]': 'West US 3',
          'capacities[sku]': 'F8',
          'capacities[state]': 'Active',
          'capacities[fuam_deleted]': false,
        },
        {
          'capacities[displayName]': 'gone',
          'capacities[CapacityId]': 'AAAAAAAA-0000-0000-0000-000000000000',
          'capacities[sku]': 'F2',
          'capacities[fuam_deleted]': true,
        },
      ])
    );
    expect(capacities).toEqual([
      { id: 'FAB1C015-0000-4000-8000-000000000015', name: 'capacity001', sku: 'F8', region: 'West US 3', state: 'Active' },
    ]);
  });

  it('lists each capacity once, falls back to the id for a missing name, and sorts by name', () => {
    const capacities = parseCapacities(
      table([
        { 'Capacities[Capacity Id]': 'BBBBBBBB-0000-0000-0000-000000000000', 'Capacities[Capacity name]': 'beta' },
        { 'Capacities[Capacity Id]': 'bbbbbbbb-0000-0000-0000-000000000000', 'Capacities[Capacity name]': 'beta again' },
        { 'Capacities[Capacity Id]': 'AAAAAAAA-0000-0000-0000-000000000000' },
        { 'Capacities[Capacity name]': 'no id' },
      ])
    );
    expect(capacities.map((capacity) => capacity.name)).toEqual(['AAAAAAAA-0000-0000-0000-000000000000', 'beta']);
    expect(capacities[1].sku).toBe('');
  });
});

describe('probes', () => {
  it('reads the newest timepoint, or null when there is none', () => {
    expect(parseNewestTimepoint(table([{ '[newest]': '2025-12-18T11:59:30' }]))).toBe(Date.UTC(2025, 11, 18, 11, 59, 30));
    expect(parseNewestTimepoint(table([{ '[newest]': null }]))).toBeNull();
    expect(parseNewestTimepoint({ columns: [], rows: [] })).toBeNull();
  });

  it('reads the date the Capacity Metrics calendar ends', () => {
    expect(parseCalendarEnd(table([{ '[lastDate]': '2026-05-22T00:00:00', '[lastTimepoint]': '2026-05-31T23:59:30' }]))).toBe('2026-05-22');
    expect(parseCalendarEnd(table([{ '[lastDate]': null, '[lastTimepoint]': '2026-05-31T23:59:30' }]))).toBe('2026-05-31');
    expect(parseCalendarEnd(table([{ '[lastDate]': null, '[lastTimepoint]': null }]))).toBeNull();
    expect(parseCalendarEnd({ columns: [], rows: [] })).toBeNull();
  });

  it('reads the UTC offset of the Capacity Metrics model, or null when it is not a usable number', () => {
    const offset = (value: unknown) => parseModelOffset(table([{ 'Selected UTC Offset[SelectedUTCOffset]': value }]));
    expect(offset('0')).toBe(0);
    expect(offset('2')).toBe(2);
    expect(offset('-5.5')).toBe(-5.5);
    expect(offset(' 14 ')).toBe(14);
    expect(offset(-12)).toBe(-12);
    expect(offset('15')).toBeNull();
    expect(offset('-13')).toBeNull();
    expect(offset('UTC+2')).toBeNull();
    expect(offset('')).toBeNull();
    expect(offset(null)).toBeNull();
    expect(parseModelOffset({ columns: [], rows: [] })).toBeNull();
    expect(parseModelOffset(table([{ '[UTC Offset]': 1 }]))).toBe(1);
  });
});
