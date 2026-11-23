import { Explain } from '@/components/Explain';
import { NumberField, SelectField } from '@/components/ui';
import { MAX_TEST_QUERIES } from '@/lib/advisor/contracts';
import {
  clampQueries,
  MIN_TEST_QUERIES,
  MIX_PRESETS,
  mixOf,
  mixText,
  normalizeMix,
  type MixPresetId,
  type ProbeSettings,
} from '@/lib/advisor/probe-settings';
import { explainComplexityMix, explainTestQueryCount } from '@/lib/explain/test-queries';

const PRESET_OPTIONS: { value: MixPresetId; label: string }[] = [...MIX_PRESETS.map((p) => ({ value: p.id as MixPresetId, label: p.label })), { value: 'custom', label: 'Custom' }];

/**
 * How many test queries to run and how heavy they are. The advisor writes the questions to fit; the plan card shows
 * what it wrote and how it spreads over the model.
 */
export function TestQuerySettings({ settings, onChange, disabled = false }: { settings: ProbeSettings; onChange: (next: ProbeSettings) => void; disabled?: boolean }) {
  const mix = mixOf(settings);
  const custom = settings.custom;
  const total = custom.simple + custom.medium + custom.complex;
  const normalized = normalizeMix(custom);
  return (
    <div role="group" aria-label="Test query settings" className="flex flex-col gap-200">
      <div className="grid grid-cols-2 gap-300">
        <NumberField
          label="Test queries to run"
          unit="queries"
          integer
          min={MIN_TEST_QUERIES}
          max={MAX_TEST_QUERIES}
          value={settings.queries}
          disabled={disabled}
          onChange={(queries) => onChange({ ...settings, queries: clampQueries(queries) })}
          info={explainTestQueryCount(settings.queries)}
        />
        <SelectField
          label="Complexity"
          value={settings.preset}
          disabled={disabled}
          options={PRESET_OPTIONS}
          onChange={(preset) => onChange({ ...settings, preset })}
          info={explainComplexityMix(mix)}
        />
      </div>
      {settings.preset === 'custom' ? (
        <div className="grid grid-cols-3 gap-300">
          {(['simple', 'medium', 'complex'] as const).map((key) => (
            <NumberField
              key={key}
              label={key[0].toUpperCase() + key.slice(1)}
              unit="%"
              integer
              min={0}
              max={100}
              value={custom[key]}
              disabled={disabled}
              onChange={(value) => onChange({ ...settings, custom: { ...custom, [key]: value } })}
            />
          ))}
        </div>
      ) : null}
      <p data-explains="" className="text-200 leading-300 text-muted-foreground">
        <Explain tip={explainComplexityMix(mix)}>
          {settings.queries} test queries: {mixText(mix)}.
        </Explain>
        {settings.preset === 'custom' && total !== 100 && normalized ? ' The shares are scaled to add up to 100%.' : ''}
        {settings.preset === 'custom' && !normalized ? ' Give at least one class a share: until then the balanced mix applies.' : ''}
      </p>
    </div>
  );
}
