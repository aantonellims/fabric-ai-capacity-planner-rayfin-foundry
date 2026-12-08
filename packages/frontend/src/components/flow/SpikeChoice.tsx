import { InfoTip } from '@/components/Explain';
import { Segmented } from '@/components/ui';
import type { DayChoice } from '@/lib/advisor/baseline';
import { explainSpikeChoice } from '@/lib/explain/capacity';
import { formatPrecision } from '@/lib/planner/format';
import type { SpikeMode, SpikeReport } from '@/lib/planner/types';

const OPTIONS: { value: SpikeMode; label: string }[] = [
  { value: 'left-out', label: 'Leave them out (as read)' },
  { value: 'kept', label: 'Keep their consumption' },
];

/**
 * What the readings above 500% of the capacity (what a paused capacity is billed for the consumption it still held,
 * booked at one timepoint) hold of the days picked, and the choice of baseline when it is material: leave them out, as
 * read, or keep their consumption. Left out is the default; the admin decides, and the forecast says which it used.
 */
export function SpikeChoice({
  spikes,
  choice,
  sku,
  onChange,
}: {
  /** What the days picked hold. Null when the reading does not record them. */
  spikes: SpikeReport | null;
  choice: DayChoice;
  sku: string;
  onChange: (choice: DayChoice) => void;
}) {
  if (!spikes || spikes.count === 0) return null;
  const share = formatPrecision(spikes.sharePct);
  const kept = spikes.mode === 'kept';
  // A small share asks nothing of the admin, but a choice that is on stays in view so that it can be taken back.
  const offered = spikes.material || kept;
  const tip = explainSpikeChoice({ spikes, sku });
  const added = spikes.addedPct.toFixed(1);

  return (
    <div role="group" aria-label="Spikes in the days picked" data-explains="" className="flex flex-col gap-200 rounded-lg border border-input bg-muted p-200">
      <p className="text-200 leading-300 text-foreground">
        {kept
          ? `${spikes.count} ${spikes.count === 1 ? 'spike holds' : 'spikes hold'} ${share} of the consumption of the days picked: the baseline keeps it, spread over the 24 hours of the day each was read in.`
          : `${spikes.count} ${spikes.count === 1 ? 'spike left out holds' : 'spikes left out hold'} ${share} of the consumption of the days picked.${spikes.material ? ' The existing load is understated by about that share.' : ''}`}
        {offered ? null : (
          <>
            {' '}
            <InfoTip tip={tip} />
          </>
        )}
      </p>
      {offered ? (
        <>
          <Segmented legend="Baseline for the spikes" value={spikes.mode} onChange={(mode) => onChange({ ...choice, spikes: mode })} options={OPTIONS} info={tip} />
          <p className="text-200 leading-200 text-muted-foreground">
            {kept
              ? `Their consumption adds about ${added} points to an average hour of these days.`
              : `Keeping their consumption would add about ${added} points to an average hour of these days.`}
          </p>
        </>
      ) : null}
    </div>
  );
}
