import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { MEASURE_ADVICE, TOKEN_BASIS_WARNING } from '@/lib/explain/cost';
import { APP_BUILD_TEXT } from '@/lib/build';

import { MethodView } from './MethodView';

const section = (title: string) => screen.getByRole('heading', { name: title }).closest('section') as HTMLElement;

describe('the Method tab', () => {
  it('says which build it is: the version and the short commit when it is known', () => {
    render(<MethodView />);
    const about = section('What this planner is, and what it is not');
    expect(about).toHaveTextContent(`Version ${APP_BUILD_TEXT}`);
    expect(APP_BUILD_TEXT).toMatch(/^v\d+\.\d+\.\d+( · [0-9a-f]{4,40})?$/);
  });

  it('says in words that the tokens of a run understate the cost of a data agent, and points to the measuring script', () => {
    render(<MethodView />);
    const unmeasured = section('When nothing is measured');
    expect(unmeasured).toHaveTextContent(TOKEN_BASIS_WARNING);
    expect(unmeasured).toHaveTextContent(MEASURE_ADVICE);
    expect(TOKEN_BASIS_WARNING).toBe(
      'The tokens a run reports leave out most of the billed calls (measured in a lab: about a tenth of the billed CU-s), so this basis understates the cost.'
    );
    expect(MEASURE_ADVICE).toContain('scripts/measure-data-agent.mjs');
    expect(MEASURE_ADVICE).toContain('docs/measuring-data-agents.md');
  });

  it('says what a measurement of the agent sets, what it is not, and what the confidence follows', () => {
    render(<MethodView />);
    const unmeasured = section('When nothing is measured');
    expect(unmeasured).toHaveTextContent('ai-capacity-planner/data-agent-measurement/1');
    expect(unmeasured).toHaveTextContent(/refuses a later one rather than guess it/);
    expect(unmeasured).toHaveTextContent(/each question from the measured ones/);
    expect(unmeasured).toHaveTextContent(/queries per question and the cost of a query that the questions ran are set too/);
    expect(unmeasured).toHaveTextContent(/asked by one person one at a time.*row-level security are not in it/s);
    expect(unmeasured).toHaveTextContent(/how many questions it holds, how steady their average was and, a little, how old it is/);
  });

  it('claims no cost of a question that nothing supports: no “may be low”, no tens of thousands of tokens, no figures of one capacity', () => {
    const { container } = render(<MethodView />);
    const text = container.textContent ?? '';
    expect(text).not.toMatch(/may be low/i);
    expect(text).not.toMatch(/tens of thousands/i);
    expect(text).not.toMatch(/294 requests|3,504|2,815|29,559/);
    expect(text).not.toMatch(/\b(Light|Typical|Heavy) questions?\b/);
    // What is known of the queries a question runs: one call to the tool, a few DAX queries, varying by agent.
    expect(section('When nothing is measured')).toHaveTextContent(/one call to its tool.*a few DAX queries.*varies from agent to agent/s);
  });

  it('cites the page of the data agent for its rates, and the page of surge protection, and says what they say', () => {
    render(<MethodView />);
    const sources = section('Sources');
    const rates = within(sources).getByRole('link', { name: /Data agent consumption/ });
    expect(rates).toHaveAttribute('href', 'https://learn.microsoft.com/fabric/fundamentals/data-agent-consumption');
    const item = rates.closest('li') as HTMLElement;
    expect(item).toHaveTextContent('AI Query');
    expect(item).toHaveTextContent('background');
    expect(item).toHaveTextContent('billed separately');
    const surge = within(sources).getByRole('link', { name: /Manage surge protection/ });
    expect(surge).toHaveAttribute('href', 'https://learn.microsoft.com/fabric/enterprise/surge-protection');
  });

  it('says that the capacity’s agents give the cost of a billing row, not of a question, and that nothing the planner reads counts questions', () => {
    render(<MethodView />);
    const reading = section('Reading the cost from the capacity’s history');
    expect(reading).toHaveTextContent(/is the cost of a billing row, not of a question: one question can leave several rows/);
    expect(reading).toHaveTextContent(/no source the planner reads .* counts questions/);
    expect(reading).toHaveTextContent(/with nothing typed there is no cost per question/);
    expect(reading).not.toHaveTextContent(/2 to 4 AI Query rows|a question costing the total CU seconds divided by the number of requests/);
  });

  it('says in its limits where the data agent is billed: on demand it leaves the capacity, and FUAM and the Capacity Metrics app cannot tell', () => {
    render(<MethodView />);
    const limits = section('What it does not model');
    expect(limits).toHaveTextContent(/Where the data agent is billed/);
    expect(limits).toHaveTextContent(/AI Query operations, which then draw no capacity units/);
    expect(limits).toHaveTextContent(/neither can tell an on-demand operation apart/);
    expect(limits).toHaveTextContent(/Billing type/);
    expect(limits).toHaveTextContent(/untested against real on-demand operations/);
  });

  it('says in its limits that surge protection can reject background operations before the 24-hour stage', () => {
    render(<MethodView />);
    const limits = section('What it does not model');
    expect(limits).toHaveTextContent(/Surge protection/);
    expect(limits).toHaveTextContent(/reject new background operations/);
    expect(limits).toHaveTextContent(/before the 24-hour stage/);
    expect(limits).toHaveTextContent(/AI Query/);
  });
});
