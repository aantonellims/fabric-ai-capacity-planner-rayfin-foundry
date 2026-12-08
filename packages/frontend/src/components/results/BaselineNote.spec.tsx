import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { confidenceOf } from '@/lib/flow/confidence';
import { buildPlan } from '@/lib/planner/plan';
import { buildSimulationRequest, defaultScenario } from '@/lib/planner/scenario';
import { simulateAll } from '@/lib/planner/simulate';
import type { Scenario, SpikeReport } from '@/lib/planner/types';

import { AssumptionsCard } from './AssumptionsCard';
import { DayChart, MonthChart } from './Charts';
import { VerdictBanner } from './VerdictBanner';

// Charts are verified in the browser; here they only need to mount.
vi.mock('@microsoft/fabric-visuals', () => ({
  VegaVisual: () => <div data-testid="chart" />,
  useCssTheme: () => ({}),
}));

/**
 * The forecast, the charts and the card of what it rests on say which baseline the existing load is, when the days it was
 * read from hold readings above 500% of the capacity: left out, or kept, and the share of the days' consumption they hold.
 */
const base = { ...defaultScenario(), policy: { ...defaultScenario().policy, runs: 30 } };
const plan = buildPlan(base, simulateAll(buildSimulationRequest(base)));
const spikes = (over: Partial<SpikeReport> = {}): SpikeReport => ({ mode: 'left-out', count: 19, sharePct: 70.24, material: true, addedPct: 14.3, ...over });
const withSpikes = (note?: SpikeReport): Scenario => ({ ...base, baseline: { ...base.baseline, ...(note ? { spikes: note } : {}) } });
const confidence = confidenceOf({
  load: { kind: 'read', source: 'fuam', stale: false, sparse: false, windowDays: 14 },
  agent: { kind: 'history', requests: 205, agents: 4, thin: false },
  dax: { kind: 'history', queries: 156, thin: false, burst: false },
});

const banner = (scenario: Scenario) => render(<VerdictBanner scenario={scenario} plan={plan} pending={false} confidence={confidence} onCalibrate={() => undefined} />);

describe('the verdict, on the baseline of the existing load', () => {
  it('says that the spikes are left out and the load understated, with their share, and where to keep their consumption', () => {
    banner(withSpikes(spikes()));
    const note = screen.getByText(/The existing load leaves out 19 pause or resume spikes/);
    expect(note).toHaveTextContent('Existing load.');
    expect(note).toHaveTextContent('hold 70.2% of the consumption of the days the existing load was read from');
    expect(note).toHaveTextContent('understated by about that share');
    expect(note).toHaveTextContent('When the load is read in step 2, a baseline that keeps that consumption is offered');
    expect(screen.getByRole('button', { name: 'About the baseline for the spikes' })).toBeInTheDocument();
  });

  it('says that the baseline keeps their consumption when it does', () => {
    banner(withSpikes(spikes({ mode: 'kept' })));
    const note = screen.getByText(/The existing load keeps the consumption of 19 pause or resume spikes/);
    expect(note).toHaveTextContent('spread over the 24 hours of the day each was read in');
    expect(note).not.toHaveTextContent('understated');
  });

  it('keeps quiet about a small share that is left out: it does not move the plan', () => {
    banner(withSpikes(spikes({ count: 2, sharePct: 4.2, material: false })));
    expect(screen.queryByText(/The existing load leaves out/)).toBeNull();
  });

  it('says nothing for a load without spikes', () => {
    banner(withSpikes());
    expect(screen.queryByText(/The existing load (leaves out|keeps)/)).toBeNull();
  });
});

describe('the card of what the forecast rests on, on the baseline', () => {
  const card = (scenario: Scenario) => render(<AssumptionsCard scenario={scenario} plan={plan} confidence={confidence} onCalibrate={() => undefined} onMethod={() => undefined} />);

  it('lists it among what the forecast assumes, small shares too', () => {
    card(withSpikes(spikes({ count: 2, sharePct: 4.2, material: false })));
    expect(screen.getByText(/The existing load leaves out 2 pause or resume spikes that hold 4\.2% of the consumption/)).toBeInTheDocument();
  });

  it('says that the baseline keeps their consumption, when it does', () => {
    card(withSpikes(spikes({ mode: 'kept' })));
    expect(screen.getByText(/The existing load keeps the consumption of 19 pause or resume spikes/)).toBeInTheDocument();
  });

  it('says nothing for a load without spikes', () => {
    card(withSpikes());
    expect(screen.queryByText(/The existing load (leaves out|keeps)/)).toBeNull();
  });
});

describe('the charts, on the baseline', () => {
  it('say under the day chart which baseline its existing load is', () => {
    render(<DayChart scenario={withSpikes(spikes({ mode: 'kept' }))} plan={plan} onFocus={() => undefined} />);
    expect(screen.getByText('Existing load: spikes kept (19 hold 70.2% of the consumption).')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'About the baseline for the spikes' })).toBeInTheDocument();
  });

  it('say it under the month chart, after the day the existing load stands for', () => {
    render(<MonthChart scenario={withSpikes(spikes())} plan={plan} loadMode="busy" />);
    const note = screen.getByText(/Your existing load is its busy day, every day of the month\./);
    expect(note).toHaveTextContent('Existing load: spikes left out (19 hold 70.2% of the consumption).');
  });

  it('say nothing without spikes', () => {
    render(<DayChart scenario={withSpikes()} plan={plan} onFocus={() => undefined} />);
    render(<MonthChart scenario={withSpikes()} plan={plan} loadMode="busy" />);
    expect(screen.queryByText(/Existing load: spikes/)).toBeNull();
  });
});
