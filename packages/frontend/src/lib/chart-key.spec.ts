import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import type { MonthView } from '@/lib/planner/month';
import type { CurveData } from '@/lib/planner/types';
import monthChart from '@/queries/month.json?raw';
import dayChart from '@/queries/typical-day.json?raw';

import { TONE_HEX, dayKey, monthKey, monthStatus, type KeyEntry, type KeyTone } from './chart-key';
import { MONTH_SERIES, SERIES, monthData, typicalDayData } from './charts';

// The stylesheet is read as it is: the test runner does not hand its text to an import.
const css = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '..', 'global.css'), 'utf8');

const view = (peaks: number[], over: Partial<MonthView> = {}): MonthView => ({
  sku: 'F16',
  days: peaks.map((peakPct, index) => ({ rank: index + 1, peakPct })),
  existingPeakPct: 40,
  ceilingPct: 80,
  overCeilingDays: 0,
  delayedDays: 0,
  rejectedDays: 0,
  ...over,
});

const curve = (backgroundCu: number[]): CurveData => ({
  hours: backgroundCu.map((_, hour) => hour),
  baselineCu: backgroundCu.map(() => 2),
  interactiveCu: backgroundCu.map(() => 1),
  backgroundCu,
  totalPlanningCu: backgroundCu.map(() => 4),
});

const labels = (entries: KeyEntry[]) => entries.map((entry) => entry.label);

describe('monthStatus', () => {
  it('calls a day by its peak: within the ceiling, above it, or above the whole capacity', () => {
    expect(monthStatus(80, 80)).toBe('within');
    expect(monthStatus(80.1, 80)).toBe('over');
    expect(monthStatus(100, 80)).toBe('over');
    expect(monthStatus(100.1, 80)).toBe('beyond');
  });
});

describe('the key of the month chart', () => {
  it('lists the bars the chart has, and only those', () => {
    const [bars] = monthKey(view([120, 90, 70]));
    expect(bars.title).toBe('Bars');
    expect(labels(bars.entries)).toEqual(['Within the ceiling', 'Above the ceiling', 'Over full capacity']);
    expect(labels(monthKey(view([60, 70]))[0].entries)).toEqual(['Within the ceiling']);
    expect(labels(monthKey(view([120, 130]))[0].entries)).toEqual(['Over full capacity']);
  });

  it('draws the lines across them: the full capacity, the ceiling and the existing load alone, with their figures', () => {
    const [, lines] = monthKey(view([120, 90, 70]));
    expect(lines.entries.map((entry) => [entry.label, entry.value, entry.swatch])).toEqual([
      ['Full capacity', '100%', 'dashed'],
      ['Planning ceiling', '80%', 'dashed'],
      ['Existing load alone', '40%', 'dotted'],
    ]);
    expect(lines.entries.every((entry) => entry.tip !== undefined)).toBe(true);
    expect(labels(monthKey(view([70], { existingPeakPct: 0 }))[1].entries)).toEqual(['Full capacity', 'Planning ceiling']);
  });

  it('never gives a bar and a line of one colour the same look, so a day above the ceiling is not the ceiling', () => {
    const entries = monthKey(view([120, 90, 70])).flatMap((group) => group.entries);
    expect(new Set(labels(entries)).size).toBe(entries.length);
    const looks = entries.map((entry) => `${entry.tone}/${entry.swatch}`);
    expect(new Set(looks).size).toBe(entries.length);
    const ceiling = entries.filter((entry) => entry.tone === 'ceiling');
    expect(ceiling.map((entry) => entry.swatch).sort()).toEqual(['bar-tint', 'dashed']);
  });
});

describe('the key of the day chart', () => {
  const input = { sku: 'F16', ceilingPct: 80, percentile: 0.95 };

  it('lists the areas stacked in the chart, with the data agent only when the plan counts it', () => {
    const [without] = dayKey({ ...input, curve: curve([0, 0, 0]) });
    expect(labels(without.entries)).toEqual(['Existing load', 'DAX queries']);
    const [counted] = dayKey({ ...input, curve: curve([0, 0.5, 0]) });
    expect(labels(counted.entries)).toEqual(['Existing load', 'DAX queries', 'Data agent']);
  });

  it('names the planning day after the percentile the plan is made for, and draws the capacity and the ceiling', () => {
    const [, lines] = dayKey({ ...input, curve: curve([0]) });
    expect(lines.entries.map((entry) => [entry.label, entry.value, entry.swatch])).toEqual([
      ['Planning day', 'P95', 'solid'],
      ['Full capacity', '100%', 'dashed'],
      ['Planning ceiling', '80%', 'dashed'],
    ]);
    expect(dayKey({ ...input, percentile: 0.9, curve: curve([0]) })[1].entries[0].value).toBe('P90');
  });
});

describe('the data of the day chart', () => {
  const sources = (backgroundCu: number[]) => [...new Set(typicalDayData(curve(backgroundCu), 'F16', 80).stack.rows.map((row) => row[2]))];

  it('stacks the data agent only when the plan counts it, as a band with no height still draws an outline', () => {
    expect(sources([0, 0, 0])).toEqual([SERIES.baseline, SERIES.dax]);
    expect(sources([0, 0.5, 0])).toEqual([SERIES.baseline, SERIES.dax, SERIES.agent]);
  });

  it('draws exactly the areas the key lists', () => {
    for (const backgroundCu of [[0, 0, 0], [0, 0.5, 0]]) {
      const [areas] = dayKey({ curve: curve(backgroundCu), sku: 'F16', ceilingPct: 80, percentile: 0.95 });
      expect(labels(areas.entries)).toEqual(sources(backgroundCu));
    }
  });
});

describe('the palette', () => {
  const TOKEN: Record<KeyTone, string> = {
    baseline: '--color-series-baseline',
    dax: '--color-series-dax',
    tokens: '--color-series-tokens',
    planning: '--color-series-planning',
    capacity: '--color-capacity',
    ceiling: '--color-ceiling',
  };
  const tokenOf = (name: string) => new RegExp(`${name}:\\s*(#[0-9a-fA-F]{6})`).exec(css)?.[1].toLowerCase();

  it('is one: the key, the chart specs and the colour tokens use the same hex for each tone', () => {
    for (const tone of Object.keys(TONE_HEX) as KeyTone[]) {
      expect(tokenOf(TOKEN[tone]), `${tone} in global.css`).toBe(TONE_HEX[tone]);
    }
    // The charts name their colours in the specs, which cannot read a CSS variable.
    for (const tone of ['baseline', 'dax', 'tokens', 'planning', 'capacity', 'ceiling'] as const) {
      expect(dayChart, `${tone} in the day chart`).toContain(TONE_HEX[tone]);
    }
    for (const tone of ['baseline', 'dax', 'capacity', 'ceiling'] as const) {
      expect(monthChart, `${tone} in the month chart`).toContain(TONE_HEX[tone]);
    }
  });

  it('names the bars the same in the key, in the chart’s data and in its spec', () => {
    const [bars] = monthKey(view([120, 90, 70]));
    expect(labels(bars.entries)).toEqual([MONTH_SERIES.within, MONTH_SERIES.over, MONTH_SERIES.beyond]);
    // The data feeds the spec's scales: a series the spec does not list would be drawn with no colour.
    for (const name of Object.values(MONTH_SERIES)) expect(monthChart, name).toContain(`"${name}"`);
    const data = monthData(view([120, 90, 70]));
    expect(new Set(data.days.rows.map((row) => row[2]))).toEqual(new Set([MONTH_SERIES.within, MONTH_SERIES.over, MONTH_SERIES.beyond]));
    expect(data.lines.rows.map((row) => row[1])).toEqual([MONTH_SERIES.capacity, MONTH_SERIES.ceiling, MONTH_SERIES.existing]);
  });

  it('leaves the charts without a legend of their own: the key says it in words, and never cuts it short', () => {
    // Every colour and dash encoding of every layer says `legend: null`: a legend left on one layer would come back.
    const channels = ['color', 'strokeDash'];
    const legends = (node: unknown): unknown[] => {
      if (Array.isArray(node)) return node.flatMap(legends);
      if (node === null || typeof node !== 'object') return [];
      const record = node as Record<string, unknown>;
      const own = channels.flatMap((channel) => {
        const encoding = record[channel];
        return encoding !== null && typeof encoding === 'object' && 'field' in encoding ? [(encoding as Record<string, unknown>).legend] : [];
      });
      return [...own, ...Object.values(record).flatMap(legends)];
    };
    for (const spec of [dayChart, monthChart]) {
      const found = legends(JSON.parse(spec));
      expect(found.length).toBeGreaterThan(0);
      expect(found.every((legend) => legend === null)).toBe(true);
    }
  });
});
