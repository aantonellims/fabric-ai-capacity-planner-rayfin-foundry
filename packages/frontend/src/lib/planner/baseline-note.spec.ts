import { describe, expect, it } from 'vitest';

import { MATERIAL_SPIKE_SHARE_PCT } from './constants';
import { describeBaselineSpikes, describeBaselineSpikesShort } from './baseline-note';
import type { SpikeReport } from './types';

/**
 * What the forecast, the charts and the copied summary say about the baseline they were made with, when the days it was
 * read from hold readings above 500% of the capacity (what a paused capacity is billed for the consumption it still held,
 * booked at one timepoint).
 */
const report = (over: Partial<SpikeReport> = {}): SpikeReport => ({ mode: 'left-out', count: 19, sharePct: 70.2, material: true, addedPct: 14.3, ...over });

describe('what the forecast says of the baseline', () => {
  it('says that a baseline that leaves out most of the consumption is understated, and where to keep it', () => {
    const text = describeBaselineSpikes(report());
    expect(text).toContain('19 pause or resume spikes');
    expect(text).toContain('hold 70.2% of the consumption of the days the existing load was read from');
    expect(text).toContain('leaves out 19 pause or resume spikes');
    expect(text).toContain('understated');
    expect(text).toContain('When the load is read in step 2, a baseline that keeps that consumption is offered');
  });

  it('gives a small share as it is, without calling the load understated', () => {
    const text = describeBaselineSpikes(report({ count: 2, sharePct: 4.25, material: false }));
    expect(text).toContain('2 pause or resume spikes');
    expect(text).toContain('hold 4.3% of the consumption');
    expect(text).not.toContain('understated');
    expect(text).not.toContain('is offered');
  });

  it('says that the baseline keeps their consumption, and how', () => {
    const text = describeBaselineSpikes(report({ mode: 'kept' }));
    expect(text).toContain('keeps the consumption of 19 pause or resume spikes');
    expect(text).toContain('70.2% of the consumption of the days the existing load was read from');
    expect(text).toContain('spread over the 24 hours of the day each was read in');
    expect(text).not.toContain('understated');
  });

  it('speaks of one spike in the singular', () => {
    expect(describeBaselineSpikes(report({ count: 1, sharePct: 30 }))).toContain('1 pause or resume spike that holds 30.0%');
    expect(describeBaselineSpikes(report({ count: 1, sharePct: 30, mode: 'kept' }))).toContain('the consumption of 1 pause or resume spike (30.0%');
  });

  it('has a short form for a line of its own: the baseline used and what the spikes hold', () => {
    expect(describeBaselineSpikesShort(report())).toBe('Existing load: spikes left out (19 hold 70.2% of the consumption)');
    expect(describeBaselineSpikesShort(report({ mode: 'kept' }))).toBe('Existing load: spikes kept (19 hold 70.2% of the consumption)');
    expect(describeBaselineSpikesShort(report({ count: 1, sharePct: 4.25, material: false }))).toBe('Existing load: spikes left out (1 holds 4.3% of the consumption)');
  });

  it('agrees with the line at which the app calls the share material', () => {
    expect(describeBaselineSpikes(report({ sharePct: MATERIAL_SPIKE_SHARE_PCT, material: true }))).toContain('understated');
    expect(describeBaselineSpikes(report({ sharePct: MATERIAL_SPIKE_SHARE_PCT - 0.1, material: false }))).not.toContain('understated');
  });
});
