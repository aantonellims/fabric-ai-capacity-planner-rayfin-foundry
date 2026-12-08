import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentTurnEvent, AgentTurnRequest, AgentTurnResult } from '@/lib/advisor/transport';

const { turn, createRayfinTransport } = vi.hoisted(() => {
  const turn = vi.fn();
  return { turn, createRayfinTransport: vi.fn(() => ({ turn })) };
});

vi.mock('@/lib/advisor/transport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/advisor/transport')>()),
  createRayfinTransport,
}));

// Charts are verified in the browser; here they only need to mount.
vi.mock('@microsoft/fabric-visuals', () => ({
  VegaVisual: () => <div data-testid="chart" />,
  useCssTheme: () => ({}),
}));

// The flow reads the tenant when the planner opens; here it reads a fake one, never the network.
vi.mock('@/lib/flow/services', async (importOriginal) => {
  const { fakeFlowServices } = await import('@/test/fake-flow');
  return { ...(await importOriginal<typeof import('@/lib/flow/services')>()), createLiveFlowServices: () => fakeFlowServices() };
});

import App from '@/App';
import { FINANCE, SALES } from '@/test/fake-flow';
import { scaled } from '@/test/timing';

const FORECAST_WAIT = { timeout: scaled(15_000) };

const answer = (events: AgentTurnEvent[]): AgentTurnResult => ({
  conversationId: 'conv-1',
  responseId: 'r',
  status: 'completed',
  events,
  inputTokens: 100,
  outputTokens: 10,
});
const say = (text: string): AgentTurnEvent => ({ kind: 'assistant', text });
const propose = (id: string, patch: unknown): AgentTurnEvent => ({
  kind: 'function_call',
  id,
  name: 'propose_scenario_patch',
  argsJson: JSON.stringify(patch),
});

const advisorButton = () => screen.getByRole('button', { name: 'Advisor' });
const panel = () => screen.getByRole('complementary', { name: 'Advisor' });
const box = () => within(panel()).getByRole('textbox', { name: 'Message the advisor' });

// The advisor changes the plan; with the numbers entered by hand the plan's own workload is on screen to look at.
const enterByHand = () => fireEvent.click(screen.getByRole('button', { name: 'Enter the numbers by hand' }));
const users = () => screen.getByLabelText('People using it per day') as HTMLInputElement;

function ask(text: string) {
  fireEvent.change(box(), { target: { value: text } });
  fireEvent.click(within(panel()).getByRole('button', { name: 'Send' }));
}

describe('the advisor in the planner', () => {
  beforeEach(() => {
    turn.mockReset();
    createRayfinTransport.mockClear();
  });

  it('stays closed, and does not touch the network, until it is opened and used', () => {
    render(<App />);
    expect(screen.queryByRole('complementary', { name: 'Advisor' })).toBeNull();
    expect(advisorButton()).toHaveAttribute('aria-pressed', 'false');
    expect(createRayfinTransport).not.toHaveBeenCalled();
    expect(turn).not.toHaveBeenCalled();
  });

  it('opens from the header, takes the keyboard, and closes with the button, handing the keyboard back', () => {
    render(<App />);
    fireEvent.click(advisorButton());
    expect(panel()).toBeInTheDocument();
    expect(advisorButton()).toHaveAttribute('aria-pressed', 'true');
    expect(box()).toHaveFocus();
    expect(createRayfinTransport).not.toHaveBeenCalled();

    fireEvent.click(within(panel()).getByRole('button', { name: 'Close advisor' }));
    expect(screen.queryByRole('complementary', { name: 'Advisor' })).toBeNull();
    expect(advisorButton()).toHaveFocus();
    expect(advisorButton()).toHaveAttribute('aria-pressed', 'false');
  });

  it('closes with Escape and hands the keyboard back to the header button', () => {
    render(<App />);
    fireEvent.click(advisorButton());
    fireEvent.keyDown(box(), { key: 'Escape' });
    expect(screen.queryByRole('complementary', { name: 'Advisor' })).toBeNull();
    expect(advisorButton()).toHaveFocus();
  });

  describe('making room for the open advisor', () => {
    const screenAt = (matches: boolean) =>
      vi.stubGlobal('matchMedia', (query: string) => ({ matches, media: query, addEventListener: () => undefined, removeEventListener: () => undefined }));
    const rail = () => screen.getByRole('complementary', { name: 'Scenario inputs' });
    const forecast = () => screen.getByRole('region', { name: 'Forecast' });
    const forecastFirst = () => (forecast().compareDocumentPosition(rail()) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('keeps the page clear of the panel while it is open, and the header in line with the page where the panel docks', () => {
      render(<App />);
      const main = screen.getByRole('main');
      const header = screen.getAllByRole('banner')[0];
      expect(main.className).not.toContain('pr-[calc(26rem+1.5rem)]');
      expect(header.className).not.toContain('pr-[calc(26rem+1.5rem)]');

      fireEvent.click(advisorButton());
      // Where it slides over the page (1024 up to, not including, 1800 px) the page leaves its width free; where it docks (1800 px and up) the header leaves it too.
      expect(main).toHaveClass('min-[1024px]:max-[1799.98px]:pr-[calc(26rem+1.5rem)]');
      expect(header).toHaveClass('min-[1800px]:pr-[calc(26rem+1.5rem)]');

      fireEvent.click(advisorButton());
      expect(main.className).not.toContain('pr-[calc(26rem+1.5rem)]');
      expect(header.className).not.toContain('pr-[calc(26rem+1.5rem)]');
    });

    it('puts the forecast before the steps, in the page as on the screen, where the open advisor leaves no room for two columns, and back again when it closes', () => {
      screenAt(true);
      render(<App />);
      expect(forecastFirst()).toBe(false);

      fireEvent.click(advisorButton());
      expect(forecastFirst()).toBe(true);
      // The same section and the same steps, moved: what was typed in them is not lost.
      expect(forecast()).toBeInTheDocument();
      expect(within(rail()).getByRole('region', { name: /^Step 1:/ })).toBeInTheDocument();

      fireEvent.click(advisorButton());
      expect(forecastFirst()).toBe(false);
    });

    it('leaves the steps first where there is room for both columns, or where the screen cannot be asked', () => {
      screenAt(false);
      render(<App />);
      fireEvent.click(advisorButton());
      expect(forecastFirst()).toBe(false);
    });

    it('keeps the steps and what was entered in them while the order changes', () => {
      screenAt(true);
      render(<App />);
      enterByHand();
      fireEvent.change(users(), { target: { value: '321' } });
      fireEvent.click(advisorButton());
      expect(forecastFirst()).toBe(true);
      expect(users()).toHaveValue('321');
      fireEvent.click(advisorButton());
      expect(users()).toHaveValue('321');
    });
  });

  it('toggles with the header button and keeps the conversation while closed', async () => {
    turn.mockResolvedValueOnce(answer([say('F64 is plenty.')]));
    render(<App />);
    fireEvent.click(advisorButton());
    ask('Is F64 enough?');
    expect(await within(panel()).findByText('F64 is plenty.')).toBeInTheDocument();

    fireEvent.click(advisorButton());
    expect(screen.queryByRole('complementary', { name: 'Advisor' })).toBeNull();
    fireEvent.click(advisorButton());
    expect(within(panel()).getByText('Is F64 enough?')).toBeInTheDocument();
    expect(within(panel()).getByText('F64 is plenty.')).toBeInTheDocument();
  });

  it('sends a suggestion to the agent and shows its answer, creating the transport only then', async () => {
    turn.mockResolvedValueOnce(answer([say('Your capacity peaks at **72%**.')]));
    render(<App />);
    fireEvent.click(advisorButton());
    fireEvent.click(within(panel()).getByRole('button', { name: "Read my capacity's current load" }));

    expect(await within(panel()).findByText('72%')).toBeInTheDocument();
    expect(createRayfinTransport).toHaveBeenCalledTimes(1);
    expect(turn).toHaveBeenCalledTimes(1);
    const request = turn.mock.calls[0][0] as AgentTurnRequest;
    expect(request.conversationId).toBeUndefined();
    expect(request.items).toEqual([{ kind: 'message', text: "Read my capacity's current load." }]);
  });

  it('runs the agent tools against the real plan', async () => {
    turn
      .mockResolvedValueOnce(answer([{ kind: 'function_call', id: 'c1', name: 'get_scenario', argsJson: '{}' }]))
      .mockResolvedValueOnce(answer([say('You plan for 200 users.')]));
    render(<App />);
    fireEvent.click(advisorButton());
    ask('What is the plan?');
    expect(await within(panel()).findByText('You plan for 200 users.')).toBeInTheDocument();

    const output = JSON.parse((turn.mock.calls[1][0] as AgentTurnRequest).items[0].output ?? '');
    expect(output.capacity).toMatchObject({ currentSku: 'F64' });
    expect(output.workloads[0]).toMatchObject({ dailyActiveUsers: 200, questionsPerUserPerDay: 8 });
    expect(within(panel()).getByText('Read the plan')).toBeInTheDocument();
  });

  it('changes the plan only when the admin applies the change, and says so', async () => {
    turn
      .mockResolvedValueOnce(
        answer([propose('c1', { title: 'More users', rationale: 'The admin said 500.', evidenceLevel: 'L0', workload: { dailyActiveUsers: 500 } })])
      )
      .mockResolvedValueOnce(answer([say('Done: 500 users.')]));
    render(<App />);
    enterByHand();
    expect(users().value).toBe('200');

    fireEvent.click(advisorButton());
    ask('Use 500 users');
    const card = await within(panel()).findByRole('region', { name: 'Proposed change: More users' });
    expect(card).toHaveTextContent('Daily active users: 200 → 500');
    expect(users().value).toBe('200');
    expect(within(panel()).getByRole('textbox', { name: 'Message the advisor' })).toBeDisabled();

    fireEvent.click(within(card).getByRole('button', { name: 'Apply' }));
    expect(await within(panel()).findByText('Done: 500 users.')).toBeInTheDocument();
    expect(users().value).toBe('500');
    expect(await screen.findByText('Advisor change applied: More users')).toBeInTheDocument();
    expect(within(panel()).getByText('Applied')).toBeInTheDocument();
  });

  it('leaves the plan alone when the admin skips', async () => {
    turn
      .mockResolvedValueOnce(
        answer([propose('c1', { title: 'More users', rationale: 'The admin said 500.', evidenceLevel: 'L0', workload: { dailyActiveUsers: 500 } })])
      )
      .mockResolvedValueOnce(answer([say('Understood.')]));
    render(<App />);
    enterByHand();
    fireEvent.click(advisorButton());
    ask('Use 500 users');
    const card = await within(panel()).findByRole('region', { name: 'Proposed change: More users' });
    fireEvent.click(within(card).getByRole('button', { name: 'Skip' }));
    expect(await within(panel()).findByText('Understood.')).toBeInTheDocument();
    expect(users().value).toBe('200');
    expect(screen.queryByText(/Advisor change applied/)).toBeNull();
  });

  it('brings the panel back when the advisor needs a decision and the panel was closed meanwhile', async () => {
    let release: (result: AgentTurnResult) => void = () => undefined;
    turn
      .mockReturnValueOnce(new Promise<AgentTurnResult>((resolve) => (release = resolve)))
      .mockResolvedValueOnce(answer([say('Done: 500 users.')]));
    render(<App />);
    fireEvent.click(advisorButton());
    ask('Use 500 users');
    fireEvent.click(advisorButton());
    expect(screen.queryByRole('complementary', { name: 'Advisor' })).toBeNull();

    await act(async () => {
      release(
        answer([propose('c1', { title: 'More users', rationale: 'The admin said 500.', evidenceLevel: 'L0', workload: { dailyActiveUsers: 500 } })])
      );
    });
    const card = await within(panel()).findByRole('region', { name: 'Proposed change: More users' });
    expect(card).toHaveFocus();
    fireEvent.click(within(card).getByRole('button', { name: 'Apply' }));
    expect(await within(panel()).findByText('Done: 500 users.')).toBeInTheDocument();
  });

  it('lets the admin close the panel while a decision waits, and says on the header button that it is waiting', async () => {
    turn
      .mockResolvedValueOnce(
        answer([propose('c1', { title: 'More users', rationale: 'The admin said 500.', evidenceLevel: 'L0', workload: { dailyActiveUsers: 500 } })])
      )
      .mockResolvedValueOnce(answer([say('Done: 500 users.')]));
    render(<App />);
    enterByHand();
    fireEvent.click(advisorButton());
    ask('Use 500 users');
    await within(panel()).findByRole('region', { name: 'Proposed change: More users' });

    fireEvent.keyDown(panel(), { key: 'Escape' });
    expect(screen.queryByRole('complementary', { name: 'Advisor' })).toBeNull();
    const waiting = screen.getByRole('button', { name: 'Advisor, waiting for your decision' });
    expect(users().value).toBe('200');

    fireEvent.click(waiting);
    const card = within(panel()).getByRole('region', { name: 'Proposed change: More users' });
    fireEvent.click(within(card).getByRole('button', { name: 'Apply' }));
    expect(await within(panel()).findByText('Done: 500 users.')).toBeInTheDocument();
    expect(users().value).toBe('500');
    expect(screen.getByRole('button', { name: 'Advisor' })).toBeInTheDocument();
  });

  it(
    'shows the capacity the plan moved to instead of the one that was being looked at',
    async () => {
      turn
        .mockResolvedValueOnce(
          answer([propose('c1', { title: 'Resize', rationale: 'The capacity is an F32.', evidenceLevel: 'L0', baseline: { currentSku: 'F32' } })])
        )
        .mockResolvedValueOnce(answer([say('Now on F32.')]));
      render(<App />);
      // Without a model chosen there is no forecast to look at: the numbers by hand give the plan's own capacity (F64) to start from.
      enterByHand();
      await screen.findByText('A day on F64', undefined, FORECAST_WAIT);

      fireEvent.click(screen.getByRole('button', { name: /^F128/ }));
      expect(screen.getByText('A day on F128')).toBeInTheDocument();

      fireEvent.click(advisorButton());
      ask('We are on an F32');
      const card = await within(panel()).findByRole('region', { name: 'Proposed change: Resize' });
      fireEvent.click(within(card).getByRole('button', { name: 'Apply' }));

      expect(await within(panel()).findByText('Now on F32.')).toBeInTheDocument();
      expect(await screen.findByText('A day on F32')).toBeInTheDocument();
      expect(screen.queryByText('A day on F128')).toBeNull();
    },
    30_000
  );

  it('shows the evidence level of the plan in the header, and drops it when the plan is reset', async () => {
    turn
      .mockResolvedValueOnce(
        answer([propose('c1', { title: 'Cheaper', rationale: 'A small model.', evidenceLevel: 'L1', cost: { daxCuAverage: 3 } })])
      )
      .mockResolvedValueOnce(answer([say('Cheaper it is.')]));
    render(<App />);
    enterByHand();
    fireEvent.click(advisorButton());
    expect(panel()).toHaveTextContent('L0 · Not measured');
    expect(panel()).toHaveTextContent('Existing load: manual');

    ask('Make it cheaper');
    const card = await within(panel()).findByRole('region', { name: 'Proposed change: Cheaper' });
    fireEvent.click(within(card).getByRole('button', { name: 'Apply' }));
    await within(panel()).findByText('Cheaper it is.');
    await waitFor(() => expect(panel()).toHaveTextContent('L1 · Model profile'));

    // Editing the cost by hand afterwards means the level no longer holds.
    fireEvent.change(screen.getByLabelText('Cost of a query'), { target: { value: '2' } });
    await waitFor(() => expect(panel()).toHaveTextContent('L0 · Not measured'));
  });

  it('asks the advisor to measure a chosen model with test queries, naming it by id', async () => {
    turn.mockResolvedValueOnce(answer([say('Here is the probe plan.')]));
    render(<App />);
    // Test queries are read back from the Capacity Metrics app, which the admin has to choose: FUAM keeps no hours.
    fireEvent.click(await screen.findByRole('radio', { name: 'Capacity Metrics app (not supported)' }));
    fireEvent.click(await screen.findByRole('checkbox', { name: /Sales/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Measure with test queries' }));

    expect(await within(panel()).findByText('Here is the probe plan.')).toBeInTheDocument();
    const request = turn.mock.calls[0][0] as AgentTurnRequest;
    expect(request.items[0].text).toContain(SALES.id);
    expect(request.items[0].text).toContain('"Sales"');
  });

  it('lets the admin pick which of several chosen models the test queries are about', async () => {
    turn.mockResolvedValueOnce(answer([say('Here is the probe plan.')]));
    render(<App />);
    fireEvent.click(await screen.findByRole('radio', { name: 'Capacity Metrics app (not supported)' }));
    fireEvent.click(await screen.findByRole('checkbox', { name: /Sales/ }));
    fireEvent.click(await screen.findByRole('checkbox', { name: /Finance/ }));
    fireEvent.change(await screen.findByLabelText('Model to measure with test queries'), { target: { value: FINANCE.id } });
    fireEvent.click(screen.getByRole('button', { name: 'Measure Finance with test queries' }));

    expect(await within(panel()).findByText('Here is the probe plan.')).toBeInTheDocument();
    const request = turn.mock.calls[0][0] as AgentTurnRequest;
    expect(request.items[0].text).toContain(FINANCE.id);
    expect(request.items[0].text).toContain('"Finance"');
  });

  it('keeps the planner working while the advisor is open', async () => {
    render(<App />);
    fireEvent.click(advisorButton());
    fireEvent.click(screen.getByRole('tab', { name: 'Method' }));
    expect(screen.getByRole('heading', { name: 'What the planner estimates' })).toBeInTheDocument();
    expect(panel()).toBeInTheDocument();
    await act(async () => undefined);
  });
});
