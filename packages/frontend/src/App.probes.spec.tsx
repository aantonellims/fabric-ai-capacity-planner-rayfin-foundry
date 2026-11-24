import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ProbeCostResult } from '@/lib/advisor/contracts';
import type { AgentTurnEvent, AgentTurnResult } from '@/lib/advisor/transport';

const { turn, createRayfinTransport, readProbeCosts } = vi.hoisted(() => {
  const turn = vi.fn();
  return { turn, createRayfinTransport: vi.fn(() => ({ turn })), readProbeCosts: vi.fn() };
});

vi.mock('@/lib/advisor/transport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/advisor/transport')>()),
  createRayfinTransport,
}));

// The advisor's tools run on the stub services: nothing touches Fabric, and the test says what the metrics hold.
vi.mock('@/lib/advisor/services-live', async (importOriginal) => {
  const { createStubServices } = await import('@/lib/advisor/services');
  return { ...(await importOriginal<typeof import('@/lib/advisor/services-live')>()), createLiveServices: () => createStubServices({ readProbeCosts }) };
});

// Charts are verified in the browser; here they only need to mount.
vi.mock('@microsoft/fabric-visuals', () => ({
  VegaVisual: () => <div data-testid="chart" />,
  useCssTheme: () => ({}),
}));

vi.mock('@/lib/flow/services', async (importOriginal) => {
  const { fakeFlowServices } = await import('@/test/fake-flow');
  return { ...(await importOriginal<typeof import('@/lib/flow/services')>()), createLiveFlowServices: () => fakeFlowServices() };
});

import App from '@/App';
import { forgetEventsConnection } from '@/hooks/use-events-connection';
import { createStubServices } from '@/lib/advisor/services';
import { fetchEventsConnection } from '@/lib/flow/events-source';
import { SALES } from '@/test/fake-flow';
import { unexplainedFigures } from '@/test/explain-scan';
import { scaled } from '@/test/timing';

const answer = (events: AgentTurnEvent[]): AgentTurnResult => ({
  conversationId: 'conv-1',
  responseId: 'r',
  status: 'completed',
  events,
  inputTokens: 100,
  outputTokens: 10,
});
const say = (text: string): AgentTurnEvent => ({ kind: 'assistant', text });
const planProbes = (): AgentTurnEvent => ({
  kind: 'function_call',
  id: 'c1',
  name: 'plan_probes',
  argsJson: JSON.stringify({
    modelArtifactId: SALES.id,
    modelName: 'Sales',
    repeats: 2,
    patterns: [
      { id: 'p1', tier: 'aggregate', description: 'Total sales', dax: 'EVALUATE ROW("Total", [Total Sales])', weight: 0.5 },
      { id: 'p2', tier: 'slice', description: 'Sales by month', dax: "EVALUATE SUMMARIZECOLUMNS('Date'[Month], \"S\", [Total Sales])", weight: 0.5 },
    ],
  }),
});

const pendingMetrics: ProbeCostResult = {
  ok: false,
  code: 'pending-refresh',
  message: 'No Capacity Metrics rows for the probe hour yet.',
  remedy: 'Wait 15 to 60 minutes.',
};

const pendingEvents: ProbeCostResult = {
  ok: false,
  code: 'pending-refresh',
  message: '1 of 4 probe queries show in the capacity events so far. The accelerator records a query 10 to 20 seconds after it ends.',
  remedy: 'The app asks again by itself; if it finds nothing, “Check again” reads it once more.',
  source: 'events',
};

const panel = () => screen.getByRole('complementary', { name: 'Advisor' });
const step4 = () => document.getElementById('step-cost') as HTMLElement;
const FLOW_WAIT = { timeout: scaled(10_000) };

describe('test queries in step 4', () => {
  beforeEach(() => {
    turn.mockReset();
    createRayfinTransport.mockClear();
    readProbeCosts.mockReset();
  });
  afterEach(() => {
    vi.mocked(fetchEventsConnection).mockReset();
    forgetEventsConnection();
  });

  it(
    'measures a model, waits for the Capacity Metrics app, and uses the average it reads in the plan',
    async () => {
      turn.mockResolvedValueOnce(answer([planProbes()])).mockResolvedValueOnce(answer([say('The queries ran.')]));
      readProbeCosts.mockResolvedValueOnce(pendingMetrics).mockImplementation(createStubServices().readProbeCosts);
      render(<App />);

      // Test queries are read back from the Capacity Metrics app, which the admin has to choose: FUAM keeps no hours.
      fireEvent.click(await screen.findByRole('radio', { name: 'Capacity Metrics app (not supported)' }));
      fireEvent.click(await screen.findByRole('checkbox', { name: /Sales/ }));
      fireEvent.click(await screen.findByRole('button', { name: 'Measure with test queries' }));

      // The advisor plans the queries, the admin approves, and the app runs them.
      const approve = await within(panel()).findByRole('button', { name: 'Approve' }, FLOW_WAIT);
      fireEvent.click(approve);
      expect(await within(panel()).findByText('The queries ran.', undefined, FLOW_WAIT)).toBeInTheDocument();

      // The step says they ran, and that the metrics lag.
      const waiting = within(step4()).getByText(/test queries ran on Sales/);
      expect(waiting).toHaveTextContent(/reports what a query cost 15 to 60 minutes after it ran/);

      // Nothing yet: it says so, and the plan has not changed.
      fireEvent.click(within(step4()).getByRole('button', { name: 'Check the cost now' }));
      expect(await within(step4()).findByText(/Checked at \d{2}:\d{2}: not there yet\./)).toBeInTheDocument();
      expect(within(step4()).queryByText('Measured with test queries on the model.')).toBeNull();

      // The metrics caught up: the average is offered, and used only when the admin says so.
      fireEvent.click(within(step4()).getByRole('button', { name: 'Check the cost now' }));
      expect(await within(step4()).findByText(/test queries on Sales cost 4 CU-s each on average \(median [\d.]+ CU-s, P95 [\d.]+ CU-s\), read from the Capacity Metrics app\./)).toBeInTheDocument();
      expect(within(panel()).getByRole('region', { name: 'Measured on test queries' })).toHaveTextContent('A query on Sales costs 4 CU-s on average.');
      expect(within(step4()).getByLabelText('Cost of a query')).not.toHaveValue('4');

      fireEvent.click(within(step4()).getByRole('button', { name: 'Use 4 CU-s per query' }));

      // The plan holds it as a measurement, and says so wherever it is shown.
      await waitFor(() => expect(within(step4()).getByLabelText('Cost of a query')).toHaveValue('4'));
      expect(within(step4()).getByText('Measured with test queries on the model.')).toBeInTheDocument();
      expect(within(step4()).getByText('In the plan')).toBeInTheDocument();
      expect(within(panel()).getByText('The plan uses this average.')).toBeInTheDocument();
      expect(await screen.findByText('Applied: Use the cost measured on Sales')).toBeInTheDocument();
    },
    60_000
  );

  it(
    'measures a model with FUAM when the app is connected to the accelerator, reads each query’s cost from its capacity events by itself, and uses the average',
    async () => {
      // The app asks again at set moments after the run, so the clock is faked and the test jumps to them.
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        vi.mocked(fetchEventsConnection).mockResolvedValue({ kind: 'connected', database: 'Capacity Utilization' });
        turn.mockResolvedValueOnce(answer([planProbes()])).mockResolvedValueOnce(answer([say('The queries ran.')]));
        const stub = createStubServices().readProbeCosts;
        readProbeCosts
          .mockResolvedValueOnce(pendingEvents)
          .mockImplementation(async (plan: Parameters<typeof stub>[0], run: Parameters<typeof stub>[1]) => ({ ...(await stub(plan, run)), source: 'events' }));
        render(<App />);

        // FUAM stays the source: its daily totals give the load and the history, the capacity events give what each test query cost.
        fireEvent.click(await screen.findByRole('checkbox', { name: /Sales/ }));
        const measure = await screen.findByRole('button', { name: 'Measure with test queries' });
        await waitFor(() => expect(measure).toBeEnabled());
        fireEvent.click(measure);

        fireEvent.click(await within(panel()).findByRole('button', { name: 'Approve' }, FLOW_WAIT));
        expect(await within(panel()).findByText('The queries ran.', undefined, FLOW_WAIT)).toBeInTheDocument();

        // Seconds to wait, not an hour, and nothing for the admin to run, paste or click: the step is reading by itself.
        const waiting = within(step4()).getByText(/test queries ran on Sales/);
        expect(waiting).toHaveTextContent(/Reading what each one cost from the capacity events of the accelerator…/);
        expect(waiting).not.toHaveTextContent(/Capacity Metrics app reports/);
        expect(within(step4()).queryByRole('button', { name: /^Check/ })).toBeNull();
        expect(unexplainedFigures(step4()).map((f) => f.text)).toEqual([]);

        // The first read, 25 seconds after the run, finds one query of four: it says so, and keeps reading.
        await act(async () => void (await vi.advanceTimersByTimeAsync(25_000)));
        expect(await within(step4()).findByText(/Checked at \d{2}:\d{2}: not there yet\./)).toBeInTheDocument();
        expect(within(step4()).queryByRole('button', { name: /^Check/ })).toBeNull();

        // The second, a minute after the run, has them all: the average is offered, and used only when the admin says so.
        await act(async () => void (await vi.advanceTimersByTimeAsync(35_000)));
        expect(await within(step4()).findByText(/test queries on Sales cost 4 CU-s each on average \(median [\d.]+ CU-s, P95 [\d.]+ CU-s\), read from the capacity events\./)).toBeInTheDocument();
        expect(within(panel()).getByRole('region', { name: 'Measured on test queries' })).toHaveTextContent('· read from the capacity events');
        expect(unexplainedFigures(step4()).map((f) => f.text)).toEqual([]);

        fireEvent.click(within(step4()).getByRole('button', { name: 'Use 4 CU-s per query' }));
        await waitFor(() => expect(within(step4()).getByLabelText('Cost of a query')).toHaveValue('4'));
        expect(within(step4()).getByText('Measured with test queries on the model.')).toBeInTheDocument();
        expect(await screen.findByText('Applied: Use the cost measured on Sales')).toBeInTheDocument();
        expect(readProbeCosts).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    },
    60_000
  );

  it('shows the cost the advisor read by itself, without a click on Check', async () => {
    turn
      .mockResolvedValueOnce(answer([planProbes()]))
      // The default settings of step 4 run 24 test queries: two patterns of 12 runs each.
      .mockResolvedValueOnce(answer([{ kind: 'function_call', id: 'c2', name: 'read_probe_costs', argsJson: JSON.stringify({ planId: 'plan-2x12' }) }]))
      .mockResolvedValueOnce(answer([say('Average 4 CU-s.')]));
    readProbeCosts.mockImplementation(createStubServices().readProbeCosts);
    render(<App />);

    fireEvent.click(await screen.findByRole('radio', { name: 'Capacity Metrics app (not supported)' }));
    fireEvent.click(await screen.findByRole('checkbox', { name: /Sales/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Measure with test queries' }));
    fireEvent.click(await within(panel()).findByRole('button', { name: 'Approve' }, FLOW_WAIT));
    await within(panel()).findByText('Average 4 CU-s.', undefined, FLOW_WAIT);

    expect(await within(step4()).findByRole('button', { name: 'Use 4 CU-s per query' })).toBeInTheDocument();
    await act(async () => undefined);
  }, scaled(60_000));
});

describe('the admin’s own questions on the Calibrate tab', () => {
  const planQuestions = (): AgentTurnEvent => ({
    kind: 'function_call',
    id: 'c1',
    name: 'plan_probes',
    argsJson: JSON.stringify({
      modelArtifactId: SALES.id,
      modelName: 'Sales',
      origin: 'questions',
      patterns: [
        { id: 'q1', tier: 'aggregate', description: 'rewritten', dax: 'EVALUATE ROW("Total", [Total Sales])', weight: 1 },
        { id: 'q2', tier: 'slice', description: 'rewritten', dax: "EVALUATE SUMMARIZECOLUMNS('Date'[Month], \"S\", [Total Sales]) ORDER BY 'Date'[Month]", weight: 1 },
      ],
      unanswered: [{ id: 'q3', reason: 'The model has no table of refunds.' }],
    }),
  });

  beforeEach(() => {
    turn.mockReset();
    createRayfinTransport.mockClear();
    readProbeCosts.mockReset();
  });
  afterEach(() => {
    vi.mocked(fetchEventsConnection).mockReset();
    forgetEventsConnection();
  });

  it(
    'runs the advisor’s queries for the questions the admin typed, shows what each cost, and puts the average in the plan as the cost of a query',
    async () => {
      turn.mockResolvedValueOnce(answer([planQuestions()])).mockResolvedValueOnce(answer([say('The queries ran.')]));
      readProbeCosts.mockImplementation(async (plan: { id: string; patterns: { id: string }[] }) => ({
        ok: true as const,
        planId: plan.id,
        tiers: [],
        patterns: plan.patterns.map((p, i) => ({ id: p.id, executions: 1, meanCuSeconds: 1 + i * 6, lowCuSeconds: 1 + i * 6, highCuSeconds: 1 + i * 6 })),
        mixtureMeanCuSeconds: 4,
        mixtureMedianCuSeconds: 4,
        mixtureP95CuSeconds: 7,
        queries: plan.patterns.length,
        caveats: [],
        source: 'capacity-metrics' as const,
      }));
      render(<App />);

      fireEvent.click(await screen.findByRole('radio', { name: 'Capacity Metrics app (not supported)' }));
      fireEvent.click(await screen.findByRole('checkbox', { name: /Sales/ }));
      await within(step4()).findByText('Not measured', undefined, FLOW_WAIT);
      fireEvent.click(screen.getByRole('tab', { name: 'Calibrate' }));

      fireEvent.change(screen.getByLabelText('Your questions, one per line'), { target: { value: 'What are our total sales?\nWhat are our sales by month?\nHow many refunds did we have?' } });
      fireEvent.click(screen.getByRole('button', { name: 'Measure these questions' }));

      // The advisor's plan holds the admin's own words, one query each, and says which question the model cannot answer.
      const plan = await within(panel()).findByRole('region', { name: 'Probe plan for Sales' }, FLOW_WAIT);
      expect(plan).toHaveTextContent('Run your questions on Sales');
      expect(within(plan).getByRole('list', { name: 'Your questions' })).toHaveTextContent('What are our total sales?');
      expect(within(plan).getByRole('list', { name: 'Questions the model cannot answer' })).toHaveTextContent('How many refunds did we have? — The model has no table of refunds.');
      expect(await screen.findByText('Waiting for you')).toBeInTheDocument();

      fireEvent.click(within(panel()).getByRole('button', { name: 'Approve' }));
      expect(await within(panel()).findByText('The queries ran.', undefined, FLOW_WAIT)).toBeInTheDocument();

      // The tab follows the run, and the cost is read when the admin asks (the Capacity Metrics app lags).
      const tab = document.getElementById('panel-calibrate') as HTMLElement;
      fireEvent.click(await within(tab).findByRole('button', { name: 'Check the cost now' }));
      const list = await within(tab).findByRole('list', { name: 'Your questions and what each one cost' }, FLOW_WAIT);
      expect(within(list).getAllByRole('listitem')).toHaveLength(3);
      expect(within(list).getAllByRole('listitem')[1]).toHaveTextContent('7 CU-s');
      expect(within(list).getAllByRole('listitem')[2]).toHaveTextContent('Not answerable');

      // The average is in the plan by itself, as the cost of a query, measured with the admin's questions.
      expect(await within(tab).findByText('In your plan', undefined, FLOW_WAIT)).toBeInTheDocument();
      fireEvent.click(screen.getByRole('tab', { name: 'Plan' }));
      await waitFor(() => expect(within(step4()).getByLabelText('Cost of a query')).toHaveValue('4'));
      expect(within(step4()).getByText('Measured with your own questions on the model.')).toBeInTheDocument();
      expect(await screen.findByText('Applied: Use the cost of your questions on Sales')).toBeInTheDocument();
      // Queries per question is an assumption the app did not measure: it stays as it was.
      expect(within(step4()).getByLabelText('Queries per question')).toHaveValue('3');
    },
    60_000
  );

  it('sends the admin who has chosen no model to the plan, and the button of step 4 to this tab', async () => {
    render(<App />);
    fireEvent.click(await screen.findByRole('checkbox', { name: /Sales/ }));
    fireEvent.click(await within(step4()).findByRole('button', { name: 'Measure your own questions' }, FLOW_WAIT));
    expect(screen.getByRole('tab', { name: 'Calibrate' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('heading', { name: 'Measure your own questions' })).toBeInTheDocument();
  });
});
