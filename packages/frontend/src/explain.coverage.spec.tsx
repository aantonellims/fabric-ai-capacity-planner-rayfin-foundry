import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';

import App from '@/App';
import { CalibrateView } from '@/components/CalibrateView';
import { EMPTY_DRAFT } from '@/lib/advisor/questions';
import { forgetEventsConnection } from '@/hooks/use-events-connection';
import { fetchEventsConnection } from '@/lib/flow/events-source';
import { baselineWithDays, fakeFlowServices, historyWithHeavy } from '@/test/fake-flow';
import { unexplainedFigures } from '@/test/explain-scan';
import { scaled } from '@/test/timing';

vi.mock('@microsoft/fabric-visuals', () => ({
  VegaVisual: () => <div data-testid="chart" />,
  useCssTheme: () => ({}),
}));

const SLOW = { timeout: scaled(15_000) };
const step = (number: number) => screen.getByRole('region', { name: new RegExp(`^Step ${number}:`) });

/** Printed so that a figure that slips in is found where it is, not only counted. */
function expectNoneUnexplained() {
  const found = unexplainedFigures(document.body);
  if (found.length > 0) console.log(found.map((f) => `${f.text}\n    ${f.where}`).join('\n'));
  expect(found.map((f) => f.text)).toEqual([]);
}

describe('every figure explains itself', () => {
  it('on the Plan tab, from the model to the recommendation, with the data agent counted from its tokens and from the capacity’s agents', async () => {
    const services = fakeFlowServices({
      readHistory: vi.fn(async () => ({ ok: true as const, history: historyWithHeavy() })),
      readLoad: vi.fn(async (request) => ({ ok: true as const, baseline: baselineWithDays({ capacityName: request.capacityName, currentSku: request.sku }) })),
    });
    render(<App flowServices={services} />);
    fireEvent.click(await screen.findByRole('checkbox', { name: /Sales/ }));
    await within(step(4)).findByText('Measured');
    // The days the load is read from, and the few days behind a weekend.
    fireEvent.click(await within(step(2)).findByRole('button', { name: 'Weekend' }));
    expect(within(step(2)).getByText(/Few days/)).toBeInTheDocument();
    fireEvent.click(within(step(2)).getByRole('button', { name: 'Working days' }));
    fireEvent.change(within(step(3)).getByLabelText('People using it per day'), { target: { value: '200' } });
    fireEvent.change(within(step(3)).getByLabelText('Questions per person per day'), { target: { value: '8' } });
    fireEvent.click(within(step(4)).getByRole('checkbox', { name: /Also count the data agent’s own cost/ }));
    // The tokens a question uses are the admin’s to give: until they are, the plan holds no cost for the agent and stays a preview.
    fireEvent.change(within(step(4)).getByLabelText('Input tokens'), { target: { value: '20000' } });
    fireEvent.change(within(step(4)).getByLabelText('Output tokens'), { target: { value: '2000' } });
    expect(await screen.findByText(/Upscale to F\d+|is enough/, undefined, SLOW)).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('note')).toBeNull());
    expectNoneUnexplained();

    // The agents of the capacity: their average, their range and the list behind it.
    fireEvent.click(within(step(4)).getByRole('radio', { name: /^This capacity’s agents/ }));
    expect(await within(step(4)).findByText(/The data agents behind this average/)).toBeInTheDocument();
    expectNoneUnexplained();

    // One day as it was: the chart, the calendar and the month's note explain their figures too.
    fireEvent.click(within(step(2)).getByRole('radio', { name: 'One day' }));
    expect(await screen.findByText(/as it was, every day of the month/)).toBeInTheDocument();
    expectNoneUnexplained();
  }, scaled(60_000));

  it('in step 4, from the history to the test queries the app reads by itself and the tokens of the data agent', async () => {
    vi.mocked(fetchEventsConnection).mockResolvedValue({ kind: 'connected', database: 'Capacity Utilization' });
    try {
      render(<App flowServices={fakeFlowServices()} />);
      fireEvent.click(await screen.findByRole('checkbox', { name: /Sales/ }));
      await within(step(4)).findByText('Measured');
      // The history first, then the test queries: nothing to run or paste, the app reads their cost.
      expect(await within(step(4)).findByText(/there is nothing to run or paste/)).toBeInTheDocument();
      expectNoneUnexplained();

      // Another figure of the history to plan with, and the cost it holds.
      const plan = within(step(4)).getByRole('group', { name: 'Plan with' });
      fireEvent.click(within(plan).getByRole('radio', { name: /^P95/ }));
      expectNoneUnexplained();
      fireEvent.click(within(plan).getByRole('radio', { name: /^Heaviest/ }));
      expectNoneUnexplained();

      // The data agent counted from tokens the admin gives, never from tokens the planner picked.
      fireEvent.click(within(step(4)).getByRole('checkbox', { name: /Also count the data agent’s own cost/ }));
      expectNoneUnexplained();
      fireEvent.change(within(step(4)).getByLabelText('Input tokens'), { target: { value: '20000' } });
      fireEvent.change(within(step(4)).getByLabelText('Output tokens'), { target: { value: '2000' } });
      expectNoneUnexplained();
    } finally {
      vi.mocked(fetchEventsConnection).mockResolvedValue({ kind: 'unavailable' });
      forgetEventsConnection();
    }
  }, scaled(60_000));

  it('when the numbers are entered by hand', async () => {
    render(<App flowServices={fakeFlowServices()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Enter the numbers by hand' }));
    // Nothing is assumed: the forecast waits for the cost of a query the admin types.
    expectNoneUnexplained();
    fireEvent.change(within(step(4)).getByLabelText('Cost of a query'), { target: { value: '2' } });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Copy summary' })).toBeEnabled(), SLOW);
    fireEvent.click(within(step(4)).getByRole('checkbox', { name: /Also count the data agent’s own cost/ }));
    expectNoneUnexplained();
  }, scaled(60_000));

  it('on the Calibrate tab, from the questions typed to what each one cost', () => {
    const plan = {
      id: 'plan-1',
      modelArtifactId: '5d1f0c2e-aaaa-4bbb-8ccc-0123456789ab',
      modelName: 'Retail',
      repeats: 1,
      origin: 'questions' as const,
      questions: { asked: 3, unanswered: [{ id: 'q3', text: 'How many refunds?', reason: 'The model has no table of refunds.' }] },
      patterns: [
        { id: 'q1', tier: 'aggregate' as const, description: 'What are our total sales?', dax: 'EVALUATE ROW("t", [Total Sales])', weight: 0.5, executions: 1, reach: { tables: 0, columns: 0 }, complexity: 'simple' as const },
        { id: 'q2', tier: 'slice' as const, description: 'Sales by category?', dax: 'EVALUATE SUMMARIZECOLUMNS(...)', weight: 0.5, executions: 1, reach: { tables: 1, columns: 1 }, complexity: 'medium' as const },
      ],
      totalExecutions: 2,
      warnings: [],
    };
    const execution = (patternId: string) => ({ patternId, tier: 'slice' as const, startedAt: '2026-11-19T10:00:00.000Z', endedAt: '2026-11-19T10:00:01.000Z', ok: true });
    const costs = {
      planId: 'plan-1',
      modelArtifactId: plan.modelArtifactId,
      modelName: 'Retail',
      averageCuSeconds: 1.65,
      medianCuSeconds: 1.65,
      p95CuSeconds: 2.4,
      queries: 2,
      tiers: [],
      precisionPct: 18,
      patterns: [
        { id: 'q1', executions: 1, meanCuSeconds: 0.9, lowCuSeconds: 0.9, highCuSeconds: 0.9 },
        { id: 'q2', executions: 1, meanCuSeconds: 2.4, lowCuSeconds: 2.4, highCuSeconds: 2.4 },
      ],
      plan: { executions: 2, patterns: 2, asked: null, planned: null, coverageScore: null, gaps: 0, questions: { asked: 3, unanswered: 1 } },
      caveats: [],
      source: 'events' as const,
    };
    const probe = {
      messageId: 'm1',
      modelArtifactId: plan.modelArtifactId,
      modelName: 'Retail',
      plan,
      run: { executions: [execution('q1'), execution('q2')], executed: 2, failed: 0, skipped: 0, errors: [], startedAt: null, endedAt: '2026-11-19T10:00:05.000Z' },
      origin: 'questions' as const,
      phase: 'ready' as const,
      via: 'events' as const,
      ran: 2,
      planned: 2,
      finishedAt: '2026-11-19T10:00:05.000Z',
      checkedAt: null,
      reading: false,
      issue: null,
      costs,
    };
    const advisor = (inPlan: boolean) => ({ probe, busy: false, pending: null, checkProbeCosts: async () => undefined, applyProbeCosts: () => ({ ok: true as const, message: '' }), holdsProbeCosts: () => inPlan });
    const common = { models: [{ id: plan.modelArtifactId, name: 'Retail' }], available: true, onMeasure: () => undefined, onOpenAdvisor: () => undefined, onGoToPlan: () => undefined };
    const Harness = (props: Omit<React.ComponentProps<typeof CalibrateView>, 'draft' | 'onDraftChange'>) => {
      const [draft, setDraft] = useState(EMPTY_DRAFT);
      return <CalibrateView {...props} draft={draft} onDraftChange={setDraft} />;
    };

    const { rerender } = render(<Harness {...common} advisor={{ ...advisor(false), probe: null }} />);
    fireEvent.change(screen.getByLabelText('Your questions, one per line'), { target: { value: 'How many orders last month?\nWhich products sell best?' } });
    expectNoneUnexplained();
    rerender(<Harness {...common} advisor={advisor(false)} />);
    expect(screen.getByText('1.65 CU-s')).toBeInTheDocument();
    expectNoneUnexplained();
    rerender(<Harness {...common} advisor={advisor(true)} />);
    expect(screen.getByText('In your plan')).toBeInTheDocument();
    expectNoneUnexplained();
  });
});
