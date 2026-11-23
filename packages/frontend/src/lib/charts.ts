import type { DataTable } from '@microsoft/fabric-visuals-core';

import { agentCounted, monthStatus } from '@/lib/chart-key';
import { getSku } from '@/lib/planner/constants';
import type { MonthView } from '@/lib/planner/month';
import type { CurveData, SensitivityRow } from '@/lib/planner/types';

export const SERIES = {
  baseline: 'Existing load',
  dax: 'DAX queries',
  agent: 'Data agent',
  planning: 'Planning day',
  capacity: '100% of capacity',
  ceiling: 'Planning ceiling',
} as const;

/** What a day of the month is, by its peak, and the lines drawn across them. */
export const MONTH_SERIES = {
  within: 'Within the ceiling',
  over: 'Above the ceiling',
  beyond: 'Over full capacity',
  capacity: '100% of capacity',
  ceiling: 'Planning ceiling',
  existing: 'Existing load alone',
} as const;

const percentColumn = { name: 'value', displayName: 'Utilization (% of capacity)', format: '0' };

const round1 = (value: number) => Math.round(value * 10) / 10;

/** Named datasets for `month.json`: one bar per day of a typical month, and the lines that tell what a bar means. */
export function monthData(view: MonthView): Record<string, DataTable> {
  const statusOf = (peakPct: number) => MONTH_SERIES[monthStatus(peakPct, view.ceilingPct)];
  const lines: unknown[][] = [
    [100, MONTH_SERIES.capacity],
    [view.ceilingPct, MONTH_SERIES.ceiling],
  ];
  if (view.existingPeakPct > 0) lines.push([round1(view.existingPeakPct), MONTH_SERIES.existing]);

  return {
    days: {
      columns: [
        { name: 'day', displayName: 'Day', format: '0' },
        { name: 'value', displayName: 'Peak utilization (% of capacity)', format: '0' },
        { name: 'series', displayName: 'Status' },
      ],
      rows: view.days.map((day) => [day.rank, round1(day.peakPct), statusOf(day.peakPct)]),
    },
    lines: {
      columns: [percentColumn, { name: 'series', displayName: 'Line' }],
      rows: lines,
    },
  };
}

/** Named datasets for `typical-day.json`. Values are percent of the selected capacity. */
export function typicalDayData(
  curve: CurveData,
  skuName: string,
  ceilingPct: number
): Record<string, DataTable> {
  const { cus } = getSku(skuName);
  const percent = (cu: number) => Math.round((cu / cus) * 1000) / 10;
  const columns = [
    { name: 'hour', displayName: 'Hour of day', format: '0' },
    percentColumn,
    { name: 'series', displayName: 'Source' },
    { name: 'order', displayName: 'Order' },
  ];

  // A band with no height still draws its outline on top of the stack, so a data agent that is not counted gets no band.
  const withAgent = agentCounted(curve);
  const stackRows: unknown[][] = [];
  const planningRows: unknown[][] = [];
  curve.hours.forEach((hour, i) => {
    stackRows.push([hour, percent(curve.baselineCu[i]), SERIES.baseline, 0]);
    stackRows.push([hour, percent(curve.interactiveCu[i]), SERIES.dax, 1]);
    if (withAgent) stackRows.push([hour, percent(curve.backgroundCu[i]), SERIES.agent, 2]);
    planningRows.push([hour, percent(curve.totalPlanningCu[i]), SERIES.planning, 3]);
  });
  // Close the day so the last bucket draws to the right edge.
  const last = curve.hours.length - 1;
  stackRows.push([24, percent(curve.baselineCu[last]), SERIES.baseline, 0]);
  stackRows.push([24, percent(curve.interactiveCu[last]), SERIES.dax, 1]);
  if (withAgent) stackRows.push([24, percent(curve.backgroundCu[last]), SERIES.agent, 2]);
  planningRows.push([24, percent(curve.totalPlanningCu[last]), SERIES.planning, 3]);

  return {
    stack: { columns, rows: stackRows },
    planning: { columns, rows: planningRows },
    thresholds: {
      columns: [percentColumn, { name: 'series', displayName: 'Threshold' }],
      rows: [
        [100, SERIES.capacity],
        [ceilingPct, SERIES.ceiling],
      ],
    },
  };
}

function points(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  return `${rounded > 0 ? '+' : ''}${rounded.toFixed(1)}`;
}

/** Named datasets for `sensitivity.json`. */
export function sensitivityData(
  rows: SensitivityRow[],
  swingPct: number
): Record<string, DataTable> {
  return {
    rows: {
      columns: [
        { name: 'label', displayName: 'Input' },
        { name: 'low', displayName: `Input −${swingPct}%`, format: '0.0' },
        { name: 'high', displayName: `Input +${swingPct}%`, format: '0.0' },
        { name: 'span', displayName: 'Range', format: '0.0' },
        { name: 'lowLabel', displayName: 'Low label' },
        { name: 'highLabel', displayName: 'High label' },
      ],
      rows: rows.map((r) => [
        r.label,
        r.lowDelta,
        r.highDelta,
        Math.abs(r.highDelta - r.lowDelta),
        points(r.lowDelta),
        points(r.highDelta),
      ]),
    },
    zero: {
      columns: [{ name: 'value', displayName: 'No change', format: '0' }],
      rows: [[0]],
    },
  };
}
