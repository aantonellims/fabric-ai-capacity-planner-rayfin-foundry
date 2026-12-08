/**
 * The file `scripts/measure-data-agent.mjs` writes: what the questions asked of one data agent cost, question by question.
 * This reads it the way `validateMeasurement` (scripts/lib/measure-result.mjs) does, so a file the tool writes loads and a
 * file it would refuse is refused here: the names of the fields are the contract between them, and a reader ignores the
 * fields it does not know. A file from a later version of the schema is refused with a sentence, never guessed at.
 *
 * Two bounds are the planner's own: at most `MEASUREMENT_LIMITS.maxQuestions` questions (the tool writes at most 100) and
 * `maxBytes` of text. Nothing here throws: a file the planner cannot read is a refusal with one sentence.
 */

export const MEASUREMENT_SCHEMA = 'ai-capacity-planner/data-agent-measurement/1';
const SCHEMA_PREFIX = 'ai-capacity-planner/data-agent-measurement/';
const SCHEMA_VERSION = 1;

export const MEASUREMENT_LIMITS = {
  maxQuestions: 1_000,
  maxBytes: 1_000_000,
  /** What the planner holds for one question: its agent's rows or its DAX cost at most this many CU-seconds (the bound of the field a figure is typed in), and at most this many DAX queries. */
  maxCuSecondsPerQuestion: 10_000_000,
  maxQueriesPerQuestion: 100,
} as const;

/** A measurement from a day this far ahead is the clock of another computer; further ahead is not a measurement. */
const FUTURE_TOLERANCE_MS = 86_400_000;

// The figures are written with three decimals, so a sum and its parts can differ by their rounding (as the tool allows).
const TOTAL_TOLERANCE = 0.0015;
const SUMMARY_TOLERANCE = 0.0011;
const MAX_ERRORS = 40;

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UTC_MOMENT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

const TOO_LARGE = `That file is too large to be a measurement: the planner reads files of up to ${MEASUREMENT_LIMITS.maxBytes / 1_000_000} MB.`;
const NOT_A_MEASUREMENT = `This file is not a data agent measurement: its schema is not “${MEASUREMENT_SCHEMA}”.`;

/** What the planner keeps of one question of the file. */
export interface MeasuredQuestion {
  id: string;
  /** The CU-seconds of the agent's own `AI Query` rows of the question. */
  agentCuSeconds: number;
  agentBillingRows: number;
  daxQueries: number;
  daxCuSeconds: number;
}

/** What the planner keeps of the file: when it was measured, the agent's name as a label, and the questions. The agent's workspace and id are not kept. */
export interface Measurement {
  measuredAt: string;
  agentName: string;
  questions: MeasuredQuestion[];
}

export type MeasurementParse = { ok: true; measurement: Measurement } | { ok: false; error: string };

/** Why a file is refused before it is read, from its size alone; null when its size is fine. */
export function checkMeasurementFile(file: { size: number }): string | null {
  return file.size > MEASUREMENT_LIMITS.maxBytes ? TOO_LARGE : null;
}

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0;
/** A UTC moment on a day that exists (the tool writes real ones; `2026-02-31` is read by some engines as 3 March). */
const isMoment = (value: unknown): value is string =>
  typeof value === 'string' && UTC_MOMENT.test(value) && !Number.isNaN(Date.parse(value)) && new Date(Date.parse(value)).toISOString().startsWith(value.slice(0, 10));
const isText = (value: unknown, max: number): value is string => typeof value === 'string' && value.trim() !== '' && value.length <= max;

/**
 * An agent's name as a label: plain words. Control characters and line breaks become a space, and what Markdown reads as
 * more than words (links, images, headings, emphasis, code, tables, escapes) is dropped, so that a name in a file cannot
 * shape the summary that is pasted into a ticket. At most 80 characters, like every name of a plan.
 */
export function cleanLabel(name: string): string {
  return name
    .replace(/[\p{Cc}\u2028\u2029]+/gu, ' ')
    .replace(/[`*_#!<>[\]|\\]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

const round3 = (value: number) => Math.round(value * 1000) / 1000;
const mean = (values: number[]) => (values.length > 0 ? values.reduce((sum, value) => sum + value, 0) / values.length : Number.NaN);

function median(values: number[]): number {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/** The percentile between the closest ranks, as the tool computes it (the method of Excel's PERCENTILE.INC). */
function percentile(values: number[], p: number): number {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const index = (sorted.length - 1) * p;
  const low = Math.floor(index);
  const high = Math.ceil(index);
  return Number((sorted[low] + (sorted[high] - sorted[low]) * (index - low)).toFixed(10));
}

const SUMMARY_FIELDS = ['meanCuSeconds', 'medianCuSeconds', 'p95CuSeconds', 'maxCuSeconds', 'meanDaxQueries', 'meanDaxCuSeconds', 'meanToolCalls', 'meanBillingRows'] as const;

/** The summary of questions as they are written in the file, which the file's own summary has to equal. */
function summarize(rows: Json[]): Record<(typeof SUMMARY_FIELDS)[number], number> {
  const column = (field: string) => rows.map((row) => row[field] as number);
  const totals = column('totalCuSeconds');
  return {
    meanCuSeconds: round3(mean(totals)),
    medianCuSeconds: round3(median(totals)),
    p95CuSeconds: round3(percentile(totals, 0.95)),
    maxCuSeconds: round3(Math.max(...totals)),
    meanDaxQueries: round3(mean(column('daxQueries'))),
    meanDaxCuSeconds: round3(mean(column('daxCuSeconds'))),
    meanToolCalls: round3(mean(column('toolCalls'))),
    meanBillingRows: round3(mean(column('agentBillingRows'))),
  };
}

/** Every problem of the file, in the order the tool reports them (the first one is what a refusal says), then the bounds the planner holds a question to. */
function problemsOf(json: Json, now: number): string[] {
  const errors: string[] = [];
  const add = (message: string) => {
    if (errors.length < MAX_ERRORS) errors.push(message);
  };
  const number = (value: unknown, path: string): boolean => {
    if (!isNumber(value) || value < 0) {
      add(`${path} must be a number of at least 0`);
      return false;
    }
    return true;
  };
  const count = (value: unknown, path: string): boolean => {
    if (!isCount(value)) {
      add(`${path} must be a whole number of at least 0`);
      return false;
    }
    return true;
  };

  if (!isMoment(json.measuredAt)) add('measuredAt must be a UTC moment (like 2026-12-08T11:00:00Z)');
  else if (Date.parse(json.measuredAt) > now + FUTURE_TOLERANCE_MS) add('measuredAt must not be in the future');
  const agent = json.agent;
  if (!isObject(agent)) add('agent must be an object');
  else {
    if (typeof agent.workspaceId !== 'string' || !GUID.test(agent.workspaceId)) add('agent.workspaceId must be a GUID');
    if (typeof agent.agentId !== 'string' || !GUID.test(agent.agentId)) add('agent.agentId must be a GUID');
    if (!isText(agent.name, 256)) add('agent.name must be text (at most 256 characters)');
  }
  const events = json.events;
  if (!isObject(events)) add('events must be an object');
  else {
    if (!isText(events.source, 200)) add('events.source must be text');
    number(events.latencyAllowanceSeconds, 'events.latencyAllowanceSeconds');
    if (events.clockOffsetMs !== undefined && !isNumber(events.clockOffsetMs)) add('events.clockOffsetMs must be a number');
  }

  const questions = json.questions;
  let questionsAreSound = false;
  if (!Array.isArray(questions) || questions.length === 0) add('questions must hold at least one question');
  else if (questions.length > MEASUREMENT_LIMITS.maxQuestions) add(`questions must hold at most ${MEASUREMENT_LIMITS.maxQuestions.toLocaleString('en-US')} questions`);
  else {
    questionsAreSound = true;
    const ids = new Set<string>();
    questions.forEach((q: unknown, i: number) => {
      const at = `questions[${i}]`;
      if (!isObject(q)) {
        add(`${at} must be an object`);
        questionsAreSound = false;
        return;
      }
      const before = errors.length;
      if (!isText(q.id, 40)) add(`${at}.id must be text (at most 40 characters)`);
      else if (ids.has(q.id)) add(`${at}.id "${q.id}" is used twice`);
      else ids.add(q.id);
      if (!isMoment(q.askedAt)) add(`${at}.askedAt must be a UTC moment`);
      if (!isMoment(q.answeredAt)) add(`${at}.answeredAt must be a UTC moment`);
      else if (isMoment(q.askedAt) && Date.parse(q.answeredAt) < Date.parse(q.askedAt)) add(`${at}.answeredAt must not be before askedAt`);
      number(q.agentCuSeconds, `${at}.agentCuSeconds`);
      count(q.agentBillingRows, `${at}.agentBillingRows`);
      if (typeof q.background !== 'boolean') add(`${at}.background must be true or false`);
      count(q.daxQueries, `${at}.daxQueries`);
      number(q.daxCuSeconds, `${at}.daxCuSeconds`);
      number(q.totalCuSeconds, `${at}.totalCuSeconds`);
      count(q.toolCalls, `${at}.toolCalls`);
      if (q.modelLoads !== undefined) count(q.modelLoads, `${at}.modelLoads`);
      if (q.modelLoadCuSeconds !== undefined) number(q.modelLoadCuSeconds, `${at}.modelLoadCuSeconds`);
      const mostCu = MEASUREMENT_LIMITS.maxCuSecondsPerQuestion;
      if (isNumber(q.agentCuSeconds) && q.agentCuSeconds > mostCu) add(`${at}.agentCuSeconds must be at most ${mostCu.toLocaleString('en-US')} (the most the planner reads)`);
      if (isNumber(q.daxCuSeconds) && q.daxCuSeconds > mostCu) add(`${at}.daxCuSeconds must be at most ${mostCu.toLocaleString('en-US')} (the most the planner reads)`);
      if (isCount(q.daxQueries) && q.daxQueries > MEASUREMENT_LIMITS.maxQueriesPerQuestion) add(`${at}.daxQueries must be at most ${MEASUREMENT_LIMITS.maxQueriesPerQuestion} (the most the planner reads)`);
      if (isNumber(q.agentCuSeconds) && isNumber(q.daxCuSeconds) && isNumber(q.totalCuSeconds) && Math.abs(q.totalCuSeconds - (q.agentCuSeconds + q.daxCuSeconds)) > TOTAL_TOLERANCE) {
        add(`${at}.totalCuSeconds must be the agent plus the DAX (${round3(q.agentCuSeconds + q.daxCuSeconds)}), not ${q.totalCuSeconds}`);
      }
      if (errors.length > before) questionsAreSound = false;
    });
  }

  const s = json.summary;
  if (!isObject(s)) add('summary must be an object');
  else {
    const expected = questionsAreSound ? summarize(questions as Json[]) : null;
    if (!isCount(s.questions)) add('summary.questions must be a whole number of at least 0');
    else if (Array.isArray(questions) && s.questions !== questions.length) add(`summary.questions is ${s.questions} but the file holds ${questions.length} questions`);
    for (const field of SUMMARY_FIELDS) {
      if (!number(s[field], `summary.${field}`) || !expected) continue;
      if (Math.abs((s[field] as number) - expected[field]) > SUMMARY_TOLERANCE) add(`summary.${field} is ${s[field]} but the questions give ${expected[field]}`);
    }
  }
  return errors;
}

/** The sentence a file is refused with, or null when it is a measurement the planner reads. */
function refusalOf(json: unknown, now: number): string | null {
  if (!isObject(json)) return NOT_A_MEASUREMENT;
  if (json.schema !== MEASUREMENT_SCHEMA) {
    const version = typeof json.schema === 'string' && json.schema.startsWith(SCHEMA_PREFIX) ? json.schema.slice(SCHEMA_PREFIX.length) : '';
    if (/^[1-9]\d{0,5}$/.test(version) && Number(version) > SCHEMA_VERSION) {
      return `This file is version ${version} of the measurement format, which is newer than the version ${SCHEMA_VERSION} this planner reads: update the planner, or measure again with the script that came with it.`;
    }
    return NOT_A_MEASUREMENT;
  }
  const [first] = problemsOf(json, now);
  return first === undefined ? null : `This is not a valid measurement file: ${first}.`;
}

/** Reads a measurement file's text. Refuses what the planner does not read, with one sentence; never throws. `now` is the clock, for a day that has not come. */
export function parseMeasurement(text: string, now: number = Date.now()): MeasurementParse {
  if (text.length > MEASUREMENT_LIMITS.maxBytes) return { ok: false, error: TOO_LARGE };
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, error: 'The file is not valid JSON.' };
  }
  try {
    const refusal = refusalOf(json, now);
    if (refusal !== null) return { ok: false, error: refusal };
    const file = json as Json;
    const agent = file.agent as Json;
    return {
      ok: true,
      measurement: {
        measuredAt: file.measuredAt as string,
        agentName: cleanLabel(agent.name as string),
        questions: (file.questions as Json[]).map((q) => ({
          id: q.id as string,
          agentCuSeconds: q.agentCuSeconds as number,
          agentBillingRows: q.agentBillingRows as number,
          daxQueries: q.daxQueries as number,
          daxCuSeconds: q.daxCuSeconds as number,
        })),
      },
    };
  } catch {
    return { ok: false, error: 'This file could not be read as a measurement.' };
  }
}

/** What a measurement comes to: the figures the plan takes from it. */
export interface MeasurementFigures {
  questions: number;
  /** The UTC day it was measured, `YYYY-MM-DD`. */
  measuredOn: string;
  agentName: string;
  /** The mean CU-seconds of the agent's own rows per question. */
  agentCuSeconds: number;
  /** What each question's agent rows cost: the distribution a forecast draws from, so the expensive questions are not averaged away. */
  agentSamples: number[];
  /** How far the mean can be from another run's, as a share of it (the standard error, in percent). Null for one question, or when the questions cost nothing. */
  precisionPct: number | null;
  /** Billing rows of the agent per question, on average. */
  meanBillingRows: number;
  /** DAX queries per question, on average: below 1 when some questions ran none. */
  meanDaxQueries: number;
  /** The DAX queries of all the questions, and what they cost in all. */
  daxQueries: number;
  daxCuSecondsTotal: number;
  /** What a DAX query cost on average; null when no question ran one. */
  daxCuPerQuery: number | null;
}

/** How far the mean of the questions can be from another run's, as a share of it (the standard error of the mean, in percent). Null for fewer than two questions, or questions that cost nothing. */
export function precisionPctOf(samples: readonly number[]): number | null {
  const n = samples.length;
  if (n < 2) return null;
  const average = samples.reduce((sum, value) => sum + value, 0) / n;
  if (!(average > 0)) return null;
  const variance = samples.reduce((sum, value) => sum + (value - average) ** 2, 0) / (n - 1);
  return (100 * Math.sqrt(variance / n)) / average;
}

export function figuresOf(measurement: Measurement): MeasurementFigures {
  const { questions } = measurement;
  const n = questions.length;
  const samples = questions.map((q) => q.agentCuSeconds);
  const average = mean(samples);
  const daxQueries = questions.reduce((sum, q) => sum + q.daxQueries, 0);
  const daxCuSecondsTotal = questions.reduce((sum, q) => sum + q.daxCuSeconds, 0);
  return {
    questions: n,
    measuredOn: measurement.measuredAt.slice(0, 10),
    agentName: measurement.agentName,
    agentCuSeconds: average,
    agentSamples: samples,
    precisionPct: precisionPctOf(samples),
    meanBillingRows: mean(questions.map((q) => q.agentBillingRows)),
    meanDaxQueries: daxQueries / n,
    daxQueries,
    daxCuSecondsTotal,
    daxCuPerQuery: daxQueries > 0 ? daxCuSecondsTotal / daxQueries : null,
  };
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** `2026-12-08` as people read it, `8 Dec 2026`; the day itself, in UTC, with nothing of the clock of this computer in it. */
export function measuredDayText(day: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) return 'an unknown day';
  const [, year, month, date] = match;
  const name = MONTHS[Number(month) - 1];
  return name === undefined || Number(date) < 1 || Number(date) > 31 ? 'an unknown day' : `${Number(date)} ${name} ${year}`;
}
