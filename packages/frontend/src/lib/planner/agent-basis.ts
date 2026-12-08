/**
 * What the data agent's cost per question rests on, as the plan holds it: a measurement of the agent (a file the measure
 * script writes, or a figure typed with its basis). The profile stores the basis next to its figure, and the basis counts
 * only while the figure is still the one it gave: whoever types another number, the admin or the advisor, makes the
 * number their own, so the plan never says "measured" of a number nobody measured.
 */
import { LIMITS, TOKEN_CU_SECONDS_PER_1K } from './constants';
import { daxMean } from './dax-cost';
import { formatInt, formatPct, formatQueryCu } from './format';
import { cleanLabel, measuredDayText, precisionPctOf } from './measurement';
import type { AgentBasis, AgentMeasured, AgentRows, CostProfile, ParametricProfile } from './types';

/** The plan holds the agent's cost per question to within half a CU-second of a basis' figure: a figure that near is the basis'. */
export const AGENT_FIGURE_TOLERANCE = 0.5;

/** The most questions a measurement is the mean of: a plan's own bound, far above what the script measures. */
const MAX_MEASURED_QUESTIONS = 1_000_000;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isNum = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const near = (a: number, b: number) => Math.abs(a - b) <= AGENT_FIGURE_TOLERANCE;

/** The basis of the profile's agent cost, while the profile still holds the figure it gave. Null for a number nobody says how it was found. */
export function agentBasisOf(profile: CostProfile | undefined): AgentBasis | null {
  if (!profile || profile.kind !== 'parametric') return null;
  const basis = profile.agentBasis;
  if (!basis || !(profile.agentCuSeconds > 0)) return null;
  return near(profile.agentCuSeconds, basis.cuSeconds) ? basis : null;
}

/** The measurement the agent cost rests on, or null. */
export function measuredAgentOf(profile: CostProfile | undefined): AgentMeasured | null {
  const basis = agentBasisOf(profile);
  return basis?.kind === 'measured' ? basis : null;
}

/** The billing rows of the data agents a capacity already runs, which a per-row figure is the mean of. */
export interface AgentRowsSource {
  perRowCuSeconds: number;
  rows: number;
  agents: number;
  days: number;
}

/** What the history of a capacity holds for its data agents. The figure is a cost per billing row (one `AI Query` operation): never per question. */
export function agentRowsSource(
  summary: { requests: number; agents: number; cuSeconds: number | null; sufficiency: string },
  days: number
): AgentRowsSource | null {
  if (summary.sufficiency === 'none' || summary.cuSeconds === null || !(summary.cuSeconds > 0) || !(summary.requests > 0)) return null;
  return { perRowCuSeconds: summary.cuSeconds, rows: summary.requests, agents: summary.agents, days };
}

/**
 * The cost of a question of the agent the admin plans, from the billing rows of other agents: the rows a question leaves times
 * what a row cost, or, when only the questions those agents answered were typed, their total over those questions. Nothing typed,
 * nothing returned: no source the planner reads counts questions, so the rows per question are the admin's to say.
 */
export function agentFromRows(source: AgentRowsSource, typed: { rowsPerQuestion?: number; questions?: number }): { cuSeconds: number; basis: AgentRows } | null {
  const { rowsPerQuestion, questions } = typed;
  const perQuestion = rowsPerQuestion !== undefined && rowsPerQuestion > 0 ? rowsPerQuestion : questions !== undefined && questions > 0 ? source.rows / questions : null;
  if (perQuestion === null || !Number.isFinite(perQuestion) || perQuestion > 1000) return null;
  const cuSeconds = Math.max(1, Math.round(perQuestion * source.perRowCuSeconds));
  if (cuSeconds > 1e7) return null;
  return { cuSeconds, basis: { kind: 'rows', cuSeconds, rowsPerQuestion: perQuestion, ...source } };
}

/**
 * The questions of a measurement that the forecast draws the agent's cost from, while they still average what the profile
 * holds. Otherwise the agent's cost is the average with the spread the planner assumes.
 */
export function agentSamplesOf(profile: ParametricProfile): readonly number[] | null {
  const samples = profile.agentSamples;
  if (!samples || samples.length === 0 || !(profile.agentCuSeconds > 0)) return null;
  const average = samples.reduce((sum, value) => sum + value, 0) / samples.length;
  return near(average, profile.agentCuSeconds) ? samples : null;
}

/** The DAX figures a measurement set, while the profile still holds them: they are measured too. */
export function measuredDaxOf(profile: CostProfile | undefined): NonNullable<AgentMeasured['dax']> | null {
  const measured = measuredAgentOf(profile);
  if (!measured?.dax || !profile || profile.kind !== 'parametric') return null;
  const { dax } = measured;
  const holds = profile.queriesPerQuestion === dax.queriesPerQuestion && profile.daxCuMedian === dax.daxCuMedian && profile.daxCuP95 === dax.daxCuP95;
  return holds ? dax : null;
}

const questionsText = (count: number) => `${count.toLocaleString('en-US')} ${count === 1 ? 'question' : 'questions'}`;

/** What a measurement is, beside the figure: "Measured on 10 questions, 8 Dec 2026". */
export function measuredLine(basis: AgentMeasured): string {
  return `Measured on ${questionsText(basis.questions)}, ${measuredDayText(basis.measuredOn)}`;
}

/** How it was measured, in words. */
export const METHOD_NAME: Record<AgentMeasured['method'], string> = {
  script: 'scripts/measure-data-agent.mjs',
  'capacity-metrics': 'the Capacity Metrics app',
  other: 'another way',
};

/**
 * What a measurement says of how steady its average is: the standard error of the mean, as a share of it. Nothing for a typed
 * figure (it has no questions to show it), and no figure that means nothing: questions that cost the same have no spread to
 * show, and a spread as large as the mean is said in words, not as a percentage that reads as certainty or as nothing.
 */
export function precisionSentence(precisionPct: number | undefined): string {
  if (precisionPct === undefined) return '';
  if (precisionPct < 0.05) return ' The questions all cost the same, so their average has no spread to show.';
  if (precisionPct >= 99.5) return ' The questions differ so much that their average is not steady: it can be as far from another run’s as the figure itself.';
  return ` The mean is good to about ${formatPct(precisionPct, precisionPct < 10 ? 1 : 0)} (one standard error).`;
}

/** How a measurement is named in a sentence: the agent's own rows, or a figure that was typed. `drawn`: the forecast draws the questions of the file one by one. */
function measuredWhere(basis: AgentMeasured, drawn: boolean): string {
  const day = measuredDayText(basis.measuredOn);
  const label = basis.agentName ? ` (${basis.agentName})` : '';
  return basis.entry === 'file'
    ? `measured on ${questionsText(basis.questions)}, ${day}${label}: the agent’s own rows${drawn ? ', from which the forecast draws each question.' : '; the forecast takes the average and assumes the spread.'}${precisionSentence(basis.precisionPct)}`
    : `a figure measured on ${questionsText(basis.questions)}, ${day}, with ${METHOD_NAME[basis.method]} and typed in: its spread is not known.`;
}

/**
 * The sentences that say where the plan's data agent cost comes from when it is a measurement, for the copied summary and the
 * assumptions of the forecast, and what the measurement set besides (the queries per question and the cost of a query). Empty
 * when the cost rests on no measurement.
 */
export function measuredAgentSentences(profile: CostProfile | undefined): string[] {
  const measured = measuredAgentOf(profile);
  if (!measured || !profile || profile.kind !== 'parametric') return [];
  const lines = [`Data agent cost per question: ${formatInt(Math.round(measured.cuSeconds))} CU-s, ${measuredWhere(measured, agentSamplesOf(profile) !== null)}`];
  const dax = measuredDaxOf(profile);
  if (dax) {
    const perQuery = daxMean(dax.daxCuMedian, dax.daxCuP95);
    const queries =
      dax.meanQueriesPerQuestion < 1
        ? `some questions ran no DAX query (${countFigure(dax.meanQueriesPerQuestion)} a question on average), counted as one with the DAX CU-s of a question, ${formatQueryCu(perQuery)} CU-s`
        : `${countFigure(dax.queriesPerQuestion)} queries per question at ${formatQueryCu(perQuery)} CU-s each`;
    lines.push(`DAX: ${queries}, from the same measurement, read from the capacity events of the accelerator.`);
  }
  return lines;
}

const countFigure = (value: number) => Number(value.toFixed(2)).toLocaleString('en-US');

/**
 * The questions a profile of a scenario file carries, when they are usable: plain numbers, finite and not negative, as many
 * as the planner reads, and averaging what the profile holds. Anything else and they are left out (the figure stays). Never
 * converts a value, so nothing the file supplies runs.
 */
export function normalizeAgentSamples(value: unknown, agentCuSeconds: number): number[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > LIMITS.maxProfileSamples) return undefined;
  let sum = 0;
  for (const item of value) {
    if (!isNum(item) || item < 0 || item > 1e9) return undefined;
    sum += item;
  }
  return near(sum / value.length, agentCuSeconds) ? (value as number[]).slice() : undefined;
}

function normalizeDax(value: unknown): AgentMeasured['dax'] | undefined {
  if (!isRecord(value)) return undefined;
  const { meanQueriesPerQuestion, queriesPerQuestion, daxCuMedian, daxCuP95 } = value;
  if (!isNum(meanQueriesPerQuestion) || !isNum(queriesPerQuestion) || !isNum(daxCuMedian) || !isNum(daxCuP95)) return undefined;
  if (meanQueriesPerQuestion < 0 || meanQueriesPerQuestion > 1000 || queriesPerQuestion < 1 || queriesPerQuestion > 100 || daxCuMedian < 0 || daxCuMedian > 1e6 || daxCuP95 < daxCuMedian || daxCuP95 > 1e7) return undefined;
  return { meanQueriesPerQuestion, queriesPerQuestion, daxCuMedian, daxCuP95 };
}

const DAY_MS = 86_400_000;

/** A real calendar day, written `YYYY-MM-DD`, that is not more than a day ahead of the clock (another computer's clock may be a little ahead). */
function isPlausibleDay(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(`${value}T00:00:00Z`);
  return !Number.isNaN(time) && new Date(time).toISOString().startsWith(value) && time <= Date.now() + DAY_MS;
}

function rowsBasis(value: Record<string, unknown>, agentCuSeconds: number): AgentBasis | undefined {
  const { cuSeconds, rowsPerQuestion, perRowCuSeconds, rows, agents, days } = value;
  if (!isNum(cuSeconds) || cuSeconds <= 0 || cuSeconds > 1e7 || !near(cuSeconds, agentCuSeconds)) return undefined;
  if (!isNum(rowsPerQuestion) || rowsPerQuestion <= 0 || rowsPerQuestion > 1000) return undefined;
  if (!isNum(perRowCuSeconds) || perRowCuSeconds <= 0 || perRowCuSeconds > 1e7) return undefined;
  if (!isNum(rows) || !Number.isInteger(rows) || rows < 1 || rows > 1e9) return undefined;
  if (!isNum(agents) || !Number.isInteger(agents) || agents < 1 || agents > 1e6) return undefined;
  if (!isNum(days) || !Number.isInteger(days) || days < 1 || days > 366) return undefined;
  // The figure is the rows a question leaves times the cost of a row: a file whose arithmetic is false names no basis.
  if (Math.abs(Math.max(1, Math.round(rowsPerQuestion * perRowCuSeconds)) - cuSeconds) > 1) return undefined;
  return { kind: 'rows', cuSeconds, rowsPerQuestion, perRowCuSeconds, rows, agents, days };
}

function tokensBasis(value: Record<string, unknown>, agentCuSeconds: number): AgentBasis | undefined {
  const { cuSeconds, inputTokens, cachedSharePct, outputTokens } = value;
  if (!isNum(cuSeconds) || cuSeconds <= 0 || cuSeconds > 1e7 || !near(cuSeconds, agentCuSeconds)) return undefined;
  if (!isNum(inputTokens) || inputTokens < 0 || inputTokens > 5e6 || !isNum(outputTokens) || outputTokens < 0 || outputTokens > 5e6) return undefined;
  if (!isNum(cachedSharePct) || cachedSharePct < 0 || cachedSharePct > 100) return undefined;
  // The same sum the planner prices tokens with: a file whose figure is not what its tokens come to names no basis.
  const cached = (inputTokens * cachedSharePct) / 100;
  const priced = ((inputTokens - cached) * TOKEN_CU_SECONDS_PER_1K.input + cached * TOKEN_CU_SECONDS_PER_1K.cachedInput + outputTokens * TOKEN_CU_SECONDS_PER_1K.output) / 1000;
  if (Math.abs(Math.round(priced) - cuSeconds) > 1) return undefined;
  return { kind: 'tokens', cuSeconds, inputTokens, cachedSharePct, outputTokens };
}

/**
 * The basis a profile of a scenario file names, when it is a basis the planner knows and the figure still is the one it gave.
 * A measurement made of a file is its questions: it holds only when the questions are there, as many as it says, and then the
 * spread is theirs, not the file's claim. A typed figure has no questions and no spread. Never throws.
 */
export function normalizeAgentBasis(value: unknown, agentCuSeconds: number, samples?: readonly number[]): AgentBasis | undefined {
  if (!isRecord(value)) return undefined;
  if (value.kind === 'rows') return rowsBasis(value, agentCuSeconds);
  if (value.kind === 'tokens') return tokensBasis(value, agentCuSeconds);
  if (value.kind !== 'measured') return undefined;
  const { entry, cuSeconds, questions, measuredOn, method, agentName, billingRows } = value;
  if (entry !== 'file' && entry !== 'typed') return undefined;
  if (method !== 'script' && method !== 'capacity-metrics' && method !== 'other') return undefined;
  if (!isNum(cuSeconds) || cuSeconds <= 0 || cuSeconds > 1e7 || !near(cuSeconds, agentCuSeconds)) return undefined;
  if (!isNum(questions) || !Number.isInteger(questions) || questions < 1 || questions > MAX_MEASURED_QUESTIONS) return undefined;
  if (!isPlausibleDay(measuredOn)) return undefined;
  if (entry === 'file' && (samples === undefined || samples.length !== questions)) return undefined;
  const dax = entry === 'file' ? normalizeDax(value.dax) : undefined;
  const label = typeof agentName === 'string' ? cleanLabel(agentName) : '';
  const precisionPct = entry === 'file' && samples ? precisionPctOf(samples) : null;
  return {
    kind: 'measured',
    entry,
    cuSeconds,
    questions,
    measuredOn,
    method,
    ...(label !== '' ? { agentName: label } : {}),
    ...(precisionPct !== null ? { precisionPct: Math.round(precisionPct * 10) / 10 } : {}),
    ...(entry === 'file' && isNum(billingRows) && billingRows >= 0 && billingRows <= 1000 ? { billingRows } : {}),
    ...(dax ? { dax } : {}),
  };
}
