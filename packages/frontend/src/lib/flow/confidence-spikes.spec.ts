import { describe, expect, it } from 'vitest';

import { confidenceOf, raiseOptions, scoreConfidence, type AgentEvidence, type DaxEvidence, type LoadEvidence } from './confidence';

/**
 * The load of a capacity that is paused often: the readings above 500% of the capacity hold a share of the days'
 * consumption that the baseline leaves out, so the existing load, which every plan is built on, is understated. The
 * confidence in the load says so, and what keeping the consumption gives back.
 */
const AGENT: AgentEvidence = { kind: 'measured', entry: 'file', questions: 30, precisionPct: 12, ageDays: 0 };
const DAX: DaxEvidence = { kind: 'history', queries: 156, thin: false, burst: false };
type Spikes = { count: number; sharePct: number; material: boolean; kept: boolean };
const read = (spikes?: Spikes): LoadEvidence => ({ kind: 'read', source: 'fuam', stale: false, sparse: false, windowDays: 14, ...(spikes ? { spikes } : {}) });
const run = (load: LoadEvidence) => confidenceOf({ load, agent: AGENT, dax: DAX, source: 'fuam' });
const loadFactor = (c: ReturnType<typeof run>) => c.factors.find((f) => f.key === 'load')!;

const LEFT_OUT: Spikes = { count: 19, sharePct: 63.5, material: true, kept: false };
const FIT = { recommended: true, recommendedHeadroom: 1.5 };

describe('the confidence in a load that has spikes', () => {
  it('is what it was for a reading without any, and for a share that is small', () => {
    const clean = run(read());
    expect(run(read({ count: 2, sharePct: 4.3, material: false, kept: false }))).toEqual({ ...clean, input: expect.anything() });
    expect(loadFactor(run(read({ count: 2, sharePct: 4.3, material: false, kept: false })))).toEqual(loadFactor(clean));
    expect(clean.level).toBe('high');
  });

  it('drops when a material share is left out: the load is fair, not good, with the count and the share in its words', () => {
    const clean = loadFactor(run(read()));
    const left = loadFactor(run(read(LEFT_OUT)));
    expect(clean.state).toBe('good');
    expect(left.state).toBe('fair');
    expect(left.score).toBeLessThan(clean.score);
    expect(left.text).toBe('Read from FUAM over 14 days, but its 19 spikes (readings above 500% of the capacity) hold 63.5% of the days’ consumption, which the baseline leaves out.');
  });

  it('takes the level of the whole forecast down from high to medium, and the evidence with it', () => {
    const clean = run(read());
    const left = run(read(LEFT_OUT));
    expect(clean.level).toBe('high');
    expect(left.level).toBe('medium');
    expect(left.evidence).toBeLessThan(clean.evidence);
  });

  it('drops further the more the baseline leaves out, up to a limit', () => {
    const score = (sharePct: number) => loadFactor(run(read({ count: 5, sharePct, material: true, kept: false }))).score;
    expect(score(20)).toBeGreaterThanOrEqual(score(40));
    expect(score(40)).toBeGreaterThan(score(60));
    expect(score(60)).toBeGreaterThanOrEqual(score(100));
    expect(score(100)).toBe(score(80));
    expect(score(100)).toBeGreaterThanOrEqual(45);
  });

  it('is nearly restored when the baseline keeps their consumption, and says that the spread is an assumption', () => {
    const kept = loadFactor(run(read({ ...LEFT_OUT, kept: true })));
    const left = loadFactor(run(read(LEFT_OUT)));
    expect(kept.state).toBe('good');
    expect(kept.score).toBeGreaterThan(left.score);
    expect(kept.score).toBeLessThan(loadFactor(run(read())).score);
    expect(kept.text).toBe('Read from FUAM over 14 days. The baseline keeps the consumption of its 19 spikes (63.5% of the days’ consumption), spread evenly over the 24 hours of the day each was read in: an assumption.');
    expect(run(read({ ...LEFT_OUT, kept: true })).level).toBe('high');
  });

  it('does not mark down a share that is small, kept or not', () => {
    const small: Spikes = { count: 3, sharePct: 8, material: false, kept: true };
    expect(loadFactor(run(read(small))).score).toBe(loadFactor(run(read())).score);
    expect(loadFactor(run(read(small))).text).toBe('Read from FUAM over 14 days.');
  });

  it('adds to the other things that limit a reading: old data, gaps and spikes are said together', () => {
    const c = confidenceOf({ load: { ...read(LEFT_OUT), stale: true, sparse: true } as LoadEvidence, agent: AGENT, dax: DAX, source: 'fuam' });
    expect(loadFactor(c).text).toContain('the data is old and it has gaps and its 19 spikes');
  });

  it('is said for one spike in the singular', () => {
    expect(loadFactor(run(read({ ...LEFT_OUT, count: 1 }))).text).toContain('its 1 spike (readings above 500% of the capacity) holds 63.5%');
  });

  it('names keeping their consumption as the step that raises it, when it is the first thing to do', () => {
    const c = confidenceOf({ load: read(LEFT_OUT), agent: AGENT, dax: DAX, source: 'fuam' });
    expect(c.next).toBe('Read the load in step 2 and keep the consumption of the spikes the baseline leaves out: they hold 63.5% of the days’ consumption.');
    expect(confidenceOf({ load: read({ ...LEFT_OUT, kept: true }), agent: AGENT, dax: DAX, source: 'fuam' }).next).toBeNull();
  });

  it('puts keeping their consumption among the steps that raise the score, with the points it gives', () => {
    const c = run(read(LEFT_OUT));
    const options = raiseOptions(c, FIT);
    const keep = options.find((option) => option.text.includes('keep the consumption of the spikes'));
    expect(keep).toBeDefined();
    expect(keep!.gain).toBe(scoreConfidence(run(read({ ...LEFT_OUT, kept: true })), FIT).score - scoreConfidence(c, FIT).score);
    expect(keep!.gain).toBeGreaterThanOrEqual(2);
  });

  it('offers nothing of the kind when there is nothing to keep, or it is kept already', () => {
    for (const load of [read(), read({ ...LEFT_OUT, kept: true }), read({ count: 2, sharePct: 4, material: false, kept: false })]) {
      expect(raiseOptions(run(load), FIT).some((option) => option.text.includes('spikes'))).toBe(false);
    }
  });
});
