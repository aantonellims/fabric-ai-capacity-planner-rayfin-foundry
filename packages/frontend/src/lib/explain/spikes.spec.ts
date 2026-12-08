import { describe, expect, it } from 'vitest';

import { MATERIAL_SPIKE_SHARE_PCT } from '@/lib/planner/constants';
import type { SpikeReport } from '@/lib/planner/types';

import { explainHour, explainHourlyAverage, explainHourlyBusyDay, explainSpikeChoice, explainSpikes } from './capacity';
import { KIND_LABEL, type Explanation } from './types';

const complete = (tip: Explanation) => {
  expect(tip.what.trim()).not.toBe('');
  expect(tip.source.trim()).not.toBe('');
  expect(Object.keys(KIND_LABEL)).toContain(tip.kind);
};

const spikes = (over: Partial<SpikeReport> = {}): SpikeReport => ({ mode: 'left-out', count: 19, sharePct: 70.24, material: true, addedPct: 14.3, ...over });
const quality = { newestTimepoint: '2026-11-14T12:00:00.000Z', ageHours: 2, stale: false, coveragePct: 60, outliersExcluded: 19, throttledMinutes: 0, samplingSkuCu: 8, flags: ['outliers'] };
const scope = { from: '2026-11-01T00:00:00.000Z', to: '2026-11-15T00:00:00.000Z', days: 14, offsetHours: 0, picked: true };

describe('the chip that says how many spikes were left out', () => {
  it('says what they are, from Microsoft: what a paused capacity is billed for the consumption it still held, not load that is not there', () => {
    const tip = explainSpikes(quality, scope);
    complete(tip);
    expect(tip.how).toContain('19 readings of more than 500% of the capacity');
    expect(tip.how).toContain('Microsoft bills the consumption a paused capacity still held');
    expect(tip.how).toContain('real consumption, used earlier');
    expect(tip.how).not.toContain('not load');
    expect(tip.how).toContain('step 2 says what share of the days picked');
    expect(tip.how).toContain(`from ${MATERIAL_SPIKE_SHARE_PCT}% of their consumption, offers a baseline that keeps it`);
  });

  it('is counted over all the days read, and says nothing of picking days when there are none to pick', () => {
    expect(explainSpikes(quality, scope).source).toContain('Counted over all 14 days read');
    const fixed = explainSpikes(quality, { ...scope, picked: false });
    expect(fixed.how).toContain('understates the load');
    expect(`${fixed.source}${fixed.how}`).not.toContain('pick');
  });
});

describe('the explanation of the choice of baseline', () => {
  it('works out the share, the line from which it is material, and says what each baseline does', () => {
    const tip = explainSpikeChoice({ spikes: spikes(), sku: 'F8' });
    complete(tip);
    expect(tip.kind).toBe('calculated');
    const how = tip.how ?? '';
    expect(how).toContain('19 spikes');
    expect(how).toContain('70.2%');
    expect(how).toContain(`From ${MATERIAL_SPIKE_SHARE_PCT}%`);
    expect(how).toContain('too low by a quarter or more');
    expect(how).toContain('Leave them out (the default)');
    expect(how).toContain('Keep their consumption');
    expect(how).toContain('spread evenly over the 24 hours of the day it was read in');
    expect(how).toContain('2,880 timepoints');
    expect(how).toContain('as a share of F8');
    expect(how).toContain('An hour the capacity did not run on a day takes the typical load of the days that ran it');
    expect(how).toContain('an hour it never ran in any of these days gets the spread alone');
    expect(how).toContain('about +14.3 points on an average hour');
  });

  it('says that the spread is an assumption, and where the rest comes from', () => {
    const tip = explainSpikeChoice({ spikes: spikes(), sku: 'F8' });
    expect(tip.source).toContain('Microsoft Learn');
    expect(tip.source).toContain('paused');
    expect(tip.note).toContain('assumption');
    expect(tip.note).toContain('24 hours');
    expect(tip.note).toContain('does not say in which hour');
  });

  it('is the same words for one spike in the singular', () => {
    expect(explainSpikeChoice({ spikes: spikes({ count: 1 }), sku: 'F8' }).how).toContain('1 spike ');
  });

  it('follows the baseline in use: kept or left out changes what it says about the load now', () => {
    expect(explainSpikeChoice({ spikes: spikes({ mode: 'kept' }), sku: 'F8' }).how).toContain('The baseline in use keeps their consumption');
    expect(explainSpikeChoice({ spikes: spikes(), sku: 'F8' }).how).toContain('The baseline in use leaves them out');
  });
});

describe('the hourly chart, when the baseline keeps the consumption of the spikes', () => {
  const kept = spikes({ mode: 'kept' });
  const selection = { label: 'Thu 12 Nov', windowDays: 14 };
  const hour = { hour: 14, avgPct: 22.5, busyPct: 31.4, sku: 'F8', days: 10 };

  it('says that the bars hold the spread of the spikes, as an assumption, and no longer that the spikes are left out of the hours or that the bars are measured', () => {
    const tip = explainHourlyAverage(10, 'F8', undefined, kept);
    complete(tip);
    expect(tip.kind).toBe('calculated');
    const how = tip.how ?? '';
    expect(how).toContain('You chose to keep the consumption of the spikes');
    expect(how).toContain('spread evenly over the 24 hours of the day it was read in and added to every hour of that day, about +14.3 points on an average hour');
    expect(how).toContain('an assumption, not a reading');
    expect(how).toContain('An hour the capacity did not run on a day takes the typical load of the days that ran it');
    expect(how).not.toContain('are left out of the hours');
  });

  it('says what an hour with no readings shows when one day is shown as it was: the spread alone, not no use', () => {
    const one = explainHourlyAverage(1, 'F8', selection, kept);
    expect(one.how).toContain('An hour with no readings shows the spread of the spikes alone');
    expect(one.how).not.toContain('shows as no use');
    expect(explainHourlyAverage(1, 'F8', selection).how).toContain('An hour with no readings shows as no use');
  });

  it('says that every day of the busy day has its own spread in it', () => {
    const tip = explainHourlyBusyDay(10, 'F8', undefined, kept);
    expect(tip.kind).toBe('calculated');
    expect(tip.how).toContain('that day’s own spread of the spikes');
    expect(tip.how).toContain('95th percentile');
  });

  it('says it of the hour a pointer rests on, for several days and for one', () => {
    const several = explainHour({ ...hour, spikes: kept });
    expect(several.kind).toBe('calculated');
    expect(several.how).toContain('spread evenly over the 24 hours of each day (about +14.3 points on an average hour)');
    expect(several.how).toContain('Busy day 31.4%: the 95th percentile of this hour across the days, each day with its own spread');
    const single = explainHour({ ...hour, busyPct: null, days: 1, selection, spikes: kept });
    expect(single.how).toContain('with the consumption of that day’s spikes spread evenly over its 24 hours (+14.3 points in each)');
  });

  it('is as it always was for the baseline that leaves them out, or when there is nothing to keep', () => {
    const plain = explainHourlyAverage(10, 'F8');
    expect(plain.kind).toBe('measured');
    expect(plain.how).toContain('are left out of the hours, and counted: see the spikes under the chart');
    expect(plain.how).not.toContain('You chose');
    const none = spikes({ mode: 'kept', count: 0, sharePct: 0, material: false, addedPct: 0 });
    for (const report of [spikes(), none, null, undefined]) {
      expect(explainHourlyAverage(10, 'F8', undefined, report)).toEqual(plain);
      expect(explainHourlyBusyDay(10, 'F8', undefined, report)).toEqual(explainHourlyBusyDay(10, 'F8'));
      expect(explainHour({ ...hour, spikes: report })).toEqual(explainHour(hour));
    }
    expect(explainHour(hour).kind).toBe('measured');
  });
});
