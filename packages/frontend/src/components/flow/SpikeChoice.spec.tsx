import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { DEFAULT_DAY_CHOICE, type DayChoice } from '@/lib/advisor/baseline';
import type { SpikeReport } from '@/lib/planner/types';

import { SpikeChoice } from './SpikeChoice';

const spikes = (over: Partial<SpikeReport> = {}): SpikeReport => ({ mode: 'left-out', count: 19, sharePct: 70.24, material: true, addedPct: 14.3, ...over });

function renderChoice(report: SpikeReport | null, choice: DayChoice = DEFAULT_DAY_CHOICE) {
  const onChange = vi.fn();
  const view = render(<SpikeChoice spikes={report} choice={choice} sku="F8" onChange={onChange} />);
  return { onChange, ...view };
}

describe('the choice of baseline for the spikes of the days picked', () => {
  it('shows nothing when the days picked hold no spike, or the reading does not record them', () => {
    expect(renderChoice(null).container).toBeEmptyDOMElement();
    expect(renderChoice(spikes({ count: 0, sharePct: 0, material: false, addedPct: 0 })).container).toBeEmptyDOMElement();
  });

  it('says how many spikes were left out and what share of the consumption of the days picked they hold, and that the load is understated', () => {
    renderChoice(spikes());
    const group = screen.getByRole('group', { name: 'Spikes in the days picked' });
    expect(group).toHaveTextContent('19 spikes left out hold 70.2% of the consumption of the days picked.');
    expect(group).toHaveTextContent('The existing load is understated by about that share.');
  });

  it('offers both baselines side by side, the one that leaves them out chosen by default', () => {
    renderChoice(spikes());
    const baselines = screen.getByRole('group', { name: 'Baseline for the spikes' });
    const left = within(baselines).getByRole('radio', { name: 'Leave them out (as read)' });
    const kept = within(baselines).getByRole('radio', { name: 'Keep their consumption' });
    expect(left).toBeChecked();
    expect(kept).not.toBeChecked();
    expect(screen.getByRole('group', { name: 'Spikes in the days picked' })).toHaveTextContent('Keeping their consumption would add about 14.3 points to an average hour of these days.');
  });

  it('asks for the baseline that keeps their consumption without touching the days picked', () => {
    const picked: DayChoice = { mode: 'average', average: ['2026-11-03', '2026-11-04'], one: null };
    const { onChange } = renderChoice(spikes(), picked);
    fireEvent.click(screen.getByRole('radio', { name: 'Keep their consumption' }));
    expect(onChange).toHaveBeenCalledWith({ ...picked, spikes: 'kept' });
  });

  it('takes it back to the baseline as read', () => {
    const { onChange } = renderChoice(spikes({ mode: 'kept' }), { ...DEFAULT_DAY_CHOICE, spikes: 'kept' });
    expect(screen.getByRole('radio', { name: 'Keep their consumption' })).toBeChecked();
    fireEvent.click(screen.getByRole('radio', { name: 'Leave them out (as read)' }));
    expect(onChange).toHaveBeenCalledWith({ ...DEFAULT_DAY_CHOICE, spikes: 'left-out' });
  });

  it('says what the baseline keeps, and by how much it raises an hour, when it keeps their consumption', () => {
    renderChoice(spikes({ mode: 'kept' }), { ...DEFAULT_DAY_CHOICE, spikes: 'kept' });
    const group = screen.getByRole('group', { name: 'Spikes in the days picked' });
    expect(group).toHaveTextContent('19 spikes hold 70.2% of the consumption of the days picked: the baseline keeps it, spread over the 24 hours of the day each was read in.');
    expect(group).toHaveTextContent('Their consumption adds about 14.3 points to an average hour of these days.');
    expect(group).not.toHaveTextContent('understated');
  });

  it('says a small share without asking for a choice: it does not move the plan', () => {
    renderChoice(spikes({ count: 1, sharePct: 4.25, material: false, addedPct: 0.8 }));
    expect(screen.getByRole('group', { name: 'Spikes in the days picked' })).toHaveTextContent('1 spike left out holds 4.3% of the consumption of the days picked.');
    expect(screen.queryByRole('group', { name: 'Baseline for the spikes' })).toBeNull();
    expect(screen.getByRole('group', { name: 'Spikes in the days picked' })).not.toHaveTextContent('understated');
  });

  it('keeps the choice in view when a small share has it on, so it can be taken back', () => {
    renderChoice(spikes({ mode: 'kept', count: 1, sharePct: 4.25, material: false, addedPct: 0.8 }), { ...DEFAULT_DAY_CHOICE, spikes: 'kept' });
    expect(screen.getByRole('radio', { name: 'Keep their consumption' })).toBeChecked();
  });

  it('explains itself: the method and its assumption, in the tip beside it', () => {
    renderChoice(spikes());
    expect(screen.getByRole('button', { name: 'About Baseline for the spikes' })).toBeInTheDocument();
  });
});
