import { describe, expect, it } from 'vitest';
import { agentBasisOf, agentFromRows, agentRowsSource, normalizeAgentBasis } from './agent-basis';
import type { ParametricProfile } from './types';

/** Invented: a day of the data agents of a capacity read from FUAM, 53 billing rows and 36,666.43 CU-s in all. */
const SUMMARY = { requests: 53, agents: 2, cuSeconds: 36_666.43 / 53, sufficiency: 'enough' as const, range: null };

const source = agentRowsSource(SUMMARY, 1);

const profile = (agentCuSeconds: number, agentBasis?: unknown): ParametricProfile => ({
  kind: 'parametric',
  id: 'p',
  name: 'P',
  queriesPerQuestion: 3,
  daxCuMedian: 1,
  daxCuP95: 2,
  agentCuSeconds,
  ...(agentBasis ? { agentBasis: agentBasis as ParametricProfile['agentBasis'] } : {}),
});

describe('the cost of a question from the billing rows of the capacity’s agents', () => {
  it('has a figure per billing row, and nothing per question', () => {
    expect(source).not.toBeNull();
    expect(source?.perRowCuSeconds).toBeCloseTo(691.8, 1);
    expect(source).toMatchObject({ rows: 53, agents: 2, days: 1 });
  });

  it('is not a source when the history holds too few rows or none', () => {
    expect(agentRowsSource({ ...SUMMARY, sufficiency: 'none' }, 14)).toBeNull();
    expect(agentRowsSource({ ...SUMMARY, cuSeconds: null }, 14)).toBeNull();
  });

  it('has no cost per question while nobody says how many rows a question leaves', () => {
    expect(source && agentFromRows(source, {})).toBeNull();
    expect(source && agentFromRows(source, { rowsPerQuestion: 0 })).toBeNull();
    expect(source && agentFromRows(source, { rowsPerQuestion: -2 })).toBeNull();
    expect(source && agentFromRows(source, { questions: 0 })).toBeNull();
  });

  it('is the rows a question leaves times the cost of a row, when that was typed', () => {
    const result = source && agentFromRows(source, { rowsPerQuestion: 2.2 });
    expect(result?.cuSeconds).toBe(Math.round(2.2 * (36_666.43 / 53)));
    expect(result?.basis).toMatchObject({ kind: 'rows', rowsPerQuestion: 2.2, rows: 53, agents: 2, days: 1, cuSeconds: result?.cuSeconds });
  });

  it('is the total over the questions, only when the questions were typed', () => {
    const result = source && agentFromRows(source, { questions: 24 });
    expect(result?.cuSeconds).toBe(Math.round(36_666.43 / 24));
    expect(result?.basis).toMatchObject({ kind: 'rows', rowsPerQuestion: 53 / 24 });
  });

  it('takes the rows a question leaves when both were typed', () => {
    const result = source && agentFromRows(source, { rowsPerQuestion: 1, questions: 24 });
    expect(result?.cuSeconds).toBe(Math.round(36_666.43 / 53));
  });

  it('never gives less than one CU-s for a question that leaves rows', () => {
    const cheap = agentRowsSource({ requests: 40, agents: 1, cuSeconds: 0.2, sufficiency: 'enough' }, 14);
    expect(cheap && agentFromRows(cheap, { rowsPerQuestion: 1 })?.cuSeconds).toBe(1);
  });
});

describe('what a saved plan says its agent cost rests on', () => {
  const rows = { kind: 'rows', cuSeconds: 1522, rowsPerQuestion: 2.2, perRowCuSeconds: 691.8, rows: 53, agents: 2, days: 14 };
  // 4,000 fresh input tokens at 100, 4,000 cached at 10 and 500 output at 400, per 1,000: 400 + 40 + 200.
  const tokens = { kind: 'tokens', cuSeconds: 640, inputTokens: 8000, cachedSharePct: 50, outputTokens: 500 };

  it('keeps a basis of the rows or the tokens while the plan holds the figure it gave', () => {
    expect(normalizeAgentBasis(rows, 1522)).toEqual(rows);
    expect(normalizeAgentBasis(tokens, 640)).toEqual(tokens);
    expect(agentBasisOf(profile(1522, rows))).toEqual(rows);
    expect(agentBasisOf(profile(640, tokens))).toEqual(tokens);
  });

  it('lets go of it when the figure is another', () => {
    expect(normalizeAgentBasis(rows, 1600)).toBeUndefined();
    expect(normalizeAgentBasis(tokens, 641)).toBeUndefined();
    expect(agentBasisOf(profile(1600, rows))).toBeNull();
  });

  it('refuses what cannot be: no rows, a negative share, a figure out of bounds', () => {
    expect(normalizeAgentBasis({ ...rows, rows: 0 }, 1522)).toBeUndefined();
    expect(normalizeAgentBasis({ ...rows, rowsPerQuestion: 0 }, 1522)).toBeUndefined();
    expect(normalizeAgentBasis({ ...rows, days: 400 }, 1522)).toBeUndefined();
    expect(normalizeAgentBasis({ ...tokens, cachedSharePct: 130 }, 640)).toBeUndefined();
    expect(normalizeAgentBasis({ ...tokens, inputTokens: -1 }, 640)).toBeUndefined();
    expect(normalizeAgentBasis({ kind: 'rows' }, 1522)).toBeUndefined();
  });

  it('refuses a basis whose arithmetic is false: the figure is not what its rows or its tokens come to', () => {
    // One row of 1 CU-s cannot make 5,000 CU-s for a question.
    expect(normalizeAgentBasis({ ...rows, rowsPerQuestion: 1, perRowCuSeconds: 1, cuSeconds: 5000 }, 5000)).toBeUndefined();
    expect(normalizeAgentBasis({ ...rows, cuSeconds: 1000 }, 1000)).toBeUndefined();
    // Twenty tokens cannot cost 5,000 CU-s.
    expect(normalizeAgentBasis({ ...tokens, inputTokens: 10, outputTokens: 10, cuSeconds: 5000 }, 5000)).toBeUndefined();
    expect(normalizeAgentBasis({ ...tokens, cuSeconds: 900 }, 900)).toBeUndefined();
  });

  it('keeps the DAX figures only of a measurement file: a figure typed by hand does not set what a query costs', () => {
    const typed = { kind: 'measured', entry: 'typed', cuSeconds: 1200, questions: 12, measuredOn: '2026-12-01', method: 'other', dax: { meanQueriesPerQuestion: 2, queriesPerQuestion: 2, daxCuMedian: 0.5, daxCuP95: 2 } };
    const read = normalizeAgentBasis(typed, 1200);
    expect(read).toMatchObject({ kind: 'measured', entry: 'typed' });
    expect(read).not.toHaveProperty('dax');
  });
});
