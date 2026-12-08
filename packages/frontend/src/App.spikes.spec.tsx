import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import App from '@/App';
import { forgetEventsConnection } from '@/hooks/use-events-connection';
import { fetchEventsConnection } from '@/lib/flow/events-source';
import { baselineWithDays, fakeFlowServices } from '@/test/fake-flow';
import { scaled } from '@/test/timing';

// Charts are verified in the browser; here they only need to mount.
vi.mock('@microsoft/fabric-visuals', () => ({
  VegaVisual: () => <div data-testid="chart" />,
  useCssTheme: () => ({}),
}));

const SLOW = { timeout: scaled(20_000) };
const step = (number: number) => screen.getByRole('region', { name: new RegExp(`^Step ${number}:`) });

afterEach(() => {
  vi.mocked(fetchEventsConnection).mockReset();
  forgetEventsConnection();
});

/**
 * A reading whose every day ends with one reading far above 500% of the capacity, what a capacity paused each night is
 * billed for the consumption it still held: 10 of them in the 10 working days, and most of their consumption.
 */
function pausedEveryNight(request: { capacityName: string; sku: string }) {
  const whole = baselineWithDays({ capacityName: request.capacityName, currentSku: request.sku });
  const cells = whole.hourlyCells!;
  const last = (index: number) => index % 24 === 23;
  return {
    ...whole,
    hourlyCells: { ...cells, spikes: cells.values.map((_, index) => (last(index) ? 600 : 0)), spikeCount: cells.values.map((_, index) => (last(index) ? 1 : 0)) },
    quality: { ...whole.quality, outliersExcluded: 14, flags: ['outliers'] },
  };
}

describe('a capacity that is paused every night', () => {
  it('has the spikes of the days picked and their share said in step 2, a baseline that keeps their consumption offered, and the forecast saying which it used', async () => {
    const readLoad = vi.fn(async (request: Parameters<ReturnType<typeof fakeFlowServices>['readLoad']>[0]) => ({ ok: true as const, baseline: pausedEveryNight(request) }));
    render(<App flowServices={fakeFlowServices({ readLoad })} />);
    fireEvent.click(await screen.findByRole('checkbox', { name: /Sales/ }));

    // Step 2: the working days hold 10 of the 14 spikes, and most of their consumption.
    const notice = await within(step(2)).findByRole('group', { name: 'Spikes in the days picked' });
    expect(notice).toHaveTextContent(/^10 spikes left out hold \d+\.\d% of the consumption of the days picked\./);
    expect(notice).toHaveTextContent('The existing load is understated by about that share.');
    const baselines = within(step(2)).getByRole('group', { name: 'Baseline for the spikes' });
    expect(within(baselines).getByRole('radio', { name: 'Leave them out (as read)' })).toBeChecked();
    // The chips still say how many were left out of the whole reading.
    expect(within(step(2)).getByText('14 spikes excluded')).toBeInTheDocument();

    // The usage of step 3 gives a forecast, which says that the load is understated.
    fireEvent.change(within(step(3)).getByLabelText('People using it per day'), { target: { value: '200' } });
    fireEvent.change(within(step(3)).getByLabelText('Questions per person per day'), { target: { value: '8' } });
    expect((await screen.findAllByText(/The existing load leaves out 10 pause or resume spikes/, undefined, SLOW)).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/understated by about that share/).length).toBeGreaterThan(0);

    // The admin keeps their consumption: step 2 says so, and so does the forecast, which is made again.
    fireEvent.click(within(baselines).getByRole('radio', { name: 'Keep their consumption' }));
    expect(within(step(2)).getByRole('group', { name: 'Spikes in the days picked' })).toHaveTextContent('the baseline keeps it, spread over the 24 hours of the day each was read in.');
    // The chart of step 2 is of that baseline, and its legend says so rather than that the spikes are left out of the hours.
    const legend = within(step(2)).getByRole('button', { name: 'About Average utilization by hour' });
    fireEvent.mouseEnter(legend);
    expect(screen.getByRole('tooltip')).toHaveTextContent('You chose to keep the consumption of the spikes');
    fireEvent.mouseLeave(legend);
    await waitFor(() => expect(screen.queryAllByText(/The existing load leaves out 10 pause or resume spikes/)).toHaveLength(0), SLOW);
    expect((await screen.findAllByText(/The existing load keeps the consumption of 10 pause or resume spikes/, undefined, SLOW)).length).toBeGreaterThan(0);

    // Back to the baseline as read.
    fireEvent.click(within(step(2)).getByRole('radio', { name: 'Leave them out (as read)' }));
    expect((await screen.findAllByText(/The existing load leaves out 10 pause or resume spikes/, undefined, SLOW)).length).toBeGreaterThan(0);
  }, scaled(60_000));

  it('keeps the other days’ spikes out of the share: the weekend holds 4 of them', async () => {
    const readLoad = vi.fn(async (request: Parameters<ReturnType<typeof fakeFlowServices>['readLoad']>[0]) => ({ ok: true as const, baseline: pausedEveryNight(request) }));
    render(<App flowServices={fakeFlowServices({ readLoad })} />);
    fireEvent.click(await screen.findByRole('checkbox', { name: /Sales/ }));
    const days = await within(step(2)).findByRole('group', { name: 'Days of the history' });
    fireEvent.click(within(days).getByRole('button', { name: 'Weekend' }));
    const notice = await within(step(2)).findByRole('group', { name: 'Spikes in the days picked' });
    expect(notice).toHaveTextContent(/^4 spikes left out hold \d+\.\d% of the consumption of the days picked\./);
  }, scaled(30_000));
});
