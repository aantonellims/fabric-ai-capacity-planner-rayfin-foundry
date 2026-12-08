// The measurement run: checks everything that can be checked before a question is sent, asks the questions one at a time, reads from the accelerator what each one billed, and writes the
// result. Everything that touches the world comes in through `io` (the agent's route, the accelerator, the clock, the files, the output), so that the tests run it offline.
//
// Read-only: it changes no item of Fabric. It runs as the person who is signed in, honours the allow-list of models, sends at most the number of questions of its budget, and prints what it
// did as counts and question numbers (q1, q2, ...), never a question, an answer, a generated query or a value of the data.
import { dirname } from 'node:path';
import { GUID, hideSecrets } from './cli.mjs';
import { IDLE_BEFORE_MS, TOLERANCE_MS, assignRows } from './measure-assign.mjs';
import { EventsError } from './measure-events.mjs';
import { optionProblems, parseQuestions } from './measure-options.mjs';
import { summaryLines, tableLines } from './measure-report.mjs';
import { LATENCY_ALLOWANCE_SECONDS, buildMeasurement, validateMeasurement } from './measure-result.mjs';
import { RouteError } from './measure-route.mjs';

// The accelerator is taken to have stopped when its newest event of the capacity is older than this. A capacity that is not used for longer than that reports nothing, so this also refuses
// a quiet one: that is on purpose, because it cannot be told from a stopped one. It is a rule of this tool.
export const MAX_EVENT_AGE_MS = 15 * 60_000;
// More than this and the times of the run cannot be trusted to a computer clock that is wrong in some other way too; less is corrected.
export const CLOCK_REFUSE_MS = 60_000;
// The rows of a question reach the accelerator up to about this long after its answer: nothing is read earlier, and then the read is repeated until it stops changing.
export const LATENCY_ALLOWANCE_MS = LATENCY_ALLOWANCE_SECONDS * 1000;
export const SETTLE_POLL_MS = 15_000;
export const SETTLE_MAX_MS = 300_000;
const READ_FAILURES_ALLOWED = 3;
const FAILURES_IN_A_ROW = 3;
const MINUTE_MS = 60_000;
// What a question is taken to last, for the estimate of the time a run takes.
const ANSWER_ESTIMATE_SECONDS = 20;

class Refusal extends Error {}
export { Refusal };
const plural = (count, one, many) => `${count} ${count === 1 ? one : many}`;
const refuse = (...lines) => new Refusal(lines.some((line) => /Nothing was sent/.test(line)) ? lines.join('\n') : [...lines, 'Nothing was sent.'].join('\n'));
const lower = (value) => String(value ?? '').trim().toLowerCase();

// The claims of a token that the Azure CLI gave (read here and nowhere else, and never printed).
function claimsOf(token) {
  try {
    const claims = JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8'));
    return claims !== null && typeof claims === 'object' ? claims : {};
  } catch {
    return {};
  }
}

// The object id of the person who is signed in: the `oid` of the token.
export function objectIdOf(token) {
  const { oid } = claimsOf(token);
  return typeof oid === 'string' && GUID.test(oid) ? oid.toLowerCase() : undefined;
}

// When a token ends (milliseconds since 1970), from its `exp`, or undefined when it does not say.
export function tokenExpiryMs(token) {
  const { exp } = claimsOf(token);
  return typeof exp === 'number' && Number.isFinite(exp) ? exp * 1000 : undefined;
}

export async function runMeasurement(options, io) {
  try {
    return await execute(options, io);
  } catch (error) {
    const known = error instanceof Refusal || error instanceof RouteError || error instanceof EventsError;
    io.warn(known ? error.message : `The measurement stopped because of an unexpected error: ${hideSecrets(String(error?.message ?? error)).replace(/\s+/g, ' ').slice(0, 300)}`);
    return { exitCode: 1 };
  }
}

async function execute(options, io) {
  const { say, warn, route, events } = io;
  const problems = optionProblems(options);
  if (problems.length) throw refuse(...problems);

  // ---- before any call: the questions, the budget, the output ----
  let text;
  try { text = io.files.read(options.questions); } catch { throw refuse(`The questions file "${options.questions}" cannot be read.`); }
  const parsed = parseQuestions(text, { maxQuestions: options.maxQuestions });
  if (parsed.problems.length) throw refuse(...parsed.problems);
  const { questions } = parsed;
  const folder = dirname(options.output);
  if (!io.files.directoryExists(folder)) throw refuse(`The folder of the output file does not exist: ${folder}`);
  if (io.files.exists(options.output)) throw refuse(`The output file ${options.output} already exists: the tool never overwrites a result. Choose another name.`);
  // Found now and not after the questions: a result that cannot be written is a run that was paid for and lost.
  try { io.files.checkWritable?.(options.output); } catch { throw refuse(`The output file ${options.output} cannot be written (the folder may be read-only or the disk full).`); }

  // ---- the agent and its models ----
  say('Checking the agent, its models and the accelerator. Nothing is sent to the agent yet.');
  const workspace = await route.resolveWorkspace(options.workspace);
  if (!workspace.capacityId) throw refuse('The workspace of the agent is not on a Fabric capacity (or you cannot see which), so there is no cost of the agent to read.');
  const agent = await route.resolveAgent(workspace.id, options.agent);
  const allowed = options.allowAllModels ? null : new Set(options.allowedModels.split(',').map(lower));

  const sources = await route.dataSources({ workspaceId: workspace.id, agentId: agent.id, stage: options.stage });
  // A stage that the agent does not have cannot be asked, whatever is allowed: the remedy is the other stage, not another option.
  if (!sources.ok && sources.kind === 'no-stage') throw refuse(`The agent has no ${options.stage} stage (${sources.reason}).`, `Ask the ${options.stage === 'published' ? 'draft with --stage draft, or publish the agent' : 'published version with --stage published'}.`);
  let declared = [];
  if (sources.ok) {
    declared = sources.semanticModels;
    const outside = declared.filter((model) => allowed && !allowed.has(model.id));
    if (outside.length === 1) throw refuse(`The agent uses the semantic model ${outside[0].id}, which is not in --allowed-models.`);
    if (outside.length > 1) throw refuse(`The agent uses ${outside.length} semantic models that are not in --allowed-models: ${outside.map((model) => model.id).join(', ')}.`);
    if (sources.otherSources > 0) warn(`The agent also has ${plural(sources.otherSources, 'data source that is not a semantic model', 'data sources that are not semantic models')}: only the DAX queries on semantic models are measured, and the queries it runs on the others are not.`);
    if (declared.length === 0) warn('The agent has no semantic model, so there are no DAX queries to measure: the figures are the agent’s own AI Query rows.');
  } else if (allowed) {
    throw refuse(
      `The models of the agent could not be read (${sources.reason}), so --allowed-models cannot be checked before a question is sent.`,
      'Fabric gives the definition of an agent to the people who can edit it. Ask one of them, or use --allow-all-models if you know which models the agent uses.',
    );
  } else {
    warn(`Could not read the models of the agent: ${sources.reason} They will be learned from its answers, so it is not checked beforehand that the accelerator holds the capacity they run on, nor whether anybody is using them.`);
  }

  // The capacities that have to be in the accelerator: the agent's, and those of its models when they are elsewhere.
  const needed = [{ id: workspace.capacityId, what: 'the capacity of the agent' }];
  const elsewhere = [...new Set(declared.map((model) => model.workspaceId))].filter((id) => id !== workspace.id);
  for (const id of elsewhere) {
    let capacityId = null;
    try {
      capacityId = await route.workspaceCapacity(id);
    } catch (error) {
      // Read access to a model does not give a role in its workspace, which is what it takes to see its capacity: that is said, and it is not a reason to refuse.
      warn(`Which capacity the workspace of a model runs on could not be read (${hideSecrets(error.message).replace(/\s+/g, ' ').slice(0, 200)}), so it is not checked that the accelerator holds it. If it does not, the DAX figures will be zero because nothing was found.`);
      continue;
    }
    if (!capacityId) throw refuse('The workspace of a model is not on a Fabric capacity (or you cannot see which), so the accelerator cannot hold its operations.');
    if (!needed.some((entry) => entry.id === capacityId)) needed.push({ id: capacityId, what: 'the capacity of a model' });
  }

  // ---- the accelerator: its clock, and whether it is receiving events ----
  const { offsetMs } = await events.serverClock();
  if (Math.abs(offsetMs) > CLOCK_REFUSE_MS) {
    throw refuse(`The clock of this computer is ${Math.round(Math.abs(offsetMs) / 1000)} seconds ${offsetMs > 0 ? 'ahead of' : 'behind'} the accelerator's, which is too much to correct. Set it right (automatic time) and run the command again.`);
  }
  const held = await events.capacities();
  const newest = [];
  for (const need of needed) {
    const entry = held.capacities.find((capacity) => capacity.capacityId === need.id);
    if (!entry) {
      throw refuse(
        `The accelerator holds no event of the capacity ${need.id} (${need.what}) in the last 24 hours (it holds events of ${plural(held.capacities.length, 'capacity', 'capacities')}), so a measurement would find no rows.`,
        'Check that the accelerator monitors that capacity and that its Eventstream is Running.',
        'If it does, the capacity itself may have had no operation for that long (a quiet capacity reports nothing, and cannot be told from one that is not monitored): ask the agent a question by hand, wait a minute, and run the command again.',
      );
    }
    const age = held.serverNowMs - entry.newestMs;
    if (!(age <= MAX_EVENT_AGE_MS)) {
      throw refuse(
        `The newest event of the capacity ${need.id} in the accelerator is ${Number.isFinite(age) ? `${Math.round(age / 60_000)} minutes old` : 'of an age that cannot be read'} (the limit is ${MAX_EVENT_AGE_MS / 60_000}). The accelerator has stopped receiving events, so the questions would leave no rows to read.`,
        'Open its Eventstream in Fabric and check that the destination is Running, not Failed: an Eventstream whose destination failed ingests nothing, and creating it does not say so.',
        'If the Eventstream is Running, the capacity itself may have had no operation for that long (a quiet capacity reports nothing, and cannot be told from a stopped accelerator): ask the agent a question by hand, wait a minute, and run the command again.',
      );
    }
    newest.push(age);
  }
  const base = await route.workloadBase({ workspaceId: workspace.id, agentId: agent.id, capacityId: workspace.capacityId });

  // Whether anybody uses the models now: their queries cannot be told from the agent's, so a busy model makes the DAX figures high, and an idle one is loaded by the first question.
  // The agent's rows of the same minutes are read too: that is the first time the query for them is run, so a table of the accelerator that lacks a column that it needs fails here, not after the questions.
  let recentQueries = null;
  if (declared.length > 0) {
    const recent = await events.modelOperations({ modelIds: declared.map((model) => model.id), fromMs: held.serverNowMs - IDLE_BEFORE_MS, toMs: held.serverNowMs + 1000 });
    recentQueries = recent.filter((operation) => operation.operationName === 'Query').length;
  }
  const recentRows = await events.agentRows({ agentId: agent.id, fromMs: held.serverNowMs - IDLE_BEFORE_MS, toMs: held.serverNowMs + 1000 });

  // ---- the plan ----
  const count = questions.length;
  const spacing = options.spacingSeconds;
  const minutes = Math.ceil((count * (spacing + ANSWER_ESTIMATE_SECONDS) + (LATENCY_ALLOWANCE_MS + SETTLE_POLL_MS) / 1000) / 60);
  say(`Plan: ${plural(count, 'question', 'questions')} (${count === 1 ? 'q1' : `q1 to q${count}`}), at least ${spacing} seconds after each answer, on the ${options.stage} stage of the agent.`);
  say(`Budget: at most ${options.maxQuestions} questions; this run sends ${count}. A question is never sent twice.`);
  say(allowed ? `Models: ${plural(declared.length, 'semantic model', 'semantic models')}, all in --allowed-models.` : `Models: ${sources.ok ? plural(declared.length, 'semantic model', 'semantic models') : 'not known beforehand'}; --allow-all-models.`);
  if (recentQueries === 0) say(`The models had no query in the last ${IDLE_BEFORE_MS / 60_000} minutes: they are idle, and the first question may make Fabric load them.`);
  if (recentQueries > 0) {
    warn(`${plural(recentQueries, 'Query operation', 'Query operations')} ran on the models in the last ${IDLE_BEFORE_MS / 60_000} minutes: other people use them. Their queries cannot be told from the agent's, so some may fall in the windows of your questions and be counted as their DAX. A quiet moment gives a cleaner figure.`);
  }
  if (recentRows.length > 0) {
    warn(`The agent had ${plural(recentRows.length, 'AI Query row', 'AI Query rows')} in the last ${IDLE_BEFORE_MS / 60_000} minutes: somebody used it. Rows of other people are left out of the result when they carry another identity than yours; a quiet agent is still the cleaner measurement.`);
  }
  say(`Accelerator: the newest event of ${plural(needed.length, 'capacity', 'capacities')} is ${Math.round(Math.max(...newest) / 1000)} seconds old at most.`);
  if (Math.abs(offsetMs) >= 1000) say(`The clock of this computer is ${Math.round(Math.abs(offsetMs) / 1000)} seconds ${offsetMs > 0 ? 'ahead of' : 'behind'} the accelerator's; the times of the run are corrected by that.`);
  say(`Time: about ${minutes} minutes, with the wait for the rows that reach the accelerator up to ${LATENCY_ALLOWANCE_SECONDS} seconds after the last answer.`);
  say(`Cost: it spends the agent's own capacity: about ${count} times the mean cost of a question that it measures.`);
  if (options.dryRun) {
    say('Dry run: nothing was sent to the agent, and no file was written.');
    return { exitCode: 0 };
  }

  // ---- the questions ----
  const serverNow = () => io.now() - offsetMs;
  const spacingMs = spacing * 1000;
  // The rows of a question are made in the minutes it lasted, so the next question waits for the spacing and for a minute that the last answer was not in (widened by the tolerance).
  const nextAllowed = (answeredMs) => Math.max(answeredMs + spacingMs, (Math.floor((answeredMs + TOLERANCE_MS) / MINUTE_MS) + 1) * MINUTE_MS + TOLERANCE_MS);
  const records = [];
  let sent = 0;
  let failuresInARow = 0;
  const stops = [];
  for (const question of questions) {
    if (records.length > 0) {
      const delay = nextAllowed(records[records.length - 1].answeredMs) - serverNow();
      if (delay > 1000) say(`Waiting ${Math.round(delay / 1000)} seconds before ${question.id}: the rows of two questions must not share a minute of the capacity.`);
      if (delay > 0) await io.sleep(delay, io.signal);
    }
    if (io.signal?.aborted) { stops.push(`Stopped by you after ${plural(records.length, 'question', 'questions')}: no more questions were sent.`); break; }
    if (sent >= options.maxQuestions) throw new Error('The budget of questions would be exceeded.');
    const askedMs = serverNow();
    sent += 1;
    let summary;
    try {
      summary = await route.ask({ base, question: question.text, stage: options.stage, signal: io.signal });
    } catch (error) {
      if (error instanceof RouteError || error instanceof Refusal) {
        sent -= 1;
        warn(error.message);
        stops.push(`Stopped at ${question.id}: ${error instanceof RouteError ? 'the route refused it' : 'it could not be signed in for'}, so it was not asked and no more questions were sent.`);
        break;
      }
      summary = { ok: false, toolCalls: 0, models: [], reason: `The question stopped on an unexpected error (${hideSecrets(String(error?.message ?? error)).replace(/\s+/g, ' ').slice(0, 120)}).` };
    }
    const record = { id: question.id, askedMs, answeredMs: serverNow(), ok: summary.ok, reason: summary.reason, toolCalls: summary.toolCalls ?? 0, models: (summary.models ?? []).map(lower), disallowed: false };
    records.push(record);
    say(record.ok ? `${record.id}: answered in ${Math.round((record.answeredMs - askedMs) / 1000)} seconds, ${plural(record.toolCalls, 'DAX tool call', 'DAX tool calls')}.` : `${record.id}: not answered (${record.reason}).`);

    const outside = allowed ? record.models.filter((id) => !allowed.has(id)) : [];
    if (outside.length > 0) {
      record.disallowed = true;
      warn(`${record.id} used the semantic model ${outside[0]}, which is not in --allowed-models. The run was stopped: no more questions were sent, and ${record.id} is not in the result.`);
      stops.push(`Stopped at ${record.id}: it used a model outside --allowed-models.`);
      break;
    }
    failuresInARow = record.ok ? 0 : failuresInARow + 1;
    if (failuresInARow >= FAILURES_IN_A_ROW) {
      stops.push(`Stopped after ${FAILURES_IN_A_ROW} questions in a row that failed: no more questions were sent.`);
      break;
    }
  }
  const answered = records.filter((record) => record.ok && !record.disallowed);
  if (answered.length === 0) {
    stops.forEach(warn);
    throw new Refusal(records.length === 0 ? 'No question was answered, so nothing was read and nothing was written.' : 'No question was answered, so nothing was read and nothing was written. Nothing in the accelerator is attributed to a failed question.');
  }

  // ---- the rows: wait for them, read, and read again until they stop changing ----
  const first = records[0].askedMs;
  const last = records[records.length - 1].answeredMs;
  const agentFrom = first - TOLERANCE_MS - MINUTE_MS;
  const modelFrom = first - IDLE_BEFORE_MS - TOLERANCE_MS;
  const to = last + TOLERANCE_MS + 1000;
  const touched = new Set(records.flatMap((record) => record.models));
  const runModels = [...new Set([...declared.map((model) => model.id), ...touched])].filter((id) => !allowed || allowed.has(id));
  const forAssignment = records.map((record) => ({ id: record.id, askedMs: record.askedMs, answeredMs: record.answeredMs, models: record.models.filter((id) => !allowed || allowed.has(id)), toolCalls: record.toolCalls }));
  say(`Waiting for the accelerator: the rows of a question reach it up to about ${LATENCY_ALLOWANCE_SECONDS} seconds after its answer.`);
  const earliest = last + LATENCY_ALLOWANCE_MS;
  const giveUp = earliest + SETTLE_MAX_MS;
  let previous = null;
  let assigned;
  let agentRows;
  let modelOps;
  let settled = true;
  let readFailures = 0;
  for (let wait = earliest - serverNow(); ; wait = SETTLE_POLL_MS) {
    if (wait > 0) await io.sleep(wait);
    try {
      agentRows = await events.agentRows({ agentId: agent.id, fromMs: agentFrom, toMs: to });
      modelOps = runModels.length > 0 ? await events.modelOperations({ modelIds: runModels, fromMs: modelFrom, toMs: to }) : [];
      readFailures = 0;
    } catch (error) {
      // The questions are asked and their cost is spent: a read that fails is tried again a few times before the run gives up, and says when it ran.
      if (!(error instanceof EventsError) || (readFailures += 1) > READ_FAILURES_ALLOWED) {
        throw new Refusal(`The accelerator could not be read after the questions were sent: ${error instanceof EventsError ? error.message : 'an unexpected error.'} The questions ran from ${new Date(first).toISOString()} to ${new Date(last).toISOString()} (UTC) and spent the agent's capacity, but nothing was written.`);
      }
      previous = null;
      continue;
    }
    assigned = assignRows({ questions: forAssignment, agentRows, modelOps, runModels, me: io.me ?? undefined });
    const complete = answered.every((record) => assigned.questions.find((entry) => entry.id === record.id).agentBillingRows > 0);
    const fingerprint = JSON.stringify([agentRows.map((row) => [row.rowId, row.cuMs]), modelOps.map((operation) => [operation.rowId, operation.cuMs])]);
    if (complete && fingerprint === previous) break;
    if (serverNow() >= giveUp) { settled = false; break; }
    previous = fingerprint;
  }

  // ---- the result ----
  const byId = new Map(assigned.questions.map((entry) => [entry.id, entry]));
  const left = [];
  const included = [];
  for (const record of records) {
    const figures = byId.get(record.id);
    if (record.disallowed) continue;
    if (!record.ok) left.push(`${record.id}: ${record.reason}`);
    else if (figures.agentBillingRows === 0) left.push(`${record.id}: no AI Query row of the agent was found for it in the accelerator, so its cost is unknown, not zero.`);
    else included.push({ ...figures, askedMs: record.askedMs, answeredMs: record.answeredMs, toolCalls: record.toolCalls });
  }
  const d = assigned.diagnostics;
  say(`Read ${plural(d.agentRowsRead, 'AI Query row', 'AI Query rows')} of the agent and ${plural(d.modelQueriesRead, 'Query operation', 'Query operations')} of its models from the accelerator.`);
  if (included.length === 0) {
    stops.forEach(warn);
    left.forEach(warn);
    throw new Refusal(`No question has a row in the accelerator after waiting ${Math.round((serverNow() - last) / 60_000)} minutes, so nothing was written. Check that the accelerator is receiving events (its Eventstream is Running), that it monitors the capacity of the agent, and that you are the person whose questions these were.`);
  }
  const measurement = buildMeasurement({ measuredAtMs: serverNow(), agent: { workspaceId: workspace.id, agentId: agent.id, name: agent.name }, questions: included, clockOffsetMs: offsetMs });
  const check = validateMeasurement(measurement);
  if (!check.ok) throw new Error(`The result did not pass its own validation: ${check.errors[0]}`);
  const json = `${JSON.stringify(measurement, null, 2)}\n`;
  let written = true;
  try { io.files.writeNew(options.output, json); } catch { written = false; }

  tableLines(measurement).forEach(say);
  summaryLines(measurement).forEach(say);
  if (written) say(`Written: ${options.output}`);
  else {
    // The file holds ids, times and figures only, so it is printed rather than lost: the questions are paid for.
    warn(`The result could not be written to ${options.output} (it exists, or the folder cannot be written to). It is printed below, so that it is not lost: save it as a .json file.`);
    say(json.trimEnd());
  }

  // ---- what the reader should know about this run ----
  const loads = included.filter((entry) => entry.modelLoads > 0);
  if (d.loadsLeftOut > 0) {
    const cost = (d.loadCuMsLeftOut / 1000).toFixed(3);
    warn(`${plural(d.loadsLeftOut, 'model load', 'model loads')} (${cost} CU-s) ${d.loadsLeftOut === 1 ? 'was' : 'were'} left out of the DAX figures: the first question on a model that had been idle (${loads.map((entry) => entry.id).join(', ')}). It is in the file as modelLoads.`);
  }
  // Zeros that are not findings: the names this tool looks for (the agent's DAX tool call, the Query operation) may have changed, and then every question reads zero.
  const toolCalls = included.reduce((sum, entry) => sum + entry.toolCalls, 0);
  const daxQueries = included.reduce((sum, entry) => sum + entry.daxQueries, 0);
  if ((declared.length > 0 || !sources.ok) && toolCalls === 0) {
    warn(`The agent made no DAX tool call in any question${declared.length > 0 ? ', although it has semantic models' : ''}: either it answered without querying a model, or the name of the tool call that this tool counts (askPBI.tool.execute) has changed. The DAX figures are zero because nothing was seen, not because the queries cost nothing.`);
  } else if (toolCalls > 0 && daxQueries === 0) {
    warn(`The agent made ${plural(toolCalls, 'DAX tool call', 'DAX tool calls')} but no Query operation was found on its models in the accelerator. Queries under about 16 ms leave none; if that is not the reason, the models may be on a capacity the accelerator does not report, or the name of the operation has changed. The DAX figures are zero because nothing was found, not because the queries cost nothing.`);
  }
  if (d.agentRowsOtherIdentity > 0) say(`${plural(d.agentRowsOtherIdentity, 'AI Query row', 'AI Query rows')} of other people ${d.agentRowsOtherIdentity === 1 ? 'was' : 'were'} left out: somebody else used the agent while the questions ran.`);
  if (d.identity === 'unknown') warn('The identity of the signed-in user is not known, so every row in the windows was counted, assuming nobody else used the agent.');
  if (d.identity === 'fallback') warn('No AI Query row carries your identity (the id in your sign-in), so every row in the windows was counted, assuming nobody else used the agent.');
  if (d.agentRowsOutside > 0) warn(`${plural(d.agentRowsOutside, 'AI Query row', 'AI Query rows')} of the agent in the time of the run ${d.agentRowsOutside === 1 ? 'belongs' : 'belong'} to no question (another person's, or left by a question that was not asked): not counted.`);
  if (d.agentRowsAmbiguous > 0) warn(`${plural(d.agentRowsAmbiguous, 'row', 'rows')} could belong to either of two questions and went to the one it overlaps more.`);
  if (d.modelQueriesOutside > 0) warn(`${plural(d.modelQueriesOutside, 'operation', 'operations')} of the models ran between your questions (not counted): other people use them, so some of their queries may also be inside the windows of your questions and counted as theirs. A quiet model gives a cleaner figure.`);
  if (d.duplicateRows > 0) say(`${plural(d.duplicateRows, 'row', 'rows')} that the accelerator held twice ${d.duplicateRows === 1 ? 'was' : 'were'} counted once.`);
  if (!settled) warn(`The wait for the rows ended after ${SETTLE_MAX_MS / 60_000} minutes without a read that had a row for every question and stopped changing: the figures may be low.`);
  stops.forEach(warn);
  left.forEach(warn);
  const incomplete = left.length > 0 || stops.length > 0 || !settled;
  if (incomplete) warn(`The result is partial: ${included.length} of the ${plural(count, 'question', 'questions')} of the file ${included.length === 1 ? 'is' : 'are'} in it.`);
  return { exitCode: incomplete || !written ? 1 : 0, measurement };
}
