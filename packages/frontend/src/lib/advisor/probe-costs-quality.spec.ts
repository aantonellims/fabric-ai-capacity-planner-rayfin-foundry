import { describe, expect, it } from 'vitest';

import { ProbeCostResultSchema } from './contracts';
import { fromOperations, relativeStandardError, type Run } from './probe-costs';
import type { ProbePlan } from './probes';

const pattern = (id: string, complexity: 'simple' | 'medium' | 'complex', weight: number): ProbePlan['patterns'][number] => ({
  id,
  tier: 'slice',
  description: id,
  dax: 'EVALUATE ROW("x", 1)',
  weight,
  executions: 4,
  reach: { tables: 0, columns: 0 },
  complexity,
});

const plan: ProbePlan = {
  id: 'p',
  modelArtifactId: 'm',
  modelName: 'Sales',
  repeats: 2,
  totalExecutions: 8,
  warnings: [],
  patterns: [pattern('s', 'simple', 0.5), pattern('c', 'complex', 0.5)],
};

const runs = (id: string, count: number): Run[] => Array.from({ length: count }, (_, i) => ({ pattern: plan.patterns.find((p) => p.id === id)!, startMs: i * 10_000, endMs: i * 10_000 + 500 }));

describe('the precision of the average', () => {
  it('is the standard error of the mean as a percent of the mean, s / sqrt(n) with equal weights', () => {
    const values = [1, 2, 3, 4, 5, 6, 7, 8].map((value) => ({ value, weight: 1 }));
    // mean 4.5, sample sd 2.449, se = 0.866, 19.2% of the mean
    expect(relativeStandardError(values)).toBeCloseTo(19.25, 1);
  });

  it('never claims more than a minimum spread allows: queries that all cost the same do not show how far the rest can be', () => {
    const same = Array.from({ length: 8 }, () => ({ value: 0.256, weight: 1 }));
    // a spread of at least half the average over 8 queries: 50 / sqrt(8)
    expect(relativeStandardError(same)).toBeCloseTo(17.68, 1);
    expect(relativeStandardError(Array.from({ length: 32 }, () => ({ value: 0.256, weight: 1 }))) ?? 0).toBeCloseTo(8.84, 1);
  });

  it('shrinks with more queries of the same spread', () => {
    const base = [1, 3, 1, 3, 1, 3, 1, 3].map((value) => ({ value, weight: 1 }));
    expect(relativeStandardError([...base, ...base, ...base, ...base])!).toBeLessThan(relativeStandardError(base)!);
  });

  it('is nothing to tell for fewer than three queries, or an average of nothing', () => {
    expect(relativeStandardError([{ value: 1, weight: 1 }, { value: 2, weight: 1 }])).toBeNull();
    expect(relativeStandardError([0, 0, 0, 0].map((value) => ({ value, weight: 1 })))).toBeNull();
    expect(relativeStandardError([])).toBeNull();
  });

  it('counts a heavier weight as more of the questions, not as more queries', () => {
    const equal = [1, 2, 3, 4].map((value) => ({ value, weight: 1 }));
    const unequal = [1, 2, 3, 4].map((value, i) => ({ value, weight: i === 3 ? 5 : 1 }));
    expect(relativeStandardError(unequal)!).not.toBeCloseTo(relativeStandardError(equal)!, 3);
  });
});

describe('the cost of the queries by complexity', () => {
  const all = [...runs('s', 4), ...runs('c', 4)];
  const cus = [0.25, 0.26, 0.25, 0.27, 0.5, 1.5, 0.75, 1.25];

  it('lists each class the plan has, with its runs, mean and range, simple first', () => {
    const result = fromOperations(plan, all, cus);
    expect(ProbeCostResultSchema.safeParse(result).success).toBe(true);
    expect(result.ok && result.classes).toEqual([
      { complexity: 'simple', executions: 4, meanCuSeconds: 0.2575, lowCuSeconds: 0.25, highCuSeconds: 0.27 },
      { complexity: 'complex', executions: 4, meanCuSeconds: 1, lowCuSeconds: 0.5, highCuSeconds: 1.5 },
    ]);
  });

  it('leaves a query without an operation out, and carries the precision of the average', () => {
    const result = fromOperations(plan, all, [0.25, null, 0.25, 0.27, 0.5, 1.5, 0.75, 1.25]);
    expect(result.ok && result.classes?.[0].executions).toBe(3);
    expect(result.ok && typeof result.precisionPct).toBe('number');
    expect(result.ok && result.queries).toBe(7);
  });

  it('says nothing by class when the plan carries no class', () => {
    const withoutClass = (pattern: ProbePlan['patterns'][number]) => {
      const copy = { ...pattern };
      delete copy.complexity;
      return copy;
    };
    const plain: ProbePlan = { ...plan, patterns: plan.patterns.map(withoutClass) };
    const result = fromOperations(plain, all.map((run) => ({ ...run, pattern: plain.patterns.find((p) => p.id === run.pattern.id)! })), cus);
    expect(result.ok && result.classes).toBeUndefined();
  });
});
