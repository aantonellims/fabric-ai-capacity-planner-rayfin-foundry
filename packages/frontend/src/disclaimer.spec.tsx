import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import App from '@/App';
import { DISCLAIMER_TEXT, OFFICIAL_ESTIMATOR } from '@/lib/disclaimer';
import { buildPlan } from '@/lib/planner/plan';
import { buildSimulationRequest, defaultScenario } from '@/lib/planner/scenario';
import { simulateAll } from '@/lib/planner/simulate';
import { buildSummary } from '@/lib/planner/summary';
import { fakeFlowServices } from '@/test/fake-flow';
import { scaled } from '@/test/timing';

vi.mock('@microsoft/fabric-visuals', () => ({
  VegaVisual: () => <div data-testid="chart" />,
  useCssTheme: () => ({}),
}));

const OFFICIAL = 'https://www.microsoft.com/en-us/microsoft-fabric/capacity-estimator';

describe('what the planner says it is', () => {
  it('points to the official capacity sizing, and nowhere else', () => {
    expect(OFFICIAL_ESTIMATOR.url).toBe(OFFICIAL);
    expect(OFFICIAL_ESTIMATOR.name).toBe('Fabric Capacity Estimator');
  });

  it('says on every tab that it is not official Microsoft tooling and its estimates may not be accurate, with the link to the official one', async () => {
    render(<App flowServices={fakeFlowServices()} />);
    const strip = () => document.querySelector('[data-disclaimer="bar"]') as HTMLElement;
    for (const tab of ['Plan', 'Calibrate', 'Method']) {
      fireEvent.click(screen.getByRole('tab', { name: tab }));
      expect(strip()).toHaveTextContent('Not official Microsoft tooling. Estimates may not be accurate. Official sizing: Fabric Capacity Estimator');
      const link = within(strip()).getByRole('link', { name: /Fabric Capacity Estimator/ });
      expect(link).toHaveAttribute('href', OFFICIAL);
      expect(link).toHaveAttribute('target', '_blank');
      expect(link).toHaveAttribute('rel', expect.stringContaining('noopener'));
    }
  });

  it('is in the header, so it stays in view while the page scrolls', () => {
    render(<App flowServices={fakeFlowServices()} />);
    expect(document.querySelector('header')?.contains(document.querySelector('[data-disclaimer="bar"]'))).toBe(true);
  });

  it('repeats it beside the recommendation, where a screenshot is taken', async () => {
    render(<App flowServices={fakeFlowServices()} />);
    const note = await screen.findByText(/This is an estimate and may not be accurate/, undefined, { timeout: scaled(15_000) });
    expect(note).toHaveTextContent('This planner is not official Microsoft tooling: the only official capacity sizing is the Fabric Capacity Estimator');
    expect(within(note).getByRole('link', { name: /Fabric Capacity Estimator/ })).toHaveAttribute('href', OFFICIAL);
  });

  it('explains it on the Method tab, with how a figure explains itself', () => {
    render(<App flowServices={fakeFlowServices()} />);
    fireEvent.click(screen.getByRole('tab', { name: 'Method' }));
    const section = screen.getByRole('heading', { name: 'What this planner is, and what it is not' }).closest('section') as HTMLElement;
    expect(section).toHaveTextContent('It is not official Microsoft tooling.');
    expect(section).toHaveTextContent('Its estimates may not be accurate.');
    expect(section).toHaveTextContent('Every figure explains itself.');
    expect(section).toHaveTextContent('Measured, Your input, Assumption, Calculated or Microsoft figure');
    expect(within(section).getByRole('link', { name: /Fabric Capacity Estimator/ })).toHaveAttribute('href', OFFICIAL);
  });

  it('says it beside the advisor too, which can be wrong', async () => {
    render(<App flowServices={fakeFlowServices()} />);
    fireEvent.click(screen.getByRole('button', { name: /Advisor/ }));
    const panel = await screen.findByRole('complementary', { name: 'Advisor' });
    expect(panel).toHaveTextContent('The advisor can be wrong. Estimates may not be accurate. Not official Microsoft tooling. Official sizing: Fabric Capacity Estimator');
    expect(within(panel).getByRole('link', { name: /Fabric Capacity Estimator/ })).toHaveAttribute('href', OFFICIAL);
  });

  it('goes with the summary an admin pastes into a ticket or an email', () => {
    const scenario = defaultScenario();
    const plan = buildPlan(scenario, simulateAll(buildSimulationRequest(scenario)));
    const summary = buildSummary(scenario, plan);
    expect(summary.split('\n').slice(0, 3)).toEqual(['# Fabric AI capacity plan', '', `> ${DISCLAIMER_TEXT}`]);
    expect(summary).toContain(OFFICIAL);
    expect(DISCLAIMER_TEXT).toContain('may not be accurate');
    expect(DISCLAIMER_TEXT).toContain('not official Microsoft tooling');
  });
});
