import { formatPct } from './format';
import type { SpikeReport } from './types';

const spikesOf = (count: number) => `${count} pause or resume ${count === 1 ? 'spike' : 'spikes'}`;

/**
 * What a plan says of its baseline when the days the existing load was read from hold readings above 500% of the capacity:
 * what a capacity is billed for the consumption it still held when it was paused, booked at one timepoint. Which baseline
 * was used (they are left out of the hours, or their consumption is kept), and what they hold.
 */
export function describeBaselineSpikes(spikes: SpikeReport): string {
  const share = formatPct(spikes.sharePct, 1);
  const days = 'the consumption of the days the existing load was read from';
  if (spikes.mode === 'kept') {
    return `The existing load keeps the consumption of ${spikesOf(spikes.count)} (${share} of ${days}): each one’s consumption is spread over the 24 hours of the day each was read in and added to every hour of it.`;
  }
  const left = `The existing load leaves out ${spikesOf(spikes.count)} that ${spikes.count === 1 ? 'holds' : 'hold'} ${share} of ${days}. They are what a capacity is billed for the consumption it still held when it was paused, booked at one timepoint, so they are not in the hours.`;
  return spikes.material ? `${left} The existing load is understated by about that share of what the capacity consumed. When the load is read in step 2, a baseline that keeps that consumption is offered.` : left;
}

/** The same in a line of its own, for a card or a chart note. */
export function describeBaselineSpikesShort(spikes: SpikeReport): string {
  return `Existing load: spikes ${spikes.mode === 'kept' ? 'kept' : 'left out'} (${spikes.count} ${spikes.count === 1 ? 'holds' : 'hold'} ${formatPct(spikes.sharePct, 1)} of the consumption)`;
}
