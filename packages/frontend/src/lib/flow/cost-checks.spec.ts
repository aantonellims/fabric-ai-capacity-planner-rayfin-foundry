import { describe, expect, it } from 'vitest';

import { starterProfile } from '@/lib/planner/scenario';
import type { EmpiricalProfile } from '@/lib/planner/types';

import type { DaxEvidence, ProbeQuality } from './confidence';
import { crossCheck, crossCheckOfPlan, marginNote } from './cost-checks';

const probes = (precisionPct: number | null): DaxEvidence => ({
  kind: 'probes',
  quality: { queries: 24, executions: 24, precisionPct, coverageScore: null, mixOk: null, questions: { asked: 24 } } satisfies ProbeQuality,
});

describe('what a margin covers, from the evidence behind the cost', () => {
  it('says the margin covers the noise of a measurement when it is at least twice its standard error', () => {
    const note = marginNote(probes(10), 25);
    expect(note?.tone).toBe('ok');
    expect(note?.text).toContain('good to about 10% (one standard error)');
    expect(note?.text).toContain('A margin of 25% covers 2.5 of them');
  });

  it('warns, with the margin that would cover it, when the margin is under twice the standard error', () => {
    const note = marginNote(probes(18), 25);
    expect(note?.tone).toBe('caution');
    expect(note?.text).toContain('covers only 1.4 of them');
    expect(note?.text).toContain('36% would cover the noise');
  });

  it('says so when there is no margin at all', () => {
    const note = marginNote(probes(12.4), 0);
    expect(note?.tone).toBe('caution');
    expect(note?.text).toContain('With no margin that noise is not covered; 25% would cover it');
  });

  it('keeps one decimal for a precision under 10%', () => {
    expect(marginNote(probes(8.46), 25)?.text).toContain('about 8.5%');
  });

  it('says nothing when the measurement could not tell how steady its average is', () => {
    expect(marginNote(probes(null), 25)).toBeNull();
    expect(marginNote({ kind: 'probes' }, 25)).toBeNull();
  });

  it('says a margin does not reach what the history cannot know, whatever its size', () => {
    for (const dax of [{ kind: 'history', queries: 400, thin: false, burst: false }, { kind: 'models', measured: 2, total: 2, thin: false, burst: false }] as DaxEvidence[]) {
      for (const margin of [0, 25, 100]) {
        const note = marginNote(dax, margin);
        expect(note?.tone).toBe('caution');
        expect(note?.text).toContain('every kind of traffic');
        expect(note?.text).toContain('A margin does not cover that; measuring your own questions narrows it');
      }
    }
  });

  it('has nothing to say about a pilot, a typed cost or no cost', () => {
    expect(marginNote({ kind: 'pilot', questions: 40 }, 25)).toBeNull();
    expect(marginNote({ kind: 'own' }, 25)).toBeNull();
    expect(marginNote({ kind: 'none' }, 25)).toBeNull();
  });
});

describe('the history against the admin’s own questions', () => {
  const both = (over: Partial<Parameters<typeof crossCheck>[0]> = {}) => crossCheck({ historyMean: 1.04, historyQueries: 400, ownMean: 0.256, ownQueries: 24, ...over });

  it('says the two measurements agree when neither is more than 1.5 times the other', () => {
    const note = both({ ownMean: 1.2 });
    expect(note?.tone).toBe('ok');
    expect(note?.text).toBe('Your questions cost 1.2 CU-seconds a query on average and the model’s history 1.0: the two measurements agree within 1.5 times.');
    expect(both({ ownMean: 0.8 })?.tone).toBe('ok');
  });

  it('says how many times lower the admin’s questions are, and that the plan uses them', () => {
    const note = both();
    expect(note?.tone).toBe('caution');
    expect(note?.text).toContain('Your questions cost 0.26 CU-seconds a query on average and the model’s history 1.0');
    expect(note?.text).toContain('yours is 4.1 times lower');
    expect(note?.text).toContain('so the plan uses your questions');
    expect(note?.text).toContain('a larger margin allows for it');
  });

  it('says how many times higher when the admin’s questions cost more', () => {
    expect(both({ ownMean: 5 })?.text).toContain('yours is 4.8 times higher');
  });

  it('compares nothing without a usable history or measured questions', () => {
    expect(both({ historyMean: null })).toBeNull();
    expect(both({ ownMean: null })).toBeNull();
    expect(both({ historyMean: 0 })).toBeNull();
    expect(both({ ownMean: 0 })).toBeNull();
    // A thin history is not worth comparing with.
    expect(both({ historyQueries: 12 })).toBeNull();
    expect(both({ ownQueries: 0 })).toBeNull();
  });
});

describe('the check for a plan', () => {
  const pilot = (queries: number, daxCuSeconds: number): EmpiricalProfile => ({ kind: 'empirical', id: 'pilot', name: 'Pilot', samples: [{ queries, daxCuSeconds, aiCuSeconds: 0 }] });
  const history = { mean: 1.04, queries: 400 };
  const typed = starterProfile();

  it('compares the plan’s measured questions with the history of its one model', () => {
    // 24 questions, 1 query each, 6.144 CU-seconds in all: 0.256 a query.
    const note = crossCheckOfPlan({ profiles: [typed, pilot(24, 6.144)], models: 1, history });
    expect(note?.tone).toBe('caution');
    expect(note?.text).toContain('Your questions cost 0.26 CU-seconds a query on average and the model’s history 1.0: yours is 4.1 times lower');
  });

  it('weights each question by its queries, so the average is the total over the queries that ran', () => {
    const profile: EmpiricalProfile = {
      kind: 'empirical',
      id: 'pilot',
      name: 'Pilot',
      samples: [
        { queries: 1, daxCuSeconds: 1, aiCuSeconds: 0 },
        { queries: 3, daxCuSeconds: 3.4, aiCuSeconds: 0 },
      ],
    };
    // 4.4 CU-seconds over 4 queries: 1.1 a query, within 1.5 times of 1.04.
    expect(crossCheckOfPlan({ profiles: [profile], models: 1, history })?.tone).toBe('ok');
  });

  it('compares nothing without measured questions, with several models, or without a usable history', () => {
    expect(crossCheckOfPlan({ profiles: [typed], models: 1, history })).toBeNull();
    expect(crossCheckOfPlan({ profiles: [typed, pilot(24, 6.144)], models: 2, history })).toBeNull();
    expect(crossCheckOfPlan({ profiles: [typed, pilot(24, 6.144)], models: 0, history })).toBeNull();
    expect(crossCheckOfPlan({ profiles: [pilot(24, 6.144)], models: 1, history: undefined })).toBeNull();
    expect(crossCheckOfPlan({ profiles: [pilot(24, 6.144)], models: 1, history: { mean: null, queries: 0 } })).toBeNull();
    expect(crossCheckOfPlan({ profiles: [pilot(0, 0)], models: 1, history })).toBeNull();
  });
});
