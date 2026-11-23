import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import type { ProbeApplyResult } from '@/hooks/use-advisor';
import type { ModelOutline } from '@/lib/advisor/contracts';
import { stubModelOutline } from '@/lib/advisor/services';
import type { ProbeCostsCard as ProbeCostsData, ProfileView } from '@/lib/advisor/tools';
import { unexplainedFigures } from '@/test/explain-scan';

import { ModelProfileCard } from './ModelProfileCard';
import { ProbeCostsCard } from './ProbeCostsCard';

const profile = (overrides: Partial<ProfileView> = {}): ProfileView => ({
  version: 1,
  artifactId: '11111111-2222-3333-4444-555555555555',
  modelName: 'Sales model',
  complexityScore: 58.4,
  confidence: 'medium',
  facts: ['8 tables, 80 columns, 24 measures, 7 relationships.', 'The largest table (Sales) has 214,865 rows.'],
  unknowns: ['measure logic', 'row-level security'],
  whyUnknown: {
    'measure logic': 'The model returned no measure expressions to the account the app reads with, so only its structure is judged.',
    'row-level security': 'Power BI did not say whether the model defines roles.',
  },
  riskFlags: [
    { code: 'bidirectional', severity: 'warn', message: 'Bidirectional relationships make filters slower.', evidence: '2 bidirectional relationships' },
    { code: 'many-to-many', severity: 'high', message: 'Many-to-many relationships multiply work.', evidence: '1 many-to-many relationship' },
    { code: 'instructions', severity: 'info', message: 'The model has custom AI instructions.', evidence: 'Custom instructions are set' },
  ],
  rationale: ['Score from structure only (8 tables, 24 measures).'],
  evidenceLevel: 'L1',
  ...overrides,
});

describe('ModelProfileCard', () => {
  it('shows the model, its complexity score as a meter and the confidence, and suggests no preset', () => {
    render(<ModelProfileCard profile={profile()} />);
    const section = screen.getByRole('region', { name: 'Model profile: Sales model' });
    expect(section).toHaveTextContent('Sales model');
    expect(section).toHaveTextContent('L1 · Model profile');

    const meter = screen.getByRole('meter', { name: 'Complexity score' });
    expect(meter).toHaveAttribute('aria-valuenow', '58');
    expect(meter).toHaveAttribute('aria-valuemin', '0');
    expect(meter).toHaveAttribute('aria-valuemax', '100');
    expect(meter).toHaveAttribute('aria-valuetext', '58 of 100');
    expect(section).toHaveTextContent('58 of 100');
    expect(section).toHaveTextContent('it is not a CU figure');

    expect(screen.getByText('Confidence: medium')).toBeInTheDocument();
    expect(section).not.toHaveTextContent(/preset/i);
  });

  it('lists what was read', () => {
    render(<ModelProfileCard profile={profile()} />);
    const items = within(screen.getByText('What was read').parentElement as HTMLElement).getAllByRole('listitem');
    expect(items.map((item) => item.textContent)).toEqual([
      '8 tables, 80 columns, 24 measures, 7 relationships.',
      'The largest table (Sales) has 214,865 rows.',
    ]);
  });

  it('lists what could not be read, with the reason of each', () => {
    render(<ModelProfileCard profile={profile()} />);
    const items = within(screen.getByText('Could not be read').parentElement as HTMLElement).getAllByRole('listitem');
    expect(items.map((item) => item.textContent)).toEqual([
      'Measure logic: The model returned no measure expressions to the account the app reads with, so only its structure is judged.',
      'Row-level security: Power BI did not say whether the model defines roles.',
    ]);
  });

  it('names an unknown that has no reason without a colon', () => {
    render(<ModelProfileCard profile={profile({ unknowns: ['storage modes'], whyUnknown: {} })} />);
    const [item] = within(screen.getByText('Could not be read').parentElement as HTMLElement).getAllByRole('listitem');
    expect(item).toHaveTextContent(/^Storage modes$/);
  });

  it('lists the risk flags by severity, the most serious first, with their evidence', () => {
    render(<ModelProfileCard profile={profile()} />);
    const items = within(screen.getByText('Risk flags').parentElement as HTMLElement).getAllByRole('listitem');
    expect(items.map((item) => item.textContent)).toEqual([
      'HighMany-to-many relationships multiply work.1 many-to-many relationship',
      'WatchBidirectional relationships make filters slower.2 bidirectional relationships',
      'NoteThe model has custom AI instructions.Custom instructions are set',
    ]);
  });

  it('leaves out sections that have nothing to say', () => {
    render(<ModelProfileCard profile={profile({ facts: [], unknowns: [], whyUnknown: {}, riskFlags: [], rationale: [] })} />);
    expect(screen.queryByText('What was read')).toBeNull();
    expect(screen.queryByText('Could not be read')).toBeNull();
    expect(screen.queryByText('Risk flags')).toBeNull();
    expect(screen.queryByText('Why this score')).toBeNull();
  });

  it('clamps a score outside 0 to 100', () => {
    render(<ModelProfileCard profile={profile({ complexityScore: 140 })} />);
    expect(screen.getByRole('meter')).toHaveAttribute('aria-valuenow', '100');
  });

  it('shows the tables and measures the advisor can see, folded away', () => {
    const { container } = render(<ModelProfileCard profile={profile()} outline={stubModelOutline()} />);
    const summary = screen.getByText(/What the advisor can see: 3 tables, 2 measures/);
    expect(summary.closest('details')).not.toHaveAttribute('open');
    const tables = within(screen.getByRole('list', { name: 'Tables' })).getAllByRole('listitem');
    expect(tables.map((t) => t.textContent)).toEqual([
      'Sales · fact · Import · 12 columns · 2 measures',
      'Product · dimension · Import · 6 columns',
      'Date · dimension · Import · 5 columns',
    ]);
    expect(container).not.toHaveTextContent('was cut to fit');
  });

  it('says when the outline was cut', () => {
    const cut: ModelOutline = { ...stubModelOutline(), truncated: true };
    render(<ModelProfileCard profile={profile()} outline={cut} />);
    expect(screen.getByText('The outline was cut to fit; the model has more than this.')).toBeInTheDocument();
  });

  it('says where the complexity score and the facts come from, and how the score is made', () => {
    const { container } = render(<ModelProfileCard profile={profile()} outline={stubModelOutline()} />);
    expect(unexplainedFigures(container)).toEqual([]);
    fireEvent.mouseEnter(screen.getByRole('button', { name: '58 of 100' }));
    const tip = screen.getByRole('tooltip');
    expect(tip).toHaveTextContent('A ranking aid, not a CU figure');
    expect(tip).toHaveTextContent('storage mode 30, table size 20, relationships 18, measures 22, calculated objects 6, security 5');
  });
});

describe('ProbeCostsCard', () => {
  const costs: ProbeCostsData = {
    planId: 'plan-2x2',
    modelArtifactId: '11111111-2222-3333-4444-555555555555',
    modelName: 'Sales model',
    averageCuSeconds: 0.3708,
    medianCuSeconds: 0.25,
    p95CuSeconds: 1.4,
    queries: 10,
    tiers: [
      { tier: 'aggregate', executions: 4, meanCuSeconds: 1.2, lowCuSeconds: 0.8, highCuSeconds: 1.9, basis: 'item-operation' },
      { tier: 'time-intelligence', executions: 4, meanCuSeconds: 6.5, lowCuSeconds: 3, highCuSeconds: 12.5, basis: 'item-hour' },
    ],
    caveats: ['Measured from the Capacity Metrics app after it refreshed.'],
  };
  const applied: ProbeApplyResult = { ok: true, message: 'Used' };

  it('states the average cost of a query first, with the number of queries and the spread', () => {
    render(<ProbeCostsCard costs={costs} inPlan={false} onUse={() => applied} />);
    const section = screen.getByRole('region', { name: 'Measured on test queries' });
    expect(section).toHaveTextContent('A query on Sales model costs 0.37 CU-s on average.');
    expect(section).toHaveTextContent('10 test queries · median 0.25 · 95th percentile 1.4 CU-s');
    expect(section).not.toHaveTextContent(/preset/i);
  });

  it('offers to use the average in the plan, and says the plan has not changed yet', () => {
    const onUse = vi.fn(() => applied);
    render(<ProbeCostsCard costs={costs} inPlan={false} onUse={onUse} />);
    expect(screen.getByText('The plan has not changed yet.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Use 0.37 CU-s per query in the plan' }));
    expect(onUse).toHaveBeenCalledTimes(1);
  });

  it('says why the average could not be used, without leaving the card', () => {
    render(<ProbeCostsCard costs={costs} inPlan={false} onUse={() => ({ ok: false, message: 'Choose Sales model in step 1, so the plan has a place for its cost.' })} />);
    fireEvent.click(screen.getByRole('button', { name: /Use 0.37 CU-s/ }));
    expect(screen.getByRole('status')).toHaveTextContent('Choose Sales model in step 1');
  });

  it('shows that the plan uses the average, and offers nothing more', () => {
    render(<ProbeCostsCard costs={costs} inPlan onUse={() => applied} />);
    expect(screen.getByText('In the plan')).toBeInTheDocument();
    expect(screen.getByText('The plan uses this average.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Use / })).toBeNull();
  });

  it('shows a cheap query with enough digits not to read as zero, and one test query in the singular', () => {
    render(<ProbeCostsCard costs={{ ...costs, averageCuSeconds: 0.0042, queries: 1 }} inPlan={false} onUse={() => applied} />);
    expect(screen.getByRole('button', { name: 'Use 0.0042 CU-s per query in the plan' })).toBeInTheDocument();
    expect(screen.getByText(/1 test query ·/)).toBeInTheDocument();
  });

  it('breaks the cost down by type of query, folded away', () => {
    const { container } = render(<ProbeCostsCard costs={costs} inPlan={false} onUse={() => applied} />);
    expect(container.querySelector('details')).not.toHaveAttribute('open');
    const rows = screen.getAllByRole('row').slice(1);
    expect(rows.map((row) => row.textContent)).toEqual(['Aggregate41.20 CU-s0.80–1.90', 'Time intelligence46.50 CU-s3.00–12.5']);
    expect(screen.getByText('Measured from the Capacity Metrics app after it refreshed.')).toBeInTheDocument();
  });

  it('says where each figure comes from, and how it is worked out', () => {
    const { container } = render(<ProbeCostsCard costs={costs} inPlan={false} onUse={() => applied} />);
    expect(unexplainedFigures(container)).toEqual([]);
    fireEvent.mouseEnter(screen.getByRole('button', { name: '0.37 CU-s' }));
    const tip = screen.getByRole('tooltip');
    expect(tip).toHaveTextContent('Cost of a test query');
    expect(tip).toHaveTextContent('read back from the Capacity Metrics app');
    expect(tip).toHaveTextContent('average 0.37 CU-s, median 0.25, 95th percentile 1.4 CU-s');
  });

  it('says where the cost was read from when the read says so, and what that source measured', () => {
    const { rerender } = render(<ProbeCostsCard costs={{ ...costs, source: 'events' }} inPlan={false} onUse={() => applied} />);
    expect(screen.getByRole('region', { name: 'Measured on test queries' })).toHaveTextContent('10 test queries · median 0.25 · 95th percentile 1.4 CU-s · read from the capacity events');
    fireEvent.mouseEnter(screen.getByRole('button', { name: '0.37 CU-s' }));
    expect(screen.getByRole('tooltip')).toHaveTextContent('matched one by one to the operation the capacity recorded for each');
    fireEvent.mouseLeave(screen.getByRole('button', { name: '0.37 CU-s' }));

    rerender(<ProbeCostsCard costs={{ ...costs, source: 'capacity-metrics' }} inPlan={false} onUse={() => applied} />);
    expect(screen.getByRole('region', { name: 'Measured on test queries' })).toHaveTextContent('· read from the Capacity Metrics app');
  });
});
