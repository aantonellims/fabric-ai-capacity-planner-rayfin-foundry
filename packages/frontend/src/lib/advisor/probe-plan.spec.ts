import { describe, expect, it } from 'vitest';

import type { ComplexityMix, ProbePlanRequest } from './contracts';
import { ADVISORY_REFUSALS, buildProbePlan, type PlanContext, type ProbePlan } from './probes';
import { RETAIL_INDEX, RETAIL_SPREAD } from './retail-fixture';

const NOW = new Date('2026-11-18T20:00:00.000Z');
const MODEL_ID = '5d1f0c2e-aaaa-4bbb-8ccc-0123456789ab';
const BALANCED: ComplexityMix = { simple: 40, medium: 40, complex: 20 };

const pattern = (id: string, dax: string, tier: ProbePlanRequest['patterns'][number]['tier'] = 'slice') => ({ id, tier, description: id, dax, weight: 1 / 12 });
const spread = () => RETAIL_SPREAD.map((p) => pattern(p.id, p.dax, p.tier));
const request = (patch: Partial<ProbePlanRequest> = {}): ProbePlanRequest => ({ modelArtifactId: MODEL_ID, modelName: 'Retail', patterns: spread(), ...patch });
const context = (patch: Partial<PlanContext> = {}): PlanContext => ({ catalog: RETAIL_INDEX, settings: { queries: 24, mix: BALANCED }, attempt: 0, ...patch });

function built(req: ProbePlanRequest, ctx: PlanContext): ProbePlan {
  const result = buildProbePlan(req, NOW, ctx);
  if (!result.ok) throw new Error(`refused: ${result.issues.join(' | ')}`);
  return result.plan;
}
function refused(req: ProbePlanRequest, ctx: PlanContext): string[] {
  const result = buildProbePlan(req, NOW, ctx);
  if (result.ok) throw new Error('expected the plan to be refused');
  return result.issues;
}

describe('a plan built to the admin’s settings', () => {
  it('runs the number of test queries the admin chose, not the advisor’s repeats', () => {
    const plan = built(request({ repeats: 5 }), context({ settings: { queries: 36, mix: BALANCED } }));
    expect(plan.totalExecutions).toBe(36);
    expect(plan.patterns.reduce((sum, p) => sum + p.executions, 0)).toBe(36);
    expect(plan.asked).toEqual({ queries: 36, mix: BALANCED });
  });

  it('shares the executions out by the complexity mix, whatever weights the advisor gave', () => {
    const plan = built(request(), context());
    const byClass = (c: string) => plan.patterns.filter((p) => p.complexity === c).reduce((sum, p) => sum + p.executions, 0);
    expect(byClass('simple') + byClass('medium') + byClass('complex')).toBe(24);
    expect(byClass('simple')).toBeGreaterThanOrEqual(9);
    expect(byClass('simple')).toBeLessThanOrEqual(11);
    expect(byClass('medium')).toBeGreaterThanOrEqual(9);
    expect(byClass('medium')).toBeLessThanOrEqual(11);
    expect(byClass('complex')).toBeGreaterThanOrEqual(4);
    expect(byClass('complex')).toBeLessThanOrEqual(6);
  });

  it('classifies each query itself, whatever tier the advisor gave it', () => {
    const plan = built(request(), context());
    const byId = Object.fromEntries(plan.patterns.map((p) => [p.id, p]));
    expect(byId.total.complexity).toBe('simple');
    expect(byId['top-customers'].complexity).toBe('medium');
    expect(byId.deep.complexity).toBe('complex');
    expect(byId.deep.why?.join(' ')).toMatch(/ranking/);
    expect(byId.deep.shapes).toEqual(expect.arrayContaining(['ranking', 'time-comparison', 'cross-slice']));
  });

  it('reports how the queries spread over the model, and finds no gap in a plan that does', () => {
    const plan = built(request(), context());
    expect(plan.coverage?.checked).toBe(true);
    expect(plan.coverage?.gaps).toEqual([]);
    expect(plan.coverage?.score).toBeGreaterThanOrEqual(90);
    expect(plan.coverage?.facts.touched).toEqual(['Sales', 'Inventory']);
  });

  it('uses the number and the mix in the request when the admin set none', () => {
    const plan = built(request({ targetQueries: 18, complexityMix: { simple: 50, medium: 50, complex: 0 } }), context({ settings: null }));
    expect(plan.totalExecutions).toBe(18);
    expect(plan.patterns.some((p) => p.complexity === 'complex')).toBe(false);
    expect(plan.warnings.join(' ')).toMatch(/Left out 1 query \("deep"\)/);
  });

  it('keeps the old rule when nobody asked for a number: patterns times repeats, by the advisor’s weights', () => {
    const plan = built(request({ repeats: 2 }), { catalog: null });
    expect(plan.totalExecutions).toBe(24);
    expect(plan.asked).toBeNull();
    expect(plan.coverage?.checked).toBe(false);
  });
});

describe('a plan the advisor is sent back to improve', () => {
  const narrow = () => [pattern('a', RETAIL_SPREAD[0].dax, 'aggregate'), pattern('b', RETAIL_SPREAD[1].dax), pattern('c', RETAIL_SPREAD[4].dax)];

  it('says what to add, and the mix the admin asked for', () => {
    const found = refused(request({ patterns: narrow() }), context());
    expect(found.join(' ')).toMatch(/does not spread over the model/);
    expect(found.join(' ')).toMatch(/Inventory/);
    expect(found.join(' ')).toMatch(/No medium or complex query/);
  });

  it('refuses a name the model does not have, naming the query and the name', () => {
    const bad = [...spread().slice(0, 11), pattern('bad', `EVALUATE SUMMARIZECOLUMNS('Products'[Category], "s", [Revenue])`)];
    const found = refused(request({ patterns: bad }), context());
    expect(found[0]).toMatch(/"bad": Products\[Category\]: there is no table "Products"; \[Revenue\]: the model has no measure or column "Revenue"/);
    expect(found[0]).toMatch(/would fail when it runs/);
    expect(found[0]).toContain('The model\'s own names, use exactly these: tables: Sales, Inventory, Product, Customer, Store, Date | measures of the model: Total Sales, Total Cost, Margin %, Order Count, Stock on Hand.');
  });

  it('refuses more patterns than test queries', () => {
    const found = refused(request(), context({ settings: { queries: 6, mix: BALANCED } }));
    expect(found.join(' ')).toMatch(/12 patterns but only 6 test queries/);
  });

  it('refuses a plan whose queries are all of a class the mix leaves out', () => {
    const found = refused(request({ patterns: [pattern('a', RETAIL_SPREAD[0].dax), pattern('b', RETAIL_SPREAD[1].dax)] }), context({ settings: { queries: 12, mix: { simple: 0, medium: 0, complex: 100 } } }));
    expect(found.join(' ')).toMatch(/Every query is simple, and the mix asks for none of those/);
  });

  it('lets a plan through after the advisor was sent back twice, with what it could not close as warnings', () => {
    const attempt = ADVISORY_REFUSALS;
    const plan = built(request({ patterns: narrow() }), context({ attempt }));
    expect(plan.patterns).toHaveLength(3);
    expect(plan.warnings.join(' ')).toMatch(new RegExp(`Not settled after ${attempt} tries: The plan does not spread over the model yet`));
    expect(plan.coverage?.gaps.length).toBeGreaterThan(0);
  });

  it('leaves out, after the second refusal, the queries that name what the model lacks, and keeps the rest', () => {
    const bad = [...spread().slice(0, 11), pattern('bad', `EVALUATE ROW("x", [Revenue])`)];
    const plan = built(request({ patterns: bad }), context({ attempt: ADVISORY_REFUSALS }));
    expect(plan.patterns.map((p) => p.id)).not.toContain('bad');
    expect(plan.warnings.join(' ')).toMatch(/Left out 1 query \("bad"\) that name something the model does not have/);
  });

  it('keeps the queries of most weight when there are more patterns than test queries, after the second refusal', () => {
    const heavy = spread().map((p, i) => ({ ...p, weight: i < 6 ? 0.15 : 0.02 }));
    const plan = built(request({ patterns: heavy }), context({ attempt: ADVISORY_REFUSALS, settings: { queries: 6, mix: BALANCED } }));
    expect(plan.patterns).toHaveLength(6);
    expect(plan.totalExecutions).toBe(6);
    expect(plan.warnings.join(' ')).toMatch(/Kept the 6 queries of the most weight out of 12/);
  });

  it('refuses what breaks the rules of a query before it advises, whatever the number of refusals', () => {
    const found = refused(request({ patterns: [pattern('meta', 'EVALUATE INFO.VIEW.TABLES()')] }), context({ attempt: 5 }));
    expect(found[0]).toMatch(/metadata queries need no plan/);
  });

  it('refuses more executions than the cap, however they are asked for', () => {
    expect(refused(request(), context({ settings: { queries: 101, mix: BALANCED } })).join(' ')).toMatch(/at most 100/);
  });
});
