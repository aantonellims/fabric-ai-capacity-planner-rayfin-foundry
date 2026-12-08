// Which rows of the Capacity Events accelerator belong to which question, and what each question cost. A pure function: the rows and the times of the questions go in, the figures come out.
//
// WHAT A QUESTION LEAVES IN THE ACCELERATOR (CapacityOperation)
//  * The agent's own `AI Query` rows (Background). A row is a window of one minute of an LLM call of the agent: its operationStartTime is the START OF THAT MINUTE (so it can lie up to a minute
//    before the question), its duration is 60 s, and a call that spans a minute boundary leaves two rows. A question leaves two to four of them. The time the row was WRITTEN (`time`) is no
//    use for telling questions apart: it comes 3 to 85 s after the question started, so the late rows of one question arrive in the first seconds of the next. A rule by arrival time counted
//    some rows twice in a hand-checked campaign; the minute the row is about does not.
//  * The `Query` operations that the agent ran on its semantic models (Dataset): exact start times, one per DAX query that was recorded (a query under about 16 ms leaves none).
//
// HOW A ROW IS ASSIGNED (each row to one question or to none, never to two)
//  * An AI Query row belongs to the question whose time, widened by the tolerance (5 s, the one the app uses to match a query to its operation), overlaps the row's minute. The tool
//    spaces the questions so that the minutes of two questions do not overlap (measure-run.mjs); when they still do (a clock that is a second off), the row goes to the question it overlaps
//    more, on a tie to the earlier one, and is counted in `agentRowsAmbiguous`.
//  * Only the rows of the signed-in user count, when there are some: AI Query rows carry the object id of the person who asked. The rows of another identity in the windows are somebody else
//    using the agent and are left out. If none carries the id of the signed-in user (or it is not known) every row in the windows counts and `identity` says it could not tell.
//  * A Query operation belongs to the question in whose window (widened by the tolerance) it started, if that question touched its model (a question that made tool calls but is not known to
//    have touched a model gets the operations of every model of the run; one that made none gets none). Operations of the models between the questions are other people's: they are counted
//    in `modelQueriesOutside` and in no question. Operations are never merged: two that look alike but have their own ids are two.
//  * A row that was read twice is counted once. A row's `rowId` is built by the reader from everything that identifies it (the event id, when it was written, its start, its length and its
//    cost), so that two rows of one event, such as the two minutes of a call, are two rows, and an exact repeat is one. Rows without a rowId are never merged.
//
// THE MODEL THAT WAS IDLE (F8)
//  The first question after an idle spell can make the service load the model, and the events hold that as a Query operation of the same kind a moment before the query's own. That load is
//  not what a question costs, so it is taken out of the question's DAX figures and listed apart (modelLoads, modelLoadCuMs). The app once took the LAST operation of a run as the query and
//  every earlier one as a load: that drops the first of two operations that a warm model makes for one result (a large result makes two, every time), which is a part of the query's cost.
//  Here an operation is a load only when ALL of this holds, and otherwise every operation counts as the question's:
//   - it is the first operation of the model in the run, so no earlier question had a chance to load it;
//   - the model had no operation at all (of any kind, by anyone) in the 10 minutes before that question started (not counting the question's own window): it was idle. Ten minutes is a rule of
//     this tool, not a limit of Fabric;
//   - another Query operation of the same model follows in the same question: with only one operation the query and its load cannot be told apart, and the one operation is kept whole.
//  A model that is first used by a later question is judged at that question, from what the model did in the minutes before it.

export const TOLERANCE_MS = 5000;
export const IDLE_BEFORE_MS = 10 * 60_000;
const MINUTE_MS = 60_000;

const lower = (value) => String(value ?? '').trim().toLowerCase();
const overlap = (aStart, aEnd, bStart, bEnd) => Math.min(aEnd, bEnd) - Math.max(aStart, bStart);

// The rows without their repeats. Only an id says that two rows are the same one: rows that merely look alike are kept.
function withoutRepeats(rows) {
  const seen = new Set();
  const kept = [];
  for (const row of rows) {
    if (typeof row.rowId === 'string' && row.rowId !== '') {
      if (seen.has(row.rowId)) continue;
      seen.add(row.rowId);
    }
    kept.push(row);
  }
  return { kept, repeats: rows.length - kept.length };
}

// agentRows: { rowId, startMs, durationMs, cuMs, utilization, identity }. questions: { id, askedMs, answeredMs, models, toolCalls }, in the order they were asked.
function assignAgentRows(questions, rows, me, toleranceMs, tallies, diagnostics) {
  const spans = questions.map((q) => ({ from: q.askedMs - toleranceMs, to: q.answeredMs + toleranceMs }));
  const inWindows = [];
  for (const row of rows) {
    const end = row.startMs + (row.durationMs > 0 ? row.durationMs : MINUTE_MS);
    const candidates = [];
    questions.forEach((q, index) => {
      if (overlap(row.startMs, end, spans[index].from, spans[index].to) <= 0) return;
      const own = overlap(row.startMs, end, q.askedMs, q.answeredMs);
      candidates.push({ index, own: Math.max(0, own), gap: own > 0 ? 0 : Math.max(row.startMs - q.answeredMs, q.askedMs - end, 0) });
    });
    if (candidates.length === 0) { diagnostics.agentRowsOutside += 1; continue; }
    if (candidates.length > 1) diagnostics.agentRowsAmbiguous += 1;
    candidates.sort((a, b) => b.own - a.own || a.gap - b.gap || a.index - b.index);
    inWindows.push({ row, index: candidates[0].index });
  }

  const mine = me ? inWindows.filter(({ row }) => lower(row.identity) === me) : inWindows;
  let counted = inWindows;
  if (!me) diagnostics.identity = 'unknown';
  else if (mine.length > 0) {
    counted = mine;
    diagnostics.identity = 'matched';
    diagnostics.agentRowsOtherIdentity = inWindows.length - mine.length;
  } else diagnostics.identity = inWindows.length > 0 ? 'fallback' : 'none';

  for (const { row, index } of counted) {
    const tally = tallies[index];
    tally.agentCuMs += row.cuMs;
    tally.agentBillingRows += 1;
    if (row.utilization !== 'Background') tally.background = false;
  }
  tallies.forEach((tally) => { tally.background = tally.agentBillingRows > 0 && tally.background; });
}

// modelOps: { rowId, itemId, operationName, startMs, durationMs, cuMs } of every kind, from the minutes before the run to its end (the kinds other than Query only say that the model was in use).
function assignModelOperations(questions, operations, runModels, toleranceMs, idleBeforeMs, tallies, diagnostics) {
  const touched = questions.map((q) => new Set(q.models.length > 0 ? q.models.map(lower) : q.toolCalls > 0 ? runModels.map(lower) : []));
  const runFrom = Math.min(...questions.map((q) => q.askedMs)) - toleranceMs;
  const runTo = Math.max(...questions.map((q) => q.answeredMs)) + toleranceMs;
  const queries = operations.filter((operation) => operation.operationName === 'Query').sort((a, b) => a.startMs - b.startMs);
  diagnostics.modelQueriesRead = queries.length;

  const assigned = [];
  for (const operation of queries) {
    const model = lower(operation.itemId);
    let best = -1;
    let bestGap = Number.POSITIVE_INFINITY;
    questions.forEach((q, index) => {
      if (!touched[index].has(model) || operation.startMs < q.askedMs - toleranceMs || operation.startMs > q.answeredMs + toleranceMs) return;
      const gap = Math.max(q.askedMs - operation.startMs, operation.startMs - q.answeredMs, 0);
      if (gap < bestGap) { best = index; bestGap = gap; }
    });
    if (best >= 0) assigned.push({ operation, model, index: best });
    else if (operation.startMs >= runFrom && operation.startMs <= runTo) diagnostics.modelQueriesOutside += 1;
  }

  // The load of an idle model, judged once for each model, at the first question that has an operation on it.
  const loads = new Set();
  for (const model of new Set(assigned.map((entry) => entry.model))) {
    const own = assigned.filter((entry) => entry.model === model);
    const first = own[0];
    const asked = questions[first.index].askedMs;
    const busy = operations.some((operation) => lower(operation.itemId) === model && operation.startMs >= asked - idleBeforeMs && operation.startMs < asked - toleranceMs);
    if (!busy && own.filter((entry) => entry.index === first.index).length >= 2) loads.add(first);
  }

  for (const entry of assigned) {
    const tally = tallies[entry.index];
    if (loads.has(entry)) {
      tally.modelLoads += 1;
      tally.modelLoadCuMs += entry.operation.cuMs;
      diagnostics.loadsLeftOut += 1;
      diagnostics.loadCuMsLeftOut += entry.operation.cuMs;
    } else {
      tally.daxQueries += 1;
      tally.daxCuMs += entry.operation.cuMs;
    }
  }
}

export function assignRows({ questions, agentRows, modelOps, runModels, me, toleranceMs = TOLERANCE_MS, idleBeforeMs = IDLE_BEFORE_MS }) {
  const diagnostics = {
    agentRowsRead: 0, agentRowsOutside: 0, agentRowsAmbiguous: 0, agentRowsOtherIdentity: 0, identity: 'none',
    modelQueriesRead: 0, modelQueriesOutside: 0, duplicateRows: 0, loadsLeftOut: 0, loadCuMsLeftOut: 0,
  };
  const tallies = questions.map((q) => ({ id: q.id, agentCuMs: 0, agentBillingRows: 0, background: true, daxQueries: 0, daxCuMs: 0, modelLoads: 0, modelLoadCuMs: 0 }));
  if (questions.length === 0) return { questions: tallies, diagnostics };

  const agent = withoutRepeats(agentRows);
  const operations = withoutRepeats(modelOps);
  diagnostics.duplicateRows = agent.repeats + operations.repeats;
  diagnostics.agentRowsRead = agent.kept.length;
  assignAgentRows(questions, agent.kept, me ? lower(me) : undefined, toleranceMs, tallies, diagnostics);
  assignModelOperations(questions, operations.kept, runModels, toleranceMs, idleBeforeMs, tallies, diagnostics);
  return { questions: tallies, diagnostics };
}
