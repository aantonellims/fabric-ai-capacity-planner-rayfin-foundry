import { Download } from 'lucide-react';
import { useState } from 'react';

import { InfoTip } from '@/components/Explain';
import type { BaselineImportInfo } from '@/components/inputs/BaselineImport';
import { Button, Collapsible, NumberField, SelectField, Segmented } from '@/components/ui';
import { SOURCE_LABELS, baselineCaveat } from '@/lib/advisor/baseline';
import { explainByHandHourly, explainByHandLoad, explainByHandShape, explainSku } from '@/lib/explain/capacity';
import { averagePct, parseHourlyValues, presetHourly } from '@/lib/planner/baseline';
import { SKUS, skuLabel } from '@/lib/planner/constants';
import type { Baseline, BaselinePreset } from '@/lib/planner/types';

const PRESET_OPTIONS: { value: BaselinePreset; label: string }[] = [
  { value: 'business', label: 'Business hours' },
  { value: 'night', label: 'Night batch' },
  { value: 'flat', label: 'Always on' },
  { value: 'none', label: 'New capacity' },
];

const PRESET_HINT: Record<BaselinePreset, string> = {
  business: 'Existing load peaks around midday.',
  night: 'Existing load peaks overnight, for example scheduled refreshes.',
  flat: 'Existing load is the same all day.',
  none: 'Nothing else runs here. Use this to size a dedicated capacity for AI.',
  custom: 'Hourly values entered by hand or imported from Fabric.',
};

/** The load the admin last imported from Fabric, as the plan received it. */
export interface ImportedLoad {
  hourlyPct: number[];
  info: BaselineImportInfo;
}

export function CapacitySection({
  baseline,
  onChange,
  onImport,
  imported,
}: {
  baseline: Baseline;
  onChange: (baseline: Baseline) => void;
  /** Opens the import dialog, which the page owns so the first-run guide can open it too. */
  onImport: () => void;
  imported: ImportedLoad | null;
}) {
  const [pasted, setPasted] = useState('');
  const [pasteError, setPasteError] = useState<string | null>(null);

  // What was said of the hours of the reading (their share of background use, and what its spikes hold) described the hours it
  // made: once the hours are changed by hand, it no longer does.
  const edited = (next: Baseline): Baseline => ({ ...next, spikes: undefined, backgroundSharePct: undefined });

  const withPreset = (preset: BaselinePreset) =>
    onChange(
      edited({
        ...baseline,
        preset,
        hourlyPct: presetHourly(preset, baseline.avgPct, baseline.peakPct),
      })
    );

  const withShape = (avgPct: number, peakPct: number) =>
    onChange(
      edited({
        ...baseline,
        avgPct,
        peakPct,
        hourlyPct: presetHourly(baseline.preset, avgPct, peakPct),
      })
    );

  const setHour = (hour: number, value: number) => {
    const hourlyPct = baseline.hourlyPct.map((v, i) => (i === hour ? value : v));
    onChange(
      edited({
        ...baseline,
        preset: 'custom',
        hourlyPct,
        avgPct: Math.round(averagePct(hourlyPct) * 10) / 10,
        peakPct: Math.max(...hourlyPct),
      })
    );
  };

  const applyPasted = () => {
    const result = parseHourlyValues(pasted);
    if (!result.ok) {
      setPasteError(result.error);
      return;
    }
    setPasteError(null);
    setPasted('');
    onChange(
      edited({
        ...baseline,
        preset: 'custom',
        hourlyPct: result.values,
        avgPct: Math.round(averagePct(result.values) * 10) / 10,
        peakPct: Math.max(...result.values),
      })
    );
  };

  const options =
    baseline.preset === 'custom'
      ? [...PRESET_OPTIONS, { value: 'custom' as const, label: 'Custom' }]
      : PRESET_OPTIONS;
  const dedicated = baseline.preset === 'none';
  const shaped = baseline.preset === 'business' || baseline.preset === 'night';
  // The note goes as soon as the hourly values are edited or replaced: it then no longer describes them.
  const importNote = imported && imported.hourlyPct === baseline.hourlyPct ? imported.info : null;
  const importCaveat = importNote ? baselineCaveat(importNote.quality, baseline.currentSku, baseline.spikes) : null;

  return (
    <div className="flex flex-col gap-400">
      <SelectField
        label={dedicated ? 'Capacity to start from' : 'Current capacity'}
        value={baseline.currentSku}
        onChange={(currentSku) => onChange({ ...baseline, currentSku })}
        options={SKUS.map((s) => ({ value: s.name, label: `${skuLabel(s)} · ${s.cus} CU` }))}
        info={explainSku(SKUS.find((s) => s.name === baseline.currentSku) ?? SKUS[5], 'picked')}
      />

      <div className="flex flex-col gap-100">
        <Segmented
          legend="Existing load"
          value={baseline.preset}
          onChange={withPreset}
          options={options}
          info={explainByHandShape(baseline.preset)}
        />
        <p className="text-200 leading-200 text-muted-foreground">{PRESET_HINT[baseline.preset]}</p>
      </div>

      <div className="flex flex-col gap-200">
        <div>
          <Button size="sm" onClick={onImport}>
            <Download aria-hidden="true" className="icon-size-200" />
            Import from Fabric…
          </Button>
        </div>
        <p aria-live="polite" className="text-200 leading-200 text-muted-foreground empty:hidden">
          {importNote
            ? `Imported from ${SOURCE_LABELS[importNote.source]}${importNote.capacityName ? `, ${importNote.capacityName}` : ''}. `
            : null}
          {importCaveat ? <span className="text-warning">{importCaveat}</span> : null}
        </p>
      </div>

      {baseline.preset === 'flat' || shaped ? (
        <div className="grid grid-cols-2 gap-300">
          <NumberField
            label="Average utilization"
            unit="%"
            min={0}
            max={1000}
            value={baseline.avgPct}
            onChange={(avg) => withShape(avg, Math.max(baseline.peakPct, avg))}
            info={explainByHandLoad('avg')}
          />
          {shaped ? (
            <NumberField
              label="Peak utilization"
              unit="%"
              min={0}
              max={1000}
              value={baseline.peakPct}
              onChange={(peak) => withShape(Math.min(baseline.avgPct, peak), peak)}
              info={explainByHandLoad('peak')}
            />
          ) : null}
        </div>
      ) : null}

      {dedicated ? null : (
        <Collapsible
          title="Hourly utilization"
          summary={`avg ${baseline.avgPct.toFixed(0)}% · peak ${Math.max(...baseline.hourlyPct).toFixed(0)}%`}
        >
          <div data-explains="" className="flex flex-col gap-300">
            <div className="flex items-start gap-100">
              <p className="min-w-0 flex-1 text-200 leading-200 text-muted-foreground">
                Use the hourly P95 from the Capacity Metrics app for a cautious plan, or the
                hourly average for an expected one.
              </p>
              <InfoTip tip={explainByHandHourly()} />
            </div>
            <div className="grid grid-cols-4 gap-200 sm:grid-cols-6">
              {baseline.hourlyPct.map((value, hour) => (
                <HourCell key={hour} hour={hour} value={value} onChange={setHour} />
              ))}
            </div>
            <div className="flex flex-col gap-200">
              <label
                htmlFor="paste-hourly"
                className="text-200 leading-200 font-medium text-foreground"
              >
                Paste 24 values from a spreadsheet
              </label>
              <textarea
                id="paste-hourly"
                value={pasted}
                onChange={(event) => setPasted(event.target.value)}
                rows={2}
                placeholder="35, 33, 31 … (hours 0 to 23) or hour/value pairs"
                aria-invalid={pasteError !== null}
                className="w-full rounded-lg border border-input bg-card p-300 text-200 text-foreground placeholder:text-muted-foreground aria-invalid:border-destructive"
              />
              {pasteError ? (
                <p role="alert" className="text-200 leading-200 text-destructive">
                  {pasteError}
                </p>
              ) : null}
              <div>
                <Button size="sm" onClick={applyPasted} disabled={pasted.trim() === ''}>
                  Apply values
                </Button>
              </div>
            </div>
          </div>
        </Collapsible>
      )}
    </div>
  );
}

function HourCell({
  hour,
  value,
  onChange,
}: {
  hour: number;
  value: number;
  onChange: (hour: number, value: number) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const label = `${String(hour).padStart(2, '0')}:00`;
  return (
    <label className="flex flex-col gap-100 text-200 leading-200 text-muted-foreground">
      {label}
      <input
        type="text"
        inputMode="decimal"
        aria-label={`Utilization at ${label}, percent`}
        className="tabular h-8 w-full rounded-md border border-input bg-card px-200 text-200 text-foreground"
        value={draft ?? String(value)}
        onChange={(event) => {
          setDraft(event.target.value);
          const parsed = Number(event.target.value.replace(',', '.'));
          if (event.target.value.trim() !== '' && Number.isFinite(parsed)) {
            onChange(hour, Math.min(Math.max(parsed, 0), 1000));
          }
        }}
        onBlur={() => setDraft(null)}
      />
    </label>
  );
}
