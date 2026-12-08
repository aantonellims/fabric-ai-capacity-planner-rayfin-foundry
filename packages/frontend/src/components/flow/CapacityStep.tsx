import { LoaderCircle } from 'lucide-react';

import { Explain, InfoTip } from '@/components/Explain';
import { FailureNotice, RetryButton, WaitingFor } from '@/components/flow/FlowCard';
import { FuamRefreshLink } from '@/components/flow/FuamRefreshLink';
import { ChartLegend, HourlyChart, QualityChips } from '@/components/inputs/LoadView';
import { DayPicker } from '@/components/flow/DayPicker';
import { SpikeChoice } from '@/components/flow/SpikeChoice';
import { Button, Segmented, SelectField } from '@/components/ui';
import type { FlowApi } from '@/hooks/use-flow';
import { sourceName, type BaselineSourceId } from '@/lib/advisor/baseline';
import { explainExistingLoad, explainLoadMode, explainPatterns, explainSku } from '@/lib/explain/capacity';
import { MODE_HINT, MODE_OPTIONS } from '@/lib/flow/modes';
import { SKUS, skuLabel } from '@/lib/planner/constants';

type CapacityFlow = Pick<
  FlowApi,
  | 'source'
  | 'selected'
  | 'needsCapacity'
  | 'capacity'
  | 'sku'
  | 'setSku'
  | 'load'
  | 'rereadLoad'
  | 'imported'
  | 'mode'
  | 'setMode'
  | 'dayChoice'
  | 'setDayChoice'
  | 'readDays'
  | 'profile'
  | 'patterns'
>;

/** What a size says about where it comes from. `from` is the data source named in a sentence. */
const skuHint = (origin: 'fabric' | 'metrics' | 'picked', from: string) =>
  origin === 'fabric'
    ? 'The size Fabric reports for this capacity.'
    : origin === 'metrics'
      ? `The size ${from} has on record, which can lag behind a resize.`
      : 'The size you chose.';

/** What step 2 shows, greyed, while FUAM has no readings of the capacity yet: it comes alive when they are there. */
function WaitingForReadings({ source }: { source: BaselineSourceId }) {
  return (
    <fieldset disabled className="m-0 flex min-w-0 flex-col gap-200 border-0 p-0 opacity-50">
      <legend className="sr-only">Available once {sourceName(source)} has readings of this capacity</legend>
      <div aria-hidden="true" className="h-24 rounded-lg border border-dashed border-border bg-muted" />
      <Segmented legend="Plan for" value="busy" onChange={() => undefined} options={MODE_OPTIONS} />
      <p className="text-200 leading-200 text-muted-foreground">Available once {sourceName(source)} has readings of this capacity.</p>
    </fieldset>
  );
}

/**
 * Step 2: how busy the capacity of the chosen models is today. It is read as soon as a model is chosen, so there
 * is nothing to fill in: the admin only checks that it looks right, or says the data is wrong. The size is read
 * too, and only asked for when neither Fabric nor the data source gave one the planner models.
 */
export function CapacityStep({
  flow,
  otherSummary,
  onOpenImport,
}: {
  flow: CapacityFlow;
  /** The load was set another way (the other source, or by hand in the dialog): what it says. Null when the flow's own reading is the source. */
  otherSummary: string | null;
  /** Opens the dialog that reads from the other source or takes hourly values by hand. */
  onOpenImport: () => void;
}) {
  const { selected, needsCapacity, capacity, sku, load, imported, source } = flow;
  const from = sourceName(source);

  if (selected.length === 0) {
    return <WaitingFor>Choose a model first. The capacity it runs on, and how busy that capacity is, are read for you.</WaitingFor>;
  }
  if (needsCapacity) return <WaitingFor>Say which capacity the model runs on, in step 1, to read its load.</WaitingFor>;
  if (!capacity) {
    return (
      <FailureNotice
        failure={{
          code: 'no-data',
          message: `${sourceName(source, true)} does not list the capacity of this model.`,
          remedy: source === 'fuam' ? 'Enter the hourly values by hand, or choose another model.' : 'Read the load from FUAM, or enter the hourly values by hand.',
        }}
        actions={
          <Button size="sm" onClick={onOpenImport}>
            Use another source or enter it by hand…
          </Button>
        }
      />
    );
  }

  // The size is only the admin's to say when nothing gave one, or when they said it already.
  const readSku = sku !== null && sku.source !== 'picked' ? sku : null;
  const readSize = readSku ? SKUS.find((s) => s.name === readSku.name) : undefined;
  const pickedSize = sku ? SKUS.find((s) => s.name === sku.name) : undefined;

  // The days the chart rests on: those chosen when the reading holds the hours of whole days, or else all it read.
  const profile = load.status === 'ready' ? flow.profile : null;
  const chosenDays = profile?.selectable === true && profile.days > 0 ? profile : null;
  const behind = chosenDays?.days ?? (load.status === 'ready' ? load.baseline.window.days : 0);
  const selection = chosenDays && load.status === 'ready' ? { label: chosenDays.label, windowDays: load.baseline.window.days } : undefined;
  // One day as it was has no busy day to plan for: its own hours are the load.
  const single = chosenDays?.days === 1;

  return (
    <>
      <div data-explains="" className="flex items-start gap-100">
        <p className="min-w-0 flex-1 text-200 leading-300 text-muted-foreground">
          The forecast adds the AI on top of this load, hour by hour, and recommends the smallest size that still has room. Pick the days that look like the days people will ask on.
        </p>
        <InfoTip tip={explainExistingLoad(source)} />
      </div>

      <div className="flex flex-wrap items-start justify-between gap-300">
        <p className="min-w-0 text-300 leading-300 font-semibold text-foreground">{capacity.name}</p>
        {readSku && readSize ? (
          <div className="flex flex-col gap-100 sm:items-end sm:text-right">
            <p className="text-200 leading-200 font-medium text-muted-foreground">Capacity size</p>
            <p className="tabular text-300 leading-300 font-semibold text-foreground">
              <Explain tip={explainSku(readSize, readSku.source)}>
                {skuLabel(readSize)} · {readSize.cus} CU
              </Explain>
            </p>
            <p className="max-w-64 text-200 leading-200 text-muted-foreground">{skuHint(readSku.source, from)}</p>
          </div>
        ) : (
          <SelectField
            label="Capacity size"
            hint={sku ? skuHint(sku.source, from) : 'Fabric did not report a size the planner models. Which size is it?'}
            value={sku?.name ?? ''}
            onChange={(name) => {
              if (name !== '') flow.setSku(name);
            }}
            options={[
              ...(sku ? [] : [{ value: '', label: 'Choose a size…' }]),
              ...SKUS.map((s) => ({ value: s.name, label: `${skuLabel(s)} · ${s.cus} CU` })),
            ]}
            info={pickedSize && sku ? explainSku(pickedSize, sku.source) : undefined}
            className="w-full sm:w-56"
          />
        )}
      </div>

      {load.status === 'idle' ? <WaitingFor>Choose the size of {capacity.name} to read its load.</WaitingFor> : null}

      {load.status === 'reading' ? (
        <div role="status" className="flex flex-col gap-100">
          <p className="flex items-center gap-200 text-200 leading-300 text-muted-foreground">
            <LoaderCircle aria-hidden="true" className="icon-size-200 animate-spin" />
            Reading day {Math.min(load.done + 1, load.total)} of {load.total}…
          </p>
          <progress aria-label="Days read" value={load.done} max={Math.max(load.total, 1)} className="h-200 w-full accent-primary" />
        </div>
      ) : null}

      {load.status === 'failed' ? (
        <FailureNotice
          failure={load.failure}
          actions={
            <>
              <RetryButton onClick={flow.rereadLoad} />
              {source === 'fuam' ? <FuamRefreshLink className="self-center text-200" /> : null}
              <Button size="sm" onClick={onOpenImport}>
                {source === 'fuam' ? 'Use another source or enter it by hand…' : 'Read from FUAM or enter it by hand…'}
              </Button>
            </>
          }
        />
      ) : null}

      {source === 'fuam' && load.status === 'failed' && load.failure.code === 'no-data' ? <WaitingForReadings source={source} /> : null}

      {load.status === 'ready' && imported === null ? (
        <>
          <div>
            <HourlyChart
              avg={flow.profile?.avg ?? load.baseline.hourlyAvgPct}
              p95={flow.profile?.p95 ?? load.baseline.hourlyP95Pct}
              sku={load.baseline.currentSku}
              days={behind}
              selection={selection}
              single={single}
              spikes={flow.profile?.spikes}
            />
            <ChartLegend days={behind} sku={load.baseline.currentSku} selection={selection} single={single} spikes={flow.profile?.spikes} />
          </div>

          {flow.patterns ? (
            <div data-explains="" className="flex items-start gap-100">
              <ul aria-label="What the load shows" className="flex min-w-0 flex-1 list-disc flex-col gap-100 pl-500 text-200 leading-300 text-foreground">
                {flow.patterns.sentences.map((sentence) => (
                  <li key={sentence}>{sentence}</li>
                ))}
              </ul>
              <InfoTip tip={explainPatterns({ sku: load.baseline.currentSku, cus: flow.patterns.cus, ceilingPct: flow.patterns.ceilingPct })} />
            </div>
          ) : null}

          <QualityChips
            quality={load.baseline.quality}
            sku={load.baseline.currentSku}
            offsetHours={load.baseline.utcOffsetHours}
            span={load.baseline.window}
            picked={flow.profile?.selectable === true}
          />

          {flow.profile?.selectable ? (
            <DayPicker
              days={flow.readDays}
              choice={flow.dayChoice}
              profile={flow.profile}
              windowDays={load.baseline.window.days}
              sku={load.baseline.currentSku}
              onChange={flow.setDayChoice}
            />
          ) : null}

          {flow.profile?.selectable ? <SpikeChoice spikes={flow.profile.spikes} choice={flow.dayChoice} sku={load.baseline.currentSku} onChange={flow.setDayChoice} /> : null}

          {single ? null : (
            <div data-explains="" className="flex flex-col gap-100">
              <Segmented legend="Plan for" value={flow.mode} onChange={flow.setMode} options={MODE_OPTIONS} info={explainLoadMode(flow.mode)} />
              <p className="text-200 leading-200 text-muted-foreground">{MODE_HINT[flow.mode]}</p>
            </div>
          )}
        </>
      ) : null}

      {otherSummary !== null && (load.status !== 'ready' || imported !== null) ? (
        <p aria-live="polite" className="text-200 leading-300 text-foreground">
          {otherSummary}
        </p>
      ) : null}

      <div className="flex flex-wrap gap-200">
        {load.status === 'ready' ? (
          <Button size="sm" onClick={flow.rereadLoad}>
            {imported !== null ? `Read it from ${from} instead` : 'Read again'}
          </Button>
        ) : null}
        {load.status === 'ready' || load.status === 'idle' ? (
          <Button size="sm" variant="ghost" onClick={onOpenImport}>
            Use another source or enter it by hand…
          </Button>
        ) : null}
      </div>
    </>
  );
}
