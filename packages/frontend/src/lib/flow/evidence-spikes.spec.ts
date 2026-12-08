import { describe, expect, it } from 'vitest';

import type { SpikeReport } from '@/lib/planner/types';

import { evidenceFor, type EvidenceInput } from './evidence';

/** What the load's evidence takes from the baseline the plan was made with: the readings above 500% it leaves out or keeps. */
const input = (over: Partial<EvidenceInput> = {}): EvidenceInput => ({
  baselinePreset: 'custom',
  load: { source: 'fuam', stale: false },
  loadBaseline: null,
  imported: null,
  evidence: 'L2',
  advisorMark: false,
  acceptThin: false,
  models: [],
  agent: { counted: false, cuSeconds: 0, calibration: null },
  handCostTyped: true,
  pilot: null,
  ...over,
});

const spikes = (over: Partial<SpikeReport> = {}): SpikeReport => ({ mode: 'left-out', count: 19, sharePct: 63.5, material: true, addedPct: 14.3, ...over });

describe('evidenceFor: the spikes of the load', () => {
  it('carries what they hold, and that the baseline leaves them out', () => {
    expect(evidenceFor(input({ baselineSpikes: spikes() })).load).toMatchObject({ kind: 'read', spikes: { count: 19, sharePct: 63.5, material: true, kept: false } });
  });

  it('says that the baseline keeps them when it does', () => {
    expect(evidenceFor(input({ baselineSpikes: spikes({ mode: 'kept' }) })).load).toMatchObject({ spikes: { kept: true } });
  });

  it('says nothing for a load with none, so a clean reading’s evidence is what it was', () => {
    expect(evidenceFor(input()).load).not.toHaveProperty('spikes');
    expect(evidenceFor(input({ baselineSpikes: null })).load).not.toHaveProperty('spikes');
  });

  it('is the same for a load set in the import dialog', () => {
    const imported = { source: 'fuam', stale: false, sparse: false, windowDays: 14 } as const;
    expect(evidenceFor(input({ imported, baselineSpikes: spikes() })).load).toMatchObject({ kind: 'read', spikes: { count: 19, kept: false } });
  });

  it('has none for a new capacity or a load typed by hand, which have no readings to hold spikes', () => {
    expect(evidenceFor(input({ baselinePreset: 'none', baselineSpikes: spikes() })).load).toEqual({ kind: 'new' });
    expect(evidenceFor(input({ load: { source: 'manual', stale: false }, baselineSpikes: spikes() })).load).toEqual({ kind: 'manual' });
  });
});
