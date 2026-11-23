import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import type { AdvisorApi, ChatMessage } from '@/hooks/use-advisor';
import { stubModelOutline } from '@/lib/advisor/services';

import { AdvisorPanel } from './AdvisorPanel';
import { SUGGESTIONS } from './suggestions';

function fakeAdvisor(overrides: Partial<AdvisorApi> = {}): AdvisorApi {
  return {
    messages: [],
    busy: false,
    activity: null,
    pending: null,
    usage: { inputTokens: 0, outputTokens: 0 },
    evidenceLevel: 'L0',
    loadSource: { source: 'manual', stale: false },
    modelProfile: null,
    modelOutline: null,
    lastBaselineInfo: null,
    send: vi.fn(async () => undefined),
    stop: vi.fn(),
    newConversation: vi.fn(),
    decide: vi.fn(),
    stopProbeRun: vi.fn(),
    probe: null,
    checkProbeCosts: vi.fn(async () => undefined),
    applyProbeCosts: vi.fn(() => ({ ok: true as const, message: 'Used' })),
    holdsProbeCosts: vi.fn(() => false),
    noteImportedLoad: vi.fn(),
    noteCostEvidence: vi.fn(),
    ...overrides,
  };
}

function renderPanel(advisor: AdvisorApi, onClose = vi.fn()) {
  const utils = render(<AdvisorPanel advisor={advisor} onClose={onClose} />);
  return { ...utils, onClose };
}

const patchMessage = (status: 'pending' | 'accepted' = 'pending'): ChatMessage => ({
  id: 'm-patch',
  kind: 'patch',
  card: { title: 'Heavier questions', rationale: 'Many measures.', evidenceLevel: 'L1', changes: ['Cost per question: Typical → Heavy'], status },
});

describe('AdvisorPanel', () => {
  it('is a landmark named Advisor with a title, the evidence level and where the load came from', () => {
    renderPanel(fakeAdvisor());
    const panel = screen.getByRole('complementary', { name: 'Advisor' });
    expect(within(panel).getByRole('heading', { level: 2, name: 'Advisor' })).toBeInTheDocument();
    expect(panel).toHaveTextContent('L0 · Not measured');
    expect(panel).toHaveTextContent('Existing load: manual');
  });

  it('names the source of the load and flags stale data', () => {
    const { rerender, onClose } = renderPanel(fakeAdvisor({ evidenceLevel: 'L2', loadSource: { source: 'capacity-metrics', stale: false } }));
    expect(screen.getByRole('complementary')).toHaveTextContent('L2 · Measured');
    expect(screen.getByRole('complementary')).toHaveTextContent('Existing load: Capacity Metrics');
    expect(screen.getByRole('complementary')).not.toHaveTextContent('stale');

    rerender(<AdvisorPanel advisor={fakeAdvisor({ loadSource: { source: 'fuam', stale: true } })} onClose={onClose} />);
    expect(screen.getByRole('complementary')).toHaveTextContent('Existing load: FUAM (stale)');
  });

  describe('when nothing was said yet', () => {
    it('explains what the advisor does and offers three things to ask', () => {
      renderPanel(fakeAdvisor());
      expect(
        screen.getByText(
          "I read your capacity's load, profile a semantic model and suggest what to change in the plan. I never change the plan without your approval."
        )
      ).toBeInTheDocument();
      const buttons = within(screen.getByRole('list', { name: 'Suggestions' })).getAllByRole('button');
      expect(buttons.map((b) => b.textContent)).toEqual([
        "Read my capacity's current load",
        'Profile a semantic model and see what it holds',
        'Estimate the capacity for 200 daily users asking 8 questions a day',
      ]);
    });

    it.each(SUGGESTIONS.map((s) => [s.label, s.message]))('sends a canned message for "%s"', (label, message) => {
      const advisor = fakeAdvisor();
      renderPanel(advisor);
      fireEvent.click(screen.getByRole('button', { name: label }));
      expect(advisor.send).toHaveBeenCalledWith(message);
    });

    it('profiles the model in the plan, and asks which one only when the plan has none', () => {
      expect(SUGGESTIONS[1].message).toMatch(/model in my plan/);
      expect(SUGGESTIONS[1].message).toMatch(/no model yet, ask me which model/);
    });

    it('is gone once there are messages or the advisor is working', () => {
      const { rerender, onClose } = renderPanel(fakeAdvisor({ messages: [{ id: 'm1', kind: 'user', text: 'Hi' }] }));
      expect(screen.queryByRole('list', { name: 'Suggestions' })).toBeNull();
      rerender(<AdvisorPanel advisor={fakeAdvisor({ busy: true })} onClose={onClose} />);
      expect(screen.queryByRole('list', { name: 'Suggestions' })).toBeNull();
    });
  });

  describe('focus and closing', () => {
    it('puts the keyboard in the message box when it opens', () => {
      renderPanel(fakeAdvisor());
      expect(screen.getByRole('textbox', { name: 'Message the advisor' })).toHaveFocus();
    });

    it('puts the keyboard on a card that waits for a decision instead', () => {
      renderPanel(fakeAdvisor({ messages: [patchMessage()], pending: { id: 'm-patch', kind: 'patch' }, busy: true }));
      expect(screen.getByRole('region', { name: /Proposed change/ })).toHaveFocus();
    });

    it('takes the keyboard back to the message box once the decision is made', () => {
      const pending = fakeAdvisor({ messages: [patchMessage()], pending: { id: 'm-patch', kind: 'patch' }, busy: true });
      const { rerender, onClose } = renderPanel(pending);
      expect(screen.getByRole('textbox', { name: 'Message the advisor' })).toBeDisabled();

      rerender(<AdvisorPanel advisor={fakeAdvisor({ messages: [patchMessage('accepted')], busy: true })} onClose={onClose} />);
      expect(screen.getByRole('textbox', { name: 'Message the advisor' })).toHaveFocus();
    });

    it('closes with Escape, with the close button and with the backdrop', () => {
      const { onClose, container } = renderPanel(fakeAdvisor());
      fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' });
      expect(onClose).toHaveBeenCalledTimes(1);

      fireEvent.click(screen.getByRole('button', { name: 'Close advisor' }));
      expect(onClose).toHaveBeenCalledTimes(2);

      fireEvent.click(container.querySelector('[aria-hidden="true"].fixed') as HTMLElement);
      expect(onClose).toHaveBeenCalledTimes(3);
    });

    it('leaves other keys alone', () => {
      const { onClose } = renderPanel(fakeAdvisor());
      fireEvent.keyDown(screen.getByRole('textbox'), { key: 'a' });
      expect(onClose).not.toHaveBeenCalled();
    });
  });

  describe('the conversation', () => {
    it('is a polite live log', () => {
      renderPanel(fakeAdvisor());
      const log = screen.getByRole('log', { name: 'Conversation' });
      expect(log).toHaveAttribute('aria-live', 'polite');
      expect(log).toHaveAttribute('tabindex', '0');
    });

    it('shows what was said, what the advisor did and how it ended', () => {
      const messages: ChatMessage[] = [
        { id: 'm1', kind: 'user', text: 'Which SKU do I need?' },
        { id: 'm2', kind: 'trace', entry: { origin: 'app', name: 'run_forecast', status: 'done', argsJson: '{}' } },
        { id: 'm3', kind: 'assistant', text: '**F64** is enough.\n\n- Peak 78%\n- Ceiling 80%' },
        { id: 'm4', kind: 'notice', tone: 'warning', text: 'The advisor got stuck, so I started a new conversation. Your plan is unchanged.' },
      ];
      renderPanel(fakeAdvisor({ messages }));
      const log = screen.getByRole('log');
      expect(within(log).getByText('Which SKU do I need?')).toBeInTheDocument();
      expect(within(log).getByText('Ran the forecast')).toBeInTheDocument();
      expect(within(log).getByText('F64').tagName).toBe('STRONG');
      expect(within(log).getAllByRole('listitem')).toHaveLength(2);
      expect(within(log).getByRole('status')).toHaveTextContent('got stuck');
    });

    it('lets the admin start over from an error', () => {
      const advisor = fakeAdvisor({
        messages: [{ id: 'm1', kind: 'notice', tone: 'error', text: 'Start a new conversation.', action: 'new-conversation' }],
      });
      renderPanel(advisor);
      fireEvent.click(screen.getByRole('button', { name: 'Start a new conversation' }));
      expect(advisor.newConversation).toHaveBeenCalledTimes(1);
    });

    it('shows what the advisor is doing while it works', () => {
      renderPanel(fakeAdvisor({ busy: true, activity: 'Reading the capacity load…', messages: [{ id: 'm1', kind: 'user', text: 'Hi' }] }));
      expect(screen.getByText('Reading the capacity load…')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Stop' })).toBeEnabled();
    });

    it('stops the advisor', () => {
      const advisor = fakeAdvisor({ busy: true, messages: [{ id: 'm1', kind: 'user', text: 'Hi' }] });
      renderPanel(advisor);
      fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
      expect(advisor.stop).toHaveBeenCalledTimes(1);
    });

    it('answers a change the advisor proposes', () => {
      const advisor = fakeAdvisor({ messages: [patchMessage()], pending: { id: 'm-patch', kind: 'patch' }, busy: true });
      renderPanel(advisor);
      fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
      expect(advisor.decide).toHaveBeenCalledWith('m-patch', true);
      fireEvent.click(screen.getByRole('button', { name: 'Skip' }));
      expect(advisor.decide).toHaveBeenLastCalledWith('m-patch', false);
    });

    it('answers a probe plan and stops its run', () => {
      const messages: ChatMessage[] = [
        {
          id: 'm-probe',
          kind: 'probe-plan',
          card: {
            plan: { id: 'plan-1x1', modelArtifactId: 'x', modelName: 'Sales model', repeats: 1, patterns: [{ id: 'p1', tier: 'aggregate', description: 'Total', dax: 'EVALUATE ROW("a", 1)', weight: 1, executions: 1, reach: { tables: 0, columns: 0 } }], totalExecutions: 1, warnings: [] },
            status: 'pending',
          },
        },
      ];
      const advisor = fakeAdvisor({ messages, pending: { id: 'm-probe', kind: 'probe-plan' }, busy: true });
      const { rerender, onClose } = renderPanel(advisor);
      fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
      expect(advisor.decide).toHaveBeenCalledWith('m-probe', true);

      const runningMessages: ChatMessage[] = [
        { ...messages[0], card: { ...(messages[0] as Extract<ChatMessage, { kind: 'probe-plan' }>).card, status: 'accepted', run: { done: 0, total: 1, label: 'Total', stopRequested: false, summary: null } } } as ChatMessage,
      ];
      rerender(<AdvisorPanel advisor={fakeAdvisor({ messages: runningMessages, busy: true, stopProbeRun: advisor.stopProbeRun })} onClose={onClose} />);
      const stops = screen.getAllByRole('button', { name: 'Stop' });
      fireEvent.click(stops[0]);
      expect(advisor.stopProbeRun).toHaveBeenCalledWith('m-probe');
    });

    it('shows the profile of a model with its outline, and what the test queries cost', () => {
      const messages: ChatMessage[] = [
        {
          id: 'm-profile',
          kind: 'model-profile',
          profile: { version: 1, artifactId: 'x', modelName: 'Sales model', complexityScore: 40, confidence: 'medium', facts: [], unknowns: [], whyUnknown: {}, riskFlags: [], rationale: [], evidenceLevel: 'L1' },
          outline: stubModelOutline(),
        },
        {
          id: 'm-costs',
          kind: 'probe-costs',
          costs: { planId: 'p', modelArtifactId: 'x', modelName: 'Sales model', averageCuSeconds: 3, medianCuSeconds: 2, p95CuSeconds: 9, queries: 6, tiers: [], caveats: [] },
        },
      ];
      renderPanel(fakeAdvisor({ messages }));
      expect(screen.getByRole('region', { name: 'Model profile: Sales model' })).toBeInTheDocument();
      expect(screen.getByText(/What the advisor can see: 3 tables/)).toBeInTheDocument();
      expect(screen.getByRole('region', { name: 'Measured on test queries' })).toBeInTheDocument();
    });

    it('uses the cost the test queries measured when the admin presses the button, and shows when the plan holds it', () => {
      const costs = { planId: 'p', modelArtifactId: 'x', modelName: 'Sales model', averageCuSeconds: 3, medianCuSeconds: 2, p95CuSeconds: 9, queries: 6, tiers: [], caveats: [] };
      const advisor = fakeAdvisor({ messages: [{ id: 'm-costs', kind: 'probe-costs', costs }] });
      const { rerender, onClose } = renderPanel(advisor);
      fireEvent.click(screen.getByRole('button', { name: 'Use 3 CU-s per query in the plan' }));
      expect(advisor.applyProbeCosts).toHaveBeenCalledWith(costs);

      rerender(<AdvisorPanel advisor={fakeAdvisor({ messages: [{ id: 'm-costs', kind: 'probe-costs', costs }], holdsProbeCosts: () => true })} onClose={onClose} />);
      expect(screen.getByText('The plan uses this average.')).toBeInTheDocument();
    });

    it('offers to check the cost only on the card of the latest test queries', () => {
      const plan = { id: 'plan-1x1', modelArtifactId: 'x', modelName: 'Sales model', repeats: 1, patterns: [{ id: 'p1', tier: 'aggregate' as const, description: 'Total', dax: 'EVALUATE ROW("a", 1)', weight: 1, executions: 1, reach: { tables: 0, columns: 0 } }], totalExecutions: 1, warnings: [] };
      const run = { done: 1, total: 1, label: '', stopRequested: false, summary: { executions: [], executed: 1, failed: 0, skipped: 0, errors: [], startedAt: null, endedAt: '2026-11-13T10:00:05.000Z' } };
      const messages: ChatMessage[] = [
        { id: 'old', kind: 'probe-plan', card: { plan, status: 'accepted', run } },
        { id: 'latest', kind: 'probe-plan', card: { plan, status: 'accepted', run } },
      ];
      const probe = { messageId: 'latest', modelArtifactId: 'x', modelName: 'Sales model', plan, run: null, origin: 'test-queries' as const, phase: 'waiting' as const, via: 'capacity-metrics' as const, ran: 1, planned: 1, finishedAt: '2026-11-13T10:00:05.000Z', checkedAt: null, reading: false, issue: null, costs: null };
      const advisor = fakeAdvisor({ messages, probe });
      renderPanel(advisor);
      const checks = screen.getAllByRole('button', { name: 'Check the cost now' });
      expect(checks).toHaveLength(1);
      fireEvent.click(checks[0]);
      expect(advisor.checkProbeCosts).toHaveBeenCalledTimes(1);
    });
  });

  describe('the header buttons', () => {
    it('starts a new conversation once there is something to leave', () => {
      const idle = fakeAdvisor();
      const { rerender, onClose } = renderPanel(idle);
      expect(screen.getByRole('button', { name: 'New conversation' })).toBeDisabled();

      const advisor = fakeAdvisor({ messages: [{ id: 'm1', kind: 'user', text: 'Hi' }] });
      rerender(<AdvisorPanel advisor={advisor} onClose={onClose} />);
      fireEvent.click(screen.getByRole('button', { name: 'New conversation' }));
      expect(advisor.newConversation).toHaveBeenCalledTimes(1);
    });

    it('can also leave a conversation that is still working', () => {
      renderPanel(fakeAdvisor({ busy: true }));
      expect(screen.getByRole('button', { name: 'New conversation' })).toBeEnabled();
    });
  });

  it('sends what is typed', () => {
    const advisor = fakeAdvisor();
    renderPanel(advisor);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'What if 500 users?' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(advisor.send).toHaveBeenCalledWith('What if 500 users?');
  });

  it('shows the tokens used', () => {
    renderPanel(fakeAdvisor({ usage: { inputTokens: 2_500, outputTokens: 120 } }));
    expect(screen.getByText('Tokens this conversation: 2,500 in · 120 out')).toBeInTheDocument();
  });
});
