/**
 * What the data agent's cost per question rests on, as the plan holds it: a measurement of the agent (a file the measure
 * script writes, or a figure typed with its basis). The profile stores the basis next to its figure, and the basis counts
 * only while the figure is still the one it gave: whoever types another number, the admin or the advisor, makes the
 * number their own, so the plan never says "measured" of a number nobody measured.
 */
import { LIMITS } from './constants';
import { daxMean } from './dax-cost';
import { formatInt, formatPct, formatQueryCu } from './format';
import { measuredDayText } from './measurement';
import type { AgentBasis, AgentMeasured, CostProfile, ParametricProfile } from './types';

/** The plan holds whole CU seconds for the agent's cost of a question, so a figure within half of one of a basis' is the basis'. */
export const AGENT_FIGURE_TOLERANCE = 0.5;

/** The most questions a measurement is the mean of: a plan's own bound, far above what the script measures. */
const MAX_MEASURED_QUESTIONS = 1_000_000;
const MAX_LABEL = 80;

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

/** How a measurement is named in a sentence: the agent's own rows, or a figure that was typed. */
function measuredWhere(basis: AgentMeasured): string {
  const day = measuredDayText(basis.measuredOn);
  const steady = basis.precisionPct === undefined ? '' : ` The mean is good to about ${formatPct(basis.precisionPct, basis.precisionPct < 10 ? 1 : 0)} (one standard error).`;
  return basis.entry === 'file'
    ? `measured on ${questionsText(basis.questions)}, ${day}${basis.agentName ? ` (${basis.agentName})` : ''}: the agent’s own rows, from which the forecast draws each question.${steady}`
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
  const lines = [`Data agent cost per question: ${formatInt(Math.round(measured.cuSeconds))} CU-s, ${measuredWhere(measured)}`];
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

function isDay(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(`${value}T00:00:00Z`);
  return !Number.isNaN(time) && new Date(time).toISOString().startsWith(value);
}

/** The basis a profile of a scenario file names, when it is a basis the planner knows and the figure still is the one it gave. Never throws. */
export function normalizeAgentBasis(value: unknown, agentCuSeconds: number): AgentBasis | undefined {
  if (!isRecord(value) || value.kind !== 'measured') return undefined;
  const { entry, cuSeconds, questions, measuredOn, method, agentName, precisionPct, billingRows } = value;
  if (entry !== 'file' && entry !== 'typed') return undefined;
  if (method !== 'script' && method !== 'capacity-metrics' && method !== 'other') return undefined;
  if (!isNum(cuSeconds) || cuSeconds <= 0 || cuSeconds > 1e7 || !near(cuSeconds, agentCuSeconds)) return undefined;
  if (!isNum(questions) || !Number.isInteger(questions) || questions < 1 || questions > MAX_MEASURED_QUESTIONS) return undefined;
  if (!isDay(measuredOn)) return undefined;
  const dax = normalizeDax(value.dax);
  return {
    kind: 'measured',
    entry,
    cuSeconds,
    questions,
    measuredOn,
    method,
    ...(typeof agentName === 'string' && agentName.trim() !== '' ? { agentName: agentName.trim().slice(0, MAX_LABEL) } : {}),
    ...(isNum(precisionPct) && precisionPct >= 0 && precisionPct <= 1000 ? { precisionPct } : {}),
    ...(isNum(billingRows) && billingRows >= 0 && billingRows <= 1000 ? { billingRows } : {}),
    ...(dax ? { dax } : {}),
  };
}
