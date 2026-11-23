import { LoaderCircle, TriangleAlert } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';

import { Dialog } from '@/components/Dialog';
import { InfoTip } from '@/components/Explain';
import { UnsupportedSourceNotice } from '@/components/flow/DataSourceChoice';
import { ChartLegend, HourlyChart, QualityChips } from '@/components/inputs/LoadView';
import { Button, NumberField, Segmented, SelectField } from '@/components/ui';
import { DataSourceContext } from '@/hooks/source.context';
import {
  BASELINE_SOURCES,
  DEFAULT_SOURCE,
  SOURCE_CHOICE_LABELS,
  connectorExecutor,
  fetchCapacityBaseline,
  listMetricsCapacities,
  modelLabel,
  toFabricSku,
  toPlannerBaseline,
  type BaselineFailure,
  type BaselineMode,
  type BaselineSourceId,
  type DaxExecutor,
  type MetricsCapacity,
} from '@/lib/advisor/baseline';
import type { BaselineQuality, CapacityBaseline } from '@/lib/advisor/contracts';
import {
  explainDaysToRead,
  explainLoadMode,
  explainPlannedLoad,
  explainReadSummary,
  explainSku,
  explainTimeZone,
} from '@/lib/explain/capacity';
import { MODE_HINT, MODE_OPTIONS } from '@/lib/flow/modes';
import { browserOffsetHours, formatLocalDay, formatOffset } from '@/lib/flow/time';
import { SKUS, skuLabel } from '@/lib/planner/constants';
import { formatHour, formatPct } from '@/lib/planner/format';
import type { Baseline } from '@/lib/planner/types';
import { getRayfinClient } from '@/lib/rayfin-client';

export interface BaselineImportInfo {
  source: BaselineSourceId;
  capacityName: string | null;
  quality: BaselineQuality;
  /** The number of days the reading covers. */
  windowDays: number;
}

export interface BaselineImportProps {
  open: boolean;
  onClose: () => void;
  /** The capacity size the plan uses now. Offered when Fabric cannot say what size the capacity is. */
  currentSku: string;
  /** The capacity the admin is planning for. It is the one offered first, instead of the first active capacity. */
  preferredCapacityId?: string | null;
  onApply: (baseline: Baseline, info: BaselineImportInfo) => void;
  /** How DAX is run for a source. Defaults to the Rayfin connectors; tests pass a fake. */
  executor?: (source: BaselineSourceId) => DaxExecutor;
}

type WindowDays = '7' | '14' | '28';

type ListState =
  | { status: 'ready'; items: MetricsCapacity[] }
  | { status: 'failed'; failure: BaselineFailure };

/** What a read was for, so a result is never shown next to settings it does not belong to. */
type ReadState =
  | { status: 'idle' }
  | { status: 'reading'; signature: string; done: number; total: number }
  | { status: 'ready'; signature: string; baseline: CapacityBaseline }
  | { status: 'failed'; signature: string; failure: BaselineFailure }
  | { status: 'cancelled'; signature: string };

const SOURCE_OPTIONS = BASELINE_SOURCES.map((value) => ({
  value,
  label: SOURCE_CHOICE_LABELS[value],
}));

const SOURCE_HINT: Record<BaselineSourceId, string> = {
  fuam: 'FUAM, Fabric Unified Admin Monitoring. It keeps its own history, as far back as it has been refreshed, and is only as recent as its last refresh.',
  'capacity-metrics': 'The Microsoft Fabric Capacity Metrics app. It keeps about two weeks of readings.',
};

const WINDOW_OPTIONS: { value: WindowDays; label: string }[] = [
  { value: '7', label: '7 days' },
  { value: '14', label: '14 days' },
  { value: '28', label: '28 days' },
];

/** Active capacities with a size the planner models come first: the likeliest one to plan for. */
function defaultCapacity(items: MetricsCapacity[]): MetricsCapacity | undefined {
  return items.find((c) => c.state === 'Active' && toFabricSku(c.sku)) ?? items.find((c) => c.state === 'Active') ?? items[0];
}

const canOfferFuam = (failure: BaselineFailure, source: BaselineSourceId): boolean =>
  source === 'capacity-metrics' && (failure.code === 'unavailable' || failure.code === 'no-data');

function FailureNotice({
  failure,
  onSwitchToFuam,
  onRetry,
}: {
  failure: BaselineFailure;
  onSwitchToFuam?: () => void;
  onRetry?: () => void;
}) {
  const soft = failure.code === 'no-data';
  return (
    <div
      role="alert"
      className={`flex flex-col gap-200 rounded-lg border p-300 ${soft ? 'border-warning/40 bg-warning/10' : 'border-destructive/40 bg-destructive/10'}`}
    >
      <p className="flex items-start gap-200 text-300 leading-300 font-medium text-foreground">
        <TriangleAlert
          aria-hidden="true"
          className={`icon-size-200 mt-100 shrink-0 ${soft ? 'text-warning' : 'text-destructive'}`}
        />
        {failure.message}
      </p>
      {failure.remedy ? <p className="text-200 leading-300 text-foreground">{failure.remedy}</p> : null}
      {onSwitchToFuam || onRetry ? (
        <div className="flex flex-wrap gap-200">
          {onSwitchToFuam ? (
            <Button size="sm" onClick={onSwitchToFuam}>
              Read from FUAM instead
            </Button>
          ) : null}
          {onRetry ? (
            <Button size="sm" onClick={onRetry}>
              Try again
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function Preview({
  baseline,
  mode,
  onModeChange,
  onUse,
}: {
  baseline: CapacityBaseline;
  mode: BaselineMode;
  onModeChange: (mode: BaselineMode) => void;
  onUse: () => void;
}) {
  const planned = toPlannerBaseline(baseline, mode);
  const headingId = useId();
  const peakHour = planned.hourlyPct.indexOf(planned.peakPct);
  const offset = baseline.utcOffsetHours;
  const lastDay = Date.parse(baseline.window.to) - 1;

  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-300 rounded-xl border border-border p-300">
      <div className="flex flex-col gap-100">
        <h3 id={headingId} className="font-heading text-300 leading-300 font-semibold">
          {baseline.capacityName ?? 'Capacity'} as a share of {baseline.currentSku}
        </h3>
        <p className="text-200 leading-200 text-muted-foreground">
          {formatLocalDay(Date.parse(baseline.window.from), offset)} to {formatLocalDay(lastDay, offset)} · {baseline.window.days} days ·
          hours in {formatOffset(offset)}
        </p>
      </div>

      <div>
        <HourlyChart avg={baseline.hourlyAvgPct} p95={baseline.hourlyP95Pct} sku={baseline.currentSku} days={baseline.window.days} />
        <ChartLegend days={baseline.window.days} sku={baseline.currentSku} />
      </div>

      <QualityChips quality={baseline.quality} sku={baseline.currentSku} offsetHours={offset} span={baseline.window} />

      <div className="flex flex-col gap-100">
        <Segmented legend="Which day should the plan use?" value={mode} onChange={onModeChange} options={MODE_OPTIONS} info={explainLoadMode(mode)} />
        <p className="text-200 leading-200 text-muted-foreground">{MODE_HINT[mode]}</p>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-300">
        <p className="text-200 leading-300 text-foreground">
          The plan will use an average of <span className="tabular font-medium">{formatPct(planned.avgPct, 1)}</span> and a peak of{' '}
          <span className="tabular font-medium">{formatPct(planned.peakPct, 1)}</span> at {formatHour(peakHour)}.{' '}
          <InfoTip tip={explainPlannedLoad({ mode, avgPct: planned.avgPct, peakPct: planned.peakPct, peakHour, sku: baseline.currentSku })} />
        </p>
        <Button variant="primary" onClick={onUse}>
          Use this load
        </Button>
      </div>
    </section>
  );
}

function ImportBody({ onClose, currentSku, preferredCapacityId, onApply, executor }: Omit<BaselineImportProps, 'open'>) {
  const [source, setSource] = useState<BaselineSourceId>(DEFAULT_SOURCE);
  const [lists, setLists] = useState<Partial<Record<BaselineSourceId, ListState>>>({});
  const [listAttempt, setListAttempt] = useState(0);
  const [pickedId, setPickedId] = useState<string | null>(null);
  const [days, setDays] = useState<WindowDays>('14');
  const [offset, setOffset] = useState(browserOffsetHours);
  const [pickedSku, setPickedSku] = useState<string | null>(null);
  const [fabricSkus, setFabricSkus] = useState<ReadonlyMap<string, string>>(new Map());
  const [mode, setMode] = useState<BaselineMode>('busy');
  const [read, setRead] = useState<ReadState>({ status: 'idle' });

  const readController = useRef<AbortController | null>(null);
  const executorRef = useRef(executor);
  const previewRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    executorRef.current = executor;
  }, [executor]);

  const executorFor = (which: BaselineSourceId): DaxExecutor => (executorRef.current ?? connectorExecutor)(which);

  // The capacities of the chosen model. They live in Import tables, so they load even when its live data cannot.
  useEffect(() => {
    const controller = new AbortController();
    const run = (executorRef.current ?? connectorExecutor)(source);
    void listMetricsCapacities(run, source, controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      setLists((current) => ({
        ...current,
        [source]: result.ok ? { status: 'ready', items: result.capacities } : { status: 'failed', failure: result },
      }));
    });
    return () => controller.abort();
  }, [source, listAttempt]);

  // What size Fabric says each capacity is. A monitoring model keeps the size as of its last refresh, so this is preferred.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const client = await getRayfinClient();
        const answer = await client.functions.listCapacities.invoke();
        if (cancelled || !answer.ok) return;
        setFabricSkus(new Map(answer.capacities.map((capacity) => [capacity.id.toLowerCase(), capacity.sku])));
      } catch {
        // The size is a convenience: without it the plan's current size is offered.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(
    () => () => {
      readController.current?.abort();
      readController.current = null;
    },
    []
  );

  const list = lists[source];
  const items = list?.status === 'ready' ? list.items : [];
  // The capacity the admin is planning for comes first; without one, the first active capacity.
  const preferred = preferredCapacityId ? items.find((c) => c.id.toLowerCase() === preferredCapacityId.toLowerCase()) : undefined;
  const capacityId = pickedId !== null && items.some((c) => c.id === pickedId) ? pickedId : (preferred ?? defaultCapacity(items))?.id ?? '';
  const capacity = items.find((c) => c.id === capacityId);
  const fabricSku = toFabricSku(fabricSkus.get(capacityId.toLowerCase()) ?? '');
  const sku = pickedSku ?? fabricSku?.name ?? toFabricSku(currentSku)?.name ?? 'F64';
  const modelSku = capacity ? toFabricSku(capacity.sku) : null;
  const signature = `${source}|${capacityId}|${days}|${offset}|${sku}`;
  const shown = read.status !== 'idle' && read.signature === signature ? read : null;
  const reading = shown?.status === 'reading';

  const retryList = () => {
    setLists((current) => ({ ...current, [source]: undefined }));
    setListAttempt((attempt) => attempt + 1);
  };

  const startRead = async () => {
    readController.current?.abort();
    const controller = new AbortController();
    readController.current = controller;
    const mine = signature;
    setRead({ status: 'reading', signature: mine, done: 0, total: Number(days) });

    const result = await fetchCapacityBaseline(
      {
        source,
        capacityId,
        capacityName: capacity?.name,
        days: Number(days),
        utcOffsetHours: offset,
        currentSku: sku,
        signal: controller.signal,
        onProgress: (done, total) => {
          if (readController.current === controller) setRead({ status: 'reading', signature: mine, done, total });
        },
      },
      executorFor(source)
    );

    if (readController.current !== controller) return;
    readController.current = null;
    if (controller.signal.aborted) setRead({ status: 'cancelled', signature: mine });
    else setRead(result.ok ? { status: 'ready', signature: mine, baseline: result.baseline } : { status: 'failed', signature: mine, failure: result });
  };

  useEffect(() => {
    if (shown?.status === 'ready') previewRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [shown?.status]);

  const use = () => {
    if (shown?.status !== 'ready') return;
    onApply(toPlannerBaseline(shown.baseline, mode), {
      source,
      capacityName: shown.baseline.capacityName,
      quality: shown.baseline.quality,
      windowDays: shown.baseline.window.days,
    });
    onClose();
  };

  const skuHint = (() => {
    const parts: string[] = [];
    if (fabricSku) parts.push(`Fabric reports this capacity as ${fabricSku.name}.`);
    if (capacity && capacity.sku !== '' && modelSku?.name !== sku) {
      const model = modelLabel(source);
      parts.push(`${model.charAt(0).toUpperCase()}${model.slice(1)} lists it as ${capacity.sku}, which can be out of date.`);
    }
    if (parts.length === 0) parts.push('Readings are converted to a share of this size.');
    return parts.join(' ');
  })();

  const status =
    shown?.status === 'reading'
      ? `Reading day ${Math.min(shown.done + 1, shown.total)} of ${shown.total}…`
      : shown?.status === 'cancelled'
        ? 'Read cancelled.'
        : shown?.status === 'ready'
          ? `Read ${shown.baseline.window.days} days: average ${formatPct(shown.baseline.summary.avgPct, 1)}, busy-day peak ${formatPct(shown.baseline.summary.peakPct, 1)}.`
          : '';

  const form = (
    <div className="flex flex-col gap-400">
      <fieldset disabled={reading} className="m-0 flex min-w-0 flex-col gap-400 border-0 p-0">
        <legend className="sr-only">What to read</legend>

        <div className="flex flex-col gap-100">
          <Segmented legend="Read the load from" value={source} onChange={setSource} options={SOURCE_OPTIONS} />
          <p className="text-200 leading-200 text-muted-foreground">{SOURCE_HINT[source]}</p>
          {source === 'capacity-metrics' ? <UnsupportedSourceNotice onUseFuam={() => setSource('fuam')} /> : null}
        </div>

        {list?.status === 'failed' ? (
          <FailureNotice
            failure={list.failure}
            onSwitchToFuam={canOfferFuam(list.failure, source) ? () => setSource('fuam') : undefined}
            onRetry={retryList}
          />
        ) : (
          <SelectField
            label="Capacity"
            value={capacityId}
            disabled={list === undefined || items.length === 0}
            onChange={setPickedId}
            options={
              list === undefined
                ? [{ value: '', label: 'Loading capacities…' }]
                : items.length === 0
                  ? [{ value: '', label: 'No capacities found' }]
                  : items.map((c) => ({ value: c.id, label: `${c.name} · ${c.region || 'unknown region'} · ${c.state || 'unknown state'}` }))
            }
          />
        )}

        <div className="grid gap-300 sm:grid-cols-3">
          <Segmented legend="Days to read" value={days} onChange={setDays} options={WINDOW_OPTIONS} className="sm:col-span-3" info={explainDaysToRead(Number(days), source)} />
          <NumberField
            label="Time zone"
            hint={`Hours from UTC (${formatOffset(offset)}). Hours of the day follow it.`}
            unit="h"
            min={-12}
            max={14}
            value={offset}
            onChange={setOffset}
            info={explainTimeZone(offset)}
          />
          <SelectField
            label="Capacity size"
            hint={skuHint}
            value={sku}
            onChange={setPickedSku}
            options={SKUS.map((s) => ({ value: s.name, label: `${skuLabel(s)} · ${s.cus} CU` }))}
            info={explainSku(SKUS.find((s) => s.name === sku) ?? SKUS[5], pickedSku !== null ? 'picked' : fabricSku ? 'fabric' : 'plan')}
            className="sm:col-span-2"
          />
        </div>
      </fieldset>

      <div className="flex flex-wrap items-center gap-300">
        {reading ? (
          <Button onClick={() => readController.current?.abort()}>Cancel</Button>
        ) : (
          <Button variant="primary" onClick={() => void startRead()} disabled={capacityId === ''}>
            Read load
          </Button>
        )}
        {shown?.status === 'reading' ? (
          <>
            <LoaderCircle aria-hidden="true" className="icon-size-200 animate-spin text-muted-foreground" />
            <progress
              aria-label="Days read"
              value={shown.done}
              max={Math.max(shown.total, 1)}
              className="h-200 w-full max-w-xs flex-1 accent-primary"
            />
          </>
        ) : null}
        <p role="status" className="min-w-0 text-200 leading-300 text-muted-foreground">
          {status}
        </p>
        {shown?.status === 'ready' ? (
          <InfoTip
            tip={explainReadSummary({ days: shown.baseline.window.days, avgPct: shown.baseline.summary.avgPct, peakPct: shown.baseline.summary.peakPct })}
          />
        ) : null}
      </div>

      {shown?.status === 'failed' ? (
        <FailureNotice
          failure={shown.failure}
          onSwitchToFuam={canOfferFuam(shown.failure, source) ? () => setSource('fuam') : undefined}
        />
      ) : null}

      <div ref={previewRef} className="scroll-mb-400">
        {shown?.status === 'ready' ? (
          <Preview baseline={shown.baseline} mode={mode} onModeChange={setMode} onUse={use} />
        ) : null}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-300 border-t border-border pt-300">
        <p className="min-w-0 flex-1 text-200 leading-200 text-muted-foreground">
          Prefer your own numbers? Close this window and paste 24 hourly values under Hourly utilization.
        </p>
        <Button onClick={onClose}>Close</Button>
      </div>
    </div>
  );

  // What the tips inside say about where the figures come from follows the source chosen here.
  return <DataSourceContext.Provider value={source}>{form}</DataSourceContext.Provider>;
}

/**
 * Reads the existing load of a capacity from FUAM or from the Capacity Metrics app (not supported by Microsoft),
 * shows it next to what the read could and could not cover, and hands the planner an existing-load baseline when
 * the admin agrees.
 */
export function BaselineImport({ open, onClose, currentSku, preferredCapacityId, onApply, executor }: BaselineImportProps) {
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Import existing load from Fabric"
      description="Reads how busy a capacity is from a Fabric monitoring model, with your own access, and uses it as the existing load of this plan."
    >
      <ImportBody onClose={onClose} currentSku={currentSku} preferredCapacityId={preferredCapacityId} onApply={onApply} executor={executor} />
    </Dialog>
  );
}
