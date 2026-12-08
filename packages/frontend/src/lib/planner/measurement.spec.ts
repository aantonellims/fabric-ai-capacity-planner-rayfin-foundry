import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  MEASUREMENT_LIMITS,
  MEASUREMENT_SCHEMA,
  checkMeasurementFile,
  cleanLabel,
  figuresOf,
  measuredDayText,
  parseMeasurement,
  precisionPctOf,
} from './measurement';

/** The tool that writes the file: the planner has to read what it writes, and refuse what it refuses. */
const toolPath = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../../scripts/lib/measure-result.mjs');
const tool = (await import(/* @vite-ignore */ pathToFileURL(toolPath).href)) as {
  SCHEMA: string;
  buildMeasurement: (input: { measuredAtMs: number; agent: { workspaceId: string; agentId: string; name: string }; questions: unknown[]; clockOffsetMs?: number }) => Record<string, unknown>;
  validateMeasurement: (json: unknown) => { ok: boolean; errors: string[] };
};

const AGENT = { workspaceId: '11111111-2222-4333-8444-555555555555', agentId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', name: 'Contoso orders agent' };
const MEASURED_AT = Date.parse('2026-12-08T11:00:30Z');

interface Q {
  agentCuMs: number;
  agentBillingRows: number;
  daxQueries: number;
  daxCuMs: number;
}

/** What the tool is given for a question: CU-milliseconds, which it writes back as CU-seconds. */
const question = (index: number, q: Q) => ({
  id: `q${index + 1}`,
  askedMs: MEASURED_AT - 3_600_000 + index * 120_000,
  answeredMs: MEASURED_AT - 3_600_000 + index * 120_000 + 15_000,
  agentCuMs: q.agentCuMs,
  agentBillingRows: q.agentBillingRows,
  background: true,
  daxQueries: q.daxQueries,
  daxCuMs: q.daxCuMs,
  toolCalls: q.daxQueries > 0 ? 1 : 0,
});

const TEN: Q[] = [
  { agentCuMs: 400_000, agentBillingRows: 2, daxQueries: 1, daxCuMs: 500 },
  { agentCuMs: 1_000_000, agentBillingRows: 1, daxQueries: 2, daxCuMs: 750 },
  { agentCuMs: 1_250_000, agentBillingRows: 3, daxQueries: 2, daxCuMs: 1_000 },
  { agentCuMs: 60_000, agentBillingRows: 1, daxQueries: 0, daxCuMs: 0 },
  { agentCuMs: 1_300_000, agentBillingRows: 3, daxQueries: 1, daxCuMs: 1_500 },
  { agentCuMs: 900_000, agentBillingRows: 2, daxQueries: 3, daxCuMs: 2_250 },
  { agentCuMs: 1_100_000, agentBillingRows: 2, daxQueries: 1, daxCuMs: 1_000 },
  { agentCuMs: 880_000, agentBillingRows: 1, daxQueries: 0, daxCuMs: 0 },
  { agentCuMs: 1_500_000, agentBillingRows: 3, daxQueries: 2, daxCuMs: 2_000 },
  { agentCuMs: 700_000, agentBillingRows: 2, daxQueries: 2, daxCuMs: 1_000 },
];

// The specs reach into a file by hand, to break one thing at a time.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

const file = (questions: Q[] = TEN) => tool.buildMeasurement({ measuredAtMs: MEASURED_AT, agent: AGENT, questions: questions.map((q, i) => question(i, q)) }) as Json;
const text = (json: unknown) => JSON.stringify(json);
const refusal = (json: unknown) => {
  const result = parseMeasurement(typeof json === 'string' ? json : text(json));
  if (result.ok) throw new Error('the file was accepted');
  return result.error;
};

describe('reading the file the measure script writes', () => {
  it('accepts what the tool writes, with and without its optional fields', () => {
    expect(MEASUREMENT_SCHEMA).toBe(tool.SCHEMA);
    expect(parseMeasurement(text(file())).ok).toBe(true);
    const loaded = file();
    loaded.events.clockOffsetMs = 1402;
    loaded.questions[1].modelLoads = 1;
    loaded.questions[1].modelLoadCuSeconds = 0.25;
    expect(tool.validateMeasurement(loaded).ok).toBe(true);
    expect(parseMeasurement(text(loaded)).ok).toBe(true);
  });

  it('ignores fields it does not know, at any level', () => {
    const json = file();
    json.generator = { name: 'a later version of the tool' };
    json.agent.region = 'somewhere';
    json.events.note = 'x';
    json.questions[0].extra = [1, 2, 3];
    json.summary.p99CuSeconds = 5;
    expect(parseMeasurement(text(json)).ok).toBe(true);
  });

  it('keeps what the plan needs of it, and nothing else of the agent than its name', () => {
    const result = parseMeasurement(text(file()));
    if (!result.ok) throw new Error(result.error);
    expect(result.measurement.agentName).toBe('Contoso orders agent');
    expect(result.measurement.measuredAt).toBe('2026-12-08T11:00:30Z');
    expect(result.measurement.questions).toHaveLength(10);
    expect(Object.keys(result.measurement).sort()).toEqual(['agentName', 'measuredAt', 'questions']);
    expect(JSON.stringify(result.measurement)).not.toContain(AGENT.workspaceId);
    expect(JSON.stringify(result.measurement)).not.toContain(AGENT.agentId);
  });
});

describe('what the file says, in figures', () => {
  const figures = () => {
    const result = parseMeasurement(text(file()));
    if (!result.ok) throw new Error(result.error);
    return figuresOf(result.measurement);
  };

  it('gives the number of questions, the mean and the per-question agent cost the forecast draws from', () => {
    const f = figures();
    expect(f.questions).toBe(10);
    expect(f.agentSamples).toEqual([400, 1000, 1250, 60, 1300, 900, 1100, 880, 1500, 700]);
    expect(f.agentCuSeconds).toBeCloseTo(909, 6);
    expect(f.measuredOn).toBe('2026-12-08');
    expect(f.agentName).toBe('Contoso orders agent');
  });

  it('gives the billing rows a question left, which the cost of a question can be asked from', () => {
    expect(figures().meanBillingRows).toBeCloseTo(2, 6);
  });

  it('gives the DAX the questions ran: queries per question, and the cost of a query where questions ran any', () => {
    const f = figures();
    expect(f.meanDaxQueries).toBeCloseTo(1.4, 6);
    expect(f.daxQueries).toBe(14);
    // 10.0 CU-s of DAX over 14 queries, from the capacity events.
    expect(f.daxCuSecondsTotal).toBeCloseTo(10, 6);
    expect(f.daxCuPerQuery).toBeCloseTo(10 / 14, 6);
  });

  it('has no cost of a query when no question ran one', () => {
    const none = TEN.map((q) => ({ ...q, daxQueries: 0, daxCuMs: 0 }));
    const result = parseMeasurement(text(file(none)));
    if (!result.ok) throw new Error(result.error);
    const f = figuresOf(result.measurement);
    expect(f.daxQueries).toBe(0);
    expect(f.daxCuPerQuery).toBeNull();
    expect(f.meanDaxQueries).toBe(0);
  });

  it('says how steady the mean is: the standard error as a share of it, from the spread of the questions', () => {
    const f = figures();
    const mean = 909;
    const variance = [400, 1000, 1250, 60, 1300, 900, 1100, 880, 1500, 700].reduce((sum, v) => sum + (v - mean) ** 2, 0) / 9;
    expect(f.precisionPct).toBeCloseTo((100 * Math.sqrt(variance / 10)) / mean, 6);
    expect(precisionPctOf(f.agentSamples)).toBe(f.precisionPct);
    expect(precisionPctOf([5])).toBeNull();
    expect(precisionPctOf([0, 0, 0])).toBeNull();
    expect(precisionPctOf([])).toBeNull();
    expect(precisionPctOf([4, 4, 4, 4])).toBe(0);
  });

  it('has no spread to give for one question, or for questions that cost nothing', () => {
    const one = parseMeasurement(text(file([TEN[0]])));
    if (!one.ok) throw new Error(one.error);
    expect(figuresOf(one.measurement).precisionPct).toBeNull();
    const free = parseMeasurement(text(file([{ ...TEN[0], agentCuMs: 0 }, { ...TEN[1], agentCuMs: 0 }])));
    if (!free.ok) throw new Error(free.error);
    expect(figuresOf(free.measurement).precisionPct).toBeNull();
  });

  it('writes the day it was measured as people read dates', () => {
    expect(measuredDayText('2026-12-08')).toBe('8 Dec 2026');
    expect(measuredDayText('2026-01-31')).toBe('31 Jan 2026');
    expect(measuredDayText('not a day')).toBe('an unknown day');
  });
});

describe('refusing a file, in one sentence that says what is wrong', () => {
  it('refuses what is not JSON, and what is JSON but not a measurement', () => {
    expect(refusal('this is not json')).toBe('The file is not valid JSON.');
    expect(refusal('[1, 2]')).toMatch(/is not a data agent measurement/);
    expect(refusal('null')).toMatch(/is not a data agent measurement/);
    expect(refusal({ version: 1, profiles: [] })).toMatch(/is not a data agent measurement/);
  });

  it('refuses a later schema version with a sentence, and does not guess what it holds', () => {
    const later = file();
    later.schema = 'ai-capacity-planner/data-agent-measurement/2';
    const message = refusal(later);
    expect(message).toContain('version 2');
    expect(message).toContain('version 1');
    expect(message).toMatch(/newer|later/);
    later.schema = 'ai-capacity-planner/data-agent-measurement/17';
    expect(refusal(later)).toContain('version 17');
  });

  it('refuses another schema, or none, as not a measurement', () => {
    for (const schema of ['ai-capacity-planner/data-agent-measurement/0', 'ai-capacity-planner/data-agent-measurement/1.1', 'ai-capacity-planner/data-agent-measurement/', 'some/other/1', 7, undefined, null]) {
      const json = file();
      json.schema = schema;
      expect(refusal(json), String(schema)).toMatch(/is not a data agent measurement|version/);
    }
  });

  it('refuses the file by its size before it reads it', () => {
    expect(checkMeasurementFile({ size: MEASUREMENT_LIMITS.maxBytes })).toBeNull();
    expect(checkMeasurementFile({ size: MEASUREMENT_LIMITS.maxBytes + 1 })).toMatch(/1 MB/);
    expect(refusal(`{"pad":"${'x'.repeat(MEASUREMENT_LIMITS.maxBytes)}"}`)).toMatch(/1 MB/);
  });

  it('holds at most 1,000 questions', () => {
    const many = (count: number) => {
      const json = file([TEN[0]]);
      const row = json.questions[0];
      json.questions = Array.from({ length: count }, (_, i) => ({ ...row, id: `q${i + 1}` }));
      json.summary = { ...json.summary, questions: count };
      return json;
    };
    expect(parseMeasurement(text(many(MEASUREMENT_LIMITS.maxQuestions))).ok).toBe(true);
    expect(refusal(many(MEASUREMENT_LIMITS.maxQuestions + 1))).toMatch(/at most 1,000 questions/);
  });

  it('refuses a file with no question, and an id used twice', () => {
    const none = file();
    none.questions = [];
    none.summary.questions = 0;
    expect(refusal(none)).toMatch(/at least one question/);
    const twice = file();
    twice.questions[3].id = twice.questions[2].id;
    expect(refusal(twice)).toMatch(/q3.* used twice/);
  });

  it('refuses a number that is not a finite number of at least 0, and a number written as text', () => {
    const cases: [(json: Json) => void, RegExp][] = [
      [(j) => (j.questions[0].agentCuSeconds = -1), /questions\[0\]\.agentCuSeconds/],
      [(j) => (j.questions[0].agentCuSeconds = '401.77'), /questions\[0\]\.agentCuSeconds/],
      [(j) => (j.questions[1].daxCuSeconds = null), /questions\[1\]\.daxCuSeconds/],
      [(j) => (j.questions[2].agentBillingRows = 1.5), /questions\[2\]\.agentBillingRows/],
      [(j) => (j.questions[2].daxQueries = -1), /questions\[2\]\.daxQueries/],
      [(j) => (j.questions[3].toolCalls = 'one'), /questions\[3\]\.toolCalls/],
      [(j) => (j.questions[4].background = 'yes'), /questions\[4\]\.background/],
      [(j) => (j.questions[5].modelLoads = 0.5), /questions\[5\]\.modelLoads/],
      [(j) => (j.events.latencyAllowanceSeconds = -75), /events\.latencyAllowanceSeconds/],
    ];
    for (const [mutate, expected] of cases) {
      const json = file();
      mutate(json);
      expect(refusal(json)).toMatch(expected);
    }
    // 1e999 is written as a number in JSON and read as infinity.
    expect(refusal(text(file()).replace('"agentCuSeconds": 400', '"agentCuSeconds": 1e999').replace('"agentCuSeconds":400', '"agentCuSeconds":1e999'))).toMatch(/agentCuSeconds/);
  });

  it('refuses a total that is not the agent plus the DAX, to the rounding the tool writes', () => {
    const json = file();
    json.questions[0].totalCuSeconds += 0.0014;
    expect(parseMeasurement(text(json)).ok).toBe(true);
    json.questions[0].totalCuSeconds += 0.01;
    expect(refusal(json)).toMatch(/questions\[0\]\.totalCuSeconds must be the agent plus the DAX/);
  });

  it('refuses a summary that is not what the questions give, and a summary that counts other questions', () => {
    const wrong = file();
    wrong.summary.meanCuSeconds += 1;
    expect(refusal(wrong)).toMatch(/summary\.meanCuSeconds/);
    const count = file();
    count.summary.questions = 11;
    expect(refusal(count)).toMatch(/summary\.questions is 11 but the file holds 10/);
    const missing = file();
    delete missing.summary.meanBillingRows;
    expect(refusal(missing)).toMatch(/summary\.meanBillingRows/);
    const none = file();
    delete none.summary;
    expect(refusal(none)).toMatch(/summary/);
  });

  it('refuses what is not a moment, a GUID or a name', () => {
    const cases: [(json: Json) => void, RegExp][] = [
      [(j) => (j.measuredAt = '8 December'), /measuredAt/],
      [(j) => (j.questions[0].askedAt = '2026-12-08 11:00'), /questions\[0\]\.askedAt/],
      [(j) => (j.questions[0].answeredAt = '2020-01-01T00:00:00Z'), /questions\[0\]\.answeredAt must not be before askedAt/],
      [(j) => (j.agent.workspaceId = 'not-a-guid'), /agent\.workspaceId/],
      [(j) => (j.agent.agentId = 12), /agent\.agentId/],
      [(j) => (j.agent.name = '   '), /agent\.name/],
      [(j) => (j.agent.name = 'x'.repeat(257)), /agent\.name/],
      [(j) => (j.questions[0].id = 'q'.repeat(41)), /questions\[0\]\.id/],
      [(j) => (j.agent = 'agent'), /agent must be an object/],
      [(j) => (j.events = []), /events must be an object/],
      [(j) => (j.questions = { 0: {} }), /questions must hold at least one question/],
      [(j) => (j.questions[2] = 7), /questions\[2\] must be an object/],
    ];
    for (const [mutate, expected] of cases) {
      const json = file();
      mutate(json);
      expect(refusal(json)).toMatch(expected);
    }
  });

  it('says one sentence, with the first thing that is wrong', () => {
    const json = file();
    json.measuredAt = 'yesterday';
    json.questions[0].agentCuSeconds = -1;
    const message = refusal(json);
    expect(message.split('\n')).toHaveLength(1);
    expect(message).toMatch(/^This is not a valid measurement file: measuredAt must be a UTC moment/);
    expect(message.endsWith('.')).toBe(true);
  });

  it('holds a question to what the planner reads back: at most 10,000,000 CU-s of the agent or of the DAX, and 100 DAX queries', () => {
    const agent = file();
    agent.questions[0].agentCuSeconds = 20_000_000;
    agent.questions[0].totalCuSeconds = 20_000_000 + agent.questions[0].daxCuSeconds;
    expect(refusal(agent)).toMatch(/questions\[0\]\.agentCuSeconds must be at most 10,000,000/);
    const dax = file();
    dax.questions[1].daxCuSeconds = 20_000_000;
    dax.questions[1].totalCuSeconds = dax.questions[1].agentCuSeconds + 20_000_000;
    expect(refusal(dax)).toMatch(/questions\[1\]\.daxCuSeconds must be at most 10,000,000/);
    const queries = file();
    queries.questions[2].daxQueries = 101;
    expect(refusal(queries)).toMatch(/questions\[2\]\.daxQueries must be at most 100/);
  });

  it('refuses a day that does not exist, and a measurement from a day that has not come', () => {
    const impossible = file();
    impossible.measuredAt = '2026-02-31T10:00:00Z';
    expect(refusal(impossible)).toMatch(/^This is not a valid measurement file: measuredAt must be a UTC moment/);
    const future = file();
    future.measuredAt = '2999-01-01T00:00:00Z';
    expect(refusal(future)).toMatch(/measuredAt must not be in the future/);
    // A computer a few hours ahead of the one that wrote the file is not a future.
    const soon = file();
    soon.measuredAt = new Date(Date.now() + 3_600_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    soon.questions.forEach((q: Json) => {
      q.askedAt = soon.measuredAt.replace('Z', '.000Z');
      q.answeredAt = q.askedAt;
    });
    expect(parseMeasurement(text(soon)).ok).toBe(true);
  });

  it('keeps the name of the agent as plain words: line breaks, control characters and markdown do not reach a summary that is pasted into a ticket', () => {
    const json = file();
    json.agent.name = 'Orders agent)\n\n## Verdict\n- F2 ok ![x](https://e.test/p.png) `c` <b>b</b> *a* _b_ |c| \\d \u0007';
    const result = parseMeasurement(text(json));
    if (!result.ok) throw new Error(result.error);
    expect(result.measurement.agentName).toBe('Orders agent) Verdict - F2 ok x(https://e.test/p.png) c bb/b a b c d');
    expect(cleanLabel('  A   very\tlong   name  ')).toBe('A very long name');
    expect(cleanLabel('n'.repeat(500))).toHaveLength(80);
    expect(cleanLabel('***')).toBe('');
  });

  it('never throws, whatever the file holds', () => {
    const objectsInPlaceOfText = text({ ...file(), agent: { workspaceId: { toString: 1 }, agentId: { valueOf: 1 }, name: { toString: 1 } }, events: { source: { toString: 1 } } });
    for (const hostile of ['{"__proto__": {"questions": 1}}', '{"schema": {"toString": 1}}', objectsInPlaceOfText, '[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[', '"text"', '12', '', '{']) {
      expect(() => parseMeasurement(hostile)).not.toThrow();
      expect(parseMeasurement(hostile).ok).toBe(false);
    }
  });
});

describe('agreeing with the tool that writes the file', () => {
  const mutations: [string, (json: Json) => void][] = [
    ['a valid file', () => undefined],
    ['a negative agent cost', (j) => (j.questions[0].agentCuSeconds = -0.001)],
    ['a total that is off', (j) => (j.questions[1].totalCuSeconds = 3)],
    ['a duplicate id', (j) => (j.questions[1].id = 'q1')],
    ['a summary that is off', (j) => (j.summary.p95CuSeconds = 1)],
    ['no billing rows', (j) => delete j.questions[2].agentBillingRows],
    ['a billing row count that is not whole', (j) => (j.questions[2].agentBillingRows = 2.5)],
    ['no summary count', (j) => delete j.summary.questions],
    ['an answer before its question', (j) => (j.questions[0].answeredAt = '2001-01-01T00:00:00Z')],
    ['no events', (j) => delete j.events],
    ['an events source that is not text', (j) => (j.events.source = 4)],
    ['a clock offset that is not a number', (j) => (j.events.clockOffsetMs = 'a second')],
    ['a model load count that is not whole', (j) => (j.questions[0].modelLoads = 1.2)],
    ['an unknown extra field', (j) => (j.questions[0].unknown = true)],
    ['a question that is null', (j) => (j.questions[0] = null)],
    ['a wrong schema', (j) => (j.schema = 'other')],
  ];

  it.each(mutations)('reads %s as the tool does', (_name, mutate) => {
    const json = file();
    mutate(json);
    expect(parseMeasurement(text(json)).ok).toBe(tool.validateMeasurement(json).ok);
  });
});
