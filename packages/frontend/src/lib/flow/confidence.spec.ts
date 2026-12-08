import { describe, expect, it } from 'vitest';

import { confidenceOf, probeScore, raiseOptions, scoreConfidence, type AgentEvidence, type DaxEvidence, type LoadEvidence, type ProbeQuality } from './confidence';

const READ: LoadEvidence = { kind: 'read', source: 'capacity-metrics', stale: false, sparse: false, windowDays: 14 };
const FIRM_AGENT: AgentEvidence = { kind: 'measured', entry: 'file', questions: 30, precisionPct: 12, ageDays: 0 };
const DAX: DaxEvidence = { kind: 'history', queries: 156, thin: false, burst: false };

// Most of the cases here read from the Capacity Metrics app, whose hours allow test queries; FUAM has its own cases at the end.
const run = (over: { load?: LoadEvidence; agent?: AgentEvidence; dax?: DaxEvidence; source?: 'fuam' | 'capacity-metrics'; testQueries?: boolean } = {}) =>
  confidenceOf({ load: over.load ?? READ, agent: over.agent ?? FIRM_AGENT, dax: over.dax ?? DAX, source: over.source ?? 'capacity-metrics', testQueries: over.testQueries });

const factor = (c: ReturnType<typeof run>, key: string) => c.factors.find((f) => f.key === key);

describe('confidenceOf', () => {
  it('is high when the load, the DAX cost and the data agent cost were all measured on a firm sample', () => {
    const c = run();
    expect(c.level).toBe('high');
    expect(c.next).toBeNull();
    expect(c.factors.map((f) => f.key)).toEqual(['load', 'dax', 'agent', 'usage']);
    expect(factor(c, 'load')?.text).toBe('Read from the Capacity Metrics app over 14 days.');
    expect(factor(c, 'dax')?.text).toBe('Measured on this model: 156 queries.');
    expect(factor(c, 'agent')?.text).toContain('Measured on 30 questions asked of the agent');
  });

  describe('when the data agent’s own cost is not counted', () => {
    const excluded = run({ agent: { kind: 'excluded' } });

    it('says what the forecast covers, and is never better than medium: the admin may be using a Fabric data agent', () => {
      expect(excluded.level).toBe('medium');
      expect(factor(excluded, 'agent')).toMatchObject({ state: 'fair' });
      expect(factor(excluded, 'agent')?.text).toMatch(/^Not counted: the forecast covers the DAX queries only/);
      expect(factor(excluded, 'agent')?.text).toMatch(/bills its tokens to the capacity/);
    });

    it('suggests counting it when nothing else about the DAX or the load could be better', () => {
      expect(excluded.next).toMatch(/Fabric data agent, count its cost too \(step 4\)/);
      expect(run({ agent: { kind: 'excluded' }, load: { kind: 'manual' } }).next).toBe('Read the load from FUAM instead of typing it.');
      expect(run({ agent: { kind: 'excluded' }, dax: { kind: 'none' } }).next).toMatch(/Measure what a query costs/);
    });

    it('has no split of the added load to qualify', () => {
      expect(excluded.splitNote).toBeNull();
    });

    it('is still low on a load typed in or a DAX cost nobody gave', () => {
      expect(run({ agent: { kind: 'excluded' }, load: { kind: 'manual' } }).level).toBe('low');
      expect(run({ agent: { kind: 'excluded' }, dax: { kind: 'none' } }).level).toBe('low');
    });
  });

  it('is low when no DAX cost was given, because the forecast rests on it, and says how to measure it', () => {
    const c = run({ dax: { kind: 'none' } });
    expect(c.level).toBe('low');
    expect(factor(c, 'dax')).toMatchObject({ state: 'weak', text: 'Not measured: the planner does not guess it. Read it from the model’s history, run test queries on the model, or measure your own questions (Calibrate tab).' });
    expect(c.next).toMatch(/run test queries \(step 4\), or measure your own questions on the Calibrate tab/);
  });

  it('is medium on a DAX cost the admin typed, or measured on few queries', () => {
    expect(run({ dax: { kind: 'own' } }).level).toBe('medium');
    const thin = run({ dax: { kind: 'history', queries: 4, thin: true, burst: false } });
    expect(thin.level).toBe('medium');
    expect(factor(thin, 'dax')?.text).toBe('Only 4 queries seen on this model.');
    expect(thin.next).toBe('Only 4 queries were seen on this model. Test queries measure more.');
    expect(run({ dax: { kind: 'history', queries: 1, thin: true, burst: false } }).next).toBe('Only 1 query was seen on this model. Test queries measure more.');
  });

  it('says when most of the queries seen ran within a few hours, and lowers the rating of that cost to fair', () => {
    const c = run({ dax: { kind: 'history', queries: 981, thin: false, burst: true } });
    expect(c.level).toBe('medium');
    expect(factor(c, 'dax')).toMatchObject({ state: 'fair' });
    expect(factor(c, 'dax')?.text).toBe('Measured on this model: 981 queries, but most of them ran within a few hours, so the average may not match what real questions cost.');
    expect(c.next).toBe('Most of the queries seen ran within a few hours. Test queries measure what real ones cost.');
  });

  it('says when the model defines roles and nothing was added for them: the history has their cost for the queries that role members ran', () => {
    const c = run({ dax: { kind: 'history', queries: 274, thin: false, burst: false, roles: true } });
    expect(c.level).toBe('medium');
    expect(factor(c, 'dax')).toMatchObject({ state: 'fair' });
    expect(factor(c, 'dax')?.text).toBe(
      'Measured on this model: 274 queries. The model defines roles: the history has their cost for the queries that report viewers ran, and the Capacity Metrics app does not record roles, so it cannot say how many those were.'
    );
    expect(c.next).toMatch(/^The model defines roles and the Capacity Metrics app cannot say how much of the history comes from their members: a pilot/);
    // Several models: say so once.
    const several = run({ dax: { kind: 'models', measured: 2, total: 2, thin: false, burst: false, roles: true } });
    expect(factor(several, 'dax')).toMatchObject({ state: 'fair', text: 'Measured on all 2 models, some with roles that the history may not include.' });
  });

  it('does not suggest test queries when the source is FUAM, which keeps daily totals: only a pilot measures further', () => {
    const fuam = (dax: DaxEvidence) => run({ dax, source: 'fuam' });
    const unmeasured = fuam({ kind: 'none' });
    expect(factor(unmeasured, 'dax')?.text).toBe('Not measured: the planner does not guess it. Read it from the model’s history, or run a pilot with a few users on the model and type what a query cost.');
    expect(unmeasured.next).toBe('Measure what a query costs on the model: read it from the history (step 4), or run a pilot with a few users and type what a query cost.');
    expect(fuam({ kind: 'history', queries: 4, thin: true, burst: false }).next).toBe('Only 4 queries were seen on this model. A pilot with a few users measures more.');
    expect(fuam({ kind: 'history', queries: 981, thin: false, burst: true }).next).toBe('Most of the queries seen ran on very few days. A pilot with a few users measures what real ones cost.');
    // FUAM keeps days, not hours: what is said of the burst follows what the source can see.
    expect(factor(fuam({ kind: 'history', queries: 838, thin: false, burst: true }), 'dax')?.text).toBe(
      'Measured on this model: 838 queries, but most of them ran on very few days, so the average may not match what real questions cost.'
    );
    expect(factor(fuam({ kind: 'models', measured: 2, total: 2, thin: false, burst: true }), 'dax')?.text).toBe('Measured on all 2 models, some of them mostly on very few days.');
    // The same words of the Capacity Metrics app's cases are kept for it.
    expect(run({ dax: { kind: 'none' } }).next).toMatch(/run test queries \(step 4\)/);
  });

  it('suggests test queries with FUAM once the app is connected to the accelerator, and not with the Capacity Metrics app when told they are not offered', () => {
    const connected = (dax: DaxEvidence) => run({ dax, source: 'fuam', testQueries: true });
    const unmeasured = connected({ kind: 'none' });
    expect(factor(unmeasured, 'dax')?.text).toBe('Not measured: the planner does not guess it. Read it from the model’s history, run test queries on the model, or measure your own questions (Calibrate tab).');
    expect(unmeasured.next).toMatch(/run test queries \(step 4\), or measure your own questions on the Calibrate tab/);
    expect(connected({ kind: 'history', queries: 4, thin: true, burst: false }).next).toBe('Only 4 queries were seen on this model. Test queries measure more.');
    expect(connected({ kind: 'history', queries: 981, thin: false, burst: true }).next).toBe('Most of the queries seen ran on very few days. Test queries measure what real ones cost.');
    // What is said of the burst still follows what the source can see: days with FUAM.
    expect(factor(connected({ kind: 'history', queries: 838, thin: false, burst: true }), 'dax')?.text).toContain('most of them ran on very few days');

    const without = run({ dax: { kind: 'none' }, source: 'capacity-metrics', testQueries: false });
    expect(factor(without, 'dax')?.text).toBe('Not measured: the planner does not guess it. Read it from the model’s history, or run a pilot with a few users on the model and type what a query cost.');
    expect(without.next).toBe('Measure what a query costs on the model: read it from the history (step 4), or run a pilot with a few users and type what a query cost.');
  });

  it('names the source that cannot say who the roles were for', () => {
    const roles: DaxEvidence = { kind: 'history', queries: 274, thin: false, burst: false, roles: true };
    const c = run({ dax: roles, source: 'fuam' });
    expect(factor(c, 'dax')?.text).toContain('and FUAM does not record roles, so it cannot say how many those were.');
    expect(c.next).toMatch(/^The model defines roles and FUAM cannot say how much of the history comes from their members/);
  });

  it('counts the extra the admin added for roles to a cost read from the history, as an assumption', () => {
    const c = confidenceOf({ load: READ, agent: FIRM_AGENT, dax: { ...DAX, roles: false }, rlsExtraPct: 25 });
    expect(factor(c, 'dax')).toMatchObject({ state: 'fair' });
    expect(factor(c, 'dax')?.text).toBe('Measured on this model: 156 queries. Plus an assumed 25% for row-level security, which is not measured.');
    expect(c.next).toMatch(/^Row-level security is an assumption here/);
    // A pilot has the roles of its users in it already.
    const pilot = confidenceOf({ load: READ, agent: FIRM_AGENT, dax: { kind: 'pilot', questions: 40 }, rlsExtraPct: 25 });
    expect(factor(pilot, 'dax')?.text).toBe('Measured in a pilot with real users.');
  });

  it('counts probes and a firm pilot as good evidence of the DAX cost', () => {
    expect(factor(run({ dax: { kind: 'probes' } }), 'dax')).toMatchObject({ state: 'good', text: 'Measured with test queries on the model.' });
    expect(run({ dax: { kind: 'probes' } }).level).toBe('high');
    expect(factor(run({ dax: { kind: 'pilot', questions: 40 } }), 'dax')?.state).toBe('good');
    expect(factor(run({ dax: { kind: 'pilot', questions: 12 } }), 'dax')).toMatchObject({ state: 'fair', text: 'Measured in a pilot, but on only 12 questions.' });
  });

  it('is never better than low on a data agent cost that is counted but not set, and says what to do', () => {
    const c = run({ agent: { kind: 'none' } });
    expect(c.level).toBe('low');
    expect(factor(c, 'agent')?.state).toBe('weak');
    expect(factor(c, 'agent')?.text).toContain('the planner does not guess what a question costs in tokens');
    expect(c.next).toMatch(/Set the data agent’s cost per question/);
  });

  it('is low on a thin sample of billing rows, and says how many were seen', () => {
    const c = run({ agent: { kind: 'history', requests: 5, agents: 1, thin: true } });
    expect(c.level).toBe('low');
    expect(factor(c, 'agent')?.text).toBe('Worked out from only 5 billing rows of other data agents on this capacity, too few to rely on.');
    expect(c.next).toBe('Only 5 billing rows were seen. Measure your own agent with scripts/measure-data-agent.mjs (step 4).');
    expect(run({ agent: { kind: 'history', requests: 1, agents: 1, thin: true } }).next).toBe(
      'Only 1 billing row was seen. Measure your own agent with scripts/measure-data-agent.mjs (step 4).'
    );
  });

  it('is never better than medium on the billing rows of other agents, however many: they are not the agent planned', () => {
    for (const agent of [{ requests: 205, agents: 4 }, { requests: 4000, agents: 1 }, { requests: 40, agents: 3 }]) {
      const c = run({ agent: { kind: 'history', ...agent, thin: false } });
      expect(c.level).toBe('medium');
      expect(factor(c, 'agent')?.state).toBe('fair');
      expect(factor(c, 'agent')?.text).toContain('other data agent');
      expect(factor(c, 'agent')?.text).toMatch(/twice or half/);
      expect(c.next).toMatch(/Measure the data agent itself/);
    }
  });

  it('says the token basis understates the cost, and does not rate it better than a number typed', () => {
    const c = run({ agent: { kind: 'tokens' } });
    expect(factor(c, 'agent')?.state).toBe('fair');
    expect(factor(c, 'agent')?.score).toBe(factor(run({ agent: { kind: 'own' } }), 'agent')?.score);
    expect(factor(c, 'agent')?.text).toMatch(/understates the cost/);
    expect(c.next).toMatch(/Measure the data agent itself/);
  });

  it('is high on a pilot with enough questions, and medium on numbers the admin entered', () => {
    expect(run({ agent: { kind: 'pilot', questions: 40, withAgent: true } }).level).toBe('high');
    expect(factor(run({ agent: { kind: 'pilot', questions: 40, withAgent: true } }), 'agent')?.text).toBe('Measured in a pilot with real users: 40 questions.');
    expect(run({ agent: { kind: 'own' } }).level).toBe('medium');
  });

  it('does not call a pilot firm when it is short, or when it measured no data agent cost', () => {
    const short = run({ agent: { kind: 'pilot', questions: 12, withAgent: true } });
    expect(short.level).toBe('medium');
    expect(factor(short, 'agent')?.text).toBe('Measured in a pilot, but on only 12 questions.');
    expect(short.next).toBe('Add pilot questions: from 30 up, the measurement is firm.');

    const none = run({ agent: { kind: 'pilot', questions: 40, withAgent: false } });
    expect(none.level).toBe('medium');
    expect(factor(none, 'agent')?.text).toContain('measured no data agent cost');
    expect(none.next).toMatch(/type the tokens of a question/);
  });

  it('says how many of several models were measured', () => {
    const all = run({ dax: { kind: 'models', measured: 3, total: 3, thin: false, burst: false } });
    expect(factor(all, 'dax')).toMatchObject({ state: 'good', text: 'Measured on all 3 models.' });
    expect(factor(run({ dax: { kind: 'models', measured: 3, total: 3, thin: true, burst: false } }), 'dax')).toMatchObject({
      state: 'fair',
      text: 'Measured on all 3 models, some of them on few queries.',
    });
    expect(factor(run({ dax: { kind: 'models', measured: 3, total: 3, thin: true, burst: true } }), 'dax')?.text).toBe(
      'Measured on all 3 models, some of them on few queries and some of them mostly within a few hours.'
    );
    expect(factor(run({ dax: { kind: 'models', measured: 3, total: 3, thin: false, burst: true } }), 'dax')).toMatchObject({
      state: 'fair',
      text: 'Measured on all 3 models, some of them mostly within a few hours.',
    });
    expect(factor(run({ dax: { kind: 'models', measured: 1, total: 3, thin: false, burst: false } }), 'dax')).toMatchObject({
      state: 'fair',
      text: 'Measured on 1 of 3 models. The others are not measured yet, or are your own numbers.',
    });
  });

  it('is low when the load was typed in, and asks for the real one when nothing else is missing', () => {
    const c = run({ load: { kind: 'manual' } });
    expect(c.level).toBe('low');
    expect(factor(c, 'load')?.state).toBe('weak');
    expect(c.next).toBe('Read the load from FUAM instead of typing it.');
  });

  it('treats a new dedicated capacity as a good basis: there is no load to read', () => {
    const c = run({ load: { kind: 'new' } });
    expect(c.level).toBe('high');
    expect(factor(c, 'load')?.state).toBe('good');
  });

  it('lowers a read load that is old, short or full of gaps, and says why', () => {
    const stale = run({ load: { ...READ, stale: true } as LoadEvidence });
    expect(stale.level).toBe('medium');
    expect(factor(stale, 'load')?.text).toBe('Read from the Capacity Metrics app over 14 days, but the data is old.');
    expect(stale.next).toBe('Refresh the Capacity Metrics model and read the load again.');
    // FUAM is refreshed by its own pipeline, and the advice says which.
    const staleFuam = run({ load: { kind: 'read', source: 'fuam', stale: true, sparse: false, windowDays: 14 }, source: 'fuam' });
    expect(staleFuam.next).toBe('Refresh FUAM (run its Load_Capacity_Metrics_E2E pipeline) and read the load again.');

    const short = run({ load: { kind: 'read', source: 'fuam', stale: false, sparse: true, windowDays: 3 } });
    expect(factor(short, 'load')?.text).toBe('Read from FUAM over 3 days, but it covers only 3 days and it has gaps.');
    expect(short.level).toBe('medium');
    expect(run({ load: { ...READ, windowDays: 1 } }).factors[0].text).toContain('over 1 day, but it covers only 1 day');
  });

  it('says which days of the reading the plan uses, and lowers the load when they are few', () => {
    const working = run({ load: { ...READ, days: { used: 10, label: '10 working days (Mon 2 Nov to Fri 13 Nov)' } } });
    expect(factor(working, 'load')).toMatchObject({
      state: 'good',
      text: 'Read from the Capacity Metrics app over 14 days, of which the plan uses 10 working days (Mon 2 Nov to Fri 13 Nov).',
    });
    const oneDay = run({ load: { ...READ, days: { used: 1, label: 'Thu 12 Nov' } } });
    expect(factor(oneDay, 'load')).toMatchObject({
      state: 'fair',
      text: 'Read from the Capacity Metrics app over 14 days, of which the plan uses Thu 12 Nov, but it rests on only 1 day.',
    });
  });

  it('always lists the usage as an estimate, whatever the level', () => {
    for (const c of [run(), run({ load: { kind: 'manual' } })]) {
      expect(factor(c, 'usage')).toMatchObject({ state: 'fair', label: 'Users and questions' });
    }
  });

  describe('the note beside the data agent share', () => {
    const note = (agent: AgentEvidence, load?: LoadEvidence) => run({ agent, load }).splitNote;

    it('is empty on a firm measurement, even when something else (the load) is what could be better', () => {
      expect(note(FIRM_AGENT)).toBeNull();
      expect(note({ kind: 'pilot', questions: 40, withAgent: true })).toBeNull();
      expect(run({ load: { kind: 'manual' } }).next).not.toBeNull();
      expect(note(FIRM_AGENT, { kind: 'manual' })).toBeNull();
    });

    it('says where a softer measurement comes from, not that it was estimated from history when it was not', () => {
      expect(note({ kind: 'history', requests: 40, agents: 3, thin: false })).toBe('Worked out from other agents on this capacity: a measurement of your own agent would confirm this split.');
      expect(note({ kind: 'history', requests: 5, agents: 1, thin: true })).toMatch(/too few billing rows/);
      expect(note({ kind: 'tokens' })).toMatch(/understates it/);
      expect(note({ kind: 'none' })).toBe('The data agent cost is not set: type the tokens of a question, or run a pilot, so this split rests on a measurement.');
      expect(note({ kind: 'own' })).toMatch(/your own estimate/);
      expect(note({ kind: 'pilot', questions: 12, withAgent: true })).toBe('Measured in a pilot of only 12 questions: add more to firm up this split.');
      expect(note({ kind: 'pilot', questions: 40, withAgent: false })).toMatch(/type the tokens of a question/);
    });
  });
});

const STRONG: ProbeQuality = { queries: 48, executions: 48, precisionPct: 12, coverageScore: 95, mixOk: true };
const WEAK: ProbeQuality = { queries: 12, executions: 12, precisionPct: 30, coverageScore: 60, mixOk: false };

/** A plan that fits on its recommended capacity with room for `scale` times the planned AI load (margin included, when it has one). */
const planWith = (scale: number | null) => ({ recommended: scale === null ? null : {}, recommendedHeadroom: scale });

describe('the score of the evidence of the cost of a query measured with test queries', () => {
  it('rises with more queries, a steadier average, a better spread over the model and keeping to the mix', () => {
    const base = probeScore(WEAK);
    expect(probeScore({ ...WEAK, queries: 48 })).toBeGreaterThan(base);
    expect(probeScore({ ...WEAK, precisionPct: 8 })).toBeGreaterThan(base);
    expect(probeScore({ ...WEAK, coverageScore: 95 })).toBeGreaterThan(base);
    expect(probeScore({ ...WEAK, mixOk: true })).toBeGreaterThan(base);
    expect(probeScore(STRONG)).toBeGreaterThan(80);
    expect(probeScore(WEAK)).toBeLessThan(70);
  });

  it('is good on a strong run and fair on a weak one, and says why', () => {
    const strong = run({ dax: { kind: 'probes', quality: STRONG } });
    expect(factor(strong, 'dax')).toMatchObject({ state: 'good' });
    expect(factor(strong, 'dax')?.text).toMatch(/48 test queries measured; average good to about 12%; spread over the model 95\/100/);
    const weak = run({ dax: { kind: 'probes', quality: WEAK } });
    expect(factor(weak, 'dax')).toMatchObject({ state: 'fair' });
    expect(factor(weak, 'dax')?.text).toMatch(/the complexity planned is not the mix asked for and fewer than 24 queries/);
    expect(weak.level).toBe('medium');
  });

  it('keeps the old reading when nothing is known about the queries', () => {
    expect(factor(run({ dax: { kind: 'probes' } }), 'dax')).toMatchObject({ state: 'good', text: 'Measured with test queries on the model.' });
  });
});

describe('the score of the evidence of the cost of a query measured with the admin’s own questions', () => {
  const MANY: ProbeQuality = { queries: 24, executions: 24, precisionPct: 10, coverageScore: null, mixOk: null, questions: { asked: 24 } };
  const FEW: ProbeQuality = { queries: 6, executions: 6, precisionPct: 30, coverageScore: null, mixOk: null, questions: { asked: 12 } };

  it('rises with more questions measured, a steadier average and more of the questions answered', () => {
    const base = probeScore(FEW);
    expect(probeScore({ ...FEW, queries: 12 })).toBeGreaterThan(base);
    expect(probeScore({ ...FEW, precisionPct: 8 })).toBeGreaterThan(base);
    expect(probeScore({ ...FEW, queries: 6, questions: { asked: 6 } })).toBeGreaterThan(base);
    expect(probeScore(MANY)).toBeGreaterThan(75);
    expect(probeScore(FEW)).toBeLessThan(60);
  });

  it('is not rewarded for a spread over the model or a mix it never had', () => {
    expect(probeScore({ ...MANY, coverageScore: 100, mixOk: true })).toBe(probeScore(MANY));
  });

  it('says how many of the questions were measured, and what is not in them', () => {
    const many = factor(run({ dax: { kind: 'probes', quality: MANY } }), 'dax');
    expect(many).toMatchObject({ state: 'good' });
    expect(many?.text).toMatch(/Measured with your own questions on the model: 24 of your 24 questions measured; average good to about 10%/);
    expect(many?.text).toMatch(/what your data agent writes, security and many users at once are not in them/);
    const few = factor(run({ dax: { kind: 'probes', quality: FEW } }), 'dax');
    expect(few).toMatchObject({ state: 'fair' });
    expect(few?.text).toMatch(/6 of your 12 questions measured/);
    expect(few?.text).toMatch(/fewer than 12 questions/);
  });

  it('suggests more of the admin’s own questions to a short run, not test queries', () => {
    const text = raiseOptions(run({ dax: { kind: 'probes', quality: FEW } }), planWith(2.6)).map((o) => o.text).join(' ');
    expect(text).toMatch(/Measure more of your own questions \(24 or more, all answered\) on the Calibrate tab/);
    expect(text).not.toMatch(/test queries/);
  });

  it('suggests the admin’s own questions to a cost that was typed, never a pilot to import', () => {
    const text = raiseOptions(run({ dax: { kind: 'own' } }), planWith(2.6)).map((o) => o.text).join(' ');
    expect(text).toMatch(/Measure your own questions \(24 or more\) on the Calibrate tab/);
    expect(text).not.toMatch(/pilot of 30/);
  });

  it('has nothing to suggest to a cost the history measured well, and never a pilot to import', () => {
    const text = raiseOptions(run({ dax: DAX }), planWith(2.6)).map((o) => o.text).join(' ');
    expect(text).not.toMatch(/pilot of 30/);
  });
});

describe('the score of a forecast', () => {
  it('is high when every factor is strong and the recommended capacity has room to spare', () => {
    const scored = scoreConfidence(run(), planWith(2.6));
    expect(scored.level).toBe('high');
    expect(scored.score).toBeGreaterThanOrEqual(75);
    expect(scored.evidence).toBe(run().evidence);
    expect(scored.marginFactor).toBe(1);
    expect(scored.marginScale).toBe(2.6);
  });

  it('is lower when the recommended capacity has little room: a small error would change the recommendation', () => {
    const roomy = scoreConfidence(run(), planWith(2.6));
    const tight = scoreConfidence(run(), planWith(1.05));
    expect(tight.score).toBeLessThan(roomy.score);
    expect(tight.marginFactor).toBeGreaterThan(0.65);
    expect(tight.marginFactor).toBeLessThan(0.75);
    expect(scoreConfidence(run(), planWith(1)).marginFactor).toBeCloseTo(0.65, 5);
    expect(scoreConfidence(run(), planWith(64)).marginFactor).toBe(1);
  });

  it('is never above medium while the data agent’s cost is not counted, whatever the margin', () => {
    const scored = scoreConfidence(run({ agent: { kind: 'excluded' } }), planWith(40));
    expect(scored.score).toBeLessThanOrEqual(74);
    expect(scored.level).toBe('medium');
  });

  it('is low when a factor is weak, whatever the margin', () => {
    expect(scoreConfidence(run({ dax: { kind: 'none' } }), planWith(40))).toMatchObject({ level: 'low' });
    expect(scoreConfidence(run({ dax: { kind: 'none' } }), planWith(40)).score).toBeLessThanOrEqual(49);
    expect(scoreConfidence(run({ load: { kind: 'manual' } }), planWith(40)).level).toBe('low');
  });

  it('takes the middle of the margin when no capacity fits', () => {
    const scored = scoreConfidence(run(), planWith(null));
    expect(scored.marginScale).toBeNull();
    expect(scored.marginFactor).toBeCloseTo(0.825, 5);
  });

  it('counts a margin on the AI’s CU-seconds as room for an estimate that is too low: the headroom is measured on the padded load', () => {
    const none = scoreConfidence(run(), { ...planWith(1.2), aiMarginPct: 0 });
    const padded = scoreConfidence(run(), { ...planWith(1.2), aiMarginPct: 25 });
    expect(none.marginScale).toBeCloseTo(1.2, 10);
    expect(padded.marginScale).toBeCloseTo(1.5, 10);
    expect(padded.aiMarginPct).toBe(25);
    expect(padded.marginFactor).toBeGreaterThan(none.marginFactor);
    expect(padded.score).toBeGreaterThanOrEqual(none.score);
  });

  it('leaves a plan without a margin field as it was, and never lets a margin lift the score past what the evidence allows', () => {
    expect(scoreConfidence(run(), planWith(1.2))).toEqual(scoreConfidence(run(), { ...planWith(1.2), aiMarginPct: 0 }));
    const capped = scoreConfidence(run({ agent: { kind: 'excluded' } }), { ...planWith(40), aiMarginPct: 200 });
    expect(capped.score).toBeLessThanOrEqual(74);
    expect(scoreConfidence(run({ dax: { kind: 'none' } }), { ...planWith(40), aiMarginPct: 200 }).score).toBeLessThanOrEqual(49);
  });

  it('keeps every factor’s number in the band of its word', () => {
    const cases = [run(), run({ dax: { kind: 'none' } }), run({ load: { kind: 'manual' } }), run({ agent: { kind: 'excluded' } }), run({ dax: { kind: 'probes', quality: WEAK } }), run({ dax: { kind: 'own' } })];
    for (const c of cases) {
      for (const f of c.factors) {
        if (f.state === 'good') expect(f.score).toBeGreaterThanOrEqual(75);
        if (f.state === 'fair') expect(f.score).toBeGreaterThanOrEqual(45);
        if (f.state === 'fair') expect(f.score).toBeLessThanOrEqual(74);
        if (f.state === 'weak') expect(f.score).toBeLessThanOrEqual(44);
      }
    }
  });
});

describe('what would raise the score', () => {
  it('names the step that gains most and how much, by scoring the better evidence', () => {
    const options = raiseOptions(run({ agent: { kind: 'excluded' } }), planWith(2.6));
    expect(options[0].text).toMatch(/Count the data agent’s own cost/);
    expect(options[0].gain).toBeGreaterThanOrEqual(2);
    const before = scoreConfidence(run({ agent: { kind: 'excluded' } }), planWith(2.6)).score;
    const after = scoreConfidence(run(), planWith(2.6)).score;
    expect(options[0].gain).toBeLessThanOrEqual(after - before + 1);
  });

  it('suggests more, better spread test queries to a weak run, and a larger capacity to one with no room', () => {
    const weak = raiseOptions(run({ dax: { kind: 'probes', quality: WEAK } }), planWith(2.6));
    expect(weak.map((o) => o.text).join(' ')).toMatch(/Run more test queries \(48 or more\)/);
    const tight = raiseOptions(run(), planWith(1.05));
    expect(tight.map((o) => o.text).join(' ')).toMatch(/absorbs only 1\.05 times the estimated AI load: a larger margin on the AI’s CU-seconds/);
  });

  it('lists nothing worth less than two points, and at most three steps', () => {
    expect(raiseOptions(run({ dax: { kind: 'pilot', questions: 40 } }), planWith(2.6))).toEqual([]);
    expect(raiseOptions(run({ load: { kind: 'manual' }, agent: { kind: 'none' }, dax: { kind: 'own' } }), planWith(1.1)).length).toBeLessThanOrEqual(3);
  });
});
