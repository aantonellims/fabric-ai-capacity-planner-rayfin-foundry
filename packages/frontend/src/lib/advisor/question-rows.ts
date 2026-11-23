/**
 * What became of each of the admin's own questions: the query the advisor wrote, whether it ran, and what it cost.
 * Joined from the plan that was approved, the run that followed and the cost that was read back.
 */
import type { ProbeStatus } from '@/hooks/use-advisor';

import type { Complexity } from './contracts';

export type QuestionState =
  /** The model cannot answer it: no query was written. */
  | 'unanswered'
  /** Approved, and not run yet. */
  | 'waiting'
  /** Its query failed when it ran. */
  | 'failed'
  /** Its query never ran, because the run was stopped. */
  | 'skipped'
  /** It ran, and its cost is not read back yet. */
  | 'reading'
  /** It ran and the capacity recorded no operation for it (too light to be recorded, or not matched). */
  | 'no-cost'
  | 'measured';

export interface QuestionRow {
  id: string;
  text: string;
  state: QuestionState;
  /** The query the advisor wrote. Null for a question the model cannot answer. */
  dax: string | null;
  complexity: Complexity | null;
  cuSeconds: number | null;
  /** Why the model cannot answer it. */
  reason: string | null;
}

const numberOf = (id: string) => Number(id.replace(/^\D+/, '')) || 0;

/** One row per question, in the order the admin gave them. Empty when the latest run is not of the admin's questions. */
export function questionRows(status: ProbeStatus | null): QuestionRow[] {
  if (!status || status.origin !== 'questions') return [];
  const { plan, run, costs } = status;
  const costOf = new Map((costs?.patterns ?? []).map((p) => [p.id, p.meanCuSeconds]));

  const rows: QuestionRow[] = plan.patterns.map((pattern) => {
    const executions = run ? run.executions.filter((e) => e.patternId === pattern.id) : [];
    let state: QuestionState;
    if (!run) state = 'waiting';
    else if (executions.length === 0) state = 'skipped';
    else if (executions.some((e) => e.ok === false)) state = 'failed';
    else if (costs === null) state = 'reading';
    else state = costOf.has(pattern.id) ? 'measured' : 'no-cost';
    return {
      id: pattern.id,
      text: pattern.description,
      state,
      dax: pattern.dax,
      complexity: pattern.complexity ?? null,
      cuSeconds: costOf.get(pattern.id) ?? null,
      reason: null,
    };
  });

  for (const item of plan.questions?.unanswered ?? []) {
    rows.push({ id: item.id, text: item.text, state: 'unanswered', dax: null, complexity: null, cuSeconds: null, reason: item.reason });
  }
  return rows.sort((a, b) => numberOf(a.id) - numberOf(b.id));
}
