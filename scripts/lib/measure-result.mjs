// The file that scripts/measure-data-agent.mjs writes and that the app's step 4 can read: the measured cost of the questions that were asked of one data agent. This module builds it
// (CU-milliseconds in, CU-seconds out), summarizes it, and validates it. The app's loader mirrors validateMeasurement: the names of the fields are the contract with the app and do not
// change in a version of the schema ("…/1"); a reader ignores the fields it does not know. docs/measuring-data-agents.md describes the file for a person.

export const SCHEMA = 'ai-capacity-planner/data-agent-measurement/1';
export const EVENTS_SOURCE = 'capacity events (accelerator)';
// The most that was seen between the end of an answer and the last row of that question in the accelerator was 73 s; 75 s is what the file says it allowed for.
export const LATENCY_ALLOWANCE_SECONDS = 75;
export const MAX_QUESTIONS_IN_FILE = 100;
// What the checks below allow for: the figures are written with three decimals, so a sum and its parts can differ by their rounding.
const TOTAL_TOLERANCE = 0.0015;
const SUMMARY_TOLERANCE = 0.0011;

const round3 = (value) => Math.round(value * 1000) / 1000;

export const mean = (values) => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : Number.NaN);

export function median(values) {
  if (!values.length) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

// The percentile between the closest ranks (the method of Excel's PERCENTILE.INC): with 10 values the P95 lies between the 9th and the 10th, with fewer than 20 it is close to the maximum.
export function percentile(values, p) {
  if (!values.length) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const index = (sorted.length - 1) * p;
  const low = Math.floor(index);
  const high = Math.ceil(index);
  return Number((sorted[low] + (sorted[high] - sorted[low]) * (index - low)).toFixed(10));
}

const seconds = (ms) => Math.round(ms) / 1000;
const moment = (ms) => new Date(ms).toISOString();

// questions: { id, askedMs, answeredMs, agentCuMs, agentBillingRows, background, daxQueries, daxCuMs, toolCalls, modelLoads?, modelLoadCuMs? } in order. A model load that was left out of the DAX figures
// (see measure-assign.mjs) is written as two optional fields, only for a question that had one, and a clock offset only when it was a second or more and the times were corrected by it.
export function buildMeasurement({ measuredAtMs, agent, questions, clockOffsetMs = 0 }) {
  if (!questions.length) throw new Error('A measurement needs at least one question.');
  const rows = questions.map((q) => {
    const agentCuMs = Math.round(q.agentCuMs);
    const daxCuMs = Math.round(q.daxCuMs);
    return {
      id: q.id,
      askedAt: moment(q.askedMs),
      answeredAt: moment(q.answeredMs),
      agentCuSeconds: seconds(agentCuMs),
      agentBillingRows: q.agentBillingRows,
      background: q.background,
      daxQueries: q.daxQueries,
      daxCuSeconds: seconds(daxCuMs),
      totalCuSeconds: seconds(agentCuMs + daxCuMs),
      toolCalls: q.toolCalls,
      ...(q.modelLoads > 0 ? { modelLoads: q.modelLoads, modelLoadCuSeconds: seconds(q.modelLoadCuMs) } : {}),
    };
  });
  return {
    schema: SCHEMA,
    measuredAt: moment(measuredAtMs).replace(/\.\d{3}Z$/, 'Z'),
    agent: { workspaceId: agent.workspaceId, agentId: agent.agentId, name: agent.name },
    events: { source: EVENTS_SOURCE, latencyAllowanceSeconds: LATENCY_ALLOWANCE_SECONDS, ...(Math.abs(clockOffsetMs) >= 1000 ? { clockOffsetMs: Math.round(clockOffsetMs) } : {}) },
    questions: rows,
    summary: summarize(rows),
  };
}

// The summary of questions as they are written in the file (CU-seconds).
export function summarize(rows) {
  const totals = rows.map((row) => row.totalCuSeconds);
  return {
    questions: rows.length,
    meanCuSeconds: round3(mean(totals)),
    medianCuSeconds: round3(median(totals)),
    p95CuSeconds: round3(percentile(totals, 0.95)),
    maxCuSeconds: round3(Math.max(...totals)),
    meanDaxQueries: round3(mean(rows.map((row) => row.daxQueries))),
    meanDaxCuSeconds: round3(mean(rows.map((row) => row.daxCuSeconds))),
    meanToolCalls: round3(mean(rows.map((row) => row.toolCalls))),
    meanBillingRows: round3(mean(rows.map((row) => row.agentBillingRows))),
  };
}

// ---------- the validator ----------
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UTC_MOMENT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const isNumber = (value) => typeof value === 'number' && Number.isFinite(value);
const isCount = (value) => Number.isInteger(value) && value >= 0;
const isMoment = (value) => typeof value === 'string' && UTC_MOMENT.test(value) && !Number.isNaN(Date.parse(value));
const isText = (value, max) => typeof value === 'string' && value.trim() !== '' && value.length <= max;

// Returns { ok, errors }: every problem of the file, in plain words, not only the first. Fields that are not named here are ignored, so that a later version of the tool can add some.
export function validateMeasurement(json) {
  if (!isObject(json)) return { ok: false, errors: ['The measurement must be an object.'] };
  const errors = [];
  const add = (message) => { if (errors.length < 40) errors.push(message); };
  const number = (value, path) => { if (!isNumber(value) || value < 0) { add(`${path} must be a number of at least 0`); return false; } return true; };
  const count = (value, path) => { if (!isCount(value)) { add(`${path} must be a whole number of at least 0`); return false; } return true; };

  if (json.schema !== SCHEMA) add(`schema must be "${SCHEMA}"`);
  if (!isMoment(json.measuredAt)) add('measuredAt must be a UTC moment (like 2026-12-08T11:00:00Z)');
  if (!isObject(json.agent)) add('agent must be an object');
  else {
    if (typeof json.agent.workspaceId !== 'string' || !GUID.test(json.agent.workspaceId)) add('agent.workspaceId must be a GUID');
    if (typeof json.agent.agentId !== 'string' || !GUID.test(json.agent.agentId)) add('agent.agentId must be a GUID');
    if (!isText(json.agent.name, 256)) add('agent.name must be text (at most 256 characters)');
  }
  if (!isObject(json.events)) add('events must be an object');
  else {
    if (!isText(json.events.source, 200)) add('events.source must be text');
    number(json.events.latencyAllowanceSeconds, 'events.latencyAllowanceSeconds');
    if (json.events.clockOffsetMs !== undefined && !isNumber(json.events.clockOffsetMs)) add('events.clockOffsetMs must be a number');
  }

  let questionsAreSound = false;
  if (!Array.isArray(json.questions) || json.questions.length === 0) add('questions must hold at least one question');
  else if (json.questions.length > MAX_QUESTIONS_IN_FILE) add(`questions must hold at most ${MAX_QUESTIONS_IN_FILE} questions`);
  else {
    questionsAreSound = true;
    const ids = new Set();
    json.questions.forEach((q, i) => {
      const at = `questions[${i}]`;
      if (!isObject(q)) { add(`${at} must be an object`); questionsAreSound = false; return; }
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
      if (isNumber(q.agentCuSeconds) && isNumber(q.daxCuSeconds) && isNumber(q.totalCuSeconds) && Math.abs(q.totalCuSeconds - (q.agentCuSeconds + q.daxCuSeconds)) > TOTAL_TOLERANCE) {
        add(`${at}.totalCuSeconds must be the agent plus the DAX (${round3(q.agentCuSeconds + q.daxCuSeconds)}), not ${q.totalCuSeconds}`);
      }
      if (errors.length > before) questionsAreSound = false;
    });
  }

  if (!isObject(json.summary)) add('summary must be an object');
  else {
    const s = json.summary;
    const expected = questionsAreSound ? summarize(json.questions) : null;
    if (!isCount(s.questions)) add('summary.questions must be a whole number of at least 0');
    else if (Array.isArray(json.questions) && s.questions !== json.questions.length) add(`summary.questions is ${s.questions} but the file holds ${json.questions.length} questions`);
    for (const field of ['meanCuSeconds', 'medianCuSeconds', 'p95CuSeconds', 'maxCuSeconds', 'meanDaxQueries', 'meanDaxCuSeconds', 'meanToolCalls', 'meanBillingRows']) {
      if (!number(s[field], `summary.${field}`) || !expected) continue;
      if (Math.abs(s[field] - expected[field]) > SUMMARY_TOLERANCE) add(`summary.${field} is ${s[field]} but the questions give ${expected[field]}`);
    }
  }
  return { ok: errors.length === 0, errors };
}
