import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import type { ProbePlanCardData, ProbeRunCardState, ProbeStatus } from '@/hooks/use-advisor';
import type { ProbePlanView, ProbeRunSummary } from '@/lib/advisor/services';
import { unexplainedFigures } from '@/test/explain-scan';

import { ProbePlanCard } from './ProbePlanCard';

const plan: ProbePlanView = {
  id: 'plan-2x2',
  modelArtifactId: '11111111-2222-3333-4444-555555555555',
  modelName: 'Sales model',
  repeats: 2,
  patterns: [
    { id: 'p1', tier: 'aggregate', description: 'Total sales', dax: 'EVALUATE ROW("Total", [Total Sales])', weight: 0.6, executions: 3, reach: { tables: 0, columns: 0 } },
    {
      id: 'p2',
      tier: 'time-intelligence',
      description: 'Sales by month',
      dax: "EVALUATE SUMMARIZECOLUMNS('Date'[Month], \"Sales\", [Total Sales])",
      weight: 0.4,
      executions: 1,
      reach: { tables: 1, columns: 1 },
    },
  ],
  totalExecutions: 4,
  warnings: ['The model is on DirectQuery: probes may be slow.'],
};

const summary = (overrides: Partial<ProbeRunSummary> = {}): ProbeRunSummary => ({
  executions: [],
  executed: 4,
  failed: 0,
  skipped: 0,
  errors: [],
  startedAt: '2026-11-13T10:00:00.000Z',
  endedAt: '2026-11-13T10:00:05.000Z',
  ...overrides,
});

const card = (overrides: Partial<ProbePlanCardData> = {}): ProbePlanCardData => ({ plan, status: 'pending', ...overrides });
const running = (overrides: Partial<ProbeRunCardState> = {}): ProbeRunCardState => ({
  done: 1,
  total: 4,
  label: 'Sales by month',
  stopRequested: false,
  summary: null,
  ...overrides,
});

function renderCard(
  data: ProbePlanCardData,
  handlers: { onDecide?: (accept: boolean) => void; onStop?: () => void; onCheck?: () => void; probe?: ProbeStatus | null } = {}
) {
  return render(
    <ProbePlanCard
      card={data}
      probe={handlers.probe ?? null}
      onDecide={handlers.onDecide ?? (() => undefined)}
      onStop={handlers.onStop ?? (() => undefined)}
      onCheck={handlers.onCheck ?? (() => undefined)}
    />
  );
}

const probeStatus = (overrides: Partial<ProbeStatus> = {}): ProbeStatus => ({
  messageId: 'm1',
  modelArtifactId: plan.modelArtifactId,
  modelName: plan.modelName,
  plan,
  run: null,
  origin: 'test-queries',
  phase: 'waiting',
  via: 'capacity-metrics',
  ran: 4,
  planned: 4,
  finishedAt: '2026-11-13T10:00:05.000Z',
  checkedAt: null,
  reading: false,
  issue: null,
  costs: null,
  ...overrides,
});

describe('ProbePlanCard', () => {
  it('explains what it would do and lists every pattern with its weight and DAX', () => {
    renderCard(card());
    const section = screen.getByRole('region', { name: 'Probe plan for Sales model' });
    expect(section).toHaveTextContent('Run test queries on Sales model');
    expect(section).toHaveTextContent(
      'Runs real queries on your model as the app owner; each can consume capacity. Nothing runs unless you approve.'
    );
    // How the queries are written is said where they are shown, not left to the chat.
    expect(section).toHaveTextContent('The advisor wrote these business questions from your model’s own tables, columns and measures');
    expect(section).toHaveTextContent('following the rules of the Fabric IQ skill for writing DAX');
    // What the plan was built to: how many test queries come from how many questions.
    expect(section).toHaveTextContent('4 test queries from 2 distinct questions.');

    const patterns = within(screen.getByRole('list', { name: 'Query patterns' })).getAllByRole('listitem');
    expect(patterns).toHaveLength(2);
    expect(patterns[0]).toHaveTextContent('Aggregate');
    expect(patterns[0]).toHaveTextContent('60% of questions · runs 3 times');
    expect(patterns[0]).toHaveTextContent('Total sales');
    // A query that names no table has nothing to say about its reach.
    expect(patterns[0]).not.toHaveTextContent('Names');
    expect(patterns[1]).toHaveTextContent('Time intelligence');
    expect(patterns[1]).toHaveTextContent('40% of questions · runs 1 time');
    expect(patterns[1]).toHaveTextContent('Names 1 table and 1 column.');

    expect(section).toHaveTextContent('Runs per pattern, on average2');
    expect(section).toHaveTextContent('Total executions4');
    expect(screen.getByRole('list', { name: 'Warnings' })).toHaveTextContent('The model is on DirectQuery');
  });

  it('keeps the DAX folded away until it is asked for', () => {
    const { container } = renderCard(card());
    const details = container.querySelectorAll('details');
    expect(details).toHaveLength(2);
    for (const element of details) expect(element).not.toHaveAttribute('open');
    expect(details[0].querySelector('pre')).toHaveTextContent('EVALUATE ROW("Total", [Total Sales])');
    expect(screen.getAllByText('Show the DAX')).toHaveLength(2);
  });

  it('approves or declines with real buttons and takes the keyboard to the card', () => {
    const onDecide = vi.fn();
    renderCard(card(), { onDecide });
    expect(screen.getByRole('region', { name: /Probe plan/ })).toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    fireEvent.click(screen.getByRole('button', { name: 'Decline' }));
    expect(onDecide.mock.calls).toEqual([[true], [false]]);
  });

  it('shows progress while the approved queries run, with the current pattern and a Stop button', () => {
    const onStop = vi.fn();
    renderCard(card({ status: 'accepted', run: running() }), { onStop });
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
    expect(screen.getByText('Running')).toBeInTheDocument();
    const bar = screen.getByRole('progressbar', { name: 'Probe queries run' });
    expect(bar).toHaveAttribute('aria-valuenow', '1');
    expect(bar).toHaveAttribute('aria-valuemax', '4');
    expect(bar).toHaveAttribute('aria-valuetext', '1 of 4 queries');
    expect(screen.getByText('1 of 4')).toBeInTheDocument();
    expect(screen.getByText('Now: Sales by month')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it('says it is starting before the first query, and stopping once Stop was pressed', () => {
    const { rerender } = renderCard(card({ status: 'accepted', run: running({ done: 0, label: '' }) }));
    expect(screen.getByText('Starting…')).toBeInTheDocument();

    rerender(<ProbePlanCard card={card({ status: 'accepted', run: running({ stopRequested: true }) })} onDecide={() => undefined} onStop={() => undefined} />);
    expect(screen.getByText('Stopping after the current query…')).toBeInTheDocument();
    expect(screen.getByText('Stopping')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Stop' })).toBeDisabled();
  });

  it('summarises a run that went to the end', () => {
    renderCard(card({ status: 'accepted', run: running({ done: 4, summary: summary() }) }));
    expect(screen.getByText('Done')).toBeInTheDocument();
    expect(screen.getByText('All planned queries ran.')).toBeInTheDocument();
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
  });

  describe('after the run, for the latest test queries', () => {
    const done = () => card({ status: 'accepted', run: running({ done: 4, summary: summary() }) });

    it('says the Capacity Metrics app reports the cost 15 to 60 minutes later, from about when, and offers to check', () => {
      const onCheck = vi.fn();
      renderCard(done(), { probe: probeStatus(), onCheck });
      expect(screen.getByText(/reports what a query cost 15 to 60 minutes after it ran, so from about \d{2}:\d{2} to \d{2}:\d{2}\. The plan has not changed\./)).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Check the cost now' }));
      expect(onCheck).toHaveBeenCalledTimes(1);
    });

    it('says the capacity events hold the cost seconds after the queries ended, and that the app is reading them by itself, with no button while it does', () => {
      renderCard(done(), { probe: probeStatus({ via: 'events', reading: true }) });
      expect(screen.getByText('Reading what each query cost from the capacity events of the accelerator… The plan has not changed.')).toBeInTheDocument();
      expect(screen.queryByText(/Capacity Metrics app reports/)).toBeNull();
      expect(screen.queryByRole('button', { name: /Check/ })).toBeNull();
    });

    it('offers to check again once the app has stopped reading by itself and found nothing, in the capacity events', () => {
      const onCheck = vi.fn();
      renderCard(done(), { probe: probeStatus({ via: 'events', checkedAt: '2026-11-13T10:03:00.000Z', issue: { text: 'No operation yet.', pending: true } }), onCheck });
      expect(screen.getByText('What they cost is not in the capacity events yet. The plan has not changed.')).toBeInTheDocument();
      expect(screen.getByText(/Checked at \d{2}:\d{2}: not there yet\./)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Check the cost now' })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
      expect(onCheck).toHaveBeenCalledTimes(1);
    });

    it('says when it last looked and found nothing yet, with the Capacity Metrics app', () => {
      const { rerender } = renderCard(done(), { probe: probeStatus({ reading: true }) });
      expect(screen.queryByRole('button', { name: /Check/ })).toBeNull();

      rerender(
        <ProbePlanCard
          card={done()}
          probe={probeStatus({ checkedAt: '2026-11-13T10:30:00.000Z', issue: { text: 'No data for the probe hour yet.', pending: true } })}
          onDecide={() => undefined}
          onStop={() => undefined}
        />
      );
      expect(screen.getByRole('button', { name: 'Check the cost now' })).toBeEnabled();
      expect(screen.getByText(/Checked at \d{2}:\d{2}: not there yet\./)).toBeInTheDocument();
    });

    it('shows a problem that waiting will not fix', () => {
      renderCard(done(), { probe: probeStatus({ checkedAt: '2026-11-13T10:30:00.000Z', issue: { text: 'The Capacity Metrics model cannot be read. Sign in again.', pending: false } }) });
      expect(screen.getByText('The Capacity Metrics model cannot be read. Sign in again.')).toBeInTheDocument();
    });

    it('points to the result once the cost is in', () => {
      renderCard(done(), { probe: probeStatus({ phase: 'ready' }) });
      expect(screen.getByText('Their cost is in the results below.')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Check/ })).toBeNull();
    });

    it('has no follow-up on a card that is not the latest run', () => {
      renderCard(done(), { probe: null });
      expect(screen.queryByRole('button', { name: /Check/ })).toBeNull();
      expect(screen.queryByText(/Capacity Metrics app reports/)).toBeNull();
    });
  });

  it('summarises a run that was stopped', () => {
    renderCard(card({ status: 'accepted', run: running({ done: 2, stopRequested: true, summary: summary({ executed: 2, skipped: 2 }) }) }));
    expect(screen.getByText('Stopped')).toBeInTheDocument();
    expect(screen.getByText('You stopped the run before the end.')).toBeInTheDocument();
    const counts = screen.getByText('Skipped').parentElement;
    expect(counts).toHaveTextContent('Ran2');
    expect(counts).toHaveTextContent('Failed0');
    expect(counts).toHaveTextContent('Skipped2');
  });

  it('shows the first problems of a run that failed', () => {
    const errors = ['Query 1 failed: The model is not available.', 'Query 2 failed: timeout.', 'Query 3 failed: timeout.', 'Query 4 failed: timeout.'];
    renderCard(card({ status: 'accepted', run: running({ done: 4, summary: summary({ executed: 0, failed: 4, errors }) }) }));
    expect(screen.getByText('Failed', { selector: 'span' })).toBeInTheDocument();
    expect(screen.getByText('No query could be run.')).toBeInTheDocument();
    const list = screen.getByRole('list', { name: 'Problems' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(3);
    expect(list).toHaveTextContent('The model is not available.');
  });

  it('marks a run with some failures', () => {
    renderCard(card({ status: 'accepted', run: running({ done: 4, summary: summary({ executed: 3, failed: 1, errors: ['x'] }) }) }));
    expect(screen.getByText('Done with errors')).toBeInTheDocument();
    expect(screen.getByText('The run finished with problems.')).toBeInTheDocument();
  });

  it.each([
    ['declined', 'Declined', 'Declined. Nothing was run.'],
    ['cancelled', 'Cancelled', 'Cancelled. Nothing was run.'],
    ['failed', 'Not approved', 'Nothing was run.'],
  ] as const)('shows how a %s plan ended', (status, badge, text) => {
    renderCard(card({ status }));
    expect(screen.getByText(badge)).toBeInTheDocument();
    expect(screen.getByText(text)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^(Approve|Decline|Stop|Check the cost now)$/ })).toBeNull();
  });

  it('says what each share, count and total of the plan is, and where it comes from', () => {
    const { container } = renderCard(card());
    expect(unexplainedFigures(container)).toEqual([]);
    fireEvent.mouseEnter(screen.getByRole('button', { name: /^60% of questions · runs 3 times$/ }));
    const tip = screen.getByRole('tooltip');
    expect(tip).toHaveTextContent('Assumption');
    expect(tip).toHaveTextContent('The advisor’s estimate of how much of real use this kind of question stands for');
    expect(tip).toHaveTextContent('60%: this pattern’s weight');
  });
});
