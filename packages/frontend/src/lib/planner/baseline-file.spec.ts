import { describe, expect, it } from 'vitest';

import { buildPlan } from './plan';
import { buildSimulationRequest, defaultScenario, parseScenario, serializeScenario } from './scenario';
import { simulateAll } from './simulate';
import type { ParametricProfile, Scenario, SpikeReport } from './types';

/**
 * What a reading of the capacity leaves with the baseline, and a saved scenario must keep: the share of each hour that is
 * background use (it decides when the capacity throttles), and, for a load that holds readings above 500% of the capacity,
 * which baseline it is and what those readings hold. A file that loses them is another forecast than the one that was saved.
 */
const SPIKES: SpikeReport = { mode: 'kept', count: 19, sharePct: 63.5, material: true, addedPct: 12.34 };
const BACKGROUND = Array.from({ length: 24 }, (_, hour) => 20 + hour);
/** A cost a pilot might give: the planner starts with none, and a forecast with no AI load would not show what a file loses. */
const PILOT: ParametricProfile = { kind: 'parametric', id: 'starter', name: 'Pilot', queriesPerQuestion: 3, daxCuMedian: 2, daxCuP95: 30, agentCuSeconds: 3_550 };

const withBaseline = (extra: Record<string, unknown>): Scenario => {
  const base = defaultScenario();
  return { ...base, baseline: { ...base.baseline, ...extra }, policy: { ...base.policy, runs: 40 } };
};

function reload(scenario: Scenario | string): Scenario {
  const result = parseScenario(typeof scenario === 'string' ? scenario : serializeScenario(scenario));
  if (!result.ok) throw new Error(result.error);
  return result.scenario;
}

describe('a saved scenario keeps the facts of its load', () => {
  it('the share of each hour that is background use', () => {
    expect(reload(withBaseline({ backgroundSharePct: BACKGROUND })).baseline.backgroundSharePct).toEqual(BACKGROUND);
    expect(reload(defaultScenario()).baseline).not.toHaveProperty('backgroundSharePct');
  });

  it('which baseline it is, and the readings above 500% that it holds or leaves out', () => {
    expect(reload(withBaseline({ spikes: SPIKES })).baseline.spikes).toEqual(SPIKES);
    expect(reload(withBaseline({ spikes: { ...SPIKES, mode: 'left-out', material: false, sharePct: 4.5 } })).baseline.spikes).toEqual({ ...SPIKES, mode: 'left-out', material: false, sharePct: 4.5 });
    expect(reload(defaultScenario()).baseline).not.toHaveProperty('spikes');
  });

  it('so that the same file is the same forecast after a load: a plan, with its shares of background use, is not changed by saving it', () => {
    const scenario = { ...withBaseline({ hourlyPct: Array<number>(24).fill(30), backgroundSharePct: Array<number>(24).fill(95), spikes: SPIKES, preset: 'custom' }), profiles: [PILOT] };
    const plan = (s: Scenario) => buildPlan(s, simulateAll(buildSimulationRequest(s)));
    const before = plan(scenario);
    const after = plan(reload(scenario));
    expect(after.metrics).toEqual(before.metrics);
    expect(after.recommended?.sku).toBe(before.recommended?.sku);
  });

  it('and is not misled by a file that makes them up: shares outside 0 to 100 are held to it, anything that is not 24 numbers is dropped', () => {
    expect(reload(withBaseline({ backgroundSharePct: BACKGROUND.map((value, hour) => (hour === 0 ? -5 : hour === 1 ? 400 : value)) })).baseline.backgroundSharePct?.slice(0, 3)).toEqual([0, 100, 22]);
    expect(reload(withBaseline({ backgroundSharePct: BACKGROUND.slice(1) })).baseline).not.toHaveProperty('backgroundSharePct');
    expect(reload(withBaseline({ backgroundSharePct: 'high' })).baseline).not.toHaveProperty('backgroundSharePct');
    expect(reload(withBaseline({ backgroundSharePct: BACKGROUND.map((value, hour) => (hour === 5 ? 'x' : value)) })).baseline.backgroundSharePct?.[5]).toBe(0);
  });

  it('and a note on spikes that cannot be one is dropped, one that can is held to what it may say', () => {
    for (const bad of [null, 'kept', 3, [], { mode: 'both', count: 3, sharePct: 10, addedPct: 1 }, { mode: 'kept', count: 0, sharePct: 10, addedPct: 1 }, { mode: 'kept', count: -2, sharePct: 10, addedPct: 1 }, { mode: 'kept' }]) {
      expect(reload(withBaseline({ spikes: bad })).baseline).not.toHaveProperty('spikes');
    }
    const held = reload(withBaseline({ spikes: { mode: 'left-out', count: 2.6, sharePct: 400, addedPct: -3, material: 'no' } })).baseline.spikes;
    // Whether it is material is worked out from the share, whatever the file says.
    expect(held).toEqual({ mode: 'left-out', count: 3, sharePct: 100, material: true, addedPct: 0 });
    expect(reload(withBaseline({ spikes: { ...SPIKES, sharePct: 19.9, material: true } })).baseline.spikes?.material).toBe(false);
    // As in the reading, material is judged on the share as it is shown, to a tenth of a point.
    expect(reload(withBaseline({ spikes: { ...SPIKES, sharePct: 19.96, material: false } })).baseline.spikes?.material).toBe(true);
    expect(reload(withBaseline({ spikes: { ...SPIKES, sharePct: 19.94, material: true } })).baseline.spikes?.material).toBe(false);
    // The share is held to a tenth of a point, as it is shown, so that what is shown and what is judged are one figure.
    expect(reload(withBaseline({ spikes: { ...SPIKES, sharePct: 19.9476 } })).baseline.spikes).toMatchObject({ sharePct: 19.9, material: false });
    expect(reload(withBaseline({ spikes: { ...SPIKES, sharePct: 63.46 } })).baseline.spikes?.sharePct).toBe(63.5);
  });

  it('and a file from before they existed loads as it always did', () => {
    const file = JSON.parse(serializeScenario(defaultScenario()));
    delete file.baseline.backgroundSharePct;
    delete file.baseline.spikes;
    expect(reload(JSON.stringify(file)).baseline).toEqual(defaultScenario().baseline);
  });
});
