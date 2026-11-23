import { describe, expect, it } from 'vitest';

import {
  achievedMix,
  clampQueries,
  DEFAULT_PROBE_SETTINGS,
  MAX_TEST_QUERIES,
  MIN_TEST_QUERIES,
  mixLabel,
  mixOf,
  mixText,
  normalizeMix,
  requestOf,
  sanitizeSettings,
  settingsSentence,
} from './probe-settings';

describe('the number of test queries', () => {
  it('is a whole number within the bounds, and the default for what is not a number', () => {
    expect(clampQueries(24)).toBe(24);
    expect(clampQueries(2)).toBe(MIN_TEST_QUERIES);
    expect(clampQueries(5000)).toBe(MAX_TEST_QUERIES);
    expect(clampQueries(18.6)).toBe(19);
    expect(clampQueries('30')).toBe(30);
    expect(clampQueries('many')).toBe(DEFAULT_PROBE_SETTINGS.queries);
    expect(clampQueries(Number.NaN)).toBe(DEFAULT_PROBE_SETTINGS.queries);
  });
});

describe('the complexity mix', () => {
  it('adds up to exactly 100, whole numbers, with the largest remainders rounded up', () => {
    expect(normalizeMix({ simple: 1, medium: 1, complex: 1 })).toEqual({ simple: 34, medium: 33, complex: 33 });
    expect(normalizeMix({ simple: 50, medium: 30, complex: 20 })).toEqual({ simple: 50, medium: 30, complex: 20 });
    expect(normalizeMix({ simple: 2, medium: 0, complex: 1 })).toEqual({ simple: 67, medium: 0, complex: 33 });
    expect(normalizeMix({ complex: 7 })).toEqual({ simple: 0, medium: 0, complex: 100 });
  });

  it('is nothing when no class has a share', () => {
    expect(normalizeMix({ simple: 0, medium: 0, complex: 0 })).toBeNull();
    expect(normalizeMix({ simple: -5, medium: Number.NaN })).toBeNull();
  });

  it('follows the preset, or a custom mix scaled to 100, or the balanced mix when a custom one is empty', () => {
    expect(mixOf(DEFAULT_PROBE_SETTINGS)).toEqual({ simple: 40, medium: 40, complex: 20 });
    expect(mixOf({ ...DEFAULT_PROBE_SETTINGS, preset: 'only-complex' })).toEqual({ simple: 0, medium: 0, complex: 100 });
    expect(mixOf({ ...DEFAULT_PROBE_SETTINGS, preset: 'mostly-simple' })).toEqual({ simple: 70, medium: 25, complex: 5 });
    expect(mixOf({ ...DEFAULT_PROBE_SETTINGS, preset: 'custom', custom: { simple: 10, medium: 10, complex: 30 } })).toEqual({ simple: 20, medium: 20, complex: 60 });
    expect(mixOf({ ...DEFAULT_PROBE_SETTINGS, preset: 'custom', custom: { simple: 0, medium: 0, complex: 0 } })).toEqual({ simple: 40, medium: 40, complex: 20 });
  });

  it('says itself in words, leaving out a class with no share', () => {
    expect(mixText({ simple: 40, medium: 40, complex: 20 })).toBe('40% simple, 40% medium, 20% complex');
    expect(mixText({ simple: 0, medium: 0, complex: 100 })).toBe('100% complex');
    expect(mixLabel({ ...DEFAULT_PROBE_SETTINGS, preset: 'only-complex' })).toBe('Only complex: 100% complex');
    expect(mixLabel({ ...DEFAULT_PROBE_SETTINGS, preset: 'custom', custom: { simple: 1, medium: 1, complex: 2 } })).toBe('Custom: 25% simple, 25% medium, 50% complex');
  });

  it('is what the plan request and the message to the advisor carry', () => {
    expect(requestOf({ queries: 48, preset: 'mostly-complex', custom: DEFAULT_PROBE_SETTINGS.custom })).toEqual({ targetQueries: 48, complexityMix: { simple: 10, medium: 30, complex: 60 } });
    expect(settingsSentence({ ...DEFAULT_PROBE_SETTINGS, queries: 12 })).toBe('Run 12 test queries with this mix of complexity: 40% simple, 40% medium, 20% complex.');
  });

  it('is read from what the plan planned, by executions', () => {
    expect(
      achievedMix([
        { complexity: 'simple', executions: 10 },
        { complexity: 'medium', executions: 10 },
        { complexity: 'complex', executions: 4 },
      ])
    ).toEqual({ simple: 42, medium: 42, complex: 16 });
    expect(achievedMix([{ executions: 3 }])).toBeNull();
    expect(achievedMix([])).toBeNull();
  });
});

describe('settings from outside', () => {
  it('fall back to the defaults for what is not valid', () => {
    expect(sanitizeSettings(null)).toEqual(DEFAULT_PROBE_SETTINGS);
    expect(sanitizeSettings({ queries: 'x', preset: 'nonsense', custom: { simple: 'a' } })).toEqual(DEFAULT_PROBE_SETTINGS);
    expect(sanitizeSettings({ queries: 40, preset: 'custom', custom: { simple: 10, medium: 20, complex: 70 } })).toEqual({ queries: 40, preset: 'custom', custom: { simple: 10, medium: 20, complex: 70 } });
  });
});
