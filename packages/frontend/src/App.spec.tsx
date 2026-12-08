import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import App from '@/App';
import { APP_BUILD_TEXT } from '@/lib/build';
import { fakeFlowServices } from '@/test/fake-flow';
import { scaled } from '@/test/timing';

// Charts are verified in the browser; here they only need to mount.
vi.mock('@microsoft/fabric-visuals', () => ({
  VegaVisual: () => <div data-testid="chart" />,
  useCssTheme: () => ({}),
}));

const FORECAST_WAIT = { timeout: scaled(8000) };

// The model-first flow has its own specs; these reach the planner by entering the numbers by hand, so the flow is faked.
const renderApp = () => render(<App flowServices={fakeFlowServices()} />);

const step = (number: number) => screen.getByRole('region', { name: new RegExp(`^Step ${number}:`) });
const enterByHand = () => fireEvent.click(screen.getByRole('button', { name: 'Enter the numbers by hand' }));
const countAgent = () => fireEvent.click(screen.getByRole('checkbox', { name: /Also count the data agent’s own cost/ }));

afterEach(() => {
  Reflect.deleteProperty(navigator, 'clipboard');
});

describe('AI Capacity Planner', () => {
  it('shows no forecast, only what the four steps will read, until a model is chosen', async () => {
    renderApp();

    const forecast = screen.getByRole('region', { name: 'Forecast' });
    expect(await within(forecast).findByRole('heading', { level: 2, name: 'Choose a semantic model to start' })).toBeInTheDocument();
    // What each step will read, in the order of the steps.
    const reads = within(forecast).getAllByRole('listitem').map((item) => item.textContent ?? '');
    expect(reads).toHaveLength(4);
    expect(reads[0]).toMatch(/^The semantic model\./);
    expect(reads[1]).toMatch(/^The capacity\..*FUAM/);
    expect(reads[2]).toMatch(/^The usage\./);
    expect(reads[3]).toMatch(/^The cost of a query\./);

    // No size, percentage, score or figure of CU-seconds, and no chart: nothing of the admin's stands behind one yet.
    const text = forecast.textContent ?? '';
    expect(text).not.toMatch(/\bF\d+\b/);
    expect(text).not.toContain('%');
    expect(text).not.toMatch(/confidence/i);
    expect(text).not.toMatch(/\bCU\b|\bCUs\b|CU-s|CU seconds/i);
    expect(screen.queryAllByTestId('chart')).toHaveLength(0);
    expect(screen.queryByRole('note')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Go to step/ })).toBeNull();

    // The disclaimer is still in view, in the card as in the header.
    expect(forecast).toHaveTextContent('This is an estimate and may not be accurate. This planner is not official Microsoft tooling');
    expect(within(forecast).getByRole('link', { name: /Fabric Capacity Estimator/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy summary' })).toBeDisabled();
  });

  it('counts the data agent from tokens when there is no history to compare with, and the cost follows the tokens', async () => {
    renderApp();

    enterByHand();
    countAgent();
    const estimate = within(step(4)).getByRole('group', { name: 'Estimate with' });
    expect(within(estimate).getAllByRole('radio')).toHaveLength(1);
    // The tokens a question uses are the admin’s to give: nothing here guesses them, so the cost starts empty.
    expect(within(estimate).getByRole('radio', { name: 'Tokens' })).toBeChecked();
    expect(within(step(4)).getByLabelText('Data agent cost per question')).toHaveValue('');

    // 20,000 input tokens, half of them cached, and 2,000 output: 1,000 + 100 + 800 CU-seconds.
    fireEvent.change(within(step(4)).getByLabelText('Input tokens'), { target: { value: '20000' } });
    fireEvent.change(within(step(4)).getByLabelText('Cached'), { target: { value: '50' } });
    fireEvent.change(within(step(4)).getByLabelText('Output tokens'), { target: { value: '2000' } });
    expect(within(step(4)).getByLabelText('Data agent cost per question')).toHaveValue('1900');
    expect(within(estimate).getByRole('radio', { name: 'Tokens · 1,900' })).toBeChecked();
  });

  it('asks where the data agent is billed once it is counted, and says that on demand its CU-seconds are not on this capacity', async () => {
    renderApp();

    enterByHand();
    expect(within(step(4)).queryByRole('group', { name: 'Where is the data agent billed?' })).toBeNull();
    countAgent();
    const where = within(step(4)).getByRole('group', { name: 'Where is the data agent billed?' });
    expect(within(where).getByRole('radio', { name: 'On this capacity' })).toBeChecked();
    expect(within(step(4)).queryByText(/Billed on demand/)).toBeNull();

    fireEvent.click(within(where).getByRole('radio', { name: 'On demand (preview)' }));
    expect(within(where).getByRole('radio', { name: 'On demand (preview)' })).toBeChecked();
    expect(within(step(4)).getByText(/Billed on demand: the agent’s CU-seconds are not on this capacity/)).toBeInTheDocument();
    expect(within(step(4)).getByText(/cannot read it from FUAM or the Capacity Metrics app/)).toBeInTheDocument();

    fireEvent.click(within(where).getByRole('radio', { name: 'On this capacity' }));
    expect(within(step(4)).queryByText(/Billed on demand/)).toBeNull();

    // Not counting the agent takes the choice away with it.
    fireEvent.click(within(where).getByRole('radio', { name: 'On demand (preview)' }));
    countAgent();
    expect(within(step(4)).queryByRole('group', { name: 'Where is the data agent billed?' })).toBeNull();
    countAgent();
    expect(within(within(step(4)).getByRole('group', { name: 'Where is the data agent billed?' })).getByRole('radio', { name: 'On this capacity' })).toBeChecked();
  });

  it('forecasts again when the number of users changes', async () => {
    renderApp();

    enterByHand();
    // 200 people asking 8 questions a day, each question running 3 queries of 20 CU-seconds, need a bigger capacity; one person does not.
    fireEvent.change(within(step(4)).getByLabelText('Cost of a query'), { target: { value: '20' } });
    expect(await screen.findByRole('heading', { level: 2, name: /F64\s*F128/ }, FORECAST_WAIT)).toBeInTheDocument();

    fireEvent.change(within(step(3)).getByLabelText('People using it per day'), { target: { value: '1' } });

    expect(
      await screen.findByRole('heading', { level: 2, name: /F64 is enough/ }, FORECAST_WAIT)
    ).toBeInTheDocument();
  });

  it('starts from the smallest capacity when sizing a new dedicated capacity', async () => {
    renderApp();

    enterByHand();
    fireEvent.click(within(step(2)).getByLabelText('New capacity'));

    expect(
      await screen.findByRole('heading', { level: 2, name: /Start with F\d+/ }, FORECAST_WAIT)
    ).toBeInTheDocument();
  });

  it('asks what a query costs, not for token settings, and the forecast follows', async () => {
    renderApp();

    enterByHand();
    expect(screen.queryByLabelText(/input tokens|output tokens|served from cache/i)).toBeNull();
    expect(screen.queryByLabelText(/^(Light|Typical|Heavy)$/)).toBeNull();
    expect(screen.queryByRole('radio', { name: /Light|Typical|Heavy/ })).toBeNull();
    // Nothing is assumed: what a query costs starts empty, and the forecast stays a preview until it is typed.
    expect(within(step(4)).getByLabelText('Cost of a query')).toHaveValue('');
    expect(screen.getByRole('button', { name: 'Copy summary' })).toBeDisabled();

    fireEvent.change(within(step(4)).getByLabelText('Cost of a query'), { target: { value: '1' } });
    await screen.findByRole('heading', { level: 2, name: /F64 is enough/ }, FORECAST_WAIT);
    expect(screen.getByRole('button', { name: 'Copy summary' })).toBeEnabled();
    // The month sits beside the day, for the capacity the day shows, with what it comes to in words.
    expect(screen.getAllByTestId('chart').length).toBe(3);
    expect(screen.getByRole('heading', { level: 2, name: 'A month on F64' })).toBeInTheDocument();
    expect(screen.getByText(/of a typical month goes over the 80% ceiling|of 30 days (go|goes) over the 80% ceiling|No day of a typical month goes over the 80% ceiling/)).toBeInTheDocument();
    expect(screen.getByText(/The forecast does not know weekdays, so the bars are ranked, not dated/)).toBeInTheDocument();

    // A query that costs 500 CU-seconds on average is heavy enough to need a bigger capacity.
    fireEvent.change(within(step(4)).getByLabelText('Cost of a query'), { target: { value: '500' } });
    expect(
      await screen.findByRole('heading', { level: 2, name: /F64\s*F\d+/ }, FORECAST_WAIT)
    ).toBeInTheDocument();
    expect(within(step(4)).getByText(/A question runs 3 queries: 3 × 500 CU-s = about 1,500 CU-s of DAX/)).toBeInTheDocument();
  });

  it('keeps the assumptions that shape the answer under one plain heading, without an adoption ramp', async () => {
    renderApp();
    await screen.findByRole('heading', { level: 2, name: 'Choose a semantic model to start' }, FORECAST_WAIT);

    const summary = screen.getByText('Fine-tune the assumptions');
    const section = summary.closest('details') as HTMLDetailsElement;
    expect(section).toHaveTextContent('Peak hour 10:00 · keep under 80%');
    // The title is on its own line, so the line under it cannot run over it in a narrow column.
    expect(summary.nextElementSibling).toHaveTextContent('Peak hour 10:00');

    fireEvent.click(summary);
    expect(within(section).getByRole('heading', { name: 'How questions come in' })).toBeInTheDocument();
    expect(within(section).getByRole('heading', { name: 'How the capacity is sized' })).toBeInTheDocument();
    expect(within(section).getByRole('heading', { name: 'The existing load' })).toBeInTheDocument();
    expect(screen.queryByText(/adoption ramp/i)).toBeNull();
    expect(screen.queryByText('Advanced settings')).toBeNull();

    // The hours people ask in are step 3's and the margin step 4's, not expert settings; the two choices of "which busy day" are told apart.
    expect(within(section).queryByLabelText('First hour')).toBeNull();
    expect(within(section).queryByLabelText('Last hour')).toBeNull();
    expect(within(section).queryByLabelText(/Margin on the AI/)).toBeNull();
    expect(within(section).getByLabelText('Peak hour of questions')).toHaveValue('10');
    expect(within(section).getByLabelText('Share of sessions in the peak hour')).toHaveValue('18');
    expect(within(section).getByLabelText('Busy day of the AI traffic')).toBeInTheDocument();
    expect(within(section).queryByLabelText('Plan for')).toBeNull();
    expect(within(section).queryByLabelText('Busiest hour')).toBeNull();
    expect(section).toHaveTextContent('80% keeps 20% free');
    expect(section).not.toHaveTextContent('safety margin');

    fireEvent.change(within(section).getByLabelText('Peak utilization ceiling'), { target: { value: '60' } });
    expect(section).toHaveTextContent('keep under 60%');
    expect(section).toHaveTextContent('60% keeps 40% free');
    fireEvent.change(within(section).getByLabelText('Growth of the existing load'), { target: { value: '25' } });
    expect(within(section).getByLabelText('Growth of the existing load')).toHaveValue('25');
  });

  it('asks for the hours people ask in with the usage, and says when the peak hour is left outside them', async () => {
    renderApp();
    enterByHand();

    const when = within(step(3)).getByRole('group', { name: 'When will they ask?' });
    expect(within(when).getByLabelText('First hour')).toHaveValue('8');
    expect(within(when).getByLabelText('Last hour')).toHaveValue('18');
    expect(within(when).queryByRole('note')).toBeNull();

    // The peak hour of questions (10:00, in Fine-tune) is left outside the hours: the sessions are spread evenly, and both places say so.
    fireEvent.change(within(when).getByLabelText('First hour'), { target: { value: '12' } });
    expect(within(when).getByRole('note')).toHaveTextContent(/peak hour of questions \(10:00, set in Fine-tune\) is outside these hours/);
    const section = screen.getByText('Fine-tune the assumptions').closest('details') as HTMLDetailsElement;
    fireEvent.click(screen.getByText('Fine-tune the assumptions'));
    expect(within(section).getByRole('note')).toHaveTextContent(/10:00 is outside the hours people ask in \(step 3\)/);

    fireEvent.change(within(section).getByLabelText('Peak hour of questions'), { target: { value: '13' } });
    expect(within(when).queryByRole('note')).toBeNull();
    expect(within(section).queryByRole('note')).toBeNull();
  });

  it('asks for a margin on the AI’s CU-seconds beside the cost, starts it at 25%, and says so in the forecast', async () => {
    renderApp();
    // With no model chosen, step 4 only waits for one: the margin comes with the cost it pads.
    expect(within(step(4)).queryByLabelText(/Margin on the AI/)).toBeNull();

    enterByHand();
    fireEvent.change(within(step(4)).getByLabelText('Cost of a query'), { target: { value: '1' } });
    await screen.findByRole('heading', { level: 2, name: /F64 is enough/ }, FORECAST_WAIT);

    const margin = within(step(4)).getByLabelText('Margin on the AI’s CU-seconds');
    expect(margin).toHaveValue('25');
    expect(screen.getAllByText(/Sized with a 25% margin on the AI’s CU-seconds/).length).toBeGreaterThan(0);
    expect(screen.getByText(/Every CU-second of the AI carries a 25% margin/)).toBeInTheDocument();

    fireEvent.change(margin, { target: { value: '0' } });
    expect(await screen.findAllByText(/No margin on the AI’s CU-seconds: the forecast uses the cost as it was measured or typed/, undefined, FORECAST_WAIT)).not.toHaveLength(0);
    expect(screen.getByText(/No margin is added to the AI’s CU-seconds/)).toBeInTheDocument();

    fireEvent.change(margin, { target: { value: '60' } });
    expect((await screen.findAllByText(/Sized with a 60% margin/, undefined, FORECAST_WAIT)).length).toBeGreaterThan(0);
    // Held to what the planner accepts.
    fireEvent.change(margin, { target: { value: '900' } });
    expect(margin).toHaveValue('900');
    expect((await screen.findAllByText(/Sized with a 200% margin/, undefined, FORECAST_WAIT)).length).toBeGreaterThan(0);
  });

  it('copies the summary with the version of the planner that made it', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    renderApp();

    enterByHand();
    fireEvent.change(within(step(4)).getByLabelText('Cost of a query'), { target: { value: '1' } });
    await screen.findByRole('heading', { level: 2, name: /F64 is enough/ }, FORECAST_WAIT);
    fireEvent.click(screen.getByRole('button', { name: 'Copy summary' }));

    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const copied = String(writeText.mock.calls[0][0]);
    expect(copied).toMatch(/^# Fabric AI capacity plan/);
    expect(copied.endsWith(`Made with the AI Capacity Planner ${APP_BUILD_TEXT}.`)).toBe(true);
  });

  it('keeps the Calibrate tab for the admin’s own questions, with no file to import', () => {
    renderApp();
    fireEvent.click(screen.getByRole('tab', { name: 'Calibrate' }));
    expect(screen.getByRole('heading', { name: 'Measure your own questions' })).toBeInTheDocument();
    expect(screen.getByLabelText('Your questions, one per line')).toBeInTheDocument();
    expect(screen.queryByLabelText(/paste the rows/i)).toBeNull();
    expect(screen.queryByText(/Kusto|CSV/)).toBeNull();
    // No model is chosen yet: the tab says where to choose one, and measures nothing.
    expect(screen.getByRole('button', { name: 'Go to the plan' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Measure these questions' })).toBeDisabled();

    // What was typed is still there after a look at the plan.
    fireEvent.change(screen.getByLabelText('Your questions, one per line'), { target: { value: 'How many orders last month?' } });
    fireEvent.click(screen.getByRole('tab', { name: 'Plan' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Calibrate' }));
    expect(screen.getByLabelText('Your questions, one per line')).toHaveValue('How many orders last month?');
  });

  it('reports inputs that prevent a forecast instead of waiting forever', async () => {
    renderApp();

    enterByHand();
    fireEvent.change(within(step(3)).getByLabelText('People using it per day'), { target: { value: '900000' } });
    fireEvent.change(within(step(3)).getByLabelText('Questions per person per day'), { target: { value: '20' } });

    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText(/questions a day/i)).toBeInTheDocument();
  });

  it('keeps the method and its sources one tab away, with the page the data agent rates come from', () => {
    renderApp();
    fireEvent.click(screen.getByRole('tab', { name: 'Method' }));
    expect(screen.getByRole('heading', { name: 'What the planner estimates' })).toBeInTheDocument();
    const rates = screen.getByRole('link', { name: /Data agent consumption/ });
    expect(rates).toHaveAttribute('href', 'https://learn.microsoft.com/fabric/fundamentals/data-agent-consumption');
    expect(rates.closest('li')).toHaveTextContent('AI Query');
    expect(screen.getByRole('link', { name: /Manage surge protection/ })).toHaveAttribute('href', expect.stringContaining('learn.microsoft.com'));
    // The Copilot page gave the same rates for the Copilot, not for the data agent: it is not the source of these.
    expect(screen.queryByRole('link', { name: /Copilot consumption, usage, and billing in Fabric/ })).toBeNull();
  });
});
