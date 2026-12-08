import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { AgentMeasurement, type MeasurementApi } from '@/components/flow/AgentMeasurement';
import type { MeasurementFigures } from '@/lib/planner/measurement';
import type { AgentMeasured } from '@/lib/planner/types';
import { measurementFile, measurementFileOf as fileOf } from '@/test/measurement-fixture';

const FILE = measurementFile();
const MEASURED: AgentMeasured = { kind: 'measured', entry: 'file', cuSeconds: 500, questions: 2, measuredOn: '2026-12-08', method: 'script', agentName: 'Contoso orders agent' };

function setup(over: { measured?: AgentMeasured | null; api?: Partial<MeasurementApi>; today?: string } = {}) {
  const api: MeasurementApi = { load: vi.fn(() => []), type: vi.fn(), remove: vi.fn(), ...over.api };
  render(<AgentMeasurement measured={over.measured ?? null} api={api} today={over.today ?? '2026-12-09'} />);
  return { api, input: screen.getByLabelText('Load a measurement file') as HTMLInputElement };
}

describe('loading a measurement of the data agent', () => {
  it('takes the figures of a file the script wrote into the plan', async () => {
    const { api, input } = setup();
    fireEvent.change(input, { target: { files: [fileOf(FILE)] } });
    await waitFor(() => expect(api.load).toHaveBeenCalledTimes(1));
    const figures = vi.mocked(api.load).mock.calls[0][0] as MeasurementFigures;
    expect(figures).toMatchObject({ questions: 2, measuredOn: '2026-12-08', agentName: 'Contoso orders agent', agentCuSeconds: 500, agentSamples: [400, 600], daxQueries: 3 });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('says what was not taken from the file, when the plan could not take all of it', async () => {
    const { input } = setup({ api: { load: vi.fn(() => ['The plan has 2 models, and the queries of the file cannot be told apart by model.']) } });
    fireEvent.change(input, { target: { files: [fileOf(FILE)] } });
    expect(await screen.findByRole('status')).toHaveTextContent('The plan has 2 models');
  });

  it('refuses what is not a measurement with one sentence, and changes nothing', async () => {
    const { api, input } = setup();
    fireEvent.change(input, { target: { files: [fileOf({ version: 1, workloads: [] }, 'scenario.json')] } });
    expect(await screen.findByRole('alert')).toHaveTextContent('This file is not a data agent measurement');
    expect(api.load).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { files: [fileOf('{ nope')] } });
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('The file is not valid JSON.'));
    fireEvent.change(input, { target: { files: [fileOf({ ...FILE, schema: 'ai-capacity-planner/data-agent-measurement/2' })] } });
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/newer than the version 1/));
    expect(api.load).not.toHaveBeenCalled();
  });

  it('refuses a file that is too large before it reads it', async () => {
    const { api, input } = setup();
    const big = fileOf(FILE);
    const text = vi.spyOn(big, 'text');
    Object.defineProperty(big, 'size', { value: 1_000_001 });
    fireEvent.change(input, { target: { files: [big] } });
    expect(await screen.findByRole('alert')).toHaveTextContent('up to 1 MB');
    expect(text).not.toHaveBeenCalled();
    expect(api.load).not.toHaveBeenCalled();
  });

  it('says so, and does not throw, when the file cannot be read', async () => {
    const { api, input } = setup();
    const broken = fileOf(FILE);
    vi.spyOn(broken, 'text').mockRejectedValue(new Error('disk'));
    fireEvent.change(input, { target: { files: [broken] } });
    expect(await screen.findByRole('alert')).toHaveTextContent('The file could not be read.');
    expect(api.load).not.toHaveBeenCalled();
  });

  it('clears the last refusal when a good file is loaded, and lets the same file be chosen again', async () => {
    const { api, input } = setup();
    fireEvent.change(input, { target: { files: [fileOf('nope')] } });
    await screen.findByRole('alert');
    fireEvent.change(input, { target: { files: [fileOf(FILE)] } });
    await waitFor(() => expect(api.load).toHaveBeenCalled());
    expect(screen.queryByRole('alert')).toBeNull();
    expect(input.value).toBe('');
  });
});

describe('removing a measurement', () => {
  it('is offered only while one is held, and returns the plan to not measured', () => {
    const { api } = setup({ measured: MEASURED });
    fireEvent.click(screen.getByRole('button', { name: 'Remove the measurement' }));
    expect(api.remove).toHaveBeenCalledTimes(1);
  });

  it('is not offered when nothing was measured', () => {
    setup();
    expect(screen.queryByRole('button', { name: 'Remove the measurement' })).toBeNull();
  });

  it('forgets what was said of the last file, and keeps the keyboard where it was: on the button that loads a file', async () => {
    const { input } = setup({ measured: MEASURED, api: { load: vi.fn(() => ['A note about the last file.']) } });
    fireEvent.change(input, { target: { files: [fileOf('nope')] } });
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    fireEvent.change(input, { target: { files: [fileOf(FILE)] } });
    expect(await screen.findByRole('status')).toHaveTextContent('A note about the last file.');
    fireEvent.click(screen.getByRole('button', { name: 'Remove the measurement' }));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.getByRole('button', { name: 'Load a measurement' })).toHaveFocus();
  });
});

describe('a figure typed with how it was measured', () => {
  const open = () => fireEvent.click(screen.getByRole('button', { name: 'I have a measured figure' }));
  const fill = (fields: { cu?: string; n?: string; day?: string; method?: string }) => {
    const form = screen.getByRole('group', { name: 'A measured figure' });
    if (fields.cu !== undefined) fireEvent.change(within(form).getByLabelText('Mean CU-s per question'), { target: { value: fields.cu } });
    if (fields.n !== undefined) fireEvent.change(within(form).getByLabelText('Questions it is the mean of'), { target: { value: fields.n } });
    if (fields.day !== undefined) fireEvent.change(within(form).getByLabelText('Date measured'), { target: { value: fields.day } });
    if (fields.method !== undefined) fireEvent.change(within(form).getByLabelText('Measured with'), { target: { value: fields.method } });
    return within(form).getByRole('button', { name: 'Use this figure' });
  };

  it('counts as measured only with the number of questions and the day: without them there is nothing to press', () => {
    const { api } = setup();
    open();
    expect(fill({ cu: '1200' })).toBeDisabled();
    expect(fill({ n: '12' })).toBeDisabled();
    expect(fill({ day: '2026-12-01' })).toBeEnabled();
    fireEvent.click(fill({}));
    expect(api.type).toHaveBeenCalledWith({ cuSeconds: 1200, questions: 12, measuredOn: '2026-12-01', method: 'script' });
  });

  it('says what measured it', () => {
    const { api } = setup();
    open();
    fireEvent.click(fill({ cu: '800', n: '30', day: '2026-11-20', method: 'capacity-metrics' }));
    expect(api.type).toHaveBeenCalledWith({ cuSeconds: 800, questions: 30, measuredOn: '2026-11-20', method: 'capacity-metrics' });
  });

  it('refuses a figure of nothing, a fraction of a question and a day that has not come', () => {
    setup({ today: '2026-12-09' });
    open();
    expect(fill({ cu: '0', n: '12', day: '2026-12-01' })).toBeDisabled();
    expect(fill({ cu: '1200', n: '0', day: '2026-12-01' })).toBeDisabled();
    expect(fill({ cu: '1200', n: '12', day: '2026-12-10' })).toBeDisabled();
    expect(fill({ cu: '1200', n: '12', day: '2026-12-09' })).toBeEnabled();
    expect(screen.getByLabelText('Date measured')).toHaveAttribute('max', '2026-12-09');
  });

  it('says in its tip what measured means here', () => {
    setup();
    open();
    fireEvent.focus(screen.getByRole('button', { name: 'About A measured figure' }));
    return screen.findByRole('tooltip').then((tip) => {
      expect(tip).toHaveTextContent('a sample of real questions asked of the agent, counting its own rows');
      expect(tip).toHaveTextContent('the DAX queries it ran');
    });
  });
});
