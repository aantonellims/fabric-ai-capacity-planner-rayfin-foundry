import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { confidenceOf, type AgentEvidence } from '@/lib/flow/confidence';
import { buildPlan } from '@/lib/planner/plan';
import { buildSimulationRequest, defaultScenario } from '@/lib/planner/scenario';
import { simulateAll } from '@/lib/planner/simulate';

import { VerdictBanner } from './VerdictBanner';

const scenario = { ...defaultScenario(), policy: { ...defaultScenario().policy, runs: 30 } };
const plan = buildPlan(scenario, simulateAll(buildSimulationRequest(scenario)));

function confidenceWith(agent: AgentEvidence) {
  return confidenceOf({
    load: { kind: 'read', source: 'capacity-metrics', stale: false, sparse: false, windowDays: 14 },
    agent,
    dax: { kind: 'history', queries: 156, thin: false, burst: false },
  });
}

const renderBanner = (agent: AgentEvidence) =>
  render(<VerdictBanner scenario={scenario} plan={plan} pending={false} confidence={confidenceWith(agent)} onCalibrate={() => undefined} />);

describe('the added average load tile', () => {
  it('counts the questions the admin planned, not the mean of the simulated days', () => {
    renderBanner({ kind: 'history', requests: 205, agents: 4, thin: false });
    expect(plan.added.dailyQuestions).not.toBe(1600);
    expect(screen.getByText(/ questions a day$/)).toHaveTextContent('· 1,600 questions a day');
  });
});

describe('when the data agent’s own cost is not counted', () => {
  const daxOnly = { ...scenario, workloads: scenario.workloads.map((w) => ({ ...w, agentOnThisCapacity: false })) };
  const daxPlan = buildPlan(daxOnly, simulateAll(buildSimulationRequest(daxOnly)));
  const renderDaxOnly = (onCountAgent?: () => void) =>
    render(
      <VerdictBanner
        scenario={daxOnly}
        plan={daxPlan}
        pending={false}
        confidence={confidenceWith({ kind: 'excluded' })}
        onCalibrate={() => undefined}
        onCountAgent={onCountAgent}
      />
    );

  it('says what the forecast counts, and takes the admin to the choice of counting the data agent too', () => {
    const onCountAgent = vi.fn();
    renderDaxOnly(onCountAgent);
    expect(screen.getByText(/This counts the DAX queries the questions run/)).toHaveTextContent(
      'This counts the DAX queries the questions run. The data agent’s own token cost is not included.'
    );
    fireEvent.click(screen.getByRole('button', { name: 'Count it too' }));
    expect(onCountAgent).toHaveBeenCalledTimes(1);
  });

  it('has no share of the added load to split between the data agent and DAX, and leaves out the button when there is nowhere to go', () => {
    renderDaxOnly();
    expect(screen.queryByText(/Added load from/)).toBeNull();
    expect(screen.queryByText(/data agent \(background\)/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Count it too' })).toBeNull();
    expect(screen.getByText('Added average load')).toBeInTheDocument();
  });

  it('says nothing about it once the plan counts the data agent', () => {
    renderBanner({ kind: 'history', requests: 205, agents: 4, thin: false });
    expect(screen.queryByText(/not included/)).toBeNull();
    expect(screen.getByText(/Added load from/)).toBeInTheDocument();
  });
});

describe('the confidence score', () => {
  it('is shown beside the recommendation as a number out of 100 with its level', () => {
    renderBanner({ kind: 'history', requests: 205, agents: 4, thin: false });
    const badge = screen.getByText(/^Confidence: (low|medium|high) \(\d+\/100\)$/);
    expect(badge).toBeInTheDocument();
    const score = Number(/\((\d+)\/100\)/.exec(badge.textContent ?? '')?.[1]);
    expect(score).toBeGreaterThanOrEqual(0);
    expect(score).toBeLessThanOrEqual(100);
  });

  it('is lower for a data agent cost nobody set than for a measured one', () => {
    const measured = renderBanner({ kind: 'history', requests: 205, agents: 4, thin: false });
    const high = Number(/\((\d+)\/100\)/.exec(screen.getByText(/^Confidence: /).textContent ?? '')?.[1]);
    measured.unmount();
    renderBanner({ kind: 'none' });
    const low = Number(/\((\d+)\/100\)/.exec(screen.getByText(/^Confidence: /).textContent ?? '')?.[1]);
    expect(low).toBeLessThan(high);
    expect(screen.getByText(/^Confidence: low /)).toBeInTheDocument();
  });

  it('keeps the planner’s own label when no flow confidence is given', () => {
    render(<VerdictBanner scenario={scenario} plan={plan} pending={false} onCalibrate={() => undefined} />);
    expect(screen.queryByText(/\/100\)$/)).toBeNull();
  });
});

describe('the note beside the data agent share', () => {
  it('is not shown when the agent cost is firm, whatever else could be better', () => {
    renderBanner({ kind: 'measured', entry: 'file', questions: 30, precisionPct: 12, ageDays: 0 });
    expect(screen.queryByText(/confirm this split|firm up this split|would confirm/)).toBeNull();
  });

  it('says that a short pilot was a pilot, not that the cost was read from the capacity', () => {
    renderBanner({ kind: 'pilot', questions: 12, withAgent: true });
    expect(screen.getByText('Measured in a pilot of only 12 questions: add more to firm up this split.')).toBeInTheDocument();
    expect(screen.queryByText(/Estimated from your capacity/)).toBeNull();
  });

  it('says that a cost nobody set is not set', () => {
    renderBanner({ kind: 'none' });
    expect(screen.getByText('The data agent cost is not set: type the tokens of a question, or run a pilot, so this split rests on a measurement.')).toBeInTheDocument();
  });

  it('keeps the planner’s own wording when no flow confidence is given', () => {
    render(<VerdictBanner scenario={scenario} plan={plan} pending={false} onCalibrate={() => undefined} />);
    expect(screen.getByText('The data agent cost is not measured on real questions: confirm this split with a pilot.')).toBeInTheDocument();
  });
});

describe('a borderline recommendation', () => {
  const edge = { sku: 'F128', planningPeakPct: 78.2, ceilingPct: 80, errorPts: 2.4, withinPts: 4.8, saferSku: 'F256', saferPeakPct: 39.1 };
  const renderWith = (changed: typeof plan) =>
    render(<VerdictBanner scenario={scenario} plan={changed} pending={false} confidence={confidenceWith({ kind: 'history', requests: 205, agents: 4, thin: false })} onCalibrate={() => undefined} />);

  it('says so, with the size, the ceiling, the error of the forecast and the next size up as the safer choice', () => {
    renderWith({ ...plan, borderline: edge });
    const note = screen.getByText(/The P95 peak on F128 is 78\.2%/);
    expect(note).toHaveTextContent('Borderline.');
    expect(note).toHaveTextContent('within 4.8 points of your 80% ceiling');
    expect(note).toHaveTextContent('about 2.4 points (one standard deviation of its planning peak)');
    expect(note).toHaveTextContent('F256 is the safer choice (P95 peak 39.1%).');
  });

  it('explains where the error comes from, from the “i” beside it', () => {
    renderWith({ ...plan, borderline: edge });
    expect(screen.getByRole('button', { name: /why this is borderline/i })).toBeInTheDocument();
  });

  it('says nothing of it for a recommendation with room', () => {
    renderWith({ ...plan, borderline: null });
    expect(screen.queryByText(/Borderline/)).toBeNull();
  });

  it('says that there is no larger capacity when the recommendation is the largest', () => {
    renderWith({ ...plan, borderline: { ...edge, sku: 'F2048', saferSku: null, saferPeakPct: null } });
    expect(screen.getByText(/The P95 peak on F2048/)).toHaveTextContent('There is no larger capacity to name than F2048.');
  });
});
