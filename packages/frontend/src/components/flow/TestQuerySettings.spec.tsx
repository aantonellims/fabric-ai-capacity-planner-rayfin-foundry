import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { DEFAULT_PROBE_SETTINGS, type ProbeSettings } from '@/lib/advisor/probe-settings';

import { TestQuerySettings } from './TestQuerySettings';

function renderSettings(settings: ProbeSettings = DEFAULT_PROBE_SETTINGS) {
  const onChange = vi.fn();
  const view = render(<TestQuerySettings settings={settings} onChange={onChange} />);
  return { onChange, ...view };
}

describe('TestQuerySettings', () => {
  it('shows how many test queries run and how complex they are, and says it in words', () => {
    renderSettings();
    const group = screen.getByRole('group', { name: 'Test query settings' });
    expect(within(group).getByLabelText('Test queries to run')).toHaveValue('24');
    expect(within(group).getByLabelText('Complexity')).toHaveValue('balanced');
    expect(group).toHaveTextContent('24 test queries: 40% simple, 40% medium, 20% complex.');
  });

  it('changes the number, kept within the bounds', () => {
    const { onChange } = renderSettings();
    fireEvent.change(screen.getByLabelText('Test queries to run'), { target: { value: '48' } });
    expect(onChange).toHaveBeenLastCalledWith({ ...DEFAULT_PROBE_SETTINGS, queries: 48 });
    fireEvent.change(screen.getByLabelText('Test queries to run'), { target: { value: '5000' } });
    expect(onChange).toHaveBeenLastCalledWith({ ...DEFAULT_PROBE_SETTINGS, queries: 100 });
  });

  it('offers the presets and a custom mix', () => {
    const { onChange } = renderSettings();
    const select = screen.getByLabelText('Complexity');
    expect(within(select).getAllByRole('option').map((o) => o.textContent)).toEqual(['Balanced', 'Mostly simple', 'Mostly complex', 'Only complex', 'Custom']);
    fireEvent.change(select, { target: { value: 'only-complex' } });
    expect(onChange).toHaveBeenLastCalledWith({ ...DEFAULT_PROBE_SETTINGS, preset: 'only-complex' });
  });

  it('asks for the three shares of a custom mix and scales them to 100%', () => {
    const { onChange } = renderSettings({ ...DEFAULT_PROBE_SETTINGS, preset: 'custom', custom: { simple: 1, medium: 1, complex: 2 } });
    expect(screen.getByLabelText('Simple')).toHaveValue('1');
    expect(screen.getByLabelText('Complex')).toHaveValue('2');
    expect(screen.getByRole('group', { name: 'Test query settings' })).toHaveTextContent('25% simple, 25% medium, 50% complex. The shares are scaled to add up to 100%.');
    fireEvent.change(screen.getByLabelText('Medium'), { target: { value: '30' } });
    expect(onChange).toHaveBeenLastCalledWith({ ...DEFAULT_PROBE_SETTINGS, preset: 'custom', custom: { simple: 1, medium: 30, complex: 2 } });
  });

  it('says what applies when a custom mix has no share at all', () => {
    renderSettings({ ...DEFAULT_PROBE_SETTINGS, preset: 'custom', custom: { simple: 0, medium: 0, complex: 0 } });
    expect(screen.getByRole('group', { name: 'Test query settings' })).toHaveTextContent('Give at least one class a share: until then the balanced mix applies.');
  });

  it('is shut while the advisor works', () => {
    render(<TestQuerySettings settings={DEFAULT_PROBE_SETTINGS} onChange={() => undefined} disabled />);
    expect(screen.getByLabelText('Test queries to run')).toBeDisabled();
    expect(screen.getByLabelText('Complexity')).toBeDisabled();
  });
});
