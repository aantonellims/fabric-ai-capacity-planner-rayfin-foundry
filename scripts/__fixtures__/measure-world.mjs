// A world for the tests of the measurement run: a clock that the waits move, a data agent that answers after a while, and an accelerator that holds the rows that those questions leave and
// shows each of them a while after the answer. Everything is invented (ids, times, figures); nothing here is a measurement.
import { RouteError } from '../lib/measure-route.mjs';

export const IDS = {
  workspace: '11111111-1111-4111-8111-111111111111',
  agent: '22222222-2222-4222-8222-222222222222',
  capacity: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  modelA: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  modelB: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  modelsWorkspace: '12121212-1212-4212-8212-121212121212',
  modelsCapacity: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  me: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
  other: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
};
// The local clock at the start: a few seconds into a minute.
export const START = Date.parse('2026-12-08T09:03:07.000Z');
export const MINUTE = 60_000;
export const QUESTIONS_FILE = 'questions.txt';
export const OUTPUT_FILE = 'result.json';

// What a question leaves: one AI Query row for each minute it spans, and one Query operation on each model it touched, 9.6 s after it was asked.
export const agentRowCu = (index, minuteOfQuestion) => 1_000_000 + (index + 1) * 10_000 + minuteOfQuestion * 1000;
export const daxOperationCu = (index) => 496 + index * 16;
export const minutesOf = (askedMs, answeredMs) => {
  const minutes = [];
  for (let m = Math.floor(askedMs / MINUTE) * MINUTE; m <= answeredMs; m += MINUTE) minutes.push(m);
  return minutes;
};

export const lines = (...questions) => `${questions.join('\n')}\n`;

export function makeWorld(config = {}) {
  const c = {
    offsetMs: 0, answerMs: 15_000, lateness: 60_000, declared: [IDS.modelA], definition: 'ok', definitionReason: 'Fabric answered HTTP 403 (InsufficientPrivileges) when asked for the definition of the agent.',
    otherSources: 0, agentCapacity: IDS.capacity, modelsWorkspace: IDS.workspace, modelsCapacity: IDS.capacity, held: [IDS.capacity], newestAgeMs: 20_000, touched: [IDS.modelA], toolCalls: 1,
    idle: false, outcome: () => undefined, clockQueries: 1, extraOperations: [], extraAgentRows: [], failedQuestionsLeaveRows: true, ...config,
  };
  let local = config.start ?? START;
  const world = { asks: [], calls: [], out: [], err: [], sleeps: [], files: new Map(), config: c, signal: undefined };
  const serverNow = () => local - c.offsetMs;
  const latenessOf = (index) => (typeof c.lateness === 'function' ? c.lateness(index) : c.lateness);
  const call = (name) => { world.calls.push(name); };

  world.local = () => local;
  world.server = serverNow;
  world.advance = (ms) => { local += ms; };
  world.files.set(QUESTIONS_FILE, config.questionsText ?? lines('First question', 'Second question', 'Third question'));

  const rowsOf = (ask) => {
    const answered = ask.answeredServer;
    return { minutes: minutesOf(ask.askedServer, answered), answered };
  };
  const visible = (ask) => ask.answeredServer !== null && serverNow() >= ask.answeredServer + latenessOf(ask.index);
  const leaves = (ask) => ask.ok || c.failedQuestionsLeaveRows;

  world.route = {
    async resolveWorkspace() { call('resolveWorkspace'); return { id: IDS.workspace, name: 'Sales', capacityId: c.agentCapacity }; },
    async resolveAgent() { call('resolveAgent'); return { id: IDS.agent, name: 'Sales agent' }; },
    async dataSources() {
      call('dataSources');
      if (c.definition === 'no-stage') return { ok: false, kind: 'no-stage', reason: 'The definition of the agent has no published stage.' };
      if (c.definition !== 'ok') return { ok: false, reason: c.definitionReason };
      return { ok: true, semanticModels: c.declared.map((id) => ({ id, workspaceId: c.modelsWorkspace })), otherSources: c.otherSources };
    },
    async workspaceCapacity() { call('workspaceCapacity'); return c.modelsCapacity; },
    async workloadBase() { call('workloadBase'); return 'https://workload.example.windows.net/base'; },
    async ask({ question, stage }) {
      call('ask');
      const index = world.asks.length;
      const entry = { index, text: question, stage, askedServer: serverNow(), askedLocal: local, answeredServer: null, ok: true };
      world.asks.push(entry);
      const outcome = c.outcome(index);
      local += c.answerMs;
      entry.answeredServer = serverNow();
      if (outcome instanceof Error) { entry.ok = false; world.asks.pop(); throw outcome; }
      if (outcome && outcome.ok === false) entry.ok = false;
      return outcome ?? { ok: true, httpStatus: 200, status: 'completed', toolCalls: c.toolCalls, models: c.touched };
    },
  };

  world.events = {
    async serverClock() { call('serverClock'); return { offsetMs: c.offsetMs, errorMs: 100 }; },
    async capacities() {
      call('capacities');
      return { serverNowMs: serverNow(), capacities: c.held.map((capacityId) => ({ capacityId, rows: 100, newestMs: serverNow() - c.newestAgeMs })) };
    },
    async agentRows({ fromMs, toMs }) {
      call('agentRows');
      const rows = [...c.extraAgentRows];
      for (const ask of world.asks) {
        if (!visible(ask) || !leaves(ask)) continue;
        rowsOf(ask).minutes.forEach((minute, b) => rows.push({ rowId: `ai-${ask.index}-${b}`, startMs: minute, durationMs: MINUTE, cuMs: agentRowCu(ask.index, b), utilization: 'Background', identity: IDS.me, status: 'Success' }));
      }
      return rows.filter((row) => row.startMs >= fromMs && row.startMs < toMs);
    },
    async modelOperations({ modelIds, fromMs, toMs }) {
      call('modelOperations');
      const ops = [...c.extraOperations];
      const first = world.asks[0];
      if (!c.idle && first) for (const itemId of modelIds) ops.push({ rowId: `warm-${itemId}`, itemId, operationName: 'Query', startMs: first.askedServer - 120_000, durationMs: 20, cuMs: 256 });
      for (const ask of world.asks) {
        if (!visible(ask) || !leaves(ask) || c.toolCalls === 0) continue;
        c.touched.forEach((itemId, m) => ops.push({ rowId: `op-${ask.index}-${m}`, itemId, operationName: 'Query', startMs: ask.askedServer + 9_600 + m * 100, durationMs: 31, cuMs: daxOperationCu(ask.index) }));
      }
      return ops.filter((op) => modelIds.includes(op.itemId) && op.startMs >= fromMs && op.startMs < toMs);
    },
  };

  world.io = {
    say: (line) => world.out.push(String(line)),
    warn: (line) => world.err.push(String(line)),
    now: () => local,
    sleep: async (ms) => { world.sleeps.push(ms); local += ms; },
    files: {
      read: (path) => { if (!world.files.has(path)) throw new Error('missing'); return world.files.get(path); },
      exists: (path) => world.files.has(path),
      directoryExists: () => true,
      checkWritable: () => {},
      writeNew: (path, text) => { if (world.files.has(path)) throw new Error('exists'); world.files.set(path, text); },
    },
    route: world.route,
    events: world.events,
    me: config.me === undefined ? IDS.me : config.me,
    get signal() { return world.signal; },
  };
  return world;
}

export const refusal = (status) => new RouteError(`refused (HTTP ${status})`, { code: 'ROUTE_REFUSED', status });
