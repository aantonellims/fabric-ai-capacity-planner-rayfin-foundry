import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CapacitySection, type ImportedLoad } from '@/components/inputs/CapacitySection';
import { CREDENTIAL_REMEDY } from '@/lib/advisor/baseline/errors';
import {
  createFakeExecutor,
  type FakeCapacity,
  type FakeExecutor,
  type FakeModel,
} from '@/lib/advisor/baseline/fixtures/fake-executor';
import { FUAM_SAMPLE_CAPACITY_ID, fuamSampleRows } from '@/lib/advisor/baseline/fixtures/fuam-sample';
import { toModelRows } from '@/lib/advisor/baseline/fixtures/model-rows';
import { syntheticTimepoints } from '@/lib/advisor/baseline/fixtures/synthetic';
import type { BaselineSourceId } from '@/lib/advisor/baseline';
import type { Baseline } from '@/lib/planner/types';

import { BaselineImport, type BaselineImportInfo } from './BaselineImport';

const invokeCapacities = vi.fn();
const executeQuery = vi.fn();
const connectors: Record<string, unknown> = {};

vi.mock('@/lib/rayfin-client', () => ({
  getRayfinClient: () =>
    Promise.resolve({ connectors, functions: { listCapacities: { invoke: invokeCapacities } } }),
}));

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ID = 'FAB1C015-0000-4000-8000-000000000015';
const ramp = Array.from({ length: 24 }, (_, hour) => 10 + hour);

/** Two weeks of readings that end this hour, so the data counts as current whatever the date is. */
function recentRows() {
  const end = Math.floor(Date.now() / HOUR) * HOUR;
  return toModelRows(
    syntheticTimepoints({ startMs: end - 15 * DAY, days: 15, utcOffsetHours: 0, hourlyPct: ramp, skuCuSeconds: 240 })
  );
}

const capacities = (sku: string): FakeCapacity[] => [
  { id: ID, name: 'capacity001', sku, region: 'West US 3', state: 'Active' },
  { id: 'FAB1C002-0000-4000-8000-000000000002', name: 'capacity002', sku: 'F16', region: 'France Central', state: 'Suspended' },
];

const expired = {
  category: 'api',
  code: 'DatasetExecuteQueriesError',
  message: 'Failed to execute the DAX query.',
  details: 'AnalysisServicesErrorCode 3242524690',
};

function models(overrides: { metrics?: Partial<FakeModel>; fuam?: Partial<FakeModel> } = {}) {
  const metrics = createFakeExecutor({
    source: 'capacity-metrics',
    capacities: capacities('F64'),
    rows: { [ID]: recentRows() },
    ...overrides.metrics,
  });
  const fuam = createFakeExecutor({
    source: 'fuam',
    capacities: capacities('F8'),
    rows: { [ID]: recentRows() },
    ...overrides.fuam,
  });
  const executor = (source: BaselineSourceId): FakeExecutor => (source === 'fuam' ? fuam : metrics);
  return { metrics, fuam, executor };
}

const wire = (rows: Record<string, unknown>[]) => ({
  status: 'Succeeded',
  output: { tables: [{ rows }], requestId: 'r1' },
  errors: [],
});

function open(props: Partial<React.ComponentProps<typeof BaselineImport>> = {}) {
  const onClose = vi.fn();
  const onApply = vi.fn();
  const view = render(
    <BaselineImport open onClose={onClose} currentSku="F8" onApply={onApply} executor={models().executor} {...props} />
  );
  return { ...view, onClose, onApply };
}

const readButton = () => screen.getByRole('button', { name: 'Read load' });
const capacityOptions = async () => within(await screen.findByLabelText('Capacity')).findByRole('option', { name: /capacity001/ });
/** FUAM is read from the start; the Capacity Metrics app has to be chosen, and says it is not supported. */
const chooseMetrics = async () => fireEvent.click(await screen.findByRole('radio', { name: 'Capacity Metrics app (not supported)' }));

beforeEach(() => {
  invokeCapacities.mockReset();
  invokeCapacities.mockResolvedValue({ ok: false, code: 'no-permission', message: 'no', capacities: [] });
  executeQuery.mockReset();
  for (const key of Object.keys(connectors)) delete connectors[key];
});

afterEach(() => vi.unstubAllEnvs());

describe('BaselineImport', () => {
  it('renders nothing, and reads nothing, while closed', () => {
    const { executor, fuam, metrics } = models();
    render(<BaselineImport open={false} onClose={vi.fn()} currentSku="F8" onApply={vi.fn()} executor={executor} />);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(metrics.calls).toHaveLength(0);
    expect(fuam.calls).toHaveLength(0);
  });

  it('reads a capacity from FUAM, shows the load and its quality, and hands the planner the busy day', async () => {
    const { onApply, onClose } = open();

    const dialog = await screen.findByRole('dialog', { name: 'Import existing load from Fabric' });
    expect(dialog).toHaveAttribute('aria-labelledby');
    await capacityOptions();
    expect(screen.getByRole('radio', { name: 'FUAM (recommended)' })).toBeChecked();
    expect(screen.getByRole('radio', { name: '14 days' })).toBeChecked();
    expect(screen.getByLabelText('Capacity size')).toHaveValue('F8');
    // Nothing is said about support while FUAM is the source.
    expect(screen.queryByText(/Not supported by Microsoft/)).toBeNull();

    fireEvent.click(readButton());
    expect(await screen.findByRole('img', { name: /Hourly utilization of F8/ })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'capacity001 as a share of F8' })).toBeInTheDocument();
    expect(screen.getByText('Up to date')).toBeInTheDocument();
    expect(screen.getByText(/Coverage \d+%/)).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent(/^Read 14 days: average [\d.]+%, busy-day peak [\d.]+%\.$/);
    expect(screen.getByRole('radio', { name: 'Busy day (P95, recommended)' })).toBeChecked();

    fireEvent.click(screen.getByRole('button', { name: 'Use this load' }));

    expect(onApply).toHaveBeenCalledTimes(1);
    const [baseline, info] = onApply.mock.calls[0] as [Baseline, { source: string; capacityName: string; quality: { stale: boolean } }];
    expect(baseline).toMatchObject({ currentSku: 'F8', preset: 'custom', growthPct: 0 });
    expect(baseline.hourlyPct).toHaveLength(24);
    expect(baseline.peakPct).toBe(Math.max(...baseline.hourlyPct));
    expect(info).toMatchObject({ source: 'fuam', capacityName: 'capacity001', quality: { stale: false }, windowDays: 14 });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('says, as soon as the Capacity Metrics app is chosen, that Microsoft does not support reading it, and goes back to FUAM from there', async () => {
    const { onApply } = open();
    await capacityOptions();

    await chooseMetrics();
    const notice = await screen.findByRole('note');
    expect(notice).toHaveTextContent(
      'Not supported by Microsoft. It supports the Capacity Metrics model only for the reports of the app itself, so this read is unsupported and can break on an app update.'
    );
    expect(screen.getByRole('radio', { name: 'Capacity Metrics app (not supported)' })).toBeChecked();

    fireEvent.click(within(notice).getByRole('button', { name: 'Use FUAM' }));
    expect(screen.getByRole('radio', { name: 'FUAM (recommended)' })).toBeChecked();
    expect(screen.queryByRole('note')).toBeNull();
    expect(onApply).not.toHaveBeenCalled();
  });

  it('applies what it read from the Capacity Metrics app when the admin chose that, and says so', async () => {
    const { onApply } = open();
    await chooseMetrics();
    await capacityOptions();
    fireEvent.click(readButton());
    await screen.findByRole('img', { name: /Hourly utilization of F8/ });
    fireEvent.click(screen.getByRole('button', { name: 'Use this load' }));
    expect(onApply.mock.calls[0][1]).toMatchObject({ source: 'capacity-metrics', capacityName: 'capacity001' });
  });

  it('offers the capacity the admin is planning for first, not just the first active one', async () => {
    const { onApply } = open({ preferredCapacityId: 'fab1c002-0000-4000-8000-000000000002' });

    const select = await screen.findByLabelText('Capacity');
    await within(select).findByRole('option', { name: /capacity002/ });
    expect(select).toHaveValue('FAB1C002-0000-4000-8000-000000000002');

    // Without a preference the first active capacity is offered, as before.
    cleanup();
    open();
    const again = await screen.findByLabelText('Capacity');
    await within(again).findByRole('option', { name: /capacity001/ });
    expect(again).toHaveValue(ID);
    expect(onApply).not.toHaveBeenCalled();
  });

  it('applies the average instead of the busy day when asked to', async () => {
    const { onApply } = open();
    await capacityOptions();
    fireEvent.click(readButton());
    await screen.findByRole('img', { name: /Hourly utilization/ });

    fireEvent.click(screen.getByRole('radio', { name: 'Typical day (average)' }));
    expect(screen.getByText(/Each hour takes the average/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Use this load' }));

    // The readings were sampled on an F8, so the plan on an F8 sees them as they are.
    const [baseline] = onApply.mock.calls[0] as [Baseline];
    expect(baseline.hourlyPct).toHaveLength(24);
    expect(baseline.avgPct).toBeCloseTo(baseline.hourlyPct.reduce((sum, value) => sum + value, 0) / 24, 1);
  });

  it('starts from the size Fabric reports, and says when the model disagrees', async () => {
    invokeCapacities.mockResolvedValue({
      ok: true,
      code: '',
      message: '',
      capacities: [{ id: ID.toLowerCase(), name: 'capacity001', sku: 'F16', region: 'westus3', state: 'Active' }],
    });
    open();
    await capacityOptions();

    await waitFor(() => expect(screen.getByLabelText('Capacity size')).toHaveValue('F16'));
    expect(screen.getByText(/Fabric reports this capacity as F16\./)).toBeInTheDocument();
    expect(screen.getByText(/The FUAM model lists it as F8, which can be out of date\./)).toBeInTheDocument();

    // A size the admin picks is kept.
    fireEvent.change(screen.getByLabelText('Capacity size'), { target: { value: 'F32' } });
    expect(screen.getByLabelText('Capacity size')).toHaveValue('F32');
  });

  it('keeps the plan size when Fabric cannot say, and still explains a model that disagrees', async () => {
    open({ currentSku: 'F16' });
    await capacityOptions();
    expect(screen.getByLabelText('Capacity size')).toHaveValue('F16');
    expect(screen.getByText(/The FUAM model lists it as F8/)).toBeInTheDocument();

    await chooseMetrics();
    await capacityOptions();
    expect(screen.getByText(/The Capacity Metrics model lists it as F64/)).toBeInTheDocument();
  });

  it('shows the progress of a read and lets the admin cancel it', async () => {
    const { executor } = models({ metrics: { latencyMs: 40 }, fuam: { latencyMs: 40 } });
    const { onApply } = open({ executor });
    await capacityOptions();

    fireEvent.click(readButton());
    const cancel = await screen.findByRole('button', { name: 'Cancel' });
    expect(await screen.findByRole('progressbar', { name: 'Days read' })).toBeInTheDocument();
    // The total starts at the days asked for and becomes the UTC days the window touches, one more unless it ends at midnight.
    expect(screen.getByRole('status')).toHaveTextContent(/Reading day \d+ of 1[45]…/);
    expect(screen.getByLabelText('Capacity')).toBeDisabled();

    fireEvent.click(cancel);
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Read cancelled.'));
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(screen.queryByRole('img', { name: /Hourly utilization/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Read load' })).toBeEnabled();
    expect(screen.getByLabelText('Capacity')).toBeEnabled();
    expect(onApply).not.toHaveBeenCalled();
  });

  it('explains an expired data source sign-in and offers FUAM instead', async () => {
    const { executor } = models({ metrics: { fail: (kind) => (kind === 'day' ? expired : undefined) } });
    open({ executor });
    await chooseMetrics();
    await capacityOptions();

    fireEvent.click(readButton());
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('The Capacity Metrics model cannot read its data: the sign-in to its data source has expired.');
    expect(alert).toHaveTextContent(CREDENTIAL_REMEDY);

    fireEvent.click(within(alert).getByRole('button', { name: 'Read from FUAM instead' }));
    expect(screen.getByRole('radio', { name: 'FUAM (recommended)' })).toBeChecked();
    expect(screen.queryByRole('alert')).toBeNull();
    await capacityOptions();
    expect(screen.getByLabelText('Capacity size')).toHaveValue('F8');

    fireEvent.click(readButton());
    expect(await screen.findByRole('img', { name: /Hourly utilization of F8/ })).toBeInTheDocument();
  });

  it('offers FUAM too when the Capacity Metrics model has nothing to read, and says why', async () => {
    const { executor } = models({ metrics: { rows: {}, calendarEnd: '2020-01-01' } });
    open({ executor });
    await chooseMetrics();
    await capacityOptions();

    fireEvent.click(readButton());
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Its calendar ends on 1 Jan 2020, so it has probably not been refreshed since.');
    expect(alert).toHaveTextContent('Refresh the semantic model in Fabric, then try again.');
    expect(within(alert).getByRole('button', { name: 'Read from FUAM instead' })).toBeInTheDocument();
  });

  it('does not offer FUAM for a refusal, and says what to ask for', async () => {
    const refused = Object.assign(new Error('Request failed'), { status: 403 });
    const { executor } = models({ metrics: { fail: (kind) => (kind === 'day' ? refused : undefined) } });
    open({ executor });
    await chooseMetrics();
    await capacityOptions();

    fireEvent.click(readButton());
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('You do not have permission to query the Capacity Metrics model.');
    expect(alert).toHaveTextContent(/Build permission/);
    expect(within(alert).queryByRole('button', { name: 'Read from FUAM instead' })).toBeNull();
  });

  it('does not offer the Capacity Metrics app when FUAM has nothing, but says what to refresh', async () => {
    vi.stubEnv('VITE_FUAM_WORKSPACE_ID', 'fab1c001-0000-4000-8000-000000000001');
    vi.stubEnv('VITE_FUAM_REFRESH_PIPELINE_ID', 'fab1c005-0000-4000-8000-000000000005');
    const { executor } = models({ fuam: { rows: {} } });
    open({ executor });
    await capacityOptions();

    fireEvent.click(readButton());
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('FUAM has no capacity readings for this capacity yet.');
    expect(alert).toHaveTextContent('Refresh FUAM (run its Load_Capacity_Metrics_E2E pipeline), then read again');
    expect(within(alert).queryByRole('button', { name: /Capacity Metrics/ })).toBeNull();
  });

  it('shows why the capacity list is missing and loads it again on request', async () => {
    let failing = true;
    const { executor } = models({
      metrics: { fail: (kind) => (kind === 'capacities' && failing ? new TypeError('Failed to fetch') : undefined) },
    });
    open({ executor });
    await chooseMetrics();

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('The Capacity Metrics model could not be reached.');
    expect(screen.getByRole('button', { name: 'Read from FUAM instead' })).toBeInTheDocument();

    failing = false;
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await capacityOptions();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(readButton()).toBeEnabled();
  });

  it('warns that old data is old, and what was left out, and links to where FUAM is refreshed', async () => {
    vi.stubEnv('VITE_FUAM_WORKSPACE_ID', 'fab1c001-0000-4000-8000-000000000001');
    vi.stubEnv('VITE_FUAM_REFRESH_PIPELINE_ID', 'fab1c005-0000-4000-8000-000000000005');
    const { executor } = models({
      fuam: { capacities: [{ id: FUAM_SAMPLE_CAPACITY_ID, name: 'capacity001', sku: 'F8', region: 'West US 3', state: 'Active' }], rows: { [FUAM_SAMPLE_CAPACITY_ID]: fuamSampleRows() } },
    });
    const { onApply } = open({ executor });
    await capacityOptions();
    fireEvent.click(screen.getByRole('radio', { name: '7 days' }));
    fireEvent.click(readButton());

    await screen.findByRole('img', { name: /Hourly utilization of F8/ });
    expect(screen.getByText(/^Data is \d+ days old$/)).toBeInTheDocument();
    expect(screen.getByText(/Coverage \d+%/)).toBeInTheDocument();
    expect(screen.getByText(/\d+ spikes excluded/)).toBeInTheDocument();
    expect(screen.getByText(/^Throttled \d+ min$/)).toBeInTheDocument();
    expect(screen.getByText(/Newest reading 1[78] Dec 2025/)).toBeInTheDocument();
    // The dialog's chart is the whole reading, so there is no pick for the chips to differ from, and nothing to say about one.
    expect(screen.queryByText(/These figures cover all/)).toBeNull();
    // FUAM is refreshed elsewhere: the dialog says it holds nothing newer, and where to refresh it.
    expect(screen.getByText(/FUAM holds nothing newer than this, and the planner cannot refresh it\./)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Refresh FUAM: open Load_Capacity_Metrics_E2E and press Run/ })).toHaveAttribute(
      'href',
      'https://app.fabric.microsoft.com/groups/fab1c001-0000-4000-8000-000000000001/pipelines/fab1c005-0000-4000-8000-000000000005'
    );

    fireEvent.click(screen.getByRole('button', { name: 'Use this load' }));
    const [, info] = onApply.mock.calls[0] as [Baseline, { quality: { stale: boolean; flags: string[] } }];
    expect(info.quality.stale).toBe(true);
    expect(info.quality.flags).toContain('stale');
  });

  it('forgets a result when a setting it depended on changes', async () => {
    open();
    await capacityOptions();
    fireEvent.click(readButton());
    await screen.findByRole('img', { name: /Hourly utilization/ });

    fireEvent.click(screen.getByRole('radio', { name: '28 days' }));
    expect(screen.queryByRole('img', { name: /Hourly utilization/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Use this load' })).toBeNull();
  });

  it('points to the paste box for anyone who has the numbers already', async () => {
    open();
    expect(await screen.findByText(/paste 24 hourly values under Hourly utilization/)).toBeInTheDocument();
  });

  it('keeps Tab and Shift+Tab inside the dialog when the browser cannot do it', async () => {
    open();
    const dialog = await screen.findByRole('dialog');
    await capacityOptions();
    const first = screen.getByRole('button', { name: 'Close dialog' });
    const last = screen.getByRole('button', { name: 'Close' });

    last.focus();
    fireEvent.keyDown(last, { key: 'Tab' });
    expect(first).toHaveFocus();

    fireEvent.keyDown(first, { key: 'Tab', shiftKey: true });
    expect(last).toHaveFocus();

    // From the title, where the dialog starts, backwards also wraps.
    screen.getByRole('heading', { name: 'Import existing load from Fabric' }).focus();
    fireEvent.keyDown(dialog, { key: 'Tab', shiftKey: true });
    expect(last).toHaveFocus();
  });

  it('closes on Escape and from its buttons', async () => {
    const { onClose } = open();
    const dialog = await screen.findByRole('dialog');

    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Close dialog' }));
    expect(onClose).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledTimes(3);
  });
});

describe('Import from Fabric in the capacity section', () => {
  const start: Baseline = {
    currentSku: 'F8',
    preset: 'business',
    avgPct: 20,
    peakPct: 50,
    hourlyPct: Array<number>(24).fill(20),
    growthPct: 10,
  };

  // What the page does: it owns the dialog and what was imported, and hands the section both.
  function Section({
    onChange,
    onImported,
  }: {
    onChange: (baseline: Baseline) => void;
    onImported?: (baseline: Baseline, info: BaselineImportInfo) => void;
  }) {
    const [baseline, setBaseline] = useState(start);
    const [open, setOpen] = useState(false);
    const [imported, setImported] = useState<ImportedLoad | null>(null);
    return (
      <>
        <CapacitySection
          baseline={baseline}
          onChange={(next) => {
            onChange(next);
            setBaseline(next);
          }}
          onImport={() => setOpen(true)}
          imported={imported}
        />
        <BaselineImport
          open={open}
          onClose={() => setOpen(false)}
          currentSku={baseline.currentSku}
          onApply={(next, info) => {
            const applied = { ...next, growthPct: baseline.growthPct };
            onChange(applied);
            setBaseline(applied);
            setImported({ hourlyPct: next.hourlyPct, info });
            onImported?.(applied, info);
          }}
        />
      </>
    );
  }

  beforeEach(() => {
    const { fuam, metrics } = models();
    for (const [name, model] of [['capacitymetrics', metrics], ['fuamcore', fuam]] as const) {
      connectors[name] = { executeQuery: async ({ query }: { query: string }) => wire((await model(query)).rows) };
    }
  });

  it('imports the load, keeps the growth assumption, says where it came from and gives focus back', async () => {
    const onChange = vi.fn();
    const onImported = vi.fn();
    render(<Section onChange={onChange} onImported={onImported} />);

    const opener = screen.getByRole('button', { name: 'Import from Fabric…' });
    opener.focus();
    fireEvent.click(opener);
    expect(await screen.findByRole('dialog', { name: 'Import existing load from Fabric' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Import existing load from Fabric' })).toHaveFocus();

    await capacityOptions();
    fireEvent.click(readButton());
    await screen.findByRole('img', { name: /Hourly utilization of F8/ });
    fireEvent.click(screen.getByRole('button', { name: 'Use this load' }));

    expect(screen.queryByRole('dialog')).toBeNull();
    expect(opener).toHaveFocus();
    expect(onChange).toHaveBeenCalledTimes(1);
    const imported = onChange.mock.calls[0][0] as Baseline;
    expect(imported).toMatchObject({ currentSku: 'F8', preset: 'custom', growthPct: 10 });
    expect(imported.hourlyPct).toHaveLength(24);
    expect(imported.hourlyPct).not.toEqual(start.hourlyPct);
    expect(screen.getByLabelText('Custom')).toBeChecked();
    expect(screen.getByText(/Imported from FUAM, capacity001\./)).toBeInTheDocument();
    // The growth assumption lives with the other assumptions now, not in the section that holds the load.
    expect(screen.queryByLabelText(/Growth of/)).toBeNull();
    expect(onImported).toHaveBeenCalledTimes(1);
    expect(onImported.mock.calls[0][0]).toBe(onChange.mock.calls[0][0]);
    expect(onImported.mock.calls[0][1]).toMatchObject({ source: 'fuam', capacityName: 'capacity001' });

    // Editing an hour makes the note untrue, so it goes.
    fireEvent.change(screen.getByLabelText('Utilization at 03:00, percent'), { target: { value: '5' } });
    expect(screen.queryByText(/Imported from/)).toBeNull();
  });

  it('keeps the section as it was when the dialog is closed without using a read', async () => {
    const onChange = vi.fn();
    render(<Section onChange={onChange} />);
    fireEvent.click(screen.getByRole('button', { name: 'Import from Fabric…' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Business hours')).toBeChecked();
  });

  it('warns on the section, after the dialog is gone, that the data it used is old', async () => {
    const { fuam } = models({
      fuam: { capacities: [{ id: FUAM_SAMPLE_CAPACITY_ID, name: 'capacity001', sku: 'F8', region: 'West US 3', state: 'Active' }], rows: { [FUAM_SAMPLE_CAPACITY_ID]: fuamSampleRows() } },
    });
    connectors.fuamcore = { executeQuery: async ({ query }: { query: string }) => wire((await fuam(query)).rows) };
    render(<Section onChange={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'Import from Fabric…' }));
    await capacityOptions();
    fireEvent.click(readButton());
    await screen.findByRole('button', { name: 'Use this load' });
    fireEvent.click(screen.getByRole('button', { name: 'Use this load' }));

    expect(screen.getByText(/Imported from FUAM, capacity001\./)).toBeInTheDocument();
    expect(screen.getByText(/Data is \d+ days old/)).toBeInTheDocument();
  });

  it('says it was imported from the Capacity Metrics app when the admin chose that one', async () => {
    render(<Section onChange={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'Import from Fabric…' }));
    await chooseMetrics();
    await capacityOptions();
    fireEvent.click(readButton());
    await screen.findByRole('button', { name: 'Use this load' });
    fireEvent.click(screen.getByRole('button', { name: 'Use this load' }));

    expect(screen.getByText(/Imported from Capacity Metrics app, capacity001\./)).toBeInTheDocument();
  });
});
