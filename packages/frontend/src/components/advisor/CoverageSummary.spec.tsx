import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import type { ProbePlanView } from '@/lib/advisor/services';
import { unexplainedFigures } from '@/test/explain-scan';

import { CoverageSummary } from './CoverageSummary';

const plan: ProbePlanView = {
  id: 'p',
  modelArtifactId: 'm',
  modelName: 'Retail',
  repeats: 2,
  totalExecutions: 24,
  warnings: [],
  asked: { queries: 24, mix: { simple: 40, medium: 40, complex: 20 } },
  patterns: [
    { id: 'a', tier: 'aggregate', description: 'a', dax: 'EVALUATE ROW("t", 1)', weight: 0.5, executions: 12, reach: { tables: 0, columns: 0 }, complexity: 'simple' },
    { id: 'b', tier: 'slice', description: 'b', dax: 'EVALUATE ROW("t", 2)', weight: 0.3, executions: 8, reach: { tables: 0, columns: 0 }, complexity: 'medium' },
    { id: 'c', tier: 'multi-dimension', description: 'c', dax: 'EVALUATE ROW("t", 3)', weight: 0.2, executions: 4, reach: { tables: 0, columns: 0 }, complexity: 'complex' },
  ],
  coverage: {
    checked: true,
    facts: { main: ['Sales', 'Inventory'], touched: ['Sales'] },
    dimensions: { used: ['Product', 'Date'], total: 4, target: 4, crowded: null },
    measures: { used: ['Total Sales'], total: 5, target: 6, sharePct: 66 },
    shapes: { covered: ['total', 'slice', 'ranking'], available: ['total', 'slice', 'ranking', 'trend'], target: 6 },
    calcs: { covered: ['measure', 'sum'], available: ['measure', 'sum', 'average'], target: 4 },
    mix: { asked: { simple: 40, medium: 40, complex: 20 }, queries: { simple: 1, medium: 1, complex: 1 } },
    gaps: ['Fact table "Inventory" is not reached.'],
    score: 41,
  },
};

describe('CoverageSummary', () => {
  it('says how many test queries come from how many questions, what was asked and what was planned', () => {
    render(<CoverageSummary plan={plan} />);
    const box = screen.getByLabelText('What this plan covers');
    expect(box).toHaveTextContent('24 test queries from 3 distinct questions.');
    expect(box).toHaveTextContent('Asked: 40% simple, 40% medium, 20% complex.');
    expect(box).toHaveTextContent('Planned: 50% simple, 33% medium, 17% complex.');
  });

  it('lists what the queries reach of the model, and what they do not', () => {
    render(<CoverageSummary plan={plan} />);
    const box = screen.getByLabelText('What this plan covers');
    expect(box).toHaveTextContent('Fact tables1 of 2 main');
    expect(box).toHaveTextContent('Dimensions2 of 4');
    expect(box).toHaveTextContent('Measures1 of 5');
    expect(box).toHaveTextContent('Kinds of questiontotal, slice, ranking');
    expect(screen.getByRole('list', { name: 'Not covered' })).toHaveTextContent('Fact table "Inventory" is not reached.');
  });

  it('says when the model’s names were not available', () => {
    render(<CoverageSummary plan={{ ...plan, coverage: { ...plan.coverage!, checked: false, gaps: [] } }} />);
    expect(screen.getByText('Not checked against the model')).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Not covered' })).toBeNull();
  });

  it('explains every figure it shows', () => {
    const { container } = render(<CoverageSummary plan={plan} />);
    expect(unexplainedFigures(container)).toEqual([]);
  });
});
