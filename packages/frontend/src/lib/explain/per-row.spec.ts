import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { confidenceOf, type AgentEvidence } from '@/lib/flow/confidence';
import type { AgentUse } from '@/lib/flow/history';

import { explainAgentBasis, explainAgentCost, explainAgentQuestions, explainAgentReference, explainAgentRow, explainAgentRows } from './cost';

/** Invented: the data agents of a capacity as the history reads them: operations (billing rows) and their CU-s, never questions. */
const SUMMARY = { sufficiency: 'enough' as const, cuSeconds: 691.8, requests: 53, agents: 2, range: { min: 500, max: 900 } };
const TOKENS = { input: 8_000, cachedPct: 50, output: 500 };

const wordsOf = (e: ReturnType<typeof explainAgentReference>) => [e.what, e.source, e.how, e.note ?? ''].join('\n');

/** A billing row is not a question, and no source counts questions: what says otherwise is the thing this slice removes. */
const WRONG = /per request|each request|requests? (to|from) (the |\d+ |\$\{)|CU-s each|\bnot per question\b.*\bper request\b/i;

describe('the cost of a billing row is never said to be the cost of a question or of a request', () => {
  it('in the explanations of the capacity’s agents', () => {
    const texts = [
      explainAgentReference(SUMMARY, 14),
      explainAgentRow({ itemId: 'a', name: 'Orders agent', operations: 40, cuSeconds: 28_000, mean: 700, hours: 14, max: 900, min: 500 } as unknown as AgentUse, 14),
      explainAgentBasis({ tokensCuSeconds: 900, summary: SUMMARY, days: 14 }),
      explainAgentCost({ basis: 'agents', cuSeconds: 0, tokens: TOKENS, summary: SUMMARY, days: 14 }),
      explainAgentCost({ basis: 'agents', cuSeconds: 1522, tokens: TOKENS, summary: SUMMARY, days: 14, rowsPerQuestion: 2.2 }),
      explainAgentRows({ perRowCuSeconds: 691.8 }),
      explainAgentQuestions({ rows: 53, perRowCuSeconds: 691.8 }),
    ].map(wordsOf);
    for (const text of texts) expect(text).not.toMatch(WRONG);
    expect(texts.join('\n')).toMatch(/billing rows?/);
  });

  it('in the text the app is made of: the explanations, the confidence, the tool results, the Method, the docs and the Skills', () => {
    const files = [
      'src/lib/explain/cost.ts',
      'src/lib/flow/confidence.ts',
      'src/lib/advisor/tools.ts',
      'src/components/MethodView.tsx',
      'src/components/flow/CostStep.tsx',
      '../../docs/usage.md',
      '../../agent/skills/fabric-ai-cu-forecast/SKILL.md',
    ];
    for (const file of files) {
      const text = readFileSync(resolve(process.cwd(), file), 'utf8');
      expect(text, file).not.toMatch(/per request\b|each request\b|CU-s each\b|requests? (to|from) \d* ?(data )?agents?\b/i);
    }
  });

  it('in what the confidence says of the capacity’s agents: other agents, rows and not requests', () => {
    const run = (agent: AgentEvidence) => confidenceOf({ load: { kind: 'read', source: 'fuam', stale: false, sparse: false, windowDays: 14 }, agent, dax: { kind: 'history', queries: 156, thin: false, burst: false }, source: 'fuam' });
    for (const agent of [{ kind: 'history', requests: 53, agents: 2, thin: false }, { kind: 'history', requests: 5, agents: 1, thin: true }] as AgentEvidence[]) {
      const c = run(agent);
      const text = [c.factors.find((f) => f.key === 'agent')?.text, c.next, c.splitNote].join('\n');
      expect(text).not.toMatch(WRONG);
      expect(text).toMatch(/billing rows?/);
    }
  });
});
