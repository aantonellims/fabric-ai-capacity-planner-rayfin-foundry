import {
  DEFAULT_BACKGROUND_SHARE_PCT,
  TIMEPOINT_SECONDS,
  TIMEPOINTS_PER_DAY,
  TIMEPOINTS_PER_HOUR,
  getSku,
} from './constants';
import type { Baseline, BaselinePreset } from './types';

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function circularDistance(a: number, b: number): number {
  const d = Math.abs(a - b) % 24;
  return Math.min(d, 24 - d);
}

/** Smooth 24-hour utilization curve that hits the requested average and peak. */
export function presetHourly(
  preset: BaselinePreset,
  avgPct: number,
  peakPct: number
): number[] {
  if (preset === 'none') return Array<number>(24).fill(0);
  if (preset === 'flat' || preset === 'custom' || peakPct <= avgPct) {
    return Array<number>(24).fill(round1(avgPct));
  }

  const center = preset === 'night' ? 2 : 11;
  const raw = Array.from({ length: 24 }, (_, hour) => {
    const distance = circularDistance(hour + 0.5, center);
    return Math.exp(-0.5 * (distance / 3.2) ** 2);
  });
  const max = Math.max(...raw);
  const shape = raw.map((value) => value / max);
  const mean = shape.reduce((sum, value) => sum + value, 0) / 24;

  let low = (avgPct - peakPct * mean) / (1 - mean);
  let top = peakPct;
  if (low < 0) {
    low = 0;
    top = avgPct / mean;
  }
  return shape.map((s) => round1(low + (top - low) * s));
}

/** Existing load in absolute CU seconds per 30-second timepoint, interpolated between hours. */
export function baselineSeries(baseline: Baseline): Float64Array {
  return interpolateHours(baseline.hourlyPct, getSku(baseline.currentSku).cus * TIMEPOINT_SECONDS * (1 + baseline.growthPct / 100), 100);
}

/**
 * The background part of the existing load, in CU seconds per timepoint: what `baselineSeries` holds times the share
 * of background use of each hour (half where it is not known, as for a load entered by hand).
 */
export function baselineBackgroundSeries(baseline: Baseline): Float64Array {
  const share = baseline.backgroundSharePct ?? Array<number>(24).fill(DEFAULT_BACKGROUND_SHARE_PCT);
  const total = baselineSeries(baseline);
  const background = interpolateHours(share, 1, 100);
  for (let t = 0; t < total.length; t += 1) background[t] = Math.min(Math.max(background[t], 0), 1) * total[t];
  return background;
}

/** Twenty-four hourly values, each at the middle of its hour, interpolated to one value per timepoint and scaled. */
function interpolateHours(hourly: readonly number[], scale: number, per: number): Float64Array {
  const out = new Float64Array(TIMEPOINTS_PER_DAY);
  for (let t = 0; t < TIMEPOINTS_PER_DAY; t += 1) {
    // Each hourly value sits at the middle of its hour.
    const position = (t + 0.5) / TIMEPOINTS_PER_HOUR - 0.5;
    const lower = Math.floor(position);
    const fraction = position - lower;
    const a = hourly[(lower + 24) % 24] ?? 0;
    const b = hourly[(lower + 25) % 24] ?? 0;
    out[t] = ((a + (b - a) * fraction) / per) * scale;
  }
  return out;
}

export type HourlyParseResult =
  | { ok: true; values: number[] }
  | { ok: false; error: string };

/** Accepts 24 values, or 24 "hour value" pairs, separated by commas, tabs, spaces or new lines. */
export function parseHourlyValues(text: string): HourlyParseResult {
  const tokens = text
    .split(/[\s,;]+/)
    .map((token) => token.replace('%', '').trim())
    .filter((token) => token.length > 0);
  const numbers = tokens.map(Number);
  if (numbers.some((n) => !Number.isFinite(n))) {
    return { ok: false, error: 'Only numbers are allowed (for example 35 or 35%).' };
  }

  let values: number[] | null = null;
  if (numbers.length === 24) {
    values = numbers;
  } else if (numbers.length === 48) {
    const byHour = new Array<number | undefined>(24).fill(undefined);
    for (let i = 0; i < 48; i += 2) {
      const hour = numbers[i];
      if (!Number.isInteger(hour) || hour < 0 || hour > 23 || byHour[hour] !== undefined) {
        return { ok: false, error: 'Hour/value pairs need each hour from 0 to 23 exactly once.' };
      }
      byHour[hour] = numbers[i + 1];
    }
    values = byHour as number[];
  }

  if (!values) {
    return { ok: false, error: `Expected 24 hourly values, found ${numbers.length}.` };
  }
  if (values.some((value) => value < 0 || value > 1000)) {
    return { ok: false, error: 'Utilization values must be between 0 and 1000 percent.' };
  }
  return { ok: true, values: values.map(round1) };
}

export function averagePct(hourly: number[]): number {
  return hourly.reduce((sum, value) => sum + value, 0) / (hourly.length || 1);
}
