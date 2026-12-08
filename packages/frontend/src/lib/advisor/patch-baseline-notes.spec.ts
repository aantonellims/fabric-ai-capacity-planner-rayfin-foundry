import { describe, expect, it } from 'vitest';

import { defaultScenario } from '@/lib/planner/scenario';
import type { Baseline, Scenario, SpikeReport } from '@/lib/planner/types';

import type { ScenarioPatch } from './contracts';
import { applyScenarioPatch } from './patch';

/**
 * A load read from a capacity carries notes about the hours it made: the share of each hour that is background use, and
 * what its spikes hold and whether the baseline keeps them. When the hours are changed, those notes no longer describe
 * them, and must not go on saying so in the verdict, the summary and what the Advisor quotes.
 */
const SPIKES: SpikeReport = { mode: 'kept', count: 19, sharePct: 70.2, material: true, addedPct: 14.3 };
const READ: Baseline = {
  currentSku: 'F16',
  preset: 'custom',
  avgPct: 20,
  peakPct: 40,
  hourlyPct: Array.from({ length: 24 }, (_, hour) => (hour >= 8 && hour < 18 ? 40 : 10)),
  backgroundSharePct: Array<number>(24).fill(90),
  spikes: SPIKES,
  growthPct: 0,
};
const withRead = (): Scenario => ({ ...defaultScenario(), baseline: READ });

function apply(partial: Partial<ScenarioPatch>, importedLoad: Baseline | null = null) {
  const result = applyScenarioPatch(withRead(), { title: 'Test change', rationale: 'Because.', evidenceLevel: 'L0', ...partial }, { importedLoad });
  if (!result.ok) throw new Error(`expected ok, got: ${result.reason}`);
  return result.scenario.baseline;
}

describe('a patch of the existing load, and what was said of the load that was read', () => {
  it('keeps the notes when the hours are not touched: the size of the capacity, the growth', () => {
    expect(apply({ baseline: { currentSku: 'F32' } })).toMatchObject({ backgroundSharePct: READ.backgroundSharePct, spikes: SPIKES });
    expect(apply({ baseline: { growthPct: 10 } })).toMatchObject({ backgroundSharePct: READ.backgroundSharePct, spikes: SPIKES });
  });

  it('drops them when the average or the peak is patched: the hours are made again', () => {
    for (const baseline of [{ avgPct: 30 }, { peakPct: 60 }, { avgPct: 30, peakPct: 60 }]) {
      const next = apply({ baseline });
      expect(next.spikes).toBeUndefined();
      expect(next.backgroundSharePct).toBeUndefined();
    }
  });

  it('drops them when the hours are given', () => {
    const next = apply({ baseline: { hourlyPct: Array<number>(24).fill(25) } });
    expect(next.hourlyPct[0]).toBe(25);
    expect(next.spikes).toBeUndefined();
    expect(next.backgroundSharePct).toBeUndefined();
  });

  it('drops them when a shape is patched on a business-hours load, and when a size is patched together with the hours', () => {
    const shaped: Scenario = { ...defaultScenario(), baseline: { ...READ, preset: 'business' } };
    const result = applyScenarioPatch(shaped, { title: 'Test change', rationale: 'Because.', evidenceLevel: 'L0', baseline: { avgPct: 35, peakPct: 70 } }, { importedLoad: null });
    expect(result.ok && result.scenario.baseline.spikes).toBeUndefined();
    const both = apply({ baseline: { currentSku: 'F64', hourlyPct: Array<number>(24).fill(25) } });
    expect(both.spikes).toBeUndefined();
    expect(both.currentSku).toBe('F64');
  });

  it('keeps the notes of the load that was imported when that is the load applied: they are its own', () => {
    const other: Baseline = { ...READ, avgPct: 35, peakPct: 35, hourlyPct: Array<number>(24).fill(35), spikes: { ...SPIKES, mode: 'left-out' }, backgroundSharePct: Array<number>(24).fill(70) };
    const next = apply({ baseline: { useImportedLoad: true } }, other);
    expect(next.spikes).toEqual({ ...SPIKES, mode: 'left-out' });
    expect(next.backgroundSharePct).toEqual(Array<number>(24).fill(70));
  });
});
