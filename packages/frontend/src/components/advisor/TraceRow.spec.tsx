import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import type { TraceEntry } from '@/lib/advisor/loop';

import { NoticeRow } from './NoticeRow';
import { TraceRow } from './TraceRow';
import { prettyArguments, skillNameOf, traceLabel } from './trace-labels';

const entry = (overrides: Partial<TraceEntry> = {}): TraceEntry => ({
  origin: 'app',
  name: 'get_scenario',
  argsJson: '{}',
  status: 'done',
  ...overrides,
});

describe('traceLabel', () => {
  it.each([
    ['get_scenario', 'Read the plan'],
    ['get_capacity_baseline', 'Read capacity load'],
    ['find_semantic_models', 'Searched for semantic models'],
    ['inspect_semantic_model', 'Profiled the model'],
    ['find_filter_values', 'Looked up values'],
    ['propose_scenario_patch', 'Proposed a change'],
    ['run_forecast', 'Ran the forecast'],
    ['plan_probes', 'Planned probes'],
    ['read_probe_costs', 'Read probe costs'],
    ['something_else', 'Used an app tool'],
  ])('calls the app tool %s "%s"', (name, label) => {
    expect(traceLabel({ origin: 'app', name })).toBe(label);
  });

  it('says so when a proposal changed nothing: the plan already had it, which is neither a change nor a failure', () => {
    const unchanged = '{"decision":"unchanged","detail":"The plan already has these values."}';
    expect(traceLabel({ origin: 'app', name: 'propose_scenario_patch', resultPreview: unchanged })).toBe('Proposed a change: no change needed');
    // The preview of a long result is cut: the decision comes first, so it still shows.
    expect(traceLabel({ origin: 'app', name: 'propose_scenario_patch', resultPreview: `${unchanged.slice(0, 40)}…` })).toBe('Proposed a change: no change needed');
  });

  it.each([
    '{"decision":"applied","detail":"Daily active users: 200 → 500"}',
    '{"decision":"rejected","detail":"The admin did not apply this change."}',
    '{"decision":"invalid","detail":"No capacity load has been read yet."}',
    undefined,
  ])('keeps the plain label for a proposal that ended another way (%s)', (resultPreview) => {
    expect(traceLabel({ origin: 'app', name: 'propose_scenario_patch', resultPreview })).toBe('Proposed a change');
  });

  it('does not rename another tool because its result says "unchanged"', () => {
    expect(traceLabel({ origin: 'app', name: 'run_forecast', resultPreview: '{"decision":"unchanged"}' })).toBe('Ran the forecast');
  });

  it('names the skill the harness loaded', () => {
    expect(traceLabel({ origin: 'harness', name: 'skill', argsJson: '{"name":"fabric-ai-cu-forecast"}' })).toBe(
      'Loaded the fabric-ai-cu-forecast guidance'
    );
    expect(traceLabel({ origin: 'harness', name: 'skill', argsJson: '{}' })).toBe('Loaded skill guidance');
    expect(traceLabel({ origin: 'harness', name: 'filesystem_read' })).toBe('Took a built-in step');
    expect(traceLabel({ origin: 'mcp', name: 'ExecuteQuery' })).toBe('Used a tool');
  });

  it('finds the skill name in the different ways the arguments may come', () => {
    expect(skillNameOf('{"skill":"semantic-model-complexity"}')).toBe('semantic-model-complexity');
    expect(skillNameOf('{"skill_name":"x"}')).toBe('x');
    expect(skillNameOf('"fabric-capacity-insights"')).toBe('fabric-capacity-insights');
    expect(skillNameOf('{"name":"cut-off-arg')).toBeNull();
    expect(skillNameOf('{"name":"fabric-ai-cu-forecast","more":"cut off…')).toBe('fabric-ai-cu-forecast');
    expect(skillNameOf(undefined)).toBeNull();
    expect(skillNameOf('{"other":1}')).toBeNull();
    expect(skillNameOf(`{"name":"${'x'.repeat(200)}"}`)).toHaveLength(60);
  });

  it('shows arguments readably and cut at 1,500 characters', () => {
    expect(prettyArguments('{"a":1}')).toBe('{\n  "a": 1\n}');
    expect(prettyArguments('not json {')).toBe('not json {');
    expect(prettyArguments(undefined)).toBe('');
    const long = prettyArguments(JSON.stringify({ text: 'x'.repeat(3_000) }));
    expect(long).toHaveLength(1_501);
    expect(long.endsWith('…')).toBe(true);
  });
});

describe('TraceRow', () => {
  it('is folded away by default, with a friendly name and a check', () => {
    const { container } = render(<TraceRow entry={entry()} />);
    expect(container.querySelector('details')).not.toHaveAttribute('open');
    expect(screen.getByText('Read the plan')).toBeInTheDocument();
    expect(screen.getByText('Done')).toHaveClass('sr-only');
  });

  it('shows the arguments and a preview of the result when opened', () => {
    const { container } = render(
      <TraceRow entry={entry({ name: 'run_forecast', argsJson: '{"scale":1}', resultPreview: '{"verdict":"ok"}' })} />
    );
    const details = container.querySelector('details') as HTMLDetailsElement;
    fireEvent.click(details.querySelector('summary') as HTMLElement);
    expect(details.open).toBe(true);
    expect(screen.getByText('Arguments')).toBeInTheDocument();
    expect(details.querySelectorAll('pre')[0].textContent).toBe('{\n  "scale": 1\n}');
    expect(details.querySelectorAll('pre')[1].textContent).toBe('{"verdict":"ok"}');
  });

  it('flags a failure', () => {
    render(<TraceRow entry={entry({ status: 'failed', resultPreview: '{"ok":false,"error":"x"}' })} />);
    expect(screen.getByText('Failed')).toBeInTheDocument();
  });

  it('does not flag a proposal that changed nothing: it is done, and the row says there was nothing to change', () => {
    render(
      <TraceRow
        entry={entry({ name: 'propose_scenario_patch', status: 'done', resultPreview: '{"decision":"unchanged","detail":"The plan already has these values."}' })}
      />
    );
    expect(screen.getByText('Proposed a change: no change needed')).toBeInTheDocument();
    expect(screen.queryByText('Failed')).toBeNull();
    expect(screen.getByText('Done')).toHaveClass('sr-only');
  });

  it('flags a call the app denied and says why', () => {
    const { container } = render(
      <TraceRow entry={entry({ origin: 'mcp', name: 'ExecuteQuery', status: 'denied', note: 'The app does not approve tool calls on the agent’s side.' })} />
    );
    expect(screen.getByText('Denied')).toBeInTheDocument();
    expect(container.querySelector('details')).toHaveTextContent('The app does not approve tool calls');
  });

  it('shows that a tool is still running', () => {
    render(<TraceRow entry={entry({ status: 'running' })} />);
    expect(screen.getByText('Running')).toBeInTheDocument();
  });

  it('shows a skill load with its name', () => {
    render(<TraceRow entry={entry({ origin: 'harness', name: 'skill', argsJson: '{"name":"fabric-ai-cu-forecast"}' })} />);
    expect(screen.getByText('Loaded the fabric-ai-cu-forecast guidance')).toBeInTheDocument();
  });

  it('says so when there is nothing to show', () => {
    const { container } = render(<TraceRow entry={entry({ argsJson: undefined })} />);
    expect(container.querySelector('details')).toHaveTextContent('No details.');
  });

  it('shows long arguments cut', () => {
    const { container } = render(<TraceRow entry={entry({ argsJson: JSON.stringify({ q: 'x'.repeat(4_000) }) })} />);
    expect((container.querySelector('pre')?.textContent ?? '').length).toBeLessThanOrEqual(1_501);
  });
});

describe('NoticeRow', () => {
  it('is an alert for an error and a status otherwise', () => {
    const { rerender } = render(<NoticeRow tone="error" text="It broke." onNewConversation={() => undefined} />);
    expect(screen.getByRole('alert')).toHaveTextContent('It broke.');
    rerender(<NoticeRow tone="warning" text="Careful." onNewConversation={() => undefined} />);
    expect(screen.getByRole('status')).toHaveTextContent('Careful.');
    rerender(<NoticeRow tone="info" text="FYI." onNewConversation={() => undefined} />);
    expect(screen.getByRole('status')).toHaveTextContent('FYI.');
  });

  it('offers a new conversation when asked to', () => {
    const onNew = vi.fn();
    const { rerender } = render(<NoticeRow tone="error" text="Gone." onNewConversation={onNew} />);
    expect(screen.queryByRole('button')).toBeNull();
    rerender(<NoticeRow tone="error" text="Gone." action="new-conversation" onNewConversation={onNew} />);
    fireEvent.click(screen.getByRole('button', { name: 'Start a new conversation' }));
    expect(onNew).toHaveBeenCalledTimes(1);
  });
});
