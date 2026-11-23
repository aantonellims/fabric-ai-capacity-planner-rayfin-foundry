import { describe, expect, it } from 'vitest';

import { DAX_TAIL, MAX_RLS_EXTRA_PCT, daxFromMean, daxMean, rlsFactor } from './dax-cost';
import { compileProfile, expectedQuestionCost, type QuestionDraw } from './profiles';
import { Sampler, createUniform } from './rng';
import type { ParametricProfile } from './types';

const profileOf = (mean: number, queriesPerQuestion = 3): ParametricProfile => ({
  kind: 'parametric',
  id: 'p',
  name: 'p',
  queriesPerQuestion,
  ...daxFromMean(mean),
  agentCuSeconds: 760,
});

describe('the average cost of a query', () => {
  it('goes to a median and a tail and back, to the precision it is written at', () => {
    for (const mean of [0.0004, 0.055, 0.371, 1, 1.25, 12.5, 480]) {
      const { daxCuMedian, daxCuP95 } = daxFromMean(mean);
      expect(daxMean(daxCuMedian, daxCuP95)).toBeCloseTo(mean, mean < 0.01 ? 4 : 2);
      expect(daxCuP95 / daxCuMedian).toBeCloseTo(DAX_TAIL, 1);
    }
  });

  it('keeps the median well under the average, because costly queries make the average', () => {
    const { daxCuMedian } = daxFromMean(1);
    expect(daxCuMedian).toBeGreaterThan(0.3);
    expect(daxCuMedian).toBeLessThan(0.45);
  });

  it('is zero for a query that costs nothing, and never negative', () => {
    expect(daxFromMean(0)).toEqual({ daxCuMedian: 0, daxCuP95: 0 });
    expect(daxFromMean(-3)).toEqual({ daxCuMedian: 0, daxCuP95: 0 });
    expect(daxMean(0, 0)).toBe(0);
  });

  it('is what the forecast adds up: the questions drawn cost the average times the queries each runs', () => {
    const mean = 0.371;
    const profile = profileOf(mean, 3);
    const compiled = compileProfile(profile, { countDax: true, countTokens: false });
    const sampler = new Sampler(createUniform(5));
    const draw: QuestionDraw = { queries: 0, daxCu: 0, aiCu: 0 };
    let queries = 0;
    let cu = 0;
    for (let i = 0; i < 60_000; i += 1) {
      compiled.draw(sampler, draw);
      queries += draw.queries;
      cu += draw.daxCu;
    }
    expect(cu / queries).toBeGreaterThan(mean * 0.95);
    expect(cu / queries).toBeLessThan(mean * 1.05);
    expect(expectedQuestionCost(profile, { countDax: true, countTokens: false }).daxCu).toBeCloseTo(3 * mean, 2);
  });
});

describe('the extra cost of row-level security', () => {
  const options = { countDax: true, countTokens: false };
  const secured = (rlsExtraPct?: number): ParametricProfile => ({ ...profileOf(0.4, 3), ...(rlsExtraPct !== undefined ? { rlsExtraPct } : {}) });

  it('makes a query this much dearer, and only when roles apply', () => {
    expect(rlsFactor(undefined)).toBe(1);
    expect(rlsFactor(0)).toBe(1);
    expect(rlsFactor(25)).toBe(1.25);
    expect(rlsFactor(100)).toBe(2);
    // A figure that cannot be right is held to the limits rather than trusted.
    expect(rlsFactor(-40)).toBe(1);
    expect(rlsFactor(Number.NaN)).toBe(1);
    expect(rlsFactor(10_000)).toBe(1 + MAX_RLS_EXTRA_PCT / 100);
  });

  it('is added to the forecast: the questions drawn cost that much more, and the spread of a query is the same', () => {
    const draws = (profile: ParametricProfile) => {
      const compiled = compileProfile(profile, options);
      const sampler = new Sampler(createUniform(11));
      const draw: QuestionDraw = { queries: 0, daxCu: 0, aiCu: 0 };
      let queries = 0;
      let cu = 0;
      for (let i = 0; i < 60_000; i += 1) {
        compiled.draw(sampler, draw);
        queries += draw.queries;
        cu += draw.daxCu;
      }
      return cu / queries;
    };
    const plain = draws(secured());
    const withRoles = draws(secured(50));
    expect(withRoles / plain).toBeGreaterThan(1.45);
    expect(withRoles / plain).toBeLessThan(1.55);
    expect(expectedQuestionCost(secured(50), options).daxCu).toBeCloseTo(1.5 * expectedQuestionCost(secured(), options).daxCu, 6);
    // Zero means roles apply and add nothing the planner can see: the same forecast as without.
    expect(expectedQuestionCost(secured(0), options).daxCu).toBe(expectedQuestionCost(secured(), options).daxCu);
  });

  it('does not change the cost of the data agent', () => {
    const tokens = { countDax: false, countTokens: true };
    expect(expectedQuestionCost(secured(100), tokens).aiCu).toBe(expectedQuestionCost(secured(), tokens).aiCu);
  });
});
