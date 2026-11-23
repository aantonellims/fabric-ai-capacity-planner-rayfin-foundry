import { describe, expect, it } from 'vitest';

import type { MeasuredQuestion, ProbePlanRequest } from './contracts';
import { ADVISORY_REFUSALS, NO_QUESTIONS, ProbeGate, buildProbePlan, type PlanContext, type ProbePlan } from './probes';
import { RETAIL_INDEX } from './retail-fixture';

const NOW = new Date('2026-11-19T10:00:00.000Z');
const MODEL_ID = '5d1f0c2e-aaaa-4bbb-8ccc-0123456789ab';

const QUESTIONS: MeasuredQuestion[] = [
  { id: 'q1', text: 'What are our total sales?' },
  { id: 'q2', text: 'Which categories bring in the most, and at what margin?' },
  { id: 'q3', text: 'What is our year-to-date revenue?' },
  { id: 'q4', text: 'How many refund requests came in last quarter?' },
];

const DAX = {
  q1: `EVALUATE ROW("t", [Total Sales])`,
  q2: `EVALUATE SUMMARIZECOLUMNS('Product'[Category], "s", [Total Sales], "m", [Margin %]) ORDER BY [s] DESC`,
  q3: `EVALUATE ROW("ytd", CALCULATE([Total Sales], DATESYTD('Date'[Date])))`,
};

const pattern = (id: keyof typeof DAX, over: Record<string, unknown> = {}) => ({ id, tier: 'slice' as const, description: 'the advisor’s own words', dax: DAX[id], weight: 0.9, ...over });
const request = (patch: Partial<ProbePlanRequest> = {}): ProbePlanRequest => ({
  modelArtifactId: MODEL_ID,
  modelName: 'Retail',
  origin: 'questions',
  patterns: [pattern('q1'), pattern('q2'), pattern('q3')],
  unanswered: [{ id: 'q4', reason: 'The model has no table of refunds.' }],
  ...patch,
});
const context = (patch: Partial<PlanContext> = {}): PlanContext => ({ catalog: RETAIL_INDEX, settings: { queries: 24, mix: { simple: 40, medium: 40, complex: 20 } }, attempt: 0, questions: QUESTIONS, ...patch });

function built(req: ProbePlanRequest, ctx: PlanContext = context()): ProbePlan {
  const result = buildProbePlan(req, NOW, ctx);
  if (!result.ok) throw new Error(`refused: ${result.issues.join(' | ')}`);
  return result.plan;
}
function refused(req: ProbePlanRequest, ctx: PlanContext = context()): string {
  const result = buildProbePlan(req, NOW, ctx);
  if (result.ok) throw new Error('expected the plan to be refused');
  return result.issues.join(' | ');
}

describe('a plan of the admin’s own questions', () => {
  it('keeps the admin’s words, runs each query once and counts every question the same', () => {
    const plan = built(request());
    expect(plan.origin).toBe('questions');
    expect(plan.patterns.map((p) => p.id)).toEqual(['q1', 'q2', 'q3']);
    expect(plan.patterns.map((p) => p.description)).toEqual(['What are our total sales?', 'Which categories bring in the most, and at what margin?', 'What is our year-to-date revenue?']);
    expect(plan.patterns.every((p) => p.executions === 1)).toBe(true);
    expect(plan.patterns.every((p) => Math.abs(p.weight - 1 / 3) < 1e-9)).toBe(true);
    expect(plan.totalExecutions).toBe(3);
    expect(plan.repeats).toBe(1);
  });

  it('ignores the number and the mix of test queries the admin chose in step 4', () => {
    const plan = built(request({ targetQueries: 60, complexityMix: { simple: 0, medium: 0, complex: 100 } }));
    expect(plan.totalExecutions).toBe(3);
    expect(plan.asked).toBeNull();
    expect(plan.coverage).toBeUndefined();
  });

  it('says which questions the model cannot answer, with the reason', () => {
    const plan = built(request());
    expect(plan.questions).toEqual({ asked: 4, unanswered: [{ id: 'q4', text: 'How many refund requests came in last quarter?', reason: 'The model has no table of refunds.' }] });
  });

  it('reads each query’s complexity from its DAX', () => {
    const plan = built(request());
    expect(plan.patterns[0].complexity).toBe('simple');
    expect(plan.patterns.every((p) => p.complexity !== undefined)).toBe(true);
  });

  it('keeps the questions in the order the admin gave them, whatever the order of the patterns', () => {
    const plan = built(request({ patterns: [pattern('q3'), pattern('q1'), pattern('q2')] }));
    expect(plan.patterns.map((p) => p.id)).toEqual(['q1', 'q2', 'q3']);
  });

  it('accepts the ids in any case', () => {
    const plan = built(request({ patterns: [pattern('q1', { id: 'Q1' }), pattern('q2'), pattern('q3')], unanswered: [{ id: 'Q4', reason: 'No refunds table.' }] }));
    expect(plan.patterns.map((p) => p.id)).toEqual(['q1', 'q2', 'q3']);
    expect(plan.questions?.unanswered.map((u) => u.id)).toEqual(['q4']);
  });

  it('leaves a query the gate can run: only the planned queries are approved', () => {
    const plan = built(request());
    const gate = new ProbeGate(plan);
    expect(gate.check({ artifactId: MODEL_ID, daxQueries: [DAX.q1], maxRows: 100 })).toEqual({ approve: true, kind: 'probe', patternIds: ['q1'] });
    expect(gate.check({ artifactId: MODEL_ID, daxQueries: [`EVALUATE ROW("x", [Margin %])`], maxRows: 100 })).toMatchObject({ approve: false });
  });
});

describe('what the app refuses', () => {
  it('a plan with no question from the admin', () => {
    expect(refused(request(), context({ questions: [] }))).toBe(NO_QUESTIONS);
    expect(refused(request(), context({ questions: null }))).toBe(NO_QUESTIONS);
  });

  it('a question with neither a query nor a reason, naming it with the admin’s words', () => {
    const issues = refused(request({ unanswered: [] }));
    expect(issues).toContain('A question has no query yet');
    expect(issues).toContain('"q4" (How many refund requests came in last quarter?)');
  });

  it('says how many are missing and names the first ones', () => {
    const issues = refused(request({ patterns: [pattern('q1')], unanswered: [] }));
    expect(issues).toContain('3 questions have no query yet');
    expect(issues).toContain('"q2"');
    expect(issues).toContain('"q4"');
  });

  it('a pattern that is not one of the admin’s questions', () => {
    const issues = refused(request({ patterns: [pattern('q1'), pattern('q2'), pattern('q3'), pattern('q3', { id: 'extra' })] }));
    expect(issues).toContain('Pattern "extra" is not one of the admin\'s questions');
    expect(issues).toContain('q1, q2, q3, q4');
  });

  it('two patterns for one question', () => {
    expect(refused(request({ patterns: [pattern('q1'), pattern('q1', { dax: DAX.q2 }), pattern('q2'), pattern('q3')] }))).toContain('Question "q1" has more than one pattern');
  });

  it('a question that has a query and is also declared unanswerable', () => {
    expect(refused(request({ unanswered: [{ id: 'q4', reason: 'No refunds.' }, { id: 'q1', reason: 'No sales.' }] }))).toContain('has a query and is also listed as unanswered');
  });

  it('an unanswered id that is not a question', () => {
    expect(refused(request({ unanswered: [{ id: 'q4', reason: 'No refunds.' }, { id: 'q9', reason: 'Nope.' }] }))).toContain('unanswered "q9" is not one of the admin\'s questions');
  });

  it('the same query for two questions', () => {
    expect(refused(request({ patterns: [pattern('q1'), pattern('q2', { dax: DAX.q1 }), pattern('q3')] }))).toContain('has the same query as "q1"');
  });

  it('a query that is not valid DAX, or only reads metadata', () => {
    expect(refused(request({ patterns: [pattern('q1', { dax: 'EVALUATE ROW("a", 1' }), pattern('q2'), pattern('q3')] }))).toContain('"q1"');
    expect(refused(request({ patterns: [pattern('q1', { dax: 'EVALUATE INFO.VIEW.TABLES()' }), pattern('q2'), pattern('q3')] }))).toContain('metadata');
  });

  it('a query that names something the model lacks, until the advisor has been sent back twice', () => {
    const bad = request({ patterns: [pattern('q1', { dax: `EVALUATE ROW("t", SUM(Refunds[Amount]))` }), pattern('q2'), pattern('q3')] });
    for (let attempt = 0; attempt < ADVISORY_REFUSALS; attempt++) {
      expect(refused(bad, context({ attempt }))).toContain('A query names something the model does not have');
    }
    const plan = built(bad, context({ attempt: ADVISORY_REFUSALS }));
    expect(plan.patterns.map((p) => p.id)).toEqual(['q2', 'q3']);
    expect(plan.questions?.unanswered.map((u) => u.id)).toEqual(['q1', 'q4']);
    expect(plan.questions?.unanswered[0].reason).toContain('names something the model does not have');
    expect(plan.warnings.join(' ')).toContain('left out');
  });

  it('a refusal for a name the model lacks lists the model’s own names, so the advisor corrects the name and does not guess again', () => {
    const wrongColumn = request({ patterns: [pattern('q1', { dax: `EVALUATE ROW("t", SUM(Sales[Revenue]))` }), pattern('q2'), pattern('q3')] });
    expect(refused(wrongColumn, context({ attempt: 0 }))).toContain(
      'The model\'s own names, use exactly these: columns of "Sales": SalesKey, OrderDate, ProductKey, CustomerKey, StoreKey, Quantity, UnitPrice, Amount | measures of the model: Total Sales, Total Cost, Margin %, Order Count, Stock on Hand.'
    );
    const wrongTable = request({ patterns: [pattern('q1', { dax: `EVALUATE ROW("t", SUM(Refunds[Amount]))` }), pattern('q2'), pattern('q3')] });
    expect(refused(wrongTable, context({ attempt: 0 }))).toContain('The model\'s own names, use exactly these: tables: Sales, Inventory, Product, Customer, Store, Date.');
  });

  it('a plan with no query that can run', () => {
    const none = request({
      patterns: [pattern('q1', { dax: `EVALUATE ROW("t", SUM(Refunds[Amount]))` })],
      unanswered: [{ id: 'q2', reason: 'x' }, { id: 'q3', reason: 'y' }, { id: 'q4', reason: 'z' }],
    });
    expect(refused(none, context({ attempt: ADVISORY_REFUSALS }))).toContain('None of the queries can run');
  });
});
