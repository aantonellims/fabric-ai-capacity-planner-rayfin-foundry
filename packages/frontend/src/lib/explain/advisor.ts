/** The Advisor: its token count, the test queries it plans and measures, and the profile of a model. */
import { MAX_PROBE_EXECUTIONS } from '@/lib/advisor/probes';
import { formatInt, formatPct } from '@/lib/planner/format';

import { plural } from './text';
import type { Explanation } from './types';

/** The tokens the advisor's own model used in this conversation. */
export function explainAdvisorTokens(usage: { inputTokens: number; outputTokens: number }): Explanation {
  return {
    kind: 'measured',
    what: 'Tokens this conversation',
    source: 'The Foundry agent behind the advisor reports the tokens of each model call it makes.',
    how: `${formatInt(usage.inputTokens)} input + ${formatInt(usage.outputTokens)} output tokens, added up over the calls of this conversation.`,
    note: 'They are billed to the Foundry project behind the advisor, not to a Fabric capacity. A new conversation starts again from zero.',
  };
}

/** What a pattern of the test queries stands for, and how often it runs. */
export function explainPatternWeight(input: { weight: number; executions: number }): Explanation {
  return {
    kind: 'assumed',
    what: 'Share of questions, and runs',
    source:
      'The advisor’s estimate of how much of real use this kind of question stands for. It starts from a typical mix (a single total 10%, a slice 20%, time intelligence 15%, a ratio 15%, a distinct count 10%, many dimensions 30%, DirectQuery 5%) and adjusts it to the model. It is not measured.',
    how: `${formatPct(input.weight * 100)}: this pattern’s weight, scaled so the weights of the plan add up to 100%. It runs ${plural(input.executions, 'time', 'times')}: the plan’s budget of runs shared out by weight, at least once each.`,
  };
}

/** How many tables and columns a pattern names. */
export function explainPatternReach(input: { tables: number; columns: number }): Explanation {
  return {
    kind: 'calculated',
    what: 'Tables and columns named',
    source: 'The DAX of the pattern, shown below it.',
    how: `The distinct tables (${formatInt(input.tables)}) and columns (${formatInt(input.columns)}) the query names. A deep question names at least 3 tables and 4 columns.`,
  };
}

/** The totals at the foot of a probe plan. */
export function explainProbeTotals(input: { repeats: number; total: number; patterns: number }): Explanation {
  return {
    kind: 'calculated',
    what: 'Total executions',
    source: 'The advisor’s plan, which runs only if you approve it.',
    how: `${plural(input.patterns, 'pattern', 'patterns')} × ${formatInt(input.repeats)} runs each, on average = ${formatInt(input.total)} test queries. Each one uses capacity.`,
    note: `A plan holds at most ${MAX_PROBE_EXECUTIONS} test queries.`,
  };
}

/** The table of test query costs by type. */
export function explainProbeTiers(): Explanation {
  return {
    kind: 'measured',
    what: 'Test query costs by type',
    source: 'The Capacity Metrics app, read back after the run.',
    how: 'Runs: how many test queries of this type ran. Mean: their average cost in CU-seconds. Range: the cheapest and the costliest.',
  };
}

/** The complexity score of a model. */
export function explainComplexity(score: number): Explanation {
  return {
    kind: 'calculated',
    what: `Complexity ${formatInt(score)} of 100`,
    source: 'The model’s structure, read through Fabric IQ: storage modes, table sizes, relationships, measures, calculated objects and security.',
    how: 'Points for six areas, each with a cap (storage mode 30, table size 20, relationships 18, measures 22, calculated objects 6, security 5), added up and limited to 100. “Why this score” lists the points of this model.',
    note: 'A ranking aid, not a CU figure: it does not set the cost of a query.',
  };
}

/** The structure facts that raise a model's score. */
export function explainRiskFlags(): Explanation {
  return {
    kind: 'measured',
    what: 'Risk flags',
    source: 'The model’s metadata, read through Fabric IQ: storage modes, relationships, measures and security.',
    how: 'Each flag names a feature that tends to make queries dearer (DirectQuery tables, many-to-many or bidirectional relationships, row-level security…) and the count that was found. They raise the complexity score; none is a CU figure.',
  };
}

/** The counts the advisor read from the model. */
export function explainProfileFacts(): Explanation {
  return {
    kind: 'measured',
    what: 'What was read from the model',
    source: 'The model’s metadata, read through Fabric IQ, and a row count per table. Nothing is changed in the model.',
    how: 'Counts of tables, columns, measures and relationships, row counts (COUNTROWS per table) and, when the measures are readable, patterns found in their DAX.',
  };
}

/** The outcome counts of a finished run of test queries. */
export function explainProbeOutcome(input: { executed: number; failed: number; skipped: number }): Explanation {
  return {
    kind: 'measured',
    what: 'Outcome of the run',
    source: 'This app: it counts each approved test query as it runs.',
    how: `Ran ${formatInt(input.executed)}: queries that completed. Failed ${formatInt(input.failed)}: queries the model refused or that returned an error. Skipped ${formatInt(input.skipped)}: planned queries that did not run because the run was stopped.`,
  };
}

/** A change the advisor proposes to the plan. */
export function explainPatch(): Explanation {
  return {
    kind: 'calculated',
    what: 'Proposed change',
    source: 'The advisor’s proposal, from what it read ({source}, the model’s profile, test queries) and from what you asked.',
    how: 'Each line shows the value it would set. The app keeps every value within the planner’s limits and changes the plan only when you press Apply.',
    note: 'The figures are the advisor’s, not a measurement of their own: the evidence level beside it says how well they rest on measurements.',
  };
}

/** The tables and measures the advisor can see. */
export function explainOutline(input: { tables: number; measures: number }): Explanation {
  return {
    kind: 'measured',
    what: 'What the advisor can see',
    source: 'The model’s metadata, read through Fabric IQ.',
    how: `${plural(input.tables, 'table', 'tables')} and ${plural(input.measures, 'measure', 'measures')}. The advisor writes the test queries from these names only.`,
  };
}
