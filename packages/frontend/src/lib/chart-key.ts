/**
 * What the colours and lines of the day chart and the month chart stand for, as entries a key can show. The tones are
 * the planner's chart colours (`--color-*` in `global.css`), the ones the Vega specs in `queries/` repeat as hex.
 */
import { explainChartLine } from '@/lib/explain/forecast';
import type { Explanation } from '@/lib/explain/types';
import type { MonthView } from '@/lib/planner/month';
import { formatPct } from '@/lib/planner/format';
import type { CurveData } from '@/lib/planner/types';

export type KeyTone = 'baseline' | 'dax' | 'tokens' | 'planning' | 'capacity' | 'ceiling';

/** A patch of a bar or an area (the tint is how an area or a month's bar is drawn), or a line of a given style. */
export type KeySwatch = 'bar-tint' | 'solid' | 'dashed' | 'dotted';

export interface KeyEntry {
  label: string;
  /** The figure the entry carries, shown after the label and explained by a tooltip. */
  value?: string;
  tip?: Explanation;
  tone: KeyTone;
  swatch: KeySwatch;
}

export interface KeyGroup {
  title: string;
  entries: KeyEntry[];
}

/** The hex the specs use for each tone, so a test can hold the specs and the tokens to one palette. */
export const TONE_HEX: Record<KeyTone, string> = {
  baseline: '#7a8a9a',
  dax: '#19a39d',
  tokens: '#8b7cf0',
  planning: '#3b82f6',
  capacity: '#d13438',
  ceiling: '#c77700',
};

export type MonthStatus = 'within' | 'over' | 'beyond';

/** What a day of the month is, by its peak. */
export const monthStatus = (peakPct: number, ceilingPct: number): MonthStatus => (peakPct > 100 ? 'beyond' : peakPct > ceilingPct ? 'over' : 'within');

const MONTH_BARS: Record<MonthStatus, { label: string; tone: KeyTone }> = {
  within: { label: 'Within the ceiling', tone: 'dax' },
  over: { label: 'Above the ceiling', tone: 'ceiling' },
  beyond: { label: 'Over full capacity', tone: 'capacity' },
};

/** The statuses the bars have, and the lines drawn across them. */
export function monthKey(view: MonthView): KeyGroup[] {
  const present = new Set(view.days.map((day) => monthStatus(day.peakPct, view.ceilingPct)));
  const bars: KeyEntry[] = (['within', 'over', 'beyond'] as const)
    .filter((status) => present.has(status))
    .map((status) => ({ ...MONTH_BARS[status], swatch: 'bar-tint' as const }));
  const lines: KeyEntry[] = [
    { label: 'Full capacity', value: '100%', tone: 'capacity', swatch: 'dashed', tip: explainChartLine('capacity', { sku: view.sku }) },
    { label: 'Planning ceiling', value: formatPct(view.ceilingPct), tone: 'ceiling', swatch: 'dashed', tip: explainChartLine('ceiling', { sku: view.sku, pct: view.ceilingPct }) },
  ];
  if (view.existingPeakPct > 0) {
    lines.push({
      label: 'Existing load alone',
      value: formatPct(view.existingPeakPct),
      tone: 'baseline',
      swatch: 'dotted',
      tip: explainChartLine('existing', { sku: view.sku, pct: view.existingPeakPct }),
    });
  }
  return [
    { title: 'Bars', entries: bars },
    { title: 'Lines', entries: lines },
  ];
}

/** Whether the plan counts a data agent. Only then has the day chart a band for it, and a key entry. */
export function agentCounted(curve: CurveData): boolean {
  return curve.backgroundCu.some((value) => value > 0);
}

/** The sources stacked in the day chart, and the lines drawn across it. */
export function dayKey(input: { curve: CurveData; sku: string; ceilingPct: number; percentile: number }): KeyGroup[] {
  const { curve, sku, ceilingPct, percentile } = input;
  const areas: KeyEntry[] = [
    { label: 'Existing load', tone: 'baseline', swatch: 'bar-tint' },
    { label: 'DAX queries', tone: 'dax', swatch: 'bar-tint' },
    ...(agentCounted(curve) ? [{ label: 'Data agent', tone: 'tokens' as const, swatch: 'bar-tint' as const }] : []),
  ];
  return [
    { title: 'Areas', entries: areas },
    {
      title: 'Lines',
      entries: [
        { label: 'Planning day', value: `P${Math.round(percentile * 100)}`, tone: 'planning', swatch: 'solid', tip: explainChartLine('planning', { sku }) },
        { label: 'Full capacity', value: '100%', tone: 'capacity', swatch: 'dashed', tip: explainChartLine('capacity', { sku }) },
        { label: 'Planning ceiling', value: formatPct(ceilingPct), tone: 'ceiling', swatch: 'dashed', tip: explainChartLine('ceiling', { sku, pct: ceilingPct }) },
      ],
    },
  ];
}
