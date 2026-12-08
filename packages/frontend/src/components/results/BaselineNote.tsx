import { InfoTip } from '@/components/Explain';
import { explainSpikeChoice } from '@/lib/explain/capacity';
import { describeBaselineSpikes, describeBaselineSpikesShort } from '@/lib/planner/baseline-note';
import type { SpikeReport } from '@/lib/planner/types';

/**
 * The sentence that says which baseline the existing load is, when the days it was read from hold readings above 500% of
 * the capacity, with the tip that gives the method and its assumption. Inline, so a card, a list item or a chart note
 * can hold it. `short` is the line a chart carries.
 */
export function BaselineNote({ spikes, sku, short = false }: { spikes: SpikeReport; sku: string; short?: boolean }) {
  return (
    <>
      {short ? `${describeBaselineSpikesShort(spikes)}.` : describeBaselineSpikes(spikes)} <InfoTip tip={explainSpikeChoice({ spikes, sku })} label="the baseline for the spikes" />
    </>
  );
}
