/** The Calibrate tab: what measuring the admin's own questions does, and what its figures are. */
import type { ProbeCostsCard } from '@/lib/advisor/tools';
import { formatPrecision } from '@/lib/planner/format';

import { cuText, plural } from './text';
import type { Explanation } from './types';

/** How the figure the plan takes is worked out from the questions. */
export function explainQuestionsAverage(costs: Pick<ProbeCostsCard, 'averageCuSeconds' | 'medianCuSeconds' | 'p95CuSeconds' | 'queries' | 'precisionPct' | 'source'>): Explanation {
  const events = costs.source === 'events';
  return {
    kind: 'measured',
    what: 'Cost of a query',
    source: events
      ? 'Your questions, each as the query the advisor wrote and you approved, run once on the model as the app owner, then matched one by one to the operation the capacity recorded for it, in the capacity events of the Fabric Platform Monitoring accelerator.'
      : 'Your questions, each as the query the advisor wrote and you approved, run once on the model as the app owner, then read back from the Capacity Metrics app.',
    how: `${plural(costs.queries, 'question', 'questions')} measured: the average of what each one cost is ${cuText(costs.averageCuSeconds)}, the median ${cuText(costs.medianCuSeconds)} and the 95th percentile ${cuText(costs.p95CuSeconds)}. Every question counts the same.${
      typeof costs.precisionPct === 'number' ? ` The average is good to about ${formatPrecision(costs.precisionPct)}: that is how far another set of questions like yours could come out from it.` : ' Too few questions were measured to tell how steady the average is.'
    }`,
    note: 'The advisor writes the DAX the way a Fabric data agent would, but it is not your data agent: what the agent really sends can differ, and what it costs in tokens is counted apart (step 4). The queries ran as one user, the app owner, once each: row-level security, cache sharing and many users at once are not represented. Take the figure as a measured starting point, and confirm it against what your data agent’s queries cost once it runs for real users.',
  };
}

/** What the measurement of the questions is made of, and what it leaves out. */
export function explainQuestionsLimits(): Explanation {
  return {
    kind: 'assumed',
    what: 'What this measures',
    source: 'How the Calibrate tab works.',
    how: 'The advisor reads your model and writes one read-only DAX query for each question. You approve them, the app runs each once and reads what the capacity recorded for it. The average of those costs is the cost of a query in your plan.',
    note: 'It does not measure how many queries your data agent sends for a question (that stays the “Queries per question” assumption), what the agent costs in tokens, row-level security or many users at once.',
  };
}

/** Why one measurement takes so few questions, so short. */
export function explainQuestionLimits(maxQuestions: number, maxCharacters: number): Explanation {
  return {
    kind: 'assumed',
    what: 'How many questions, how long',
    source: 'A limit of this planner, not of Fabric.',
    how: `The advisor writes the DAX of every question in one plan, and a plan holds ${maxQuestions} queries at most. A question of up to ${maxCharacters} characters keeps the whole list inside the advisor’s message. Repeats (the same question twice, whatever the capitals) count once.`,
    note: 'Questions beyond the limit are left out. Each measurement replaces the previous one: the plan takes the cost of the last, it does not add measurements up.',
  };
}

/** What one question cost, from the row of the list. */
export function explainQuestionCost(input: { id: string; cuSeconds: number; source: 'events' | 'capacity-metrics' | undefined }): Explanation {
  return {
    kind: 'measured',
    what: `Cost of question ${input.id}`,
    source:
      input.source === 'capacity-metrics'
        ? 'The query the advisor wrote for it, run once by the app as the app owner, and read back from the Capacity Metrics app.'
        : 'The query the advisor wrote for it, run once by the app as the app owner, and matched by time to the operation the capacity recorded for it, in the capacity events of the accelerator.',
    how: `${cuText(input.cuSeconds)}: the CU-seconds the capacity recorded for that operation.`,
    note: 'A query lighter than about 16 ms is not recorded as an operation, so a very light question can have no cost.',
  };
}

/** Why some of the questions have no cost, and what the average does about them. */
export function explainQuestionsLeftOut(input: { asked: number; measured: number }): Explanation {
  return {
    kind: 'calculated',
    what: 'Questions without a cost',
    source: 'Your list, the plan the advisor wrote and what the capacity recorded.',
    how: `${plural(input.asked, 'question', 'questions')} given, ${plural(input.measured, 'cost', 'costs')} read: ${plural(input.asked - input.measured, 'question has', 'questions have')} none. A question has no cost when the model cannot answer it, its query failed, it was not run, or the capacity recorded no operation for it (too light to be recorded, or not matched).`,
    note: 'They are left out of the average, which is over the questions that have a cost.',
  };
}
