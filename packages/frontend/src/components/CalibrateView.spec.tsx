import { fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';

import type { ProbeStatus } from '@/hooks/use-advisor';
import type { ProbePlan } from '@/lib/advisor/probes';
import type { ProbeRunSummary } from '@/lib/advisor/services';
import type { ProbeCostsCard } from '@/lib/advisor/tools';

import { CalibrateView, type CalibrateAdvisor } from './CalibrateView';
import { EMPTY_DRAFT } from '@/lib/advisor/questions';

const RETAIL = { id: '5d1f0c2e-aaaa-4bbb-8ccc-0123456789ab', name: 'Retail' };
const SALES = { id: '7a1b0c2e-aaaa-4bbb-8ccc-0123456789cd', name: 'Sales' };

const plan = (id = 'plan-1'): ProbePlan => ({
  id,
  modelArtifactId: RETAIL.id,
  modelName: RETAIL.name,
  repeats: 1,
  origin: 'questions',
  questions: { asked: 3, unanswered: [{ id: 'q3', text: 'How many refunds?', reason: 'The model has no table of refunds.' }] },
  patterns: [
    { id: 'q1', tier: 'aggregate', description: 'What are our total sales?', dax: 'EVALUATE ROW("t", [Total Sales])', weight: 0.5, executions: 1, reach: { tables: 0, columns: 0 }, complexity: 'simple' },
    { id: 'q2', tier: 'slice', description: 'Sales by category?', dax: 'EVALUATE SUMMARIZECOLUMNS(...)', weight: 0.5, executions: 1, reach: { tables: 1, columns: 1 }, complexity: 'medium' },
  ],
  totalExecutions: 2,
  warnings: ['Question q9 was left out.'],
});

const execution = (patternId: string) => ({ patternId, tier: 'slice' as const, startedAt: '2026-11-19T10:00:00.000Z', endedAt: '2026-11-19T10:00:01.000Z', ok: true });
const summary: ProbeRunSummary = { executions: [execution('q1'), execution('q2')], executed: 2, failed: 0, skipped: 0, errors: [], startedAt: null, endedAt: '2026-11-19T10:00:05.000Z' };

const costs: ProbeCostsCard = {
  planId: 'plan-1',
  modelArtifactId: RETAIL.id,
  modelName: RETAIL.name,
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
  source: 'events',
};

const status = (over: Partial<ProbeStatus> = {}): ProbeStatus => ({
  messageId: 'm1',
  modelArtifactId: RETAIL.id,
  modelName: RETAIL.name,
  plan: plan(),
  run: null,
  origin: 'questions',
  phase: 'running',
  via: 'events',
  ran: 1,
  planned: 2,
  finishedAt: null,
  checkedAt: null,
  reading: false,
  issue: null,
  costs: null,
  ...over,
});

function fakeAdvisor(over: Partial<CalibrateAdvisor> = {}): CalibrateAdvisor {
  return {
    probe: null,
    busy: false,
    pending: null,
    checkProbeCosts: vi.fn(async () => undefined),
    applyProbeCosts: vi.fn(() => ({ ok: true as const, message: 'done' })),
    holdsProbeCosts: () => false,
    ...over,
  };
}

type Props = Omit<Parameters<typeof CalibrateView>[0], 'draft' | 'onDraftChange'>;

/** The page keeps what the admin typed; the tests give the tab the same thing. */
function Harness(props: Props) {
  const [draft, setDraft] = useState(EMPTY_DRAFT);
  return <CalibrateView {...props} draft={draft} onDraftChange={setDraft} />;
}

function setup(props: Partial<Props> = {}) {
  const onMeasure = vi.fn();
  const onOpenAdvisor = vi.fn();
  const onGoToPlan = vi.fn();
  const advisor = props.advisor ?? fakeAdvisor();
  const common: Props = { models: [RETAIL], available: true, advisor, onMeasure, onOpenAdvisor, onGoToPlan, ...props };
  const view = render(<Harness {...common} />);
  return { ...view, onMeasure, onOpenAdvisor, onGoToPlan, advisor, common };
}

const type = (text: string) => fireEvent.change(screen.getByLabelText('Your questions, one per line'), { target: { value: text } });

describe('the Calibrate tab', () => {
  it('asks for the questions, and measures them only once there is a model and a question', () => {
    const { onMeasure } = setup();
    expect(screen.getByRole('heading', { name: 'Measure your own questions' })).toBeInTheDocument();
    expect(screen.getByText('Retail')).toBeInTheDocument();
    const button = screen.getByRole('button', { name: 'Measure these questions' });
    expect(button).toBeDisabled();

    type('How many orders last month?\nWhich products sell best?\nHow many orders last month?');
    expect(screen.getByText(/2 questions of at most 24/)).toBeInTheDocument();
    expect(screen.getByText('1 repeated question was counted once.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Measure these questions' })).toBeEnabled();

    fireEvent.click(screen.getByRole('button', { name: 'Measure these questions' }));
    expect(onMeasure).toHaveBeenCalledWith(RETAIL, [
      { id: 'q1', text: 'How many orders last month?' },
      { id: 'q2', text: 'Which products sell best?' },
    ]);
  });

  it('says “this question” for one', () => {
    setup();
    type('How many orders last month?');
    expect(screen.getByRole('button', { name: 'Measure this question' })).toBeEnabled();
  });

  it('sends the model the admin picked when the plan has several', () => {
    const { onMeasure } = setup({ models: [RETAIL, SALES] });
    fireEvent.change(screen.getByLabelText('Model to ask them on'), { target: { value: SALES.id } });
    type('Revenue by region');
    fireEvent.click(screen.getByRole('button', { name: 'Measure this question' }));
    expect(onMeasure).toHaveBeenCalledWith(SALES, [{ id: 'q1', text: 'Revenue by region' }]);
  });

  it('sends the admin to the plan when no model is chosen yet', () => {
    const { onGoToPlan, onMeasure } = setup({ models: [] });
    type('Revenue by region');
    expect(screen.getByRole('button', { name: 'Measure this question' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Go to the plan' }));
    expect(onGoToPlan).toHaveBeenCalledTimes(1);
    expect(onMeasure).not.toHaveBeenCalled();
  });

  it('says why nothing can be measured with FUAM alone', () => {
    setup({ available: false });
    type('Revenue by region');
    expect(screen.getByRole('button', { name: 'Measure this question' })).toBeDisabled();
    expect(screen.getByText(/not offered with FUAM alone/)).toBeInTheDocument();
  });

  it('does not measure while the advisor is busy', () => {
    setup({ advisor: fakeAdvisor({ busy: true }) });
    type('Revenue by region');
    expect(screen.getByRole('button', { name: 'Measure this question' })).toBeDisabled();
    expect(screen.getByText('The advisor is busy with another request.')).toBeInTheDocument();
  });
});

describe('what the tab shows from the click to the result', () => {
  it('follows the advisor: writing, then waiting for the admin to approve', () => {
    const advisor = fakeAdvisor();
    const { rerender, onOpenAdvisor, onMeasure, common } = setup({ advisor });
    expect(screen.getByText(/The advisor writes a query for each of your questions/)).toBeInTheDocument();
    type('Revenue by region');
    fireEvent.click(screen.getByRole('button', { name: 'Measure this question' }));
    expect(onMeasure).toHaveBeenCalledTimes(1);

    rerender(<Harness {...common} advisor={fakeAdvisor({ busy: true })} />);
    expect(screen.getByText('Writing')).toBeInTheDocument();

    rerender(<Harness {...common} advisor={fakeAdvisor({ pending: { id: 'm4', kind: 'probe-plan' } })} />);
    expect(screen.getByText('Waiting for you')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Open the advisor' }));
    expect(onOpenAdvisor).toHaveBeenCalledTimes(1);
  });

  it('says so when the advisor finished without a plan to run', () => {
    const { rerender, common } = setup();
    type('Revenue by region');
    fireEvent.click(screen.getByRole('button', { name: 'Measure this question' }));
    rerender(<Harness {...common} advisor={fakeAdvisor()} />);
    expect(screen.getByText('Nothing to run')).toBeInTheDocument();
  });

  it('does not take the run that came before for the answer', () => {
    const before = status({ phase: 'ready', run: summary, costs });
    const { rerender, common } = setup({ advisor: fakeAdvisor({ probe: before }) });
    // A run of the admin's questions that was there before the click is shown as it is.
    expect(screen.getByText('1.65 CU-s')).toBeInTheDocument();
    type('Revenue by region');
    fireEvent.click(screen.getByRole('button', { name: 'Measure this question' }));
    rerender(<Harness {...common} advisor={fakeAdvisor({ probe: before, busy: true })} />);
    expect(screen.queryByText('1.65 CU-s')).not.toBeInTheDocument();
    expect(screen.getByText('Writing')).toBeInTheDocument();
  });

  it('shows the queries running', () => {
    setup({ advisor: fakeAdvisor({ probe: status() }) });
    expect(screen.getByText('1 of 2 queries have run on Retail.')).toBeInTheDocument();
    const list = screen.getByRole('list', { name: 'Your questions and what each one cost' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(3);
  });

  it('reads the cost by itself and offers to check again only when it is not there', () => {
    const advisor = fakeAdvisor({ probe: status({ phase: 'waiting', run: summary, ran: 2, finishedAt: '2026-11-19T10:00:05.000Z', reading: true }) });
    const { rerender, common } = setup({ advisor });
    expect(screen.getByText('Reading')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Check again' })).not.toBeInTheDocument();

    const later = fakeAdvisor({ probe: status({ phase: 'waiting', run: summary, ran: 2, finishedAt: '2026-11-19T10:00:05.000Z', reading: false, checkedAt: '2026-11-19T10:03:00.000Z', issue: { text: 'x', pending: true } }) });
    rerender(<Harness {...common} advisor={later} />);
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    expect(later.checkProbeCosts).toHaveBeenCalledTimes(1);
  });

  it('shows what each question cost, the average, and offers to use it when the plan does not hold it', () => {
    const advisor = fakeAdvisor({ probe: status({ phase: 'ready', run: summary, ran: 2, costs }) });
    setup({ advisor });
    expect(screen.getByText('1.65 CU-s')).toBeInTheDocument();
    expect(screen.getByText(/2 questions measured, give or take/)).toBeInTheDocument();
    expect(screen.getByText(/1 of your questions has no cost/)).toBeInTheDocument();

    const items = within(screen.getByRole('list', { name: 'Your questions and what each one cost' })).getAllByRole('listitem');
    expect(items).toHaveLength(3);
    expect(items[0]).toHaveTextContent('What are our total sales?');
    expect(items[0]).toHaveTextContent('0.9 CU-s');
    expect(items[1]).toHaveTextContent('2.4 CU-s');
    expect(items[2]).toHaveTextContent('Not answerable');
    expect(items[2]).toHaveTextContent('The model has no table of refunds.');
    expect(screen.getByText('Question q9 was left out.')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Use 1.65 CU-s as the cost of a query' }));
    expect(advisor.applyProbeCosts).toHaveBeenCalledWith(costs);
  });

  it('says why the plan could not take the cost', () => {
    const advisor = fakeAdvisor({ probe: status({ phase: 'ready', run: summary, ran: 2, costs }), applyProbeCosts: () => ({ ok: false, message: 'Choose Retail in step 1.' }) });
    setup({ advisor });
    fireEvent.click(screen.getByRole('button', { name: 'Use 1.65 CU-s as the cost of a query' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Choose Retail in step 1.');
  });

  it('says the cost is in the plan, and keeps the queries per question as they are', () => {
    const advisor = fakeAdvisor({ probe: status({ phase: 'ready', run: summary, ran: 2, costs }), holdsProbeCosts: () => true });
    const { onGoToPlan } = setup({ advisor });
    expect(screen.getByText('In your plan')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Use 1.65/ })).not.toBeInTheDocument();
    expect(screen.getByText(/“Queries per question” in step 4 stays as it is/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'See the forecast' }));
    expect(onGoToPlan).toHaveBeenCalledTimes(1);
  });

  it('says when no query could run', () => {
    setup({ advisor: fakeAdvisor({ probe: status({ phase: 'not-run', run: { ...summary, executions: [], executed: 0 }, issue: { text: 'The model refused.', pending: false } }) }) });
    expect(screen.getByText('Failed')).toBeInTheDocument();
    expect(screen.getByText(/No query could run on Retail. The model refused./)).toBeInTheDocument();
  });

  it('does not show a run of test queries', () => {
    setup({ advisor: fakeAdvisor({ probe: status({ origin: 'test-queries', phase: 'ready', run: summary, costs }) }) });
    expect(screen.getByText(/The advisor writes a query for each of your questions/)).toBeInTheDocument();
    expect(screen.queryByText('1.65 CU-s')).not.toBeInTheDocument();
  });
});
