import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import App from '@/App';
import { forgetEventsConnection } from '@/hooks/use-events-connection';
import { fetchEventsConnection } from '@/lib/flow/events-source';
import type { Catalog } from '@/lib/flow/services';
import { stubCapacityBaseline } from '@/lib/advisor/services';
import {
  CATALOG,
  F8,
  FINANCE,
  SALES,
  baselineWithDays,
  failure,
  fakeFlowServices,
  historyFromFuam,
  historyFromFuamDays,
  historyFromFuamRows,
  historyOf,
  historyWithBurst,
  historyWithHeavy,
  historyWithoutUser,
  historyWithXmla,
  model,
} from '@/test/fake-flow';
import { scaled } from '@/test/timing';
import { measurementFile, measurementFileOf } from '@/test/measurement-fixture';

// Charts are verified in the browser; here they only need to mount.
vi.mock('@microsoft/fabric-visuals', () => ({
  VegaVisual: () => <div data-testid="chart" />,
  useCssTheme: () => ({}),
}));

const SLOW = { timeout: scaled(15_000) };

const step = (number: number) => screen.getByRole('region', { name: new RegExp(`^Step ${number}:`) });
const chooseSales = async () => fireEvent.click(await screen.findByRole('checkbox', { name: /Sales/ }));
/** FUAM is where everything is read from, until the admin chooses the Capacity Metrics app, which says it is not supported. */
const chooseMetrics = async () => fireEvent.click(await screen.findByRole('radio', { name: 'Capacity Metrics app (not supported)' }));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.mocked(fetchEventsConnection).mockReset();
  forgetEventsConnection();
});

describe('the model-first flow', () => {
  it('takes the admin from a model to a recommendation, with nothing typed but the usage', async () => {
    render(<App flowServices={fakeFlowServices()} />);
    // Before a model is chosen the forecast area holds nothing of the plan: no size, no percentage, no score, no CU figure.
    const forecast = await screen.findByRole('region', { name: 'Forecast' });
    await within(forecast).findByRole('heading', { level: 2, name: 'Choose a semantic model to start' });
    expect(forecast.textContent).not.toMatch(/\bF\d+\b|%|confidence|\bCUs?\b|CU-s|CU seconds/i);
    await chooseSales();

    // The capacity and its load are found, not asked for, and the size is read, not chosen.
    expect(await within(step(1)).findByText(/Runs on/)).toHaveTextContent('Runs on capacity001 · F8');
    expect(await within(step(2)).findByRole('img', { name: /Hourly utilization of F8/ })).toBeInTheDocument();
    expect(within(step(2)).getByText('F8 · 8 CU')).toBeInTheDocument();
    expect(within(step(2)).queryByLabelText('Capacity size')).toBeNull();
    await waitFor(() => expect(within(step(2)).getByText('Done')).toBeInTheDocument());

    // What a query costs comes from the model's own history: its average, and the division it comes from.
    expect(await within(step(4)).findByText('93.6 CU-s ÷ 156 queries that ran on this model, from FUAM (last 14 days).')).toBeInTheDocument();
    expect(within(step(4)).getByLabelText('Cost of a query')).toHaveValue('0.6');
    expect(within(step(4)).getByLabelText('Queries per question')).toHaveValue('3');
    expect(within(step(4)).getByText(/A question runs 3 queries: 3 × 0\.6 CU-s = about 1\.8 CU-s of DAX/)).toBeInTheDocument();
    await waitFor(() => expect(within(step(4)).getByText('Done')).toBeInTheDocument());
    // The data agent's own cost is an option: nothing about it is asked, nor shown, until the admin wants it.
    expect(within(step(4)).queryByLabelText('Data agent cost per question')).toBeNull();
    expect(within(step(4)).queryByText('4,389 CU-s')).toBeNull();

    // The usage is the admin's to give, so it starts blank and the forecast stays a preview until it is in.
    const people = within(step(3)).getByLabelText('People using it per day');
    const questions = within(step(3)).getByLabelText('Questions per person per day');
    expect(people).toHaveValue('');
    expect(await screen.findByRole('note', undefined, SLOW)).toHaveTextContent(/your expected usage \(step 3\)/);
    fireEvent.change(people, { target: { value: '200' } });
    expect(screen.getByRole('note')).toBeInTheDocument();

    fireEvent.change(questions, { target: { value: '8' } });
    // The forecast of the placeholder numbers is not shown as the answer while the one for these is being worked out.
    expect(screen.getByRole('note')).toHaveTextContent('Working out the forecast from your numbers');
    expect(screen.getByRole('button', { name: 'Copy summary' })).toBeDisabled();
    await waitFor(() => expect(screen.queryByRole('note')).toBeNull());
    expect(within(step(3)).getByText('1,600 questions a day')).toBeInTheDocument();
    expect(await screen.findByText(/^Confidence: medium \(\d+\/100\)$/, undefined, SLOW)).toBeInTheDocument();
    expect(await screen.findByText(/F8 is enough/, undefined, SLOW)).toBeInTheDocument();
    // And once a model is chosen and its numbers are in, the same area shows a size, a percentage, a score and CU figures.
    expect(forecast.textContent).toMatch(/\bF8\b/);
    expect(forecast.textContent).toContain('%');
    expect(forecast.textContent).toMatch(/Confidence: medium/);
    expect(forecast.textContent).toMatch(/\bCU\b/);
    // It says what it counts, and what it does not.
    expect(screen.getByText(/This counts the DAX queries the questions run/)).toBeInTheDocument();
    // And what margin its figures carry, so nobody has to guess.
    expect(screen.getByText(/Sized with a 25% margin on the AI’s CU-seconds, so each AI figure includes it\./)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy summary' })).toBeEnabled();

    // Each chart comes with a key in words, bars and areas apart from lines, so no entry is cut short or mistaken for another.
    const dayKey = screen.getByRole('group', { name: 'What the day chart shows' });
    expect(within(dayKey).getByRole('list', { name: 'Areas' })).toHaveTextContent('Existing loadDAX queries');
    expect(within(dayKey).getByRole('list', { name: 'Lines' })).toHaveTextContent('Planning day · P95Full capacity · 100%Planning ceiling · 80%');
    const monthKey = screen.getByRole('group', { name: 'What the month chart shows' });
    expect(within(monthKey).getByRole('list', { name: 'Bars' })).toBeInTheDocument();
    expect(within(monthKey).getByRole('list', { name: 'Lines' })).toHaveTextContent('Full capacity · 100%');
  });

  it('lets the admin choose the days of the history the existing load is made from, one day as it was or several averaged, with no new read', async () => {
    const readLoad = vi.fn(async (request: Parameters<ReturnType<typeof fakeFlowServices>['readLoad']>[0]) => ({
      ok: true as const,
      // Read on a Sunday evening, as a real reading is: its first and its last day are partial.
      baseline: baselineWithDays({ capacityName: request.capacityName, currentSku: request.sku }, 6),
    }));
    render(<App flowServices={fakeFlowServices({ readLoad })} />);
    await chooseSales();

    // The calendar holds the real dates. A capacity is rarely as busy on a Sunday as on a Tuesday, so the working days are the start.
    const days = await within(step(2)).findByRole('group', { name: 'Days of the history' });
    const day = (date: string) => within(days).getByLabelText(new RegExp(`^${date}(,|$)`));
    for (const date of ['Mon 2 Nov', 'Tue 3 Nov', 'Fri 6 Nov', 'Mon 9 Nov', 'Fri 13 Nov']) expect(day(date)).toBeChecked();
    for (const date of ['Sat 7 Nov', 'Sun 8 Nov', 'Sat 14 Nov']) expect(day(date)).not.toBeChecked();
    // Today, read until 18:00 only, cannot be chosen.
    expect(day('Sun 15 Nov')).toBeDisabled();
    expect(within(days).getByRole('radio', { name: 'Several days' })).toBeChecked();
    expect(within(days).getByRole('button', { name: 'Working days' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(days).getByText('Each hour is the average of 10 working days (Mon 2 Nov to Fri 13 Nov). The busy-day line is their 95th percentile (P95).')).toBeInTheDocument();

    // The weekend, with the few days behind it said out loud.
    fireEvent.click(within(days).getByRole('button', { name: 'Weekend' }));
    for (const date of ['Sat 7 Nov', 'Sun 8 Nov', 'Sat 14 Nov']) expect(day(date)).toBeChecked();
    expect(day('Mon 2 Nov')).not.toBeChecked();
    expect(within(days).getByText(/Each hour is the average of Sat 7 Nov, Sun 8 Nov and Sat 14 Nov\..* Few days/)).toBeInTheDocument();

    // One more day, by hand.
    fireEvent.click(day('Mon 9 Nov'));
    expect(within(days).getByText(/Each hour is the average of 4 days picked \(Sat 7 Nov to Sat 14 Nov\)/)).toBeInTheDocument();
    expect(within(days).getByRole('button', { name: 'Weekend' })).toHaveAttribute('aria-pressed', 'false');

    // One day as it was: there is no busy day to plan for any more, and the chart has bars alone.
    expect(within(step(2)).getByText(/^The forecast adds the AI on top of this load, hour by hour, and recommends the smallest size that still has room\. Pick the days that look like the days people will ask on\./)).toBeInTheDocument();
    expect(within(step(2)).getByRole('group', { name: 'Plan for' })).toBeInTheDocument();
    fireEvent.click(within(days).getByRole('radio', { name: 'One day' }));
    expect(within(days).getByRole('button', { name: 'Busiest day' })).toHaveAttribute('aria-pressed', 'true');
    expect(day('Fri 13 Nov')).toBeChecked();
    expect(within(days).getByText(/^Fri 13 Nov, hour by hour as it was\. Its busiest hour reached \d+% of F8 at \d\d:00\.$/)).toBeInTheDocument();
    expect(within(step(2)).queryByRole('group', { name: 'Plan for' })).toBeNull();
    expect(within(step(2)).getByText('Utilization by hour')).toBeInTheDocument();
    expect(within(step(2)).queryByText('Busy day (P95)')).toBeNull();
    fireEvent.click(day('Sat 7 Nov'));
    expect(day('Sat 7 Nov')).toBeChecked();
    expect(day('Fri 13 Nov')).not.toBeChecked();
    expect(within(days).getByText(/^Sat 7 Nov, hour by hour as it was\./)).toBeInTheDocument();

    // Back to several days: the pick made before is still there. Then every day.
    fireEvent.click(within(days).getByRole('radio', { name: 'Several days' }));
    expect(within(days).getByText(/Each hour is the average of 4 days picked/)).toBeInTheDocument();
    fireEvent.click(within(days).getByRole('button', { name: 'Every day' }));
    expect(within(days).getByText(/Each hour is the average of 13 days \(Mon 2 Nov to Sat 14 Nov\)/)).toBeInTheDocument();
    expect(readLoad).toHaveBeenCalledTimes(1);
  });

  it('leaves the hours the capacity did not run out of the load, says how many, and shows the minutes it rejected requests', async () => {
    const whole = baselineWithDays({}, 6);
    const cells = whole.hourlyCells!;
    // The capacity was paused for 03:00 on two working days (Tue 3 and Wed 4 Nov): those hours wrote no readings.
    const coverage = cells.values.map((_, index) => (index >= 6 + 24 && index < 6 + 72 && (index - 6) % 24 === 3 ? 0 : 1));
    const readLoad = vi.fn(async (request: Parameters<ReturnType<typeof fakeFlowServices>['readLoad']>[0]) => ({
      ok: true as const,
      baseline: baselineWithDays(
        {
          capacityName: request.capacityName,
          currentSku: request.sku,
          hourlyCells: { ...cells, coverage },
          quality: { ...whole.quality, throttledMinutes: 120, rejectedMinutes: 45, flags: ['throttled'] },
        },
        6
      ),
    }));
    render(<App flowServices={fakeFlowServices({ readLoad })} />);
    await chooseSales();

    const days = await within(step(2)).findByRole('group', { name: 'Days of the history' });
    expect(within(days).getByText(/The capacity did not run 2 of these 240 hours \(it was paused\): they are left out of the averages, not counted as no use\./)).toBeInTheDocument();
    expect(within(step(2)).getByText('Throttled 120 min')).toBeInTheDocument();
    expect(within(step(2)).getByText('Requests rejected 45 min')).toBeInTheDocument();
    // They say what they cover: the whole reading, not the days picked below.
    expect(within(step(2)).getByText('These figures cover all 14 days read, not only the days you pick below.')).toBeInTheDocument();

    // A day taken as it was has no averaging to leave anything out of. The chips are counted over all 14 days and do not follow the pick.
    fireEvent.click(within(days).getByRole('radio', { name: 'One day' }));
    expect(within(days).queryByText(/did not run/)).toBeNull();
    expect(within(step(2)).getByText('Throttled 120 min')).toBeInTheDocument();
    expect(within(step(2)).getByText('Requests rejected 45 min')).toBeInTheDocument();
    expect(within(step(2)).getByText('These figures cover all 14 days read, not only the days you pick below.')).toBeInTheDocument();
  });

  it('adds the data agent’s own cost when the admin asks for it, from the tokens they give or from the agents the capacity runs, and never guesses it', async () => {
    render(<App flowServices={fakeFlowServices()} />);
    await chooseSales();
    await within(step(4)).findByText('Measured');
    fireEvent.change(within(step(3)).getByLabelText('People using it per day'), { target: { value: '200' } });
    fireEvent.change(within(step(3)).getByLabelText('Questions per person per day'), { target: { value: '8' } });
    expect(await screen.findByText(/F8 is enough/, undefined, SLOW)).toBeInTheDocument();

    // The result's own link takes the admin to the choice, without making it.
    fireEvent.click(screen.getByRole('button', { name: 'Count it too' }));
    const box = within(step(4)).getByRole('checkbox', { name: /Also count the data agent’s own cost/ });
    expect(box).toHaveFocus();
    expect(box).not.toBeChecked();

    // Counted, the cost of a question is not guessed: the field is empty, the forecast waits, and no starting value is shown.
    fireEvent.click(box);
    const cost = within(step(4)).getByLabelText('Data agent cost per question');
    expect(cost).toHaveValue('');
    expect(cost).toHaveAttribute('placeholder', 'Not set yet');
    expect(within(step(4)).getByText('Not set')).toBeInTheDocument();
    expect(await screen.findByRole('note')).toHaveTextContent(/Still needed: the cost of a query \(step 4\)\./);
    const estimate = within(step(4)).getByRole('group', { name: 'Estimate with' });
    expect(within(estimate).getByRole('radio', { name: 'Tokens' })).toBeChecked();
    expect(within(estimate).getByRole('radio', { name: 'This capacity’s agents · 4,389 CU-s a billing row' })).not.toBeChecked();
    expect(within(step(4)).getByLabelText('Input tokens')).toHaveValue('');
    expect(within(step(4)).getByLabelText('Output tokens')).toHaveValue('');

    // Whenever the tokens are the basis, a warning stands beside their fields: what a run reports is a fraction of what is billed.
    const warning = () => within(step(4)).getByText(/^The tokens a run reports leave out most of the billed calls \(measured in a lab: about a tenth of the billed CU-s\), so this basis understates the cost\./);
    expect(warning()).toHaveTextContent('Measure the agent itself with scripts/measure-data-agent.mjs (see docs/measuring-data-agents.md): that is the way to size it.');
    // The same words are in the tip of the field, which the keyboard reaches too.
    const tip = within(step(4)).getByRole('button', { name: 'About Input tokens' });
    fireEvent.focus(tip);
    expect(await screen.findByRole('tooltip')).toHaveTextContent('so this basis understates the cost');
    fireEvent.blur(tip);

    // The tokens the admin gives are priced at the published rates, and the sum is spelled out.
    fireEvent.change(within(step(4)).getByLabelText('Input tokens'), { target: { value: '50000' } });
    fireEvent.change(within(step(4)).getByLabelText('Cached'), { target: { value: '50' } });
    fireEvent.change(within(step(4)).getByLabelText('Output tokens'), { target: { value: '2000' } });
    expect(cost).toHaveValue('3550');
    expect(warning()).toBeInTheDocument();
    expect(within(step(4)).getByText('Your estimate')).toBeInTheDocument();
    expect(
      within(step(4)).getByText(/A question reads 25,000 tokens at 100 CU-s per 1,000 and 25,000 cached tokens at 10, and writes 2,000 at 400: 2,500 \+ 250 \+ 800 = about 3,550 CU-s\./)
    ).toBeInTheDocument();
    expect(within(estimate).getByRole('radio', { name: 'Tokens · 3,550' })).toBeChecked();

    // The tokens drive the cost: 3,000 output tokens instead of 2,000 add 400 CU-s, with nothing to confirm.
    fireEvent.change(within(step(4)).getByLabelText('Output tokens'), { target: { value: '3000' } });
    expect(cost).toHaveValue('3950');
    expect(within(step(4)).getByText('Your estimate')).toBeInTheDocument();
    expect(within(step(4)).getByText(/2,500 \+ 250 \+ 1,200 = about 3,950 CU-s\./)).toBeInTheDocument();

    // The agents the capacity already runs are a choice, and they give the cost of a billing row: nothing for a question until the rows a question leaves are said.
    fireEvent.click(within(estimate).getByRole('radio', { name: 'This capacity’s agents · 4,389 CU-s a billing row' }));
    expect(cost).toHaveValue('');
    expect(within(step(4)).getByText('Not set')).toBeInTheDocument();
    expect(within(step(4)).getByText(/Not set yet: say how many billing rows a question of your agent leaves/)).toBeInTheDocument();
    expect(within(step(4)).getByText(/On this capacity, 205 billing rows of 1 data agent cost 4,389 CU-s a billing row on average/)).toBeInTheDocument();
    expect(within(step(4)).queryByText(/averaged 4,389 CU-s each/)).toBeNull();
    expect(within(step(4)).queryByLabelText('Output tokens')).toBeNull();
    // The warning belongs to the tokens: another basis has no tokens to understate.
    expect(within(step(4)).queryByText(/The tokens a run reports leave out most of the billed calls/)).toBeNull();
    expect(within(step(4)).queryByRole('button', { name: /^Use / })).toBeNull();

    // 2.2 billing rows a question: 2.2 × 4,389.4 = 9,657 CU-s. The confidence says they are other agents.
    fireEvent.change(within(step(4)).getByLabelText('Billing rows a question leaves'), { target: { value: '2.2' } });
    expect(cost).toHaveValue('9657');
    expect(within(step(4)).getByText('From other agents')).toBeInTheDocument();
    expect(within(step(4)).getByText(/2.2 billing rows a question × 4,389 CU-s a billing row \(205 billing rows of 1 other data agent, last 14 days\)\./)).toBeInTheDocument();
    expect(await screen.findByText(/Upscale to F\d+/, undefined, SLOW)).toBeInTheDocument();
    expect(screen.getByText('Added load from the data agent')).toBeInTheDocument();
    expect(screen.queryByText(/This counts the DAX queries the questions run/)).toBeNull();

    // The questions those rows were for say it the other way: the total of the rows over the questions (899,830 CU-s over 100 questions).
    fireEvent.blur(within(step(4)).getByLabelText('Billing rows a question leaves'));
    fireEvent.change(within(step(4)).getByLabelText('Or the questions those rows were for'), { target: { value: '100' } });
    expect(cost).toHaveValue('8998');
    expect(within(step(4)).getByLabelText('Billing rows a question leaves')).toHaveValue('2.05');

    // A number typed by the admin is neither basis, and the plan says it is theirs.
    fireEvent.change(cost, { target: { value: '2000' } });
    fireEvent.blur(cost);
    expect(within(step(4)).getByText('Typed by you.')).toBeInTheDocument();
    expect(within(estimate).getByRole('radio', { name: 'Tokens · 3,950' })).not.toBeChecked();
    expect(within(estimate).getByRole('radio', { name: 'This capacity’s agents · 4,389 CU-s a billing row' })).not.toBeChecked();

    // Choosing the tokens again brings back what they come to.
    fireEvent.click(within(estimate).getByRole('radio', { name: 'Tokens · 3,950' }));
    expect(cost).toHaveValue('3950');
    expect(within(step(4)).getByLabelText('Output tokens')).toHaveValue('3000');

    fireEvent.click(box);
    expect(within(step(4)).queryByLabelText('Data agent cost per question')).toBeNull();
    expect(await screen.findByText(/F8 is enough/, undefined, SLOW)).toBeInTheDocument();
  }, scaled(40_000));

  it('takes a measurement of the data agent from a file: its cost per question, its queries, who and when, in the plan, the result and the summary, and gives them back on removal', async () => {
    render(<App flowServices={fakeFlowServices()} />);
    await chooseSales();
    await within(step(4)).findByText('Measured');
    fireEvent.change(within(step(3)).getByLabelText('People using it per day'), { target: { value: '200' } });
    fireEvent.change(within(step(3)).getByLabelText('Questions per person per day'), { target: { value: '8' } });
    expect(await screen.findByText(/F8 is enough/, undefined, SLOW)).toBeInTheDocument();
    fireEvent.click(within(step(4)).getByRole('checkbox', { name: /Also count the data agent’s own cost/ }));
    const historyCost = within(step(4)).getByLabelText('Cost of a query');
    expect(historyCost).toHaveValue('0.6');

    // A file that is not a measurement changes nothing and says why, in one sentence.
    const input = within(step(4)).getByLabelText('Load a measurement file');
    fireEvent.change(input, { target: { files: [measurementFileOf({ version: 1, workloads: [] }, 'scenario.json')] } });
    expect(await within(step(4)).findByRole('alert')).toHaveTextContent('This file is not a data agent measurement');
    expect(within(step(4)).getByLabelText('Data agent cost per question')).toHaveValue('');

    // The file the script writes: the mean of the agent's rows, how many questions, which day, which agent.
    fireEvent.change(input, { target: { files: [measurementFileOf()] } });
    await waitFor(() => expect(within(step(4)).getByLabelText('Data agent cost per question')).toHaveValue('500'));
    expect(within(step(4)).queryByRole('alert')).toBeNull();
    expect(within(step(4)).getByText(/^Measured on 2 questions, 8 Dec 2026 · Contoso orders agent\. The agent’s own rows only/)).toBeInTheDocument();
    // The agent's figure and the cost of a query it set both say so: two questions are few.
    expect(within(step(4)).getAllByText('Few questions')).toHaveLength(2);
    // Another basis is not offered while a measurement is held: Remove is the one way out of it, never a keystroke on a radio.
    expect(within(step(4)).queryByRole('group', { name: 'Estimate with' })).toBeNull();
    expect(within(step(4)).queryByLabelText('Input tokens')).toBeNull();
    // Its queries are measured too: 1.5 a question, and 1.5 CU-s of DAX over 3 queries, 0.5 CU-s each, and the field no longer calls them an assumption.
    expect(within(step(4)).getByLabelText('Queries per question')).toHaveValue('1.5');
    expect(within(step(4)).queryByText('An assumption: the app does not measure it.')).toBeNull();
    expect(within(step(4)).getByText('Set by your measurement of the data agent.')).toBeInTheDocument();
    expect(within(step(4)).getByLabelText('Cost of a query')).toHaveValue('0.5');
    expect(within(step(4)).getByText(/^Set by your measurement of Contoso orders agent \(2 questions\): 1\.5 queries a question at 0\.5 CU-s each\./)).toBeInTheDocument();
    // It changed nothing else: not the capacity, nor the people, nor the model.
    expect(within(step(3)).getByLabelText('People using it per day')).toHaveValue('200');
    expect(within(step(1)).getByRole('checkbox', { name: /Sales/ })).toBeChecked();

    // The forecast follows it, and says on what it rests.
    expect(await screen.findByText(/Added load from the data agent/, undefined, SLOW)).toBeInTheDocument();
    expect(screen.getByText(/Data agent cost per question: 500 CU-s, measured on 2 questions, 8 Dec 2026 \(Contoso orders agent\)/)).toBeInTheDocument();

    // Loading again replaces it.
    const again = measurementFile() as { agent: { name: string } };
    again.agent.name = 'Another agent';
    fireEvent.change(input, { target: { files: [measurementFileOf(again)] } });
    expect(await within(step(4)).findByText(/^Measured on 2 questions, 8 Dec 2026 · Another agent\./)).toBeInTheDocument();

    // Removing returns the agent to not measured, and the model's own history gives back what a query costs.
    fireEvent.click(within(step(4)).getByRole('button', { name: 'Remove the measurement' }));
    expect(within(step(4)).getByLabelText('Data agent cost per question')).toHaveValue('');
    expect(within(step(4)).getByText('Not set')).toBeInTheDocument();
    await waitFor(() => expect(within(step(4)).getByLabelText('Cost of a query')).toHaveValue('0.6'));
    expect(within(step(4)).getByLabelText('Queries per question')).toHaveValue('3');
    expect(within(step(4)).queryByRole('button', { name: 'Remove the measurement' })).toBeNull();
  }, scaled(40_000));

  it('takes a figure typed with how it was measured as a measurement, and a number without them as a number', async () => {
    render(<App flowServices={fakeFlowServices()} />);
    await chooseSales();
    await within(step(4)).findByText('Measured');
    fireEvent.click(within(step(4)).getByRole('checkbox', { name: /Also count the data agent’s own cost/ }));
    fireEvent.click(within(step(4)).getByRole('button', { name: 'I have a measured figure' }));
    const form = within(step(4)).getByRole('group', { name: 'A measured figure' });
    fireEvent.change(within(form).getByLabelText('Mean CU-s per question'), { target: { value: '1200' } });
    expect(within(form).getByRole('button', { name: 'Use this figure' })).toBeDisabled();
    fireEvent.change(within(form).getByLabelText('Questions it is the mean of'), { target: { value: '12' } });
    fireEvent.change(within(form).getByLabelText('Date measured'), { target: { value: '2026-12-01' } });
    fireEvent.change(within(form).getByLabelText('Measured with'), { target: { value: 'capacity-metrics' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Use this figure' }));

    expect(within(step(4)).getByLabelText('Data agent cost per question')).toHaveValue('1200');
    expect(within(step(4)).getByText(/^Measured on 12 questions, 1 Dec 2026 · with the Capacity Metrics app\./)).toBeInTheDocument();
    // The DAX stays what the history gave: a typed figure has no queries.
    expect(within(step(4)).getByLabelText('Cost of a query')).toHaveValue('0.6');

    // A number the admin types over it is theirs: nothing is called measured any more.
    const cost = within(step(4)).getByLabelText('Data agent cost per question');
    fireEvent.change(cost, { target: { value: '1500' } });
    fireEvent.blur(cost);
    expect(within(step(4)).getByText('Typed by you.')).toBeInTheDocument();
    expect(within(step(4)).queryByText(/^Measured on 12 questions/)).toBeNull();
    expect(within(step(4)).queryByRole('button', { name: 'Remove the measurement' })).toBeNull();
  }, scaled(40_000));

  it('says what queries that ran together do to the average, without a choice about them, and plans with the figure the admin picks', async () => {
    render(<App flowServices={fakeFlowServices({ readHistory: vi.fn(async () => ({ ok: true as const, history: historyWithBurst() })) })} />);
    await chooseMetrics();
    await chooseSales();

    await within(step(4)).findByText('Measured');
    const cost = within(step(4)).getByLabelText('Cost of a query');
    expect(cost).toHaveValue('0.3597');
    // The line under the cost says what the figure is: here, the division behind the average.
    expect(within(step(4)).getByText(/^353 CU-s ÷ 980 queries that ran on this model, from the Capacity Metrics app \(last 14 days\)\./)).toBeInTheDocument();
    // Only facts, and what may be done about them: nothing to leave out, and no word that reads as Fabric's bursting.
    const note = within(step(4)).getByText(/71% of these queries \(692\) ran within 4 hours/);
    expect(note).toHaveTextContent(
      '71% of these queries (692) ran within 4 hours from Nov 12 and averaged 0.01 CU-s each. The other 288 averaged 1.2 CU-s each. That pulls the average down: if your questions will look like the others, plan with P95 or type a number.'
    );
    expect(within(step(4)).queryByText(/burst/i)).toBeNull();

    // The average is chosen, and the other figures the history gives are listed with what each is.
    const plan = within(step(4)).getByRole('group', { name: 'Plan with' });
    expect(within(plan).getAllByRole('radio').map((radio) => radio.getAttribute('value'))).toEqual(['average', 'p95', 'heaviest']);
    expect(within(plan).getByRole('radio', { name: 'Average 0.36 CU-s' })).toBeChecked();
    expect(within(plan).getByRole('radio', { name: 'Average 0.36 CU-s' })).toHaveAccessibleDescription('The expected cost: 353 CU-s ÷ 980 queries that ran.');
    expect(within(plan).getByRole('radio', { name: 'P95 1.2 CU-s' })).toHaveAccessibleDescription(
      'About 95 in 100 queries cost this or less: an estimate, as Fabric reports each hour and not each query. Above the average: a cautious plan.'
    );

    // The line under the cost follows the figure chosen, and the note stays as a fact, no longer as advice.
    fireEvent.click(within(plan).getByRole('radio', { name: 'P95 1.2 CU-s' }));
    expect(within(step(4)).getByLabelText('Cost of a query')).toHaveValue('1.2');
    expect(within(step(4)).getByText('Measured')).toBeInTheDocument();
    expect(within(plan).getByRole('radio', { name: 'P95 1.2 CU-s' })).toBeChecked();
    expect(within(step(4)).getByText(/^About 95 in 100 of the 980 queries on this model, from the Capacity Metrics app \(last 14 days\) cost this or less \(an estimate\)\./)).toBeInTheDocument();
    expect(within(step(4)).queryByText(/^353 CU-s ÷ 980 queries/)).toBeNull();
    expect(within(step(4)).getByText(/71% of these queries/)).toHaveTextContent('That pulls the average away from what the others cost.');

    fireEvent.click(within(plan).getByRole('radio', { name: 'Average 0.36 CU-s' }));
    expect(within(step(4)).getByLabelText('Cost of a query')).toHaveValue('0.3597');
  });

  it('leaves out the operations with no user, says how many and what they cost, and plans with the queries someone ran', async () => {
    render(<App flowServices={fakeFlowServices({ readHistory: vi.fn(async () => ({ ok: true as const, history: historyWithoutUser() })) })} />);
    await chooseMetrics();
    await chooseSales();
    await within(step(4)).findByText('Measured');

    // The average is over the 288 queries someone ran, not the 980 operations the hourly table counts.
    expect(within(step(4)).getByLabelText('Cost of a query')).toHaveValue('1.2');
    expect(within(step(4)).getByText(/^346 CU-s ÷ 288 queries that ran on this model, from the Capacity Metrics app \(last 14 days\)\./)).toBeInTheDocument();
    const note = within(step(4)).getByText(/692 operations on this model had no user/);
    expect(note).toHaveTextContent(
      '692 operations on this model had no user and cost 6.92 CU-s in all: they are not counted. They may be requests the capacity rejected while it was throttling (those never start), answers from a cache or work the service started; the app does not say which. The figures are over the 288 queries someone ran, including any answered from the cache.'
    );
    // The spell was these operations, and they are out: nothing is left to say about queries that ran together.
    expect(within(step(4)).queryByText(/ran within/)).toBeNull();
    const plan = within(step(4)).getByRole('group', { name: 'Plan with' });
    expect(within(plan).getByRole('radio', { name: 'Average 1.2 CU-s' })).toHaveAccessibleDescription('The expected cost: 346 CU-s ÷ 288 queries that ran.');
  });

  it('gives the heaviest query as a worst case, and goes back to the history from a number the admin typed', async () => {
    render(<App flowServices={fakeFlowServices({ readHistory: vi.fn(async () => ({ ok: true as const, history: historyWithHeavy() })) })} />);
    await chooseMetrics();
    await chooseSales();
    await within(step(4)).findByText('Measured');

    // One costly query is listed, and it is the costliest figure of the history.
    expect(within(step(4)).getByText(/1 costly query \(15\.01 CU-s and more\) is <1% of the queries and carries 4% of the CU-s\./)).toBeInTheDocument();
    const plan = within(step(4)).getByRole('group', { name: 'Plan with' });
    fireEvent.click(within(plan).getByRole('radio', { name: 'Heaviest 15.01 CU-s' }));
    expect(within(step(4)).getByLabelText('Cost of a query')).toHaveValue('15.008');
    expect(within(plan).getByRole('radio', { name: 'Heaviest 15.01 CU-s' })).toHaveAccessibleDescription(/The costliest query seen \(Nov 14, 18:32 UTC\)\. A worst case/);

    // A number typed by the admin leaves every figure unchosen, and says the plan no longer holds the history.
    const field = within(step(4)).getByLabelText('Cost of a query');
    fireEvent.change(field, { target: { value: '2' } });
    fireEvent.blur(field);
    expect(within(step(4)).getByText('Your number')).toBeInTheDocument();
    expect(within(plan).getByRole('radio', { name: 'Heaviest 15.01 CU-s' })).not.toBeChecked();
    expect(within(step(4)).getByText(/The plan holds your number, not the history\. Pick one of these to use the history\./)).toBeInTheDocument();

    fireEvent.click(within(plan).getByRole('radio', { name: 'Average 0.36 CU-s' }));
    expect(within(step(4)).getByLabelText('Cost of a query')).toHaveValue('0.3597');
    expect(within(step(4)).getByText('Measured')).toBeInTheDocument();
  });

  it('plans row-level security as a visible assumption on a cost the admin typed: the box follows what Power BI says, and the percentage is the admin’s', async () => {
    const readSecurity = vi.fn(async () => ({ rls: true, reason: null, aborted: false }));
    render(<App flowServices={fakeFlowServices({ readSecurity })} />);
    fireEvent.click(await screen.findByRole('checkbox', { name: /Finance/ }));
    await within(step(4)).findByText(/^No queries seen on this model in the last 14 days\./);

    // A cost nobody gave has no extra to plan: the box comes with the number the admin types.
    expect(within(step(4)).getByLabelText('Cost of a query')).toHaveValue('');
    expect(within(step(4)).queryByRole('checkbox', { name: /Row-level security applies to the people who will ask/ })).toBeNull();
    await waitFor(() => expect(readSecurity).toHaveBeenCalled());
    await act(async () => {
      await Promise.all(readSecurity.mock.results.map((result) => result.value));
    });
    fireEvent.change(within(step(4)).getByLabelText('Cost of a query'), { target: { value: '1' } });

    // Power BI says the model defines roles: the box is ticked with the default assumption, and the average is the admin's.
    const box = await within(step(4)).findByRole('checkbox', { name: /Row-level security applies to the people who will ask/ });
    await waitFor(() => expect(box).toBeChecked());
    expect(within(step(4)).getByText('Power BI reports that this model defines roles.')).toBeInTheDocument();
    expect(within(step(4)).getByLabelText('Cost of a query')).toHaveValue('1');
    const extra = within(step(4)).getByLabelText('Extra cost with row-level security');
    expect(extra).toHaveValue('25');
    expect(within(step(4)).getByText(/3 × 1 CU-s × 1\.25 for row-level security = about 3\.75 CU-s of DAX\./)).toBeInTheDocument();
    expect(within(step(4)).getByText(/A planning assumption, not a measurement/)).toBeInTheDocument();

    fireEvent.change(extra, { target: { value: '100' } });
    expect(within(step(4)).getByText(/3 × 1 CU-s × 2 for row-level security = about 6 CU-s of DAX\./)).toBeInTheDocument();

    fireEvent.click(box);
    expect(box).not.toBeChecked();
    expect(within(step(4)).queryByLabelText('Extra cost with row-level security')).toBeNull();
    expect(within(step(4)).getByText(/A question runs 3 queries: 3 × 1 CU-s = about 3 CU-s of DAX\./)).toBeInTheDocument();
  });

  it('offers no box for row-level security on a cost read from the history, and says in a line what the history holds when the model defines roles', async () => {
    const readSecurity = vi.fn(async () => ({ rls: true, reason: null, aborted: false }));
    render(<App flowServices={fakeFlowServices({ readSecurity, readHistory: vi.fn(async () => ({ ok: true as const, history: historyWithHeavy() })) })} />);
    await chooseMetrics();
    await chooseSales();
    await within(step(4)).findByText('Measured');

    // The queries that role members ran have their roles in their cost, and the app cannot say how many those were: a line, no box.
    expect(
      await within(step(4)).findByText(/This model defines roles\. Their cost is in the history for the queries that report viewers ran; the Capacity Metrics app does not record roles, so it cannot say how many those were\./)
    ).toBeInTheDocument();
    expect(within(step(4)).queryByRole('checkbox', { name: /Row-level security applies to the people who will ask/ })).toBeNull();
    expect(within(step(4)).queryByLabelText('Extra cost with row-level security')).toBeNull();
    expect(within(step(4)).queryByText(/ran with them/)).toBeNull();
    expect(within(step(4)).getByLabelText('Cost of a query')).toHaveValue('0.3597');

    // A number the admin types is no longer the history, which has no roles to count for it: the box comes, ticked.
    const field = within(step(4)).getByLabelText('Cost of a query');
    fireEvent.change(field, { target: { value: '2' } });
    fireEvent.blur(field);
    const box = await within(step(4)).findByRole('checkbox', { name: /Row-level security applies to the people who will ask/ });
    await waitFor(() => expect(box).toBeChecked());
    expect(within(step(4)).getByText(/3 × 2 CU-s × 1\.25 for row-level security = about 7\.5 CU-s of DAX\./)).toBeInTheDocument();
    expect(within(step(4)).queryByText(/This model defines roles\. Their cost is in the history/)).toBeNull();

    // Back to the history's figure: the extra the app added goes with it, and the line comes back.
    fireEvent.click(within(within(step(4)).getByRole('group', { name: 'Plan with' })).getByRole('radio', { name: 'Average 0.36 CU-s' }));
    await waitFor(() => expect(within(step(4)).queryByRole('checkbox', { name: /Row-level security applies to the people who will ask/ })).toBeNull());
    expect(within(step(4)).getByText(/This model defines roles\. Their cost is in the history/)).toBeInTheDocument();
    expect(within(step(4)).getByLabelText('Cost of a query')).toHaveValue('0.3597');
  });

  it('keeps an extra the admin chose when the cost goes back to the history, warns that it may count the roles twice, and lets them take it off', async () => {
    const readSecurity = vi.fn(async () => ({ rls: true, reason: null, aborted: false }));
    render(<App flowServices={fakeFlowServices({ readSecurity, readHistory: vi.fn(async () => ({ ok: true as const, history: historyWithHeavy() })) })} />);
    await chooseSales();
    await within(step(4)).findByText('Measured');

    // A typed number brings the box, ticked. The admin rules on it (off, then on), then picks the history's figure again.
    fireEvent.change(within(step(4)).getByLabelText('Cost of a query'), { target: { value: '2' } });
    const box = await within(step(4)).findByRole('checkbox', { name: /Row-level security applies to the people who will ask/ });
    await waitFor(() => expect(box).toBeChecked());
    fireEvent.click(box);
    fireEvent.click(box);
    expect(box).toBeChecked();
    fireEvent.click(within(within(step(4)).getByRole('group', { name: 'Plan with' })).getByRole('radio', { name: 'Average 0.36 CU-s' }));

    // The extra stays on the history's cost, with a warning: the history already has the roles of the viewers it counts.
    expect(await within(step(4)).findByText(/The history already has their cost for the queries that report viewers ran, so this may count them twice\./)).toBeInTheDocument();
    expect(within(step(4)).getByLabelText('Extra cost with row-level security')).toHaveValue('25');
    expect(within(step(4)).queryByText(/This model defines roles\. Their cost is in the history/)).toBeNull();

    fireEvent.click(within(step(4)).getByRole('checkbox', { name: /Row-level security applies to the people who will ask/ }));
    expect(within(step(4)).queryByRole('checkbox', { name: /Row-level security applies to the people who will ask/ })).toBeNull();
    expect(within(step(4)).getByText(/This model defines roles\. Their cost is in the history/)).toBeInTheDocument();
  });

  it('says nothing about row-level security when Power BI reports that the model defines no roles, whatever the cost comes from', async () => {
    const readSecurity = vi.fn(async () => ({ rls: false, reason: null, aborted: false }));
    render(<App flowServices={fakeFlowServices({ readSecurity })} />);
    await chooseSales();
    await within(step(4)).findByText('Measured');
    await waitFor(() => expect(readSecurity).toHaveBeenCalled());
    await act(async () => {
      await Promise.all(readSecurity.mock.results.map((result) => result.value));
    });

    // The history, then a number typed by the admin: no box, no line, no hint.
    expect(within(step(4)).queryByText(/Row-level security|defines no roles|defines roles/)).toBeNull();
    fireEvent.change(within(step(4)).getByLabelText('Cost of a query'), { target: { value: '2' } });
    expect(within(step(4)).getByText('Your number')).toBeInTheDocument();
    expect(within(step(4)).queryByRole('checkbox', { name: /Row-level security applies to the people who will ask/ })).toBeNull();
    expect(within(step(4)).queryByText(/Row-level security|defines no roles|defines roles/)).toBeNull();
    expect(within(step(4)).getByText(/A question runs 3 queries: 3 × 2 CU-s = about 6 CU-s of DAX\./)).toBeInTheDocument();
  });

  it('says nothing about row-level security on a cost nothing measured, when the model defines no roles', async () => {
    const readSecurity = vi.fn(async () => ({ rls: false, reason: null, aborted: false }));
    render(<App flowServices={fakeFlowServices({ readSecurity })} />);
    fireEvent.click(await screen.findByRole('checkbox', { name: /Finance/ }));
    await within(step(4)).findByText(/^No queries seen on this model in the last 14 days\./);
    await waitFor(() => expect(readSecurity).toHaveBeenCalled());
    await act(async () => {
      await Promise.all(readSecurity.mock.results.map((result) => result.value));
    });

    expect(within(step(4)).queryByRole('checkbox', { name: /Row-level security applies to the people who will ask/ })).toBeNull();
    expect(within(step(4)).queryByText(/Row-level security|defines no roles|defines roles/)).toBeNull();
  });

  it('offers the box, empty, on a cost the admin typed when the app could not check for roles, and says nothing on a history cost', async () => {
    const readSecurity = vi.fn(async () => ({ rls: null, reason: 'Power BI did not say.', aborted: false }));
    render(<App flowServices={fakeFlowServices({ readSecurity })} />);
    fireEvent.click(await screen.findByRole('checkbox', { name: /Finance/ }));
    await within(step(4)).findByText(/^No queries seen on this model in the last 14 days\./);
    fireEvent.change(within(step(4)).getByLabelText('Cost of a query'), { target: { value: '2' } });

    const box = await within(step(4)).findByRole('checkbox', { name: /Row-level security applies to the people who will ask/ });
    expect(await within(step(4)).findByText('The app could not check whether this model defines roles.')).toBeInTheDocument();
    expect(box).not.toBeChecked();
    fireEvent.click(box);
    expect(within(step(4)).getByLabelText('Extra cost with row-level security')).toHaveValue('25');

    // A model with history: the history has no box, and with no answer from Power BI no line either.
    fireEvent.click(screen.getByRole('checkbox', { name: /Finance/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: /Sales/ }));
    await within(step(4)).findByText('Measured');
    await waitFor(() => expect(readSecurity).toHaveBeenCalledTimes(2));
    await act(async () => {
      await Promise.all(readSecurity.mock.results.map((result) => result.value));
    });
    expect(within(step(4)).queryByRole('checkbox', { name: /Row-level security applies to the people who will ask/ })).toBeNull();
    expect(within(step(4)).queryByText(/This model defines roles|could not check/)).toBeNull();
  });

  it('lets the admin type the cost of a query, and shows that it is their number', async () => {
    render(<App flowServices={fakeFlowServices()} />);
    await chooseSales();
    await within(step(4)).findByText('Measured');
    const cost = within(step(4)).getByLabelText('Cost of a query');

    fireEvent.change(cost, { target: { value: '2.5' } });
    expect(within(step(4)).getByText('Your number')).toBeInTheDocument();
    expect(within(step(4)).getByText(/A question runs 3 queries: 3 × 2\.5 CU-s = about 7\.5 CU-s of DAX/)).toBeInTheDocument();

    fireEvent.change(within(step(4)).getByLabelText('Queries per question'), { target: { value: '4' } });
    expect(within(step(4)).getByText(/A question runs 4 queries: 4 × 2\.5 CU-s = about 10 CU-s of DAX/)).toBeInTheDocument();
  });

  it('asks for a margin on the AI’s CU-seconds below the cost, says what it cannot cover on a cost read from the history, and says nothing on a number the admin typed', async () => {
    render(<App flowServices={fakeFlowServices()} />);
    await chooseSales();
    await within(step(4)).findByText('Measured');

    const margin = within(step(4)).getByLabelText('Margin on the AI’s CU-seconds');
    expect(margin).toHaveValue('25');
    expect(within(step(4)).getByText(/The cost comes from the history, which counts every kind of traffic on the model, not what an AI agent will ask\./)).toBeInTheDocument();
    expect(within(step(4)).getByText(/A margin does not cover that; measuring your own questions narrows it\./)).toBeInTheDocument();
    // A bigger margin does not change that: what the history cannot know is not a matter of size.
    fireEvent.change(margin, { target: { value: '100' } });
    expect(within(step(4)).getByText(/A margin does not cover that/)).toBeInTheDocument();

    // The admin’s own number is theirs: the history has nothing to say about it.
    fireEvent.change(within(step(4)).getByLabelText('Cost of a query'), { target: { value: '2.5' } });
    expect(within(step(4)).queryByText(/A margin does not cover that/)).toBeNull();
    expect(within(step(4)).getByLabelText('Margin on the AI’s CU-seconds')).toHaveValue('100');
  });

  it('stops at the number of models the plan holds, and says so', async () => {
    const models = Array.from({ length: 13 }, (_, i) => model(`${String(i).padStart(8, '0')}-0000-0000-0000-000000000000`, `Model ${i}`));
    const catalog: Catalog = { ...CATALOG, models };
    render(<App flowServices={fakeFlowServices({ loadCatalog: vi.fn(async () => ({ ok: true as const, catalog })) })} />);

    const list = await within(step(1)).findByRole('list', { name: 'Semantic models' });
    // The name of a row runs the model's name into its workspace, so a number ends where the next character is not a digit.
    const row = (i: number) => within(list).getByRole('checkbox', { name: new RegExp(`^Model ${i}\\D`) });
    for (let i = 0; i < 12; i += 1) fireEvent.click(row(i));

    expect(row(12)).toBeDisabled();
    expect(within(step(1)).getByText('The plan holds up to 12 models. Remove one to add another.')).toBeInTheDocument();
    fireEvent.click(row(0));
    expect(row(12)).toBeEnabled();
  });

  it('shows what the history of several models does and does not measure, and asks which one the probes are for', async () => {
    render(<App flowServices={fakeFlowServices()} />);
    await chooseSales();
    fireEvent.click(await screen.findByRole('checkbox', { name: /Finance/ }));

    const finance = await within(step(4)).findByRole('group', { name: 'Finance' });
    expect(within(finance).getByText(/^No queries seen on this model in the last 14 days\./)).toBeInTheDocument();
    expect(within(finance).getByText('Not measured')).toBeInTheDocument();
    expect(within(finance).getByLabelText('Cost of a query')).toHaveValue('');
    expect(within(within(step(4)).getByRole('group', { name: 'Sales' })).getByText('Measured')).toBeInTheDocument();
    expect(within(step(4)).getByLabelText('Model to measure with test queries')).toHaveValue(SALES.id);
    expect(within(step(4)).getByRole('button', { name: 'Measure Sales with test queries' })).toBeInTheDocument();
  });

  it('plans one capacity at a time', async () => {
    render(<App flowServices={fakeFlowServices()} />);
    await chooseSales();

    expect(screen.getByRole('checkbox', { name: /Elsewhere/ })).toBeDisabled();
    expect(screen.getByRole('checkbox', { name: /Finance/ })).toBeEnabled();
  });

  it('takes the admin to the step the forecast is still waiting for', async () => {
    render(<App flowServices={fakeFlowServices()} />);
    await chooseSales();

    // The capacity and the cost are read by themselves, so only the usage is left.
    await waitFor(() => expect(screen.getByRole('note')).toHaveTextContent(/Still needed: your expected usage \(step 3\)\./), SLOW);
    fireEvent.click(within(screen.getByRole('note')).getByRole('button', { name: 'Go to step 3' }));

    expect(within(step(3)).getByLabelText('People using it per day')).toHaveFocus();
  });

  it('shows what the admin has to do about a thin sample of queries', async () => {
    const readHistory = vi.fn(async () => ({ ok: true as const, history: historyOf(205, 899_830, 12) }));
    render(<App flowServices={fakeFlowServices({ readHistory })} />);
    await chooseSales();

    const sales = await within(step(4)).findByRole('group', { name: /Sales/ });
    expect(await within(sales).findByText('Not measured')).toBeInTheDocument();
    expect(within(sales).getByText(/^Only 12 queries seen in the last 14 days, too few to rely on\./)).toBeInTheDocument();
    expect(within(sales).getByLabelText('Cost of a query')).toHaveValue('');
    expect(within(step(4)).getByText('Needs you')).toBeInTheDocument();
    fireEvent.click(within(step(4)).getByRole('button', { name: 'Use these 12 anyway' }));

    await waitFor(() => expect(within(step(4)).getByText('Done')).toBeInTheDocument());
    expect(within(step(4)).getByText('Thin sample')).toBeInTheDocument();
    expect(within(step(4)).getByLabelText('Cost of a query')).toHaveValue('0.6');
  });

  it('leaves the cost empty for a model with no queries, and counts it once the admin types one: nothing is assumed', async () => {
    render(<App flowServices={fakeFlowServices()} />);
    fireEvent.click(await screen.findByRole('checkbox', { name: /Finance/ }));

    expect(await within(step(4)).findByText(/^No queries seen on this model in the last 14 days\./)).toBeInTheDocument();
    expect(within(step(4)).getByText('Needs you')).toBeInTheDocument();
    // There is no number to accept: the field is empty and says so.
    const cost = within(step(4)).getByLabelText('Cost of a query');
    expect(cost).toHaveValue('');
    expect(cost).toHaveAttribute('placeholder', 'Not measured yet');
    expect(within(step(4)).queryByRole('button', { name: /^Use \d/ })).toBeNull();
    expect(within(step(4)).queryByText(/A question runs/)).toBeNull();

    fireEvent.change(cost, { target: { value: '1.5' } });
    await waitFor(() => expect(within(step(4)).getByText('Done')).toBeInTheDocument());
    expect(within(step(4)).getByText('Your number')).toBeInTheDocument();
  });

  it('narrows a long list of models instead of showing them all', async () => {
    const models = Array.from({ length: 120 }, (_, i) => model(`${String(i).padStart(8, '0')}-0000-0000-0000-000000000000`, i < 3 ? `Sales ${i}` : `Model ${i}`));
    const catalog: Catalog = { ...CATALOG, models };
    render(<App flowServices={fakeFlowServices({ loadCatalog: vi.fn(async () => ({ ok: true as const, catalog })) })} />);

    expect(await within(step(1)).findByText('Showing 40 of 120 models. Type to narrow the list.')).toBeInTheDocument();
    expect(within(step(1)).getAllByRole('checkbox')).toHaveLength(40);

    fireEvent.change(within(step(1)).getByLabelText('Find a model'), { target: { value: 'sales' } });
    expect(within(step(1)).getByText('3 models')).toBeInTheDocument();
    expect(within(step(1)).getAllByRole('checkbox')).toHaveLength(3);
  });

  it('says why the models could not be listed, and lists them when tried again', async () => {
    const loadCatalog = vi.fn().mockResolvedValueOnce(failure()).mockResolvedValue({ ok: true, catalog: CATALOG });
    render(<App flowServices={fakeFlowServices({ loadCatalog })} />);

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('The sign-in has expired.');
    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));

    expect(await screen.findByRole('checkbox', { name: /Sales/ })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  describe('with the allow-list of the app', () => {
    const withAllowance = (allowance: Catalog['allowance'], over: Partial<ReturnType<typeof fakeFlowServices>> = {}) =>
      fakeFlowServices({ loadCatalog: vi.fn(async () => ({ ok: true as const, catalog: { ...CATALOG, allowance } })), ...over });

    it('offers every model, and says nothing about a list, when the app may read them all', async () => {
      render(<App flowServices={withAllowance({ mode: 'all' })} />);
      expect(await within(step(1)).findAllByRole('checkbox')).toHaveLength(3);
      expect(within(step(1)).getByText('3 models')).toBeInTheDocument();
      expect(within(step(1)).queryByText(/may read only/)).toBeNull();
      expect(within(step(1)).queryByText(/not set up to read/)).toBeNull();
    });

    it('offers only the models the app may read, finds among them, and says why the others are not there', async () => {
      render(<App flowServices={withAllowance({ mode: 'list', ids: new Set([FINANCE.id, SALES.id]) })} />);

      const list = await within(step(1)).findByRole('list', { name: 'Semantic models' });
      expect(within(list).getAllByRole('checkbox')).toHaveLength(2);
      expect(within(list).getByRole('checkbox', { name: /Finance/ })).toBeInTheDocument();
      expect(within(list).getByRole('checkbox', { name: /Sales/ })).toBeInTheDocument();
      expect(within(list).queryByRole('checkbox', { name: /Elsewhere/ })).toBeNull();
      expect(within(step(1)).getByText('2 models')).toBeInTheDocument();
      expect(within(step(1)).getByText(/This app may read only the 2 models its owner allowed/)).toBeInTheDocument();

      fireEvent.change(within(step(1)).getByLabelText('Find a model'), { target: { value: 'elsewhere' } });
      expect(within(step(1)).getByText('No model matches.')).toBeInTheDocument();
    });

    it('says none of the allowed models is in the list yet, and points to the lookup by link or id', async () => {
      render(<App flowServices={withAllowance({ mode: 'list', ids: new Set(['d0000000-0000-0000-0000-00000000000d']) })} />);
      expect(await within(step(1)).findByText(/^FUAM lists none of the 1 model this app may read\./)).toBeInTheDocument();
      expect(within(step(1)).queryAllByRole('checkbox')).toHaveLength(0);
      expect(within(step(1)).getByText('Not in the list? Look it up by link or name')).toBeInTheDocument();
    });

    it('says the app reads no model, and who can change that, when its allow-list is not set, and offers no model, search or lookup', async () => {
      render(<App flowServices={withAllowance({ mode: 'not-configured' })} />);

      const alert = await within(step(1)).findByRole('alert');
      expect(alert).toHaveTextContent('This app is not set up to read any semantic model.');
      expect(alert).toHaveTextContent(/The person who deployed it has not said which models it may read/);
      expect(alert).toHaveTextContent(/deploy it again with the models it may read/);
      expect(alert).toHaveTextContent(/--allowed-models/);
      expect(alert).toHaveTextContent(/allowed_model_ids/);
      expect(alert).toHaveTextContent(/--allow-all-models/);
      expect(within(step(1)).queryAllByRole('checkbox')).toHaveLength(0);
      expect(within(step(1)).queryByLabelText('Find a model')).toBeNull();
      expect(within(step(1)).queryByText(/Look it up by link or name/)).toBeNull();
      // Sizing a capacity by hand reads no model, so it stays possible.
      expect(within(step(1)).getByRole('button', { name: 'Enter the numbers by hand' })).toBeInTheDocument();
    });

    it('tells a model that is looked up by link or id and is not on the list apart: it is not on the list of models this app may read', async () => {
      const findModel = vi.fn(async () => ({
        ok: false as const,
        code: 'not-allowed',
        message: 'This semantic model is not on the list of models this app may read.',
        remedy: 'Ask the app owner to add the model to the list of models this app may read, or choose another model.',
      }));
      render(<App flowServices={withAllowance({ mode: 'list', ids: new Set([SALES.id]) }, { findModel })} />);

      await within(step(1)).findByRole('list', { name: 'Semantic models' });
      fireEvent.click(within(step(1)).getByText('Not in the list? Look it up by link or name'));
      expect(within(step(1)).getByText(/This app may read only the models its owner allowed: another model is refused/)).toBeInTheDocument();
      fireEvent.change(within(step(1)).getByLabelText('Link, id or name of the semantic model'), { target: { value: FINANCE.id } });
      fireEvent.click(within(step(1)).getByRole('button', { name: 'Find' }));

      const notice = await within(step(1)).findByText('This semantic model is not on the list of models this app may read.');
      expect(notice.closest('[role="alert"]')).toHaveTextContent('Ask the app owner to add the model to the list of models this app may read');
      expect(within(step(1)).queryByRole('button', { name: /^Add / })).toBeNull();
    });

    it('says why the models could not be listed when the app cannot say which it may read, and tries again', async () => {
      const loadCatalog = vi
        .fn()
        .mockResolvedValueOnce({ ok: false, code: 'unavailable', message: 'The app could not read which semantic models it may use.', remedy: 'Check the connection and try again.' })
        .mockResolvedValue({ ok: true, catalog: CATALOG });
      render(<App flowServices={fakeFlowServices({ loadCatalog })} />);

      const alert = await within(step(1)).findByRole('alert');
      expect(alert).toHaveTextContent('The app could not read which semantic models it may use.');
      expect(within(step(1)).queryAllByRole('checkbox')).toHaveLength(0);
      fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
      expect(await within(step(1)).findByRole('checkbox', { name: /Sales/ })).toBeInTheDocument();
    });
  });

  describe('a model in a workspace the source does not list', () => {
    const lookedUp = { artifactId: 'e0000000-0000-0000-0000-00000000000e', name: 'Budget (PPU)', workspaceName: 'Premium Per User workspace', type: 'SemanticModel' };
    const services = () =>
      fakeFlowServices({
        loadCatalog: vi.fn(async () => ({ ok: true as const, catalog: { ...CATALOG, models: [] } })),
        findModel: vi.fn(async () => ({ ok: true as const, models: [lookedUp], note: null })),
        capacityOfModel: vi.fn(async () => null),
      });
    const addIt = async () => {
      fireEvent.click(await within(step(1)).findByText('Not in the list? Look it up by link or name'));
      fireEvent.change(within(step(1)).getByLabelText('Link, id or name of the semantic model'), { target: { value: 'Budget' } });
      fireEvent.click(within(step(1)).getByRole('button', { name: 'Find' }));
      fireEvent.click(await within(step(1)).findByRole('button', { name: 'Add Budget (PPU)' }));
    };

    it('says the planner sizes Fabric capacities, instead of only asking for a capacity', async () => {
      render(<App flowServices={services()} />);
      await addIt();

      const notice = (await within(step(1)).findByText('The planner sizes Fabric capacities.')).closest('p') as HTMLElement;
      expect(notice).toHaveTextContent(/Premium Per User or on shared\s+capacity/);
      expect(notice).toHaveTextContent(/there is no Fabric capacity to size here/);
      expect(within(step(1)).getByLabelText('FUAM does not list this model. Which capacity does it run on?')).toBeInTheDocument();
      expect(within(step(1)).getByRole('button', { name: 'Remove this model' })).toBeInTheDocument();
    });

    it('takes the model out of the plan when the admin says it is not on a Fabric capacity', async () => {
      render(<App flowServices={services()} />);
      await addIt();

      fireEvent.click(await within(step(1)).findByRole('button', { name: 'Remove this model' }));
      expect(within(step(1)).queryByRole('list', { name: 'Chosen models' })).toBeNull();
      expect(within(step(1)).queryByText('The planner sizes Fabric capacities.')).toBeNull();
    });
  });

  it('says why the load could not be read, and reads it again on request', async () => {
    const readLoad = vi
      .fn()
      .mockResolvedValueOnce(failure({ message: 'The Capacity Metrics model could not be reached.' }))
      .mockImplementation(async (request) => fakeFlowServices().readLoad(request));
    render(<App flowServices={fakeFlowServices({ readLoad })} />);
    await chooseSales();

    const alert = await within(step(2)).findByRole('alert');
    expect(alert).toHaveTextContent('The Capacity Metrics model could not be reached.');
    expect(within(step(2)).getByText('Needs you')).toBeInTheDocument();
    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));

    expect(await within(step(2)).findByRole('img', { name: /Hourly utilization of F8/ })).toBeInTheDocument();
    expect(readLoad).toHaveBeenCalledTimes(2);
    expect(readLoad.mock.calls[1][0]).toMatchObject({ capacityId: F8, sku: 'F8' });
  });

  it('lets the admin enter the numbers by hand, in the steps themselves, and goes back to the plain card on reset', async () => {
    render(<App flowServices={fakeFlowServices()} />);
    expect(await screen.findByRole('heading', { level: 2, name: 'Choose a semantic model to start' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Enter the numbers by hand' }));
    expect(screen.queryByRole('heading', { name: 'Choose a semantic model to start' })).toBeNull();
    expect(screen.getByText(/You are entering the numbers by hand/)).toBeInTheDocument();
    // Nothing is assumed: the forecast stays a preview until the cost of a query is typed.
    expect(await screen.findByRole('note')).toHaveTextContent(/Still needed: the cost of a query \(step 4\)\./);
    expect(screen.getByRole('button', { name: 'Copy summary' })).toBeDisabled();

    // Each step turns into its form: the capacity, the usage, and the cost of a query, which starts empty.
    expect(within(step(2)).getByLabelText('Current capacity')).toHaveValue('F64');
    expect(within(step(2)).getByLabelText('Average utilization')).toBeInTheDocument();
    expect(within(step(3)).getByLabelText('People using it per day')).toHaveValue('200');
    expect(within(step(4)).getByLabelText('Cost of a query')).toHaveValue('');
    expect(within(step(4)).getByLabelText('Queries per question')).toHaveValue('3');
    expect(within(step(4)).getByRole('checkbox', { name: /Also count the data agent’s own cost/ })).not.toBeChecked();
    expect(within(step(4)).queryByRole('button', { name: /with test queries/ })).toBeNull();
    // The focus moves to the first thing to fill in.
    await waitFor(() => expect(within(step(2)).getByLabelText('Current capacity')).toHaveFocus());

    fireEvent.change(within(step(4)).getByLabelText('Cost of a query'), { target: { value: '1' } });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Copy summary' })).toBeEnabled(), SLOW);
    fireEvent.change(within(step(3)).getByLabelText('People using it per day'), { target: { value: '10' } });
    expect(await screen.findByRole('heading', { level: 2, name: /F64 is enough/ }, SLOW)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Reset to starter scenario' }));
    fireEvent.click(screen.getByRole('button', { name: 'Click again to reset' }));
    expect(await screen.findByRole('heading', { level: 2, name: 'Choose a semantic model to start' })).toBeInTheDocument();
    expect(screen.queryByText(/You are entering the numbers by hand/)).toBeNull();
  });

  it('keeps a model it was told about by link, on the capacity it runs on', async () => {
    const found = { artifactId: SALES.id.toUpperCase(), name: 'Sales', workspaceName: 'AI CU Planner', type: 'SemanticModel' };
    const catalog: Catalog = { ...CATALOG, models: [] };
    const services = fakeFlowServices({
      loadCatalog: vi.fn(async () => ({ ok: true as const, catalog })),
      findModel: vi.fn(async () => ({ ok: true as const, models: [found], note: null })),
      capacityOfModel: vi.fn(async () => F8),
    });
    render(<App flowServices={services} />);

    expect(await within(step(1)).findByText('FUAM lists no semantic models.')).toBeInTheDocument();
    fireEvent.click(within(step(1)).getByText('Not in the list? Look it up by link or name'));
    fireEvent.change(within(step(1)).getByLabelText('Link, id or name of the semantic model'), { target: { value: 'Sales' } });
    fireEvent.click(within(step(1)).getByRole('button', { name: 'Find' }));
    fireEvent.click(await within(step(1)).findByRole('button', { name: 'Add Sales' }));

    expect(await within(step(1)).findByText(/Runs on/)).toHaveTextContent('Runs on capacity001');
    expect(services.capacityOfModel).toHaveBeenCalledWith(SALES.id, 'fuam');
  });
});

describe('the model-first flow with FUAM, the default source', () => {
  const WORKSPACE = 'fab1c001-0000-4000-8000-000000000001';
  const PIPELINE = 'fab1c005-0000-4000-8000-000000000005';
  const REFRESH = `https://app.fabric.microsoft.com/groups/${WORKSPACE}/pipelines/${PIPELINE}`;
  const stubRefresh = () => {
    vi.stubEnv('VITE_FUAM_WORKSPACE_ID', WORKSPACE);
    vi.stubEnv('VITE_FUAM_REFRESH_PIPELINE_ID', PIPELINE);
  };

  it('reads the models, the load and the costs from FUAM, and from the Capacity Metrics app only when the admin chooses it, which it says is not supported', async () => {
    const services = fakeFlowServices();
    render(<App flowServices={services} />);

    expect(await within(step(1)).findByRole('radio', { name: 'FUAM (recommended)' })).toBeChecked();
    expect(within(step(1)).queryByRole('note')).toBeNull();
    await chooseSales();
    expect(await within(step(2)).findByRole('img', { name: /Hourly utilization of F8/ })).toBeInTheDocument();
    expect(services.loadCatalog).toHaveBeenCalledWith(expect.anything(), 'fuam');
    expect(services.readLoad).toHaveBeenLastCalledWith(expect.objectContaining({ source: 'fuam' }));
    await waitFor(() => expect(services.readHistory).toHaveBeenLastCalledWith(expect.objectContaining({ source: 'fuam' })));

    await chooseMetrics();
    expect(await within(step(1)).findByRole('note')).toHaveTextContent(
      'Not supported by Microsoft. It supports the Capacity Metrics model only for the reports of the app itself, so this read is unsupported and can break on an app update.'
    );
    expect(services.loadCatalog).toHaveBeenLastCalledWith(expect.anything(), 'capacity-metrics');
    // Everything is read again from the other source, so the plan never mixes the two.
    await waitFor(() => expect(services.readLoad).toHaveBeenLastCalledWith(expect.objectContaining({ source: 'capacity-metrics' })), SLOW);
    await waitFor(() => expect(services.readHistory).toHaveBeenLastCalledWith(expect.objectContaining({ source: 'capacity-metrics' })), SLOW);

    fireEvent.click(within(step(1)).getByRole('button', { name: 'Use FUAM' }));
    await waitFor(() => expect(services.readLoad).toHaveBeenLastCalledWith(expect.objectContaining({ source: 'fuam' })), SLOW);
    expect(within(step(1)).queryByRole('note')).toBeNull();
  });

  it('counts every Query operation of the model, offers only the average, and no test queries while the app is not connected to the accelerator', async () => {
    render(<App flowServices={fakeFlowServices({ readHistory: vi.fn(async () => ({ ok: true as const, history: historyFromFuam() })) })} />);
    await chooseSales();
    await within(step(4)).findByText('Measured');

    expect(within(step(4)).getByLabelText('Cost of a query')).toHaveValue('0.6');
    expect(within(step(4)).getByText('93.6 CU-s ÷ 156 queries that ran on this model, from FUAM (last 14 days).')).toBeInTheDocument();
    expect(within(step(4)).getByText(/Every Query operation that ran on the model is counted, whoever sent it: reports, REST calls, people, AI\. Operations the capacity rejected are not\./)).toBeInTheDocument();
    // Daily totals say nothing of each query: no P95, no heaviest, no operations with no user left out.
    expect(within(step(4)).queryByRole('group', { name: 'Plan with' })).toBeNull();
    expect(within(step(4)).queryByText(/had no user/)).toBeNull();
    const test = within(step(4)).getByRole('button', { name: 'Measure with test queries' });
    expect(test).toBeDisabled();
    expect(test).toHaveAccessibleDescription(/Test queries are not offered with FUAM alone.*Connect the app to the Capacity Events accelerator.*or choose the Capacity Metrics app/);
    expect(within(step(4)).queryByText(/The app reads what each test query cost from the capacity events/)).toBeNull();
    expect(within(step(4)).getByRole('button', { name: 'Measure your own questions' })).toBeEnabled();
  });

  it('lets a number typed by the admin go back to the history, even when the history holds only the average', async () => {
    render(<App flowServices={fakeFlowServices({ readHistory: vi.fn(async () => ({ ok: true as const, history: historyFromFuam() })) })} />);
    await chooseSales();
    await within(step(4)).findByText('Measured');
    expect(within(step(4)).getByLabelText('Cost of a query')).toHaveValue('0.6');
    // One figure is nothing to choose between while the plan holds it.
    expect(within(step(4)).queryByRole('group', { name: 'Plan with' })).toBeNull();

    fireEvent.change(within(step(4)).getByLabelText('Cost of a query'), { target: { value: '3' } });
    const plan = await within(step(4)).findByRole('group', { name: 'Plan with' });
    expect(within(step(4)).getByText(/^The plan holds your number, not the history\. Pick one of these to use the history\./)).toBeInTheDocument();

    // Pressing the radio takes the focus out of the field, which then shows what the plan holds.
    fireEvent.blur(within(step(4)).getByLabelText('Cost of a query'));
    fireEvent.click(within(plan).getByRole('radio', { name: /^Average/ }));
    await waitFor(() => expect(within(step(4)).getByLabelText('Cost of a query')).toHaveValue('0.6'));
    await waitFor(() => expect(within(step(4)).queryByRole('group', { name: 'Plan with' })).toBeNull());
  });

  it('offers test queries with FUAM when the app is connected to the accelerator, and says their cost is read from its capacity events', async () => {
    vi.mocked(fetchEventsConnection).mockResolvedValue({ kind: 'connected', database: 'Capacity Utilization' });
    render(<App flowServices={fakeFlowServices({ readHistory: vi.fn(async () => ({ ok: true as const, history: historyFromFuam() })) })} />);
    await chooseSales();
    await within(step(4)).findByText('Measured');

    const test = within(step(4)).getByRole('button', { name: 'Measure with test queries' });
    await waitFor(() => expect(test).toBeEnabled());
    expect(within(step(4)).getByText(/The app reads what each test query cost from the capacity events of the accelerator by itself, 10 to 20 seconds after it ran: there is nothing to run or paste\./)).toBeInTheDocument();
    expect(within(step(4)).queryByText(/Test queries are not offered/)).toBeNull();
    // FUAM still keeps a total per day, so the plan offers no P95 of single queries by itself.
    expect(within(step(4)).queryByRole('group', { name: 'Plan with' })).toBeNull();
  });

  it('offers test queries with the Capacity Metrics app without saying they are read from the accelerator', async () => {
    render(<App flowServices={fakeFlowServices()} />);
    await chooseMetrics();
    await chooseSales();
    await within(step(4)).findByText('Measured');

    expect(within(step(4)).getByRole('button', { name: 'Measure with test queries' })).toBeEnabled();
    expect(within(step(4)).queryByText(/Test queries are not offered/)).toBeNull();
    expect(within(step(4)).queryByText(/The app reads what each test query cost from the capacity events/)).toBeNull();
  });

  it('offers the XMLA reads of the model as other figures, says how many there were, and plans with them when chosen', async () => {
    render(<App flowServices={fakeFlowServices({ readHistory: vi.fn(async () => ({ ok: true as const, history: historyWithXmla() })) })} />);
    await chooseSales();
    await within(step(4)).findByText('Measured');

    // The average of the queries does not hold them, and the step says so before anything is chosen.
    expect(within(step(4)).getByLabelText('Cost of a query')).toHaveValue('0.6');
    expect(within(step(4)).getByText(/This model also had 400 XMLA reads \(280 CU-s, 0\.7 CU-s each\)\..*They are not in the average/)).toBeInTheDocument();
    const plan = within(step(4)).getByRole('group', { name: 'Plan with' });
    expect(within(plan).getAllByRole('radio').map((radio) => radio.getAttribute('value'))).toEqual(['average', 'xmla', 'reads']);

    fireEvent.click(within(plan).getByRole('radio', { name: /^XMLA reads/ }));
    expect(within(step(4)).getByLabelText('Cost of a query')).toHaveValue('0.7');
    expect(within(step(4)).getByText('280 CU-s ÷ 400 XMLA reads on this model, from FUAM (last 14 days).')).toBeInTheDocument();
    expect(within(step(4)).getByText(/This model also had 400 XMLA reads.*The plan counts them\./)).toBeInTheDocument();
    expect(within(step(4)).getByText(/^The plan counts the XMLA Read operations that ran on the model, whoever sent them/)).toBeInTheDocument();
    expect(within(step(4)).queryByText(/^Every Query operation that ran on the model is counted/)).toBeNull();

    fireEvent.click(within(plan).getByRole('radio', { name: /^All interactive reads/ }));
    expect(within(step(4)).getByLabelText('Cost of a query')).toHaveValue('0.6719');
    expect(within(step(4)).getByText(/^The plan counts the Query and XMLA Read operations that ran on the model/)).toBeInTheDocument();
  });

  it('offers a P95 by day beside the average, and lists the days the average is added up from', async () => {
    render(<App flowServices={fakeFlowServices({ readHistory: vi.fn(async () => ({ ok: true as const, history: historyFromFuamDays() })) })} />);
    await chooseSales();
    await within(step(4)).findByText('Measured');

    // The average is chosen; the P95 is by day and says so, with no heaviest query (daily totals do not keep each query).
    expect(within(step(4)).getByLabelText('Cost of a query')).toHaveValue('0.5885');
    const plan = within(step(4)).getByRole('group', { name: 'Plan with' });
    expect(within(plan).getAllByRole('radio').map((radio) => radio.getAttribute('value'))).toEqual(['average', 'p95']);
    expect(within(plan).getByRole('radio', { name: 'Average 0.59 CU-s' })).toBeChecked();
    expect(within(plan).getByRole('radio', { name: 'P95 by day 1.5 CU-s' })).toHaveAccessibleDescription(
      '95 in 100 queries ran on a day that averaged this or less: an estimate, as FUAM keeps a total per day and not each query. Above the average: a cautious plan.'
    );
    expect(within(step(4)).getByText(/the average is exact and the P95 is by day: what a query cost on a costly day, not what a single P95 query costs\./)).toBeInTheDocument();
    expect(within(step(4)).getByText(/The cost of each query on its own \(the heaviest, the P95 of single queries\) comes from test queries, which the app reads back from the capacity events of the accelerator\./)).toBeInTheDocument();

    fireEvent.click(within(plan).getByRole('radio', { name: 'P95 by day 1.5 CU-s' }));
    expect(within(step(4)).getByLabelText('Cost of a query')).toHaveValue('1.5');
    expect(
      within(step(4)).getByText('About 95 in 100 of the 156 queries on this model, from FUAM (last 14 days) ran on a day that averaged this or less (an estimate by day).')
    ).toBeInTheDocument();

    // Where the average comes from: the days it is added up from, with their total, which is the division the cost line shows.
    const days = within(step(4)).getByText('Day by day: what the figure is added up from (6 days)');
    const table = within(days.closest('details') as HTMLElement).getByRole('table');
    const rows = within(table).getAllByRole('row');
    expect(rows).toHaveLength(1 + 6 + 1);
    expect(within(rows[1]).getAllByRole('cell').map((cell) => cell.textContent)).toEqual(['6', '0', '14.4', '2.4 CU-s']);
    expect(within(rows[1]).getByRole('rowheader')).toHaveTextContent('Nov 4');
    expect(within(rows[6]).getAllByRole('cell').map((cell) => cell.textContent)).toEqual(['70', '0', '21', '0.3 CU-s']);
    expect(within(rows[7]).getByRole('rowheader')).toHaveTextContent('All');
    expect(within(rows[7]).getAllByRole('cell').map((cell) => cell.textContent)).toEqual(['156', '0', '91.8', '0.59 CU-s']);
  });

  it('reads the cost of a query from the days picked in step 2, shows what every day gives beside it, and follows the pick', async () => {
    // Sales' queries by UTC day (queries that ran, CU-s): the working days of the reading cost more per query than the weekend.
    const rows = [
      ['2026-11-03', 40, 40],
      ['2026-11-04', 30, 60],
      ['2026-11-05', 50, 50],
      ['2026-11-06', 20, 30],
      ['2026-11-07', 60, 12],
      ['2026-11-08', 40, 8],
      ['2026-11-09', 10, 5],
      ['2026-11-10', 45, 45],
    ] as const;
    const readLoad = vi.fn(async (request: Parameters<ReturnType<typeof fakeFlowServices>['readLoad']>[0]) => ({
      ok: true as const,
      baseline: baselineWithDays({ capacityName: request.capacityName, currentSku: request.sku }, 6),
    }));
    render(<App flowServices={fakeFlowServices({ readLoad, readHistory: vi.fn(async () => ({ ok: true as const, history: historyFromFuamRows(rows) })) })} />);
    await chooseSales();
    const days = await within(step(2)).findByRole('group', { name: 'Days of the history' });
    const day = (date: string) => within(days).getByLabelText(new RegExp(`^${date}(,|$)`));

    // The cost follows the working days, which the load starts from: 230 CU-s over 195 queries, with the days it comes from said.
    expect(
      await within(step(4)).findByText('230 CU-s ÷ 195 queries that ran on this model, from FUAM, on the days you picked in step 2: 10 working days (Mon 2 Nov to Fri 13 Nov), 6 with queries.')
    ).toBeInTheDocument();
    expect(within(step(4)).getByLabelText('Cost of a query')).toHaveValue('1.1795');
    expect(within(step(4)).getByText(/the CU-seconds of the queries that ran on the days you picked in step 2 \(10 working days \(Mon 2 Nov to Fri 13 Nov\)\)/)).toBeInTheDocument();
    // What every day gives sits beside it, so the choice is made knowing what it changes.
    const choice = within(step(4)).getByRole('group', { name: 'Read the cost of a query from' });
    const picked = within(choice).getByRole('radio', { name: /^The days you picked in step 2/ });
    const every = within(choice).getByRole('radio', { name: /^Every day read/ });
    expect(picked).toBeChecked();
    expect(picked).toHaveAccessibleName('The days you picked in step 2 1.18 CU-s');
    expect(picked).toHaveAccessibleDescription('195 queries ran on 10 working days (Mon 2 Nov to Fri 13 Nov), with queries on 6 of them.');
    expect(every).toHaveAccessibleName('Every day read 0.85 CU-s');
    expect(every).toHaveAccessibleDescription('295 queries ran over the last 14 days, with queries on 8 of them, today so far included.');
    // Six days with queries are enough for a P95 by day, made from those days alone.
    expect(within(step(4)).getByRole('group', { name: 'Plan with' })).toBeInTheDocument();

    // The weekend: two days with queries. 100 queries are enough, a P95 by day is not offered, and the step says why.
    fireEvent.click(within(days).getByRole('button', { name: 'Weekend' }));
    expect(
      await within(step(4)).findByText('20 CU-s ÷ 100 queries that ran on this model, from FUAM, on the days you picked in step 2: Sat 7 Nov, Sun 8 Nov and Sat 14 Nov, 2 with queries.')
    ).toBeInTheDocument();
    expect(within(step(4)).getByLabelText('Cost of a query')).toHaveValue('0.2');
    expect(within(step(4)).getByText(/^P95 by day is not offered: it is the 95th percentile of the days’ averages and needs at least 5 days with queries, and the days you picked have queries on 2 days\./)).toBeInTheDocument();
    expect(within(step(4)).queryByRole('group', { name: 'Plan with' })).toBeNull();

    // One day with too few queries: the cost is not taken by itself, and every day is a click away.
    fireEvent.click(within(days).getByRole('radio', { name: 'One day' }));
    fireEvent.click(day('Fri 6 Nov'));
    expect(await within(step(4)).findByText(/^Only 20 queries seen on the day you picked in step 2 \(Fri 6 Nov\), too few to rely on\./)).toBeInTheDocument();
        expect(within(step(4)).getByLabelText('Cost of a query')).toHaveValue('');
    expect(within(step(4)).getByRole('button', { name: 'Use these 20 anyway' })).toBeInTheDocument();
    fireEvent.click(within(step(4)).getByRole('button', { name: 'Read all 14 days instead (295 queries)' }));
    expect(await within(step(4)).findByText('250 CU-s ÷ 295 queries that ran on this model, from FUAM (last 14 days).')).toBeInTheDocument();
    expect(within(step(4)).getByLabelText('Cost of a query')).toHaveValue('0.8475');
    expect(within(choice).getByRole('radio', { name: /^Every day read/ })).toBeChecked();
    expect(within(choice).getByRole('radio', { name: /^The day you picked in step 2/ })).toHaveAccessibleDescription('20 queries ran on Fri 6 Nov.');
    expect(readLoad).toHaveBeenCalledTimes(1);

    // Back to the day picked.
    fireEvent.click(within(choice).getByRole('radio', { name: /^The day you picked in step 2/ }));
    expect(await within(step(4)).findByText(/^Only 20 queries seen on the day you picked in step 2 \(Fri 6 Nov\), too few to rely on\./)).toBeInTheDocument();
  });

  it('says when one day holds most of the queries of a model at another cost, in days, with no P95 to plan with', async () => {
    const base = historyWithBurst();
    const usage = base.queries[SALES.id];
    // FUAM keeps days: the spell that the hourly table shows as 4 hours is one day.
    const oneDay = { ...base, queries: { ...base.queries, [SALES.id]: { ...usage, burst: { ...usage.burst!, hours: 1 } } } };
    render(<App flowServices={fakeFlowServices({ readHistory: vi.fn(async () => ({ ok: true as const, history: historyFromFuam(oneDay) })) })} />);
    await chooseSales();
    await within(step(4)).findByText('Measured');

    const note = within(step(4)).getByText(/71% of these queries \(692\) ran on Nov 12/);
    expect(note).toHaveTextContent(
      '71% of these queries (692) ran on Nov 12 and averaged 0.01 CU-s each. The other 288 averaged 1.2 CU-s each. That pulls the average down: if your questions will look like the others, type their cost or measure your own questions.'
    );
    expect(within(step(4)).queryByText(/burst/i)).toBeNull();
    expect(within(step(4)).queryByText(/ran within/)).toBeNull();
    expect(within(step(4)).queryByRole('group', { name: 'Plan with' })).toBeNull();
  });

  it('says how old FUAM is when its newest reading is old, and where to refresh it', async () => {
    stubRefresh();
    const old = vi.fn(async (request: { source: 'fuam' | 'capacity-metrics'; capacityName: string; sku: string }) => ({
      ok: true as const,
      baseline: stubCapacityBaseline({
        source: request.source,
        capacityName: request.capacityName,
        currentSku: request.sku,
        quality: { ...stubCapacityBaseline().quality, ageHours: 77, stale: true, newestTimepoint: '2026-11-09T12:00:00.000Z', flags: ['stale'] },
      }),
    }));
    render(<App flowServices={fakeFlowServices({ readLoad: old })} />);
    await chooseSales();

    expect(await within(step(2)).findByText(/^Data is .* old$/)).toBeInTheDocument();
    expect(within(step(2)).getByText(/FUAM holds nothing newer than this, and the planner cannot refresh it\./)).toBeInTheDocument();
    expect(within(step(2)).getByRole('link', { name: /Refresh FUAM: open Load_Capacity_Metrics_E2E and press Run/ })).toHaveAttribute('href', REFRESH);
  });

  it('keeps what step 2 will show greyed until FUAM has readings of the capacity, and says what to refresh', async () => {
    stubRefresh();
    const none = vi.fn(async () =>
      failure({
        code: 'no-data',
        message: 'FUAM has no capacity readings for this capacity yet.',
        remedy: 'Refresh FUAM (run its Load_Capacity_Metrics_E2E pipeline), then read again, or pick another capacity.',
      })
    );
    render(<App flowServices={fakeFlowServices({ readLoad: none })} />);
    await chooseSales();

    const alert = await within(step(2)).findByRole('alert');
    expect(alert).toHaveTextContent('FUAM has no capacity readings for this capacity yet.');
    expect(within(alert).getByRole('link', { name: /Refresh FUAM/ })).toHaveAttribute('href', REFRESH);
    expect(within(step(2)).getByRole('group', { name: 'Available once FUAM has readings of this capacity' })).toBeDisabled();
    expect(within(step(2)).queryByRole('img', { name: /Hourly utilization/ })).toBeNull();
  });
});
