import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import type { PatchCardData } from '@/hooks/use-advisor';

import { ScenarioPatchCard } from './ScenarioPatchCard';

const card = (overrides: Partial<PatchCardData> = {}): PatchCardData => ({
  title: 'Costlier queries',
  rationale: 'The model has many measures and bidirectional filters.',
  evidenceLevel: 'L1',
  changes: ['Cost of a query: 4 → 6 CU-s', 'DAX queries per question: 3 → 5'],
  status: 'pending',
  ...overrides,
});

describe('ScenarioPatchCard', () => {
  it('shows what is proposed, why, how sure the advisor is, and what changes', () => {
    render(<ScenarioPatchCard card={card()} onDecide={() => undefined} />);
    const section = screen.getByRole('region', { name: 'Proposed change: Costlier queries' });
    expect(section).toHaveTextContent('Costlier queries');
    expect(section).toHaveTextContent('The model has many measures and bidirectional filters.');
    expect(section).toHaveTextContent('L1 · Model profile');
    expect(screen.getByRole('list', { name: 'What changes' })).toHaveTextContent('Cost of a query: 4 → 6 CU-s');
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
    expect(section).toHaveTextContent('Nothing changes until you apply it.');
  });

  it('applies or skips with real buttons', () => {
    const onDecide = vi.fn();
    render(<ScenarioPatchCard card={card()} onDecide={onDecide} />);
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
    fireEvent.click(screen.getByRole('button', { name: 'Skip' }));
    expect(onDecide.mock.calls).toEqual([[true], [false]]);
  });

  it('takes the keyboard to the card while it waits for a decision', () => {
    render(<ScenarioPatchCard card={card()} onDecide={() => undefined} />);
    expect(screen.getByRole('region', { name: /Proposed change/ })).toHaveFocus();
  });

  it('does not take the keyboard once it has been decided', () => {
    render(<ScenarioPatchCard card={card({ status: 'accepted' })} onDecide={() => undefined} />);
    expect(screen.getByRole('region', { name: /Proposed change/ })).not.toHaveFocus();
  });

  it.each([
    ['accepted', 'Applied', 'Applied. The plan was updated.'],
    ['declined', 'Skipped', 'Skipped. The plan was not changed.'],
    ['cancelled', 'Cancelled', 'Cancelled. The plan was not changed.'],
  ] as const)('shows how a %s change ended and offers no more buttons', (status, badge, text) => {
    render(<ScenarioPatchCard card={card({ status })} onDecide={() => undefined} />);
    expect(screen.getByText(badge)).toBeInTheDocument();
    expect(screen.getByText(text)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^(Apply|Skip)$/ })).toBeNull();
  });

  it('says why a change could not be applied', () => {
    render(<ScenarioPatchCard card={card({ status: 'failed', detail: 'The plan has no workload to change.' })} onDecide={() => undefined} />);
    expect(screen.getByText('Not applied')).toBeInTheDocument();
    expect(screen.getByText('Could not apply: The plan has no workload to change.')).toBeInTheDocument();
  });

  describe('a patch that changes nothing', () => {
    const none = card({ status: 'unchanged', changes: [] });

    it('is a neutral "No change needed" card, not a failure: what was proposed and why nothing changes', () => {
      render(<ScenarioPatchCard card={none} onDecide={() => undefined} />);
      const section = screen.getByRole('region', { name: 'Proposed change: Costlier queries' });
      const badge = within(section).getByText('No change needed');
      expect(badge).toHaveClass('bg-muted');
      expect(badge).not.toHaveClass('text-destructive');
      expect(section).toHaveTextContent('Costlier queries');
      expect(section).toHaveTextContent('The model has many measures and bidirectional filters.');
      expect(section).toHaveTextContent('No change needed. The plan already has what this asks for, so nothing was changed.');
      expect(screen.queryByText('Not applied')).toBeNull();
      expect(screen.queryByText(/Could not apply/)).toBeNull();
      expect(screen.queryByText('The plan was not changed.')).toBeNull();
    });

    it('lists no changes and offers nothing to apply or skip', () => {
      render(<ScenarioPatchCard card={none} onDecide={() => undefined} />);
      expect(screen.queryByRole('list', { name: 'What changes' })).toBeNull();
      expect(screen.queryByRole('button', { name: /^(Apply|Skip)$/ })).toBeNull();
    });

    it('drops the lines it showed while it waited when the plan got them meanwhile: "200 → 500" would contradict "no change needed"', () => {
      render(<ScenarioPatchCard card={card({ status: 'unchanged' })} onDecide={() => undefined} />);
      expect(screen.queryByRole('list', { name: 'What changes' })).toBeNull();
      expect(screen.getByText('No change needed')).toBeInTheDocument();
    });

    it('does not take the keyboard: nothing waits for a decision', () => {
      render(<ScenarioPatchCard card={none} onDecide={() => undefined} />);
      expect(screen.getByRole('region', { name: /Proposed change/ })).not.toHaveFocus();
    });
  });

  it('keeps long text inside the card', () => {
    render(<ScenarioPatchCard card={card({ changes: ['x'.repeat(300)] })} onDecide={() => undefined} />);
    expect(screen.getByText('x'.repeat(300))).toHaveClass('[overflow-wrap:anywhere]');
  });
});
