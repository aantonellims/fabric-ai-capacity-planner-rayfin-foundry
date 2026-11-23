/** What the controls and figures of a run of test queries say about themselves. */
import type { ClassCost, Complexity, ComplexityMix } from '@/lib/advisor/contracts';
import type { Coverage } from '@/lib/advisor/probe-coverage';
import { mixText } from '@/lib/advisor/probe-settings';
import { formatQueryCu } from '@/lib/planner/format';

import type { Explanation } from './types';

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

export function explainTestQueryCount(queries: number): Explanation {
  return {
    kind: 'input',
    what: 'Test queries to run',
    source: 'You chose it. The advisor writes distinct questions about your model and the app shares these runs out over them.',
    how: `${plural(queries, 'test query', 'test queries')} run in total, one after the other, as the app owner. A question runs more than once when there are fewer questions than runs: the repeats show how steady the cost is.`,
    note: 'More queries narrow the error of the average: the cost of a query varies a lot, and the error shrinks with the square root of how many were measured. Each query uses a little capacity.',
  };
}

export function explainComplexityMix(mix: ComplexityMix): Explanation {
  return {
    kind: 'input',
    what: 'Complexity of the test queries',
    source: 'You chose it. The app reads each query’s DAX and classes it itself; the advisor’s own label is not trusted.',
    how: `The runs are shared out so that ${mixText(mix)} of them are of each class. A simple query reaches one or two tables and uses nothing costly; a medium one adds a ranking, a time comparison, a distinct count or several tables; a complex one crosses three or more tables, or combines those constructs.`,
    note: 'The class is a measure of the query’s shape, not of its cost: it cannot see how many rows a table holds. On the 604 queries of a real test it ordered the cost (a complex query cost about 3 times a simple one), but it explains only part of the differences.',
  };
}

export function explainComplexityClass(complexity: Complexity, why: readonly string[], points: number | null): Explanation {
  return {
    kind: 'calculated',
    what: `A ${complexity} query`,
    source: 'The app, from the DAX of the query: it counts the tables and columns the query names and the costly constructs it uses.',
    how: why.length > 0 ? `Points for: ${why.join(', ')}${points === null ? '' : ` (${points} in all)`}. Up to 1 point is simple, 2 or 3 medium, 4 or more complex.` : 'It reaches few tables and uses no costly construct (no time intelligence, ranking, set operation, iterator or distinct count).',
  };
}

export function explainCoverage(coverage: Coverage): Explanation {
  if (!coverage.checked) {
    return { kind: 'assumed', what: 'Spread over the model', source: 'The model’s names were not available, so the app could not check the queries against them.' };
  }
  return {
    kind: 'calculated',
    what: 'Spread over the model',
    source: 'The app reads each query’s DAX and checks it against every table, column and measure of the model.',
    how: `The queries reach ${coverage.facts.touched.length} of the ${coverage.facts.main.length} main fact tables, ${coverage.dimensions.used.length} dimensions (at least ${coverage.dimensions.target}), ${coverage.measures.used.length} measures (at least ${coverage.measures.target}), ${coverage.shapes.covered.length} kinds of question (at least ${coverage.shapes.target}) and ${coverage.calcs.covered.length} kinds of calculation (at least ${coverage.calcs.target}).`,
    note: 'The targets follow what the model has and how many test queries run, so a small model is not asked for what it cannot hold.',
  };
}

export function explainClassCosts(classes: readonly ClassCost[]): Explanation {
  return {
    kind: 'measured',
    what: 'Cost by complexity',
    source: 'The test queries, each matched to the operation the capacity recorded for it, grouped by the class the app read from its DAX.',
    how: classes.map((c) => `${c.complexity}: ${plural(c.executions, 'query', 'queries')}, mean ${formatQueryCu(c.meanCuSeconds)} CU-s`).join('; ') + '.',
    note: 'A class with few queries is only indicative.',
  };
}
