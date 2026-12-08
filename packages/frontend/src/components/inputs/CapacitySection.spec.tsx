import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import type { CapacityBaseline } from '@/lib/advisor/contracts';
import { defaultBaseline } from '@/lib/planner/scenario';
import type { Baseline, SpikeReport } from '@/lib/planner/types';

import { CapacitySection } from './CapacitySection';

const SPIKES: SpikeReport = { mode: 'left-out', count: 19, sharePct: 70.2, material: true, addedPct: 14.3 };
const SHARES = Array<number>(24).fill(90);
const IMPORTED: Baseline = { ...defaultBaseline(), preset: 'custom', hourlyPct: Array<number>(24).fill(20), backgroundSharePct: SHARES, spikes: SPIKES };

function renderSection(baseline: Baseline = IMPORTED) {
  const onChange = vi.fn();
  render(<CapacitySection baseline={baseline} onChange={onChange} onImport={() => undefined} imported={null} />);
  fireEvent.click(screen.getByRole('button', { name: /Hourly utilization/ }));
  return onChange;
}

describe('a load that was imported and then changed by hand', () => {
  it('stops saying that it holds or leaves out spikes, and what share of each hour is background use, since the hours they were said of are no longer the hours', () => {
    const onChange = renderSection();
    fireEvent.change(screen.getByLabelText('09:00'), { target: { value: '55' } });
    fireEvent.blur(screen.getByLabelText('09:00'));
    const next = onChange.mock.calls.at(-1)?.[0] as Baseline;
    expect(next.hourlyPct[9]).toBe(55);
    expect(next.spikes).toBeUndefined();
    expect(next.backgroundSharePct).toBeUndefined();
  });

  it('is the same for values pasted from a spreadsheet, and for a shape the admin picks', () => {
    const onChange = renderSection();
    fireEvent.change(screen.getByLabelText('Paste 24 values from a spreadsheet'), { target: { value: Array.from({ length: 24 }, () => 30).join(', ') } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply values' }));
    expect((onChange.mock.calls.at(-1)?.[0] as Baseline).spikes).toBeUndefined();
    expect((onChange.mock.calls.at(-1)?.[0] as Baseline).backgroundSharePct).toBeUndefined();
    fireEvent.click(screen.getByRole('radio', { name: 'Always on' }));
    expect((onChange.mock.calls.at(-1)?.[0] as Baseline).spikes).toBeUndefined();
    expect((onChange.mock.calls.at(-1)?.[0] as Baseline).backgroundSharePct).toBeUndefined();
  });

  it('keeps the notes when only the size of the capacity is changed: the hours are the same', () => {
    const onChange = renderSection();
    fireEvent.change(screen.getByLabelText('Current capacity'), { target: { value: 'F128' } });
    expect(onChange.mock.calls.at(-1)?.[0]).toMatchObject({ spikes: SPIKES, backgroundSharePct: SHARES });
  });
});

describe('the sentence under the import button', () => {
  const quality: CapacityBaseline['quality'] = {
    newestTimepoint: '2026-11-14T12:00:00.000Z',
    ageHours: 2,
    stale: false,
    coveragePct: 90,
    outliersExcluded: 19,
    throttledMinutes: 0,
    samplingSkuCu: 8,
    flags: ['outliers'],
  };

  it('says what the spikes hold of the consumption, when the load is the one that was imported', () => {
    const hourlyPct = IMPORTED.hourlyPct;
    render(
      <CapacitySection
        baseline={IMPORTED}
        onChange={() => undefined}
        onImport={() => undefined}
        imported={{ hourlyPct, info: { source: 'fuam', capacityName: 'Capacity', quality } as never }}
      />
    );
    expect(screen.getByText(/19 pause or resume spikes, holding 70.2% of the consumption of the days these figures are of, were left out, so the existing load is understated/)).toBeInTheDocument();
  });
});
