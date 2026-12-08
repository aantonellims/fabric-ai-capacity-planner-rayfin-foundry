import { describe, expect, it } from 'vitest';

import { FIRM_AGENT_QUESTIONS, confidenceOf, raiseOptions, scoreConfidence, type AgentEvidence, type DaxEvidence, type LoadEvidence } from './confidence';

/**
 * The confidence in the data agent's cost per question when it was measured: how many questions, how steady their average
 * was, how old the measurement is, and whether the figure was loaded from a file or typed with its basis.
 */
const LOAD: LoadEvidence = { kind: 'read', source: 'fuam', stale: false, sparse: false, windowDays: 14 };
const DAX: DaxEvidence = { kind: 'history', queries: 156, thin: false, burst: false };
type Measured = Extract<AgentEvidence, { kind: 'measured' }>;
const measured = (questions: number, over: Partial<Measured> = {}): Measured => ({ kind: 'measured', entry: 'file', questions, precisionPct: 12, ageDays: 0, ...over });
const run = (agent: AgentEvidence) => confidenceOf({ load: LOAD, agent, dax: DAX, source: 'fuam' });
const agentFactor = (agent: AgentEvidence) => run(agent).factors.find((f) => f.key === 'agent')!;

describe('the data agent’s cost when it was measured', () => {
  it('can reach the top of the factor: a firm sample whose average is steady is good, and the forecast can be high', () => {
    const factor = agentFactor(measured(FIRM_AGENT_QUESTIONS, { precisionPct: 9 }));
    expect(factor.state).toBe('good');
    expect(factor.score).toBeGreaterThan(74);
    expect(run(measured(FIRM_AGENT_QUESTIONS, { precisionPct: 9 })).level).toBe('high');
  });

  it('is fair on a small sample, and weak on a few questions: a handful of questions is not a measurement', () => {
    expect(agentFactor(measured(10)).state).toBe('fair');
    expect(agentFactor(measured(10)).score).toBeLessThan(75);
    expect(agentFactor(measured(2)).state).toBe('weak');
    expect(run(measured(2)).level).toBe('low');
  });

  it('rises with the number of questions, never beyond the band of its state', () => {
    const scores = [1, 2, 5, 10, 20, 30, 60, 200].map((n) => agentFactor(measured(n)).score);
    expect(scores).toEqual([...scores].sort((a, b) => a - b));
    expect(scores[0]).toBeLessThan(45);
    expect(scores[scores.length - 1]).toBeLessThanOrEqual(95);
  });

  it('is lowered when the questions varied so much that their average is not steady, and is not when it was steady', () => {
    const steady = agentFactor(measured(20, { precisionPct: 6 })).score;
    const loose = agentFactor(measured(20, { precisionPct: 30 })).score;
    expect(loose).toBeLessThan(steady);
    // At 40% and more the average says nothing more, as for test queries: the same floor.
    expect(agentFactor(measured(20, { precisionPct: 40 })).score).toBe(agentFactor(measured(20, { precisionPct: 400 })).score);
    expect(agentFactor(measured(30, { precisionPct: 40 })).state).toBe('fair');
  });

  it('is lowered a little by months, up to a cap, and not at all by a few weeks', () => {
    const fresh = agentFactor(measured(30, { ageDays: 0 })).score;
    expect(agentFactor(measured(30, { ageDays: 29 })).score).toBe(fresh);
    const threeMonths = agentFactor(measured(30, { ageDays: 95 })).score;
    expect(threeMonths).toBeLessThan(fresh);
    expect(fresh - threeMonths).toBeLessThanOrEqual(8);
    const oldest = agentFactor(measured(30, { ageDays: 3650 })).score;
    expect(fresh - oldest).toBeLessThanOrEqual(10);
    expect(oldest).toBe(agentFactor(measured(30, { ageDays: 400 })).score);
  });

  it('does not know the spread of a figure that was typed, and does not hold that against it', () => {
    const typed = measured(30, { entry: 'typed', precisionPct: null });
    expect(agentFactor(typed).state).toBe('good');
    expect(agentFactor(typed).score).toBeLessThan(agentFactor(measured(30, { precisionPct: 5 })).score);
    expect(agentFactor(typed).text).toMatch(/spread is not known/);
  });

  it('says what it rests on in words: the questions, the spread, how old, and what the questions did not have', () => {
    const text = agentFactor(measured(10, { precisionPct: 16.2, ageDays: 95 })).text;
    expect(text).toContain('Measured on 10 questions');
    expect(text).toContain('good to about 16%');
    expect(text).toContain('3 months old');
    expect(text).toMatch(/one at a time/);
    expect(text).toMatch(/row-level security/);
    expect(agentFactor(measured(1, { precisionPct: null })).text).toContain('Measured on 1 question');
  });

  it('keeps a number somebody typed without a basis exactly where it was: fair, and never better', () => {
    const own = agentFactor({ kind: 'own' });
    expect(own.state).toBe('fair');
    expect(own.score).toBe(50);
    expect(agentFactor(measured(30, { precisionPct: 5 })).score).toBeGreaterThan(own.score);
    expect(agentFactor(measured(10)).score).toBeGreaterThan(own.score);
  });

  it('asks for more questions while the sample is small, and for a new measurement when it is old', () => {
    expect(run(measured(10)).next).toMatch(/Measure more questions: from 30 up/);
    expect(run(measured(30, { precisionPct: 8, ageDays: 200 })).next).toMatch(/6 months old/);
    expect(run(measured(30, { precisionPct: 8, ageDays: 5 })).next).toBeNull();
  });

  it('says in the split note that a small measurement is only a start', () => {
    expect(run(measured(10)).splitNote).toMatch(/only 10 questions/);
    expect(run(measured(30, { precisionPct: 8 })).splitNote).toBeNull();
  });

  it('does not take the spread of a handful of questions for how steady their average is: two alike questions are no measurement', () => {
    // Fewer than 5 questions: the spread counts for nothing, for or against.
    expect(agentFactor(measured(2, { precisionPct: 0 })).score).toBe(agentFactor(measured(2, { precisionPct: null })).score);
    expect(agentFactor(measured(4, { precisionPct: 1 })).score).toBe(agentFactor(measured(4, { precisionPct: 90 })).score);
    expect(agentFactor(measured(2, { precisionPct: 0 })).state).toBe('weak');
    expect(agentFactor(measured(5, { precisionPct: 1 })).score).toBeGreaterThan(agentFactor(measured(5, { precisionPct: 90 })).score);
  });

  it('says a spread as large as the mean in words, not as a percentage', () => {
    expect(agentFactor(measured(10, { precisionPct: 100 })).text).toContain('their average is not steady');
    expect(agentFactor(measured(10, { precisionPct: 100 })).text).not.toMatch(/100%/);
    expect(agentFactor(measured(10, { precisionPct: 0 })).text).toContain('no spread to show');
  });

  it('offers to measure more questions when their average is not steady, and to measure again when the measurement is old', () => {
    const plan = { recommended: true, recommendedHeadroom: 2 };
    expect(raiseOptions(run(measured(30, { precisionPct: 38 })), plan).some((o) => /average holds steady/.test(o.text))).toBe(true);
    expect(raiseOptions(run(measured(30, { precisionPct: 8, ageDays: 300 })), plan).some((o) => /Measure the agent again: this measurement is 10 months old/.test(o.text))).toBe(true);
    expect(raiseOptions(run(measured(30, { precisionPct: 8, ageDays: 5 })), plan).some((o) => /Measure/.test(o.text))).toBe(false);
  });

  it('is what raises a plan that has no measurement, in the options for the next step', () => {
    const plan = { recommended: true, recommendedHeadroom: 1.4 };
    const options = raiseOptions(run({ kind: 'own' }), plan);
    expect(options.some((o) => /scripts\/measure-data-agent\.mjs/.test(o.text))).toBe(true);
    const small = raiseOptions(run(measured(10)), { recommended: true, recommendedHeadroom: 2 }).find((o) => /30 questions/.test(o.text));
    expect(small?.gain).toBeGreaterThanOrEqual(2);
    // The score of the forecast follows the factor.
    expect(scoreConfidence(run(measured(30, { precisionPct: 8 })), plan).score).toBeGreaterThan(scoreConfidence(run({ kind: 'own' }), plan).score);
  });
});

/**
 * The six cases of the data agent's cost, worked out by hand and pinned. Each is a plan with the same strong load and DAX cost (a
 * load read from FUAM, 156 queries of the model's history), so only the agent factor differs. The agent factor's score and the plan's
 * score are what the rule gives now; the "before" is what the rule gave before this change (the table is in the cost report):
 *   nothing measured     15 weak   → 15 weak    (unchanged: no figure, no guess)
 *   a number typed       50 fair   → 50 fair    (unchanged, and the cap of a number nobody can check)
 *   the tokens           50 fair   → 50 fair    (same score, and now it says in words that the basis understates the cost)
 *   the capacity's agents 85 good (205 rows from 4 agents, taken as per question) → 60 fair, whatever the rows: other agents,
 *                                   rows per question typed; a different agent can cost twice or half
 *   measured, 10 questions (no such case before: a typed number, 50) → fair, above a typed number; a few questions are a start
 *   measured, 30 questions (no such case before) → good: the top of the factor can be reached by a measurement and by nothing else but a pilot
 */
describe('the six cases of the data agent’s cost, worked out by hand', () => {
  const PLAN = { recommended: true, recommendedHeadroom: 2 };
  // `factor` is the agent factor's score, `plan` the whole forecast's (the same strong load and DAX in every case).
  const cases: { name: string; agent: AgentEvidence; state: 'good' | 'fair' | 'weak'; factor: number; plan: number; words: RegExp }[] = [
    { name: 'nothing measured', agent: { kind: 'none' }, state: 'weak', factor: 15, plan: 49, words: /does not guess/ },
    { name: 'a number typed (no n, no date)', agent: { kind: 'own' }, state: 'fair', factor: 50, plan: 74, words: /Your own estimate/ },
    { name: 'the tokens', agent: { kind: 'tokens' }, state: 'fair', factor: 50, plan: 74, words: /understates the cost/ },
    { name: 'the capacity’s agents, rows per question typed', agent: { kind: 'history', requests: 205, agents: 4, thin: false }, state: 'fair', factor: 60, plan: 74, words: /other data agents.*twice or half/ },
    { name: 'measured on 10 questions', agent: measured(10, { precisionPct: 15, ageDays: 10 }), state: 'fair', factor: 66, plan: 74, words: /Measured on 10 questions/ },
    { name: 'measured on 30 questions', agent: measured(30, { precisionPct: 15, ageDays: 10 }), state: 'good', factor: 82, plan: 82, words: /Measured on 30 questions/ },
  ];

  it('gives each its score, and says in words what it rests on', () => {
    for (const c of cases) {
      expect(agentFactor(c.agent).state, c.name).toBe(c.state);
      expect(agentFactor(c.agent).score, c.name).toBe(c.factor);
      expect(scoreConfidence(run(c.agent), PLAN).score, c.name).toBe(c.plan);
      expect(agentFactor(c.agent).text, c.name).toMatch(c.words);
    }
  });

  it('lets only a measurement (or a pilot) reach the top: a typed number, the tokens and other agents stay fair, and the forecast stays below high', () => {
    for (const c of cases.filter((x) => x.state === 'fair')) expect(run(c.agent).level, c.name).toBe('medium');
    expect(run(cases[5].agent).level).toBe('high');
    // A typed number is never better than it was, and a measurement of 10 questions already is.
    expect(agentFactor({ kind: 'own' }).score).toBe(50);
    expect(agentFactor(cases[4].agent).score).toBeGreaterThan(50);
  });
});
