import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import type { SpikeReport } from '@/lib/planner/types';

import { ChartLegend, HourlyChart } from './LoadView';

const kept: SpikeReport = { mode: 'kept', count: 19, sharePct: 70.2, material: true, addedPct: 14.3 };
const avg = Array.from({ length: 24 }, (_, hour) => 10 + hour);
const p95 = avg.map((value) => value + 8);

describe('the chart of the existing load, when the baseline keeps the consumption of the spikes', () => {
  it('says in its legend that the bars hold the spread of the spikes, and that it is an assumption', () => {
    render(<ChartLegend days={10} sku="F64" spikes={kept} />);
    fireEvent.mouseEnter(screen.getByRole('button', { name: 'About Average utilization by hour' }));
    const tip = screen.getByRole('tooltip');
    expect(tip).toHaveTextContent('Calculated');
    expect(tip).toHaveTextContent('You chose to keep the consumption of the spikes');
    expect(tip).toHaveTextContent('an assumption, not a reading');
    expect(tip).not.toHaveTextContent('are left out of the hours');
  });

  it('says it of the busy-day line', () => {
    render(<ChartLegend days={10} sku="F64" spikes={kept} />);
    fireEvent.mouseEnter(screen.getByRole('button', { name: 'About Busy day (P95) by hour' }));
    expect(screen.getByRole('tooltip')).toHaveTextContent('that day’s own spread of the spikes');
  });

  it('says it of an hour that a pointer rests on', () => {
    const { container } = render(<HourlyChart avg={avg} p95={p95} sku="F64" days={10} spikes={kept} />);
    fireEvent.mouseEnter(container.querySelector('[data-explained="value"]')!);
    const tip = screen.getByRole('tooltip');
    expect(tip).toHaveTextContent('Calculated');
    expect(tip).toHaveTextContent('spread evenly over the 24 hours of each day');
  });

  it('is as it was when the spikes are left out', () => {
    const left = { ...kept, mode: 'left-out' as const };
    render(<ChartLegend days={10} sku="F64" spikes={left} />);
    fireEvent.mouseEnter(screen.getByRole('button', { name: 'About Average utilization by hour' }));
    const tip = screen.getByRole('tooltip');
    expect(tip).toHaveTextContent('Measured');
    expect(tip).toHaveTextContent('are left out of the hours, and counted');
    expect(tip).not.toHaveTextContent('You chose');
  });
});
