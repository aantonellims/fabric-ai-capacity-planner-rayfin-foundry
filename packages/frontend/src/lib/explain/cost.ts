/**
 * Step 4: what a DAX query and a data agent question cost. Each builder follows the code that makes the figure
 * (`calibrationFor`, `costFor`, `tokenCuSeconds`, `rlsFactor`), so the words and the arithmetic cannot differ.
 */
import type { ProbeCostsCard } from '@/lib/advisor/tools';
import { DEFAULT_SOURCE } from '@/lib/advisor/baseline/sources';
import type { BaselineSourceId } from '@/lib/advisor/baseline/types';
import {
  AGENT_OPERATION,
  BURST_COST_RATIO,
  BURST_FACTOR,
  BURST_MIN_QUERIES,
  BURST_SHARE,
  MIN_AGENT_REQUESTS,
  MIN_P95_DAYS,
  MIN_QUERIES,
  QUERY_OPERATION,
  XMLA_OPERATION,
  type AgentUse,
  type Burst,
  type Calibration,
  type CostBasis,
  type DayFigures,
  type Outcomes,
} from '@/lib/flow/history';
import { formatOffset } from '@/lib/flow/time';
import { METHOD_NAME, measuredLine, precisionSentence } from '@/lib/planner/agent-basis';
import { TOKEN_CU_SECONDS_PER_1K } from '@/lib/planner/constants';
import { DAX_TAIL, DEFAULT_RLS_EXTRA_PCT, MAX_RLS_EXTRA_PCT, daxMean, rlsFactor } from '@/lib/planner/dax-cost';
import { measuredDayText } from '@/lib/planner/measurement';
import { formatInt, formatQueryCu } from '@/lib/planner/format';
import { DEFAULT_QUERIES_PER_QUESTION } from '@/lib/planner/scenario';
import { tokenCuSeconds } from '@/lib/planner/profiles';
import type { AgentMeasured } from '@/lib/planner/types';

import { countText, cuText, dayText, momentText, percent, plural, totalText, utcDayText } from './text';
import type { Explanation } from './types';

/** The script that measures what a data agent costs: documented in docs/measuring-data-agents.md. */
export const MEASURE_SCRIPT = 'scripts/measure-data-agent.mjs';
export const MEASURE_DOC = 'docs/measuring-data-agents.md';

/**
 * Why the tokens of a run are not enough to size a data agent. A run reports the tokens of the calls it shows; the
 * calls it does not show are billed all the same. Measured in a lab, the reported tokens came to about a tenth of what
 * the capacity billed for the same questions, so a cost worked out from them understates the real one.
 */
export const TOKEN_BASIS_WARNING =
  'The tokens a run reports leave out most of the billed calls (measured in a lab: about a tenth of the billed CU-s), so this basis understates the cost.';

/** What to do instead of relying on the tokens. */
export const MEASURE_ADVICE = `Measure the agent itself with ${MEASURE_SCRIPT} (see ${MEASURE_DOC}): that is the way to size it.`;

/** The days a FUAM figure is limited to (the days picked in step 2), when it is. */
type Scope = NonNullable<Calibration['dax']['scope']>;

/** "the day you picked", "the days you picked". */
const pickedDays = (scope: Scope) => (scope.picked === 1 ? 'the day you picked' : 'the days you picked');

/** The days a figure is read over, as a phrase: the days picked in step 2 when it was limited to them, else every day of the history. */
export function overDays(dax: { scope?: Scope } | undefined, days: number): string {
  return dax?.scope ? `on ${pickedDays(dax.scope)} in step 2 (${dax.scope.label})` : `over the last ${plural(days, 'day', 'days')}`;
}

/** Where queries were seen, for the line that says how many: "in the last 14 days", or "on the days you picked in step 2 (Thu 12 Nov)". */
export function seenIn(dax: { scope?: Scope } | undefined, days: number): string {
  return dax?.scope ? `on ${pickedDays(dax.scope)} in step 2 (${dax.scope.label})` : `in the last ${plural(days, 'day', 'days')}`;
}

/** How many of the days have queries that ran (a day of operations that never started is a row, but holds no query). */
const daysWithQueries = (rows: readonly DayFigures[] | undefined) => (rows ?? []).filter((row) => row.operations > 0).length;

/** A day picked is on the admin's clock and FUAM's days are UTC days: each is matched to the UTC day with the same date. */
export function utcMatch(offsetHours: number): string {
  if (offsetHours === 0) return 'Your clock is UTC, so a day you picked is the UTC day with the same date.';
  const shared = Number((24 - Math.min(Math.abs(offsetHours), 24)).toFixed(2));
  return `FUAM keeps its totals by UTC day and your clock is ${formatOffset(offsetHours)}, so a day you picked is matched to the UTC day with the same date: the two share ${shared} of their 24 hours.`;
}

/**
 * What the figures are made of when they are limited to the days picked in step 2: which days, how many held queries, how a
 * day and several days make the average, and what is left out. Empty when the figures are over every day.
 */
export function explainScope(dax: Calibration['dax']): string {
  const scope = dax.scope;
  if (!scope) return '';
  const used = daysWithQueries(dax.days);
  const held = used === scope.picked ? (scope.picked === 1 ? ', with queries' : ', all with queries') : `, ${formatInt(used)} of them with queries`;
  return [
    `Days used: ${pickedDays(scope)} in step 2 (${scope.label}${held}), so the cost of a query describes the same days as the load.`,
    utcMatch(scope.offsetHours),
    'With one day the average is that day’s CU-s ÷ its queries; with several days it is all their CU-s ÷ all their queries, so a busier day weighs more. A day without queries adds nothing.',
    'Only whole days can be picked, so today so far is not in them: read all days to include it.',
  ].join(' ');
}

/** Why there is no P95 by day, when the days are too few for one (it is read from the days’ averages); null when there is one or nothing to say. */
export function p95Missing(dax: Calibration['dax']): string | null {
  if (dax.grain !== 'day' || dax.p95 !== null || dax.queries === 0) return null;
  const held = daysWithQueries(dax.days);
  return `P95 by day is not offered: it is the 95th percentile of the days’ averages and needs at least ${MIN_P95_DAYS} days with queries, and ${dax.scope ? 'the days you picked have' : 'the history has'} queries on ${plural(held, 'day', 'days')}. With so few days it would be hardly more than the costliest of them.`;
}

/** Where one model's average cost of a query comes from. `none`: nobody measured or typed it, so the plan holds nothing. */
export type DaxKind = 'history' | 'probes' | 'measurement' | 'own' | 'none';

export function explainQueryCost(input: {
  kind: DaxKind;
  /** Which figure of the history the plan holds, when it holds one. */
  basis?: CostBasis;
  dax?: Calibration['dax'];
  days: number;
  thin?: boolean;
  /** Where the history was read from. FUAM keeps a total per day, the Capacity Metrics app each hour. */
  source?: BaselineSourceId;
  /** The probes were the admin's own questions, not test queries. */
  questions?: boolean;
  /** A measurement of the data agent set the figure: how many questions it was made from, and the day. */
  measurement?: { questions: number; measuredOn: string };
}): Explanation {
  const { kind, dax, days } = input;
  const basis = input.basis ?? 'average';
  const fuam = (input.source ?? DEFAULT_SOURCE) === 'fuam';

  if (kind === 'measurement') {
    const m = input.measurement;
    return {
      kind: 'measured',
      what: 'Cost of a query',
      source: `A measurement of your data agent${m ? ` (${plural(m.questions, 'question', 'questions')}, ${measuredDayText(m.measuredOn)})` : ''}: the file that ${MEASURE_SCRIPT} wrote, which reads what each question cost from the capacity events of the accelerator.`,
      how: 'The CU-seconds of the DAX queries the questions ran, divided by their number. The queries per question is the mean of what the questions ran (a question that ran none counts as one, with the DAX of a question kept).',
      note: 'The questions were asked one at a time, by one person, on a model that was warm: row-level security, many users at once and the cost of a model that sat idle are not in them. Your own questions (Calibrate tab) or the model’s history can replace it.',
    };
  }

  if (kind === 'history' && dax) {
    const reads = basis === 'xmla' ? XMLA_OPERATION : basis === 'reads' ? `${QUERY_OPERATION} and ${XMLA_OPERATION}` : QUERY_OPERATION;
    const where = fuam
      ? `FUAM: the ${reads} operations of this model that ran ${overDays(dax, days)}, as a total for each day (every kind of traffic: reports, applications, people, tests and AI alike).`
      : `The Capacity Metrics app: the ${QUERY_OPERATION} operations of this model over the last ${plural(days, 'day', 'days')}, from its hourly table (every kind of traffic: reports, XMLA, tests and AI alike).`;
    let how: string;
    switch (basis) {
      case 'p95':
        how =
          dax.p95 === null
            ? 'The cost that 95 in 100 queries do not exceed.'
            : dax.grain === 'day'
              ? `An estimate: FUAM keeps the number and the total cost of the queries of each day, not each query. Taking every query at the average of its day, 95% of the queries ran on days that averaged ${cuText(dax.p95)} or less. A single query can cost far more than its day’s average.`
              : dax.p95Exact
                ? `The query that 95 in 100 do not exceed, read off the costly queries the app lists one by one: ${cuText(dax.p95)}.`
                : `An estimate: Fabric reports the number and the total cost of the queries of each hour, not each query. Taking every query at the average of its hour, 95% of the queries ran in hours at or under ${cuText(dax.p95)}.`;
        break;
      case 'heaviest':
        how = !dax.heaviest
          ? 'The costliest query seen.'
          : dax.heaviest.single
            ? `The costliest single query in the app's item history, started ${momentText(dax.heaviest.atUtc)}: ${cuText(dax.heaviest.cuSeconds)}.`
            : `The costliest hour, ${momentText(dax.heaviest.atUtc)}, averaged ${cuText(dax.heaviest.cuSeconds)} a query.`;
        break;
      case 'xmla':
      case 'reads': {
        const figures = basis === 'xmla' ? dax.xmla : dax.reads;
        how = figures
          ? `${totalText(figures.cuSeconds)} CU-s ÷ ${plural(figures.operations, 'read', 'reads')} = ${figures.mean === null ? 'n/a' : cuText(figures.mean)}.${rejectedClause(figures.outcomes)}`
          : 'Not read.';
        break;
      }
      default:
        how = `${totalText(dax.cuSeconds)} CU-s ÷ ${plural(dax.queries, 'query', 'queries')} = ${dax.mean === null ? 'n/a' : cuText(dax.mean)}.${rejectedClause(dax.outcomes)}${dax.withoutUser ? ` The ${plural(dax.withoutUser.operations, 'operation', 'operations')} with no user are not counted.` : ''}`;
    }
    const what =
      basis === 'average'
        ? 'Cost of a query'
        : basis === 'xmla'
          ? 'Cost of an XMLA read'
          : basis === 'reads'
            ? 'Cost of an interactive read'
            : `Cost of a query, “${basisName(basis, dax)}”`;
    return {
      kind: 'measured',
      what,
      source: where,
      how,
      note: input.thin
        ? `Only ${plural(dax.queries, 'query', 'queries')}: too few to rely on (at least ${MIN_QUERIES} are needed).${dax.scope ? ' Pick more days in step 2, or read all the days, for a larger sample.' : ''}`
        : fuam
          ? `${dax.scope ? `${explainScope(dax)}\n\n` : ''}Every operation of the kind that ran counts, whoever sent it. Reports, REST calls, people and a data agent’s DAX are ${QUERY_OPERATION} operations; Excel, SSMS, DAX Studio, notebooks and other tools that use the XMLA endpoint leave ${XMLA_OPERATION}. FUAM adds them up by day, so it cannot tell AI-written queries from the others, nor take out the service’s load of an idle model: the history only approximates what AI-generated DAX costs. ${REPEAT_NOTE} Your own questions measure that better.`
          : `The history mixes every kind of traffic on the model, so it only approximates what AI-generated DAX costs. ${REPEAT_NOTE} Test queries or your own questions measure that better.`,
    };
  }
  if (kind === 'probes' && input.questions) {
    return {
      kind: 'measured',
      what: 'Cost of a query',
      source: 'Your own questions, each as the query the advisor wrote and you approved, run once on the model as the app owner, then read back from the capacity: the cost of each query from the capacity events of the accelerator, or the CU-seconds of the hours they ran in from the Capacity Metrics app.',
      how: 'The average of what the queries cost, every question counting the same. From the capacity events each query has its own cost.',
      note: 'The advisor writes the DAX the way a Fabric data agent would, but it is not your data agent: what the agent really sends can differ. The queries ran as one user, the app owner: row-level security, cache sharing and many users at once are not represented. “Queries per question” and the data agent’s own cost are not measured here.',
    };
  }
  if (kind === 'probes') {
    return {
      kind: 'measured',
      what: 'Cost of a query',
      source: 'Test queries you approved, run on the model as the app owner, then read back from the capacity: the cost of each query from the capacity events of the accelerator, or the CU-seconds of the hours they ran in from the Capacity Metrics app.',
      how: 'The average of what the test queries cost, with each pattern counted at its weight in the mix of questions. From the capacity events each query has its own cost; from the Capacity Metrics app the hours they ran in give the CU-seconds, less what the model’s other hours usually use, over the test queries that ran.',
      note: 'The test queries ran as one user, the app owner: row-level security, cache sharing and many users at once are not represented.',
    };
  }
  if (kind === 'own') {
    return {
      kind: 'input',
      what: 'Cost of a query',
      source: 'You typed this number, or changed the one the planner had set.',
      how: `The forecast draws each query from a range around it: most are cheaper, a few cost many times more (a costly query, 1 in 20, is ${DAX_TAIL} times the median), and the average of the draws is this number.`,
    };
  }
  return {
    kind: 'input',
    what: 'Cost of a query',
    source: 'Not measured yet, and the planner does not guess it: nothing was read from the model’s history, no test queries were run and you typed nothing.',
    how: 'Until there is a figure the forecast stays a preview. Read it from the model’s history, measure it with test queries or your own questions, or type your own number.',
    note: fuam
      ? 'The cost of a DAX query depends on your model and cannot be derived from CPU time. FUAM keeps daily totals, so test queries and your own questions need the Capacity Events accelerator.'
      : 'The cost of a DAX query depends on your model and cannot be derived from CPU time. Measure it with test queries or your own questions.',
  };
}

export const BASIS_NAME: Record<CostBasis, string> = {
  average: 'Average',
  p95: 'P95',
  heaviest: 'Heaviest',
  xmla: 'XMLA reads',
  reads: 'All interactive reads',
};

/** The name of a figure as the choice shows it. With FUAM, which keeps a total per day, the P95 is by day. */
export function basisName(basis: CostBasis, dax?: Pick<Calibration['dax'], 'grain'>): string {
  return basis === 'p95' && dax?.grain === 'day' ? 'P95 by day' : BASIS_NAME[basis];
}

/**
 * What is known about a repeated query, measured on 2026-11-17 on an F8 by sending the same AI-style query twice in a
 * row through the REST API to seven models: the repeat cost about the same on six of them, and about 40% less on a
 * very large Direct Lake model once its columns were loaded.
 */
const REPEAT_NOTE =
  'Reports can reuse cached results and the history does not say which queries were answered from a cache, but a repeated query is not free: in a test, the same query sent twice in a row through the REST API cost about the same both times on six of seven models (a very large Direct Lake model was about 40% cheaper once its columns were loaded). Plan on the cost of a query that runs.';

/** What is left out of a count because it never started: the capacity rejected it while throttling, or it was invalid. */
function rejectedClause(outcomes: Outcomes | undefined): string {
  if (!outcomes) return '';
  const never = outcomes.rejected + outcomes.invalid;
  return never > 0 ? ` The ${plural(never, 'operation', 'operations')} that never started (rejected by the capacity, or invalid) ${never === 1 ? 'is' : 'are'} not counted.` : '';
}

/** What each figure of the history is, in a line: the choice of step 4 shows it under each, and the tip repeats it. */
export function basisLine(basis: CostBasis, dax: Calibration['dax']): string {
  switch (basis) {
    case 'average':
      return `The expected cost: ${totalText(dax.cuSeconds)} CU-s ÷ ${plural(dax.queries, 'query', 'queries')} that ran.`;
    case 'xmla':
      return dax.xmla
        ? `The reads that tools send to the XMLA endpoint (Excel, SSMS, DAX Studio, notebooks, custom code): ${totalText(dax.xmla.cuSeconds)} CU-s ÷ ${plural(dax.xmla.operations, 'read', 'reads')}.`
        : '';
    case 'reads':
      return dax.reads
        ? `Queries and XMLA reads together, all that read the model: ${totalText(dax.reads.cuSeconds)} CU-s ÷ ${plural(dax.reads.operations, 'read', 'reads')}.`
        : '';
    case 'p95': {
      const lead =
        dax.grain === 'day'
          ? '95 in 100 queries ran on a day that averaged this or less: an estimate, as FUAM keeps a total per day and not each query.'
          : dax.p95Exact
            ? '95 in 100 queries cost this or less.'
            : 'About 95 in 100 queries cost this or less: an estimate, as Fabric reports each hour and not each query.';
      if (dax.p95 === null || dax.mean === null) return lead;
      return dax.p95 >= dax.mean ? `${lead} Above the average: a cautious plan.` : `${lead} Below the average, which a few costly queries pull up.`;
    }
    case 'heaviest':
      if (!dax.heaviest) return '';
      return dax.heaviest.single
        ? `The costliest query seen (${momentText(dax.heaviest.atUtc)}). A worst case: every query of every question costs this much.`
        : `The costliest hour (${momentText(dax.heaviest.atUtc)}) averaged this per query. A worst case: every query of every question costs this much.`;
  }
}

/** The line under the cost field: where the figure the plan holds comes from, whichever of the history's figures it is. */
export function historyLine(basis: CostBasis, dax: Calibration['dax'], days: number, source: BaselineSourceId = DEFAULT_SOURCE): string {
  const place = source === 'fuam' ? 'FUAM' : 'the Capacity Metrics app';
  // Limited to the days picked in step 2: they are said after the place, with how many of them held what is counted.
  const scope = source === 'fuam' ? dax.scope : undefined;
  const counted = basis === 'xmla' ? dax.xmla?.days : basis === 'reads' ? dax.reads?.days : dax.days;
  const held = daysWithQueries(counted);
  const picked = scope ? `${scope.label}${held === scope.picked ? '' : `, ${formatInt(held)} with ${basis === 'xmla' || basis === 'reads' ? 'reads' : 'queries'}`}` : '';
  const where = scope ? `from FUAM, on ${pickedDays(scope)} in step 2: ${picked}` : `from ${place} (last ${days} days)`;
  const from = `on this model, ${where}`;
  switch (basis) {
    case 'p95':
      if (scope && dax.grain === 'day') return `About 95 in 100 of the ${plural(dax.queries, 'query', 'queries')} on this model ran on a day that averaged this or less (an estimate by day), ${where}.`;
      return dax.grain === 'day'
        ? `About 95 in 100 of the ${plural(dax.queries, 'query', 'queries')} ${from} ran on a day that averaged this or less (an estimate by day).`
        : dax.p95Exact
          ? `95 in 100 of the ${plural(dax.queries, 'query', 'queries')} ${from} cost this or less.`
          : `About 95 in 100 of the ${plural(dax.queries, 'query', 'queries')} ${from} cost this or less (an estimate).`;
    case 'heaviest':
      return dax.heaviest?.single === false
        ? `The costliest hour of this model, per query, from ${place} (last ${days} days).`
        : `The costliest query seen on this model, from ${place} (last ${days} days).`;
    case 'xmla':
      return dax.xmla ? `${totalText(dax.xmla.cuSeconds)} CU-s ÷ ${plural(dax.xmla.operations, 'XMLA read', 'XMLA reads')} ${from}.` : `No XMLA reads ${from}.`;
    case 'reads':
      return dax.reads
        ? `${totalText(dax.reads.cuSeconds)} CU-s ÷ ${plural(dax.reads.operations, 'interactive read', 'interactive reads')} ${from}.`
        : `No interactive reads ${from}.`;
    default:
      return `${totalText(dax.cuSeconds)} CU-s ÷ ${plural(dax.queries, 'query', 'queries')} that ran ${from}.`;
  }
}

/** The days a figure covers, as a short span: "11 days, 4 Nov to 17 Nov". */
function spanText(rows: readonly DayFigures[]): string {
  if (rows.length === 0) return '';
  const first = utcDayText(rows[0].day);
  const last = utcDayText(rows[rows.length - 1].day);
  return `${plural(rows.length, 'day', 'days')}, ${first === last ? first : `${first} to ${last}`}`;
}

/** What the figures of the history cover when they are not limited to the days picked in step 2. */
const EVERY_DAY = 'Every day counts here, not only the days picked in step 2, which set the existing load.';

/** The choice of which figure of the history the plan counts: what each is, where the average comes from, and why they differ. */
export function explainBases(dax: Calibration['dax'], days: number): Explanation {
  const byDay = dax.grain === 'day';
  const xmlaEnough = dax.xmla !== undefined && dax.xmla.operations >= MIN_QUERIES && dax.xmla.mean !== null;
  const cautious = dax.p95 !== null || dax.heaviest !== null;
  const never = dax.outcomes ? dax.outcomes.rejected + dax.outcomes.invalid : 0;
  const average = `Average: ${totalText(dax.cuSeconds)} CU-s ÷ ${plural(dax.queries, 'query', 'queries')} that ran = ${dax.mean === null ? 'n/a' : cuText(dax.mean)}, the expected load.`;
  const lines = [
    byDay
      ? `${average} It holds every ${QUERY_OPERATION} operation that ran, whoever sent it, the failed ones and the service’s loads of the model after an idle spell${
          never > 0 ? `; the ${plural(never, 'operation', 'operations')} the capacity rejected never started and are left out` : ''
        }.`
      : average,
    dax.p95 !== null
      ? byDay
        ? `P95 by day: ${cuText(dax.p95)}. 95 in 100 queries ran on a day whose average was this or less (each query is taken at its day’s average).`
        : `P95: 95 in 100 queries cost this or less${dax.p95Exact ? '' : ' (an estimate)'}.`
      : p95Missing(dax),
    dax.heaviest ? `Heaviest: the costliest ${dax.heaviest.single ? 'single query' : 'hour’s average'} seen, a worst case.` : null,
    xmlaEnough && dax.xmla ? `XMLA reads: ${totalText(dax.xmla.cuSeconds)} CU-s ÷ ${plural(dax.xmla.operations, 'read', 'reads')}, for tools that reach the model through the XMLA endpoint.` : null,
    xmlaEnough && dax.reads ? `All interactive reads: ${totalText(dax.reads.cuSeconds)} CU-s ÷ ${plural(dax.reads.operations, 'read', 'reads')}, Query and XMLA together.` : null,
  ].filter((line): line is string => line !== null);

  const differ = byDay
    ? `FUAM adds each day up (see “Day by day”, below), so it cannot take the loads out, nor tell AI-written queries from the others. The forecast adds costs up, so the average is the expected load${
        dax.p95 !== null ? '; P95 by day is a cautious case (the forecast already plans for the busiest day in 20), not what to expect' : ''
      }.`
    : `They are different measures of the same queries, so they differ: the average adds every query up (many near-free queries pull it down, a few costly ones pull it up)${
        cautious ? `, ${dax.p95 !== null && dax.heaviest !== null ? 'P95 and Heaviest look' : dax.p95 !== null ? 'P95 looks' : 'Heaviest looks'} at the costly end` : ''
      }. The forecast adds costs up, so the average is the expected load.${
        cautious
          ? ` It already plans for the busiest day in 20 and lets each query vary widely, so ${
              dax.p95 !== null && dax.heaviest !== null ? 'P95 and Heaviest are cautious cases' : dax.p95 !== null ? 'P95 is a cautious case' : 'Heaviest is a cautious case'
            } that shows how the answer moves if every query cost that much, not what to expect.`
          : ''
      }`;
  const operations = xmlaEnough
    ? `Which to count depends on how the AI tool reaches the model: reports, REST calls and (on the capacity this was built on) a Fabric data agent’s DAX leave ${QUERY_OPERATION}; Excel, SSMS, DAX Studio, notebooks and other XMLA clients leave ${XMLA_OPERATION}.`
    : '';
  const repeats =
    'Plan on the cost of a query that runs: a repeated query is not free (in a test, the same query sent twice in a row cost about the same both times on six of seven models), and the history does not say which queries came from a cache.';
  return {
    kind: 'measured',
    what: 'Which figure the plan counts',
    source: byDay
      ? `{Source}: its daily table of operations: this model’s ${QUERY_OPERATION}${xmlaEnough ? ` and ${XMLA_OPERATION}` : ''} rows ${overDays(dax, days)}${
          dax.days && dax.days.length > 0 ? (dax.scope ? `; ${spanText(dax.days)} with operations` : ` (${spanText(dax.days)} with operations)`) : ''
        }. ${dax.scope ? '' : EVERY_DAY}`.trim()
      : `{Source}: the ${QUERY_OPERATION} operations of this model over the last ${plural(days, 'day', 'days')}${xmlaEnough ? `, and its ${XMLA_OPERATION} rows` : ''}. ${EVERY_DAY}`,
    how: lines.join('\n'),
    note: [dax.scope ? explainScope(dax) : '', differ, operations, repeats].filter((paragraph) => paragraph !== '').join('\n\n'),
    wide: true,
  };
}

/** The days a FUAM figure is added up from, so the average can be checked against FUAM and the P95 by day is not a mystery. */
export function explainDaysBehind(dax: Calibration['dax'], basis: CostBasis, days: number): Explanation {
  const figures = basis === 'xmla' ? dax.xmla : basis === 'reads' ? dax.reads : undefined;
  const rows = (basis === 'xmla' ? dax.xmla?.days : basis === 'reads' ? dax.reads?.days : dax.days) ?? [];
  const operations = basis === 'xmla' ? XMLA_OPERATION : basis === 'reads' ? `${QUERY_OPERATION} and ${XMLA_OPERATION}` : QUERY_OPERATION;
  const ran = rows.reduce((sum, row) => sum + row.operations, 0);
  const never = rows.reduce((sum, row) => sum + row.neverStarted, 0);
  const total = rows.reduce((sum, row) => sum + row.cuSeconds, 0);
  const mean = figures ? figures.mean : dax.mean;
  const lines = [
    `${plural(rows.length, 'day', 'days')} with operations: ${plural(ran, 'operation', 'operations')} ran and ${formatInt(never)} never started.`,
    `${totalText(total)} CU-s ÷ ${formatInt(ran)} that ran = ${mean === null ? 'n/a' : cuText(mean)}.`,
    basis === 'average' || basis === 'p95'
      ? dax.p95 !== null
        ? `P95 by day: the days sorted by their average, each counted for the queries that ran on it; 95% of the queries are reached at ${cuText(dax.p95)}.`
        : `P95 by day needs at least ${MIN_P95_DAYS} days with queries: with fewer it is hardly more than the costliest day.`
      : null,
  ].filter((line): line is string => line !== null);
  return {
    kind: 'measured',
    what: 'The days behind this figure',
    source: `{Source}: its total for each day (UTC) of this model’s ${operations} rows ${overDays(dax, days)}. A day without operations has no row.`,
    how: lines.join('\n'),
    note: `${dax.scope ? `Only the days you picked in step 2 are listed: the other days FUAM holds are not in the figure. ${utcMatch(dax.scope.offsetHours)} ` : ''}Each row is what FUAM holds for that day: the operations that ran, those that never started (rejected by the capacity while it was throttling, or invalid: no cost, left out of the average) and their CU seconds, including the failed operations, which used capacity, and the service’s loads of the model after an idle spell. FUAM only holds the days its pipeline loaded.`,
  };
}

/** The line about the queries of a model that never started, which are left out of every figure. */
export function explainOutcomes(dax: Calibration['dax'], days: number): Explanation {
  const o = dax.outcomes;
  return {
    kind: 'measured',
    what: 'Queries that never started',
    source: `FUAM’s total per day for this model ${overDays(dax, days)}: how many ${QUERY_OPERATION} operations succeeded, failed, were cancelled, were rejected or were invalid.`,
    how: o
      ? `${plural(o.requested, 'operation', 'operations')}: ${formatInt(o.executed)} ran (${formatInt(o.failed)} failed, ${formatInt(o.cancelled)} cancelled), ${formatInt(o.rejected)} rejected, ${formatInt(o.invalid)} invalid. The average is over the ones that ran: ${totalText(dax.cuSeconds)} CU-s ÷ ${formatInt(o.executed)} = ${dax.mean === null ? 'n/a' : cuText(dax.mean)}.`
      : 'Not read.',
    note: 'Fabric documents a rejected operation as one that never started: the capacity turned it away while it was throttling interactive requests, so it cost nothing, and counting it would pull the average down. Failed and cancelled operations did run, and failed ones count when Fabric decides whether the capacity is overloaded, so they stay in. A rejection is also a signal: the capacity was already refusing queries.',
  };
}

/**
 * The smallest cost the history records for one operation: Fabric times an operation in steps of about 16 ms and
 * records only those that last at least one step, at about 16 CU-s per second. Read on 2026-11-17 on an F8 from
 * about 1,300 queries sent one by one, in classes from `ROW(1)` to a 2-second CPU loop, against the Capacity Metrics
 * app's hourly and per-user tables: every recorded operation cost 0.256 CU-s or more, and a query of 20 ms or more was
 * always recorded.
 */
export const METERING_FLOOR_CU = 0.256;
/** An average within a third of the floor is made mostly of operations of that smallest size. */
const NEAR_FLOOR = 1.35;

/** Whether an average CU-s per operation sits at the smallest cost recorded, so the typical query is lighter still. */
export function atMeteringFloor(mean: number | null): boolean {
  return mean !== null && mean > 0 && mean <= METERING_FLOOR_CU * NEAR_FLOOR;
}

/** What an operation is in the history: queries lighter than one metering step are not counted, and model loads are. */
export function explainCounting(dax: Calibration['dax'], days: number): Explanation {
  const floor = atMeteringFloor(dax.mean);
  return {
    kind: 'measured',
    what: 'What counts as an operation in the history',
    source: `{Source}: the ${QUERY_OPERATION} operations of this model ${overDays(dax, days)} and the CU seconds they cost.`,
    how:
      dax.mean === null
        ? 'Nothing to divide yet.'
        : `${totalText(dax.cuSeconds)} CU-s ÷ ${plural(dax.queries, 'operation', 'operations')} = ${cuText(dax.mean)}.${
            floor
              ? ` That is close to the smallest cost recorded for one operation (about ${cuText(METERING_FLOOR_CU)}), so most of this model’s queries are lighter than the average suggests.`
              : ''
          }`,
    note:
      'Fabric times an operation in steps of about 16 ms and records only those that last at least one step. A lighter query is not counted as an operation, but its small cost is in the total, in proportion: the total CU seconds is right, and CU-s ÷ operations is a ceiling for what a typical query costs, not an exact figure. ' +
      `Each recorded operation costs at least ${cuText(METERING_FLOOR_CU)} (one step), and a heavier one about 16 CU-s for each second it uses the CPU. In a test on an F8, with AI-style DAX sent to seven models, the history counted 70% of the queries sent (about a quarter of the trivial ones, half of those on small import models, 75% to 85% on larger ones), so CU-s ÷ operations came out 1.2 to 1.3 times the cost of a query on the larger models, 1.6 to 2 times on the small ones and 2 to 5 times for trivial queries. Plan on it as a ceiling; test queries or your own questions measure what AI questions really cost. ` +
      'The service also loads a model that has been idle before it answers: that is a Query operation too, by the user “Power BI Service”, and it cost up to about 11 CU-s on the models tested, about the same each time for a model. It sits in the same row as the queries people ran, so on a model that is rarely used the loads can be most of its CU seconds, and on a busy one they are rare (on one model of the capacity this was built on, 50 loads of about 4.6 CU-s made 61% of its CU seconds over 14 days, while each of the 331 queries people ran cost 0.45 CU-s). FUAM adds each day up and cannot separate them; the Capacity Metrics app lists them under the user “Power BI Service”. ' +
      'CU seconds follow the time a query uses the CPU, not the time it waits: a first query that waited several seconds for a model to load still cost less than 3 CU-s.',
    wide: true,
  };
}

/** The line about the XMLA reads of a model, which the plan counts only when asked. */
export function explainXmla(dax: Calibration['dax'], days: number): Explanation {
  const x = dax.xmla;
  return {
    kind: 'measured',
    what: 'XMLA reads',
    source: `FUAM’s total per day for this model ${overDays(dax, days)}: its ${XMLA_OPERATION} rows.`,
    how: x
      ? `${totalText(x.cuSeconds)} CU-s ÷ ${plural(x.operations, 'read', 'reads')} = ${x.mean === null ? 'n/a' : cuText(x.mean)}${x.usersPerDay !== undefined ? `, by at most ${plural(x.usersPerDay, 'user', 'users')} a day` : ''}.`
      : 'None.',
    note:
      'Microsoft lists XMLA read as an operation of its own, interactive like Query: “XMLA read operations initiated by the user, for queries and discoveries”. They are left by the tools that connect to the model’s XMLA endpoint: Excel (Analyze in Excel and live connections), SSMS, DAX Studio, Tabular Editor, notebooks and custom code. A read can be a metadata call as well as a query, and FUAM cannot say which, so a read is not always a DAX query.\n\n' +
      'Which operation an AI tool leaves depends on how it connects. On the capacity this was built on, REST calls and a Fabric data agent’s DAX were Query operations (in the two busiest hours of one data agent, 142 of its operations came with 1,103 Query operations and 5 XMLA reads on its model). Microsoft’s documentation says a data agent reaches the model through its XMLA endpoint, so check what yours leaves. ' +
      `The plan counts ${QUERY_OPERATION} unless you choose “XMLA reads” or “All interactive reads” in “Plan with”.`,
    wide: true,
  };
}

/** The line about the operations with no user that are left out of the figures. */
export function explainWithoutUser(dax: Calibration['dax'], days: number): Explanation {
  const without = dax.withoutUser;
  return {
    kind: 'measured',
    what: 'Operations with no user',
    source: `The Capacity Metrics app’s daily item history for this model over the last ${plural(days, 'day', 'days')}: its ${QUERY_OPERATION} rows with no user name.`,
    how: without
      ? `${plural(without.operations, 'operation', 'operations')} with no user, ${totalText(without.cuSeconds)} CU-s in all, are not counted. The figures are over the other ${plural(dax.queries, 'query', 'queries')} and their ${totalText(dax.cuSeconds)} CU-s.`
      : 'None.',
    note: 'The hourly table counts them as queries, but they carry no user name, so the app cannot tie them to a person or to an agent acting for one. They cost next to nothing, and counted they would pull the average down. Why they have no user is not recorded: they may be answers from a cache or work the service started, and the app has no cache flag to tell which. A cached answer that the app attributes to a user is still counted, so the average can sit below what a query that runs costs: AI-written queries repeat less than report queries. Work the service starts under its own name, such as loading an idle model, is not left out: it is labelled “Power BI Service”, costs real CU seconds and stays in the figures. Test queries or your own questions measure that better. Only the days the window holds whole are read, so a part-day at the start is not deducted.',
  };
}

/** The line about the costly queries the item history lists one by one. */
export function explainHeavy(dax: Calibration['dax']): Explanation {
  const heavy = dax.heavy;
  return {
    kind: 'measured',
    what: 'Costly queries',
    source: 'The Capacity Metrics app’s item history, which lists the operations costing about 2.7 CU-s or more one by one (at most 150,000 rows for a whole capacity).',
    how: heavy
      ? `${plural(heavy.count, 'listed query', 'listed queries')} ÷ ${plural(dax.queries, 'query', 'queries')} on the model = ${percent(heavy.count / Math.max(dax.queries, 1))}. Their ${totalText(heavy.cuSeconds)} CU-s ÷ the model’s ${totalText(dax.cuSeconds)} CU-s = ${percent(heavy.cuSeconds / Math.max(dax.cuSeconds, 1e-9))}.`
      : 'Not read.',
    note: heavy
      ? `The cheapest listed costs ${cuText(heavy.min)}: cheaper queries are not listed, so this says how heavy the heaviest queries are, not how many queries there were.${heavy.complete ? '' : ' The list was cut at the read limit, so the count and the total are lower bounds.'}`
      : undefined,
  };
}

/** The note about queries that ran together and drag the average away from what a query usually costs. */
export function explainBurst(burst: Burst, days: number, scope?: Scope): Explanation {
  const share = `${percent(burst.share)} of all of them, at ${cuText(burst.meanInside)} each; the other ${formatInt(burst.outsideQueries)} cost ${cuText(burst.meanOutside)} each.`;
  if (burst.unit === 'day') {
    const when = burst.hours === 1 ? `${dayText(burst.fromUtc)} alone holds` : `${plural(burst.hours, 'day', 'days')} from ${dayText(burst.fromUtc)} hold`;
    return {
      kind: 'measured',
      what: 'Queries that ran on few days',
      source: `FUAM’s total per day for this model ${overDays({ scope }, days)}.`,
      how: `A day counts when it has at least ${BURST_MIN_QUERIES} queries and ${BURST_FACTOR} times those of a usual day. Here ${when} ${formatInt(burst.queries)} queries, ${share}`,
      note: `It is noted only when it holds at least ${percent(BURST_SHARE)} of the queries and costs a query at least ${BURST_COST_RATIO} times more (or less) than the rest. FUAM keeps a total per day, so it cannot say what ran or when in the day: it may be a test script or a one-off load, or real use that changed. It has nothing to do with Fabric’s “bursting”: a query costs the same CU-seconds whenever it runs.`,
    };
  }
  return {
    kind: 'measured',
    what: 'Queries that ran together',
    source: `The Capacity Metrics app’s hourly table for this model over the last ${plural(days, 'day', 'days')}.`,
    how: `An hour counts when it has at least ${BURST_MIN_QUERIES} queries and ${BURST_FACTOR} times those of a usual hour. Here ${plural(burst.hours, 'hour', 'hours')} from ${dayText(burst.fromUtc)} hold ${formatInt(burst.queries)} queries, ${share}`,
    note: `It is noted only when it holds at least ${percent(BURST_SHARE)} of the queries and costs a query at least ${BURST_COST_RATIO} times more (or less) than the rest. It is often a test script, not real use. It has nothing to do with Fabric’s “bursting”: a query costs the same CU-seconds whenever it runs.`,
  };
}

/** How many queries a question runs. `measured`: a measurement of the data agent set it. */
export function explainQueriesPerQuestion(value: number, options: { measured?: boolean } = {}): Explanation {
  if (options.measured) {
    return {
      kind: 'measured',
      what: 'Queries per question',
      source: `A measurement of your data agent: the mean of the DAX queries its questions ran, read from the capacity events of the accelerator by ${MEASURE_SCRIPT} (${MEASURE_DOC}).`,
      how: 'The forecast draws it at random for each question: 1 query plus a random number of extra ones that averages one less than this. A question that ran no query counts as one: when most did, the DAX of a question is kept as measured, as the cost of a query.',
      note: 'The questions were asked one at a time, by one person. Type another number to plan with it: it is then yours, and the measurement no longer stands behind it.',
    };
  }
  const untouched = value === DEFAULT_QUERIES_PER_QUESTION;
  return {
    kind: untouched ? 'assumed' : 'input',
    what: 'Queries per question',
    source: untouched
      ? `A starting assumption of ${DEFAULT_QUERIES_PER_QUESTION}. Nothing in {source} says how many queries one question causes. Checked on one data agent: a question made one call to its tool, and that call ran a few DAX queries. How many varies from agent to agent, so this figure is yours to set for your own agent.`
      : `You set it (the planner starts from ${DEFAULT_QUERIES_PER_QUESTION}).`,
    how: 'The forecast draws it at random for each question: 1 query plus a random number of extra ones that averages one less than this.',
    note: `Your own questions measure it on a model (Calibrate tab), and ${MEASURE_SCRIPT} measures it for one data agent (${MEASURE_DOC}).`,
  };
}

/** The DAX cost of one question, from the two numbers above it. */
export function explainQuestionDax(input: { queries: number; mean: number; rlsExtraPct?: number }): Explanation {
  const factor = rlsFactor(input.rlsExtraPct);
  const secured = input.rlsExtraPct !== undefined && input.rlsExtraPct > 0;
  return {
    kind: 'calculated',
    what: 'DAX cost of a question',
    source: 'The two numbers above: the cost of a query and the queries a question runs.',
    how: `${countText(input.queries)} ${input.queries === 1 ? 'query' : 'queries'} × ${cuText(input.mean)}${secured ? ` × ${countText(factor)} for row-level security` : ''} = about ${cuText(input.mean * input.queries * factor)}.`,
    note: 'The forecast draws every query around its average, so a day’s total varies; the average of the draws is this figure.',
  };
}

/** The extra cost the plan holds for row-level security. */
export function explainRls(rlsExtraPct: number): Explanation {
  const untouched = rlsExtraPct === DEFAULT_RLS_EXTRA_PCT;
  return {
    kind: untouched ? 'assumed' : 'input',
    what: 'Extra cost with row-level security',
    source: untouched
      ? `The planner’s default of ${DEFAULT_RLS_EXTRA_PCT}%. No figure is published: the filters of a role join the tables they touch into every query, and what that costs depends on the filter, the size of the tables and the cache. {Source} records no cost per role.`
      : `You set it (the planner starts from ${DEFAULT_RLS_EXTRA_PCT}%).`,
    how: `Every query is planned at ${countText(rlsFactor(rlsExtraPct))} times its cost: 1 + ${rlsExtraPct}% ÷ 100. The most the planner accepts is ${MAX_RLS_EXTRA_PCT}%.`,
    note: 'Simple role filters add little; dynamic security on large tables can add much more. A pilot with real members of the roles shows what it costs: type that cost, or the extra.',
  };
}

/** The cost of a query when the numbers are typed by hand: the plan's own profile, not a history. */
export function explainByHandQueryCost(): Explanation {
  return {
    kind: 'input',
    what: 'Cost of a query',
    source: 'You type it. Nothing is read from Fabric when the numbers are entered by hand, and the planner does not guess it.',
    how: `The forecast draws each query from a range around it: most are cheaper, a few cost many times more (1 in 20 costs ${DAX_TAIL} times the median).`,
    note: 'Your own questions measure it for real (Calibrate tab), on a semantic model chosen in step 1.',
  };
}

/* ----------------------------------------------------------------------------------------- *
 * The data agent
 * ----------------------------------------------------------------------------------------- */

/** What a question sends and receives, in tokens. */
export interface AgentTokens {
  input: number;
  cachedPct: number;
  output: number;
}

const RATES = `${TOKEN_CU_SECONDS_PER_1K.input} CU-s per 1,000 input tokens, ${TOKEN_CU_SECONDS_PER_1K.cachedInput} per 1,000 cached input tokens, ${TOKEN_CU_SECONDS_PER_1K.output} per 1,000 output tokens`;

const part = (count: number, rate: number) => Math.round((count * rate) / 1000);

/** The cost of a question for these tokens, in CU seconds, and the three parts it is made of. */
export function tokensArithmetic(tokens: AgentTokens): { uncached: number; cached: number; fresh: number; cachedCost: number; outputCost: number; total: number } {
  const cached = (tokens.input * tokens.cachedPct) / 100;
  const uncached = tokens.input - cached;
  return {
    uncached,
    cached,
    fresh: part(uncached, TOKEN_CU_SECONDS_PER_1K.input),
    cachedCost: part(cached, TOKEN_CU_SECONDS_PER_1K.cachedInput),
    outputCost: part(tokens.output, TOKEN_CU_SECONDS_PER_1K.output),
    // As the plan holds it: whole CU seconds of the exact sum, not the sum of the rounded parts.
    total: Math.round(tokenCuSeconds(tokens.input, tokens.cachedPct / 100, tokens.output)),
  };
}

/** The cost of a data agent question, by what it rests on: the tokens, the capacity's own agents, a measurement, or a typed number. */
export function explainAgentCost(input: {
  basis: 'tokens' | 'agents' | 'measured' | null;
  cuSeconds: number;
  tokens: AgentTokens;
  summary?: Calibration['agent'] | null;
  days?: number;
  /** The measurement the figure rests on, when it does. */
  measured?: AgentMeasured | null;
  /** The billing rows a question leaves, as the admin said, when the figure is worked out from the capacity's agents. */
  rowsPerQuestion?: number;
}): Explanation {
  const { basis, cuSeconds, tokens, summary, days, measured, rowsPerQuestion } = input;
  if (basis === 'measured' && measured) {
    const when = `${plural(measured.questions, 'question', 'questions')}, ${measuredDayText(measured.measuredOn)}`;
    const steady = precisionSentence(measured.precisionPct);
    return {
      kind: 'measured',
      what: 'Data agent cost per question',
      source:
        measured.entry === 'file'
          ? `A measurement of your agent${measured.agentName ? `, ${measured.agentName}` : ''}: the file that ${MEASURE_SCRIPT} wrote (${when}). It reads the agent’s own ${AGENT_OPERATION} rows of each question from the capacity events of the accelerator.`
          : `A figure you measured and typed with its basis: the mean of ${when}, measured with ${METHOD_NAME[measured.method]}.`,
      how:
        measured.entry === 'file'
          ? `The mean of the agent’s rows of the ${plural(measured.questions, 'question', 'questions')} = ${formatInt(cuSeconds)} CU-s${measured.billingRows === undefined ? '' : `, from ${countText(measured.billingRows)} billing rows a question`}. The forecast draws each question from the measured ones, so the dear ones are not averaged away. The DAX queries are counted separately, in the cost of a query.`
          : `Background load: the forecast takes ${formatInt(cuSeconds)} CU-s a question and spreads it over 24 hours. In the simulation a question varies around it by about 40% (one standard deviation): a typed figure has no questions to draw from.`,
      note: `Measured means a sample of real questions asked of the agent, counting its own rows and the DAX queries it ran. One person asked them, one at a time: many users at once and row-level security are not in them.${steady} Instructions, examples and models change what a question costs: measure again when they change.`,
    };
  }
  if (basis === 'tokens' && cuSeconds <= 0) {
    return {
      kind: 'input',
      what: 'Data agent cost per question',
      source: `Not set, and the planner does not guess it. Type the tokens a question uses (the three numbers below): they are priced at Microsoft’s published rates for a Fabric data agent, ${RATES}.`,
      how: 'Until it is set the forecast stays a preview. Type the tokens a question uses (a pilot with real users shows them), or choose this capacity’s agents and say how many billing rows a question leaves.',
      note: `Microsoft publishes the rates, not the tokens a question uses. ${TOKEN_BASIS_WARNING} ${MEASURE_ADVICE}`,
    };
  }
  if (basis === 'tokens') {
    const sum = tokensArithmetic(tokens);
    return {
      kind: 'input',
      what: 'Data agent cost per question',
      source: `The tokens a question uses (the three numbers below, which you typed) at Microsoft’s published rates for a Fabric data agent: ${RATES}.`,
      how: `${formatInt(Math.round(sum.uncached))} × ${TOKEN_CU_SECONDS_PER_1K.input} ÷ 1,000 + ${formatInt(Math.round(sum.cached))} × ${TOKEN_CU_SECONDS_PER_1K.cachedInput} ÷ 1,000 + ${formatInt(tokens.output)} × ${TOKEN_CU_SECONDS_PER_1K.output} ÷ 1,000 = ${formatInt(sum.fresh)} + ${formatInt(sum.cachedCost)} + ${formatInt(sum.outputCost)} = about ${formatInt(sum.total)} CU-s.`,
      note: `Microsoft publishes the rates, not the tokens a question uses: the token counts are yours. ${TOKEN_BASIS_WARNING} ${MEASURE_ADVICE}`,
    };
  }
  if (basis === 'agents' && summary && rowsPerQuestion !== undefined && rowsPerQuestion > 0 && summary.cuSeconds !== null) {
    return {
      kind: 'calculated',
      what: 'Data agent cost per question',
      source: `{Source}: the cost of a billing row (one ${AGENT_OPERATION} operation) of the data agents on this capacity over the last ${plural(days ?? 14, 'day', 'days')}, a background load. They are other agents than the one you plan.`,
      how: `${formatInt(summary.requests)} billing rows of ${plural(summary.agents, 'data agent', 'data agents')}: their CU-s in total ÷ ${formatInt(summary.requests)} billing rows = ${formatInt(Math.round(summary.cuSeconds))} CU-s a billing row. A question of your agent leaves ${rowsPerQuestion.toLocaleString('en-US', { maximumFractionDigits: 2 })} billing rows (the number you gave): ${rowsPerQuestion.toLocaleString('en-US', { maximumFractionDigits: 2 })} × ${formatInt(Math.round(summary.cuSeconds))} = ${formatInt(cuSeconds)} CU-s.`,
      note: `The cost of a billing row is not the cost of a question, and no source the planner reads counts questions: the rows a question leaves are yours to say. A different agent can cost twice or half as much. Fewer than ${MIN_AGENT_REQUESTS} billing rows is too few to rely on. ${MEASURE_ADVICE}`,
    };
  }
  if (basis === 'agents') {
    return {
      kind: 'input',
      what: 'Data agent cost per question',
      source: `Not set. The data agents of this capacity give the cost of a billing row (one ${AGENT_OPERATION} operation), not of a question: one question can leave several rows.`,
      how: 'Type how many billing rows a question of your agent leaves, or the questions those rows were for, and the cost of a question follows. Nothing is assumed: without it the forecast stays a preview.',
      note: `${MEASURE_ADVICE}`,
    };
  }
  return {
    kind: 'input',
    what: 'Data agent cost per question',
    source: 'You typed this number, or changed the one the tokens gave.',
    how: `Background load: the forecast takes ${formatInt(cuSeconds)} CU-s a question and spreads it over 24 hours. In the simulation a question varies around it by about 40% (one standard deviation).`,
  };
}

const TOKEN_FIELD = {
  input: {
    what: 'Input tokens',
    source: 'What the agent reads for one question: the question, its instructions, the instructions of the data source, example queries and the conversation so far (Microsoft’s page for the data agent counts all of them as input tokens).',
  },
  cached: {
    what: 'Cached share of the input',
    source: 'The share of the input tokens served from cache, which cost a tenth of a fresh token.',
  },
  output: {
    what: 'Output tokens',
    source: 'What the agent writes for one question: its reasoning, the DAX it generates and its answer.',
  },
} as const;

export function explainAgentToken(field: keyof typeof TOKEN_FIELD, tokens: AgentTokens): Explanation {
  const value = { input: tokens.input, cached: tokens.cachedPct, output: tokens.output }[field];
  const rate = { input: TOKEN_CU_SECONDS_PER_1K.input, cached: TOKEN_CU_SECONDS_PER_1K.cachedInput, output: TOKEN_CU_SECONDS_PER_1K.output }[field];
  const given =
    value > 0
      ? 'You typed it.'
      : field === 'cached'
        ? 'Left empty, none of the input counts as cached: every input token is priced in full.'
        : 'Not set: the planner does not guess it.';
  return {
    kind: 'input',
    what: TOKEN_FIELD[field].what,
    source: `${TOKEN_FIELD[field].source} ${given}`,
    how:
      field === 'cached'
        ? `Cached input tokens are billed at ${TOKEN_CU_SECONDS_PER_1K.cachedInput} CU-s per 1,000 instead of ${TOKEN_CU_SECONDS_PER_1K.input}.`
        : `Billed at ${formatInt(rate)} CU-s per 1,000 ${field === 'input' ? 'fresh input' : 'output'} tokens (Microsoft’s published rate).`,
    note: `${TOKEN_BASIS_WARNING} ${MEASURE_ADVICE}`,
  };
}

/** Where the data agent is billed: to this capacity (the default) or on demand (preview). */
export function explainAgentBilling(): Explanation {
  return {
    kind: 'input',
    what: 'Where the data agent is billed',
    source:
      'Microsoft Learn, On-demand billing (preview), learn.microsoft.com/fabric/enterprise/on-demand-billing: in the billing category “Data agents” the AI Query operations run outside the capacity and are billed through Azure meters. Operations in an enabled category no longer draw capacity units, and on-demand consumption is not smoothed.',
    how: 'On this capacity (the default): the agent’s CU-s load the capacity as a background operation, smoothed over 24 hours. On demand: they leave the capacity forecast and are shown apart as on-demand CU-s, in the result and the summary. The DAX queries the agent writes are Query operations on the model: they still load the capacity, unless the category “Power BI Semantic Models” is also on demand, which this choice does not cover.',
    note: 'The planner cannot read it from the capacity: FUAM and the Capacity Metrics app cannot tell an on-demand operation apart (its column “Billing type” says Billable or Non-billable), so the load read in step 2 may or may not hold them; the capacity events of the accelerator carry a billing mode, and the app leaves on-demand operations out of what test queries cost on the capacity. You say which applies. The cost of a question is the same either way; only where it is billed changes.',
  };
}

/** The choice between estimating from the tokens and taking the capacity's own agents. */
export function explainAgentBasis(input: { tokensCuSeconds: number; summary: Calibration['agent'] | null; days: number }): Explanation {
  const { tokensCuSeconds, summary, days } = input;
  return {
    kind: 'calculated',
    what: 'Estimate with',
    source: 'Your choice of how to estimate the cost of a data agent question.',
    how: [
      `Tokens: the tokens below at the published rates = ${formatInt(tokensCuSeconds)} CU-s. ${TOKEN_BASIS_WARNING}`,
      summary && summary.cuSeconds !== null
        ? `This capacity’s agents: ${plural(summary.requests, 'billing row', 'billing rows')} of ${plural(summary.agents, 'data agent', 'data agents')} over the last ${plural(days, 'day', 'days')}, ${formatInt(Math.round(summary.cuSeconds))} CU-s a billing row on average. That is the cost of a billing row, not of a question: you say how many rows a question leaves.`
        : null,
    ]
      .filter((line): line is string => line !== null)
      .join('\n'),
    note: `A choice you make, not a recommendation: the capacity’s agents are not necessarily the ones you plan. ${MEASURE_ADVICE}`,
  };
}

/** The line that gives the cost of a billing row of the capacity's agents and its range. */
export function explainAgentReference(summary: Calibration['agent'], days: number): Explanation {
  return {
    kind: 'measured',
    what: 'Data agents on this capacity',
    source: `{Source}: every ${AGENT_OPERATION} operation on this capacity over the last ${plural(days, 'day', 'days')}. Each is one billing row.`,
    how: `${plural(summary.requests, 'billing row', 'billing rows')} of ${plural(summary.agents, 'data agent', 'data agents')}; the average is their CU-s in total ÷ ${formatInt(summary.requests)} billing rows${summary.cuSeconds === null ? '' : ` = ${formatInt(Math.round(summary.cuSeconds))} CU-s a billing row`}.${summary.range ? ` The range is the lowest and highest average among the agents with a few billing rows: ${formatInt(summary.range.min)} to ${formatInt(summary.range.max)} CU-s a row.` : ''}`,
    note: 'A question can leave several billing rows, and no source the planner reads counts questions: this is the cost of a row, not of a question. These rows are also in the existing load read in step 2, for the days you pick there, so the forecast counts them in the load and then adds the AI you plan on top.',
  };
}

/** One data agent of the list. */
export function explainAgentRow(agent: AgentUse, days: number): Explanation {
  return {
    kind: 'measured',
    what: agent.name,
    source: `{Source}: the ${AGENT_OPERATION} operations of this agent over the last ${plural(days, 'day', 'days')}. Each is one billing row.`,
    how: `${plural(agent.operations, 'billing row', 'billing rows')}; their ${totalText(agent.cuSeconds)} CU-s in total ÷ ${formatInt(agent.operations)} = ${agent.mean === null ? 'n/a' : formatInt(Math.round(agent.mean))} CU-s a billing row.`,
  };
}

/** The billing rows a question leaves: the number the cost of a question is worked out from. */
export function explainAgentRows(source: { perRowCuSeconds: number }): Explanation {
  return {
    kind: 'input',
    what: 'Billing rows a question leaves',
    source: `How many billing rows (${AGENT_OPERATION} operations) one question of the agent you plan leaves on the capacity. You give it: no source the planner reads counts questions, so it cannot know.`,
    how: `The cost of a question = the rows × ${formatInt(Math.round(source.perRowCuSeconds))} CU-s a billing row. With nothing typed there is no cost per question.`,
    note: `${MEASURE_ADVICE} A measurement of your agent gives the rows per question itself.`,
  };
}

/** The questions the capacity's agents answered: the other way to say how many rows a question leaves. */
export function explainAgentQuestions(source: { rows: number; perRowCuSeconds: number }): Explanation {
  return {
    kind: 'input',
    what: 'The questions those rows were for',
    source: 'How many questions the data agents of this capacity answered over the same days, when you know it. You give it: no source the planner reads counts questions.',
    how: `The cost of a question = the CU-s of all ${formatInt(source.rows)} billing rows ÷ the questions you give. The rows a question leaves are then ${formatInt(source.rows)} ÷ the questions.`,
    note: 'Use it only if you know the number: a guess spreads wrongly into the whole forecast. It replaces the rows a question leaves.',
  };
}

/** The block that loads a measurement of the data agent: what it is and how to get one. */
export function explainMeasureAgent(): Explanation {
  return {
    kind: 'input',
    what: 'Measure the data agent',
    source: `${MEASURE_SCRIPT} asks your agent the questions your people ask, one at a time, and reads from the capacity events of the accelerator what each one billed: the agent’s own ${AGENT_OPERATION} rows and the DAX queries it ran. It writes a file; this loads it (${MEASURE_DOC}).`,
    how: 'The mean of the agent’s rows per question becomes the data agent cost, the questions themselves are what the forecast draws from, and the DAX queries per question and what a query cost (when the plan has one model) are set too. Loading again replaces it; Remove returns to not measured.',
    note: 'It changes nothing else in the plan: not the capacity, the load, the usage or the names. A run spends the agent’s own capacity, and what it measures is a sample of the questions you gave it, asked by one person one at a time.',
  };
}

/** A figure the admin measured and types in, with its basis. */
export function explainMeasuredFigure(): Explanation {
  return {
    kind: 'input',
    what: 'A measured figure',
    source: 'You give the mean CU-seconds of the agent’s own rows per question, how many questions it is the mean of, the day it was measured and what measured it.',
    how: 'With the number of questions and the day it counts as measured: the confidence follows how many questions, and lowers it a little for months. Without them it is a number you typed.',
    note: 'Measured means a sample of real questions asked of the agent, counting its own rows (the AI Query operations) and the DAX queries it ran, as scripts/measure-data-agent.mjs does. The planner takes the agent’s rows here and counts the DAX in the cost of a query, so give the agent’s own part: a figure that includes the DAX counts it twice, which is small next to the agent’s rows.',
  };
}

/** The line beside the figure: what the measurement is, who, and what it holds. */
export function measuredDetail(basis: AgentMeasured, drawn = true): string {
  const who = basis.agentName ? ` · ${basis.agentName}` : basis.entry === 'typed' ? ` · with ${METHOD_NAME[basis.method]}` : '';
  const rows = basis.billingRows === undefined ? '' : ` ${countText(basis.billingRows)} billing rows a question on average.`;
  const steady = basis.entry === 'file' && !drawn ? ' The questions of the file are gone: the forecast takes the average and assumes the spread.' : '';
  return `${measuredLine(basis)}${who}. The agent’s own rows only: its DAX queries are counted in the cost of a query.${rows}${precisionSentence(basis.precisionPct)}${steady}`;
}

/** The line under the cost of a query when a measurement of the data agent set it: what it holds, and where it comes from. */
export function measuredDaxLine(measured: AgentMeasured, dax: NonNullable<AgentMeasured['dax']>): string {
  const perQuery = daxMean(dax.daxCuMedian, dax.daxCuP95);
  const queries =
    dax.meanQueriesPerQuestion < 1
      ? `Some of the questions ran no DAX query (${countText(dax.meanQueriesPerQuestion)} a question on average); the planner counts at least one, so the cost of a query is the DAX of a question, ${cuText(perQuery)}.`
      : `${countText(dax.queriesPerQuestion)} queries a question at ${cuText(perQuery)} each.`;
  return `Set by your measurement of ${measured.agentName ?? 'the data agent'} (${plural(measured.questions, 'question', 'questions')}): ${queries} Read from the capacity events of the accelerator, as the agent ran them.`;
}

/* ----------------------------------------------------------------------------------------- *
 * Test queries
 * ----------------------------------------------------------------------------------------- */

/** The days of history the cost of a query is read from. With `scope`, the figures use the days picked in step 2 and not all of them. */
export function explainHistoryWindow(days: number, source: BaselineSourceId = DEFAULT_SOURCE, scope?: Scope): Explanation {
  const fuam = source === 'fuam';
  const limited = scope ? ` The cost of a query uses ${pickedDays(scope)} in step 2 (${scope.label}), not all of them: choose below to read every day instead.` : '';
  return {
    kind: 'measured',
    what: 'Days of history',
    source: fuam
      ? 'FUAM: its totals per item, operation and day, as far back as it has been refreshed. The planner reads the last of them.'
      : 'The Capacity Metrics app: its hourly table per item holds about two weeks, and the planner reads the last of them.',
    how: fuam
      ? `The last ${plural(days, 'day', 'days')} of daily counts and CU-seconds per operation. The cost of a query is their average: the total CU-seconds divided by the number of queries.${limited}`
      : `The last ${plural(days, 'day', 'days')} of hourly counts and CU-seconds per operation. The cost of a query is their average: the total CU-seconds divided by the number of queries.`,
    note: fuam
      ? 'A model nobody queried in that time has no history, and FUAM only holds what its last refresh loaded: your own questions measure a model without one.'
      : 'A model nobody queried in that time has no history: test queries or your own questions measure it.',
  };
}

/** The choice of the days the cost of a query is read from: the days picked in step 2, or every day of the history. */
export function explainCostDays(input: { days: number; label: string; offsetHours: number }): Explanation {
  return {
    kind: 'input',
    what: 'Days the cost of a query is read from',
    source: `Your choice. FUAM keeps a total for each day, and the planner reads the last ${plural(input.days, 'day', 'days')} of them.`,
    how: `The days you picked in step 2 (${input.label}): the cost is those days’ CU-s over those days’ queries, so it describes the same days as the existing load. Or every day read: all their CU-s over all their queries.`,
    note: [
      'A query costs the same CU-s whenever it runs, so more queries make a steadier average: read every day when the days you picked hold few queries. Keep the days you picked when you left some out on purpose (a test day, a one-off load), or when the load of one day, the busy one, should come with the cost of that day’s queries.',
      utcMatch(input.offsetHours),
      'Only whole days can be picked, so today so far is only in “every day”. The data agent’s cost below always uses every day: it is the capacity’s, and a few days hold too few requests to say what an agent costs.',
    ].join('\n\n'),
    wide: true,
  };
}

/** Whether row-level security applies: what Power BI says, and what is left to the admin. */
export function explainRlsApplies(rls: boolean | null): Explanation {
  return {
    kind: rls === null ? 'input' : 'measured',
    what: 'Row-level security',
    source:
      rls === null
        ? 'You say whether it applies: the app could not check whether the model defines roles.'
        : `Power BI reports that this model defines ${rls ? 'roles' : 'no roles'} (a property of the semantic model).${
            rls
              ? ' The box starts ticked for a cost that no real user’s queries measured: test queries run as the app owner, who bypasses roles, and a typed number says nothing about them. You can change it.'
              : ''
          }`,
    note: 'Whether the people who will ask are members of those roles is for you to say: the planner cannot read role members.',
  };
}

/** What a cost read from the history holds about row-level security, and what it cannot say. */
export function explainRlsInHistory(source: BaselineSourceId = DEFAULT_SOURCE): Explanation {
  return {
    kind: 'measured',
    what: 'Row-level security in the history',
    source:
      source === 'fuam'
        ? 'Power BI reports that this model defines roles (a property of the semantic model). FUAM records the queries of a model as a count and a total per day, without who ran them or under which role.'
        : 'Power BI reports that this model defines roles (a property of the semantic model). The Capacity Metrics app records what each query cost as it ran, and who ran it, but not under which role.',
    how: 'Nothing is added: the queries that report viewers ran had their roles applied, so their cost has them in it.',
    note: 'Roles apply to viewers, not to workspace admins, members and contributors, and {source} cannot tell which kind ran a query. If most of the queries seen came from the owner, editors or tests, the history leaves the roles out: a pilot with a few members of the roles measures them, or type a number that allows for them.',
  };
}

/** How many test queries have run. */
export function explainProbeProgress(ran: number, planned: number): Explanation {
  return {
    kind: 'measured',
    what: 'Test queries run',
    source: 'This app: it counts each test query you approved as it finishes.',
    how: `${formatInt(ran)} of ${formatInt(planned)} planned test queries have run, as the app owner.`,
  };
}

/** What the test queries cost, from the card the advisor shows. */
export function explainProbeAverage(costs: Pick<ProbeCostsCard, 'averageCuSeconds' | 'medianCuSeconds' | 'p95CuSeconds' | 'queries' | 'source'>): Explanation {
  const events = costs.source === 'events';
  return {
    kind: 'measured',
    what: 'Cost of a test query',
    source: events
      ? 'Test queries you approved, run on the model as the app owner, then matched one by one to the operation the capacity recorded for each, in the capacity events of the Fabric Platform Monitoring accelerator.'
      : 'Test queries you approved, run on the model as the app owner, then read back from the Capacity Metrics app.',
    how: `${plural(costs.queries, 'test query', 'test queries')}: average ${cuText(costs.averageCuSeconds)}, median ${formatQueryCu(costs.medianCuSeconds)}, 95th percentile ${formatQueryCu(costs.p95CuSeconds)} CU-s. The average counts each pattern at its weight in the plan’s mix of questions.${
      events ? ' The median and the 95th percentile are those of the queries themselves, each with its own cost.' : ''
    }`,
    note: `The test queries ran as one user, the app owner: row-level security, cache sharing and many users at once are not represented. With few test queries the 95th percentile is close to the largest. They are the advisor’s questions, not your users’: in 14 runs on 6 models, against 604 queries the capacity recorded for the same models, the average of a run came out from less than half to a little over three times theirs (about 1.6 times in the middle), so take it as a measured starting point: your own questions (Calibrate tab) give a figure on what your users will ask, and real users confirm it.${
      events ? ' The first query after an idle spell makes the service load the model: that load is an operation of its own, taken out of the figures.' : ''
    }`,
  };
}

/** Why the test queries' cost is not there at once when the capacity events are read. */
export function explainEventsDelay(): Explanation {
  return {
    kind: 'measured',
    what: '10 to 20 seconds',
    source: 'How long the Fabric Platform Monitoring accelerator takes to hold a query after it ended: in a test on an F8, 714 DAX queries were in its database a median of 11 seconds after they ended, 95 in 100 within 18 seconds and the slowest at 20.',
    how: 'The app reads the cost by itself a few times in the first minutes after the run: 25 seconds after it, then at 1, 2 and 3 minutes. A query so light that Fabric does not record it as an operation (under about 16 ms) never shows: the figures are then over the queries that were recorded.',
    note: 'The accelerator holds only what happened after it started collecting, and nothing while it is stopped. When those reads find nothing, “Check again” reads it once more.',
  };
}

/** Why the test queries' cost is not there at once. */
export function explainMetricsDelay(): Explanation {
  return {
    kind: 'assumed',
    what: '15 to 60 minutes',
    source: 'How long the Capacity Metrics app can take to show what a query cost: it refreshes its model on its own schedule. This is the window the planner allows; in one test the figures were complete about 10 minutes after the run.',
    note: 'A figure read earlier can be low and rise when read again.',
  };
}
