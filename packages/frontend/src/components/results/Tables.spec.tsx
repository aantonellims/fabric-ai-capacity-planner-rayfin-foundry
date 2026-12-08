import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { buildPlan } from '@/lib/planner/plan';
import { buildSimulationRequest, defaultScenario } from '@/lib/planner/scenario';
import { simulateAll } from '@/lib/planner/simulate';

import { SkuTable } from './Tables';

const scenario = { ...defaultScenario(), policy: { ...defaultScenario().policy, runs: 30 } };
const plan = buildPlan(scenario, simulateAll(buildSimulationRequest(scenario)));

describe('the table of capacity options', () => {
  const recommended = plan.recommended!.sku;
  const edge = { sku: recommended, planningPeakPct: 77, ceilingPct: 80, errorPts: 2.4, withinPts: 4.8, saferSku: 'F2048', saferPeakPct: 1 };
  const rowOf = (sku: string) => screen.getByRole('button', { name: new RegExp(`^${sku}\\b`) }).closest('th') as HTMLElement;

  it('marks the recommended size as borderline, beside the mark that says it is recommended', () => {
    render(<SkuTable scenario={scenario} plan={{ ...plan, borderline: edge }} onFocus={() => undefined} />);
    const row = rowOf(recommended);
    expect(within(row).getByText('Recommended')).toBeInTheDocument();
    expect(within(row).getByText('Borderline')).toBeInTheDocument();
  });

  it('marks no other size', () => {
    render(<SkuTable scenario={scenario} plan={{ ...plan, borderline: edge }} onFocus={() => undefined} />);
    expect(screen.getAllByText('Borderline')).toHaveLength(1);
  });

  it('marks nothing for a recommendation with room', () => {
    render(<SkuTable scenario={scenario} plan={{ ...plan, borderline: null }} onFocus={() => undefined} />);
    expect(screen.queryByText('Borderline')).toBeNull();
  });
});
